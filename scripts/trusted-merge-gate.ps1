[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][int]$PR,
  [Parameter(Mandatory = $true)][string]$BaseSha,
  [Parameter(Mandatory = $true)][string]$RepoRoot,
  [Parameter(Mandatory = $true)][string]$ReviewedHeadSha,
  [ValidateSet('GREEN', 'YELLOW', 'RED', 'BLACK', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL')][string]$RiskTier = 'GREEN',
  [string]$AutonomousReviewEvidencePath = '',
  [string]$BuilderIdentity = 'codex-implementation',
  [ValidateRange(0, 1800)][int]$CheckWaitSeconds = 0,
  [switch]$AuditOnly,
  [switch]$RequireIsolatedWorktree,
  [ValidateSet('json', 'text')][string]$OutputFormat = 'json'
)

# This launcher is the trusted entry point. It must be invoked from the
# immutable base commit (for example, by a pull_request_target workflow or an
# operator checkout), never from the candidate checkout. The candidate is
# treated only as data passed to the materialized gate.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$git = (Get-Command git -ErrorAction Stop).Source
$pwshCommand = Get-Command pwsh -ErrorAction Stop
$pwsh = $pwshCommand.Path
if ([string]::IsNullOrWhiteSpace($pwsh) -or -not (Test-Path -LiteralPath $pwsh -PathType Leaf)) { throw 'Trusted PowerShell runtime unavailable.' }
if ($BaseSha -notmatch '^[0-9a-fA-F]{40}$') { throw 'BaseSha must be an exact commit SHA.' }
$resolvedRepo = (Resolve-Path -LiteralPath $RepoRoot -ErrorAction Stop).Path
$materialized = Join-Path ([IO.Path]::GetTempPath()) ('babel-trusted-gate-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $materialized -Force | Out-Null
$priorNoReplaceObjects = [Environment]::GetEnvironmentVariable('GIT_NO_REPLACE_OBJECTS', 'Process')
try {
  $env:GIT_NO_REPLACE_OBJECTS = '1'
  foreach ($relative in @('scripts/agent-pr-gate.ps1', 'scripts/agent-pr-gate-common.psm1', 'scripts/agent-pr-gate-evidence.psm1', 'scripts/agent-main-ruleset.psm1', 'scripts/agent-git-common.psm1', 'scripts/agent-review-evidence.ps1', 'config/review-risk-policy.json')) {
    $target = Join-Path $materialized $relative
    New-Item -ItemType Directory -Path (Split-Path $target -Parent) -Force | Out-Null
    $spec = '{0}:{1}' -f $BaseSha, $relative
    $content = & $git -C $resolvedRepo --no-replace-objects show $spec 2>$null
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace(($content -join "`n"))) {
      throw "Trusted gate component unavailable from base: $relative"
    }
    Set-Content -LiteralPath $target -Value ($content -join "`n") -Encoding utf8NoBOM
  }
  $args = @(
    '-NoProfile', '-NonInteractive', '-File', (Join-Path $materialized 'scripts/agent-pr-gate.ps1'),
    '-ExpectedExecutionBaseSha', $BaseSha, '-PR', $PR, '-RepoRoot', $resolvedRepo, '-ReviewedHeadSha', $ReviewedHeadSha, '-RiskTier', $RiskTier,
    '-AutonomousReviewEvidencePath', $AutonomousReviewEvidencePath,
    '-BuilderIdentity', $BuilderIdentity, '-OutputFormat', $OutputFormat,
    '-CheckWaitSeconds', [string]$CheckWaitSeconds
  )
  if ($AuditOnly) { $args += '-AuditOnly' }
  if ($RequireIsolatedWorktree) { $args += '-RequireIsolatedWorktree' }
  & $pwsh @args
  exit $LASTEXITCODE
} finally {
  if ($null -eq $priorNoReplaceObjects) { Remove-Item Env:GIT_NO_REPLACE_OBJECTS -ErrorAction SilentlyContinue }
  else { $env:GIT_NO_REPLACE_OBJECTS = $priorNoReplaceObjects }
  try { Remove-Item -LiteralPath $materialized -Recurse -Force -ErrorAction Stop } catch { # best-effort cleanup; never mask the audit result
  }
}
