# License: Apache-2.0
# Interactive test with a synthetic local CLI. No shortcuts or real provider requests.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$base = [IO.Directory]::CreateDirectory((Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString('N')))).FullName
$project = [IO.Directory]::CreateDirectory((Join-Path $base 'Test & demo ; 界')).FullName
$receipt = Join-Path $base 'receipt.json'
$entry = Join-Path $base 'fixture.cjs'
@'
const args = process.argv.slice(2)
if (args.join(' ') === 'provider status --json') {
  console.log(JSON.stringify({ reason: 'credential_missing' }))
} else {
  require('node:fs').writeFileSync(require('node:path').join(__dirname, 'receipt.json'), JSON.stringify({
    cwd: process.cwd(), args, resume: process.env.BABEL_RESUME_PICKER === '1', tty: !!process.stdout.isTTY
  }))
}
'@ | Set-Content -LiteralPath $entry -Encoding ascii
$exe = & "$PSScriptRoot\Install.ps1" -Destination $base -DefaultFolder $project -Cli $entry -NoShortcuts
$unrelated = Join-Path $base 'recent.txt'
[IO.File]::WriteAllText($unrelated, 'untouched')
$private = [IO.Directory]::CreateDirectory((Join-Path $base '.babel-launcher')).FullName
$historyFile = Join-Path $private 'recent.txt'
$seed = 1..6 | ForEach-Object { Join-Path $base "previous-$_" }
[IO.File]::WriteAllLines($historyFile, [string[]]$seed)
function Find-LauncherControl([string]$name) {
    $condition = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::AutomationIdProperty, $name)
    $script:window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition)
}
function Invoke-LauncherControl([string]$name) {
    (Find-LauncherControl $name).GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
}
function Wait-LauncherTest([scriptblock]$condition, [string]$what) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        if (& $condition) { return }
        Start-Sleep -Milliseconds 100
    } while ($clock.Elapsed.TotalSeconds -lt 20)
    throw "Timed out waiting for $what"
}
foreach ($action in 'Start','Resume','Setup','Direct') {
    if ($action -eq 'Direct') {
        $process = Start-Process $exe -ArgumentList '--open' -PassThru -WindowStyle Hidden
    } else {
        $process = Start-Process $exe -ArgumentList ('"' + $project + '"') -PassThru -WindowStyle Normal
        Wait-LauncherTest {
            $process.Refresh()
            if ($process.MainWindowHandle -eq 0) { return $false }
            $script:window = [System.Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
            return $null -ne (Find-LauncherControl 'Start')
        } 'launcher'
        if ($action -eq 'Start') {
            $value = (Find-LauncherControl 'Folder').GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
            $value.SetValue((Join-Path $project 'missing'))
            Invoke-LauncherControl Start
            Wait-LauncherTest { (Find-LauncherControl Notice).Current.Name -like '*existing*' } 'missing folder feedback'
            if (Test-Path -LiteralPath $receipt) { throw 'Started an invalid project' }
            $value.SetValue($project)
            Invoke-LauncherControl Status
            Wait-LauncherTest { (Find-LauncherControl Result).Current.Name -like '*missing*' } 'setup status'
        }
        Invoke-LauncherControl $action
    }
    if (!$process.WaitForExit(10000) -or $process.ExitCode -ne 0) { throw "Launcher failed on $action" }
    Wait-LauncherTest { Test-Path -LiteralPath $receipt } 'CLI receipt'
    $record = Get-Content -Raw -Encoding utf8 -LiteralPath $receipt | ConvertFrom-Json
    if ($record.cwd -ne $project -or !$record.tty) { throw "Incorrect folder or terminal on $action" }
    if ($record.resume -ne ($action -eq 'Resume')) { throw "Incorrect resume flag on $action" }
    $expected = if ($action -eq 'Setup') { 'setup' } else { '' }
    if (($record.args -join ' ') -ne $expected) { throw "Incorrect arguments on $action" }
    Remove-Item -LiteralPath $receipt
    Write-Output "$action passed"
}
$recent = [IO.File]::ReadAllLines($historyFile)
if (($recent -join '|') -ne ((@($project) + $seed[0..4]) -join '|')) { throw 'Unexpected recent folders' }
Write-Output 'Isolated history passed'
if ([IO.File]::ReadAllText($unrelated) -ne 'untouched') { throw 'Unrelated file modified' }
Remove-Item -LiteralPath $entry,$exe,$historyFile,$unrelated
[IO.Directory]::Delete($private)
[IO.Directory]::Delete($project)
[IO.Directory]::Delete($base)
