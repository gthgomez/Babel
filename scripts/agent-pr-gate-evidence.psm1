Set-StrictMode -Version Latest
Import-Module (Join-Path $PSScriptRoot 'agent-pr-gate-common.psm1')

function Invoke-AgentSnapshotRead {
  param(
    [Parameter(Mandatory = $true)][scriptblock]$ReadJson,
    [Parameter(Mandatory = $true)][string]$Endpoint,
    [Parameter(Mandatory = $true)][DateTimeOffset]$Deadline,
    [Parameter(Mandatory = $true)][ref]$ApiCalls,
    [Parameter(Mandatory = $true)][int]$MaxRequests
  )
  if ([DateTimeOffset]::UtcNow -ge $Deadline) { throw 'github_snapshot_deadline_exceeded' }
  if ($ApiCalls.Value -ge $MaxRequests) { throw 'github_snapshot_request_limit' }
  $ApiCalls.Value++
  $result = & $ReadJson $Endpoint
  if ([DateTimeOffset]::UtcNow -ge $Deadline) { throw 'github_snapshot_deadline_exceeded' }
  return $result
}

function Get-CIProperty($Object, [string]$Name) {
  if ($null -eq $Object -or $null -eq $Object.PSObject.Properties[$Name]) { return $null }
  return $Object.PSObject.Properties[$Name].Value
}

function Get-AgentJobAttemptSnapshot {
  param(
    [Parameter(Mandatory = $true)][string]$Repository,
    [Parameter(Mandatory = $true)][string]$RunId,
    [Parameter(Mandatory = $true)][int]$Attempt,
    [Parameter(Mandatory = $true)][string]$TargetSha,
    [Parameter(Mandatory = $true)][scriptblock]$ReadJson,
    [Parameter(Mandatory = $true)][DateTimeOffset]$Deadline,
    [Parameter(Mandatory = $true)][ref]$ApiCalls,
    [Parameter(Mandatory = $true)][int]$MaxSnapshotRequests
  )
  $rows = @(); $expected = $null
  $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
  for ($page = 1; $page -le 100; $page++) {
    $endpoint = "repos/$Repository/actions/runs/$RunId/attempts/$Attempt/jobs?per_page=100&page=$page"
    $result = $null
    for ($readAttempt = 0; $readAttempt -lt 2; $readAttempt++) {
      $result = Invoke-AgentSnapshotRead -ReadJson $ReadJson -Endpoint $endpoint -Deadline $Deadline -ApiCalls $ApiCalls -MaxRequests $MaxSnapshotRequests
      if ($result.available) { break }
      $readError = [string](Get-CIProperty $result 'error')
      $retryable = $readError -in @('github_api_timeout', 'github_api_server_error', 'github_api_unavailable')
      if (-not $retryable -or $readAttempt -eq 1) { break }
    }
    if ($null -eq $result -or -not $result.available) { throw 'workflow_check_attempt_unavailable' }
    $total = Get-CIProperty $result.value 'total_count'
    $jobsProperty = $result.value.PSObject.Properties['jobs']
    $pageRows = if ($null -ne $jobsProperty) { @($jobsProperty.Value) } else { $null }
    if ($null -eq $total -or [string]$total -notmatch '^\d+$' -or $null -eq $jobsProperty) { throw 'github_snapshot_shape_invalid' }
    if ($null -eq $expected) { $expected = [int]$total }
    if ($expected -ne [int]$total) { throw 'github_snapshot_changed_during_pagination' }
    foreach ($job in $pageRows) {
      $jobId = [string](Get-CIProperty $job 'id')
      if ($jobId -notmatch '^[1-9]\d*$' -or -not $seen.Add($jobId)) { throw 'github_snapshot_duplicate_or_invalid_observation' }
      $checkUrl = [string](Get-CIProperty $job 'check_run_url')
      $checkPattern = '^https://api\.github\.com/repos/' + [regex]::Escape($Repository) + '/check-runs/[1-9]\d*$'
      if ([string](Get-CIProperty $job 'run_id') -ne $RunId -or
          [string](Get-CIProperty $job 'run_attempt') -ne [string]$Attempt -or
          [string](Get-CIProperty $job 'head_sha') -cne $TargetSha -or
          $checkUrl -notmatch $checkPattern) { throw 'workflow_check_attempt_unavailable' }
    }
    $rows += $pageRows
    if ($rows.Count -eq $expected) { break }
    if ($rows.Count -gt $expected -or $pageRows.Count -ne 100 -or $page -eq 100) { throw 'github_snapshot_incomplete' }
  }
  return @($rows)
}

