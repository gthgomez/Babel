# ADR-017: Diagnostic tests and execution evidence

Status: implemented locally; release and live-model qualification pending.

## Context

An ordinary repair needs to inspect the project, establish a baseline, improve the
implementation and tests, and observe the result. Three existing boundaries made
that work unnecessarily difficult: default simulation promoted test commands only
after a mutation; observation formatting lost the executor's simulation/lifecycle
fields; discovery alone froze test files as independent verification inputs.
Separately, selected receipts could disappear from evidence-incomplete terminal
rendering, and known zero-pass TODO results could qualify as executed test proof.
Installed controls exposed a connected interaction: a real red baseline opened
repair escalation before any repair was attempted. Independent review found
resume clearing initialized custody and a cold resume using current project bytes
as the baseline for a retained verifier.

The current working-state message already encourages focused behavioral checks.
Repeating that instruction does not repair these execution and evidence paths.

## Decision

Retain the current controller, executor, admission journal and completion kernel.
Use their existing facts consistently; add no dependency, controller or verifier.

| Mechanism | Decision and responsibility |
| --- | --- |
| Authorization, isolation, plan restrictions, explicit preview | Keep. All dispatch gates precede execution. |
| Mutation-before-test live handoff | Remove the mutation prerequisite for recognized verification commands after admission. Retain dispatch-epoch ownership. |
| Tool observations | Repair. Forward trusted simulation, process start, termination and launch failure into compact model and user observations. Printed output cannot supply lifecycle authority. |
| Discovered project tests | Treat as diagnostic candidates. Discovery alone grants neither custody nor criterion satisfaction. Ordinary authorized development may improve them. |
| Accepted verifier inputs | Keep immutable custody for explicit user/host obligations and executable criteria bound at admission, including point and designated regression witnesses. |
| Test evidence | Reject known zero-pass results as passing test proof. Preserve count-free checks such as type checking. A runner's file-pass count is not an assertion count. |
| Baseline and recovery | Keep the first red baseline as diagnostic evidence; reserve repair escalation for failures after controller-observed edits. A failed repair repeating the baseline still requires recovery. Zero-pass output cannot clear a prior failure. |
| No-effect repair attempts | An attested no-effect edit permits a different evidence-backed proposal against the same failed candidate. Retain the attempted identities until the candidate changes. A consumed plan with uncertain effects remains spent. |
| Task intent | Preserve existing edit authorization and explicit read-only scope. An explanation request following a defect report grants inspection authority. |
| Resume | Retain already initialized custody in a live engine. If a cold resume lacks the original accepted dependency hashes, withhold verification on that objective and explain how to start a fresh task. |
| Terminal evidence | Carry current attributable diagnostic receipts through evidence-incomplete projection into the existing guidance, even when no named requirement selected covering proof. Keep proof selection and the kernel verdict unchanged. |
| Generic semantic criteria | Keep unbound until supported by accepted evidence. A self-authored or unrelated green test does not establish arbitrary intent. |

## Evidence lifecycle

The executor owns whether an action was previewed, started and settled. Receipts
retain ownership, command identity, output, test counts and workspace currency.
The model receives observations before its next decision. The kernel selects
admissible current proof against accepted requirements. The renderer describes
that proof and its limitations without granting additional authority.

Diagnostic test changes remain subject to normal file permissions and invalidate
stale results. They do not silently rewrite the accepted task. If a user explicitly
requires an immutable verifier, changing its inputs still invalidates its proof.
Stored contracts and their protected paths survive resume. A cold resume without
authenticated original dependency hashes refuses continuation of the retained
verifier-backed objective before model or tool dispatch. An independently admitted
new objective can establish custody of its own current inputs. Discovery-only tests
remain diagnostic.

## Alternatives considered

- **Only change final wording:** rejected because it does not enable a baseline
  or test improvement. Existing focused-check wording is reused.
- **Freeze every discovered test:** rejected because discovery does not establish
  independence and this prevents useful authorized regression development.
- **Allow every test edit to self-certify:** rejected because weakening assertions
  or repeating implementation assumptions can turn bad code green.
- **Infer complete correctness from green suites:** rejected; a suite supports
  only its executed cases and applicable accepted criteria.
- **Replace the controller or add a judge:** deferred. These demonstrated defects
  can be repaired in existing owners without a second authority or more calls.
- **Reuse pre-baseline reads as recovery proof:** rejected. It would manufacture
  failure-specific provenance. Distinguishing baseline diagnosis from a failed
  repair avoids that extra gate without weakening post-edit recovery.

## Compatibility and limits

Public terminal outcomes and receipt schemas remain compatible. Lifecycle fields
are additive observations. Existing explicit preview and protected witness
behavior remain. The exported dispatch-epoch retirement function remains for
callers even though its old mutation-certification set is removed.

Ordinary semantic work can still finish as an unverified patch. This accurately
separates useful tested work from independent certification; it is not proof that
the work is wrong. Domain choices absent from the request or repository cannot be
invented by the harness. A test runner cannot generally prove that a passing test
file contains meaningful assertions.

Explicit multi-file edit requests continue through ordinary admission. A problem
statement followed by an explanation request keeps the read-only scope.

An installed ablation adding only the evidence-incomplete reason to the receipt
handoff changed neither the headless answer nor the interactive review card.
The reason was an empty covering-proof selection for ordinary requests. The
integrated design instead projects the already current/owner-filtered diagnostic
attempts for display. That distinction is tested separately from certification.
The display first selects the latest durable outcome for each command/context;
a newer red or zero-pass attempt supersedes an earlier green. Otherwise a later
unrelated green could cause the renderer to describe stale outcome history as a
currently passing check even while the kernel correctly withheld completion.

## Validation and qualification

The behavioral contracts are covered by `toolExecutionLifecycle.test.ts`,
`chatDiagnosticVerifierCustody.test.ts`, `chatCriterionCompletion.test.ts`, and the
receipt/publication negative controls, plus baseline-recovery, task-intent and
custody-resume regressions. New regressions were first run on the
unchanged baseline. Installed comparisons use frozen synthetic tasks and scripted
providers, with graders outside the task workspace and captured request messages.
Scripted responsiveness establishes harness behavior, not improved live-model
judgment. Matched live trials and Windows candidate execution remain separate
qualification steps.
