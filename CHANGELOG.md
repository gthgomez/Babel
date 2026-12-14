# Changelog

## [0.5.0] — Unreleased

- CLI and Desktop share workspace trust. In a fresh workspace, inspect the project first, then grant execution trust when prompted. For an unattended CLI run, review the workspace and grant trust with `babel trust --project-root <path> --yes` before running project code.
- Verification requests preserve literal command arguments and recognize when a location phrase refers to the current workspace. Results identify which checks ran and which task requirements still need evidence.
- Background verification requires an observed result from the matching command. After an interrupted run, Babel preserves recorded work, keeps uncertain effects visible and prevents automatic replay of unsettled commands.
- Delivery reports distinguish patches ready for review from behavior verified against the current files. A patch with incomplete acceptance evidence still returns CLI exit code 6.
- The prompt catalog remains at version 3.

## [0.4.0] — 2026-12-12

### Coding loop

- Babel can start eligible local checks in self-contained Node projects, use failures to guide repairs and check the edited revision.
- Text-tool sessions can schedule the same governed checks as native-tool sessions. Verification-only requests with missing evidence now flag the gap.
- Reproduction requests can lead into the requested feature change. Explicit limits on edits and commands still apply.
- Interrupted commands and missing test counts have separate diagnostics. A successful test process can still leave a broader request unverified.
- Simple data and documentation edits can end with a shorter, explicitly unverified handoff after a full readback.

### Desktop

- Upgrade Electron to 44.12.2 to address GHSA-jr5w-w6x2-84p9.
- Synchronize the CLI and Desktop versions and check both lockfiles in CI before packaging. See the GitHub release for available builds and checksums.

## [0.3.0] — 2026-12-07