function Get-AgentCISnapshot {
  param([string]$Repository, [string]$TargetSha, [scriptblock]$ReadJson, [DateTimeOffset]$Deadline = ([DateTimeOffset]::UtcNow.AddSeconds(120)), [int64[]]$AuthorityAppIds = @(15368), [hashtable]$JobMetadataCache = $null)
  $observations = @(); $workflows = [ordered]@{}; $cache = @{}; $apiCalls = 0
  $jobCache = if ($null -ne $JobMetadataCache) { $JobMetadataCache } else { @{} }
  $activeJobCache = @{}
  # The recent 125-row PR snapshot needed 15 evidence reads (checks, workflows,
  # run metadata, and attempt jobs). 256 reads allow over 17x that complete
  # observed snapshot, including retries, while placing a deterministic bound
  # on one poll. The existing 1,800-second wait and 10/20/40/60-second capped
  # backoff permit at most 32 nonterminal polls, so evidence reads are bounded
  # to 8,192 for a full wait invocation.
  $maxSnapshotRequests = 256
  try {
    foreach ($kind in @('checks', 'workflows')) {
      $rows = @(); $expected = $null
      for ($page = 1; $page -le 100; $page++) {
        $endpoint = if ($kind -eq 'checks') { "repos/$Repository/commits/$TargetSha/check-runs?filter=all&per_page=100&page=$page" }
          else { "repos/$Repository/actions/runs?head_sha=$TargetSha&per_page=100&page=$page" }
        $result = Invoke-AgentSnapshotRead -ReadJson $ReadJson -Endpoint $endpoint -Deadline $Deadline -ApiCalls ([ref]$apiCalls) -MaxRequests $maxSnapshotRequests
        if (-not $result.available) {
          $reason = [string](Get-CIProperty $result 'error')
          if ($reason -notmatch '^github_(api_(timeout|forbidden|rate_limited|server_error|unavailable)|json_malformed)$') { $reason = 'github_source_unavailable' }
          throw $reason
        }
        $total = Get-CIProperty $result.value 'total_count'
        $field = if ($kind -eq 'checks') { 'check_runs' } else { 'workflow_runs' }
        $property = $result.value.PSObject.Properties[$field]
        $values = if ($null -ne $property) { @($property.Value) } else { $null }
        if ($null -eq $total -or [string]$total -notmatch '^\d+$' -or $null -eq $property -or $null -eq $property.Value) { throw 'github_snapshot_shape_invalid' }
        if ($null -eq $expected) { $expected = [int]$total }
        if ($expected -ne [int]$total) { throw 'github_snapshot_changed_during_pagination' }
        $rows += @($values)
        if ($rows.Count -eq $expected) { break }
        if ($rows.Count -gt $expected -or @($values).Count -ne 100 -or $page -eq 100) { throw 'github_snapshot_incomplete' }
      }
      $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
      foreach ($row in $rows) {
        $rowId = [string](Get-CIProperty $row 'id')
        if ($rowId -notmatch '^[1-9]\d*$' -or -not $seen.Add($rowId)) { throw 'github_snapshot_duplicate_or_invalid_observation' }
        if ($kind -eq 'workflows') { $workflows[$rowId] = $row }
      }
      if ($kind -eq 'checks') { $checks = @($rows) }
    }
    foreach ($check in $checks) {
      if ([DateTimeOffset]::UtcNow -ge $Deadline) { throw 'github_snapshot_deadline_exceeded' }
      $metadata = @{}
      $url = [string](Get-CIProperty $check 'details_url')
      $appId = [string](Get-CIProperty (Get-CIProperty $check 'app') 'id')
      $runPattern = '^https://github\.com/' + [regex]::Escape($Repository) + '/actions/runs/(?<id>\d+)(?:[/?]|$)'
      if ($appId -match '^\d+$' -and [int64]$appId -in $AuthorityAppIds -and $url -match $runPattern) {
        $id = $Matches.id
        if (-not $cache.ContainsKey($id)) {
          $result = Invoke-AgentSnapshotRead -ReadJson $ReadJson -Endpoint "repos/$Repository/actions/runs/$id" -Deadline $Deadline -ApiCalls ([ref]$apiCalls) -MaxRequests $maxSnapshotRequests
          if (-not $result.available) {
            $reason = [string](Get-CIProperty $result 'error')
            if ($reason -notmatch '^github_(api_(timeout|forbidden|rate_limited|server_error|unavailable)|json_malformed)$') { $reason = 'workflow_metadata_unavailable' }
            throw $reason
          }
          $cache[$id] = $result.value
        }
        $run = $cache[$id]
        $latestAttemptValue = [string](Get-CIProperty $run 'run_attempt')
        if ([string](Get-CIProperty $run 'id') -ne $id -or
            [string](Get-CIProperty $run 'head_sha') -cne $TargetSha -or
            $latestAttemptValue -notmatch '^[1-9]\d*$') { throw 'workflow_check_attempt_unavailable' }
        # The list and detail reads can straddle a rerun. Reject inconsistent
        # evidence, and use validated detail to fill gaps in the listing.
        $listedRun = $workflows[$id]
        foreach ($field in @('run_attempt', 'head_sha', 'event', 'name', 'workflow_id')) {
          $listedValue = [string](Get-CIProperty $listedRun $field)
          if ($field -eq 'run_attempt' -and $listedValue -notmatch '^[1-9]\d*$') { continue }
          if ($listedValue -and $listedValue -cne [string](Get-CIProperty $run $field)) { throw 'workflow_check_attempt_unavailable' }
        }
        $workflows[$id] = $run
        foreach ($pair in @(@('event', 'event'), @('workflow_id', 'workflow_id'), @('workflow_name', 'name'),
          @('workflow_run_id', 'id'), @('workflow_run_attempt', 'run_attempt'), @('started_at', 'created_at'))) {
          $metadata[$pair[0]] = [string](Get-CIProperty $run $pair[1])
        }
        # The run endpoint describes its latest attempt, not this check's
        # attempt. Reruns retain old checks; bind each to its own Actions job.
        # Fetch each attempt's paginated job list once, then bind by job id.
        if ([int64]$latestAttemptValue -gt 1) {
          $jobPattern = '^https://github\.com/' + [regex]::Escape($Repository) + '/actions/runs/' + $id + '/job/(?<jobId>[1-9]\d*)(?:[/?]|$)'
          if ($url -notmatch $jobPattern) { throw 'workflow_check_attempt_unavailable' }
          $jobId = $Matches.jobId
          $matchedJobs = @()
          $attemptJobKeys = [Collections.Generic.List[string]]::new()
          for ($attempt = 1; $attempt -le [int]$latestAttemptValue; $attempt++) {
            $jobKey = 'attempt-jobs:' + $Repository + ':' + $id + ':' + $TargetSha + ':' + $attempt
            $attemptJobKeys.Add($jobKey)
            # An active attempt can add jobs between polls. Its job list is
            # reusable only within this snapshot.
            $attemptCache = if ($attempt -eq [int]$latestAttemptValue -and
                [string](Get-CIProperty $run 'status') -cne 'completed') { $activeJobCache } else { $jobCache }
            if ($attemptCache.ContainsKey($jobKey)) {
              $jobs = @($attemptCache[$jobKey])
            } else {
              $jobs = @(Get-AgentJobAttemptSnapshot -Repository $Repository -RunId $id -Attempt $attempt -TargetSha $TargetSha -ReadJson $ReadJson -Deadline $Deadline -ApiCalls ([ref]$apiCalls) -MaxSnapshotRequests $maxSnapshotRequests)
              $attemptCache[$jobKey] = @($jobs)
            }
            $matchedJobs += @($jobs | Where-Object { [string](Get-CIProperty $_ 'id') -ceq $jobId })
          }
          $checkUrl = 'https://api.github.com/repos/' + $Repository + '/check-runs/' + [string](Get-CIProperty $check 'id')
          if ($matchedJobs.Count -ne 1 -or [string](Get-CIProperty $matchedJobs[0] 'run_id') -ne $id -or
              [string](Get-CIProperty $matchedJobs[0] 'check_run_url') -cne $checkUrl) {
            # A completed run's checks and job list may become visible at different times.
            foreach ($attemptJobKey in $attemptJobKeys) { $jobCache.Remove($attemptJobKey) }
            throw 'workflow_check_attempt_unavailable'
          }
          $jobAttempt = [string](Get-CIProperty $matchedJobs[0] 'run_attempt')
          $metadata['workflow_run_attempt'] = $jobAttempt
        }
      }
      $raw = [pscustomobject]@{}
      foreach ($name in @('name', 'head_sha', 'status', 'conclusion', 'started_at', 'completed_at', 'event',
        'workflow_id', 'workflow_name', 'workflow_run_id', 'workflow_run_attempt', 'authority')) {
        $raw | Add-Member -NotePropertyName $name -NotePropertyValue ([string](Get-CIProperty $check $name))
      }
      $raw | Add-Member -NotePropertyName 'check_run_id' -NotePropertyValue ([string](Get-CIProperty $check 'id'))
      $raw | Add-Member -NotePropertyName 'check_suite_id' -NotePropertyValue ([string](Get-CIProperty (Get-CIProperty $check 'check_suite') 'id'))
      foreach ($name in @('id', 'slug', 'name')) {
        $raw | Add-Member -NotePropertyName "app_$name" -NotePropertyValue ([string](Get-CIProperty (Get-CIProperty $check 'app') $name))
      }
      $observations += ConvertTo-AgentCheckObservation -Raw $raw -WorkflowMetadata $metadata
    }
    if ([DateTimeOffset]::UtcNow -ge $Deadline) { throw 'github_snapshot_deadline_exceeded' }
    return [pscustomobject]@{ available = $true; observations = @($observations); workflows = @($workflows.Values); error = ''; apiCalls = $apiCalls }
  } catch {
    # No raw API error/body is retained: it may contain private diagnostics.
    $reason = if ($_.Exception.Message -match '^(github_(api_(timeout|forbidden|rate_limited|server_error|unavailable)|json_malformed|source_unavailable|snapshot_(deadline_exceeded|request_limit|shape_invalid|changed_during_pagination|incomplete|duplicate_or_invalid_observation))|workflow_metadata_unavailable|workflow_check_attempt_unavailable)$') { $_.Exception.Message } else { 'github_snapshot_invalid' }
    return [pscustomobject]@{ available = $false; observations = @(); workflows = @(); error = $reason; apiCalls = $apiCalls }
  }
}

