# Offline integration test for the trusted control plane.
#
# Builds a fixture git repository whose BASE commit carries the base-rooted
# gate, materializes the
# candidate as a detached isolated worktree exactly like the GitHub workflow
# does, and runs the real trusted-merge-gate launcher against a shim `gh`
# executable so no network access is needed.
#
# Coverage:
#   1. RED control-plane change + two controller-owned V3 reviews -> audit passes
#   2. one exact Babel chat review satisfies GREEN/NORMAL; RED/CRITICAL needs two
#   3. missing or invalid evidence blocks protected scope and remains advisory otherwise
#   4. dirty candidate worktree blocks
[CmdletBinding()]
param(
  [string]$RepoRoot = (Join-Path $PSScriptRoot '..\..'),
  [string]$DebugOutputDirectory = '',
  [ValidateSet('RED', 'GREEN')][string]$CandidateLane = 'RED'
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$git = (Get-Command git -ErrorAction Stop).Source
# Reuse the production coverage/digest/policy helpers so the fixture builds the
# exact V3 shape the gate recomputes from live history.
Import-Module (Join-Path $RepoRoot 'scripts/agent-pr-gate-common.psm1') -Force
$minimumIndependentReviewCount = Get-AgentMinimumReviewCount -Lane $CandidateLane
$root = Join-Path ([IO.Path]::GetTempPath()) ('babel-tcp-integration-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root -Force | Out-Null
$candidatePath = Join-Path $root 'candidate'
$failures = @()

function Invoke-Step {
  param([string]$Name, [scriptblock]$Action)
  try { & $Action; Write-Output "ok $Name" }
  catch { $script:failures += $Name; Write-Output "FAIL $Name : $($_.Exception.Message)" }
}

# The gate's catch-all fallback omits reviewPolicy. Under StrictMode a direct
# read masks the real failure, so surface the gate's own error instead.
function Get-GateReviewPolicy {
  param([Parameter(Mandatory = $true)]$Run)
  if ($null -eq $Run.result -or -not $Run.result.PSObject.Properties['reviewPolicy']) {
    $message = if ($null -ne $Run.result) { [string]$Run.result.errorMessage } else { 'no JSON result' }
    throw "gate aborted: $message"
  }
  return $Run.result.reviewPolicy
}

function Assert-InvalidReviewGate {
  param($Run)
  $protected = $CandidateLane -eq 'RED'
  if ((Get-GateReviewPolicy $Run).independentReviewSatisfied -or
      ($Run.exitCode -ne 0) -ne $protected -or
      ($Run.result.blockers -contains 'protected_independent_review_required') -ne $protected) {
    throw 'Invalid review must block only protected scope.'
  }
}

try {
  # ---- fixture remote (bare) + base commit ----
  # Forward slashes keep Get-AgentRemoteSlug's github.com/ pattern matching
  # working on Windows paths.
  $barePath = ($root + '/fake-github.com/gthgomez/Babel.git')
  New-Item -ItemType Directory -Path $barePath -Force | Out-Null
  & $git init --bare --initial-branch=main $barePath 2>&1 | Out-Null
  $seedPath = Join-Path $root 'seed'
  New-Item -ItemType Directory -Path $seedPath -Force | Out-Null
  & $git -C $seedPath init --initial-branch=main 2>&1 | Out-Null
  & $git -C $seedPath config user.email gate-test@example.com
  & $git -C $seedPath config user.name 'Gate Test'
  & $git -C $seedPath remote add origin $barePath
  & $git -C $seedPath commit --allow-empty -m 'previously merged installation' 2>&1 | Out-Null
  $previousInstallationSha = (& $git -C $seedPath rev-parse HEAD).Trim()
  foreach ($relative in @('scripts/agent-pr-gate.ps1', 'scripts/agent-pr-gate-common.psm1', 'scripts/agent-pr-gate-evidence.psm1', 'scripts/agent-main-ruleset.psm1', 'scripts/agent-review-evidence.ps1', 'scripts/agent-git-common.psm1', 'scripts/trusted-merge-gate.ps1', 'scripts/materialize-independent-review-receipt.ps1', 'config/review-risk-policy.json')) {
    $target = Join-Path $seedPath $relative
    New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $RepoRoot $relative) -Destination $target -Force
  }
  Set-Content -LiteralPath (Join-Path $seedPath 'product.txt') -Value 'base product file' -Encoding utf8NoBOM
  & $git -C $seedPath add -A
  & $git -C $seedPath commit -m 'base with merge gate' 2>&1 | Out-Null
  $baseSha = (& $git -C $seedPath rev-parse HEAD).Trim()
  & $git -C $seedPath push origin main 2>&1 | Out-Null
  & $git -C $seedPath update-ref refs/remotes/origin/main $baseSha

  # Not merged into base: a predecessor of the candidate must not be allowed
  # to certify its own descendant merely because their SHA strings differ.
  & $git -C $seedPath commit --allow-empty -m 'unmerged reviewer installation' 2>&1 | Out-Null
  $unmergedInstallationSha = (& $git -C $seedPath rev-parse HEAD).Trim()

  # ---- candidate commit changes the RED control plane (main stays at base) ----
  if ($CandidateLane -eq 'RED') {
    Add-Content -LiteralPath (Join-Path $seedPath 'scripts/agent-git-common.psm1') -Value '# candidate control-plane change' -Encoding utf8NoBOM
    Set-Content -LiteralPath (Join-Path $seedPath 'scripts/agent-pr-gate.ps1') -Value "throw 'CANDIDATE_GATE_MUST_NOT_EXECUTE'" -Encoding utf8NoBOM
  }
  Set-Content -LiteralPath (Join-Path $seedPath 'feature.txt') -Value 'candidate feature' -Encoding utf8NoBOM
  & $git -C $seedPath add -A
  & $git -C $seedPath commit -m 'candidate control-plane change' 2>&1 | Out-Null
  $headSha = (& $git -C $seedPath rev-parse HEAD).Trim()
  & $git -C $seedPath branch candidate-head $headSha
  & $git -C $seedPath push origin candidate-head:refs/heads/candidate-head 2>&1 | Out-Null
  & $git -C $seedPath checkout --detach HEAD 2>&1 | Out-Null

  # ---- controller review evidence computed against the fixture history ----
  # The gate recomputes scope, numstat digest and exact-diff coverage from the
  # live candidate history, so build the fixture with the same helpers.
  $scope = @(& $git -C $seedPath -c core.quotepath=false diff --no-ext-diff --no-textconv --name-only ('{0}...{1}' -f $baseSha, $headSha) |
      ForEach-Object { [string]$_ } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
  $numstat = @(& $git -C $seedPath diff --no-ext-diff --no-textconv --numstat ('{0}...{1}' -f $baseSha, $headSha) | ForEach-Object { [string]$_ })
  $numstatDigest = Get-AgentNumstatDigest -NumstatLines $numstat
  $coverage = Get-AgentExactDiffCoverage -GitPath $git -RepoRoot $seedPath -BaseSha $baseSha -HeadSha $headSha

  $evidencePath = Join-Path $root 'ai-reviews.json'

  $taskHash = 'a' * 64
  $candidateDigest = 'c' * 64
  $reviewedAt = [DateTimeOffset]::UtcNow.ToString('o')
  $builder = [ordered]@{ kind = 'codex'; principal_id = 'codex-builder-p1'; execution_id = 'codex-builder-e1' }
  function New-V3Review {
    param([string]$Suffix)
    [ordered]@{
      schema_version = 3; kind = 'independent_agent_review_v3'
      repository = 'gthgomez/Babel'; pr_number = 4242; base_sha = $baseSha; head_sha = $headSha
      candidate_digest = $candidateDigest; diff_numstat_digest = $numstatDigest
      task_id = 'task-4242'; task_hash = $taskHash
      builder = $builder
      reviewer = [ordered]@{ kind = 'babel'; principal_id = "reviewer-$Suffix"; execution_id = "reviewer-e-$Suffix" }
      controller_run_id = 'controller-run-4242'; challenge_id = "challenge-$Suffix"
      runtime = [ordered]@{
        agent_kind = 'babel'; adapter_id = 'babel-chat-v1'
        controller_execution_id = "reviewer-e-$Suffix"; provider_execution_id = "child-$Suffix"; session_id = "child-$Suffix"
        parent_execution_id = 'codex-builder-e1'; fresh_context = $true; read_only_enforced = $true
        source_sha = $baseSha; execution_purpose = 'FINAL_CERTIFICATION'; fresh_process = $true
      }
      review_mode = 'exact_diff'; execution_purpose = 'FINAL_CERTIFICATION'
      reviewed_at = $reviewedAt
      scope = @($scope)
      verdict = 'APPROVE'; findings = @(); blocking_findings = @()
      isolation = [ordered]@{ candidate_write = $false; github_mutation = $false; merge = $false; controller_state_access = $false }
      coverage = [ordered]@{ diff_consumed = $true; diff_sha256 = $coverage.sha256; diff_lines_total = $coverage.lines; diff_lines_read = $coverage.lines; changed_paths = @($scope).Count; source_paths_opened = @() }
    }
  }
  $handoff = [ordered]@{
    schema_version = 3; kind = 'host_review_handoff_v3'
    repository = 'gthgomez/Babel'; pr_number = 4242; base_sha = $baseSha; head_sha = $headSha
    candidate_digest = $candidateDigest; diff_numstat_digest = $numstatDigest
    task_id = 'task-4242'; task_hash = $taskHash; controller_run_id = 'controller-run-4242'
    reviews = @((New-V3Review 'a'), (New-V3Review 'b'))
  }
  $bundle = [ordered]@{
    schema_version = 3; kind = 'github_host_review_bundle_v3'
    repository = 'gthgomez/Babel'; pr_number = 4242; base_sha = $baseSha; head_sha = $headSha
    candidate_digest = $candidateDigest; publisher_id = '91163862'; comment_id = '102'
    provenance = 'OWNER_AUTHENTICATED_GITHUB_EVIDENCE'; handoff = $handoff
  }
  $bundle | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath $evidencePath -Encoding utf8NoBOM
  @{ id = 102; user = @{ id = 91163862; login = 'gthgomez'; type = 'User' }
     issue_url = 'https://api.github.com/repos/gthgomez/Babel/issues/4242'
     body = '<!-- babel-controller-independent-review-v3 -->' + ($handoff | ConvertTo-Json -Depth 30 -Compress)
  } | ConvertTo-Json -Depth 40 | Set-Content -LiteralPath (Join-Path $root 'comment-102.json') -Encoding utf8NoBOM

  # ---- gh shim ----
  $shimDir = Join-Path $root 'shim'
  New-Item -ItemType Directory -Path $shimDir -Force | Out-Null
  $rulesetDetail = [ordered]@{
    id = 19597161; name = 'protect-main'; enforcement = 'active'; source = 'gthgomez/Babel'; source_type = 'Repository'; bypass_actors = @()
    rules = @(
      [ordered]@{ type = 'pull_request'; parameters = [ordered]@{ required_approving_review_count = 0; required_review_thread_resolution = $true; require_code_owner_review = $false; allowed_merge_methods = @('merge'); } },
      [ordered]@{ type = 'required_status_checks'; parameters = [ordered]@{ strict_required_status_checks_policy = $true; required_status_checks = @([ordered]@{ context = 'security'; integration_id = 15368 }, [ordered]@{ context = 'public-content-policy'; integration_id = 15368 }, [ordered]@{ context = 'linux-validation'; integration_id = 15368 }, [ordered]@{ context = 'public-pr-metadata'; integration_id = 15368 }, [ordered]@{ context = 'windows-portability'; integration_id = 15368 }, [ordered]@{ context = 'trusted-control-plane'; integration_id = 15368 }) } }
    )
  }
  $checkRuns = @()
  $peerChecks = @(@('security', 'pull_request'), @('public-content-policy', 'pull_request'), @('linux-validation', 'pull_request'), @('windows-portability', 'pull_request'), @('public-pr-metadata', 'pull_request_target'))
  $runId = 5000
  foreach ($peer in $peerChecks) {
    $runId++
    $checkRuns += [ordered]@{
      name = $peer[0]; head_sha = $headSha; status = 'completed'; conclusion = 'success'; id = [string]$runId
      check_suite = [ordered]@{ id = [string]$runId }; started_at = '2026-09-04T00:00:00Z'; completed_at = '2026-09-04T00:05:00Z'
      event = $peer[1]
      workflow_name = if ($peer[1] -eq 'pull_request_target') { 'Public PR Metadata' } else { 'Public Release Gate' }
      workflow_id = [string]$runId; workflow_run_id = [string]$runId; workflow_run_attempt = 1
      details_url = "https://ci.example.test/runs/$runId"
      app = [ordered]@{ id = 15368; slug = 'github-actions'; name = 'GitHub Actions' }
    }
  }
  $runsJson = [ordered]@{ total_count = $checkRuns.Count; check_runs = $checkRuns }
  $runsJson | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath (Join-Path $root 'check-runs.json') -Encoding utf8NoBOM
  $runsById = @()
  foreach ($peer in $peerChecks) {
    $runId++
    $runsById += [ordered]@{ id = $runId; name = $peer[0]; event = $peer[1]; workflow_name = if ($peer[1] -eq 'pull_request_target') { 'Public PR Metadata' } else { 'Public Release Gate' }; workflow_id = [string]$runId; workflow_run_id = [string]$runId; workflow_run_attempt = 1; head_sha = $headSha }
  }
  $runsById | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath (Join-Path $root 'run-metadata.json') -Encoding utf8NoBOM

  $shimScript = @'
param([Parameter(ValueFromRemainingArguments = $true)][string[]]$GhArguments)
$ErrorActionPreference = 'Stop'
$root = $env:TCP_TEST_ROOT
$text = $GhArguments -join ' '
function Emit([string]$Value) { Write-Output $Value; exit 0 }
if ($text -match 'repos/gthgomez/Babel --jq') { Emit 'gthgomez/Babel' }
if ($text -match 'repos/gthgomez/Babel$') { Emit '{"full_name":"gthgomez/Babel","owner":{"id":91163862,"type":"User"}}' }
if ($text -match '^repo view') { Emit '{"nameWithOwner":"gthgomez/Babel","defaultBranchRef":{"name":"main"}}' }
if ($text -match '^pr view') { Emit (Get-Content -Raw (Join-Path $root 'pr-view.json')) }
if ($text -match 'rulesets\?per_page') { Emit '[{"name":"protect-main","enforcement":"active","id":19597161}]' }
if ($text -match 'rulesets/19597161') { Emit (Get-Content -Raw (Join-Path $root 'ruleset.json')) }
if ($text -match 'rules/branches/main') { Emit '[{"type":"required_status_checks","ruleset_id":19597161,"ruleset_source":"gthgomez/Babel","ruleset_source_type":"Repository","parameters":{"strict_required_status_checks_policy":true}}]' }
if ($text -match 'check-runs\?filter=all&per_page') { Emit (Get-Content -Raw (Join-Path $root 'check-runs.json')) }
if ($text -match 'actions/runs\?head_sha') { Emit '{"total_count":0,"workflow_runs":[]}' }
if ($text -match 'git/ref/heads/main') { Emit ('{"ref":"refs/heads/main","url":"https://api.github.com/repos/gthgomez/Babel/git/refs/heads/main","object":{"type":"commit","sha":"' + $env:TCP_TEST_LIVE_TARGET + '"}}') }
if ($text -match 'actions/runs/(\d+)') {
  $id = $Matches[1]
  $runs = Get-Content -Raw (Join-Path $root 'run-metadata.json') | ConvertFrom-Json
  $run = $runs | Where-Object { [string]$_.workflow_run_id -eq $id } | Select-Object -First 1
  if ($run) { Emit ($run | ConvertTo-Json -Depth 10 -Compress) }
  Emit '{}'
}
if ($text -match 'api graphql') {
  Emit '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[],"pageInfo":{"hasNextPage":false,"endCursor":null}}}}}}'
}
if ($text -match 'issues/comments/(\d+)') { Emit (Get-Content -Raw (Join-Path $root ("comment-{0}.json" -f $Matches[1]))) }
if ($text -match 'issues/4242/comments') { Emit (Get-Content -Raw (Join-Path $root 'comments.json')) }
Emit '{"message":"shim-default"}' | Out-Null
Write-Output '{"message":"shim-default"}'
exit 0
'@
  Set-Content -LiteralPath (Join-Path $shimDir 'gh.ps1') -Value $shimScript -Encoding utf8NoBOM
  if ($IsWindows) {
    # PowerShell resolves gh.ps1 through PATH; the bounded process runner
    # launches it in a child PowerShell process, like a real gh executable.
  } else {
    # POSIX wrapper so `Get-Command gh` resolves this shim ahead of any system
    # gh, and so the shim runs as a child process (its `exit` must not end the
    # gate). Build with explicit LF: this file may use CRLF, and a CR in the
    # shebang makes the kernel fail to exec the shim.
    $posixShim = @(
      '#!/bin/sh'
      'exec pwsh -NoProfile -NonInteractive -File "$(dirname "$0")/gh.ps1" "$@"'
    ) -join "`n"
    $posixShimPath = Join-Path $shimDir 'gh'
    Set-Content -LiteralPath $posixShimPath -Value $posixShim -Encoding utf8NoBOM
    & chmod +x $posixShimPath
    if ($LASTEXITCODE -ne 0) { throw 'Unable to mark the gh shim executable.' }
  }
  $prView = [ordered]@{
    number = 4242; url = 'https://github.com/gthgomez/Babel/pull/4242'; state = 'OPEN'; isDraft = $false
    baseRefName = 'main'; baseRefOid = $baseSha; headRefName = 'candidate-head'; headRefOid = $headSha
    mergeable = 'MERGEABLE'; mergeStateStatus = 'CLEAN'; reviewDecision = 'REVIEW_REQUIRED'
    reviews = @(); isCrossRepository = $false; headRepositoryOwner = [ordered]@{ login = 'gthgomez' }; headRepository = [ordered]@{ name = 'Babel' }
  }
  $prView | ConvertTo-Json -Depth 10 -Compress | Set-Content -LiteralPath (Join-Path $root 'pr-view.json') -Encoding utf8NoBOM
  $rulesetDetail | ConvertTo-Json -Depth 10 -Compress | Set-Content -LiteralPath (Join-Path $root 'ruleset.json') -Encoding utf8NoBOM

  # ---- candidate materialization (exactly like the workflow) ----
  & $git -C $seedPath fetch origin candidate-head 2>&1 | Out-Null
  & $git -C $seedPath worktree add --detach $candidatePath $headSha 2>&1 | Out-Null

  function Invoke-Gate {
    param([string]$Label, [hashtable]$Extra, [string]$EventName = 'pull_request_target', [string]$OriginMainSha = $baseSha,
      [string]$LiveTargetSha = '', [string]$EvaluatorSha = '')
    if (-not $LiveTargetSha) { $LiveTargetSha = $OriginMainSha }
    if (-not $EvaluatorSha) { $EvaluatorSha = $LiveTargetSha }
    $previousOriginMain = (& $git -C $seedPath rev-parse refs/remotes/origin/main).Trim()
    & $git -C $seedPath update-ref refs/remotes/origin/main $OriginMainSha
    if ($LASTEXITCODE -ne 0) { throw 'Unable to set fixture fetched target.' }
    $outputPath = Join-Path $root ("result-{0}.json" -f $Label)
    $argumentList = @(
      '-NoProfile', '-NonInteractive', '-File', (Join-Path $seedPath 'scripts/trusted-merge-gate.ps1'),
      '-PR', '4242', '-BaseSha', $EvaluatorSha, '-RepoRoot', $candidatePath, '-ReviewedHeadSha', $headSha,
      '-AuditOnly', '-RequireIsolatedWorktree', '-OutputFormat', 'json'
    )
    foreach ($key in $Extra.Keys) { $argumentList += $key; $argumentList += $Extra[$key] }
    $env:TCP_TEST_ROOT = $root
    $env:TCP_TEST_LIVE_TARGET = $LiveTargetSha
    $previousPath = $env:PATH
    $env:PATH = "$shimDir$([IO.Path]::PathSeparator)$previousPath"
    # Mirror the trusted workflow environment so the gate's self-check
    # deferral for trusted-control-plane activates exactly as in CI.
    $env:GITHUB_ACTIONS = 'true'
    $env:GITHUB_EVENT_NAME = $EventName
    $env:GITHUB_WORKFLOW = 'Trusted Control Plane'
    $env:GITHUB_JOB = 'trusted-control-plane'
    try {
      & pwsh @argumentList *> $outputPath
      $code = $LASTEXITCODE
    } finally {
      $env:PATH = $previousPath
      Remove-Item Env:TCP_TEST_ROOT -ErrorAction SilentlyContinue
      Remove-Item Env:TCP_TEST_LIVE_TARGET -ErrorAction SilentlyContinue
      & $git -C $seedPath update-ref refs/remotes/origin/main $previousOriginMain
      Remove-Item Env:GITHUB_ACTIONS -ErrorAction SilentlyContinue
      Remove-Item Env:GITHUB_EVENT_NAME -ErrorAction SilentlyContinue
      Remove-Item Env:GITHUB_WORKFLOW -ErrorAction SilentlyContinue
      Remove-Item Env:GITHUB_JOB -ErrorAction SilentlyContinue
    }
    $text = (Get-Content -Raw $outputPath)
    if ($DebugOutputDirectory) {
      New-Item -ItemType Directory -Path $DebugOutputDirectory -Force | Out-Null
      Copy-Item -LiteralPath $outputPath -Destination (Join-Path $DebugOutputDirectory ("{0}.txt" -f $Label)) -Force
    }
    $jsonStart = $text.IndexOf('{')
    $jsonEnd = $text.LastIndexOf('}')
    $result = if ($jsonStart -ge 0 -and $jsonEnd -gt $jsonStart) { $text.Substring($jsonStart, $jsonEnd - $jsonStart + 1) | ConvertFrom-Json } else { $null }
    return [pscustomobject]@{ exitCode = $code; result = $result; raw = $text }
  }

  function Invoke-Transport {
    $previousPath = $env:PATH
    $previousTestRoot = $env:TCP_TEST_ROOT
    $env:PATH = "$shimDir$([IO.Path]::PathSeparator)$previousPath"
    $env:TCP_TEST_ROOT = $root
    try {
      $transportDirectory = Join-Path $root 'transport'
      & pwsh -NoProfile -NonInteractive -File (Join-Path $seedPath 'scripts/materialize-independent-review-receipt.ps1') `
        -PR 4242 -Repository gthgomez/Babel -BaseSha $baseSha -HeadSha $headSha `
        -EvidenceDirectory $transportDirectory | Out-Null
      if ($LASTEXITCODE -ne 0) { throw 'Review transport failed.' }
      return Join-Path $transportDirectory 'ai-reviews.json'
    } finally {
      $env:PATH = $previousPath
      $env:TCP_TEST_ROOT = $previousTestRoot
    }
  }

  Invoke-Step 'transport-filters-untrusted-comments-and-passes-gate' {
    $validComment = Get-Content -Raw (Join-Path $root 'comment-102.json') | ConvertFrom-Json
    $spoof = $validComment | ConvertTo-Json -Depth 30 | ConvertFrom-Json
    $spoof.id = 103
    $spoof.user = @{ id = 15368; login = 'github-actions[bot]'; type = 'Bot' }
    $malformed = $validComment | ConvertTo-Json -Depth 30 | ConvertFrom-Json
    $malformed.id = 104
    $malformed.user = @{ id = 15368; login = 'github-actions[bot]'; type = 'Bot' }
    $malformed.body = '<!-- babel-controller-independent-review-v3 -->{"head_sha":"missing-base"}'
    $stale = $validComment | ConvertTo-Json -Depth 30 | ConvertFrom-Json
    $stale.id = 105
    $stale.body = $stale.body.Replace($headSha, ('0' * 40))
    @($validComment, $spoof, $malformed, $stale) | ConvertTo-Json -Depth 30 |
      Set-Content -LiteralPath (Join-Path $root 'comments.json') -Encoding utf8NoBOM
    $transportPath = Invoke-Transport
    $transported = Get-Content -Raw $transportPath | ConvertFrom-Json
    if ($transported.handoff.reviews.Count -ne 2 -or $transported.publisher_id -ne '91163862') { throw 'Transport accepted untrusted comments or lost the owner handoff.' }
    $run = Invoke-Gate -Label 'transport-positive' -Extra @{ '-AutonomousReviewEvidencePath' = $transportPath }
    if ($run.exitCode -ne 0) { throw "Transported evidence did not pass gate: $($run.result.blockers -join ',')" }
  }

  # 1. positive: base-derived change with controller-owned V3 reviews.
  Invoke-Step 'controller-reviews-pass' {
    $run = Invoke-Gate -Label 'positive' -Extra @{ '-AutonomousReviewEvidencePath' = $evidencePath }
    $policy = Get-GateReviewPolicy $run
    if ($run.exitCode -ne 0) { throw "exit=$($run.exitCode) blockers=$($run.result.blockers -join ',')" }
    if ($run.result.blockers.Count -ne 0) { throw "unexpected blockers: $($run.result.blockers -join ',')" }
    if ($policy.effectiveRiskLane -ne $CandidateLane) { throw "unexpected lane: $($policy.effectiveRiskLane)" }
    if ($policy.independentReviewRequired -ne ($CandidateLane -eq 'RED') -or $policy.minimumIndependentReviewCount -ne $minimumIndependentReviewCount) { throw 'Review policy must match the trusted risk scope.' }
    if (-not $policy.independentReviewSatisfied) { throw 'Valid supplied evidence must remain valid.' }
    if ($policy.observedIndependentReviewCount -ne 2) { throw 'the positive fixture must retain both valid reviews' }
  }

  Invoke-Step 'review-controller-run-id-mismatch-blocked' {
    $changed = $bundle | ConvertTo-Json -Depth 30 | ConvertFrom-Json
    $changed.handoff.reviews[0].controller_run_id = 'another-controller-run'
    $validation = Test-AgentHostReviewBundleV3 -Bundle $changed -Repository gthgomez/Babel -PR 4242 `
      -BaseSha $baseSha -HeadSha $headSha -ExpectedNumstatDigest $numstatDigest `
      -MinimumReviewCount $minimumIndependentReviewCount -PublisherId '91163862' `
      -ExpectedCandidateDigest $candidateDigest -ExpectedScope $scope `
      -ExpectedDiffSha256 $coverage.sha256 -ExpectedDiffLines $coverage.lines
    if ($validation.valid -or $validation.errors -notcontains 'controller_review_bundle_run_id_mismatch') {
      throw 'A review from another controller run must not join this handoff.'
    }
  }

  Invoke-Step 'builder-session-reuse-blocked' {
    $changed = $bundle | ConvertTo-Json -Depth 30 | ConvertFrom-Json
    $changed.handoff.reviews[0].runtime.session_id = $builder.execution_id
    $validation = Test-AgentHostReviewBundleV3 -Bundle $changed -Repository gthgomez/Babel -PR 4242 `
      -BaseSha $baseSha -HeadSha $headSha -ExpectedNumstatDigest $numstatDigest `
      -MinimumReviewCount $minimumIndependentReviewCount -PublisherId '91163862' `
      -ExpectedCandidateDigest $candidateDigest -ExpectedScope $scope `
      -ExpectedDiffSha256 $coverage.sha256 -ExpectedDiffLines $coverage.lines
    if ($validation.valid -or $validation.errors -notcontains 'independent_evidence_observed_child_identity_invalid') {
      throw 'The builder session cannot be the observed reviewer session.'
    }
  }

  Invoke-Step 'mixed-builder-handoff-blocked' {
    $changed = $bundle | ConvertTo-Json -Depth 30 | ConvertFrom-Json
    $changed.handoff.reviews[1].builder.execution_id = 'another-builder-execution'
    $changed.handoff.reviews[1].runtime.parent_execution_id = 'another-builder-execution'
    $validation = Test-AgentHostReviewBundleV3 -Bundle $changed -Repository gthgomez/Babel -PR 4242 `
      -BaseSha $baseSha -HeadSha $headSha -ExpectedNumstatDigest $numstatDigest `
      -MinimumReviewCount $minimumIndependentReviewCount -PublisherId '91163862' `
      -ExpectedCandidateDigest $candidateDigest -ExpectedScope $scope `
      -ExpectedDiffSha256 $coverage.sha256 -ExpectedDiffLines $coverage.lines
    if ($validation.valid -or $validation.errors -notcontains 'controller_review_bundle_builder_mismatch') {
      throw 'Reviews from different builders cannot share one controller run.'
    }
  }

  foreach ($installationCase in @(
      @{ Name = 'exact-base-controller-pass'; Sha = $baseSha; Pass = $true },
      @{ Name = 'older-controller-invalid'; Sha = $previousInstallationSha; Pass = $false },
      @{ Name = 'unmerged-candidate-ancestor-reviewer-invalid'; Sha = $unmergedInstallationSha; Pass = $false },
      @{ Name = 'missing-reviewer-source-invalid'; Sha = ('d' * 40); Pass = $false }
    )) {
    Invoke-Step $installationCase.Name {
      $sourceBundle = $bundle | ConvertTo-Json -Depth 30 | ConvertFrom-Json
      foreach ($review in $sourceBundle.handoff.reviews) { $review.runtime.source_sha = $installationCase.Sha }
      $sourcePath = Join-Path $root ('{0}.json' -f $installationCase.Name)
      $sourceBundle | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath $sourcePath -Encoding utf8NoBOM
      $sourceComment = Get-Content -Raw (Join-Path $root 'comment-102.json') | ConvertFrom-Json
      $sourceComment.body = '<!-- babel-controller-independent-review-v3 -->' + ($sourceBundle.handoff | ConvertTo-Json -Depth 30 -Compress)
      $sourceComment | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath (Join-Path $root 'comments.json') -Encoding utf8NoBOM
      try {
        $run = Invoke-Gate -Label $installationCase.Name -Extra @{ '-AutonomousReviewEvidencePath' = $sourcePath }
      } finally {
        Get-Content -Raw (Join-Path $root 'comment-102.json') | Set-Content -LiteralPath (Join-Path $root 'comments.json') -Encoding utf8NoBOM
      }
      if ($installationCase.Pass) {
        if ($run.exitCode -ne 0) { throw 'The exact base controller must remain eligible.' }
      } else {
        Assert-InvalidReviewGate $run
        if ((Get-GateReviewPolicy $run).independentReviewEvidenceErrors -notcontains 'autonomous_evidence_controller_source_not_exact_base') {
          throw 'An older, unmerged, or unavailable controller must not satisfy protected review.'
        }
      }
    }
  }

  Invoke-Step 'non-strict-policy-reports-qualification-but-blocks-merge' {
    # Advance trusted main from its own previous tip, never from the candidate
    # whose gate intentionally throws. R stays old; B/F/P advance together.
    $previousSeedHead = (& $git -C $seedPath rev-parse HEAD).Trim()
    & $git -C $seedPath checkout --detach $baseSha 2>&1 | Out-Null
    & $git -C $seedPath commit --allow-empty -m 'advance main after candidate opened' 2>&1 | Out-Null
    $advancedMain = (& $git -C $seedPath rev-parse HEAD).Trim()
    & $git -C $seedPath push origin HEAD:refs/heads/main 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Unable to advance fixture trusted main.' }
    $rulesetDetail.rules[1].parameters.strict_required_status_checks_policy = $false
    $rulesetDetail | ConvertTo-Json -Depth 10 -Compress | Set-Content -LiteralPath (Join-Path $root 'ruleset.json') -Encoding utf8NoBOM
    $stalePrView = $prView | ConvertTo-Json -Depth 10 -Compress | ConvertFrom-Json
    $stalePrView.baseRefOid = $baseSha
    $stalePrView | ConvertTo-Json -Depth 10 -Compress | Set-Content -LiteralPath (Join-Path $root 'pr-view.json') -Encoding utf8NoBOM
    try {
      $run = Invoke-Gate -Label 'non-strict-policy' -Extra @{ '-AutonomousReviewEvidencePath' = $evidencePath } -OriginMainSha $advancedMain
      if ($run.exitCode -eq 0 -or $run.result.blockers -notcontains 'merge_native_strict_required' -or
          $run.result.blockers -contains 'pr_base_sha_is_stale' -or $run.result.ciEvidence.state -ne 'complete') {
        throw "Non-strict rules must record CI evidence and block merge on native protection: $($run.result.blockers -join ',')"
      }
      if ($CandidateLane -eq 'RED' -and (Get-GateReviewPolicy $run).independentReviewEvidenceErrors -notcontains 'protected_review_base_changed') {
        throw 'Protected review must bind the live base even when GitHub rules permit a stale branch.'
      }
      if (-not [bool]$run.result.checks.STALE_BASE_INTEGRATION_CLEAR) { throw 'Stale-base integration clearance must be evaluated.' }
      if ($run.result.sha.baseHead -ne $baseSha -or $run.result.sha.liveTargetHead -ne $advancedMain -or
          $run.result.sha.fetchedTargetHead -ne $advancedMain -or $run.result.sha.trustedPolicySha -ne $advancedMain) {
        throw 'Recorded provenance and actual live/fetched/evaluator identities must remain distinct.'
      }
      $staleFetch = Invoke-Gate -Label 'stale-fetched-target' -Extra @{} -LiveTargetSha $advancedMain
      if ($staleFetch.exitCode -eq 0 -or $staleFetch.result.blockers -notcontains 'remote_base_stale_fetch_required') { throw 'A genuinely stale fetch must still block.' }
      $oldEvaluator = Invoke-Gate -Label 'old-evaluator' -Extra @{} -OriginMainSha $advancedMain -EvaluatorSha $baseSha
      if ($oldEvaluator.exitCode -eq 0 -or $oldEvaluator.result.blockers -notcontains 'execution_base_superseded') { throw 'An older evaluator must not certify the new target.' }
      $rulesetDetail.rules[1].parameters.strict_required_status_checks_policy = $true
      $rulesetDetail | ConvertTo-Json -Depth 10 -Compress | Set-Content -LiteralPath (Join-Path $root 'ruleset.json') -Encoding utf8NoBOM
      $strictStale = Invoke-Gate -Label 'strict-stale-ancestry' -Extra @{} -OriginMainSha $advancedMain
      if ($strictStale.exitCode -eq 0 -or $strictStale.result.blockers -notcontains 'pr_base_sha_is_stale') { throw 'Strict policy must reject actual stale ancestry.' }
    } finally {
      & $git -C $barePath update-ref refs/heads/main $baseSha
      & $git -C $seedPath checkout --detach $previousSeedHead 2>&1 | Out-Null
      & $git -C $seedPath update-ref refs/remotes/origin/main $baseSha
      $rulesetDetail.rules[1].parameters.strict_required_status_checks_policy = $true
      $rulesetDetail | ConvertTo-Json -Depth 10 -Compress | Set-Content -LiteralPath (Join-Path $root 'ruleset.json') -Encoding utf8NoBOM
      $prView | ConvertTo-Json -Depth 10 -Compress | Set-Content -LiteralPath (Join-Path $root 'pr-view.json') -Encoding utf8NoBOM
      Remove-Item Env:TCP_TEST_LIVE_TARGET -ErrorAction SilentlyContinue
    }
  }

  # A comment event cannot represent the required PR check. The separate
  # comment job requests a rerun of the original pull_request_target audit.
  Invoke-Step 'issue-comment-cannot-satisfy-pr-check' {
    $run = Invoke-Gate -Label 'issue-comment' -Extra @{ '-AutonomousReviewEvidencePath' = $evidencePath } -EventName 'issue_comment'
    if ($run.exitCode -eq 0) { throw 'Comment event unexpectedly satisfied the PR check.' }
  }

  # 2. One exact Babel chat review satisfies GREEN/NORMAL; RED/CRITICAL requires
  #    two reviews only to validate optional certification evidence.
  Invoke-Step 'one-review-pass' {
    $oneReviewPath = Join-Path $root 'ai-review-one.json'
    $oneReviewBundle = $bundle | ConvertTo-Json -Depth 30 | ConvertFrom-Json
    $oneReviewBundle.comment_id = '106'
    $oneReviewBundle.handoff.reviews = @($oneReviewBundle.handoff.reviews[0])
    $oneReviewBundle | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath $oneReviewPath -Encoding utf8NoBOM
    @{ id = 106; user = @{ id = 91163862; login = 'gthgomez'; type = 'User' }
       issue_url = 'https://api.github.com/repos/gthgomez/Babel/issues/4242'
       body = '<!-- babel-controller-independent-review-v3 -->' + ($oneReviewBundle.handoff | ConvertTo-Json -Depth 30 -Compress)
    } | ConvertTo-Json -Depth 40 | Set-Content -LiteralPath (Join-Path $root 'comments.json') -Encoding utf8NoBOM
    try {
      $run = Invoke-Gate -Label 'one-review' -Extra @{ '-AutonomousReviewEvidencePath' = $oneReviewPath }
    } finally {
      Get-Content -Raw (Join-Path $root 'comment-102.json') | Set-Content -LiteralPath (Join-Path $root 'comments.json') -Encoding utf8NoBOM
    }
    if ($CandidateLane -eq 'RED') {
      Assert-InvalidReviewGate $run
      $policy = Get-GateReviewPolicy $run
      if ($policy.independentReviewEvidenceErrors -notcontains 'controller_review_bundle_insufficient_or_excess_reviews') {
        throw "blockers=$($run.result.blockers -join ',') errors=$($policy.independentReviewEvidenceErrors -join ',')"
      }
    } elseif ($run.exitCode -ne 0) {
      throw "One valid Babel chat review must satisfy every mergeable review lane: $($run.result.blockers -join ',')"
    }
  }

  # 3. A local bundle from a different owner cannot impersonate the live owner handoff.
  Invoke-Step 'wrong-owner-bundle-invalid' {
    $wrongControllerPath = Join-Path $root 'ai-review-wrong-controller.json'
    $wrongControllerBundle = $bundle | ConvertTo-Json -Depth 20 | ConvertFrom-Json
    $wrongControllerBundle.publisher_id = '15368'
    $wrongControllerBundle | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $wrongControllerPath -Encoding utf8NoBOM
    $run = Invoke-Gate -Label 'wrong-controller' -Extra @{ '-AutonomousReviewEvidencePath' = $wrongControllerPath }
    Assert-InvalidReviewGate $run
  }

  Invoke-Step 'forged-local-review-body-invalid' {
    $forgedPath = Join-Path $root 'forged-reviews.json'
    $forged = $bundle | ConvertTo-Json -Depth 20 | ConvertFrom-Json
    $forged.handoff.reviews[0].scope = @('forged local scope')
    $forged | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $forgedPath -Encoding utf8NoBOM
    $run = Invoke-Gate -Label 'forged-body' -Extra @{ '-AutonomousReviewEvidencePath' = $forgedPath }
    Assert-InvalidReviewGate $run
    if ((Get-GateReviewPolicy $run).independentReviewEvidenceErrors -notcontains 'controller_review_live_provenance_mismatch') { throw 'Forged review body was not rejected by live provenance validation.' }
  }

  Invoke-Step 'missing-review-blocks-only-protected-scope' {
    $commentsPath = Join-Path $root 'comments.json'
    $savedComments = Get-Content -Raw -LiteralPath $commentsPath
    try {
      Set-Content -LiteralPath $commentsPath -Value '[]' -Encoding utf8NoBOM
      $run = Invoke-Gate -Label 'missing-review' -Extra @{}
    } finally {
      Set-Content -LiteralPath $commentsPath -Value $savedComments -Encoding utf8NoBOM
    }
    $policy = Get-GateReviewPolicy $run
    $protected = $CandidateLane -eq 'RED'
    if ($policy.independentReviewRequired -ne $protected -or $policy.independentReviewSatisfied) { throw 'Only protected scope requires independently verified review.' }
    if (($run.exitCode -ne 0) -ne $protected -or
        ($run.result.blockers -contains 'protected_independent_review_required') -ne $protected) {
      throw 'Missing protected review must block and missing routine review must remain advisory.'
    }
  }

  # Mutable readiness changes without a new head. A prior draft observation
  # cannot poison the fresh audit, and a newly converted draft must block again.
  Invoke-Step 'draft-ready-draft-same-head' {
    try {
      $prView.isDraft = $true
      $prView | ConvertTo-Json -Depth 10 -Compress | Set-Content -LiteralPath (Join-Path $root 'pr-view.json') -Encoding utf8NoBOM
      $draft = Invoke-Gate -Label 'initial-draft' -Extra @{}
      if ($draft.exitCode -eq 0 -or $draft.result.blockers -notcontains 'pr_is_draft' -or @($draft.result.requiredChecks).Count -ne 0) { throw 'Draft must block before peer CI polling.' }
      $prView.isDraft = $false
      $prView | ConvertTo-Json -Depth 10 -Compress | Set-Content -LiteralPath (Join-Path $root 'pr-view.json') -Encoding utf8NoBOM
      $readyAgain = Invoke-Gate -Label 'ready-again' -Extra @{}
      if ($readyAgain.exitCode -ne 0 -or $readyAgain.result.status -ne 'MERGE_READY' -or $readyAgain.result.sha.prHead -ne $headSha) { throw 'Fresh ready audit must use live readiness at the identical head.' }
      $prView.isDraft = $true
      $prView | ConvertTo-Json -Depth 10 -Compress | Set-Content -LiteralPath (Join-Path $root 'pr-view.json') -Encoding utf8NoBOM
      $draftAgain = Invoke-Gate -Label 'draft-again' -Extra @{}
      if ($draftAgain.exitCode -eq 0 -or $draftAgain.result.blockers -notcontains 'pr_is_draft') { throw 'Prior ready result cannot authorize a newly converted draft.' }
    } finally {
      $prView.isDraft = $false
      $prView | ConvertTo-Json -Depth 10 -Compress | Set-Content -LiteralPath (Join-Path $root 'pr-view.json') -Encoding utf8NoBOM
    }
  }

  # 5. dirty candidate worktree
  Invoke-Step 'dirty-candidate-blocked' {
    Set-Content -LiteralPath (Join-Path $candidatePath 'feature.txt') -Value 'tampered' -Encoding utf8NoBOM
    try {
      $run = Invoke-Gate -Label 'dirty' -Extra @{ '-AutonomousReviewEvidencePath' = $evidencePath }
      if ($run.exitCode -eq 0) { throw 'audit unexpectedly passed' }
      if ($run.result.blockers -notcontains 'dirty_worktree') { throw "blockers=$($run.result.blockers -join ',')" }
    } finally {
      & $git -C $candidatePath checkout -- feature.txt 2>&1 | Out-Null
    }
  }

  Write-Output ''
  if ($failures.Count -gt 0) {
    Write-Output "TRUSTED_CONTROL_PLANE_INTEGRATION_FAIL failures=$($failures -join ',')"
    exit 1
  }
  Write-Output 'TRUSTED_CONTROL_PLANE_INTEGRATION_PASS'
  exit 0
} finally {
  if (Test-Path $root) {
    $resolvedTestRoot = [IO.Path]::GetFullPath($root)
    $expectedTempParent = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd([IO.Path]::DirectorySeparatorChar)
    if ([IO.Path]::GetDirectoryName($resolvedTestRoot) -ne $expectedTempParent -or [IO.Path]::GetFileName($resolvedTestRoot) -notmatch '^babel-tcp-integration-[0-9a-f]{32}$') { throw 'Refusing unexpected test cleanup target.' }
    if ([IO.Path]::GetFullPath($candidatePath) -ne (Join-Path $resolvedTestRoot 'candidate')) { throw 'Refusing unexpected candidate cleanup target.' }
    & $git worktree remove --force $candidatePath 2>$null
    try { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction Stop } catch { Write-Output "warning: temp cleanup deferred ($($_.Exception.Message))" }
  }
}
