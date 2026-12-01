[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Assert-MergeTest {
  param([bool]$Condition, [string]$Message)
  if (-not $Condition) { throw "ASSERTION FAILED: $Message" }
}

$pwshPath = (Get-Command pwsh -ErrorAction Stop).Source
$mergeScript = Join-Path $PSScriptRoot '../../scripts/agent-pr-merge.ps1'
$tempRoot = Join-Path ([IO.Path]::GetTempPath()) ('babel-agent-pr-merge-' + [guid]::NewGuid().ToString('N'))
$repoRoot = Join-Path $tempRoot 'repo'
$scriptsDir = Join-Path $repoRoot 'scripts'
$ghShim = Join-Path $tempRoot 'gh-shim.ps1'
$ghBin = Join-Path $tempRoot 'bin'
$ghExecutable = Join-Path $ghBin $(if ($IsWindows) { 'gh.cmd' } else { 'gh' })
$priorPath = $env:PATH
$ghLog = Join-Path $tempRoot 'gh.log'
$launcherLog = Join-Path $tempRoot 'launcher.log'
$cleanupDriver = Join-Path $tempRoot 'cleanup-driver.ps1'
$head = 'a' * 40
$otherHead = 'b' * 40
$base = ''

$trustedGate = @'
param(
  [int]$PR, [string]$BaseSha, [string]$RepoRoot, [string]$ReviewedHeadSha,
  [string]$RiskTier, [string]$AutonomousReviewEvidencePath,
  [string]$BuilderIdentity, [string]$OutputFormat, [int]$CheckWaitSeconds = 0
)
Add-Content -LiteralPath $env:BABEL_MERGE_TEST_LAUNCHER_LOG -Value ("trusted_base=$BaseSha; check_wait_seconds=$CheckWaitSeconds")
$innerGate = & git -C $RepoRoot show ("{0}:scripts/trusted-merge-gate.ps1" -f $BaseSha)
if (($innerGate -join "`n") -notmatch 'trusted_base=') { throw 'replace ref influenced the inner base gate' }
Write-Output $env:BABEL_MERGE_TEST_GATE_JSON
exit ([int]$env:BABEL_MERGE_TEST_GATE_EXIT)
'@
$candidateGate = @'
throw 'Candidate-controlled launcher must never execute.'
'@
$ghScript = @'
param([Parameter(ValueFromRemainingArguments = $true)][string[]]$GhArguments)
Add-Content -LiteralPath $env:BABEL_MERGE_TEST_GH_LOG -Value ($GhArguments -join ' ')
if ($GhArguments[0] -eq 'api' -and $GhArguments[1] -eq 'repos/gthgomez/Babel/git/ref/heads/main') {
  $reads = ([regex]::Matches((Get-Content -Raw -LiteralPath $env:BABEL_MERGE_TEST_GH_LOG), 'git/ref/heads/main')).Count
  $tip = if ($reads -gt 1 -and $env:BABEL_MERGE_TEST_NEXT_TIP) { $env:BABEL_MERGE_TEST_NEXT_TIP } else { $env:BABEL_MERGE_TEST_LIVE_TIP }
  if ($env:BABEL_MERGE_TEST_REF_FAILURE -eq 'missing') { exit 1 }
  $ref = 'refs/heads/main'; $url = 'https://api.github.com/repos/gthgomez/Babel/git/refs/heads/main'
  if ($env:BABEL_MERGE_TEST_REF_FAILURE -eq 'branch') { $ref = 'refs/heads/other' }
  if ($env:BABEL_MERGE_TEST_REF_FAILURE -eq 'repository') { $url = 'https://api.github.com/repos/other/repo/git/refs/heads/main' }
  @{ ref = $ref; url = $url; object = @{ type = 'commit'; sha = $tip } } | ConvertTo-Json -Compress
  exit 0
}
if ($GhArguments[0] -eq 'api' -and $GhArguments[1] -like 'repos/gthgomez/Babel/git/commits/*') {
  $oid = $GhArguments[1].Split('/')[-1]
  $expected = 'c' * 40
  $actual = 'd' * 40
  if ($oid -notin @($expected, $actual)) { exit 9 }
  $tree = if ($oid -eq $actual -and $env:BABEL_MERGE_TEST_WRONG_MERGE_TREE -eq '1') { 'f' * 40 } else { 'e' * 40 }
  $baseParent = if ($oid -eq $expected -and $env:BABEL_MERGE_TEST_WRONG_EXPECTED_BASE -eq '1') { 'b' * 40 } else { $env:BABEL_MERGE_TEST_LIVE_TIP }
  $parents = @(@{ sha = $baseParent })
  if ($oid -eq $expected -or (Get-Content -Raw -LiteralPath $env:BABEL_MERGE_TEST_GH_LOG) -match '(?m)^pr merge .+ --merge\r?$') {
    $parents += @{ sha = $env:BABEL_MERGE_TEST_HEAD }
  }
  @{ sha = $oid; url = "https://api.github.com/repos/gthgomez/Babel/git/commits/$oid"; tree = @{ sha = $tree }; parents = $parents } | ConvertTo-Json -Compress -Depth 5
  exit 0
}
if ($GhArguments[0] -eq 'api' -and $GhArguments[1] -eq 'repos/gthgomez/Babel/rulesets?per_page=100') {
  '[{"id":1,"name":"protect-main","enforcement":"active"}]'
  exit 0
}
if ($GhArguments[0] -eq 'api' -and $GhArguments[1] -eq 'repos/gthgomez/Babel/rulesets/1') {
  $configured = if ($env:BABEL_MERGE_TEST_CONFIG_STRICT -eq 'false') { 'false' } else { 'true' }
  $strictField = if ($null -eq $configured) { '' } else { ',"strict_required_status_checks_policy":' + $configured }
  Write-Output ('{"id":1,"name":"protect-main","enforcement":"active","source":"gthgomez/Babel","source_type":"Repository","rules":[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"ci"}]' + $strictField + '}}]}')
  exit 0
}
if ($GhArguments[0] -eq 'api' -and $GhArguments[1] -eq 'repos/gthgomez/Babel/rules/branches/main') {
  $reads = ([regex]::Matches((Get-Content -Raw -LiteralPath $env:BABEL_MERGE_TEST_GH_LOG), 'rules/branches/main')).Count
  if ($env:BABEL_MERGE_TEST_STRICT -eq 'unavailable') { exit 9 }
  $mode = if ($reads -gt 1 -and $env:BABEL_MERGE_TEST_FINAL_STRICT) { $env:BABEL_MERGE_TEST_FINAL_STRICT } else { $env:BABEL_MERGE_TEST_STRICT }
  $parameters = switch ($mode) {
    'false' { @{ strict_required_status_checks_policy = $false } }
    'missing' { @{} }
    'invalid' { @{ strict_required_status_checks_policy = 'true' } }
    default { @{ strict_required_status_checks_policy = $true } }
  }
  $rulesetId = if ($env:BABEL_MERGE_TEST_EFFECTIVE_ID) { $env:BABEL_MERGE_TEST_EFFECTIVE_ID } else { '1' }
  $rulesetSource = if ($env:BABEL_MERGE_TEST_EFFECTIVE_SOURCE) { $env:BABEL_MERGE_TEST_EFFECTIVE_SOURCE } else { 'gthgomez/Babel' }
  ConvertTo-Json -InputObject @(@{ type = 'required_status_checks'; ruleset_id = $rulesetId; ruleset_source = $rulesetSource;
    ruleset_source_type = 'Repository'; parameters = $parameters }) -Compress -Depth 5
  exit 0
}
if ($GhArguments.Count -lt 3 -or $GhArguments -notcontains '--repo' -or $GhArguments -notcontains 'gthgomez/Babel') { exit 9 }
if ($GhArguments[0] -eq 'pr' -and $GhArguments[1] -eq 'view') {
  $log = Get-Content -Raw -LiteralPath $env:BABEL_MERGE_TEST_GH_LOG
  if ($log -match 'pr merge ') {
    if ($env:BABEL_MERGE_TEST_POST_STATE -eq 'UNAVAILABLE') { exit 9 }
    $state = $env:BABEL_MERGE_TEST_POST_STATE
    @{ number = 42; baseRefName = 'main'; headRefOid = $env:BABEL_MERGE_TEST_HEAD; state = $state;
      mergeCommit = $(if ($state -eq 'MERGED') { @{ oid = 'd' * 40 } }) } | ConvertTo-Json -Compress
  } elseif ($GhArguments -contains 'baseRefOid' -or $GhArguments -contains 'baseRefOid,baseRefName' -or
      $GhArguments -contains 'number,state,baseRefOid,baseRefName,headRefOid,mergeCommit') {
    $state = if ($env:BABEL_MERGE_TEST_ALREADY_MERGED -eq '1') { 'MERGED' } else { 'OPEN' }
    @{ number = 42; state = $state; baseRefOid = $env:BABEL_MERGE_TEST_RECORDED; baseRefName = 'main';
      headRefOid = $env:BABEL_MERGE_TEST_HEAD;
      mergeCommit = $(if ($state -eq 'MERGED') { @{ oid = 'd' * 40 } }) } | ConvertTo-Json -Compress
  } else {
    Write-Output $env:BABEL_MERGE_TEST_PR_VIEW
  }
  exit 0
}
if ($GhArguments[0] -eq 'pr' -and $GhArguments[1] -eq 'merge') {
  exit ([int]$env:BABEL_MERGE_TEST_MERGE_EXIT)
}
exit 9
'@

function Invoke-MergeFixture {
  param(
    [string]$GateJson,
    [string]$ViewJson,
    [string]$SuppliedBase = '',
    [int]$GateExit = 0,
    [int]$MergeExit = 0,
    [string]$MergeMethod = 'squash',
    [string]$ReviewedHead = $head,
    [string[]]$Constituents = @(),
    [string]$PostState = '',
    [string]$StrictPolicy = 'true',
    [string]$FinalStrict = '',
    [string]$EffectiveId = '',
    [string]$EffectiveSource = '',
    [switch]$ConfiguredStrictDisabled,
    [switch]$WrongExpectedBase,
    [switch]$WrongMergeTree,
    [switch]$AlreadyMerged,
    [string]$RecordedBase = '',
    [string]$LiveTip = '',
    [string]$NextLiveTip = '',
    [string]$RefFailure = '',
    [int]$WaitSeconds = 0,
    [switch]$CleanupFailure
  )
  Set-Content -LiteralPath $ghLog -Value '' -Encoding utf8NoBOM
  Set-Content -LiteralPath $launcherLog -Value '' -Encoding utf8NoBOM
  $env:BABEL_MERGE_TEST_BASE = $base
  $env:BABEL_MERGE_TEST_RECORDED = if ($RecordedBase) { $RecordedBase } else { $base }
  $env:BABEL_MERGE_TEST_LIVE_TIP = if ($LiveTip) { $LiveTip } else { $base }
  $env:BABEL_MERGE_TEST_NEXT_TIP = $NextLiveTip
  $env:BABEL_MERGE_TEST_REF_FAILURE = $RefFailure
  $env:BABEL_MERGE_TEST_GATE_JSON = $GateJson
  $env:BABEL_MERGE_TEST_PR_VIEW = $ViewJson
  $env:BABEL_MERGE_TEST_HEAD = $ReviewedHead
  $env:BABEL_MERGE_TEST_STRICT = $StrictPolicy
  $env:BABEL_MERGE_TEST_FINAL_STRICT = $FinalStrict
  $env:BABEL_MERGE_TEST_EFFECTIVE_ID = $EffectiveId
  $env:BABEL_MERGE_TEST_EFFECTIVE_SOURCE = $EffectiveSource
  $env:BABEL_MERGE_TEST_CONFIG_STRICT = if ($ConfiguredStrictDisabled) { 'false' } else { 'true' }
  $env:BABEL_MERGE_TEST_POST_STATE = if ($PostState) { $PostState } elseif ($MergeExit -eq 0) { 'MERGED' } else { 'OPEN' }
  $env:BABEL_MERGE_TEST_WRONG_EXPECTED_BASE = [string][int]$WrongExpectedBase.IsPresent
  $env:BABEL_MERGE_TEST_WRONG_MERGE_TREE = [string][int]$WrongMergeTree.IsPresent
  $env:BABEL_MERGE_TEST_ALREADY_MERGED = [string][int]$AlreadyMerged.IsPresent
  $env:BABEL_MERGE_TEST_GATE_EXIT = [string]$GateExit
  $env:BABEL_MERGE_TEST_MERGE_EXIT = [string]$MergeExit
  $env:BABEL_MERGE_TEST_GH_LOG = $ghLog
  $env:BABEL_MERGE_TEST_LAUNCHER_LOG = $launcherLog
  $arguments = @('-NoProfile', '-NonInteractive', '-File', $mergeScript, '-PR', '42',
    '-ReviewedHeadSha', $ReviewedHead, '-RepoRoot', $repoRoot)
  if ($PSBoundParameters.ContainsKey('MergeMethod')) { $arguments += @('-MergeMethod', $MergeMethod) }
  if ($Constituents.Count -gt 0) { $arguments += @('-ConstituentHeadSha', ($Constituents -join ',')) }
  if ($SuppliedBase) { $arguments += @('-BaseSha', $SuppliedBase) }
  if ($PSBoundParameters.ContainsKey('WaitSeconds')) { $arguments += @('-CheckWaitSeconds', [string]$WaitSeconds) }
  if ($CleanupFailure) {
    # Inject failure only in this test process, without changing production
    # environment/configuration or adding a cleanup bypass to the executor.
    $driver = @'
$ErrorActionPreference = 'Stop'
$WarningPreference = 'Stop'
function Remove-Item {
  [CmdletBinding()]
  param([string]$LiteralPath, [switch]$Force)
  $ErrorActionPreference = 'Stop'
  throw 'Controlled temporary launcher cleanup failure.'
}
& $env:BABEL_MERGE_TEST_SCRIPT @args
exit $LASTEXITCODE
'@
    Set-Content -LiteralPath $cleanupDriver -Value $driver -Encoding utf8NoBOM
    $env:BABEL_MERGE_TEST_SCRIPT = $mergeScript
    $arguments[3] = $cleanupDriver
  }
  $output = & $pwshPath @arguments 2>&1
  $exitCode = $LASTEXITCODE
  $text = (@($output) | ForEach-Object { [string]$_ }) -join "`n"
  $json = $null
  foreach ($line in ($text -split '\r?\n')) {
    try { $parsed = $line | ConvertFrom-Json -ErrorAction Stop; if ($parsed.status) { $json = $parsed } } catch { }
  }
  return [pscustomobject]@{
    exitCode = $exitCode; json = $json; text = $text
    gh = (Get-Content -Raw -LiteralPath $ghLog)
    launcher = (Get-Content -Raw -LiteralPath $launcherLog)
  }
}

try {
  New-Item -ItemType Directory -Path $scriptsDir -Force | Out-Null
  New-Item -ItemType Directory -Path $ghBin -Force | Out-Null
  Set-Content -LiteralPath (Join-Path $scriptsDir 'trusted-merge-gate.ps1') -Value $trustedGate -Encoding utf8NoBOM
  Set-Content -LiteralPath $ghShim -Value $ghScript -Encoding utf8NoBOM
  if ($IsWindows) {
    Set-Content -LiteralPath $ghExecutable -Value "@echo off`r`npwsh -NoProfile -NonInteractive -File `"$ghShim`" %*`r`nexit /b %ERRORLEVEL%`r`n" -Encoding ascii
  } else {
    Set-Content -LiteralPath $ghExecutable -Value "#!/bin/sh`nexec pwsh -NoProfile -NonInteractive -File '$ghShim' `"`$@`"`n" -Encoding utf8NoBOM
    & chmod +x $ghExecutable
  }
  $env:PATH = "$ghBin$([IO.Path]::PathSeparator)$priorPath"
  & git -C $repoRoot init --quiet
  & git -C $repoRoot config user.name 'Babel test'
  & git -C $repoRoot config user.email 'babel-test@example.invalid'
  & git -C $repoRoot add scripts/trusted-merge-gate.ps1
  & git -C $repoRoot commit --quiet -m 'trusted base launcher'
  $base = (& git -C $repoRoot rev-parse HEAD).Trim()
  Assert-MergeTest ($base -match '^[0-9a-f]{40}$') 'fixture base commit must exist'
  Set-Content -LiteralPath (Join-Path $scriptsDir 'trusted-merge-gate.ps1') -Value $candidateGate -Encoding utf8NoBOM
  $ready = @{ status = 'MERGE_READY'; mergeReady = $true; repository = 'gthgomez/Babel'; repositoryPolicy = @{ rulesetId = 1; strictRequiredStatusChecksPolicy = $true; effectiveMainRulesetId = 1; effectiveMainRulesetState = 'effective_main_strict_enabled'; effectiveMainStrictRequiredStatusChecksPolicy = $true };
    pr = @{ number = 42 }; sha = @{ baseHead = $base; reviewedHead = $head; prHead = $head;
    remoteHead = $head; ciHead = $head; liveTargetHead = $base; fetchedTargetHead = $base; trustedPolicySha = $base } } | ConvertTo-Json -Compress -Depth 6
  $view = @{ state = 'OPEN'; baseRefOid = $base; baseRefName = 'main'; headRefOid = $head; isDraft = $false;
    mergeable = 'MERGEABLE'; mergeStateStatus = 'CLEAN'; potentialMergeCommit = @{ oid = 'c' * 40 } } | ConvertTo-Json -Compress

  $happy = Invoke-MergeFixture -GateJson $ready -ViewJson $view -SuppliedBase $base
  Assert-MergeTest ($happy.exitCode -eq 0 -and $happy.json.status -eq 'MERGED') "exact-head merge must succeed: $($happy.text); gh: $($happy.gh)"
  Assert-MergeTest (($happy.json.PSObject.Properties.Name -contains 'merge_commit_sha') -and $happy.json.merge_commit_sha -eq ('d' * 40) -and $happy.json.tree_sha -eq ('e' * 40)) 'success must report the authenticated merge commit and verified integration tree'
  Assert-MergeTest ($happy.launcher.Contains("trusted_base=$base")) 'gate launcher must come from trusted base commit'
  Assert-MergeTest ($happy.gh.Contains("pr merge 42 --repo gthgomez/Babel --match-head-commit $head --squash")) 'merge must bind repository and exact head'

  Assert-MergeTest ($happy.launcher.Contains('check_wait_seconds=0')) 'omitted wait must preserve zero default'
  $standaloneRebase = Invoke-MergeFixture -GateJson $ready -ViewJson $view -MergeMethod 'rebase'
  Assert-MergeTest ($standaloneRebase.exitCode -ne 0 -and @($standaloneRebase.json.blockers) -contains 'merge_rebase_unsupported' -and -not $standaloneRebase.gh.Contains('pr merge')) 'rebase cannot verify the qualified base directly and must never reach the merge command'

  foreach ($policy in @(
      @{ Value = 'false'; Blocker = 'effective_main_strict_disabled' },
      @{ Value = 'unavailable'; Blocker = 'effective_main_rules_unavailable' },
      @{ Value = 'missing'; Blocker = 'effective_main_strict_unavailable' },
      @{ Value = 'invalid'; Blocker = 'effective_main_strict_unavailable' }
    )) {
    $strictResult = Invoke-MergeFixture -GateJson $ready -ViewJson $view -StrictPolicy $policy.Value
    Assert-MergeTest ($strictResult.exitCode -ne 0 -and @($strictResult.json.blockers) -contains $policy.Blocker -and -not $strictResult.gh.Contains('pr merge')) "native strict policy $($policy.Value) must block before the merge request: $($strictResult.text); gh=$($strictResult.gh)"
  }
  foreach ($case in @(
    @{ parameters = @{ EffectiveId = '99' }; blocker = 'configured_ruleset_not_applied_to_main' },
    @{ parameters = @{ EffectiveSource = 'other/repo' }; blocker = 'effective_main_ruleset_identity_mismatch' }
  )) {
    $badArguments = $case.parameters
    $badIdentity = Invoke-MergeFixture -GateJson $ready -ViewJson $view @badArguments
    $hasExpectedBlocker = @($badIdentity.json.blockers) -contains [string]$case.blocker
    $launcherNotStarted = [string]::IsNullOrWhiteSpace([string]$badIdentity.launcher)
    Assert-MergeTest ($badIdentity.exitCode -ne 0 -and $hasExpectedBlocker -and $launcherNotStarted) "effective wrong identity must be rejected before trusted gate launch: $($badIdentity.text); gh=$($badIdentity.gh); launcher=$($badIdentity.launcher); exit=$($badIdentity.exitCode)"
  }
  $configuredOff = Invoke-MergeFixture -GateJson $ready -ViewJson $view -ConfiguredStrictDisabled
  $configuredOffHasBlocker = @($configuredOff.json.blockers) -contains 'configured_main_strict_disabled'
  $configuredOffLauncherNotStarted = [string]::IsNullOrWhiteSpace([string]$configuredOff.launcher)
  Assert-MergeTest ($configuredOff.exitCode -ne 0 -and $configuredOffHasBlocker -and $configuredOffLauncherNotStarted) "configured strict=false must be rejected before trusted gate launch: $($configuredOff.text); gh=$($configuredOff.gh); launcher=$($configuredOff.launcher)"
  $changedAtFinalRead = Invoke-MergeFixture -GateJson $ready -ViewJson $view -FinalStrict 'false'
  Assert-MergeTest ($changedAtFinalRead.exitCode -ne 0 -and @($changedAtFinalRead.json.blockers) -contains 'effective_main_strict_disabled' -and $changedAtFinalRead.launcher -match 'trusted_base=') 'effective policy must be rechecked after the trusted gate and before merge'

  $wrongExpected = Invoke-MergeFixture -GateJson $ready -ViewJson $view -WrongExpectedBase
  Assert-MergeTest ($wrongExpected.exitCode -ne 0 -and @($wrongExpected.json.blockers) -contains 'expected_merge_commit_parents_mismatch' -and -not $wrongExpected.gh.Contains('pr merge')) 'a potential merge generated for another base must never mutate'

  $ambiguous = Invoke-MergeFixture -GateJson $ready -ViewJson $view -MergeExit 1 -PostState 'MERGED'
  Assert-MergeTest ($ambiguous.exitCode -eq 0 -and $ambiguous.json.status -eq 'ALREADY_MERGED' -and $ambiguous.json.merge_commit_sha -eq ('d' * 40)) 'recover an ambiguous command failure by exact post-merge verification'
  Assert-MergeTest (([regex]::Matches($ambiguous.gh, 'pr merge')).Count -eq 1) 'confirmed merge must never be retried'

  $previous = Invoke-MergeFixture -GateJson $ready -ViewJson $view -AlreadyMerged
  Assert-MergeTest ($previous.json.status -eq 'ALREADY_MERGED' -and -not $previous.gh.Contains('pr merge') -and -not $previous.launcher.Trim()) 'previously merged PR must report the observed commit without another merge attempt or gate'

  $mismatch = Invoke-MergeFixture -GateJson $ready -ViewJson $view -WrongMergeTree
  Assert-MergeTest ($mismatch.exitCode -ne 0 -and $mismatch.json.status -eq 'MERGED_UNVERIFIED' -and $mismatch.json.merge_commit_sha -eq ('d' * 40) -and $mismatch.json.reason -eq 'post_merge_tree_mismatch') 'landed tree mismatch must report the real merge without claiming verification'
  Assert-MergeTest (([regex]::Matches($mismatch.gh, 'pr merge')).Count -eq 1) 'landed tree mismatch cannot trigger a second merge'

  $unknown = Invoke-MergeFixture -GateJson $ready -ViewJson $view -PostState 'UNAVAILABLE'
  Assert-MergeTest ($unknown.exitCode -ne 0 -and $unknown.json.status -eq 'MERGE_UNVERIFIED' -and $unknown.json.reason -eq 'post_merge_state_unavailable') 'successful command exit without authenticated PR state does not verify a merge'
  Assert-MergeTest (([regex]::Matches($unknown.gh, 'pr merge')).Count -eq 1) 'unreadable post-state cannot trigger a second merge'

  $fixtureTree = (& git -C $repoRoot rev-parse "${base}^{tree}").Trim()
  $first = (& git -C $repoRoot commit-tree $fixtureTree -p $base -m 'first constituent').Trim()
  $second = (& git -C $repoRoot commit-tree $fixtureTree -p $first -m 'second constituent').Trim()
  $stackHead = (& git -C $repoRoot commit-tree $fixtureTree -p $second -m 'stack integration').Trim()
  $unrelated = (& git -C $repoRoot commit-tree $fixtureTree -p $base -m 'unrelated constituent').Trim()
  $stackReady = $ready | ConvertFrom-Json
  foreach ($name in @('reviewedHead', 'prHead', 'remoteHead', 'ciHead')) { $stackReady.sha.$name = $stackHead }
  $stackView = $view | ConvertFrom-Json; $stackView.headRefOid = $stackHead
  $stackArgs = @{ GateJson = ($stackReady | ConvertTo-Json -Depth 6 -Compress); ViewJson = ($stackView | ConvertTo-Json -Compress); ReviewedHead = $stackHead }
  $stack = Invoke-MergeFixture @stackArgs -Constituents @($first, $second)
  Assert-MergeTest ($stack.exitCode -eq 0 -and $stack.json.status -eq 'MERGED' -and $stack.gh.Contains("--match-head-commit $stackHead --merge")) 'declared stack must default to an ancestry-preserving merge'
  $wrongStack = Invoke-MergeFixture @stackArgs -Constituents @($first, $unrelated) -MergeMethod 'merge'
  Assert-MergeTest ($wrongStack.exitCode -ne 0 -and @($wrongStack.json.blockers) -contains 'constituent_head_not_ancestor' -and -not $wrongStack.gh.Contains('pr merge')) 'same-tree but unrelated constituent must block a stack merge'
  $graftPath = Join-Path $tempRoot 'legacy-grafts'
  Set-Content -LiteralPath $graftPath -Value "$stackHead $second $unrelated" -Encoding ascii
  $priorGraft = $env:GIT_GRAFT_FILE
  try {
    $env:GIT_GRAFT_FILE = $graftPath
    $graftedStack = Invoke-MergeFixture @stackArgs -Constituents @($first, $unrelated) -MergeMethod 'merge'
    Assert-MergeTest ($graftedStack.exitCode -ne 0 -and @($graftedStack.json.blockers) -contains 'constituent_head_not_ancestor' -and -not $graftedStack.gh.Contains('pr merge')) 'legacy graft metadata must never count as published commit ancestry'
  } finally { [Environment]::SetEnvironmentVariable('GIT_GRAFT_FILE', $priorGraft, 'Process') }
  foreach ($rewrite in @('squash', 'rebase')) {
    $rewrittenStack = Invoke-MergeFixture @stackArgs -Constituents @($first, $second) -MergeMethod $rewrite
    Assert-MergeTest ($rewrittenStack.exitCode -ne 0 -and @($rewrittenStack.json.blockers) -contains 'stack_requires_merge_method' -and -not $rewrittenStack.gh.Contains('pr merge')) 'a stack cannot be merged with a rewriting method'
  }

  $waited = Invoke-MergeFixture -GateJson $ready -ViewJson $view -WaitSeconds 180
  Assert-MergeTest ($waited.exitCode -eq 0 -and $waited.launcher.Contains('check_wait_seconds=180')) "explicit wait must reach trusted base launcher: $($waited.text)"
  Assert-MergeTest ($waited.gh.Contains("--match-head-commit $head")) 'waiting must retain exact-head merge binding'
  foreach ($invalidWait in @(-1, 1801)) {
    $invalid = Invoke-MergeFixture -GateJson $ready -ViewJson $view -WaitSeconds $invalidWait
    Assert-MergeTest ($invalid.exitCode -ne 0 -and -not $invalid.launcher.Trim() -and -not $invalid.gh.Trim()) 'invalid wait must reject before gate or GitHub commands'
  }
  $wrongWaitBase = Invoke-MergeFixture -GateJson $ready -ViewJson $view -SuppliedBase $otherHead -WaitSeconds 180
  Assert-MergeTest ($wrongWaitBase.exitCode -ne 0 -and @($wrongWaitBase.json.blockers) -contains 'merge_base_sha_mismatch' -and -not $wrongWaitBase.gh.Contains('pr merge')) 'wait must not bypass a wrong supplied base'
  $waitWrongGate = $ready | ConvertFrom-Json; $waitWrongGate.sha.ciHead = $otherHead
  $wrongWaitHead = Invoke-MergeFixture -GateJson ($waitWrongGate | ConvertTo-Json -Depth 6 -Compress) -ViewJson $view -WaitSeconds 180
  Assert-MergeTest ($wrongWaitHead.exitCode -ne 0 -and @($wrongWaitHead.json.blockers) -contains 'merge_gate_sha_mismatch' -and -not $wrongWaitHead.gh.Contains('pr merge')) 'wait must not bypass wrong qualified head'

  $oldRecorded = $ready | ConvertFrom-Json; $oldRecorded.sha.baseHead = $otherHead
  $oldView = $view | ConvertFrom-Json; $oldView.baseRefOid = $otherHead
  $disjoint = Invoke-MergeFixture -GateJson ($oldRecorded | ConvertTo-Json -Compress -Depth 6) -ViewJson ($oldView | ConvertTo-Json -Compress) -RecordedBase $otherHead -ConfiguredStrictDisabled
  Assert-MergeTest ($disjoint.exitCode -ne 0 -and @($disjoint.json.blockers) -contains 'configured_main_strict_disabled' -and [string]::IsNullOrWhiteSpace($disjoint.launcher)) 'known non-strict configuration must stop before launching the full evaluator'
  $movedTarget = Invoke-MergeFixture -GateJson $ready -ViewJson $view -NextLiveTip $otherHead
  Assert-MergeTest ($movedTarget.exitCode -ne 0 -and @($movedTarget.json.blockers) -contains 'live_target_changed') 'target advancement after qualification must block'
  Assert-MergeTest (-not $movedTarget.gh.Contains('pr merge')) 'target advancement must never reach merge'
  foreach ($failure in @('missing', 'branch', 'repository')) {
    $badRef = Invoke-MergeFixture -GateJson $ready -ViewJson $view -RefFailure $failure
    Assert-MergeTest ($badRef.exitCode -ne 0 -and -not $badRef.gh.Contains('pr merge')) "invalid target $failure must stop before merge"
  }
  $badRef = Invoke-MergeFixture -GateJson $ready -ViewJson $view -LiveTip 'short'
  Assert-MergeTest ($badRef.exitCode -ne 0 -and -not $badRef.gh.Contains('pr merge')) 'malformed target SHA must stop before merge'

  $cleanupAfterSuccess = Invoke-MergeFixture -GateJson $ready -ViewJson $view -CleanupFailure
  Assert-MergeTest ($cleanupAfterSuccess.exitCode -eq 0 -and $cleanupAfterSuccess.json.status -eq 'MERGED') "cleanup failure must not turn a successful merge into failure: exit=$($cleanupAfterSuccess.exitCode); $($cleanupAfterSuccess.text)"
  Assert-MergeTest ($cleanupAfterSuccess.text.Contains('merge_executor_cleanup_failed')) 'cleanup failure must remain visible separately'
  Assert-MergeTest (([regex]::Matches($cleanupAfterSuccess.gh, 'pr merge')).Count -eq 1) 'successful merge with cleanup failure must never retry'

  $cleanupAfterFailure = Invoke-MergeFixture -GateJson $ready -ViewJson $view -MergeExit 1 -CleanupFailure
  Assert-MergeTest ($cleanupAfterFailure.exitCode -ne 0 -and $cleanupAfterFailure.json.status -eq 'BLOCKED' -and @($cleanupAfterFailure.json.blockers) -contains 'merge_failed') 'cleanup must preserve a genuine merge failure'
  Assert-MergeTest ($cleanupAfterFailure.text.Contains('merge_executor_cleanup_failed')) 'blocked merge cleanup failure must remain visible separately'
  Assert-MergeTest (([regex]::Matches($cleanupAfterFailure.gh, 'pr merge')).Count -eq 1) 'failed merge with cleanup failure must never retry'

  $derived = Invoke-MergeFixture -GateJson $ready -ViewJson $view
  Assert-MergeTest ($derived.exitCode -eq 0) 'omitted base must derive from live PR'

  & git -C $repoRoot add scripts/trusted-merge-gate.ps1
  $replacementTree = (& git -C $repoRoot write-tree).Trim()
  $replacementCommit = ((& git -C $repoRoot commit-tree $replacementTree -p $base -m 'replacement tree') -join "`n").Trim()
  & git -C $repoRoot replace $base $replacementCommit
  try {
    $replaceAttack = Invoke-MergeFixture -GateJson $ready -ViewJson $view
    Assert-MergeTest ($replaceAttack.exitCode -eq 0 -and $replaceAttack.json.status -eq 'MERGED') 'local replace ref must not change trusted gate execution'
  } finally {
    & git -C $repoRoot replace -d $base | Out-Null
  }

  $wrongBase = Invoke-MergeFixture -GateJson $ready -ViewJson $view -SuppliedBase $otherHead
  Assert-MergeTest ($wrongBase.exitCode -ne 0 -and @($wrongBase.json.blockers) -contains 'merge_base_sha_mismatch') 'candidate supplied as base must block'
  Assert-MergeTest (-not $wrongBase.gh.Contains('pr merge')) 'wrong base must never merge'

  foreach ($field in @('liveTargetHead', 'fetchedTargetHead', 'trustedPolicySha')) {
    $wrongBinding = $ready | ConvertFrom-Json
    $wrongBinding.sha.$field = $otherHead
    $wrong = Invoke-MergeFixture -GateJson ($wrongBinding | ConvertTo-Json -Compress -Depth 6) -ViewJson $view
    Assert-MergeTest ($wrong.exitCode -ne 0 -and @($wrong.json.blockers) -contains 'merge_gate_base_mismatch' -and -not $wrong.gh.Contains('pr merge')) "wrong $field must not reach merge"
  }
  $oldPolicy = $ready | ConvertFrom-Json
  $oldPolicy.repositoryPolicy.strictRequiredStatusChecksPolicy = $false
  $tightened = Invoke-MergeFixture -GateJson ($oldPolicy | ConvertTo-Json -Compress -Depth 6) -ViewJson $view
  Assert-MergeTest ($tightened.exitCode -ne 0 -and @($tightened.json.blockers) -contains 'merge_gate_freshness_policy_changed') 'strict policy tightening after gate must require requalification'

  $wrongGate = $ready | ConvertFrom-Json
  $wrongGate.sha.ciHead = $otherHead
  $wrong = Invoke-MergeFixture -GateJson ($wrongGate | ConvertTo-Json -Compress -Depth 6) -ViewJson $view
  Assert-MergeTest ($wrong.exitCode -ne 0 -and @($wrong.json.blockers) -contains 'merge_gate_sha_mismatch') 'wrong CI head must block'

  $stale = $view | ConvertFrom-Json
  $stale.headRefOid = $otherHead
  $changed = Invoke-MergeFixture -GateJson $ready -ViewJson ($stale | ConvertTo-Json -Compress)
  Assert-MergeTest ($changed.exitCode -ne 0 -and @($changed.json.blockers) -contains 'pr_head_mismatch') 'moved PR head must block'
  $stale.headRefOid = $head
  $stale.baseRefOid = $otherHead
  $changedBase = Invoke-MergeFixture -GateJson $ready -ViewJson ($stale | ConvertTo-Json -Compress)
  Assert-MergeTest ($changedBase.exitCode -ne 0 -and @($changedBase.json.blockers) -contains 'pr_base_mismatch') 'moved PR base must block'
  $changedNonstrictBase = Invoke-MergeFixture -GateJson $ready -ViewJson ($stale | ConvertTo-Json -Compress) -StrictPolicy 'false'
  Assert-MergeTest ($changedNonstrictBase.exitCode -ne 0 -and @($changedNonstrictBase.json.blockers) -contains 'effective_main_strict_disabled') 'known non-strict protection must stop before trusted qualification'
  Assert-MergeTest (-not $changedNonstrictBase.gh.Contains('pr merge') -and [string]::IsNullOrWhiteSpace($changedNonstrictBase.launcher)) 'non-strict protection must not launch an expensive qualification or merge'

  foreach ($scenario in @(
      @{ Name = 'closed'; Change = @{ state = 'CLOSED' }; Blocker = 'pr_not_open' },
      @{ Name = 'draft'; Change = @{ isDraft = $true }; Blocker = 'pr_is_draft' },
      @{ Name = 'conflict'; Change = @{ mergeable = 'CONFLICTING' }; Blocker = 'pr_not_mergeable' },
      @{ Name = 'blocked state'; Change = @{ mergeStateStatus = 'BLOCKED' }; Blocker = 'pr_merge_state_not_clean' }
      @{ Name = 'unstable state'; Change = @{ mergeStateStatus = 'UNSTABLE' }; Blocker = 'pr_merge_state_not_clean' },
      @{ Name = 'retargeted'; Change = @{ baseRefName = 'other' }; Blocker = 'unexpected_pr_base_branch' }
    )) {
    $scenarioView = $view | ConvertFrom-Json
    foreach ($property in $scenario.Change.Keys) { $scenarioView.$property = $scenario.Change[$property] }
    $result = Invoke-MergeFixture -GateJson $ready -ViewJson ($scenarioView | ConvertTo-Json -Compress)
    Assert-MergeTest ($result.exitCode -ne 0 -and @($result.json.blockers) -contains $scenario.Blocker) "$($scenario.Name) must block"
    Assert-MergeTest (-not $result.gh.Contains('pr merge')) "$($scenario.Name) must not reach GitHub merge"
  }

  $gateCrashed = Invoke-MergeFixture -GateJson $ready -ViewJson $view -GateExit 1
  Assert-MergeTest ($gateCrashed.exitCode -ne 0 -and -not $gateCrashed.gh.Contains('pr merge')) 'gate failure must block'

  $mergeFailed = Invoke-MergeFixture -GateJson $ready -ViewJson $view -MergeExit 1
  Assert-MergeTest ($mergeFailed.exitCode -ne 0 -and ([regex]::Matches($mergeFailed.gh, 'pr merge')).Count -eq 1) 'merge failure must never retry'

  # The candidate wrapper may run before this option exists in the immutable
  # base launcher. Zero/default remains compatible; nonzero never falls back.
  $originalBase = $base
  $oldGate = "[CmdletBinding()]`n" + $trustedGate.Replace(', [int]$CheckWaitSeconds = 0', '').Replace('; check_wait_seconds=$CheckWaitSeconds', '')
  Set-Content -LiteralPath (Join-Path $scriptsDir 'trusted-merge-gate.ps1') -Value $oldGate -Encoding utf8NoBOM
  & git -C $repoRoot add scripts/trusted-merge-gate.ps1
  & git -C $repoRoot commit --quiet -m 'legacy advanced launcher fixture'
  $base = (& git -C $repoRoot rev-parse HEAD).Trim()
  $legacyReady = $ready | ConvertFrom-Json
  foreach ($field in @('baseHead', 'liveTargetHead', 'fetchedTargetHead', 'trustedPolicySha')) { $legacyReady.sha.$field = $base }
  $legacyView = $view | ConvertFrom-Json; $legacyView.baseRefOid = $base
  try {
    $legacy = Invoke-MergeFixture -GateJson ($legacyReady | ConvertTo-Json -Depth 6 -Compress) -ViewJson ($legacyView | ConvertTo-Json -Compress)
    Assert-MergeTest ($legacy.exitCode -eq 0 -and $legacy.json.status -eq 'MERGED') "default must remain compatible with an old immutable advanced launcher: $($legacy.text)"
    $legacyZero = Invoke-MergeFixture -GateJson ($legacyReady | ConvertTo-Json -Depth 6 -Compress) -ViewJson ($legacyView | ConvertTo-Json -Compress) -WaitSeconds 0
    Assert-MergeTest ($legacyZero.exitCode -eq 0 -and $legacyZero.json.status -eq 'MERGED') 'explicit zero must preserve old-base default semantics'
    $legacyWait = Invoke-MergeFixture -GateJson ($legacyReady | ConvertTo-Json -Depth 6 -Compress) -ViewJson ($legacyView | ConvertTo-Json -Compress) -WaitSeconds 180
    Assert-MergeTest ($legacyWait.exitCode -ne 0 -and -not $legacyWait.gh.Contains('pr merge')) 'unsupported nonzero wait must fail closed without a silent default fallback'
  } finally { $base = $originalBase }

  $badMethod = Invoke-MergeFixture -GateJson $ready -ViewJson $view -MergeMethod 'invalid'
  Assert-MergeTest ($badMethod.exitCode -ne 0 -and @($badMethod.json.blockers) -contains 'merge_method_invalid') 'invalid merge method must block'
} finally {
  $env:PATH = $priorPath
  foreach ($name in @('BABEL_MERGE_TEST_BASE', 'BABEL_MERGE_TEST_GATE_JSON', 'BABEL_MERGE_TEST_PR_VIEW',
      'BABEL_MERGE_TEST_GATE_EXIT', 'BABEL_MERGE_TEST_MERGE_EXIT', 'BABEL_MERGE_TEST_GH_LOG',
      'BABEL_MERGE_TEST_LAUNCHER_LOG', 'BABEL_MERGE_TEST_SCRIPT', 'BABEL_MERGE_TEST_RECORDED',
      'BABEL_MERGE_TEST_LIVE_TIP', 'BABEL_MERGE_TEST_NEXT_TIP', 'BABEL_MERGE_TEST_REF_FAILURE', 'BABEL_MERGE_TEST_HEAD',
      'BABEL_MERGE_TEST_POST_STATE', 'BABEL_MERGE_TEST_WRONG_EXPECTED_BASE', 'BABEL_MERGE_TEST_WRONG_MERGE_TREE',
      'BABEL_MERGE_TEST_ALREADY_MERGED', 'BABEL_MERGE_TEST_STRICT')) { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
  Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
}

# Keep both forwarding seams in the existing mandatory CI fixture entrypoint.
& $pwshPath -NoProfile -NonInteractive -File (Join-Path $PSScriptRoot 'test-trusted-merge-gate-forwarding.ps1')
Assert-MergeTest ($LASTEXITCODE -eq 0) 'trusted launcher forwarding fixture must pass'

Write-Output 'AGENT_PR_MERGE_TEST_PASS'
