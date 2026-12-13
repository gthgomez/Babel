# Babel Desktop

Babel Desktop is the desktop UI for the authoritative Babel CLI harness. Desktop packaging supports Windows x64 and Linux x64. It starts connected to the harness and displays real responses, tools, approvals, sessions and verification outcomes. It never supplies simulated conversations, model responses or tool activity.

## Install and configure

> **Downloads** Check the [release assets](https://github.com/gthgomez/Babel/releases) for each version. Windows x64 builds include Setup and portable ZIP files. For Linux x64, follow the [AppImage instructions](docs/INSTALL-LINUX.md) when the asset is available. macOS users can use the [npm CLI](../README.md).

> **Version note:** This README describes current source, including OS-protected credential storage, which may differ from an installer you download. The older 0.1.3 Windows release stored private credentials in plaintext; check the installation guide for the version you are running.

Use the versioned Windows Setup.exe from the release/download page, or extract the complete portable ZIP. The bundle includes pinned Node, Electron, CLI, dependencies and immutable prompt resources. See [Windows setup](docs/INSTALL-WINDOWS.md).

Open **Providers and models** and choose OpenRouter, DeepSeek, DeepInfra, OpenCode Go or local Ollama. Enter a key for a cloud provider; leave the field blank to keep a saved key. Enable models and choose the default. Saving a key or listing a model is configuration, not confirmed account access or successful inference. Ordinary Chat can start without a project or Docker. Select and trust the exact project when files or commands are needed; fresh trust defaults to Host unless you already chose Docker for that physical project. Prepare an execution sandbox when you choose Docker. Provider defaults and model preferences persist in the private Desktop profile. Catalog discovery is separate from execution support and live qualification; Ollama inventory identifies installed models.

Private keys use Electron `safeStorage` OS protection in `desktop-credentials.json`; unavailable or insecure OS backends fail closed. Choose Add, Replace, or Remove for one provider and destination. Optional project storage remains plaintext and requires a trusted selected project with an untracked, Git-ignored `.env`. Keys are never returned to the renderer or included in chat history. The app-owned CLI receives only the selected provider credential from the chosen scope; ambient provider keys are cleared.

Legacy private `.env` keys remain usable until explicitly migrated. Migration copies one provider into OS-protected storage and retains the original plaintext `.env` unchanged for recovery. Once migrated, the protected entry (including a removal marker) is authoritative, and retrying migration cannot restore a removed or replaced key. Future or invalid protected-store schemas reject edits. The standalone Node launcher cannot unlock OS protection and rejects any profile containing protected entries or removal markers; run that profile in Desktop. App-owned execution requires the CLI native credential capability; update or rebuild older engines. See [credential integration](docs/INTEGRATION.md) for recovery details.

The **Trust selected project** confirmation explains Host execution and saves `host_native` for new sessions in that exact physical project, preserving an existing Docker (`safe_repo`) choice for the same identity. Host uses your OS user's authority with no OS sandbox; Docker requires a working engine and verified image and never falls back to Host. You can change and save the execution choice in Setup. Older trust records without a saved choice still require selection there. A resumed session keeps its recorded profile (legacy sessions without a policy retain Docker). Run tests and Git status request tasks through that same run/approval path. Stop cancels the CLI process; Allow and Deny answer its approvals. File viewing is read-only. Unknown telemetry stays unknown. A zero exit without a trustworthy terminal result is unverified.

Chat follows Babel's persisted session ID for follow-up messages. Plan and Deep start their corresponding CLI workflows. Keyboard: Ctrl/Cmd+Enter sends, Ctrl/Cmd+K searches, Ctrl/Cmd+Alt+N starts a session, Alt+1/2/3 selects mode, Escape closes dialogs or drawers.

The loopback remote bridge keeps the explicit execution choice for the admitted physical project. An opened saved session must match that choice before you start the bridge. Shared Desktop and remote Chat turns must match the bridge's fixed profile; a remote request cannot change the server's authority. A session with a different recorded profile is blocked before dispatch. Use **Settings > Remote access > Stop remote bridge**, choose the matching project profile in Setup, then restart the bridge from the intended session, or continue locally. Plan and Deep require the bridge to be stopped. Desktop retains the bridge's ownership until its process exits, so a stop timeout does not authorize a second executor.

Unsent composer text stays with its chat and selected project binding in the local Desktop profile. You can prepare the next draft after the active run is admitted; Send remains unavailable until that run settles. Switching chats restores the draft and reading position. Closing flushes pending draft writes; a save failure offers keeping the window open to copy the text. Existing saved data is preserved when a newer draft format is encountered. Storage supports 100 draft/reading-position entries per project binding and an 8 MiB file limit; submitted conversation history remains owned by the CLI.

## Develop and verify

Build the sibling CLI first with its supported Node runtime. Then:

```sh
npm ci
npm run build
npm start
npm test
npm run test:ui
```

`npm run preview` serves the renderer for layout inspection; a browser without the native bridge cannot execute tasks. Desktop execution requires Electron. Renderer doubles and packaged fixture tests explicitly identify their test basis; they do not establish real provider authentication.

The native boundary validates IPC senders, provider/model choices, project files, task arguments and approvals. The CLI runs without shell interpolation. `host_native` runs eligible commands with your OS user's authority; it is not an OS sandbox. Runtime identity and diagnostics show the engine actually used, including the effective execution boundary. CLI update checks and activation retain qualification and checksum gates; source and packaged updates have distinct paths.

## Build Windows distributions

Use a clean committed candidate, pinned Node 24.13.1 and Electron 44.12.2 archives:

```sh
npm run package:windows -- --node-archive=<official-node-archive> --electron-archive=<official-electron-archive>
npm run package:windows:setup -- --payload-zip=<portable-zip> --payload-sha256s=<SHA256SUMS> --nsis-archive=<official-nsis-3.11.zip>
```

The builder verifies archive digests, packs the CLI and explicit Desktop allowlist, and emits BUILD.json, manifest and SHA256SUMS. Setup installs per user, creates Start Menu/uninstall entries, and stages upgrades with rollback. CI exercises the installer lifecycle. Packages remain unsigned until a signing process is supplied; do not claim publisher verification from checksums. Automatic Desktop self-updates are not implemented; install a newer verified Setup.exe.

## Build the Linux AppImage

On linux x64, with Node 24.13.1, a clean commit, and the pinned archives:

```sh
npm ci --ignore-scripts
npm --prefix ../babel-cli ci
npm run package:linux -- --node-archive=<official-node-v24.13.1-linux-x64.tar.xz> --electron-archive=<official-electron-v44.12.2-linux-x64.zip> --appimage-tool=<appimagetool-1.9.1-x86_64.AppImage> --runtime-archive=<type2-runtime-20251108-x86_64>
```

The script checks those three SHA256 values, packs the same CLI production tree the Windows builder packs, and writes `Babel-Desktop-<version>-linux-x64.AppImage`, `manifest.json`, and `SHA256SUMS`. It does not build a `.deb`. Run it with `chmod +x`. See [Linux setup](docs/INSTALL-LINUX.md). The Release workflow builds and launches the AppImage for a release tag. The separate Windows installer workflow runs on relevant pull requests.

If Babel cannot verify the local npm runner on Linux, check where the AppImage is mounted. A shared writable parent such as `/tmp` can prevent Babel from trusting npm. From a fresh private directory under your home folder, run the verified AppImage by its absolute path with `--appimage-extract`, then start `./squashfs-root/AppRun` and retry the check. Keep the extracted directory and its parents free of group or public write access.
