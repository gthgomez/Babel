# License: Apache-2.0
[CmdletBinding()]
param(
    [string] $DefaultFolder = [Environment]::GetFolderPath('UserProfile'),
    [string] $Destination = (Join-Path $env:LOCALAPPDATA 'Programs\BabelLauncher'),
    [string] $Cli = (Join-Path $env:APPDATA 'npm\node_modules\babel-harness\bin\babel.js'),
    [switch] $NoShortcuts
)
$ErrorActionPreference = 'Stop'
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$entry = (Get-Item -LiteralPath $Cli).FullName
$homeFolder = (Get-Item -LiteralPath $DefaultFolder).FullName
if (!(Test-Path -LiteralPath $homeFolder -PathType Container) -or $homeFolder -notmatch '^[a-zA-Z]:\\') {
    throw 'Choose a local folder.'
}
if ($node.Contains(';') -or $entry.Contains(';')) { throw 'Use installation paths without semicolons.' }
$framework = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$compiler = Join-Path $framework 'csc.exe'
$mark = (Get-Item -LiteralPath "$PSScriptRoot\..\..\babel-desktop\assets\babel-mark.png").FullName
$directory = [IO.Directory]::CreateDirectory($Destination).FullName
$target = Join-Path $directory 'BabelLauncher.exe'
$links = @()
if (!$NoShortcuts) {
    $links = foreach ($name in 'Desktop','Programs') {
        Join-Path ([Environment]::GetFolderPath($name)) 'Babel Launcher.lnk'
    }
}
foreach ($item in @($target) + $links) {
    if (Test-Path -LiteralPath $item) { throw "Already exists, keep or move it before installing: $item" }
}
$temp = [IO.Directory]::CreateDirectory((Join-Path $directory ([guid]::NewGuid().ToString('N')))).FullName
try {
    $paths = Join-Path $temp 'paths.txt'
    $historyDir = if ($NoShortcuts) { Join-Path $directory '.babel-launcher' } else { Join-Path $env:LOCALAPPDATA 'BabelLauncher' }
    if ($NoShortcuts -and (Test-Path -LiteralPath $historyDir)) {
        throw 'Standalone history location already exists. Choose another folder.'
    }
    [IO.File]::WriteAllLines($paths, [string[]]@($node,$entry,$homeFolder,$historyDir))
    $icon = Join-Path $temp 'mark.ico'
    $png = [IO.File]::ReadAllBytes($mark)
    # Single PNG-backed icon with the mark's native dimensions.
    $stream = [IO.BinaryWriter]::new([IO.File]::Create($icon))
    try {
        $stream.Write([byte[]]@(0,0,1,0,1,0,$png[19],$png[23],0,0,1,0,32,0))
        $stream.Write([int]$png.Length)
        $stream.Write([int]22)
        $stream.Write($png)
    } finally { $stream.Dispose() }
    $build = Join-Path $temp 'BabelLauncher.exe'
    $options = @(
        '/nologo','/target:winexe','/optimize+',"/out:$build","/win32icon:$icon",
        "/resource:$paths,Paths","/resource:$mark,Mark.png","/resource:$PSScriptRoot\Window.xaml,Window.xaml",
        "/reference:$framework\WPF\PresentationFramework.dll","/reference:$framework\WPF\PresentationCore.dll",
        "/reference:$framework\WPF\WindowsBase.dll",'/reference:System.Xaml.dll','/reference:System.Web.Extensions.dll',
        '/reference:System.Windows.Forms.dll',"$PSScriptRoot\Launcher.cs"
    )
    & $compiler @options
    if ($LASTEXITCODE) { throw 'Launcher compilation failed.' }
    [IO.File]::Move($build,$target)
    if ($links) {
        $shell = New-Object -ComObject WScript.Shell
        foreach ($link in $links) {
            $shortcut = $shell.CreateShortcut($link)
            $shortcut.TargetPath = $target
            $shortcut.WorkingDirectory = $directory
            $shortcut.Description = 'Open a project in the Babel terminal coding agent'
            $shortcut.IconLocation = "$target,0"
            $shortcut.Save()
        }
    }
    Write-Output $target
} finally {
    foreach ($name in 'paths.txt','mark.ico','BabelLauncher.exe') {
        $owned = Join-Path $temp $name
        if (Test-Path -LiteralPath $owned) { Remove-Item -LiteralPath $owned }
    }
    [IO.Directory]::Delete($temp)
}