function Get-AgentCIState {
  param([object]$Snapshot, [object[]]$Policies, [string]$TargetSha)
  $results = @()
  if (-not $Snapshot.available) { return [pscustomobject]@{ state = 'source_unavailable'; ready = $false; terminal = $false; results = @(); reason = $Snapshot.error } }
  foreach ($policy in $Policies) {
    $authority = Get-AgentRequiredCheckAuthority -RequiredName $policy.context
    if (-not $authority.configured) {
      $resolution = [pscustomobject]@{ status = 'AMBIGUOUS'; reason = 'required_check_authority_unconfigured'; selected = $null; candidates = @(); ignored = @() }
    } else {
      $app = if ($null -ne $policy.integration_id) { [int64]$policy.integration_id } else { [int64]0 }
      $resolution = Resolve-AgentRequiredCheck -Observations @($Snapshot.observations) -RequiredName $policy.context -TargetSha $TargetSha -AuthorityEvent $authority.event -AuthorityWorkflowName $authority.workflow_name -AuthorityAppId $app
    }
    $state = if ($resolution.status -eq 'PASS') { 'complete' }
      elseif ($null -ne $resolution.selected -and $resolution.status -eq 'FAIL') { 'failed' }
      elseif ($null -ne $resolution.selected) { if ($resolution.selected.status -eq 'queued') { 'queued' } else { 'running' } }
      elseif ($resolution.status -eq 'AMBIGUOUS') { 'unknown' }
      else { 'workflow_not_observed' }
    if ($null -eq $resolution.selected -and $authority.configured) {
      $eligible = @($Snapshot.workflows | Where-Object { $_.head_sha -eq $TargetSha -and $_.event -eq $authority.event -and $_.name -eq $authority.workflow_name } | Sort-Object created_at -Descending)
      if ($eligible.Count -gt 0) {
        $latest = $eligible[0]
        $state = switch ([string]$latest.status) {
          'queued' { 'queued' }; 'requested' { 'queued' }; 'pending' { 'queued' }
          'in_progress' { 'running' }; 'waiting' { 'waiting' }
          'completed' { 'failed' }; default { 'unknown' }
        }
      }
    }
    # A later eligible run may still have zero jobs. Keep the resolver's
    # selected check, but do not certify an older success over that run.
    if ($resolution.status -eq 'PASS' -and $authority.configured) {
      $selected = $resolution.selected
      $selectedTime = Get-AgentObservationTimestamp -Observation $selected
      $latest = $Snapshot.workflows | Where-Object {
        if ($_.head_sha -ne $TargetSha -or $_.event -ne $authority.event -or $_.name -ne $authority.workflow_name) { return $false }
        if ([string](Get-CIProperty $_ 'id') -eq [string]$selected.workflow_run_id) {
          $attempt = [string](Get-CIProperty $_ 'run_attempt')
          return $attempt -match '^[1-9]\d*$' -and [int64]$attempt -gt [int64]$selected.workflow_run_attempt
        }
        $created = [DateTimeOffset]::MinValue
        return [DateTimeOffset]::TryParse([string](Get-CIProperty $_ 'created_at'), [ref]$created) -and $created -gt $selectedTime
      } | Sort-Object created_at -Descending | Select-Object -First 1
      if ($null -ne $latest) {
        $state = switch ([string]$latest.status) {
          'queued' { 'queued' }; 'requested' { 'queued' }; 'pending' { 'queued' }
          'in_progress' { 'running' }; 'waiting' { 'waiting' }
          'completed' { 'failed' }; default { 'unknown' }
        }
        $resolution.status = if ($state -eq 'failed') { 'FAIL' } else { 'BLOCKED' }
        $resolution.reason = 'newer_authoritative_workflow_without_current_check'
      }
    }
    $results += [pscustomobject]@{ name = $policy.context; state = $state; resolution = $resolution }
  }
  $state = if ($results.Count -eq 0) { 'unknown' }
    elseif (@($results | Where-Object state -eq 'failed').Count -gt 0) { 'failed' }
    elseif (@($results | Where-Object state -ne 'complete').Count -eq 0) { 'complete' }
    else { [string](@($results | Where-Object state -ne 'complete')[0].state) }
  return [pscustomobject]@{ state = $state; ready = $state -eq 'complete'; terminal = $state -in @('complete', 'failed'); results = @($results); reason = $state }
}

