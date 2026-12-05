[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$chatReviewController = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot '..\babel-pr-review.mts')
if ($chatReviewController -notmatch [regex]::Escape("gitAt(trustedRoot, ['merge-base', '--is-ancestor', trustedSha, baseSha])") -or
    $chatReviewController -notmatch 'TRUSTED_REVIEW_SOURCE_NOT_IN_BASE_HISTORY') {
  throw 'Babel review controller must reject a trusted installation that is not in the PR base history before cache or provider use.'
}
$env:GIT_ALLOW_PROTOCOL = 'file'

$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$pwsh = (Get-Command pwsh -ErrorAction Stop).Source
$gitCandidate = 'C:\Program Files\Git\cmd\git.exe'
$git = if (Test-Path -LiteralPath $gitCandidate -PathType Leaf) { $gitCandidate } else { (Get-Command git -ErrorAction Stop).Source }
$tempRoot = Join-Path $repoRoot ('.tmp-agent-git-readiness-' + [Guid]::NewGuid().ToString('N'))
$fakeGh = Join-Path $tempRoot 'fake-gh.ps1'
$remote = Join-Path $tempRoot 'remote.git'
$fixture = Join-Path $tempRoot 'fixture'
$worktrees = Join-Path $tempRoot 'worktrees'

function Assert-AgentTest {
  param([Parameter(Mandatory = $true)][bool]$Condition, [Parameter(Mandatory = $true)][string]$Message)
  if (-not $Condition) { throw "ASSERTION FAILED: $Message" }
}

function Invoke-TestGit {
  param(
    [Parameter(Mandatory = $true)][string]$WorkingDirectory,
    [Parameter(Mandatory = $true)][AllowEmptyString()][string[]]$Arguments,
    [switch]$IgnoreFailure
  )
  Push-Location -LiteralPath $WorkingDirectory
  try {
    $output = @(& $git @Arguments 2>&1 | ForEach-Object { [string]$_ })
    $exitCode = $LASTEXITCODE
  } finally {
    Pop-Location
  }
  if ($exitCode -ne 0 -and -not $IgnoreFailure) { throw "git failed ($exitCode) [$($Arguments -join ' ')]: $($output -join ' ')" }
  return (($output -join "`n").Trim())
}