The [published npm CLI](https://www.npmjs.com/package/babel-harness/v/0.3.0) is available as `babel-harness@0.3.0`. The CLI retains the three executable aliases and the same supported Node 22 and Node 24 ranges. The prompt catalog stays at version 3.

### Added

- `--effort` controls reasoning on OpenRouter routes with verified capability metadata. Unsupported explicit effort selections fail with guidance. [#607](https://github.com/gthgomez/Babel/pull/607)
- `provider key <provider>` supports masked add and replacement of the provider’s default key in the private CLI profile. Setup sends no inference request. [#599](https://github.com/gthgomez/Babel/pull/599)

### Fixed

- Babel records settled foreground execution separately from semantic verification and selects an eligible trusted system Python on Linux. [#611](https://github.com/gthgomez/Babel/pull/611) · [#612](https://github.com/gthgomez/Babel/pull/612)
- A native test run can satisfy a command criterion and distinct exact numeric cases. Explicit local Node test file lists preserve a recognized user-named invocation. [#613](https://github.com/gthgomez/Babel/pull/613) · [#614](https://github.com/gthgomez/Babel/pull/614) · [#618](https://github.com/gthgomez/Babel/pull/618)
- Review defers ambiguous diff localization to independent evidence. Terminal guidance distinguishes unsupported proof from rerunnable verification and distinguishes provider truncation from a local allowance stop. [#615](https://github.com/gthgomez/Babel/pull/615) · [#616](https://github.com/gthgomez/Babel/pull/616) · [#617](https://github.com/gthgomez/Babel/pull/617)

### Qualification

Scripted testing of the changes exercised an installed Linux CLI, including a real local edit and a test run. Broader tasks can remain unverified even when an independent grader passes.

## [0.2.2] — 2026-11-20

The [published npm CLI](https://www.npmjs.com/package/babel-harness/v/0.2.2) includes the three executable aliases and the guided first-run workflow.

## Development after 0.2.0

These notes record earlier changes made during 0.2.x development.

### Changed
- The package installs `babel`, `babel-agent`, and `babel-harness` as one executable; all three names run the same CLI.
- Default Chat completion counts require a complete runner-native report. A green script that only prints count-shaped text no longer certifies executed tests.
- Credential-path protection now treats multi-suffix dotenv files such as `.env.production.local` as live credential stores while leaving `.env.example*` templates readable.
- The installed TUI emits outcome and diff summaries through its own transcript instead of writing behind the frame renderer, removing duplicated partial repaints.
- Default DeepSeek standard Chat routes to the current OpenRouter Flash model (#472).
- Unified first-run setup, provider routing and CLI workflows (#475).
- Repair-batch integration and conservative partial-write recovery (#476, #477).
- README rewritten for users, with reviewed offline CLI captures (#473, #474).

### Fixed
- PTY acceptance measures time to the first rendered byte separately from answer arrival, and asserts cursor restoration, bare-command startup, and a queued follow-up running after the active turn.
- Python post-edit syntax check no longer hardcodes `python`: it resolves `python3`/`python` (POSIX) or `py -3`/`python` (Windows), honours `BABEL_WORKSPACE_PYTHON`/`BABEL_PYTHON`, and reports `static_check_unavailable` instead of a false `exit_code: 1` when no interpreter exists, so correct `.py` edits are not sent into repair loops.
- `glob` found 0 matches for real files whose name ends in `.` (ripgrep globset quirk); trailing literal dots are now matched exactly.
- Lint-flagged code defects: unsafe optional call in the repo-map tokenizer loader, a useless re-throw, an expression-statement ternary, a silent cleanup catch, and a never-assigned `context_error` local in chat stack compilation.

## [0.2.0] - 2026-10-30

GitHub release: [v0.2.0](https://github.com/gthgomez/Babel/releases/tag/v0.2.0). Compare: [v0.1.3...v0.2.0](https://github.com/gthgomez/Babel/compare/v0.1.3...v0.2.0).

### Published

- npm package `babel-harness@0.2.0` (package `engines.node` is `^22.19.0 || ^24.13.1`).
- GitHub release assets observed on that tag: Windows x64 `Babel-Desktop-Setup-0.2.0-win-x64.exe` (plus `.sha256` and `.build.json`), `Babel-Desktop-0.2.0-win-x64.zip`, `babel-harness-0.2.0.tgz`, `manifest.json`, and `SHA256SUMS`.

### Notes

- The release body is the list of pull requests merged since v0.1.3, from #376 through #471, ending with "chore(release): prepare Babel 0.2.0". This changelog does not restate that list.
- The Windows installer was not run while writing this entry.

## [0.1.3] - 2026-10-14

GitHub release: [Babel Desktop 0.1.3](https://github.com/gthgomez/Babel/releases/tag/v0.1.3).

### Published

- Windows x64 Desktop app for the Babel harness, bundling the CLI, prompt resources, production dependencies, and a Node runtime.
- Assets: Setup `.exe`, portable ZIP, CLI tarball, `manifest.json`, and `SHA256SUMS`.

### Notes from the release text

- Download `Babel-Desktop-Setup-0.1.3-win-x64.exe`, or use the ZIP. The installer and portable bundle are unsigned. The release notes tell you to verify Setup against its `.exe.sha256` file.
- Start Docker Desktop with Linux containers. Desktop Setup can prepare the recommended image or validate an existing local toolchain image.
- Open a project, select a provider, add its API key, enable models, and choose a default. API keys are stored in a private profile `.env` (plaintext), not an OS keychain.
- The release notes say Plan and Deep required OpenRouter in this version, and that other supported providers offered Chat.
- Custom project tools may require a custom sandbox image. Automatic Desktop updates are unavailable.
- The release notes also record the post-merge CI run, checksum checks, and installer checks that were done for that release. Those checks are not restated here as a general reliability claim.

## [0.1.2] - 2026-10-14

- Annotated tag `v0.1.2` exists. Compare: [v0.1.1...v0.1.2](https://github.com/gthgomez/Babel/compare/v0.1.1...v0.1.2).
- On 2026-11-03, `gh release view v0.1.2` showed a **draft** GitHub release titled "Babel v0.1.2", with Windows Desktop and `babel-harness` tarball assets attached to that draft.
- `0.1.2` was not in the npm version list queried the same day (`0.0.0-stage`, `0.1.3`, `0.2.0`).
- The draft notes list pull requests from #315 through #374. This changelog does not restate that list and does not treat the draft as a published GitHub Release.

## [0.1.1] - 2026-10-07


### Added
- Agent infrastructure for contributors and coding agents: root `AGENTS.md`, `.agents/rules/` (GitHub workflow, goal clearance, subagent delegation, visual variants, credential-read deny), and `.agents/skills/` (assemble-babel-stack, code-review, validate-control-plane).
- OSS surface polish: `CODE_OF_CONDUCT.md` (Contributor Covenant v2.1), `.github/PULL_REQUEST_TEMPLATE.md`, `babel-cli/package.json` repository/license metadata, and SECURITY.md response SLAs.
- Coding-task success classifier (`codingTaskSuccess.ts`) so eval gates never treat EARLY_BLOCK_RICH / empty patch as pass (P0-E / HF-05).
- Shared ProviderMessage wire mapper + protocol validator (`providerMessages.ts`) for DeepSeek/DeepInfra native tool turns (P0-B).
- Per-submission TurnRuntime isolation refreshes task-class budgets/limits, clears exploration/stall leak, and records taskClass/gatePolicy on `turn_started` (P0-C).

### Fixed
- Public content hygiene: private project name placeholders in CLI/docs, ambiguous `-Model codex` examples → `-Model deepseek`, and CI failures from machine-specific paths / private-parent terminology / duplicate skill titles in agent skills.
- Windows pre-commit hook path normalization when Git reports POSIX-style repo roots.
- Faster foreground shell cancel: synchronous Windows process-tree kill and immediate abort settlement so chat/TUI cancel stays under the product budget (P0-A).
- Native tool turns seed the user task once into `providerConversation` (no per-turn user retransmit) and record `thinking_disabled_reason` when DeepSeek tools force thinking off.

## [0.1.0] — 2026-07-23

First public pre-1.0 release of the canonical Babel source at `gthgomez/Babel`.

### Added
- Canonical public source layout: prompt layers, `babel-cli`, catalog, docs, and validation tooling.
- Security gates: gitleaks + public scrub + content policy (including PCONT012 warning severity).
- Optional pre-commit hooks (`.githooks/`) with install script; CI remains authoritative.
- Branch and tag protection, secret scanning, and push protection for the public repository.
- Release policy stub (`docs/guides/RELEASE.md`).

### Notes
- Pre-1.0: public API and catalog surface are still stabilizing.
- Consumer pin of this release (e.g. product apps) is intentionally deferred until Babel is used more substantially in those products.
- Pin recommendation when ready: annotated tag `v0.1.0` **plus** the exact commit SHA of this release.

## Earlier unreleased work (folded into 0.1.0)

- Established `gthgomez/Babel` as the canonical public source; private repositories are consumers, not publishers.
- Added the canonical-source architecture decision and removed active documentation dependencies on a private parent workspace.
- Public changes use branch-and-PR review instead of reverse publication or direct `main` updates.
- Public CI validates the CLI on Windows and Ubuntu and runs the required secret scan.
- Release validation checks the canonical catalog and TypeScript surface.
- Public docs now include current-state and vision material for community onboarding.
- See `docs/release/releases/` for release notes and checklist material.