function Resolve-AgentTargetRef {
  param([AllowNull()][object]$Ref, [string]$Repository, [string]$Branch)
  $object = Get-CIProperty $Ref 'object'
  $sha = Get-CIProperty $object 'sha'
  $valid = (Get-CIProperty $Ref 'ref') -ceq "refs/heads/$Branch" -and
    (Get-CIProperty $Ref 'url') -ceq "https://api.github.com/repos/$Repository/git/refs/heads/$Branch" -and
    (Get-CIProperty $object 'type') -ceq 'commit' -and
    $sha -is [string] -and $sha -cmatch '^[a-f0-9]{40}$'
  return [pscustomobject]@{ valid = $valid; sha = $(if ($valid) { $sha } else { '' }); reason = $(if ($valid) { '' } else { 'base_source_unavailable' }) }
}

function Test-AgentCandidateIdentity {
  param([AllowNull()][object]$Candidate, [string]$HeadSha, [string]$BaseSha, [bool]$StrictBaseFreshness = $true, [string]$BaseBranch = '')
  $reason = if ($null -eq $Candidate) { 'candidate_source_unavailable' }
    elseif ([string]$Candidate.headRefOid -ne $HeadSha) { 'candidate_head_superseded' }
    elseif ($StrictBaseFreshness -and [string]$Candidate.baseRefOid -ne $BaseSha) { 'execution_base_superseded' }
    elseif ($BaseBranch -and [string](Get-CIProperty $Candidate 'baseRefName') -cne $BaseBranch) { 'unexpected_pr_base_branch' }
    elseif ([string]$Candidate.state -ne 'OPEN') { 'pr_not_open' }
    elseif ([bool]$Candidate.isDraft) { 'pr_is_draft' }
    elseif ([bool]$Candidate.isCrossRepository) { 'cross_repository_pr' }
    elseif ([string]$Candidate.mergeable -ne 'MERGEABLE') { 'pr_not_mergeable' }
    else { '' }
  return [pscustomobject]@{ valid = [string]::IsNullOrEmpty($reason); reason = $reason }
}