function Invoke-TestScript {
  param([Parameter(Mandatory = $true)][string]$Script, [Parameter(Mandatory = $true)][string[]]$Arguments)
  $quotedArguments = @($Arguments | ForEach-Object {
      if ([string]$_ -match '^-[A-Za-z]') { [string]$_ } else { "'$(($_ -replace "'", "''"))'" }
    }) -join ' '
  $command = "& '$($Script -replace "'", "''")' $quotedArguments"
  $output = @(& $pwsh -NoLogo -NoProfile -Command $command 2>&1 | ForEach-Object { [string]$_ })
  return [pscustomobject]@{
    exitCode = $LASTEXITCODE
    text = ($output -join "`n")
  }
}

try {
  New-Item -ItemType Directory -Path $tempRoot -Force | Out-Null
  Invoke-TestGit -WorkingDirectory $tempRoot -Arguments @('init', '--bare', '--initial-branch=main', $remote) | Out-Null
  New-Item -ItemType Directory -Path $fixture -Force | Out-Null
  Invoke-TestGit -WorkingDirectory $fixture -Arguments @('init', '--initial-branch=main') | Out-Null
  Invoke-TestGit -WorkingDirectory $fixture -Arguments @('config', 'user.name', 'Babel Agent Readiness Test') | Out-Null
  Invoke-TestGit -WorkingDirectory $fixture -Arguments @('config', 'user.email', 'agent-readiness@example.invalid') | Out-Null
  Set-Content -LiteralPath (Join-Path $fixture 'README.md') -Value '# fixture' -Encoding utf8
  Invoke-TestGit -WorkingDirectory $fixture -Arguments @('add', 'README.md') | Out-Null
  Invoke-TestGit -WorkingDirectory $fixture -Arguments @('commit', '-m', 'fixture base') | Out-Null
  $mainSha = Invoke-TestGit -WorkingDirectory $fixture -Arguments @('rev-parse', 'HEAD')
  Copy-Item -Path (Join-Path $fixture '.git\objects\*') -Destination (Join-Path $remote 'objects') -Recurse -Force
  Invoke-TestGit -WorkingDirectory $fixture -Arguments @('remote', 'add', 'origin', 'https://github.com/gthgomez/Babel.git') | Out-Null
  $mappedRemote = if ($IsWindows) { 'file:///' + ([IO.Path]::GetFullPath($remote)).Replace('\', '/') } else { 'file://' + [IO.Path]::GetFullPath($remote) }
  Invoke-TestGit -WorkingDirectory $fixture -Arguments @('config', "url.$mappedRemote.insteadOf", 'https://github.com/gthgomez/Babel.git') | Out-Null
  Invoke-TestGit -WorkingDirectory $fixture -Arguments @('config', '--add', "url.$mappedRemote.insteadOf", 'https://github.com/gthgomez/Babel') | Out-Null
  Invoke-TestGit -WorkingDirectory $fixture -Arguments @('config', 'protocol.file.allow', 'always') | Out-Null
  Invoke-TestGit -WorkingDirectory $remote -Arguments @('update-ref', 'refs/heads/main', $mainSha) | Out-Null
  Invoke-TestGit -WorkingDirectory $fixture -Arguments @('switch', '-c', 'agent/fixture') | Out-Null
  Set-Content -LiteralPath (Join-Path $fixture 'change.txt') -Value 'change' -Encoding utf8
  Invoke-TestGit -WorkingDirectory $fixture -Arguments @('add', 'change.txt') | Out-Null
  Invoke-TestGit -WorkingDirectory $fixture -Arguments @('commit', '-m', 'fixture change') | Out-Null
  $headSha = Invoke-TestGit -WorkingDirectory $fixture -Arguments @('rev-parse', 'HEAD')
  Copy-Item -Path (Join-Path $fixture '.git\objects\*') -Destination (Join-Path $remote 'objects') -Recurse -Force
  Invoke-TestGit -WorkingDirectory $remote -Arguments @('update-ref', 'refs/heads/agent/fixture', $headSha) | Out-Null
  Invoke-TestGit -WorkingDirectory $fixture -Arguments @('config', '--local', '--unset-all', 'credential.helper') -IgnoreFailure | Out-Null
  Invoke-TestGit -WorkingDirectory $fixture -Arguments @('config', '--local', '--add', 'credential.helper', '') | Out-Null
  Invoke-TestGit -WorkingDirectory $fixture -Arguments @('config', '--local', '--add', 'credential.helper', '!gh auth git-credential') | Out-Null

  $mainRefJson = '{"ref":"refs/heads/main","url":"https://api.github.com/repos/gthgomez/Babel/git/refs/heads/main","object":{"type":"commit","sha":"' + $mainSha + '"}}'
  @(
    'param([Parameter(ValueFromRemainingArguments=$true)][string[]]$Arguments)',
    'if ($Arguments.Count -gt 0 -and $Arguments[0] -eq "--version") { Write-Output "gh version 2.97.0"; exit 0 }',
    'if ($Arguments.Count -gt 1 -and $Arguments[0] -eq "auth" -and $Arguments[1] -eq "status") { exit 0 }',
    'if ($Arguments.Count -gt 1 -and $Arguments[0] -eq "repo" -and $Arguments[1] -eq "view") { Write-Output ''{"nameWithOwner":"gthgomez/Babel","defaultBranchRef":{"name":"main"}}''; exit 0 }',
    'if ($Arguments.Count -gt 1 -and $Arguments[0] -eq "api" -and $Arguments[1] -eq "repos/gthgomez/Babel") { Write-Output "gthgomez/Babel"; exit 0 }',
    'exit 1') | Set-Content -LiteralPath $fakeGh -Encoding utf8

  $preflightScript = Join-Path $repoRoot 'scripts\agent-preflight.ps1'
  $preflightArguments = @(
    '-RepoRoot', $fixture,
    '-GitPath', $git,
    '-GhPath', $fakeGh,
    '-ExpectedBranch', 'agent/fixture',
    '-ExpectedHeadSha', $headSha,
    '-ExpectedBaseSha', $mainSha
  )
  $missingBaseRun = Invoke-TestScript -Script $preflightScript -Arguments $preflightArguments
  $missingBase = $missingBaseRun.text | ConvertFrom-Json
  Assert-AgentTest ($missingBaseRun.exitCode -ne 0 -and $missingBase.blockers -contains 'remote_base_stale_fetch_required') 'missing base must request a separate fetch'
  $trackingRefs = Invoke-TestGit -WorkingDirectory $fixture -Arguments @('for-each-ref', '--format=%(objectname)', 'refs/remotes/origin/main')
  Assert-AgentTest ([string]::IsNullOrWhiteSpace($trackingRefs)) 'preflight must not fetch or create tracking refs'
  # Explicit fixture mutation prepares the evidence that the read-only helper
  # previously fetched for itself. Production callers make this a separate step.
  Invoke-TestGit -WorkingDirectory $fixture -Arguments @('fetch', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main') | Out-Null
  Invoke-TestGit -WorkingDirectory $fixture -Arguments @('update-ref', 'refs/remotes/origin/main', $headSha) | Out-Null
  $staleBaseRun = Invoke-TestScript -Script $preflightScript -Arguments $preflightArguments
  $staleBase = $staleBaseRun.text | ConvertFrom-Json
  Assert-AgentTest ($staleBaseRun.exitCode -ne 0 -and $staleBase.blockers -contains 'remote_base_stale_fetch_required') 'stale base must request a separate fetch'
  $unchangedTracking = Invoke-TestGit -WorkingDirectory $fixture -Arguments @('rev-parse', 'refs/remotes/origin/main')
  Assert-AgentTest ($unchangedTracking -eq $headSha) 'preflight must leave stale refs unchanged'
  Invoke-TestGit -WorkingDirectory $fixture -Arguments @('update-ref', 'refs/remotes/origin/main', $mainSha) | Out-Null
  $preflightRun = Invoke-TestScript -Script $preflightScript -Arguments $preflightArguments
  Assert-AgentTest ($preflightRun.exitCode -eq 0) "preflight should pass: $($preflightRun.text)"
  $preflight = $preflightRun.text | ConvertFrom-Json
  Assert-AgentTest ([bool]$preflight.ok) 'preflight result should be ok'
  Assert-AgentTest ([bool]$preflight.pushReady) 'preflight should be push-ready'
  Assert-AgentTest ([bool]$preflight.checks.AUTH_OK) 'preflight should verify GitHub auth'
  Assert-AgentTest ([bool]$preflight.checks.REMOTE_OK) 'preflight should verify the remote repository'
  Assert-AgentTest ([bool]$preflight.checks.REMOTE_CREDENTIAL_FREE) 'preflight should reject credential-bearing remotes'
  Assert-AgentTest ([bool]$preflight.checks.CREDENTIAL_PROVIDER_GH) 'preflight should verify repo-local gh credentials'

  # Standard GitHub authentication does not depend on a prescribed Git helper.
  Invoke-TestGit -WorkingDirectory $fixture -Arguments @('config', '--local', '--unset-all', 'credential.helper') | Out-Null
  $noHelperRun = Invoke-TestScript -Script $preflightScript -Arguments $preflightArguments
  $noHelper = $noHelperRun.text | ConvertFrom-Json
  Assert-AgentTest ($noHelperRun.exitCode -eq 0 -and $noHelper.ok) 'optional helper must not block an authenticated runner'
  Assert-AgentTest (-not [bool]$noHelper.checks.CREDENTIAL_PROVIDER_GH) 'missing helper must remain visible'
  Invoke-TestGit -WorkingDirectory $fixture -Arguments @('config', '--local', '--add', 'credential.helper', '') | Out-Null
  Invoke-TestGit -WorkingDirectory $fixture -Arguments @('config', '--local', '--add', 'credential.helper', '!gh auth git-credential') | Out-Null
  Assert-AgentTest ([string]$preflight.head -eq $headSha) 'preflight should report local HEAD'

  Set-Content -LiteralPath (Join-Path $fixture 'dirty.txt') -Value 'dirty' -Encoding utf8
  $statusScript = Join-Path $repoRoot 'scripts\agent-git-status.ps1'
  $statusRun = Invoke-TestScript -Script $statusScript -Arguments @('-RepoRoot', $fixture, '-GitPath', $git, '-ExpectedRepository', 'gthgomez/Babel')
  Assert-AgentTest ($statusRun.exitCode -eq 0) "status should report successfully: $($statusRun.text)"
  $status = $statusRun.text | ConvertFrom-Json
  Assert-AgentTest (-not [bool]$status.worktree.clean) 'status should identify a dirty worktree'
  Assert-AgentTest (@($status.worktree.dirtyPaths) -contains 'dirty.txt') 'status should report the dirty path'
  Remove-Item -LiteralPath (Join-Path $fixture 'dirty.txt') -Force

  $worktreeScript = Join-Path $repoRoot 'scripts\agent-worktree.ps1'
  $worktreeRun = Invoke-TestScript -Script $worktreeScript -Arguments @(
    '-Action', 'create',
    '-RepoRoot', $fixture,
    '-GitPath', $git,
    '-ExpectedRepository', 'gthgomez/Babel',
    '-WorktreeRoot', $worktrees,
    '-Name', 'fixture-isolated'
  )
  Assert-AgentTest ($worktreeRun.exitCode -eq 0) "worktree create should pass: $($worktreeRun.text)"
  $worktree = $worktreeRun.text | ConvertFrom-Json
  Assert-AgentTest ([bool]$worktree.ok) 'worktree create should be ok'
  Assert-AgentTest ([bool]$worktree.isolated) 'created worktree should be isolated'
  Assert-AgentTest (Test-Path -LiteralPath $worktree.path -PathType Container) 'created worktree path should exist'
  $isolatedPreflightRun = Invoke-TestScript -Script $preflightScript -Arguments @(
    '-RepoRoot', $worktree.path,
    '-GitPath', $git,
    '-GhPath', $fakeGh,
    '-ExpectedBranch', 'agent/fixture-isolated',
    '-ExpectedHeadSha', $worktree.head,
    '-ExpectedBaseSha', $mainSha
  )
  Assert-AgentTest ($isolatedPreflightRun.exitCode -eq 0) "isolated preflight should pass: $($isolatedPreflightRun.text)"
  $isolatedPreflight = $isolatedPreflightRun.text | ConvertFrom-Json
  Assert-AgentTest ([bool]$isolatedPreflight.checks.WORKTREE_ISOLATED) 'isolated preflight should identify linked worktree'
  Assert-AgentTest ([bool]$isolatedPreflight.checks.CREDENTIAL_PROVIDER_GH) 'isolated preflight should inherit repo-local gh credentials'
  Invoke-TestGit -WorkingDirectory $fixture -Arguments @('worktree', 'remove', $worktree.path) | Out-Null

  # Review-size advice must not become a publication/staging gate. Exercise the
  # real planner with a tracked 1,544-line delta and 31 files, independently
  # crossing each threshold. Unknown-path disposition remains a separate guard.
  $planFixture = Join-Path $tempRoot 'plan-fixture'
  New-Item -ItemType Directory -Path (Join-Path $planFixture 'tools') -Force | Out-Null
  Invoke-TestGit -WorkingDirectory $planFixture -Arguments @('init', '--initial-branch=main') | Out-Null
  Invoke-TestGit -WorkingDirectory $planFixture -Arguments @('config', 'user.email', 'plan-test@example.com') | Out-Null
  Invoke-TestGit -WorkingDirectory $planFixture -Arguments @('config', 'user.name', 'Plan Test') | Out-Null
  foreach ($index in 1..31) {
    Set-Content -LiteralPath (Join-Path $planFixture "tools/file-$index.txt") -Value 'base' -Encoding utf8
  }
  Invoke-TestGit -WorkingDirectory $planFixture -Arguments @('add', '--', 'tools') | Out-Null
  Invoke-TestGit -WorkingDirectory $planFixture -Arguments @('commit', '-m', 'planner base') | Out-Null
  foreach ($index in 1..31) {
    Add-Content -LiteralPath (Join-Path $planFixture "tools/file-$index.txt") -Value 'changed' -Encoding utf8
  }
  Add-Content -LiteralPath (Join-Path $planFixture 'tools/file-1.txt') -Value (1..1513 | ForEach-Object { "line $_" }) -Encoding utf8
  $planner = Join-Path $repoRoot 'tools/plan-public-commit.ps1'
  foreach ($thresholds in @(@('-MaxFiles', '30', '-MaxChangedLines', '9999'), @('-MaxFiles', '99', '-MaxChangedLines', '1500'), @())) {
    $planRun = Invoke-TestScript -Script $planner -Arguments (@('-RepoRoot', $planFixture, '-Json') + $thresholds)
    $plan = $planRun.text | ConvertFrom-Json
    Assert-AgentTest ($planRun.exitCode -eq 0 -and $plan.safeToStage) 'size alone must not block a classified ship slice'
    Assert-AgentTest ($plan.budgets.mode -eq 'advisory' -and @($plan.batches).Count -eq 1 -and -not $plan.batches[0].withinBudget) 'above-threshold size must remain visible advisory evidence'
    Assert-AgentTest ($plan.batches[0].files -eq 31 -and $plan.batches[0].changedLines -eq 1544) 'planner must retain exact review counts'
  }
  $planTextRun = Invoke-TestScript -Script $planner -Arguments @('-RepoRoot', $planFixture)
  Assert-AgentTest ($planTextRun.exitCode -eq 0 -and $planTextRun.text -match 'above review guidance' -and $planTextRun.text -notmatch 'SPLIT REQUIRED') 'text advice must describe reviewability without demanding a split'
  Set-Content -LiteralPath (Join-Path $planFixture 'AGENTS.md') -Value 'contributor policy' -Encoding utf8
  $ownerPlanRun = Invoke-TestScript -Script $planner -Arguments @('-RepoRoot', $planFixture, '-Json')
  $ownerPlan = $ownerPlanRun.text | ConvertFrom-Json
  $ownerRecord = @($ownerPlan.records | Where-Object { $_.path -eq 'AGENTS.md' })
  Assert-AgentTest ($ownerPlanRun.exitCode -eq 0 -and $ownerPlan.safeToStage -and $ownerRecord.Count -eq 1 -and $ownerRecord[0].disposition -eq 'ship' -and $ownerRecord[0].batch -eq 'workflow') 'canonical policy owner must have consistent ship disposition and workflow batch'
  Set-Content -LiteralPath (Join-Path $planFixture 'unclassified.txt') -Value 'unknown' -Encoding utf8
  $unknownPlanRun = Invoke-TestScript -Script $planner -Arguments @('-RepoRoot', $planFixture, '-Json')
  $unknownPlan = $unknownPlanRun.text | ConvertFrom-Json
  Assert-AgentTest (-not $unknownPlan.safeToStage -and $unknownPlan.nextAction -match 'resolve investigate/vault') 'unknown-path staging guard must remain independent of size guidance'

  Write-Output 'agent-git-readiness: PASS'
  exit 0
} catch {
  Write-Error $_
  exit 1
} finally {
  if (Test-Path -LiteralPath $tempRoot) {
    $resolvedTempRoot = [IO.Path]::GetFullPath($tempRoot)
    if ([IO.Path]::GetDirectoryName($resolvedTempRoot) -ne [IO.Path]::GetFullPath($repoRoot) -or [IO.Path]::GetFileName($resolvedTempRoot) -notmatch '^\.tmp-agent-git-readiness-[0-9a-f]{32}$') { throw 'Refusing unexpected readiness fixture cleanup target.' }
    Remove-Item -LiteralPath $resolvedTempRoot -Recurse -Force
  }
}
