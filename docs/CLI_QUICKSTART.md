<!--
Babel — Coding Agent
Copyright © 2025–2026 Jonathan Gomez Aguilar
Licensed under the Apache License, Version 2.0
Full license: https://github.com/gthgomez/Babel/blob/main/LICENSE
-->

# CLI reference

Follow [Start here](../START_HERE.md) to install the published CLI. The npm package installs `babel`, `babel-agent`, and `babel-harness` as aliases. These examples use `babel-harness`.

## Published CLI commands

The published 0.3.0 package includes `work`, `provider`, `model` and `settings`. Check the help for the version you installed.

```sh
babel-harness --version
babel-harness --help
babel-harness doctor
babel-harness setup --json
babel-harness work --help
babel-harness provider --help
babel-harness context preview @file README.md --json
```

`setup --json` reports setup steps without prompting. `context preview` reads the named file without a provider key. `plan`, `deep`, `undo` and `resume` have their own help pages. `interactive` opens a terminal session.

## Connect a provider with your own API key

Open `babel` in your project. If you see **Setup ›**, type your task and press Enter to connect. Your request stays in the editor while you choose a service. Use the arrows or type to filter, Enter to select and Esc to cancel a menu. Paste a key only at the masked prompt. After setup, check the selected service and model, then press Enter in the editor to send your request.

For a saved service, choose an existing account or select **Add account**. A saved model takes priority when it is available in the list. A model listing alone cannot confirm that your account can use it.

Run `babel-harness setup` in a terminal. Choose a provider, enter a masked API key or choose an existing key source when required, and select a default model from the provider’s Babel catalog. Press Enter to accept Babel’s recommendation when shown, or choose another listed model. Setup sends no model requests. When you submit a task, your provider's billing and limits apply. Get your key from the provider's own account page. Babel uses the key directly without a provider sign-in flow.

If you can’t find a compatible model, choose **Back** to try another service. For a custom route, choose **Advanced** or use `/advanced` in the text prompt. Babel ships no Ollama models in its catalog. Choose Ollama, then use Advanced to enter the exact name of a model already installed in Ollama.

Babel’s optional per-task cap is an advanced setting. Use `babel-harness settings set budgetUsd <amount|unlimited>` or `/settings set budgetUsd <amount|unlimited>` inside the terminal. Standard Work supports a finite USD cap.

| Provider to select | CLI setup name | Private environment variable | Which account pays |
| --- | --- | --- | --- |
| OpenRouter | `openrouter` | `OPENROUTER_API_KEY` | Usage follows the OpenRouter account and key limits. [OpenRouter API keys](https://openrouter.ai/settings/keys) |
| Command Code | `command-code` | `COMMAND_CODE_API_KEY` | Eligible Command Code plans can cover API usage. The Command Code Go plan's included usage does not cover the Provider API. Go accounts use API credits. [Command Code Studio](https://commandcode.ai/studio) · [Provider API billing](https://commandcode.ai/docs/provider) |
| OpenCode | `opencode` | `BABEL_OPENCODE_GO_API_KEY` | Use a Console key from the workspace with Go, Go Plus, or Go Teams. Go Teams allocates usage per member and excludes service accounts. Turn off Extra Usage in the workspace to stay within the included allowance. [OpenCode Console](https://opencode.ai/console) · [OpenCode subscription API and limits](https://opencode.ai/docs/console/go/) |

Use `babel-harness provider key <provider>` for masked key entry. For example, `babel-harness provider key opencode` adds or replaces the default OpenCode key in the private CLI profile and preserves the selected model, connection, and budget. The command also accepts the stored OpenCode subscription route ID `opencode-go`. Paste the key only at the masked prompt. A shell or opted-in project value for the same variable still takes precedence on the next launch. If your saved connection references a custom key variable, use that variable through your existing credential setup.

In Babel Desktop, open **Providers and Models**, choose the provider, enter the key, pick the private profile under **Credential storage**, and choose **Add a new key** or **Replace the saved key** before selecting **Save provider**. Keep key values out of project files, chat, and shared notes. A saved key confirms local configuration. Provider access and model availability are established when the provider accepts a request.

## Execution profile

Ordinary Chat in current builds defaults to `host_native`: eligible project commands run with your OS user's authority, which is not an OS sandbox. Selecting `safe_repo` requires a Docker server and `BABEL_BENCHMARK_DOCKER_IMAGE`, and that profile does not fall back to the host. `doctor` names the effective boundary for the profile it checks. The image pull, and the fact that the recommended image is Node rather than a Python or Java toolchain, is in [TROUBLESHOOTING.md](./TROUBLESHOOTING.md#doctor-fails-on-docker-and-the-sandbox-image).

`babel-harness run --help` lists `--execution-profile` with `dev_local` as one value. In the published package, `dev_local` is described as host inspection without Docker, with project test and build commands denied.

## Build from a clone

```sh
git clone https://github.com/gthgomez/Babel.git
cd Babel
npm --prefix ./babel-cli ci
npm --prefix ./babel-cli run build
node ./babel-cli/dist/index.js doctor
```

Contributor-only catalog preview, from the clone, with PowerShell:

```powershell
pwsh -File .\tools\resolve-local-stack.ps1 `
  -TaskCategory backend `
  -Project example_saas_backend `
  -Model codex `
  -PipelineMode deep `
  -Format json
```

Compare that with [examples/manifest-previews/backend-deep.json](../examples/manifest-previews/backend-deep.json). This does not call a model. It was not re-run for the 2026-11-03 docs pass.

## Further reading

- [Chat mode](./CHAT_MODE.md) — the default coding loop.
- [Command contract](./CLI_COMMAND_CONTRACT.md) — source command grammar.
- [Status](./STATUS.md)
