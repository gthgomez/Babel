# Babel Launcher for Windows

This per-user Windows app opens the installed Babel CLI in a selected local project.
It does not install Babel, create credentials, change PATH or replace Babel Desktop.

## Install

Use Windows PowerShell or PowerShell 7 on an x64 Windows system with .NET Framework
4.8, Node.js and an installed Babel CLI. Windows Terminal is recommended.

```powershell
./tools/windows-launcher/Install.ps1 -DefaultFolder (Get-Location).Path
```

The installer builds a local, unsigned executable and puts **Babel Launcher** on
the desktop and Start menu. Pin the shortcut if desired. The default location is
`%LOCALAPPDATA%\Programs\BabelLauncher`. Supply `-NoShortcuts` for a standalone
build with a separate recent list under `.babel-launcher` beside the executable. Use `-Cli` only for a trusted alternative installation's absolute
`bin\babel.js` path. The installer embeds the local paths in the executable.
Keep it private. Rebuild if Node or the Babel entry point moves.

## Use

- Paste a full drive path or browse for a folder. Enter opens Babel. Escape closes the launcher.
- **Resume** requests the session picker. Babel starts normally if no sessions are available.
- **Provider setup** opens Babel's existing setup flow. **Check setup** runs the local status command on demand. It does not verify a key or run a model.
- The optional recent list stores up to six paths in `%LOCALAPPDATA%\BabelLauncher\recent.txt`. Unchecking the box clears the list.
- `BabelLauncher.exe --open [folder]` skips the picker. With no folder it uses the installation default.
- The launcher requests a new Windows Terminal window and otherwise starts Node directly if the terminal alias is absent. An accepted launch request does not guarantee that the CLI initialized successfully.

## Test and remove

Run `pwsh -NoProfile -File tools/windows-launcher/Test.ps1` from the repository
root on an interactive Windows desktop. It opens test windows with a local fixture
and checks directory selection, invalid paths, setup status, action routing and
terminal attachment.

To uninstall, close the launcher, remove its two shortcuts and delete only
`BabelLauncher.exe` from the installation directory. Remove the recent list if
desired. Existing CLI installations and settings remain in place.
