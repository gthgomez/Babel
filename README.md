Babel

An open-source agent harness for controlled, verifiable software engineering.
Bring your own model. Work in your own repository. Review what the agent changed and what its checks actually established.
Babel runs on your computer through a terminal or Desktop app. Describe a feature, investigate a bug, or ask it to run your project's tests. Babel coordinates the model's access to project files and commands under your selected execution settings, and keeps local run records.
[Install the CLI](#quick-start) · [Download Desktop](https://github.com/gthgomez/Babel/releases) · [Documentation](docs/README.md)
What you can do
Work on an existing codebase. Explore repositories, implement features, repair bugs, and run project-specific tests.
Choose your own model. Connect a supported provider using your own account, or configure a model already running in local Ollama.
Control execution. Choose an execution profile, manage workspace trust, and review approvals according to the selected settings.
Review results and evidence. Inspect changes, recorded command outcomes, and verification status rather than relying only on the model's final answer.
Inspect the harness itself. Babel is open source, including its versioned instruction catalog and prompt layers.
## Quick start
Babel requires Node.js 22.19.0+ in the 22 series or 24.13.1+ in the 24 series. Other major versions are not supported.
Install the CLI and configure your provider and model:
node --version
npm install --global babel-harness@latest
babel-harness --version
babel-harness doctor
babel-harness setup
The installation also provides the babel and babel-agent command aliases. Setup makes no inference request. Model usage is subject to your provider's billing and limits; keep credentials in your private Babel profile rather than your project.
Execution boundary: Ordinary Chat uses host_native by default. Eligible project commands run with your OS user's authority; this is not an OS sandbox. Trust a workspace only if you are comfortable allowing its code to run. See execution and trust for the container option.
Open a repository and try a read-only request:
cd /path/to/your/repository
babel-harness "Explain this repository and show me how its tests are run. Do not change files."
Want to inspect context without a provider key or model call? In a repository containing a README, run:
babel-harness context preview @file README.md --json
For an interactive terminal session:
babel-harness interactive
See the [CLI reference](docs/CLI_QUICKSTART.md) for setup options and command availability. Use babel-harness --help to check the commands in your installed build.
Ways to work
Workflow
Example
When to use it
Explore
babel-harness "Explain how authentication works. Do not edit files."
Understand an unfamiliar codebase
Implement
babel-harness "Add CSV export to the order list and run the relevant tests."
Make a focused change
Plan first
babel-harness plan "Plan a migration to the new API."
Review a proposed approach before approving execution
Deep
babel-harness deep "Investigate and fix an intermittent test failure."
Use the more involved execution path
Deep is a separate workflow, not a guarantee of greater reliability. Model choice, project context, task scope, permissions, and the available checks all affect the result.
Desktop
Prefer a graphical workspace? Download the available bundles from [GitHub Releases](https://github.com/gthgomez/Babel/releases).
Platform
Installation
Windows x64
Setup executable or portable ZIP
Linux x64
AppImage, when listed
macOS
npm CLI
Verify downloaded assets against the checksums provided with the release. The Windows installer is unsigned and may trigger SmartScreen; see the [Windows installation guide](babel-desktop/docs/INSTALL-WINDOWS.md).
Execution and trust
Babel's execution profile governs how eligible project commands run:
Profile
Execution boundary
host_native (default for ordinary Chat)
Commands run with your OS user's authority. Docker is optional; this is not an OS sandbox.
safe_repo
Project commands run in Docker. Requires Docker and a usable image; does not fall back to host execution if unavailable.
Workspace trust and task permissions remain separate. The first operation that needs to execute workspace code requires a trust decision; Desktop and CLI share the default per-user trust records. See Workspace trust and delivery.
Babel does not publish its own container image. For safe_repo, configure a suitable image using BABEL_BENCHMARK_DOCKER_IMAGE; the recommended Node image is not a Python or Java toolchain. Your project needs the appropriate runtime and test tools, whether running on the host or in a container. See the execution profile reference.
What does a successful run mean?
Babel distinguishes local development work from proof that a requirement has been satisfied.
Result
Meaning
Ready for review
A changed candidate is available for inspection, with no known required-check or integrity failure. Its remaining limitations still matter.
Behavior verified
The completion decision has current evidence for the required behavior.
Not established
Required evidence is missing or insufficient. A passing command alone may not prove a feature works.
A patch can be ready for review without being verified. Failed or blocked checks remain distinct outcomes. Review the recorded changes, commands, and unresolved requirements before accepting or shipping a patch.
Read more: Workspace trust and delivery · Harness architecture.
Project status
Babel is pre-1.0. It is an actively developed harness, not a guarantee of correct autonomous code changes. The checks it can perform depend on the project, environment, and task.
doctor reports local installation and execution readiness, including credential presence, but does not authenticate with the model provider. Inspect release notes for shipped features and release-specific qualification. Consult the installed CLI's help for its actual capabilities.
Documentation and contributing
Resource
Purpose
CLI reference
Providers, profiles, commands, and setup
Workspace trust and delivery
Trust decisions and result interpretation
Architecture
How Babel coordinates the model, context, and execution
Instruction catalog
Inspectable instruction configuration
Troubleshooting
Installation and diagnostic guidance
Documentation index
Additional guides and reference material
Contributing
Build, test, and contribute
Security
Report vulnerabilities
Found a bug or have an improvement? Open a GitHub issue. Include the Babel version, platform, relevant redacted logs, and a minimal reproduction when available.
License
Babel is licensed under Apache-2.0. Releases previously published under MIT remain MIT for those snapshots.