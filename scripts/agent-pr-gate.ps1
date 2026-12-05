[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][int]$PR,
  [string]$RepoRoot = (Join-Path $PSScriptRoot '..'),
  [string]$GitPath = '',
  [string]$GhPath = '',
  [string]$ExpectedRemote = 'origin',
  [string]$ExpectedRepository = 'gthgomez/Babel',
  [string]$ExpectedBaseBranch = 'main',
  [string]$ExpectedExecutionBaseSha = '',
  [string]$ReviewedHeadSha = '',
  [ValidateSet('GREEN', 'YELLOW', 'RED', 'BLACK', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL')][string]$RiskTier = 'GREEN',
  [string]$AutonomousReviewEvidencePath = '',
  [string]$BuilderIdentity = 'codex-implementation',
  [switch]$AuditOnly,
  [string[]]$RequiredCheck = @(),
  [string[]]$AllowedPath = @(),
  [switch]$RequireIsolatedWorktree,
  [ValidateRange(0, 1800)][int]$CheckWaitSeconds = 0,
  [ValidateSet('json', 'text')][string]$OutputFormat = 'json'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

Import-Module (Join-Path $PSScriptRoot 'agent-git-common.psm1') -Force
Import-Module (Join-Path $PSScriptRoot 'agent-pr-gate-common.psm1') -Force
Import-Module (Join-Path $PSScriptRoot 'agent-pr-gate-evidence.psm1') -Force
Import-Module (Join-Path $PSScriptRoot 'agent-main-ruleset.psm1') -Force

$resolvedRepoRoot = $null
$ghResolvedPath = $GhPath
$checks = [ordered]@{}
$blockers = @()
$warnings = @()
$localHead = $null
$originMain = $null
$prView = $null
$rulesetPolicy = $null
$executionBase = ''
$liveBaseSha = ''
$ciSnapshot = [pscustomobject]@{ available = $false; observations = @(); workflows = @(); error = 'not_checked'; apiCalls = 0 }
$ciEvaluation = [pscustomobject]@{ state = 'not_checked'; results = @() }
$requiredChecksReady = [pscustomobject]@{ ready = $false; attempts = 0; reason = 'not_checked' }
$strictBaseFreshness = $true
$immutableCIJobs = @{}
$integrationOverlap = [pscustomobject]@{ available = $false; overlap = @(); error = 'not_evaluated' }

function Add-AgentCheck {
  param([Parameter(Mandatory = $true)][string]$Name, [Parameter(Mandatory = $true)][bool]$Passed, [string]$Blocker = '')
  $checks[$Name] = $Passed
  if (-not $Passed -and -not [string]::IsNullOrWhiteSpace($Blocker)) { $script:blockers += $Blocker }
}

function Get-AgentLaneRank {
  param([Parameter(Mandatory = $true)][string]$Lane)
  switch ($Lane.ToUpperInvariant()) {
    'GREEN' { return 0 }; 'LOW' { return 0 }
    'YELLOW' { return 1 }; 'MEDIUM' { return 1 }
    'RED' { return 2 }; 'HIGH' { return 2 }; 'CRITICAL' { return 2 }
    'BLACK' { return 3 }
    default { throw "Unsupported risk lane: $Lane" }
  }
}

function ConvertTo-AgentRiskLane {
  param([Parameter(Mandatory = $true)][string]$Lane)
  switch ($Lane.ToUpperInvariant()) {
    'LOW' { return 'GREEN' }; 'MEDIUM' { return 'YELLOW' }
    'HIGH' { return 'RED' }; 'CRITICAL' { return 'RED' }
    default { return $Lane.ToUpperInvariant() }
  }
}

function Get-AgentLocalValue {
  param([AllowNull()][object]$Object, [Parameter(Mandatory = $true)][string]$Name)
  if ($null -eq $Object -or $null -eq $Object.PSObject.Properties[$Name]) { return $null }
  return $Object.PSObject.Properties[$Name].Value
}

function Get-AgentJsonFromGh {
  param([Parameter(Mandatory = $true)][string[]]$Arguments, [DateTimeOffset]$Deadline = ([DateTimeOffset]::UtcNow.AddSeconds(15)))
  $remaining = [Math]::Floor(($Deadline - [DateTimeOffset]::UtcNow).TotalSeconds)
  if ($remaining -lt 1) { return [pscustomobject]@{ available = $false; value = $null; error = 'github_api_timeout' } }
  $result = Invoke-AgentGh -GhPath $ghResolvedPath -RepoRoot $resolvedRepoRoot -Arguments $Arguments -TimeoutSeconds ([Math]::Min(15, $remaining))
  if ($result.exitCode -ne 0) { return [pscustomobject]@{ available = $false; value = $null; error = $(if ($result.exitCode -eq 124) { 'github_api_timeout' } elseif ($result.text -match 'HTTP 403') { 'github_api_forbidden' } elseif ($result.text -match 'HTTP 429|rate limit') { 'github_api_rate_limited' } elseif ($result.text -match 'HTTP 5\d\d') { 'github_api_server_error' } else { 'github_api_unavailable' }) } }
  try { return [pscustomobject]@{ available = $true; value = ($result.stdout | ConvertFrom-Json); raw = [string]$result.stdout; error = '' } }
  catch { return [pscustomobject]@{ available = $false; value = $null; error = 'github_json_malformed' } }
}

function Get-AgentRulesetPolicy {
  $listResult = Get-AgentJsonFromGh -Arguments @('api', "repos/$ExpectedRepository/rulesets?per_page=100")
  if (-not $listResult.available) { return [pscustomobject]@{ available = $false; error = 'active_ruleset_unreadable' } }
  $candidates = @($listResult.value | Where-Object { [string](Get-AgentLocalValue -Object $_ -Name 'name') -eq 'protect-main' -and [string](Get-AgentLocalValue -Object $_ -Name 'enforcement') -eq 'active' })
  $candidateId = if ($candidates.Count -eq 1) { [string](Get-AgentLocalValue -Object $candidates[0] -Name 'id') } else { '' }
  if ($candidates.Count -ne 1 -or [string]::IsNullOrWhiteSpace($candidateId)) { return [pscustomobject]@{ available = $false; error = if ($candidates.Count -eq 0) { 'active_protect_main_ruleset_missing' } else { 'active_protect_main_ruleset_ambiguous' } } }
  $candidate = $candidates[0]
  $detailResult = Get-AgentJsonFromGh -Arguments @('api', "repos/$ExpectedRepository/rulesets/$candidateId")
  if (-not $detailResult.available) { return [pscustomobject]@{ available = $false; error = 'active_ruleset_detail_unreadable'; id = $candidateId } }
  $detail = $detailResult.value
  if ([string](Get-AgentLocalValue -Object $detail -Name 'id') -cne $candidateId -or [string](Get-AgentLocalValue -Object $detail -Name 'name') -cne 'protect-main' -or
      [string](Get-AgentLocalValue -Object $detail -Name 'enforcement') -cne 'active' -or [string](Get-AgentLocalValue -Object $detail -Name 'source') -cne $ExpectedRepository -or
      [string](Get-AgentLocalValue -Object $detail -Name 'source_type') -cne 'Repository') {
    return [pscustomobject]@{ available = $false; error = 'active_ruleset_identity_mismatch'; id = $candidateId }
  }
  $detailRules = Get-AgentLocalValue -Object $detail -Name 'rules'
  $pullRules = @($detailRules | Where-Object { [string](Get-AgentLocalValue -Object $_ -Name 'type') -eq 'pull_request' })
  $statusRules = @($detailRules | Where-Object { [string](Get-AgentLocalValue -Object $_ -Name 'type') -eq 'required_status_checks' })
  if ($pullRules.Count -ne 1 -or $statusRules.Count -ne 1) { return [pscustomobject]@{ available = $false; error = 'active_ruleset_required_rules_ambiguous_or_missing'; id = [string]$candidate.id } }
  $pullRule = $pullRules[0]
  $statusRule = $statusRules[0]
  $statusParameters = Get-AgentLocalValue -Object $statusRule -Name 'parameters'
  $strictStatusChecks = Get-AgentLocalValue -Object $statusParameters -Name 'strict_required_status_checks_policy'
  $effectiveResult = Get-AgentJsonFromGh -Arguments @('api', "repos/$ExpectedRepository/rules/branches/$ExpectedBaseBranch")
  $effectiveRules = $null
  if ($effectiveResult.available) {
    try { $effectiveRules = ConvertFrom-Json -InputObject $effectiveResult.raw -NoEnumerate -ErrorAction Stop }
    catch { $effectiveResult.available = $false; $effectiveResult.error = 'github_json_malformed' }
  }
  $effectiveBinding = Resolve-AgentEffectiveMainRuleset -Rules $effectiveRules -ExpectedRepository $ExpectedRepository -ConfiguredRulesetId $candidateId -ConfiguredStrict ($strictStatusChecks -is [bool] -and $strictStatusChecks)
  $statusEntries = Get-AgentLocalValue -Object $statusParameters -Name 'required_status_checks'
  $requiredStatusCheckPolicies = @($statusEntries | ForEach-Object {
      $context = Get-AgentLocalValue -Object $_ -Name 'context'
      $integrationValue = Get-AgentLocalValue -Object $_ -Name 'integration_id'
      $integrationId = $null
      if ($null -ne $integrationValue -and [string]$integrationValue -match '^\d+$') { $integrationId = [int64]$integrationValue }
      [pscustomobject][ordered]@{ context = [string]$context; integration_id = $integrationId }
    })
  return [pscustomobject][ordered]@{
    available = $true; id = [int64]$detail.id; name = [string]$detail.name; enforcement = [string]$detail.enforcement
    required_approving_review_count = [int]$pullRule.parameters.required_approving_review_count
    required_review_thread_resolution = [bool]$pullRule.parameters.required_review_thread_resolution
    require_code_owner_review = [bool]$pullRule.parameters.require_code_owner_review
    allowed_merge_methods = @($pullRule.parameters.allowed_merge_methods | ForEach-Object { [string]$_ })
    strict_required_status_checks_policy = if ($strictStatusChecks -is [bool]) { $strictStatusChecks } else { $null }
    effective_main_ruleset_state = if (-not $effectiveResult.available -and $effectiveResult.error -eq 'github_json_malformed') { 'effective_main_rules_malformed' } elseif (-not $effectiveResult.available) { 'effective_main_rules_unavailable' } else { [string]$effectiveBinding.state }
    effective_main_rules_error = if (-not $effectiveResult.available) { [string]$effectiveResult.error } else { '' }
    effective_main_ruleset_id = $effectiveBinding.ruleset_id
    effective_main_ruleset_applied = [bool]$effectiveBinding.applied
    effective_main_strict_required_status_checks_policy = $effectiveBinding.strict
    effective_main_merge_eligible = [bool]$effectiveBinding.merge_eligible
    required_status_checks = @($requiredStatusCheckPolicies | ForEach-Object { [string]$_.context })
    required_status_check_policies = @($requiredStatusCheckPolicies)
    # GitHub may omit bypass_actors for a token that can read the ruleset
    # definition but cannot enumerate its actor identities. Avoid strict-mode
    # property errors; the live ruleset remains independently captured and
    # verified by the release evidence checks.
    bypass_actors = if ($null -eq (Get-AgentLocalValue -Object $detail -Name 'bypass_actors')) { @() } else { @((Get-AgentLocalValue -Object $detail -Name 'bypass_actors')) }
  }
}

function Get-AgentCurrentCandidateIdentity {
  param(
    [DateTimeOffset]$Deadline = ([DateTimeOffset]::UtcNow.AddSeconds(30))
  )
  $current = Get-AgentJsonFromGh -Deadline $Deadline -Arguments @('pr', 'view', [string]$PR, '--repo', $ExpectedRepository, '--json', $prFields)
  if (-not $current.available) { return [pscustomobject]@{ valid = $false; reason = 'candidate_source_unavailable' } }
  # Recorded base remains provenance; target freshness is a separate live read.
  $identity = Test-AgentCandidateIdentity -Candidate $current.value -HeadSha $prHead -BaseSha $prBase -BaseBranch $ExpectedBaseBranch
  if (-not $identity.valid) { return $identity }
  $main = Get-AgentJsonFromGh -Deadline $Deadline -Arguments @('api', "repos/$ExpectedRepository/git/ref/heads/$ExpectedBaseBranch")
  if (-not $main.available) { return [pscustomobject]@{ valid = $false; reason = 'base_source_unavailable' } }
  $target = Resolve-AgentTargetRef -Ref $main.value -Repository $ExpectedRepository -Branch $ExpectedBaseBranch
  if (-not $target.valid) { return $target }
  if ($target.sha -cne $liveBaseSha) { return [pscustomobject]@{ valid = $false; reason = 'live_target_changed' } }
  return $identity
}

function Get-AgentCurrentCISnapshot {
  param([DateTimeOffset]$Deadline = ([DateTimeOffset]::UtcNow.AddSeconds(60)))
  $appIds = @($requiredCheckPolicies | Where-Object { $null -ne $_.integration_id -and [int64]$_.integration_id -gt 0 } | ForEach-Object { [int64]$_.integration_id })
  Get-AgentCISnapshot -Repository $ExpectedRepository -TargetSha $prHead -Deadline $Deadline -AuthorityAppIds $appIds -JobMetadataCache $immutableCIJobs -ReadJson {
    param($Endpoint)
    Get-AgentJsonFromGh -Deadline $Deadline -Arguments @('api', $Endpoint)
  }
}

function Wait-AgentRequiredChecksReady {
  $peers = @($requiredCheckPolicies | Where-Object { $_.context -ine 'trusted-control-plane' })
  if ($peers.Count -eq 0) { return [pscustomobject]@{ ready = $true; attempts = 0; reason = 'no_peer_checks_to_wait_for' } }
  Wait-AgentCIState -ReadCandidate { param($Deadline) Get-AgentCurrentCandidateIdentity -Deadline $Deadline } -ReadState {
    param($Deadline)
    $snapshot = Get-AgentCurrentCISnapshot -Deadline $Deadline
    Get-AgentCIState -Snapshot $snapshot -Policies $peers -TargetSha $prHead
  } -TimeoutSeconds $CheckWaitSeconds -DelaySeconds 10
}

function Get-AgentReviewThreadStatus {
  $parts = $ExpectedRepository.Split('/', 2)
  if ($parts.Count -ne 2) { return [pscustomobject]@{ available = $false; resolved = $false; count = 0; error = 'repository_slug_invalid' } }
  $after = $null
  $pages = @()
  do {
    if ($null -eq $after) {
      $query = 'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{isResolved} pageInfo{hasNextPage endCursor}}}}}'
      $arguments = @('api', 'graphql', '-f', "query=$query", '-F', "owner=$($parts[0])", '-F', "name=$($parts[1])", '-F', "number=$PR")
    } else {
      $query = 'query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$after){nodes{isResolved} pageInfo{hasNextPage endCursor}}}}}'
      $arguments = @('api', 'graphql', '-f', "query=$query", '-F', "owner=$($parts[0])", '-F', "name=$($parts[1])", '-F', "number=$PR", '-f', "after=$after")
    }
    $result = Get-AgentJsonFromGh -Arguments $arguments
    if (-not $result.available) {
      $errorCode = if ($result.error -eq 'github_json_malformed') { 'review_threads_malformed' } else { 'review_threads_unreadable' }
      return [pscustomobject]@{ available = $false; resolved = $false; count = 0; error = $errorCode }
    }
    $graph = $result.value
    $data = Get-AgentLocalValue -Object $graph -Name 'data'
    $repository = Get-AgentLocalValue -Object $data -Name 'repository'
    $pullRequest = Get-AgentLocalValue -Object $repository -Name 'pullRequest'
    $reviewThreads = Get-AgentLocalValue -Object $pullRequest -Name 'reviewThreads'
    $pageInfo = if ($null -ne $reviewThreads) { Get-AgentLocalValue -Object $reviewThreads -Name 'pageInfo' } else { $null }
    $nodesProperty = if ($null -ne $reviewThreads) { $reviewThreads.PSObject.Properties['nodes'] } else { $null }
    if ($null -eq $nodesProperty -or $null -eq $pageInfo) { return [pscustomobject]@{ available = $false; resolved = $false; count = 0; error = 'review_threads_shape_invalid' } }
    $pages += $reviewThreads
    $hasNext = [bool](Get-AgentLocalValue -Object $pageInfo -Name 'hasNextPage')
    $nextCursor = [string](Get-AgentLocalValue -Object $pageInfo -Name 'endCursor')
    if ($hasNext -and [string]::IsNullOrWhiteSpace($nextCursor)) { return [pscustomobject]@{ available = $false; resolved = $false; count = 0; error = 'review_threads_pagination_incomplete' } }
    $after = if ($hasNext) { $nextCursor } else { $null }
  } while ($null -ne $after)
  return Resolve-AgentReviewThreadPages -Pages $pages
}

function Get-AgentLatestApprovalCount {
  param([Parameter(Mandatory = $true)][object]$PRData)
  $latest = @{}
  $reviews = Get-AgentLocalValue -Object $PRData -Name 'reviews'
  foreach ($review in @($reviews)) {
    $author = [string](Get-AgentLocalValue -Object $review.author -Name 'login')
    if ([string]::IsNullOrWhiteSpace($author)) { continue }
    $submitted = [string](Get-AgentLocalValue -Object $review -Name 'submittedAt')
    if (-not $latest.ContainsKey($author) -or $submitted -gt [string]$latest[$author].submittedAt) { $latest[$author] = $review }
  }
  return @($latest.Values | Where-Object { [string]$_.state -eq 'APPROVED' }).Count
}

function Read-AgentAutonomousReviewEvidence {
  param(
    [Parameter(Mandatory = $true)][string]$BaseSha,
    [Parameter(Mandatory = $true)][string]$HeadSha,
    [Parameter(Mandatory = $true)][int]$MinimumReviewCount
  )
  $path = $AutonomousReviewEvidencePath
  $evidence = $null
  if (-not [string]::IsNullOrWhiteSpace($path)) {
    if (-not [IO.Path]::IsPathRooted($path)) { $path = Join-Path $resolvedRepoRoot $path }
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return [pscustomobject]@{ path = $path; valid = $false; errors = @('autonomous_review_evidence_missing'); reviewCount = 0 } }
    try { $evidence = Get-Content -Raw -LiteralPath $path | ConvertFrom-Json } catch { return [pscustomobject]@{ path = $path; valid = $false; errors = @('autonomous_review_evidence_malformed'); reviewCount = 0 } }
    $transportError = Get-AgentEvidenceTransportError -Document $evidence
    if ($null -ne $transportError) { return [pscustomobject]@{ path = $path; valid = $false; errors = @($transportError); reviewCount = 0 } }
    if ($evidence -isnot [pscustomobject]) { return [pscustomobject]@{ path = $path; valid = $false; errors = @('autonomous_review_evidence_malformed'); reviewCount = 0 } }
  }
  $numstatResult = Invoke-AgentGit -GitPath $GitPath -RepoRoot $resolvedRepoRoot -Arguments @('diff', '--no-ext-diff', '--no-textconv', '--numstat', "$BaseSha...$HeadSha")
  if ($numstatResult.exitCode -ne 0) { return [pscustomobject]@{ path = $path; valid = $false; errors = @('autonomous_review_numstat_unavailable'); reviewCount = 0 } }
  $expectedDigest = Get-AgentNumstatDigest -NumstatLines @($numstatResult.output)
  # The file is only a cache. Reconstruct the latest round from live GitHub
  # metadata so a local builder cannot fabricate/choose an older envelope.
  try {
    $metadata = Get-AgentJsonFromGh -Arguments @('api', "repos/$ExpectedRepository")
    if (-not $metadata.available -or $metadata.value.full_name -ine $ExpectedRepository -or $metadata.value.owner.type -cne 'User' -or [string]$metadata.value.owner.id -notmatch '^[1-9][0-9]*$') { throw 'Owner identity unavailable.' }
    $publisherId = [string]$metadata.value.owner.id
    $comments = @(); $page = 1
    while ($true) {
      $response = Get-AgentJsonFromGh -Arguments @('api', "repos/$ExpectedRepository/issues/$PR/comments?per_page=100&page=$page")
      if (-not $response.available) { throw 'Comments unavailable.' }
      $comments += @($response.value)
      if (@($response.value).Count -lt 100) { break }
      $page++
    }
    $liveBundle = Select-AgentHostReviewBundle -Comments $comments -Repository $ExpectedRepository -PR $PR -BaseSha $BaseSha -HeadSha $HeadSha -PublisherId $publisherId
    if ($null -eq $evidence) {
      $evidence = $liveBundle
      $transportError = Get-AgentEvidenceTransportError -Document $evidence
      if ($null -ne $transportError) { return [pscustomobject]@{ path = ''; valid = $false; errors = @($transportError); reviewCount = 0 } }
    } elseif (($liveBundle | ConvertTo-Json -Depth 40 -Compress) -cne ($evidence | ConvertTo-Json -Depth 40 -Compress)) { throw 'Live handoff differs.' }
  } catch {
    return [pscustomobject]@{ path = $path; valid = $false; errors = @('controller_review_live_provenance_mismatch'); reviewCount = 0 }
  }
  $scopeResult = Invoke-AgentGit -GitPath $GitPath -RepoRoot $resolvedRepoRoot -Arguments @('-c', 'core.quotepath=false', 'diff', '--no-ext-diff', '--no-textconv', '--name-only', "$BaseSha...$HeadSha")
  try { $exactDiff = Get-AgentExactDiffCoverage -GitPath $GitPath -RepoRoot $resolvedRepoRoot -BaseSha $BaseSha -HeadSha $HeadSha }
  catch { return [pscustomobject]@{ path = $path; valid = $false; errors = @('controller_review_live_diff_unavailable'); reviewCount = 0 } }
  $candidateDigest = if ($null -ne $evidence.PSObject.Properties['candidate_digest']) { [string]$evidence.candidate_digest } elseif ($null -ne $evidence.handoff.PSObject.Properties['candidate_digest']) { [string]$evidence.handoff.candidate_digest } else { '' }
  $validation = Test-AgentControllerReviewEvidenceBundle -Bundle $evidence -Repository $ExpectedRepository -PR $PR -BaseSha $BaseSha -HeadSha $HeadSha -BuilderIdentity $BuilderIdentity -ExpectedNumstatDigest $expectedDigest -MinimumReviewCount $MinimumReviewCount -PublisherId $publisherId -ExpectedScope @($scopeResult.output) -ExpectedCandidateDigest $candidateDigest -ExpectedDiffSha256 $exactDiff.sha256 -ExpectedDiffLines $exactDiff.lines
  if ($validation.valid) {
    # Every V3 reviewer of Babel must run from the exact previously trusted
    # base controller, independent of reviewer model or vendor.
    $sourceShas = @($evidence.handoff.reviews | ForEach-Object {
      if ($null -ne $_.PSObject.Properties['harness'] -and $_.harness.source_sha) { [string]$_.harness.source_sha }
      elseif ($null -ne $_.PSObject.Properties['runtime'] -and $null -ne $_.runtime.PSObject.Properties['source_sha']) { [string]$_.runtime.source_sha }
    } | Where-Object { [bool]$_ } | Select-Object -Unique)
    if ($ExpectedRepository -ieq 'gthgomez/Babel' -and $sourceShas.Count -eq 0) {
      $validation.valid = $false
      $validation.errors += 'autonomous_evidence_harness_source_missing'
    }
    foreach ($sourceSha in $sourceShas) {
      $sourceType = Invoke-AgentGit -GitPath $GitPath -RepoRoot $resolvedRepoRoot -Arguments @('--no-replace-objects', 'cat-file', '-t', $sourceSha)
      if ($sourceType.exitCode -ne 0 -or $sourceType.text.Trim() -cne 'commit' -or $sourceSha -cne $BaseSha) {
        $validation.valid = $false
        $validation.errors += 'autonomous_evidence_controller_source_not_exact_base'
      }
    }
  }
  return [pscustomobject]@{ path = $path; valid = [bool]$validation.valid; errors = @($validation.errors); reviewCount = [int]$validation.reviewCount }
}

try {
  $resolvedRepoRoot = (Resolve-Path -LiteralPath $RepoRoot -ErrorAction Stop).Path
  $envState = Set-AgentNonInteractiveEnvironment
  if ([string]::IsNullOrWhiteSpace($GitPath)) { $GitPath = Get-AgentCommandPath -Name 'git' }
  if ([string]::IsNullOrWhiteSpace($ghResolvedPath)) { try { $ghResolvedPath = Get-AgentCommandPath -Name 'gh' } catch { $ghResolvedPath = '' } }
  $gitAvailable = Test-Path -LiteralPath $GitPath -PathType Leaf
  Add-AgentCheck -Name 'GIT_EXECUTABLE' -Passed $gitAvailable -Blocker 'git_executable_unavailable'
  if (-not $gitAvailable) { throw "Git executable not found: $GitPath" }
  $ghAvailable = -not [string]::IsNullOrWhiteSpace($ghResolvedPath) -and (Test-Path -LiteralPath $ghResolvedPath -PathType Leaf)
  Add-AgentCheck -Name 'GH_EXECUTABLE' -Passed $ghAvailable -Blocker 'gh_executable_unavailable'
  $authOk = $false
  if ($ghAvailable) {
    # `gh auth status` reports local login state, which is not the same as
    # proving that the Actions token can perform the API read this gate needs.
    $authResult = Invoke-AgentGh -GhPath $ghResolvedPath -RepoRoot $resolvedRepoRoot -Arguments @('api', "repos/$ExpectedRepository", '--jq', '.full_name') -TimeoutSeconds 15
    $authOk = $authResult.exitCode -eq 0 -and [string]::Equals($authResult.stdout.Trim(), $ExpectedRepository, [StringComparison]::OrdinalIgnoreCase)
  }
  Add-AgentCheck -Name 'AUTH_OK' -Passed $authOk -Blocker 'github_auth_failed'
  $remoteUrl = Get-AgentRemoteUrl -GitPath $GitPath -RepoRoot $resolvedRepoRoot -Remote $ExpectedRemote
  $remoteSlug = Get-AgentRemoteSlug -RemoteUrl $remoteUrl
  $remoteOk = [string]::Equals($remoteSlug, $ExpectedRepository, [StringComparison]::OrdinalIgnoreCase)
  Add-AgentCheck -Name 'REMOTE_OK' -Passed $remoteOk -Blocker 'unexpected_origin_repository'
  Add-AgentCheck -Name 'REMOTE_CREDENTIAL_FREE' -Passed (Test-AgentRemoteCredentialFree -RemoteUrl $remoteUrl) -Blocker 'token_bearing_remote_url'
  $localHead = Get-AgentGitText -GitPath $GitPath -RepoRoot $resolvedRepoRoot -Arguments @('rev-parse', 'HEAD')
  Add-AgentCheck -Name 'LOCAL_HEAD_KNOWN' -Passed (Test-AgentShaValue $localHead) -Blocker 'local_head_unknown'
  $topology = Get-AgentWorktreeTopology -GitPath $GitPath -RepoRoot $resolvedRepoRoot
  $reviewedHead = if ([string]::IsNullOrWhiteSpace($ReviewedHeadSha)) { $localHead } else { $ReviewedHeadSha }
  # The trusted workflow materializes the candidate as a detached, isolated
  # worktree on purpose. A detached head is only acceptable there, and only
  # when the materialized commit is the exact reviewed head; canonical
  # operator checkouts must still sit on a branch.
  $materializedCandidate = $RequireIsolatedWorktree -and $topology.available -and $topology.isolated -and
    (Test-AgentShaValue $localHead) -and (Test-AgentShaValue $reviewedHead) -and
    [string]::Equals($localHead, $reviewedHead, [StringComparison]::OrdinalIgnoreCase)
  $branchResult = Invoke-AgentGit -GitPath $GitPath -RepoRoot $resolvedRepoRoot -Arguments @('symbolic-ref', '--quiet', '--short', 'HEAD')
  $localBranch = if ($branchResult.exitCode -eq 0) { $branchResult.text.Trim() } else { '' }
  Add-AgentCheck -Name 'ON_BRANCH' -Passed ((-not [string]::IsNullOrWhiteSpace($localBranch)) -or $materializedCandidate) -Blocker 'detached_head'
  $status = Get-AgentStatusSnapshot -GitPath $GitPath -RepoRoot $resolvedRepoRoot
  Add-AgentCheck -Name 'WORKTREE_CLEAN' -Passed ($status.commandOk -and $status.clean) -Blocker 'dirty_worktree'
  if ($RequireIsolatedWorktree) {
    Add-AgentCheck -Name 'WORKTREE_ISOLATED' -Passed ($topology.available -and $topology.isolated) -Blocker 'isolated_worktree_required'
  } else {
    Add-AgentCheck -Name 'WORKTREE_ISOLATED' -Passed $true
    if (-not ($topology.available -and $topology.isolated)) { $warnings += 'canonical_checkout_allowed_unless_require_isolated_worktree_is_set' }
  }
  $originMain = Get-AgentGitText -GitPath $GitPath -RepoRoot $resolvedRepoRoot -Arguments @('rev-parse', "$ExpectedRemote/$ExpectedBaseBranch")
  Add-AgentCheck -Name 'BASE_SHA_AVAILABLE' -Passed (Test-AgentShaValue $originMain) -Blocker 'base_sha_unavailable'

  $repoView = $null
  if ($ghAvailable -and $authOk) {
    $repoResult = Get-AgentJsonFromGh -Arguments @('repo', 'view', $ExpectedRepository, '--json', 'nameWithOwner,defaultBranchRef')
    if ($repoResult.available) { $repoView = $repoResult.value }
    Add-AgentCheck -Name 'EXPECTED_REPO' -Passed ($null -ne $repoView -and [string]::Equals([string]$repoView.nameWithOwner, $ExpectedRepository, [StringComparison]::OrdinalIgnoreCase)) -Blocker 'github_repository_metadata_mismatch'
    $prFields = 'number,url,state,isDraft,baseRefName,baseRefOid,headRefName,headRefOid,mergeable,mergeStateStatus,reviewDecision,reviews,isCrossRepository,headRepositoryOwner,headRepository'
    $prResult = Get-AgentJsonFromGh -Arguments @('pr', 'view', [string]$PR, '--repo', $ExpectedRepository, '--json', $prFields)
    if ($prResult.available) { $prView = $prResult.value }
  } else { Add-AgentCheck -Name 'EXPECTED_REPO' -Passed $false -Blocker 'github_repository_not_checked' }
  $prAvailable = $null -ne $prView
  Add-AgentCheck -Name 'PR_READABLE' -Passed $prAvailable -Blocker 'pull_request_not_readable'
  $prHead = if ($prAvailable) { [string]$prView.headRefOid } else { '' }
  $prBase = if ($prAvailable) { [string]$prView.baseRefOid } else { '' }
  # Read-only helpers never mutate shared refs. The caller fetches once in a
  # separate operation when live base evidence actually differs.
  $liveRead = if ($authOk) { Get-AgentJsonFromGh -Arguments @('api', "repos/$ExpectedRepository/git/ref/heads/$ExpectedBaseBranch") } else { [pscustomobject]@{ available = $false } }
  $liveTarget = if ($liveRead.available) { Resolve-AgentTargetRef -Ref $liveRead.value -Repository $ExpectedRepository -Branch $ExpectedBaseBranch } else { [pscustomobject]@{ valid = $false; sha = '' } }
  $liveBaseSha = $liveTarget.sha
  Add-AgentCheck -Name 'LIVE_TARGET_READABLE' -Passed ([bool]$liveTarget.valid) -Blocker 'base_source_unavailable'
  Add-AgentCheck -Name 'REMOTE_BASE_CURRENT' -Passed ($liveTarget.valid -and (Test-AgentShaValue $originMain) -and $liveBaseSha -ceq $originMain) -Blocker 'remote_base_stale_fetch_required'
  $executionBase = if ([string]::IsNullOrWhiteSpace($ExpectedExecutionBaseSha)) { $originMain } else { $ExpectedExecutionBaseSha }
  $rulesetPolicy = if ($ghAvailable -and $authOk) { Get-AgentRulesetPolicy } else {
    [pscustomobject]@{ available = $false; error = 'active_ruleset_unreadable'; required_review_thread_resolution = $false; required_approving_review_count = -1; required_status_checks = @(); required_status_check_policies = @(); strict_required_status_checks_policy = $null; id = $null; name = $null; enforcement = $null }
  }
  $strictBaseFreshness = $rulesetPolicy.available -and [bool]$rulesetPolicy.strict_required_status_checks_policy -and [bool]$rulesetPolicy.effective_main_merge_eligible
  if ($rulesetPolicy.available -and $rulesetPolicy.effective_main_ruleset_state -ne 'effective_main_strict_enabled') {
    $blockers += [string]$rulesetPolicy.effective_main_ruleset_state
  }
  $executionBaseValid = (Test-AgentShaValue $executionBase)
  # P is the actual materialized evaluator source, never the recorded PR base.
  $trustedExecutionBaseBound = $executionBaseValid -and $liveTarget.valid -and $executionBase -ceq $liveBaseSha
  $executionBaseCurrent = $trustedExecutionBaseBound -and $executionBase -ceq $originMain
  Add-AgentCheck -Name 'TRUSTED_EXECUTION_BASE_BOUND' -Passed $trustedExecutionBaseBound -Blocker 'execution_base_superseded'
  Add-AgentCheck -Name 'EXECUTION_BASE_CURRENT' -Passed $executionBaseCurrent -Blocker 'execution_base_superseded'
  $prHeadBranch = if ($prAvailable) { [string]$prView.headRefName } else { '' }
  $prBaseBranch = if ($prAvailable) { [string]$prView.baseRefName } else { '' }
  Add-AgentCheck -Name 'PR_HEAD_REVIEWED' -Passed ((Test-AgentShaValue $reviewedHead) -and [string]::Equals($reviewedHead, $prHead, [StringComparison]::OrdinalIgnoreCase)) -Blocker 'reviewed_head_does_not_match_pr_head'
  Add-AgentCheck -Name 'LOCAL_HEAD_MATCH' -Passed ((Test-AgentShaValue $localHead) -and [string]::Equals($localHead, $reviewedHead, [StringComparison]::OrdinalIgnoreCase)) -Blocker 'local_head_differs_from_reviewed_head'
  Add-AgentCheck -Name 'EXPECTED_BASE_BRANCH' -Passed ($prAvailable -and [string]::Equals($prBaseBranch, $ExpectedBaseBranch, [StringComparison]::OrdinalIgnoreCase)) -Blocker 'unexpected_pr_base_branch'
  $integrationOverlap = Get-AgentBaseIntegrationState -GitPath $GitPath -RepoRoot $resolvedRepoRoot -OriginMain $originMain -ReviewedHead $reviewedHead -Strict $strictBaseFreshness
  $baseFresh = $integrationOverlap.baseFresh
  Add-AgentCheck -Name 'BASE_NOT_INVALIDATED' -Passed ($integrationOverlap.baseAllowed) -Blocker 'pr_base_sha_is_stale'
  Add-AgentCheck -Name 'STALE_BASE_INTEGRATION_CLEAR' -Passed $integrationOverlap.integrationClear -Blocker 'merge_integration_overlap_requires_qualification'
  if (-not $integrationOverlap.available) { $warnings += ('stale_base_overlap:' + $integrationOverlap.error) }
  Add-AgentCheck -Name 'NO_CROSS_REPO' -Passed ($prAvailable -and (-not [bool]$prView.isCrossRepository)) -Blocker 'cross_repository_pr'
  Add-AgentCheck -Name 'PR_OPEN' -Passed ($prAvailable -and [string]$prView.state -eq 'OPEN') -Blocker 'pr_not_open'
  Add-AgentCheck -Name 'NO_DRAFT' -Passed ($prAvailable -and -not [bool]$prView.isDraft) -Blocker 'pr_is_draft'
  Add-AgentCheck -Name 'NATIVE_STRICT_CHECKS' -Passed $strictBaseFreshness -Blocker 'merge_native_strict_required'

  # A draft cannot be merge-ready. Audit callers need that observed blocker
  # immediately; do not wait for peer CI or manufacture unobserved verdicts.
  # Keep all metadata/head-binding failures already collected above.
  if ($AuditOnly -and $authOk -and $prAvailable -and (Test-AgentShaValue $prHead) -and [bool]$prView.isDraft) {
    $remotePrHead = ''
    if ($remoteOk -and -not [string]::IsNullOrWhiteSpace($prHeadBranch)) {
      $remotePrHeadResult = Invoke-AgentGit -GitPath $GitPath -RepoRoot $resolvedRepoRoot -Arguments @('ls-remote', $ExpectedRemote, "refs/heads/$prHeadBranch")
      if ($remotePrHeadResult.exitCode -eq 0) { $remotePrHead = (($remotePrHeadResult.text -split '\s+')[0]).Trim() }
    }
    Add-AgentCheck -Name 'REMOTE_HEAD_MATCH' -Passed ((Test-AgentShaValue $remotePrHead) -and [string]::Equals($remotePrHead, $prHead, [StringComparison]::OrdinalIgnoreCase)) -Blocker 'remote_branch_head_differs_from_pr_head'
    $result = [ordered]@{
      schemaVersion = 4; ciEvidence = [ordered]@{ available = $ciSnapshot.available; state = $ciEvaluation.state; error = $ciSnapshot.error; apiCalls = $ciSnapshot.apiCalls; wait = $requiredChecksReady }; kind = 'babel_agent_pr_gate'; status = 'BLOCKED'; mergeReady = $false
      nextAction = 'finish_draft_and_mark_ready'
      repository = $ExpectedRepository; remote = $ExpectedRemote
      pr = [ordered]@{ number = $PR; url = [string]$prView.url }
      sha = [ordered]@{ reviewedHead = $reviewedHead; prHead = $prHead; remoteHead = $remotePrHead; ciHead = $null; baseHead = $prBase; liveTargetHead = $liveBaseSha; fetchedTargetHead = $originMain; currentOriginMain = $originMain; trustedPolicySha = $executionBase }
      branch = [ordered]@{ local = $localBranch; prHead = $prHeadBranch; prBase = $prBaseBranch }
      worktree = [ordered]@{ clean = $status.clean; dirtyPaths = @($status.dirtyPaths); isolated = $topology.isolated }
      reviewPolicy = [ordered]@{ auditOnly = $true }
      checks = $checks; requiredChecks = @()
      notEvaluated = @('mergeability', 'ruleset', 'required_checks', 'review_evidence', 'review_threads', 'diff_scope')
      environment = $envState; blockers = @($blockers | Select-Object -Unique); warnings = @($warnings | Select-Object -Unique)
    }
    Write-AgentResult -Result $result -OutputFormat $OutputFormat
    exit 1
  }
  Add-AgentCheck -Name 'MERGEABLE' -Passed ($prAvailable -and [string]$prView.mergeable -eq 'MERGEABLE') -Blocker 'pr_not_mergeable'
  # While this job itself is the executing trusted-control-plane check, GitHub
  # reports the merge state as BLOCKED because this very check is pending.
  # Conflict detection remains enforced through MERGEABLE, draft state through
  # NO_DRAFT, and every peer required check through its own authoritative
  # resolution below.
  $runningTrustedControlPlane = [string]::Equals([string]$env:GITHUB_ACTIONS, 'true', [StringComparison]::OrdinalIgnoreCase) -and
    [string]::Equals([string]$env:GITHUB_EVENT_NAME, 'pull_request_target', [StringComparison]::OrdinalIgnoreCase) -and
    [string]::Equals([string]$env:GITHUB_WORKFLOW, 'Trusted Control Plane', [StringComparison]::OrdinalIgnoreCase) -and
    [string]::Equals([string]$env:GITHUB_JOB, 'trusted-control-plane', [StringComparison]::OrdinalIgnoreCase)
  $mergeStateAcceptable = ($prAvailable -and [string]$prView.mergeStateStatus -eq 'CLEAN') -or
    ($runningTrustedControlPlane -and $prAvailable -and [string]$prView.mergeable -eq 'MERGEABLE')
  # Defer only this aggregate state while explicitly waiting: pending required
  # CI itself makes GitHub report BLOCKED. All concrete prerequisites still gate
  # admission, and the refreshed merge state remains mandatory afterward.
  $deferMergeState = $CheckWaitSeconds -gt 0 -and $prAvailable -and
    [string]$prView.mergeable -eq 'MERGEABLE' -and [string]$prView.mergeStateStatus -eq 'BLOCKED'
  if (-not $deferMergeState) {
    Add-AgentCheck -Name 'MERGE_STATE_CLEAN' -Passed $mergeStateAcceptable -Blocker 'pr_merge_state_not_clean'
  }

  Add-AgentCheck -Name 'ACTIVE_RULESET_READABLE' -Passed ([bool]$rulesetPolicy.available) -Blocker 'active_ruleset_unreadable'
  Add-AgentCheck -Name 'STATUS_CHECK_FRESHNESS_POLICY_READABLE' -Passed ([bool]$rulesetPolicy.available) -Blocker 'required_status_checks_policy_unreadable'
  # An empty @() emitted from an if-expression unrolls to $null on assignment,
  # so the fallback assignment is kept explicit to stay null-safe.
  $requiredChecks = @()
  if ($rulesetPolicy.available) { $requiredChecks = @($rulesetPolicy.required_status_checks) }
  if ($requiredChecks.Count -eq 0) { $blockers += 'required_status_checks_unreadable' }
  $requiredCheckPolicies = @()
  if ($rulesetPolicy.available) { $requiredCheckPolicies = @($rulesetPolicy.required_status_check_policies) }
  $producerBindingsComplete = $rulesetPolicy.available -and $requiredChecks.Count -gt 0 -and $requiredCheckPolicies.Count -eq $requiredChecks.Count
  if ($producerBindingsComplete) {
    foreach ($required in $requiredChecks) {
      $matchingPolicies = @($requiredCheckPolicies | Where-Object {
          [string]::Equals([string]$_.context, [string]$required, [StringComparison]::OrdinalIgnoreCase) -and
            $null -ne $_.integration_id -and [int64]$_.integration_id -gt 0
        })
      if ($matchingPolicies.Count -ne 1) { $producerBindingsComplete = $false; break }
    }
  }
  Add-AgentCheck -Name 'REQUIRED_CHECK_PRODUCERS_BOUND' -Passed $producerBindingsComplete -Blocker 'required_check_producer_binding_incomplete'
  $githubApprovalCount = if ($rulesetPolicy.available) { [int]$rulesetPolicy.required_approving_review_count } else { -1 }
  $observedApprovalCount = if ($prAvailable) { Get-AgentLatestApprovalCount -PRData $prView } else { 0 }
  $threads = if ($rulesetPolicy.available -and $rulesetPolicy.required_review_thread_resolution) { Get-AgentReviewThreadStatus } else { [pscustomobject]@{ available = $true; resolved = $true; count = 0; unresolved = 0; error = '' } }
  Add-AgentCheck -Name 'REVIEW_THREADS_RESOLVED' -Passed ($threads.available -and $threads.resolved) -Blocker 'unresolved_or_unreadable_review_threads'
  $diffPaths = @()
  $diffPathsAvailable = $false
  if ((Test-AgentShaValue $originMain) -and (Test-AgentShaValue $reviewedHead)) {
    $diffResult = Invoke-AgentGit -GitPath $GitPath -RepoRoot $resolvedRepoRoot -Arguments @('diff', '--no-renames', '--name-only', '-z', "$originMain...$reviewedHead")
    if ($diffResult.exitCode -eq 0) {
      $diffPaths = @(([string]$diffResult.text -split "`0") | Where-Object { $_.Length -gt 0 })
      $diffPathsAvailable = $true
    }
  }
  Add-AgentCheck -Name 'DIFF_PATHS_AVAILABLE' -Passed $diffPathsAvailable -Blocker 'diff_paths_unavailable'
  $baseDerivedLane = Get-AgentRiskLane -ChangedPaths $diffPaths
  $requestedLane = ConvertTo-AgentRiskLane -Lane $RiskTier
  $effectiveLane = if ((Get-AgentLaneRank -Lane $requestedLane) -gt (Get-AgentLaneRank -Lane $baseDerivedLane)) { $requestedLane } else { $baseDerivedLane }
  # Classify protected scope from trusted source. The owner-authenticated review
  # verifies exact scope; task authorization still governs merge execution.
  $minimumReviewCount = Get-AgentMinimumReviewCount -Lane $effectiveLane
  $independentRequired = $baseDerivedLane -eq 'RED'
  $autonomousEvidenceResult = [pscustomobject]@{ path = ''; valid = $false; errors = @('autonomous_review_evidence_missing'); reviewCount = 0 }
  if ($independentRequired -and $prBase -cne $executionBase) {
    $autonomousEvidenceResult.errors = @('protected_review_base_changed')
  } elseif ($prAvailable -and ($independentRequired -or -not [string]::IsNullOrWhiteSpace($AutonomousReviewEvidencePath))) {
    try { $autonomousEvidenceResult = Read-AgentAutonomousReviewEvidence -BaseSha $prBase -HeadSha $prHead -MinimumReviewCount $minimumReviewCount }
    catch { $autonomousEvidenceResult = [pscustomobject]@{ path = $AutonomousReviewEvidencePath; valid = $false; errors = @('advisory_review_validation_failed'); reviewCount = 0 } }
  }
  $independentReviewTier = 'ADVISORY_INDEPENDENT_AGENT'
  $independentReviewSatisfied = [bool]$autonomousEvidenceResult.valid
  Add-AgentCheck -Name 'RISK_LANE_NOT_BLACK' -Passed ($effectiveLane -ne 'BLACK') -Blocker 'black_scope_requires_owner_decision'
  $reviewPolicy = Get-AgentReviewPolicyVerdict -RequiredApprovalCount $githubApprovalCount -ObservedApprovalCount $observedApprovalCount -ThreadsRequired ([bool]$rulesetPolicy.required_review_thread_resolution) -ThreadsResolved ([bool]$threads.resolved) -IndependentRequired $independentRequired -IndependentSatisfied $independentReviewSatisfied
  Add-AgentCheck -Name 'GITHUB_APPROVAL_SATISFIED' -Passed ($rulesetPolicy.available -and $reviewPolicy.github_approval_satisfied) -Blocker 'github_required_approval_not_satisfied'
  Add-AgentCheck -Name 'PROTECTED_REVIEW_SATISFIED' -Passed $reviewPolicy.independent_review_satisfied -Blocker 'protected_independent_review_required'


  $remotePrHead = ''
  if ($remoteOk -and -not [string]::IsNullOrWhiteSpace($prHeadBranch)) {
    $remotePrHeadResult = Invoke-AgentGit -GitPath $GitPath -RepoRoot $resolvedRepoRoot -Arguments @('ls-remote', $ExpectedRemote, "refs/heads/$prHeadBranch")
    if ($remotePrHeadResult.exitCode -eq 0) { $remotePrHead = (($remotePrHeadResult.text -split '\s+')[0]).Trim() }
  }
  Add-AgentCheck -Name 'REMOTE_HEAD_MATCH' -Passed ((Test-AgentShaValue $remotePrHead) -and [string]::Equals($remotePrHead, $prHead, [StringComparison]::OrdinalIgnoreCase)) -Blocker 'remote_branch_head_differs_from_pr_head'

  # Cheap blockers are reported before waiting. Default calls take one current
  # snapshot; workflow_run already resumes the trusted audit when CI completes.
  $requiredChecksReady = if ($CheckWaitSeconds -eq 0) { [pscustomobject]@{ ready = $false; attempts = 0; reason = 'snapshot_only' } }
    elseif ($rulesetPolicy.available -and $authOk -and (Test-AgentShaValue $prHead) -and $blockers.Count -eq 0) { Wait-AgentRequiredChecksReady }
    else { [pscustomobject]@{ ready = $false; attempts = 0; reason = 'required_check_wait_prerequisite_missing' } }
  if ($CheckWaitSeconds -gt 0 -and -not $requiredChecksReady.ready) { $warnings += ('peer_wait:' + $requiredChecksReady.reason) }

  if ($requiredChecksReady.attempts -gt 0) {
    # A wait cannot freeze approvals, threads, base policy or remote identity.
    $freshPR = Get-AgentJsonFromGh -Arguments @('pr', 'view', [string]$PR, '--repo', $ExpectedRepository, '--json', $prFields)
    $freshIdentity = if ($freshPR.available) { Get-AgentCurrentCandidateIdentity }
      else { [pscustomobject]@{ valid = $false } }
    Add-AgentCheck -Name 'POST_WAIT_CANDIDATE_CURRENT' -Passed ([bool]$freshIdentity.valid) -Blocker 'candidate_or_base_changed_during_wait'
    Add-AgentCheck -Name 'POST_WAIT_MERGE_STATE_CLEAN' -Passed ($freshPR.available -and
      ([string]$freshPR.value.mergeStateStatus -eq 'CLEAN' -or
        ($runningTrustedControlPlane -and [string]$freshPR.value.mergeable -eq 'MERGEABLE'))) -Blocker 'merge_state_changed_during_wait'
    if ($deferMergeState) {
      $freshMergeStateAcceptable = $freshPR.available -and
        ([string]$freshPR.value.mergeStateStatus -eq 'CLEAN' -or
          ($runningTrustedControlPlane -and [string]$freshPR.value.mergeable -eq 'MERGEABLE'))
      Add-AgentCheck -Name 'MERGE_STATE_CLEAN' -Passed $freshMergeStateAcceptable -Blocker 'pr_merge_state_not_clean'
    }
    $freshRules = Get-AgentRulesetPolicy
    $ruleFields = @('id', 'enforcement', 'required_review_thread_resolution', 'required_approving_review_count', 'required_status_check_policies', 'strict_required_status_checks_policy', 'effective_main_ruleset_state', 'effective_main_rules_error', 'effective_main_ruleset_id', 'effective_main_ruleset_applied', 'effective_main_strict_required_status_checks_policy', 'effective_main_merge_eligible')
    $oldRuleIdentity = $rulesetPolicy | Select-Object $ruleFields | ConvertTo-Json -Depth 10 -Compress
    $newRuleIdentity = $freshRules | Select-Object $ruleFields | ConvertTo-Json -Depth 10 -Compress
    Add-AgentCheck -Name 'POST_WAIT_RULES_CURRENT' -Passed ($freshRules.available -and $freshRules.effective_main_ruleset_state -ceq 'effective_main_strict_enabled' -and $freshRules.effective_main_merge_eligible -and $oldRuleIdentity -ceq $newRuleIdentity) -Blocker 'rules_changed_or_unavailable_during_wait'
    $freshThreads = if ($rulesetPolicy.required_review_thread_resolution) { Get-AgentReviewThreadStatus } else { [pscustomobject]@{ available = $true; resolved = $true } }
    Add-AgentCheck -Name 'POST_WAIT_THREADS_RESOLVED' -Passed ($freshThreads.available -and $freshThreads.resolved) -Blocker 'review_threads_changed_during_wait'
    $freshApprovals = if ($freshPR.available) { Get-AgentLatestApprovalCount -PRData $freshPR.value } else { -1 }
    Add-AgentCheck -Name 'POST_WAIT_APPROVALS_CURRENT' -Passed ($freshApprovals -ge $githubApprovalCount) -Blocker 'required_approvals_changed_during_wait'
    if ($independentRequired -and $freshIdentity.valid) {
      try { $autonomousEvidenceResult = Read-AgentAutonomousReviewEvidence -BaseSha $prBase -HeadSha $prHead -MinimumReviewCount $minimumReviewCount }
      catch { $autonomousEvidenceResult = [pscustomobject]@{ path = $AutonomousReviewEvidencePath; valid = $false; errors = @('protected_review_source_unavailable'); reviewCount = 0 } }
      $independentReviewSatisfied = [bool]$autonomousEvidenceResult.valid
      Add-AgentCheck -Name 'PROTECTED_REVIEW_SATISFIED' -Passed $independentReviewSatisfied -Blocker 'protected_independent_review_required'
    }
    $freshRemote = Invoke-AgentGit -GitPath $GitPath -RepoRoot $resolvedRepoRoot -Arguments @('ls-remote', $ExpectedRemote, "refs/heads/$prHeadBranch")
    $freshRemoteSha = if ($freshRemote.exitCode -eq 0) { (($freshRemote.text -split '\s+')[0]).Trim() } else { '' }
    Add-AgentCheck -Name 'POST_WAIT_REMOTE_CURRENT' -Passed ($freshRemoteSha -ceq $prHead) -Blocker 'remote_head_changed_during_wait'
  }

  if ($deferMergeState -and -not ($requiredChecksReady.ready -and $requiredChecksReady.attempts -gt 0)) {
    Add-AgentCheck -Name 'MERGE_STATE_CLEAN' -Passed $false -Blocker 'pr_merge_state_not_clean'
  }


  $ciSnapshot = if ($ghAvailable -and $authOk -and (Test-AgentShaValue $prHead)) { Get-AgentCurrentCISnapshot }
    else { [pscustomobject]@{ available = $false; observations = @(); workflows = @(); error = 'ci_source_not_checked'; apiCalls = 0 } }
  $evaluationPolicies = if ($runningTrustedControlPlane) { @($requiredCheckPolicies | Where-Object { $_.context -ine 'trusted-control-plane' }) } else { $requiredCheckPolicies }
  $ciEvaluation = Get-AgentCIState -Snapshot $ciSnapshot -Policies $evaluationPolicies -TargetSha $prHead
  Add-AgentCheck -Name 'CI_SOURCE_AVAILABLE' -Passed ([bool]$ciSnapshot.available) -Blocker 'ci_source_unavailable'
  $requiredResults = @()
  $requiredChecksGreen = $true
  $ciHeadMatch = $true
  foreach ($required in $requiredChecks) {
    $isSelfCheck = [string]::Equals($required, 'trusted-control-plane', [StringComparison]::OrdinalIgnoreCase)
    if ($isSelfCheck -and $runningTrustedControlPlane) {
      # This job cannot observe its own completed check-run while executing.
      # GitHub records this check as successful only after this audit exits 0;
      # all peer checks remain resolved through the normal authoritative path.
      $resolution = [pscustomobject][ordered]@{ status = 'PASS'; reason = 'self_check_deferred_to_current_job_result'; required = $required; selected = $null; candidates = @(); ignored = @() }
    } else {
      $selectedState = @($ciEvaluation.results | Where-Object { $_.name -ieq $required })
      $resolution = if ($selectedState.Count -eq 1) { $selectedState[0].resolution }
        else { [pscustomobject]@{ status = 'UNKNOWN'; reason = $ciSnapshot.error; selected = $null; candidates = @(); ignored = @() } }

    }
    if ($resolution.status -ne 'PASS') { $requiredChecksGreen = $false; $ciHeadMatch = $false }
    $selected = Get-AgentLocalValue -Object $resolution -Name 'selected'
    $candidateIds = Get-AgentLocalValue -Object $resolution -Name 'candidates'
    $ignoredIds = Get-AgentLocalValue -Object $resolution -Name 'ignored'
    $candidateList = if ($null -eq $candidateIds) { @() } else { @($candidateIds) }
    $ignoredList = if ($null -eq $ignoredIds) { @() } else { @($ignoredIds) }
    $selectedProducer = if ($null -ne $selected) {
      [ordered]@{
        check_run_id = [string](Get-AgentLocalValue -Object $selected -Name 'check_run_id')
        event = [string](Get-AgentLocalValue -Object $selected -Name 'event')
        workflow_name = [string](Get-AgentLocalValue -Object $selected -Name 'workflow_name')
        workflow_id = [string](Get-AgentLocalValue -Object $selected -Name 'workflow_id')
        workflow_run_id = [string](Get-AgentLocalValue -Object $selected -Name 'workflow_run_id')
        app_id = [string](Get-AgentLocalValue -Object $selected -Name 'app_id')
        app_slug = [string](Get-AgentLocalValue -Object $selected -Name 'app_slug')
        app_name = [string](Get-AgentLocalValue -Object $selected -Name 'app_name')
      }
    } else { $null }
    $requiredResults += [ordered]@{ name = $required; status = [string]$resolution.status; reason = [string]$resolution.reason; selected = if ($null -ne $selected) { [string]$selected.check_run_id } else { $null }; producer = $selectedProducer; candidates = $candidateList; ignored = $ignoredList }
  }
  Add-AgentCheck -Name 'CI_HEAD_MATCH' -Passed ($ciHeadMatch -and $requiredChecks.Count -gt 0) -Blocker 'ci_not_bound_to_pr_head'
  Add-AgentCheck -Name 'REQUIRED_CHECKS_GREEN' -Passed ($requiredChecksGreen -and $requiredChecks.Count -gt 0) -Blocker 'required_checks_not_green'

  $noUnexpectedDiff = $status.commandOk -and $status.clean -and [string]::Equals($localHead, $reviewedHead, [StringComparison]::OrdinalIgnoreCase)
  if ($AllowedPath.Count -gt 0) {
    foreach ($path in $diffPaths) {
      $normalized = $path.Replace('\', '/'); $allowed = $false
      foreach ($prefixValue in $AllowedPath) {
        $prefix = $prefixValue.Replace('\', '/').TrimEnd('/')
        if ($normalized -ieq $prefix -or $normalized.StartsWith("$prefix/", [StringComparison]::OrdinalIgnoreCase)) { $allowed = $true; break }
      }
      if (-not $allowed) { $noUnexpectedDiff = $false }
    }
  }
  Add-AgentCheck -Name 'NO_UNEXPECTED_DIFF' -Passed $noUnexpectedDiff -Blocker 'unexpected_diff_scope'
  $independentReviewSummary = Get-AgentIndependentReviewSummary -IndependentReviewSatisfied $independentReviewSatisfied -RequiredChecksGreen $requiredChecksGreen -RequiredCheckCount $requiredChecks.Count -EvidenceErrors @($autonomousEvidenceResult.errors) -IndependentRequired $independentRequired
  if (-not [string]::IsNullOrWhiteSpace($independentReviewSummary) -and -not [string]::IsNullOrWhiteSpace($env:GITHUB_STEP_SUMMARY)) {
    try { Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY -Value $independentReviewSummary -ErrorAction Stop }
    catch { $warnings += 'gate_step_summary_write_failed' }
  }
  $finalIdentity = if ($prAvailable -and $authOk) { Get-AgentCurrentCandidateIdentity } else { [pscustomobject]@{ valid = $false; reason = 'candidate_source_unavailable' } }
  Add-AgentCheck -Name 'FINAL_CANDIDATE_CURRENT' -Passed ([bool]$finalIdentity.valid) -Blocker $finalIdentity.reason
  $auditPassed = $blockers.Count -eq 0
  $mergeReady = $auditPassed
  $nextAction = if ($mergeReady) { 'verify_task_authorization_and_merge' }
    elseif ($ciEvaluation.state -eq 'failed') { 'diagnose_failed_qualification' }
    elseif ($ciEvaluation.state -in @('queued', 'running', 'waiting')) { 'observe_current_qualification' }
    elseif ($blockers -contains 'protected_independent_review_required') { 'obtain_exact_protected_review' }
    elseif ($blockers -contains 'merge_native_strict_required') { 'enable_strict_merge_protection' }
    else { 'resolve_reported_blockers' }
  $result = [ordered]@{
    schemaVersion = 4; ciEvidence = [ordered]@{ available = $ciSnapshot.available; state = $ciEvaluation.state; error = $ciSnapshot.error; apiCalls = $ciSnapshot.apiCalls; wait = $requiredChecksReady }; kind = 'babel_agent_pr_gate'; status = if ($mergeReady) { 'MERGE_READY' } else { 'BLOCKED' }; mergeReady = $mergeReady; summary = $independentReviewSummary
    nextAction = $nextAction
    repository = $ExpectedRepository; remote = $ExpectedRemote; pr = [ordered]@{ number = $PR; url = if ($prAvailable) { [string]$prView.url } else { $null } }
    sha = [ordered]@{ reviewedHead = $reviewedHead; prHead = $prHead; remoteHead = $remotePrHead; ciHead = if ($ciHeadMatch) { $prHead } else { $null }; baseHead = $prBase; liveTargetHead = $liveBaseSha; fetchedTargetHead = $originMain; currentOriginMain = $originMain; trustedPolicySha = $executionBase }
    branch = [ordered]@{ local = $localBranch; prHead = $prHeadBranch; prBase = $prBaseBranch }
    worktree = [ordered]@{ clean = $status.clean; dirtyPaths = @($status.dirtyPaths); isolated = $topology.isolated }
    repositoryPolicy = [ordered]@{ source = 'github_ruleset'; rulesetId = if ($rulesetPolicy.available) { $rulesetPolicy.id } else { $null }; name = if ($rulesetPolicy.available) { $rulesetPolicy.name } else { $null }; enforcement = if ($rulesetPolicy.available) { $rulesetPolicy.enforcement } else { $null }; githubRequiredApprovalCount = $githubApprovalCount; requiredReviewThreadResolution = if ($rulesetPolicy.available) { $rulesetPolicy.required_review_thread_resolution } else { $null }; requiredStatusChecks = @($requiredChecks); requiredStatusCheckProducers = @($requiredCheckPolicies); requiredStatusCheckProducersBound = [bool]$producerBindingsComplete; strictRequiredStatusChecksPolicy = if ($rulesetPolicy.available) { $rulesetPolicy.strict_required_status_checks_policy } else { $null }; effectiveMainRulesetState = if ($rulesetPolicy.available) { $rulesetPolicy.effective_main_ruleset_state } else { 'active_ruleset_unreadable' }; effectiveMainRulesetError = if ($rulesetPolicy.available) { $rulesetPolicy.effective_main_rules_error } else { '' }; effectiveMainRulesetId = if ($rulesetPolicy.available) { $rulesetPolicy.effective_main_ruleset_id } else { $null }; effectiveMainRulesetApplied = if ($rulesetPolicy.available) { [bool]$rulesetPolicy.effective_main_ruleset_applied } else { $false }; effectiveMainStrictRequiredStatusChecksPolicy = if ($rulesetPolicy.available) { $rulesetPolicy.effective_main_strict_required_status_checks_policy } else { $null }; effectiveMainMergeEligible = if ($rulesetPolicy.available) { [bool]$rulesetPolicy.effective_main_merge_eligible } else { $false }; staleBaseIntegrationOverlap = if ($integrationOverlap.available) { @($integrationOverlap.overlap) } else { @() }; staleBaseIntegrationOverlapEvaluated = [bool]$integrationOverlap.available; staleBaseIntegrationOverlapError = if ($integrationOverlap.available) { '' } else { [string]$integrationOverlap.error } }
    reviewPolicy = [ordered]@{ requestedRiskLane = $requestedLane; baseDerivedRiskLane = $baseDerivedLane; effectiveRiskLane = $effectiveLane; githubApprovalSatisfied = [bool]$reviewPolicy.github_approval_satisfied; observedApprovalCount = $observedApprovalCount; reviewThreadsRequired = if ($rulesetPolicy.available) { [bool]$rulesetPolicy.required_review_thread_resolution } else { $null }; reviewThreadsSatisfied = [bool]$reviewPolicy.review_threads_satisfied; independentReviewRequired = $independentRequired; independentReviewMode = if ($independentRequired) { 'PROTECTED_REQUIRED' } else { 'ADVISORY' }; mergeAuthorizationSource = 'GITHUB_SERVER'; minimumIndependentReviewCount = $minimumReviewCount; independentReviewSatisfied = $independentReviewSatisfied; independentReviewTier = $independentReviewTier; independentReviewEvidence = $autonomousEvidenceResult.path; independentReviewEvidenceErrors = @($autonomousEvidenceResult.errors); observedIndependentReviewCount = $autonomousEvidenceResult.reviewCount; taskAuthorization = if ($independentRequired) { 'explicit_owner_scope' } else { 'dispatch_scope' }; auditOnly = [bool]$AuditOnly }
    checks = $checks; requiredChecks = @($requiredResults); diff = [ordered]@{ scopeBasis = 'reviewed_head_exact'; paths = @($diffPaths) }; environment = $envState; blockers = @($blockers | Select-Object -Unique); warnings = @($warnings | Select-Object -Unique)
  }
  Write-AgentResult -Result $result -OutputFormat $OutputFormat
  if (-not $auditPassed) { exit 1 }
  exit 0
} catch {
  $fallback = [ordered]@{ schemaVersion = 4; ciEvidence = [ordered]@{ available = $ciSnapshot.available; state = $ciEvaluation.state; error = $ciSnapshot.error; apiCalls = $ciSnapshot.apiCalls; wait = $requiredChecksReady }; kind = 'babel_agent_pr_gate'; status = 'BLOCKED'; mergeReady = $false; nextAction = 'resolve_reported_blockers'; repository = $ExpectedRepository; pr = [ordered]@{ number = $PR }; checks = $checks; blockers = @($blockers + 'pr_gate_exception' | Select-Object -Unique); warnings = @($warnings | Select-Object -Unique); errorType = $_.Exception.GetType().FullName; errorMessage = $_.Exception.Message; errorScriptStackTrace = $_.ScriptStackTrace }
  Write-AgentResult -Result $fallback -OutputFormat $OutputFormat
  exit 1
}
