# Babel CLI

`babel-cli/` is the only authoritative CLI package root.

Babel CLI is the local coding-agent runtime for **Work**, **Plan**, and **Work with thorough review** (internal controllers remain Chat/Plan/Deep).
The Prompt OS (catalog, resolver, typed contracts) is the inspectable control
architecture underneath that runtime.

This package is pre-1.0. Do not describe it as ready for unrestricted production
use, as a safe autonomous worker for arbitrary repositories, or as equivalent to
mature coding-agent CLIs. Evidence for live provider-backed governance remains
limited because those pipeline tests can require credentials and may be skipped
in normal local runs.

## ChatGPT plan preview

Run `babel chatgpt --check` in an interactive terminal. Open the displayed loopback link on the same computer and continue with ChatGPT. This checks the account catalog without making an inference request. Only listed models among `gpt-6-luna`, `gpt-6.2-sol` and `gpt-6.1-terra` are available here.

From a trusted, non-sensitive project, run `babel chatgpt --model gpt-6.2-sol` or use `babel chatgpt` to choose a listed model. Check [ChatGPT Usage](https://chatgpt.com/settings/usage) before confirming. The client cannot read the remaining allowance or disable credit spending. Stop if paid credit use is enabled or the included allowance is uncertain. The local limit of 12 requests per invocation includes tool follow-ups. It is not a billing limit.

By default this starts a new interactive AUTO session. To continue after exit, run `babel chatgpt --resume SESSION_ID` from the same trusted project and sign in again. Use the session ID printed on the first request. Enter a request, then follow up at the prompt. An empty line or `/exit` ends the session. Project context, tool definitions and tool results are sent to OpenAI. Babel controls local tool execution. This preview does not offer child agents, model fallback, API key fallback or automatic session resume.

Babel uses the [open-source ChatGPT authorization flow](https://developers.openai.com/siwc/token-sharing-open-source) and streaming Responses API. The local registration stores a host ID, issued client ID and account fingerprint for one account. Tokens stay in memory. Sign in again after expiry or process exit. Exiting does not revoke the app. Manage access in ChatGPT settings.

Deeper references:

- [CLI quickstart](../docs/CLI_QUICKSTART.md)
- [Chat mode](../docs/CHAT_MODE.md)
- [Harness architecture](../docs/architecture/HARNESS_ARCHITECTURE_V1.md)
- [CLI command contract](../docs/CLI_COMMAND_CONTRACT.md)

## Install from npm

The public npm package is [`babel-harness`](https://www.npmjs.com/package/babel-harness).
Install the current stable release globally, or use `--prefix` to keep it in a
separate directory:

```sh
npm install --global babel-harness@latest
babel-harness --version
babel-harness setup
babel-harness doctor --json
```

The package also installs the compatible `babel-agent` and `babel` aliases. On
macOS and Linux the help usage line reports the alias you invoked; Windows npm
shims invoke `bin/babel.js`, so usage reports `babel` for every alias while
`--version` stays identical. If an unrelated BabelJS `babel` executable is
earlier on `PATH`, use `babel-harness` explicitly. With a local prefix, run
`<prefix>/node_modules/.bin/babel-harness` on macOS/Linux or
`<prefix>\node_modules\.bin\babel-harness.cmd` on Windows. Target files resolve
from the current directory or explicit project arguments. Node **22.19.0+ in the 22.x line, or 24.13.1+ in the 24.x line**, is
required for unflagged WebAssembly module imports as well as `node:sqlite` and its extension API.
The Node 24 floor includes the [upstream non-ASCII path deletion fix](https://github.com/nodejs/node/pull/61108),
released in [24.13.1](https://nodejs.org/en/blog/release/v24.13.1). Other Node release lines and older Node 24 releases are unsupported.
Consumer CI checks 22.19.0, 24.13.1 and latest Node 24 on hosted Linux, Windows, and macOS; the artifact records the
actual OS/architecture and result. These checks qualify tested runner platforms,
not every computer. Native `sqlite-vec` support depends on available platform
binaries and may degrade to non-vector search. SQLite still emits an experimental
warning on Node 22.19.0.

Bundled prompts, defaults, and license are immutable. Installed commands use
`~/.babel/config` for user configuration, `~/.babel` for state (including `runs/`),
and `~/.babel/cache` for caches. Override these with `BABEL_CONFIG_DIR`,
`BABEL_STATE_DIR`, and `BABEL_CACHE_DIR`; `BABEL_RUNS_DIR` independently overrides
run evidence. Plan evidence uses this private run directory in both installed
commands and source checkouts, keeping read-only planning out of the target
project. Use the returned `run_dir` to locate it. An installed package ignores
`BABEL_ROOT` for resource discovery.
An optional user configuration file is `~/.babel/config/.env`; ordinary provider
environment variables also work. Set credentials securely outside the checkout;
Guided setup uses masked credential entry in the private profile. Setup and doctor never print keys or contact inference providers. Configure one
supported provider for model-backed tasks; presence alone is not authentication.
A local Ollama route needs its service and selected model available.

Read-only help, context preview, and stack resolution need no provider. The
**default `host_native` profile runs eligible project commands on the host with
the current OS user's authority**; it is not an OS sandbox. File tools and
decoded commands deny credential-class paths, but host-native code you authorize
can still read files your OS user can read, including credential stores. An
admitted implementation task in a trusted physical workspace may choose local
helper scripts and inline code without a separate per-command lease. Trust is
revocable and checked again at actual process dispatch. Task limits, Plan and
read-only modes, restricted child scopes, and explicit restrictive leases still
apply; trust does not grant publication, merge, deployment or credential actions.
Execution permission expires when that invocation settles, including for detached
callbacks. A behavioral verification request may run local checks and create new
verification files. It may correct its own unchanged check files while retaining
their prior versions; pre-existing project files and explicit no-edit or no-run
restrictions remain protected. An accepted continuation retains that task's file
custody without reviving operations from its previous submission. A passing
diagnostic check does not by itself establish the entire requested behavior.
Safe check replacement and Undo retain the previous physical file in the run
directory. Keep `BABEL_RUNS_DIR` on the same filesystem volume as the project;
for example, use a private run directory on `D:` for a project on `D:`. When that
atomic capture is unavailable, Babel preserves the target and reports how to
select a suitable run directory. Undo also refuses to overwrite a file changed
or replaced since the recorded mutation; retained evidence remains available for
reconciliation.
An explicit `safe_repo` selection requires Docker and fails closed when it is
unavailable; doctor reports the effective boundary and never enables host
fallback. Contributor
`learn`, `skill`, `benchmark`, `smoke`, `test`, and `audit` utilities require a source
checkout because they manage source-library artifacts. Use
`setup --contributor` and `doctor --contributor` for contributor diagnostics.

From a clone, `npm run test:consumer-artifact` in `babel-cli/` builds, packs, installs
only production dependencies into a fresh prefix outside the checkout, runs the
installed CLI/TUI and scripted ChatEngine journey, and checks immutable install,
Unicode/space paths, user/project boundaries, and uninstall/reinstall. Outputs
include tarball, SHA-256, exact source SHA/version, full pack manifest and observed
verification. The synthetic journey uses an explicit disposable `dev_local`
fixture lease for actual local tests and blocks external inference; this is
mechanics evidence, not live-model quality. Its UI start/exit check uses pipes;
separate PTY evidence and platform-specific skipped coverage belong in the PR.

Releases use the repository's [release guide](../docs/guides/RELEASE.md): source
and package provenance are checked, and an immutable consumer artifact is
qualified before a version tag is cut. Publishing that qualified artifact to
npm is a separate release operation. Do not add registry credentials to a
checkout; the publish workflow uses the repository's configured trusted
publisher.


## Known Limitations

- Evidence for live provider-backed PLAN -> QA -> ACT governance is limited.
- Provider-backed pipeline tests may require API keys and skipped live tests must be surfaced explicitly.
- `src/pipeline.ts` remains monolithic and needs decomposition.
- Verifier-gated completion is scoped to declared or inferred verifier contracts, not universal for every run.
- `doctor` and the reliability matrix need more cross-environment hardening.
- No public evidence supports comparative claims about other coding tools.

## Source of truth

- `src/` is the only authoritative source tree.
- `dist/` is generated output only.
- `bin/babel.js` launches the generated `dist/index.js`.

Do not hand-edit files in `dist/`. Make source changes in `src/`, then rebuild.

## Source Authority

This package is developed in the canonical `gthgomez/Babel` repository. Implement,
benchmark, review, and release CLI behavior here. Downstream consumer repositories may
exercise or extend the CLI through documented interfaces, but they do not publish
generated CLI source back into this package.

## First Five Minutes

From a clone of this repository (not an npm registry package). Node.js 22.19.0+ in the 22.x line, or 24.13.1+ in the 24.x line.

Throughout this file, `babel <command>` means `node .\babel-cli\dist\index.js <command>` run from the repository root, unless you have linked or installed the binary yourself (macOS/Linux: `./babel-cli/dist/index.js`).

Windows PowerShell from the Babel repository root:

```powershell
npm --prefix .\babel-cli ci
npm --prefix .\babel-cli run build
node .\babel-cli\dist\index.js doctor --json

# macOS/Linux equivalent:
npm --prefix ./babel-cli ci && npm --prefix ./babel-cli run build && node ./babel-cli/dist/index.js doctor --json
```

`host_native` permits eligible project commands on your host with your OS user's
authority and no OS sandbox. Review and trust the physical project before
executing its code. Select `safe_repo` when project commands require the Docker
boundary. `dev_local` restricts command execution to intrinsic inspection and
does not enable project tests, builds or interpreters.

```powershell
$env:BABEL_EXECUTION_PROFILE = 'host_native'
node .\babel-cli\dist\index.js interactive
```

Then talk to Babel. One-shot instead of the TUI:

```powershell
node .\babel-cli\dist\index.js "Explain this repository"
node .\babel-cli\dist\index.js plan "Split the auth module safely"
node .\babel-cli\dist\index.js deep "Harden the migration path and verify it"
```

Interactive output distinguishes the response from background work. `Response
complete` means the answer has finished; `Background: Indexing workspace` can
continue independently. Response timers measure the current turn. Usage beside
the answer covers that turn; footer totals are labeled `session`. Displayed
costs are token-based estimates, not billing receipts; incomplete price data
renders as `session cost unavailable`. `context
unavailable` means active-context telemetry or the model limit is missing.

The `Input ›` composer starts empty after submission. Up recalls history;
Ctrl+C cancels an active request. On terminals without a mutable preview,
incomplete Markdown blocks are buffered under `Receiving response…` and committed
once when their structure is known. Terminals with scroll regions show a mutable
tail, which enters scrollback when the generation finishes. If a resize makes
that preview unavailable, Babel buffers the generation until completion or until
the preview fits again; it never appends raw Markdown preview bytes.

`/model` marks the active backend, shows alias destinations, and labels input and
output prices in USD per million tokens. Prices come from policy; a configured
zero rate does not establish that billing is free. Credential presence does not
establish service availability. Use `/model show`, `/model why`, or `/model health`
for routing and operational details.

An unspecified Chat model and the generic `deepseek` selector use the OpenRouter
DeepSeek Flash standard route. As of December 28, 2026, the pinned snapshot is
[`deepseek/deepseek-v4.1-flash-1214`](https://openrouter.ai/deepseek/deepseek-v4.1-flash-1214).
The `deepseek-v4.1-flash-openrouter` backend key stays compatible; requests and
response attribution retain the exact 1214 ID. The explicit Pro route and the older V4 Flash 0731 route
remain available when selected by name; updating the default snapshot does not
rewrite those selections.

The [direct DeepSeek documentation](https://api-docs.deepseek.com/quick_start/pricing/),
[Command Code model page](https://commandcode.ai/models/deepseek-v4-1-flash), and
[OpenCode Go catalog](https://opencode.ai/zen/go/v1/models) also identify their
existing Flash aliases as 1214. Babel keeps those provider IDs and credentials;
documentation establishes the configured release, not the revision actually
served by an account. Go still requires its caller-owned durable budget.
OpenRouter estimates use the highest listed endpoint rates ($0.90 input / $3.65
output per million tokens on December 28), because the catalog's $0.02 / $0.10
starting rates do not cap the selected route. Provider charges remain separate.

For a frozen checkout, `BABEL_MODEL_POLICY_PATH` accepts an absolute path to an
external policy file. Copy the frozen policy and pin its existing
`openrouter/deepseek-v4.1-flash-exact` entry's `model_id` to
`deepseek/deepseek-v4.1-flash-1214`. Save an ordinary OpenRouter connection named
`review` using `babel-harness provider connect openrouter --name review --model
deepseek/deepseek-v4.1-flash-1214`; credentials remain in the existing credential
source. Set `BABEL_MODEL_POLICY_PATH` to the copied policy and select
`--model connection/review/openrouter/deepseek-v4.1-flash-exact` in every arm.
This existing saved-connection selector binds all stages and retains exact
response attribution on unchanged frozen code. The compatibility selector alone
does not guarantee admission or exact attribution on an older checkout.

Preamble-budget diagnostics are retained as `preamble-budget.json` in the run
bundle. Interactive chat runs in-process. Set `BABEL_DAEMON_WARM=1` to prestart a separate daemon when opening a configured session. Interactive daemon diagnostics go to `diagnostics/interactive-<pid>.jsonl`
under the user state directory (`~/.babel`, or `BABEL_STATE_DIR`). The installed
interactive launcher redirects Node warnings to `diagnostics/node-warnings-<pid>.log`
before importing the runtime. For direct `node dist/index.js interactive` runs,
Node's `--redirect-warnings=<file>` flag provides the same warning separation.
Diagnostic files stay separate from the conversation; startup failures appear as
failed background tasks with the diagnostic location.
If the warning log directory is unavailable, startup continues using Node's
stderr warning output and reports a `Warning diagnostics` background failure.

`setup --json` still reports missing setup pieces. `context preview` remains a
safe no-mutation probe. Neither replaces starting a chat session.

## Model-Backed Smoke

Use `node .\babel-cli\dist\index.js models ping --json` to verify a configured
provider before a full pipeline run.

Deep dry-run smoke should keep mutations shadowed and avoid optional pruning unless explicitly enabled:

```powershell
$env:BABEL_DRY_RUN='true'
$env:BABEL_DEEPINFRA_REQUEST_TIMEOUT_MS='120000'
node --env-file=.\babel-cli\.env .\babel-cli\dist\index.js run --project example_mobile_reference --mode deep --json "Read PROJECT_CONTEXT.md and create a new file named babel-deep-smoke.txt containing one sentence that says the smoke test passed."
```

- `BABEL_PROVIDER_REQUEST_TIMEOUT_MS` is the shared per-request abort timeout (default `120000`); `BABEL_DEEPINFRA_REQUEST_TIMEOUT_MS` remains a compatibility alias. Explicit connections retry only their selected route and end with an actionable failure. Legacy explicitly configured waterfalls retain their own fallback policy.
- `BABEL_DEEPINFRA_REQUEST_MAX_RETRIES` controls retryable transport/HTTP attempts. The default is `4`.
- `BABEL_DEEPINFRA_STREAM_IDLE_TIMEOUT_MS` controls how long a streaming response may stay silent before retry/failure. The default is `60000`.
- `BABEL_DEEPINFRA_STREAM_MAX_RETRIES` controls stream-idle retries. The default is `1`; set `0` to classify the first idle stream as failed.
- `BABEL_CONTEXT_PRUNING=true` enables model-backed context pruning. By default, pruning is skipped so smoke and release-gate runs avoid an extra provider call.

## First run, connections, and defaults

The published 0.3.0 CLI includes `provider`, `model`, `settings`, and `work`, with masked `provider key` entry. See the [CLI quickstart](https://github.com/gthgomez/Babel/blob/main/docs/CLI_QUICKSTART.md).

A fresh profile has **no cloud provider or model selected**. Launch the interactive
CLI or run `babel-harness setup`. Choose a provider, enter a masked API key or
confirm an existing source if a key is needed, then pick a default model from
the provider’s list. Press Enter to accept Babel’s recommendation when it is
shown, or choose another listed model. Setup sends no inference requests.
If setup is interrupted, run `babel-harness setup` again, or use `/setup`
from Composer. During masked key entry, Ctrl+C or Ctrl+D cancels that entry
without saving the key. In a pipe or CI, `setup --json` reports local setup
state without waiting for input.

```sh
babel-agent provider list
babel-agent provider connect openai --name personal --model <exact-model-id>
babel-agent provider connect gemini --name work --model <exact-model-id>
babel-agent provider use work --save user
babel-agent model use <exact-model-id> --save project
babel-agent provider status
babel-agent settings show
```

Use `/advanced` at the model picker when you need a custom model. The bundled
catalog has no Ollama entries. Choose Ollama, then use `/advanced` to enter the
name of a model already installed in Ollama.

OpenAI and Gemini keys work directly; OpenRouter is optional. Anthropic uses its
native Messages API. Several accounts can use the same provider. Model names
never choose a provider. `model use` stays on the selected connection. Manual
exact model IDs are supported even when absent from the local catalog; availability
and pricing remain unverified until evidence exists. `provider list` exposes
qualified operations; saving a connection does not certify unsupported operations.

For manual setup of a custom Chat Completions endpoint, use `provider connect openai-compatible
--name <id> --base-url <url> --model <id> --api-key-env <VARIABLE_NAME>`.
Only an explicit compatible connection may use `--no-auth`. Endpoints require
HTTPS except loopback HTTP and reject embedded credentials, query strings and
fragments. Redirects are refused. Repositories cannot supply connection endpoints
or credential destinations. `--context-window` and `--max-output-tokens` allow
explicit limits for a model absent from the catalog; unknown capacity is not
claimed as a measured context window.

Preferences contain env-variable **names**, never keys. They live in private
`preferences.json` under the user state root; project preferences are stored
there by resolved project root. Precedence is invocation, TUI session, explicit
environment, private project preference, user default, then built-in. Inside the
TUI, `/provider use` and `/model use` last for that session. CLI selection requires
`--save user|project`; an individual invocation can use `--connection <id>`.
Switching connection invalidates the old engine and pending plan. Legacy
repository `.babel/settings.json` never automatically selects a fresh user's account.

`provider status` reports selection and local prerequisites. At interactive
startup Babel offers `/setup` when the provider or model is missing. For the
selected OpenRouter or DeepSeek connection on its default endpoint, Babel
checks authentication using catalog metadata before enabling chat. Setup and
startup send no inference. Use `/provider key` when a credential is rejected.
If a check is unavailable or inconclusive, `/provider check` can try again
and `/provider continue` can enable chat with authentication still unverified.
Local keyless connections skip the hosted check.

`provider check` explicitly checks the selected connection's metadata.
OpenRouter and DeepSeek send the selected key to their own catalog endpoint.
Command Code reports its public catalog. Metadata results leave inference
unverified. `doctor` also identifies
the executing package/version/path and checks Node, bundled resources, Docker and
the sandbox image. Failed credentials, quota, rate limits and missing models get
specific recovery guidance. No failure silently chooses another provider.

**Scripts and pipes.** Connection, model, and settings commands now print readable
summaries by default, including through pipes and redirects. Add `--json` wherever
automation parses the output, for example `babel-harness provider status --json`
or `babel-harness model list --json`.

### Workflow and recovery

| Intent | CLI | Interactive |
| --- | --- | --- |
| Work | `babel-agent work "task"` | `/mode work` |
| Plan without edits | `babel-agent plan "task" --plan-only` | `/mode plan` |
| Apply saved plan | `babel-agent apply --plan <plan_id>` | `/apply <plan_id>` |
| Thorough review | `babel-agent work --review thorough "task"` | `/mode work --review thorough` |
| Conversation recovery | `babel-agent conversation list/resume` | `/conversation list/resume` |
| Execution recovery | `babel-agent run resume <id>` | `/run resume <id>` |
| Display density | interactive only | `/display renderer conversational|stages|auto` |

Planning stops by default and saves a private handoff. Application rechecks the
project identity, working-tree freshness, current read-only policy, and exclusive
application state before entering the existing governed executor. A failed or
started plan cannot be blindly applied again. Only explicitly saved
`settings set plans.autoApply true` enables automatic implementation; explicit
`--plan-only`, read-only task intent and current permissions still win. JSON plan
output stays plan-only for automation compatibility.

`plan --shadow` is a deprecated read-only restriction; it never automatically
applies a plan. Finite saved USD caps currently work with standard Work's task
allowance. Plan, thorough Work, Apply and unmetered compatibility lanes reject
finite caps before inference. To remove a configured cap, use
`settings set budgetUsd unlimited`. Use `settings show` to inspect the effective cap.

`--headless` selects plain output after workflow resolution and grants no extra
permissions. The advanced literal `chat-headless` compatibility lane retains
its previous approval behavior; use Work with explicit permission settings for
new integrations.

The existing `session` CLI remains a **run-evidence inspection** interface.
Its `resume` view does not execute a task. Legacy `resume`/manual `apply` and
`continue` retain their existing recovery effects; use the explicit namespaces
above for new scripts. `/session list|resume` and `/resume` remain conversation
aliases. `/transcript` shows conversation text; `/history` shows entered commands;
`/clear` clears the display; context compaction remains separate. Operator modes
remain advanced compatibility controls rather than additional primary workflows.

### Defaults and instructions

`settings show` summarizes effective values and their sources. Use
`settings show --json` for runtime limits, permissions, model identity status,
persistence, and instruction owners. Built-ins are Work,
standard review, auto-apply off, host-native execution, unlimited cost and whole-task
wall time, a 200-turn safety ceiling, 20 conversation messages, a 128,000 estimated
context threshold, 8 stall turns, and 200,000 tokens per round. Task tunes, explicit
environment and saved preferences can change effective limits. Set an optional
per-task cap with `settings set budgetUsd <amount>` or `/settings set budgetUsd <amount>`
in Composer. Providers apply their own billing and limits when you submit a task.
Workflow, permissions, review depth and renderer selection are independent.

Ordinary Work uses the built-in Chat behavior and canonical project instruction
compiler, including scoped AGENTS.md/ENGINEERING.md. Thorough review retains the
existing Deep stack assembly. The actual run instruction manifest records included,
omitted and truncated fragments; help does not imply that the whole Prompt OS is
loaded. Requested/sent/observed models are separate. Missing usage or price remains
unknown, including local/custom inference. Remote tracing remains opt-in.

### Provider architecture and migration

`ProviderEngine` owns construction. Shared Chat Completions request/stream behavior
lives in `runners/protocol/openai-chat-completions.ts`; DeepInfra's file contains
only its adapter. Gemini and Anthropic translate their own message protocols using
`protocol/native-messages.ts` for the shared lifecycle. Existing DeepInfra exports
and `BABEL_DEEPINFRA_*` settings remain compatible; neutral `BABEL_PROVIDER_*`
settings take precedence. Ollama has its own documented timeout/attempt defaults.
Native tool proposals always pass through Babel's existing execution authority.
Mock conformance evidence establishes mechanics, not live model quality.

## Provider configuration

**Credentials default to a private profile**, not the target project or the Babel source checkout. For standalone CLI use `~/.babel/config/.env` (or `%USERPROFILE%\.babel\config\.env` on Windows); a configured `BABEL_CONFIG_DIR` selects another private profile. Desktop uses its private profile directory. Set only the provider keys you need; never commit them. Explicit process environment variables take precedence.

The older `babel-cli/.env` is not automatically loaded. Existing contributor setups can temporarily opt in with `BABEL_LEGACY_CLI_ENV=1` while migrating secrets to private configuration. A target project's `.env` is **never loaded automatically**: after explicitly choosing project-local storage in Desktop, only authority-certified provider key names are loaded from a Git-ignored, untracked project `.env`. CLI-only project opt-in is available through `BABEL_PROJECT_CREDENTIALS_DIR=<absolute project root>`; do not set it for untrusted repositories.

Desktop can resolve the selected credential destination in its native process
before launching the owned CLI. When it supplies both internal markers
`BABEL_DESKTOP_IPC=1` and `BABEL_DESKTOP_CREDENTIALS_RESOLVED=1`, CLI bootstrap
skips private, project and legacy dotenv loading and inactive-file probes.
OpenCode Go also refuses helper or cached-helper fallback for that handoff.
This keeps removed or replaced credentials from returning through retained
legacy files. Standalone CLI credential precedence remains unchanged.

`node ./dist/index.js --desktop-capabilities` returns local compatibility
metadata before credential bootstrap or provider execution. The sole-option
probe advertises `credentialEnvironment: "native-resolved-v1"`; Desktop must
reject an incompatible CLI before handing it protected credentials.

The provider registry owns canonical provider IDs, protocols, and credential
variable names. The credential hub resolves keys only at transport boundaries,
while `ProviderEngine` selects the protocol-specific runner body. This keeps
one engine entry point without pretending that Anthropic, Gemini, and
OpenAI-compatible HTTP bodies are identical.

Canonical credential variables are `DEEPINFRA_API_KEY`, `DEEPSEEK_API_KEY`,
`OPENCODE_API_KEY`, `OPENROUTER_API_KEY`, `COMMAND_CODE_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
`GEMINI_API_KEY`, and `GROQ_API_KEY`. Ollama is credential-free by default and
uses `BABEL_OLLAMA_BASE_URL` for an optional endpoint override. The `opencode`
provider targets OpenCode Zen (`https://opencode.ai/zen/v1`) with an optional
`BABEL_OPENCODE_BASE_URL` endpoint override.

For the experimental native Command Code API route, set `COMMAND_CODE_API_KEY`
in the private profile, then run
`babel run "Inspect this repository" --model command-code/deepseek-v4.1-flash`.
Babel sends Chat Completions requests to
`https://api.commandcode.ai/provider/v1/chat/completions`; Babel owns the tool
loop and permission checks. This is separate from launching the Command Code
CLI as an external harness. The explicit route rejects model substitution and
does not fall back to another provider. Usage estimates use published peak
rates and remain distinct from reported charges; missing usage stays unknown.

## Daily Interactive Loop

```powershell
node .\babel-cli\dist\index.js interactive
```

Inside the REPL, the short path is:

- `/doctor` then `/status` before a real task.
- `/inspect`, `/checkpoint list`, and `/session` after a run.
- `/mcp`, `/plugins`, and `/agents` when checking integrations or delegation surfaces.

## Developer workflow

From inside `babel-cli/`:

```bash
npm ci
npm run typecheck
npm run build
npm run benchmark:readiness
```

`npm run benchmark:readiness` writes a local readiness report under the ignored
runtime-results directory. The same harness is available from the compiled CLI as:

```bash
node dist/index.js benchmark readiness --json
```

The automated reliability loop is available from the compiled CLI:

```bash
node dist/index.js benchmark loop --json
node dist/index.js benchmark loop --json --skip-local-checks
node dist/index.js benchmark loop --readiness fast --json
node dist/index.js benchmark analyze latest --json
```

`benchmark loop` evaluates local readiness, reads benchmark history from a
configured results directory, and recommends the next targeted or full
benchmark command. Suite selection and promotion thresholds belong to the
calling environment rather than the public package documentation.

`--readiness fast|full|release` controls the local gate. Fast runs typecheck,
unit tests, and build. Full adds dist, doctor, Docker, and release-readiness checks.
Release adds source provenance.

`benchmark analyze` classifies the latest run or a provided run directory and
emits a repair report with the failure class, focus task, evidence paths, and
suggested verification commands.

Generated benchmark reports, state, event logs, and raw run output are local
runtime artifacts. They are ignored by Git and are not public release evidence
unless a maintainer deliberately publishes a sanitized, reproducible report.

The command is a readiness aid, not a self-editing daemon. Review its output and
verification evidence before changing source or making release decisions.

## Daily Agent Profiles

`babel run` supports opt-in execution profiles:

```bash
node dist/index.js run "Fix failing tests" --execution-profile host_native
node dist/index.js run "Solve benchmark task" --execution-profile benchmark_container --mode deep
node dist/index.js run "Audit this repo" --execution-profile read_only_audit
```

- `host_native` is the implicit default (`dockerSandbox: false`): eligible project commands run with the current OS user's authority, which is not an OS sandbox. Credential-path effects are denied by file tools and by decoded shell commands, but arbitrary code the agent runs can still read what your OS user can read. Select `safe_repo` when an enforced file boundary matters.
- `safe_repo` is the explicit guarded profile (`dockerSandbox: true`) and requires a Docker daemon plus a usable image (`BABEL_BENCHMARK_DOCKER_IMAGE`). Desktop removes host-fallback environment overrides when this profile is selected. Choose `host_native` explicitly when host execution is intended.
- `dev_local` restricts host command execution to intrinsic inspection, such as guarded searches and Git status. Project tests, builds, interpreters and container-only commands are denied. It is not a complete read-only task policy: separately guarded file tools can still edit files.
- You can also set `BABEL_EXECUTION_PROFILE` to the intended profile instead of using the CLI flag.
- `benchmark_container` is for Terminal-Bench style isolated tasks and relaxes benchmark-fixture QA posture without enabling host shell operators.
- `scaffold` is for new project creation.
- `read_only_audit` blocks writes and command execution.

Use `doctor --execution-profile host_native --json` or `doctor --execution-profile safe_repo --json` to check the chosen runtime's prerequisites without a provider call. An explicit profile works in both an installed CLI and a source checkout; `doctor --contributor` remains the separate repository contributor check.

Normative isolation (H13): `docs/architecture/HARNESS_ARCHITECTURE_V1.md` §6.9. Operator-facing chat notes: `docs/CHAT_MODE.md`.

Project lifecycle commands:

```bash
node dist/index.js onboard-project . --json
node dist/index.js create node-cli ./scratch/hello-cli
node dist/index.js create python-cli ./scratch/hello-py --json
node dist/index.js create vite-react ./scratch/hello-web
```

`onboard-project` writes a report under `runs/onboarding/` and recommends an execution profile plus likely install/build/test commands. It writes `PROJECT_CONTEXT.md` only when `--write-project-context` is explicitly provided.

## Checking a coding change

After an edit, Chat can run a missing project check when the model tries to finish.
The automatic path supports a single permitted, self-contained Node test command on
Linux and macOS with the native host profile. Babel checks the original manifest,
tests and imports, then runs a private copy of the current inputs. The run record
identifies that copy. A new attempt after a failing check requires a change to its
inputs. A blocked command, timeout or uncertain process outcome cannot trigger a retry.
The Node and npm installation must be outside the project. If a shared, writable
tool cache prevents Babel from verifying npm, use a private installation and
restart Babel with its bin directory first on PATH. Other runners can still
be proposed through the usual tool policy.

When a check fails, inspect the failing assertion and reread each existing source
file you intend to change. Submit the correction directly. Babel connects these
reads to the current failure, checks the workspace revision and allows one
repair before another check. If you supply a repair plan, it must match the edit.

In headless JSON, `verification` describes the observed check. The
`terminal_outcome` describes the whole task. A passing suite can leave a
behavior unproven. In that case, look at `next` and the requirement report for
the missing behavior. Separate, directly asserted numeric examples can be checked
individually. For a requested local script with an explicit output file, a statement
such as `summary.txt must contain exactly the line "Total: 10".` requires matching
bytes from that process. The line may end with one LF, one CRLF or no newline.

## Recovery surfaces

Chat/Plan transitions in the shared ChatEngine retain one task identity and the accepted objective, verifier requirements, budgets and original effect ceiling. Each mode change creates a linked frozen contract revision; its manifest, head contract and versioned `task-mode-history.json` commit through the existing checkpoint journal. A failed publication retains the prior generation. Missing, malformed or newer lineage cannot authorize a derived head. Legacy archives remain readable, but execution admission and mode changes require retained canonical history; missing sources are never replaced with empty logs. A Plan-only objective cannot gain implementation authority from a mode selection. Deep requires its real controller and is not a ChatEngine mode alias.

Independent Chat submissions receive separate task identities, including repeated requests with identical text. Status, continuation and amendments retain the current objective. Admission commits the frozen authority, retained earlier objectives, canonical turn/attempt binding and task allowance together before provider or tool execution. Prior verification remains historical; uncertain earlier tool effects still require reconciliation. A continuation retains its objective allowance, and an incompatible or missing budget cannot silently reset it.

When a verification task is waiting for approval, selecting its offered approval
option can continue that same task. Babel binds the selection to the pending
decision, original scope and current task before admitting checks. Resume validates
that binding from the canonical journal; a cached approval or an unrelated
"I approve" message grants no authority. Other restrictions remain in force.

Initial acceptance capture distinguishes explicit requirements, proposed inferred meaning and unresolved meaning. Additive amendments create frozen revisions linked to their canonical accepted input, preserving the original goal, required checks and execution ceiling. Exact legacy placeholders can be initialized from the original canonical request and accepted additions; missing sources cannot authorize migration. Acceptance changes retire previous completion receipts while retaining the archive. Version 2 mode history and canonical acceptance-amendment events require a compatible runtime; older readers reject them. Capture does not itself verify a requirement. Shared completion requires current, authority-owned criterion evidence. Supported Chat checks publish that evidence through the existing kernel, while Deep binds supported host checks to the physical workspace before final completion. Unsupported criterion kinds and missing evidence remain unverified.

Within an `Also`, `Additionally` or `And` continuation, only standalone supported status forms are exempt from acceptance capture. Unsupported or mixed prose requires clarification; a question mark alone cannot discard a potential requirement.

A response can finish while its task remains unverified. Historical or generic test receipts do not establish criterion coverage, and missing trusted evidence cannot be bypassed by a permissive verification policy. A patch may be Ready for review while Behavior verified remains false. Exact command completion is narrower than verification of the broader behavior requested by the user.

- `babel checkpoint list|inspect|restore` works against run-local checkpoints.
- `file_write` checkpoints restore captured target files; `shell_exec` and `test_run` checkpoints restore bounded filesystem diffs while skipping cache/dependency/secret paths.
- `babel session resume <run-id> --json` reports checkpoint counts plus the executor model-context artifact (`10_session_context.json`) when a run reached Stage 4.

## External Context

- `@file` and `@directory` references can be attached from task prompts; Babel keeps them inside the project root, applies git-aware filtering, and writes `00_context_injections.json` for real runs.
- `babel context preview @file README.md --json` previews context attachments without starting a pipeline run.
- `web_search` and `web_fetch` executor tools return source metadata, citations, run-local cache paths, size-limit metadata, private-network fetch guards, and untrusted-content labels.
- MCP v2 read surfaces are available through executor tools and CLI commands: resources, prompts, and bounded tool search.
- `babel mcp doctor --json` checks configured stdio transports, auth hints, timeout policy, and lazy schema-loading policy without starting a pipeline run.

## Event Stream

- `babel run "task" --events-jsonl ./runs/events.jsonl` writes a schema-versioned JSONL stream for local IDE/webview prototypes.
- Event envelopes include `source`, monotonic `sequence`, namespaced `event_type`, and `payload`.
- Interactive mode can use the same stream by setting `BABEL_EVENTS_JSONL` before launch.

## Stats

- `babel stats run latest --json` derives waterfall latency, tool counts, cache hits, token/cost totals, and session-context state from evidence artifacts.
- Interactive `/stats` shows current in-memory session cost plus the latest run-bundle stats when available.

## CI Review

- `babel ci review --json` writes deterministic read-only review evidence under `runs/ci-review/`.
- The report includes changed files, risk flags, missing-test signals, and PR-draft summary text.
- It does not commit, push, open PRs, or run model-backed review.

## Git Drafts

- `babel git diff-summary --json` writes changed-file and diffstat evidence under `runs/git-drafts/`.
- `babel git commit-draft --json` drafts a commit subject/body without committing.
- `babel git pr-draft --json` drafts PR title, summary, test plan, and review notes without opening a PR.

## Schedules

- `babel schedule create daily-review ci_review --project-root .` creates a local read-only schedule entry.
- `babel schedule run-now daily-review --json` executes one schedule immediately and writes evidence under `runs/schedules/`.
- Local schedules do not start a daemon and do not commit, push, create branches, or open PRs.

## Runtime Plugins

- `babel plugins list|inspect|enable|disable|doctor` manages manifest-based runtime plugins behind the explicit `runtime_plugins_enabled` gate.
- Plugin manifests can contribute governed `plugin_tool` executor tools, prompt skills, `/plugin` slash/custom commands, MCP server bundles, and declarative hooks.
- `sample-readonly` demonstrates a read-only tool and command; `sample-format-hook` demonstrates a local-mutating post-`file_write` formatting hook that works against live files or dry-run shadow roots.

## Agent Teams

- `babel agents list|run|inspect|merge` manages first-class subagent team specs.
- Each subagent declares `role`, `task`, `allowed_tools`, `disallowed_tools`, `write_scope`, `evidence_path`, and `merge_strategy`.
- Mutating agents default to copy isolation and merge only through `babel agents merge`; `--isolation git_worktree` is available for repo-backed isolation when the target repo is suitable.
- Reviewer/read-only agents can be enforced with `merge_strategy: "review_only"` plus `allowed_tools`/`disallowed_tools`.

## Guardrails

- `npm run build` removes `dist/` first, then rebuilds it from `src/`.
- `npm run check:dist` snapshots `dist/`, rebuilds, and fails if the rebuild changes `dist/` again.
- `npm run check:source-provenance` fails if `src/` contains unexpected `.js` source files or if the approved JS inventory drifts.
- `prepublishOnly` runs `npm run check:source-provenance` and `npm run check:dist`.

## Source provenance debt

Some files in `src/` remain `.js` because they were recovered from live runtime output during normalization and no original `.ts` source existed in the repo snapshot.

That inventory is tracked in [source-provenance.json](./source-provenance.json). New `.js` files under `src/` should not be added silently; update the provenance inventory only when there is an explicit reason.

## Legacy package note

The old `-DestinationRoot/babel-cli/` package is legacy archive material and is not part of the active build workflow.
