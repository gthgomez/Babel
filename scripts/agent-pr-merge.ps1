[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][int]$PR,
  [Parameter(Mandatory = $true)][string]$ReviewedHeadSha,
  [Parameter(Mandatory = $true)][string]$RepoRoot,
  [string]$BaseSha = '',
  [string]$MergeMethod = 'squash',
  [string]$RiskTier = 'GREEN',
  [string]$AutonomousReviewEvidencePath = '',
  [string]$BuilderIdentity = '',
  [ValidateRange(0, 1800)][int]$CheckWaitSeconds = 0,
  [string[]]$ConstituentHeadSha = @()
)

# Bounded exact-head merge executor. It never decides merge readiness itself:
# the base-rooted trusted gate is the sole authority. This wrapper only performs
# the merge when the gate certifies the exact reviewed head and the live PR state
# still agrees, binding the merge with --match-head-commit. At most one merge
# request is sent. The authenticated PR state and commit verify what landed.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ghCommand = (Get-Command gh -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
Import-Module (Join-Path $PSScriptRoot 'agent-main-ruleset.psm1') -Force

function Get-BabelJsonProperty {
  param([AllowNull()][object]$Object, [Parameter(Mandatory = $true)][string]$Name)
  if ($null -eq $Object) { return $null }
  $property = $Object.PSObject.Properties[$Name]
  if ($null -eq $property) { return $null }
  return $property.Value
}