function Wait-AgentCIState {
  param([scriptblock]$ReadState, [scriptblock]$ReadCandidate,
    [scriptblock]$Now = { [DateTimeOffset]::UtcNow }, [scriptblock]$Sleep = { param($Seconds) Start-Sleep -Seconds $Seconds },
    # Optional bounded peer wait. Normal audit invocations take one snapshot.
    [ValidateRange(0, 3600)][int]$TimeoutSeconds = 1800, [ValidateRange(1, 60)][int]$DelaySeconds = 10)
  $deadline = (& $Now).AddSeconds($TimeoutSeconds); $attempts = 0; $last = $null
  while ($true) {
    if ((& $Now) -ge $deadline) { break }
    $identity = & $ReadCandidate $deadline
    if (-not $identity.valid) { return [pscustomobject]@{ ready = $false; attempts = $attempts; reason = $identity.reason; last = $last } }
    if ((& $Now) -ge $deadline) { break }
    $last = & $ReadState $deadline; $attempts++
    if ($last.terminal -or $last.state -in @('workflow_not_observed', 'waiting', 'unknown')) {
      # Bind readiness again after evidence retrieval, including zero-work waits.
      $identity = & $ReadCandidate $deadline
      return [pscustomobject]@{ ready = $last.ready -and $identity.valid; attempts = $attempts; reason = $(if ($identity.valid) { $last.reason } else { $identity.reason }); last = $last }
    }
    $remaining = ($deadline - (& $Now)).TotalSeconds
    if ($remaining -le 0) { break }
    $backoff = [Math]::Min(60, $DelaySeconds * [Math]::Pow(2, [Math]::Min(3, $attempts - 1)))
    & $Sleep ([Math]::Min($backoff, $remaining))
  }
  return [pscustomobject]@{ ready = $false; attempts = $attempts; reason = $(if ($null -ne $last -and $last.state -eq 'source_unavailable') { $last.reason } else { 'required_check_wait_timeout' }); last = $last }
}

Export-ModuleMember -Function Get-AgentCISnapshot, Get-AgentCIState, Resolve-AgentTargetRef, Test-AgentCandidateIdentity, Wait-AgentCIState