# Return the text of the last complete top-level JSON object in $Text, so a gate
# that emits progress lines before its result is still parsed correctly.
function Get-BabelLastJsonObject {
  param([AllowNull()][string]$Text)
  if ([string]::IsNullOrWhiteSpace($Text)) { return $null }
  $depth = 0
  $start = -1
  $inString = $false
  $escaped = $false
  $last = $null
  for ($index = 0; $index -lt $Text.Length; $index++) {
    $character = $Text[$index]
    if ($inString) {
      if ($escaped) { $escaped = $false }
      elseif ($character -eq '\') { $escaped = $true }
      elseif ($character -eq '"') { $inString = $false }
      continue
    }
    if ($character -eq '"') { $inString = $true; continue }
    if ($character -eq '{') {
      if ($depth -eq 0) { $start = $index }
      $depth++
    } elseif ($character -eq '}') {
      if ($depth -gt 0) {
        $depth--
        if ($depth -eq 0 -and $start -ge 0) {
          $candidate = $Text.Substring($start, $index - $start + 1)
          try { $null = $candidate | ConvertFrom-Json -ErrorAction Stop; $last = $candidate } catch { # incomplete JSON fragment: keep scanning for the next balanced object
          }
          $start = -1
        }
      }
    }
  }
  return $last
}

function Get-BabelLastExitCode {
  $variable = Get-Variable -Name LASTEXITCODE -Scope Global -ErrorAction SilentlyContinue
  if ($null -eq $variable) { return 0 }
  return [int]$variable.Value
}

# Read the effective rule for main. A missing or invalid value cannot prove
# that GitHub will atomically reject a merge if its qualified base moves.
function Get-BabelJsonFromGh {
  param([Parameter(Mandatory = $true)][string]$Endpoint)
  try {
    $captured = & $ghCommand api $Endpoint 2>&1
    if ((Get-BabelLastExitCode) -ne 0) { return [pscustomobject]@{ available = $false; value = $null } }
    $value = ($captured -join "`n") | ConvertFrom-Json -NoEnumerate -ErrorAction Stop
    return [pscustomobject]@{ available = $true; value = $value }
  } catch { return [pscustomobject]@{ available = $false; value = $null } }
}

function Get-BabelConfiguredMainRuleset {
  $list = Get-BabelJsonFromGh -Endpoint 'repos/gthgomez/Babel/rulesets?per_page=100'
  if (-not $list.available -or $list.value -isnot [array]) { return [pscustomobject]@{ available = $false; reason = 'active_ruleset_unreadable'; id = '' ; strict = $null } }
  $candidates = @($list.value | Where-Object { [string](Get-BabelJsonProperty -Object $_ -Name 'name') -ceq 'protect-main' -and [string](Get-BabelJsonProperty -Object $_ -Name 'enforcement') -ceq 'active' })
  $id = if ($candidates.Count -eq 1) { [string](Get-BabelJsonProperty -Object $candidates[0] -Name 'id') } else { '' }
  if ($candidates.Count -ne 1 -or [string]::IsNullOrWhiteSpace($id)) { return [pscustomobject]@{ available = $false; reason = 'active_protect_main_ruleset_missing_or_ambiguous'; id = ''; strict = $null } }
  $detail = Get-BabelJsonFromGh -Endpoint "repos/gthgomez/Babel/rulesets/$id"
  if (-not $detail.available) { return [pscustomobject]@{ available = $false; reason = 'active_ruleset_detail_unreadable'; id = $id; strict = $null } }
  $value = $detail.value
  if ([string](Get-BabelJsonProperty -Object $value -Name 'id') -cne $id -or [string](Get-BabelJsonProperty -Object $value -Name 'name') -cne 'protect-main' -or [string](Get-BabelJsonProperty -Object $value -Name 'enforcement') -cne 'active' -or
      [string](Get-BabelJsonProperty -Object $value -Name 'source') -cne 'gthgomez/Babel' -or [string](Get-BabelJsonProperty -Object $value -Name 'source_type') -cne 'Repository') {
    return [pscustomobject]@{ available = $false; reason = 'active_ruleset_identity_mismatch'; id = $id; strict = $null }
  }
  $rules = Get-BabelJsonProperty -Object $value -Name 'rules'
  $statusRules = @($rules | Where-Object { [string](Get-BabelJsonProperty -Object $_ -Name 'type') -ceq 'required_status_checks' })
  if ($statusRules.Count -ne 1) { return [pscustomobject]@{ available = $false; reason = 'active_ruleset_required_status_rule_missing_or_ambiguous'; id = $id; strict = $null } }
  $strict = Get-BabelJsonProperty -Object (Get-BabelJsonProperty -Object $statusRules[0] -Name 'parameters') -Name 'strict_required_status_checks_policy'
  if ($strict -isnot [bool]) { return [pscustomobject]@{ available = $false; reason = 'configured_main_strict_unavailable'; id = $id; strict = $null } }
  return [pscustomobject]@{ available = $true; reason = ''; id = $id; strict = $strict }
}

function Get-BabelStrictFreshness {
  param([Parameter(Mandatory = $true)][string]$ExpectedRulesetId, [Parameter(Mandatory = $true)][bool]$ConfiguredStrict)
  $effective = Get-BabelJsonFromGh -Endpoint 'repos/gthgomez/Babel/rules/branches/main'
  if (-not $effective.available) { return [pscustomobject]@{ available = $false; state = 'effective_main_rules_unavailable'; strict = $null; eligible = $false; ruleset_id = $null } }
  $binding = Resolve-AgentEffectiveMainRuleset -Rules $effective.value -ExpectedRepository 'gthgomez/Babel' -ConfiguredRulesetId $ExpectedRulesetId -ConfiguredStrict $ConfiguredStrict
  return [pscustomobject]@{ available = $true; state = [string]$binding.state; strict = $binding.strict; eligible = [bool]$binding.merge_eligible; ruleset_id = $binding.ruleset_id }
}

function Write-BabelBlocked {
  param([Parameter(Mandatory = $true)][AllowEmptyCollection()][string[]]$Blockers)
  $unique = @($Blockers | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Unique)
  $payload = [ordered]@{ status = 'BLOCKED'; blockers = @($unique) }
  Write-Output ($payload | ConvertTo-Json -Compress -Depth 6)
  exit 1
}

function Get-BabelHostedCommit {
  param([string]$Sha)
  if ($Sha -cnotmatch '^[a-f0-9]{40}$') { return $null }
  $url = "repos/gthgomez/Babel/git/commits/$Sha"
  try {
    $captured = & $ghCommand api $url 2>&1
    if ((Get-BabelLastExitCode) -ne 0) { return $null }
    $commit = ($captured -join "`n") | ConvertFrom-Json -ErrorAction Stop
  } catch { return $null }
  $tree = [string](Get-BabelJsonProperty -Object (Get-BabelJsonProperty -Object $commit -Name 'tree') -Name 'sha')
  $parents = @((Get-BabelJsonProperty -Object $commit -Name 'parents') | ForEach-Object {
    [string](Get-BabelJsonProperty -Object $_ -Name 'sha')
  })
  if ((Get-BabelJsonProperty -Object $commit -Name 'sha') -cne $Sha -or
      (Get-BabelJsonProperty -Object $commit -Name 'url') -cne "https://api.github.com/$url" -or
      $tree -cnotmatch '^[a-f0-9]{40}$' -or $parents.Count -eq 0 -or
      @($parents | Where-Object { $_ -cnotmatch '^[a-f0-9]{40}$' }).Count -ne 0) { return $null }
  return [pscustomobject]@{ tree = $tree; parents = $parents }
}

function Write-BabelMergeOutcome {
  param(
    [string]$Status,
    [int]$ExitCode,
    [string]$CommitSha = '',
    [string]$TreeSha = '',
    [string]$Reason = ''
  )
  $result = [ordered]@{ status = $Status; pr = [int]$PR; head_sha = $ReviewedHeadSha }
  if ($CommitSha) { $result.merge_commit_sha = $CommitSha }
  if ($TreeSha) { $result.tree_sha = $TreeSha }
  if ($Reason) { $result.reason = $Reason }
  Write-Output ($result | ConvertTo-Json -Compress -Depth 6)
  exit $ExitCode
}

function Get-BabelLiveTarget {
  # Resolve only the authenticated target repository/ref; never a candidate SHA.
  $captured = & $ghCommand api 'repos/gthgomez/Babel/git/ref/heads/main' 2>&1
  if ((Get-BabelLastExitCode) -ne 0) { Write-BabelBlocked @('base_source_unavailable') }
  $json = Get-BabelLastJsonObject -Text ((@($captured) | ForEach-Object { [string]$_ }) -join "`n")
  $target = $null
  try { $target = $json | ConvertFrom-Json -ErrorAction Stop } catch { Write-BabelBlocked @('base_source_unavailable') }
  $object = Get-BabelJsonProperty -Object $target -Name 'object'
  $sha = Get-BabelJsonProperty -Object $object -Name 'sha'
  if ((Get-BabelJsonProperty -Object $target -Name 'ref') -cne 'refs/heads/main' -or
      (Get-BabelJsonProperty -Object $target -Name 'url') -cne 'https://api.github.com/repos/gthgomez/Babel/git/refs/heads/main' -or
      (Get-BabelJsonProperty -Object $object -Name 'type') -cne 'commit' -or
      $sha -isnot [string] -or $sha -cnotmatch '^[a-f0-9]{40}$') { Write-BabelBlocked @('base_source_unavailable') }
  return $sha
}

$priorNoReplaceObjects = [Environment]::GetEnvironmentVariable('GIT_NO_REPLACE_OBJECTS', 'Process')
$priorGraftFile = [Environment]::GetEnvironmentVariable('GIT_GRAFT_FILE', 'Process')
$mergeInvoked = $false
$mergedObserved = $false
$landedSha = ''
try {
  # Keep replacement objects and legacy graft metadata out of both the trusted
  # base launcher and any local constituent ancestry check.
  $env:GIT_NO_REPLACE_OBJECTS = '1'
  $env:GIT_GRAFT_FILE = if ($IsWindows) { 'NUL' } else { '/dev/null' }
  if ($MergeMethod -notin @('merge', 'squash', 'rebase')) { Write-BabelBlocked @('merge_method_invalid') }
  if ($ReviewedHeadSha -notmatch '^[0-9a-fA-F]{40}$') { Write-BabelBlocked @('reviewed_head_sha_invalid') }
  $ReviewedHeadSha = $ReviewedHeadSha.ToLowerInvariant()
  # The comma-delimited form works with pwsh -File as well as native arrays.
  $constituents = @($ConstituentHeadSha | ForEach-Object { $_ -split ',' })
  if (@($constituents | Where-Object { $_ -notmatch '^[0-9a-fA-F]{40}$' -or $_ -eq $ReviewedHeadSha }).Count -gt 0) {
    Write-BabelBlocked @('constituent_head_sha_invalid')
  }
  if ($constituents.Count -gt 0) {
    if (-not $PSBoundParameters.ContainsKey('MergeMethod')) { $MergeMethod = 'merge' }
    if ($MergeMethod -ne 'merge') { Write-BabelBlocked @('stack_requires_merge_method') }
  }
  # GitHub reports the final rewritten commit for rebase, which does not bind
  # its direct parent to the qualified base. This executor verifies merge/squash.
  if ($MergeMethod -eq 'rebase') { Write-BabelBlocked @('merge_rebase_unsupported') }

  $resolvedRepo = $null
  try { $resolvedRepo = (Resolve-Path -LiteralPath $RepoRoot -ErrorAction Stop).Path } catch { Write-BabelBlocked @('repo_root_invalid') }

  # R is recorded provenance; B is the authenticated target; P is frozen to B.
  # A caller-selected candidate SHA can never select the evaluator source.
  if (-not [string]::IsNullOrWhiteSpace($BaseSha) -and $BaseSha -notmatch '^[0-9a-fA-F]{40}$') { Write-BabelBlocked @('merge_base_sha_invalid') }
  $resolvedBaseSha = ''
    $baseViewText = ''
    $baseViewExit = 0
    try {
      $baseViewCaptured = & $ghCommand pr view ([string]$PR) --repo 'gthgomez/Babel' --json 'number,state,baseRefOid,baseRefName,headRefOid,mergeCommit' 2>&1
      $baseViewExit = Get-BabelLastExitCode
      $baseViewText = (@($baseViewCaptured) | ForEach-Object { [string]$_ }) -join "`n"
    } catch {
      Write-BabelBlocked @('merge_base_sha_unavailable')
    }
    if ($baseViewExit -ne 0) { Write-BabelBlocked @('merge_base_sha_unavailable') }
    $baseViewJsonText = Get-BabelLastJsonObject -Text $baseViewText
    if ([string]::IsNullOrWhiteSpace($baseViewJsonText)) { Write-BabelBlocked @('merge_base_sha_unavailable') }
    $baseView = $null
    try { $baseView = $baseViewJsonText | ConvertFrom-Json -ErrorAction Stop } catch { Write-BabelBlocked @('merge_base_sha_unavailable') }
    if ([string](Get-BabelJsonProperty -Object $baseView -Name 'number') -ne [string]$PR) { Write-BabelBlocked @('pr_view_identity_mismatch') }
    if ((Get-BabelJsonProperty -Object $baseView -Name 'baseRefName') -cne 'main') { Write-BabelBlocked @('unexpected_pr_base_branch') }
    if ((Get-BabelJsonProperty -Object $baseView -Name 'state') -ceq 'MERGED') {
      $priorMerge = [string](Get-BabelJsonProperty -Object (Get-BabelJsonProperty -Object $baseView -Name 'mergeCommit') -Name 'oid')
      if ($priorMerge -cnotmatch '^[a-f0-9]{40}$') { Write-BabelMergeOutcome -Status 'MERGED_UNVERIFIED' -ExitCode 1 -Reason 'post_merge_sha_unavailable' }
      if ((Get-BabelJsonProperty -Object $baseView -Name 'headRefOid') -cne $ReviewedHeadSha) {
        Write-BabelMergeOutcome -Status 'MERGED_UNVERIFIED' -ExitCode 1 -CommitSha $priorMerge -Reason 'post_merge_identity_mismatch'
      }
      Write-BabelMergeOutcome -Status 'ALREADY_MERGED' -ExitCode 1 -CommitSha $priorMerge -Reason 'pr_already_merged_before_attempt'
    }
    $recordedBaseSha = [string](Get-BabelJsonProperty -Object $baseView -Name 'baseRefOid')
    if ($recordedBaseSha -notmatch '^[0-9a-fA-F]{40}$') { Write-BabelBlocked @('merge_base_sha_unavailable') }
  $resolvedBaseSha = Get-BabelLiveTarget
  if (-not [string]::IsNullOrWhiteSpace($BaseSha) -and -not [string]::Equals($BaseSha, $resolvedBaseSha, [StringComparison]::OrdinalIgnoreCase)) { Write-BabelBlocked @('merge_base_sha_mismatch') }

  # Reject a known non-mergeable repository policy before launching the full
  # trusted gate. This is diagnostic only: the same policy is re-read after the
  # gate immediately before the single expected-head merge request.
  $earlyConfiguredRuleset = Get-BabelConfiguredMainRuleset
  if (-not $earlyConfiguredRuleset.available) { Write-BabelBlocked @([string]$earlyConfiguredRuleset.reason) }
  $earlyFreshness = Get-BabelStrictFreshness -ExpectedRulesetId $earlyConfiguredRuleset.id -ConfiguredStrict $earlyConfiguredRuleset.strict
  if (-not $earlyFreshness.eligible) { Write-BabelBlocked @([string]$earlyFreshness.state) }
  if (-not $earlyConfiguredRuleset.strict) { Write-BabelBlocked @('configured_main_strict_disabled') }
  $preflightRulesetId = [string]$earlyConfiguredRuleset.id

  # The launcher itself must come from the authenticated trusted target. Never run
  # a candidate checkout's launcher or a caller-selected script.
  $gitPath = (Get-Command git -ErrorAction Stop).Source
  $trustedLauncher = Join-Path ([IO.Path]::GetTempPath()) ('babel-merge-launcher-' + [guid]::NewGuid().ToString('N') + '.ps1')
  try {
    $baseType = & $gitPath -C $resolvedRepo --no-replace-objects cat-file -t $resolvedBaseSha 2>$null
    if ($LASTEXITCODE -ne 0 -or [string]($baseType -join "`n").Trim() -cne 'commit') {
      & $gitPath -C $resolvedRepo fetch --no-tags origin $resolvedBaseSha 2>$null | Out-Null
      if ($LASTEXITCODE -ne 0) { Write-BabelBlocked @('trusted_merge_base_unavailable') }
      $baseType = & $gitPath -C $resolvedRepo --no-replace-objects cat-file -t $resolvedBaseSha 2>$null
      if ($LASTEXITCODE -ne 0 -or [string]($baseType -join "`n").Trim() -cne 'commit') { Write-BabelBlocked @('trusted_merge_base_unavailable') }
    }
    $launcherContent = & $gitPath -C $resolvedRepo --no-replace-objects show ("{0}:scripts/trusted-merge-gate.ps1" -f $resolvedBaseSha) 2>$null
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace(($launcherContent -join "`n"))) { Write-BabelBlocked @('trusted_merge_launcher_unavailable') }
    Set-Content -LiteralPath $trustedLauncher -Value ($launcherContent -join "`n") -Encoding utf8NoBOM
  } catch { Write-BabelBlocked @('trusted_merge_launcher_unavailable') }

  $gateParameters = @{
    PR                          = [int]$PR
    BaseSha                     = $resolvedBaseSha
    RepoRoot                    = $resolvedRepo
    ReviewedHeadSha             = $ReviewedHeadSha
    RiskTier                    = $RiskTier
    AutonomousReviewEvidencePath = $AutonomousReviewEvidencePath
    BuilderIdentity             = $BuilderIdentity
    OutputFormat                = 'json'
  }
  # Zero preserves the legacy immutable launcher's documented default. A
  # requested nonzero wait must be supported by that trusted base or fail closed.
  if ($CheckWaitSeconds -ne 0) { $gateParameters.CheckWaitSeconds = $CheckWaitSeconds }
  $gateOutput = ''
  $gateExit = 0
  try {
    $captured = & $trustedLauncher @gateParameters 2>&1
    $gateExit = Get-BabelLastExitCode
    $gateOutput = (@($captured) | ForEach-Object { [string]$_ }) -join "`n"
  } catch {
    Write-BabelBlocked @('merge_gate_invocation_failed')
  }

  $gateJsonText = Get-BabelLastJsonObject -Text $gateOutput
  if ([string]::IsNullOrWhiteSpace($gateJsonText)) { Write-BabelBlocked @('merge_gate_output_unreadable') }
  $gate = $null
  try { $gate = $gateJsonText | ConvertFrom-Json -ErrorAction Stop } catch { Write-BabelBlocked @('merge_gate_output_unreadable') }
  if ($null -eq $gate) { Write-BabelBlocked @('merge_gate_output_unreadable') }

  $gateStatus = [string](Get-BabelJsonProperty -Object $gate -Name 'status')
  $gateMergeReady = Get-BabelJsonProperty -Object $gate -Name 'mergeReady'
  $sha = Get-BabelJsonProperty -Object $gate -Name 'sha'
  $gateBlockers = @()
  if ($gateExit -ne 0) { $gateBlockers += 'merge_gate_failed' }
  if ($gateStatus -ne 'MERGE_READY') { $gateBlockers += 'merge_gate_not_ready' }
  if ($gateMergeReady -ne $true) { $gateBlockers += 'merge_gate_not_ready' }
  if (-not [string]::Equals([string](Get-BabelJsonProperty -Object $gate -Name 'repository'), 'gthgomez/Babel', [StringComparison]::OrdinalIgnoreCase)) { $gateBlockers += 'merge_gate_repository_mismatch' }
  $gatePr = Get-BabelJsonProperty -Object $gate -Name 'pr'
  if ([string](Get-BabelJsonProperty -Object $gatePr -Name 'number') -ne [string]$PR) { $gateBlockers += 'merge_gate_pr_mismatch' }
  if (-not [string]::Equals([string](Get-BabelJsonProperty -Object $sha -Name 'baseHead'), $recordedBaseSha, [StringComparison]::OrdinalIgnoreCase)) { $gateBlockers += 'merge_gate_base_mismatch' }
  foreach ($binding in @('liveTargetHead', 'fetchedTargetHead', 'trustedPolicySha')) {
    if ([string](Get-BabelJsonProperty -Object $sha -Name $binding) -cne $resolvedBaseSha) { $gateBlockers += 'merge_gate_base_mismatch' }
  }
  foreach ($gateSha in @(
      (Get-BabelJsonProperty -Object $sha -Name 'reviewedHead'),
      (Get-BabelJsonProperty -Object $sha -Name 'prHead'),
      (Get-BabelJsonProperty -Object $sha -Name 'remoteHead'),
      (Get-BabelJsonProperty -Object $sha -Name 'ciHead')
    )) {
    if (-not [string]::Equals([string]$gateSha, [string]$ReviewedHeadSha, [StringComparison]::OrdinalIgnoreCase)) {
      $gateBlockers += 'merge_gate_sha_mismatch'
      break
    }
  }
  if ($gateBlockers.Count -gt 0) { Write-BabelBlocked @($gateBlockers | Select-Object -Unique) }

  foreach ($constituent in $constituents) {
    $type = & $gitPath -C $resolvedRepo --no-replace-objects cat-file -t $constituent 2>$null
    if ($LASTEXITCODE -ne 0 -or $type -cne 'commit') { Write-BabelBlocked @('constituent_head_unavailable') }
    & $gitPath -C $resolvedRepo --no-replace-objects merge-base --is-ancestor $constituent $ReviewedHeadSha
    if ($LASTEXITCODE -ne 0) { Write-BabelBlocked @('constituent_head_not_ancestor') }
  }

  # Re-read live state so a PR that changed after the gate ran can never be
  # merged on the strength of stale certification.
  $viewExit = 0
  $viewText = ''
  try {
    $viewCaptured = & $ghCommand pr view ([string]$PR) --repo 'gthgomez/Babel' --json 'state,headRefOid,baseRefOid,baseRefName,isDraft,mergeable,mergeStateStatus,potentialMergeCommit' 2>&1
    $viewExit = Get-BabelLastExitCode
    $viewText = (@($viewCaptured) | ForEach-Object { [string]$_ }) -join "`n"
  } catch {
    Write-BabelBlocked @('pr_view_failed')
  }
  if ($viewExit -ne 0) { Write-BabelBlocked @('pr_view_failed') }
  $viewJsonText = Get-BabelLastJsonObject -Text $viewText
  if ([string]::IsNullOrWhiteSpace($viewJsonText)) { Write-BabelBlocked @('pr_view_unreadable') }
  $view = $null
  try { $view = $viewJsonText | ConvertFrom-Json -ErrorAction Stop } catch { Write-BabelBlocked @('pr_view_unreadable') }
  $viewBlockers = @()
  $liveHead = [string](Get-BabelJsonProperty -Object $view -Name 'headRefOid')
  $liveState = [string](Get-BabelJsonProperty -Object $view -Name 'state')
  $isDraft = Get-BabelJsonProperty -Object $view -Name 'isDraft'
  $mergeable = [string](Get-BabelJsonProperty -Object $view -Name 'mergeable')
  $mergeState = [string](Get-BabelJsonProperty -Object $view -Name 'mergeStateStatus')
  if ($liveState -ne 'OPEN') { $viewBlockers += 'pr_not_open' }
  if (-not [string]::Equals($liveHead, [string]$ReviewedHeadSha, [StringComparison]::OrdinalIgnoreCase)) { $viewBlockers += 'pr_head_mismatch' }
  if (-not [string]::Equals([string](Get-BabelJsonProperty -Object $view -Name 'baseRefOid'), $recordedBaseSha, [StringComparison]::OrdinalIgnoreCase)) { $viewBlockers += 'pr_base_mismatch' }
  if ((Get-BabelJsonProperty -Object $view -Name 'baseRefName') -cne 'main') { $viewBlockers += 'unexpected_pr_base_branch' }
  if ($isDraft -ne $false) { $viewBlockers += 'pr_is_draft' }
  if ($mergeable -ne 'MERGEABLE') { $viewBlockers += 'pr_not_mergeable' }
  if ($mergeState -ne 'CLEAN') { $viewBlockers += 'pr_merge_state_not_clean' }
  if ($viewBlockers.Count -gt 0) { Write-BabelBlocked @($viewBlockers | Select-Object -Unique) }
  $potentialSha = [string](Get-BabelJsonProperty -Object (Get-BabelJsonProperty -Object $view -Name 'potentialMergeCommit') -Name 'oid')
  $expected = Get-BabelHostedCommit -Sha $potentialSha
  if ($null -eq $expected) { Write-BabelBlocked @('expected_merge_commit_unavailable') }
  if (($expected.parents -join ':') -cne "${resolvedBaseSha}:${ReviewedHeadSha}") {
    Write-BabelBlocked @('expected_merge_commit_parents_mismatch')
  }
  # GitHub's merge API compares the head only. Require server-side freshness to
  # guard the gap between the final target read and the request. A post-merge
  # tree comparison can detect a bad integration only after it has landed.
  $finalConfiguredRuleset = Get-BabelConfiguredMainRuleset
  if (-not $finalConfiguredRuleset.available -or $finalConfiguredRuleset.id -cne $preflightRulesetId -or -not $finalConfiguredRuleset.strict) {
    Write-BabelBlocked @('merge_gate_freshness_policy_changed')
  }
  $strictFreshness = Get-BabelStrictFreshness -ExpectedRulesetId $finalConfiguredRuleset.id -ConfiguredStrict $finalConfiguredRuleset.strict
  if (-not $strictFreshness.eligible) { Write-BabelBlocked @([string]$strictFreshness.state) }
  $gatePolicy = Get-BabelJsonProperty -Object $gate -Name 'repositoryPolicy'
  $gateStrict = Get-BabelJsonProperty -Object $gatePolicy -Name 'strictRequiredStatusChecksPolicy'
  $gateRulesetId = [string](Get-BabelJsonProperty -Object $gatePolicy -Name 'rulesetId')
  $gateEffectiveState = [string](Get-BabelJsonProperty -Object $gatePolicy -Name 'effectiveMainRulesetState')
  $gateEffectiveId = [string](Get-BabelJsonProperty -Object $gatePolicy -Name 'effectiveMainRulesetId')
  $gateEffectiveStrict = Get-BabelJsonProperty -Object $gatePolicy -Name 'effectiveMainStrictRequiredStatusChecksPolicy'
  if ($gateStrict -isnot [bool] -or -not $gateStrict -or $gateRulesetId -cne $preflightRulesetId -or
      $gateEffectiveState -cne 'effective_main_strict_enabled' -or $gateEffectiveId -cne $preflightRulesetId -or
      $gateEffectiveStrict -isnot [bool] -or -not $gateEffectiveStrict) { Write-BabelBlocked @('merge_gate_freshness_policy_changed') }
  # The receipt binds exactly the qualified base even when a remote update
  # would produce the same integration tree.
  if ((Get-BabelLiveTarget) -cne $resolvedBaseSha) { Write-BabelBlocked @('live_target_changed') }

  $mergeInvoked = $true
  $mergeExit = 1
  try {
    & $ghCommand pr merge ([string]$PR) --repo 'gthgomez/Babel' --match-head-commit $ReviewedHeadSha "--$MergeMethod" | Out-Null
    $mergeExit = Get-BabelLastExitCode
  } catch { # A command error can lose the response after GitHub commits the merge.
  }

  $postView = $null
  try {
    $captured = & $ghCommand pr view ([string]$PR) --repo 'gthgomez/Babel' --json 'number,state,baseRefName,headRefOid,mergeCommit' 2>&1
    if ((Get-BabelLastExitCode) -eq 0) { $postView = ($captured -join "`n") | ConvertFrom-Json -ErrorAction Stop }
  } catch { }
  if ($null -eq $postView -or [string](Get-BabelJsonProperty -Object $postView -Name 'number') -ne [string]$PR) {
    Write-BabelMergeOutcome -Status 'MERGE_UNVERIFIED' -ExitCode 1 -Reason 'post_merge_state_unavailable'
  }
  $postState = [string](Get-BabelJsonProperty -Object $postView -Name 'state')
  if ($postState -cne 'MERGED') {
    if ($mergeExit -ne 0 -and $postState -cin @('OPEN', 'CLOSED')) { Write-BabelBlocked @('merge_failed') }
    Write-BabelMergeOutcome -Status 'MERGE_UNVERIFIED' -ExitCode 1 -Reason 'post_merge_not_merged'
  }

  $mergedObserved = $true
  $landedSha = [string](Get-BabelJsonProperty -Object (Get-BabelJsonProperty -Object $postView -Name 'mergeCommit') -Name 'oid')
  if ($landedSha -cnotmatch '^[a-f0-9]{40}$') {
    Write-BabelMergeOutcome -Status 'MERGED_UNVERIFIED' -ExitCode 1 -Reason 'post_merge_sha_unavailable'
  }
  if ((Get-BabelJsonProperty -Object $postView -Name 'baseRefName') -cne 'main' -or
      (Get-BabelJsonProperty -Object $postView -Name 'headRefOid') -cne $ReviewedHeadSha) {
    Write-BabelMergeOutcome -Status 'MERGED_UNVERIFIED' -ExitCode 1 -CommitSha $landedSha -Reason 'post_merge_identity_mismatch'
  }
  $actual = Get-BabelHostedCommit -Sha $landedSha
  if ($null -eq $actual) {
    Write-BabelMergeOutcome -Status 'MERGED_UNVERIFIED' -ExitCode 1 -CommitSha $landedSha -Reason 'post_merge_commit_unavailable'
  }
  if ($actual.tree -cne $expected.tree) {
    Write-BabelMergeOutcome -Status 'MERGED_UNVERIFIED' -ExitCode 1 -CommitSha $landedSha -TreeSha $actual.tree -Reason 'post_merge_tree_mismatch'
  }
  $actualParents = $actual.parents -join ':'
  if (($MergeMethod -eq 'merge' -and $actualParents -cne "${resolvedBaseSha}:${ReviewedHeadSha}") -or
      ($MergeMethod -eq 'squash' -and $actualParents -cne $resolvedBaseSha)) {
    Write-BabelMergeOutcome -Status 'MERGED_UNVERIFIED' -ExitCode 1 -CommitSha $landedSha -TreeSha $actual.tree -Reason 'post_merge_commit_parents_mismatch'
  }
  $status = if ($mergeExit -eq 0) { 'MERGED' } else { 'ALREADY_MERGED' }
  Write-BabelMergeOutcome -Status $status -ExitCode 0 -CommitSha $landedSha -TreeSha $actual.tree
} catch {
  if ($mergedObserved) {
    Write-BabelMergeOutcome -Status 'MERGED_UNVERIFIED' -ExitCode 1 -CommitSha $landedSha -Reason 'post_merge_verification_exception'
  }
  if ($mergeInvoked) { Write-BabelMergeOutcome -Status 'MERGE_UNVERIFIED' -ExitCode 1 -Reason 'post_merge_verification_exception' }
  Write-BabelBlocked @('merge_executor_exception')
} finally {
  [Environment]::SetEnvironmentVariable('GIT_NO_REPLACE_OBJECTS', $priorNoReplaceObjects, 'Process')
  [Environment]::SetEnvironmentVariable('GIT_GRAFT_FILE', $priorGraftFile, 'Process')
  if ($null -ne (Get-Variable -Name trustedLauncher -ErrorAction SilentlyContinue)) {
    # Cleanup cannot replace the already determined merge result or encourage
    # a duplicate merge. Keep the failure visible without changing permissions.
    try {
      Remove-Item -LiteralPath $trustedLauncher -Force -ErrorAction Stop
    } catch {
      Write-Warning 'merge_executor_cleanup_failed: temporary trusted launcher could not be removed; merge outcome is unchanged.' -WarningAction Continue
    }
  }
}
