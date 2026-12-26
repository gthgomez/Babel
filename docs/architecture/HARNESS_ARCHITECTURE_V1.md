<!--
Babel — Prompt Operating System
Copyright © 2025–2026 Jonathan Gomez Aguilar
Licensed under the Apache License, Version 2.0
-->

```yaml
status: CANONICAL
architecture_version: harness-v1
authority: normative
last_verified: 2026-09-18
change_policy: ADR and conformance-test updates required
```

# Babel Harness Architecture v1

> **Authority**: This document is the **single normative specification** for Babel’s runtime harness architecture (`architecture_version: harness-v1`).
> **SUPERSEDES** conflicting or incomplete harness descriptions in `HARNESS_OVERVIEW.md`, mode guides, and package context for *runtime harness norms*.
> **Does NOT replace** Prompt OS / product architecture in [ARCHITECTURE.md](./ARCHITECTURE.md), catalog authority in `prompt_catalog.yaml`, or product entry in [INTEGRATION.md](../../INTEGRATION.md).

| Companion | Role |
|-----------|------|
| [ADR-012](../adr/ADR-012-canonical-harness-architecture-v1.md) | Decision record for this freeze |
| [HARNESS_HARDENING_ROADMAP_V1.md](./HARNESS_HARDENING_ROADMAP_V1.md) | **Canonical implementation sequence**; subordinate to this specification |
| [HARNESS_OVERVIEW.md](./HARNESS_OVERVIEW.md) | **Explanatory** map only |
| [ARCHITECTURE.md](./ARCHITECTURE.md) | Prompt OS layers + broader system |
| `babel-cli/PROJECT_CONTEXT.md` | Changing implementation hot paths |
| `babel-cli/src/executor/contracts.ts` | Runtime type contracts |
| `babel-cli/src/executor/kernel.ts` | Shared completion implementation |
| `babel-cli/src/executor/architectureConformance.test.ts` | Executable invariants |
| `examples/golden-harness/` | Golden scenario fixtures |
| `tools/check-harness-architecture.ps1` | Drift detection |

---

## 6.1 Purpose and scope

### What the harness is

Babel’s **runtime harness** is the deterministic control system around a model: controllers, tools, capability enforcement, isolation, mutation safety, verification gates, completion authority, evidence, budgets, and CLI surfaces.

```text
Agent = Model + Harness
```

### What lies outside this specification

| Outside scope | Owner |
|---------------|--------|
| Prompt layer catalog and versioning | `prompt_catalog.yaml`, Prompt OS docs |
| Domain/skill prose content | `01_`–`06_` layers |
| Provider model ranking / waterfalls | `config/model-policy.json`, waterfalls docs |
| Public release/secret policy | tools + CI |
| User product marketing claims | README / vision |

### Conceptual roles

| Role | Definition |
|------|------------|
| **Model** | Stochastic proposer of plans, tool calls, and completion claims |
| **Prompt OS** | Deterministic instruction-stack assembly (feedforward guidance) |
| **Controller** | Mode-specific orchestration (ChatEngine, plan lane, V9 pipeline) |
| **Executor kernel** | Shared substrate: mode policy, effect classification, completion decide |
| **Capability enforcement** | Tool allowlists, policy presets, shell validation, enterprise policy |
| **Verifier** | Controller-owned external oracle execution and receipts |
| **Evidence** | Persisted artifacts and event streams for audit/replay |
| **CLI surface** | argv, REPL, headless JSON, doctor, modes |

---

## 6.2 Reliability thesis

```text
Deployable Reliability
=
Model Capability
× Task Clarity
× Context Quality
× Execution Safety
× Oracle Quality
× Recovery Quality
```

Factors multiply. A strong model cannot compensate for ambiguous contracts, unsafe host execution, weak oracles, false completion, or fragmented evidence.

| Principle | Implication |
|-----------|-------------|
| Prompts are necessary but insufficient | MUST enforce policy outside the model |
| Tests are oracles, not absolute ground truth | Layered, tamper-resistant, revision-aware verification |
| Completion MUST be independently decided | Model self-report is a proposal only |
| Evidence MUST match workspace revision | Stale receipts MUST NOT authorize verified completion once binding is enforced |

---

## 6.3 Eleven-subsystem architecture

Maturity labels: **IMPLEMENTED** | **PARTIAL** | **PROTOTYPE** | **PLANNED** | **UNPROVEN**.

### 1. Task Contract

| | |
|--|--|
| **Purpose** | Freeze goal, mode, tools, paths, verifiers, budgets before act |
| **Current** | Pipeline `.babel/task-envelope.json` + Zod envelope; chat uses task class / intent plan |
| **Owner** | Router + envelope activation (`taskEnvelope.ts`) |
| **Sources** | `schemas/taskEnvelope.ts`, `agent/intentCompiler.ts`, `pipeline.ts` |
| **Maturity** | H3 `TaskContractV1` freeze + honest completion hook on ChatEngine **IMPLEMENTED**; FailureClass budgets on ChatEngine **IMPLEMENTED**; pipeline envelope remains |
| **Gaps** | No single immutable envelope on every Chat path |
| **Target** | One frozen `TaskContractV1` per run on all modes |

**Chat admission and continuation.** Keep the accepted objective, execution limits
and named checks together across status turns and resume. A scope or approval
limit applies to the actions it governs. An explanation, a plan, and a request
to verify existing work give no new edit authority. Native and text providers
share the dispatch checks. Showing a model a tool does not authorize an effect.
A conditional repair requires an observed qualifying failure of the requested
check. A setup error, unavailable receipt or model report cannot establish it.

### 2. Context and Instruction Compiler

| | |
|--|--|
| **Purpose** | Smallest correct instruction stack with provenance |
| **Current** | Chat: `compileChatStack`; Deep: catalog `stackResolver` + `compileContext` |
| **Owner** | Control-plane resolver / chat stack compiler |
| **Sources** | `control-plane/stackResolver.ts`, `compiler.ts`, `agent/chatStackCompile.ts` |
| **Maturity** | **IMPLEMENTED** (catalog path); chat stack **IMPLEMENTED** (slim); H1 compaction commit + `ContextBudgetSnapshot` + expanded capsule **IMPLEMENTED**; H2 `InstructionManifestV1` **IMPLEMENTED** |
| **Gaps** | Fragment utility measurement; conflict reports; full ChatEngine dual-write of every H2 budget event on all paths |
| **Target** | Provenance-aware fragments + utility metrics |

Conversation continuation and repository certification are separate checkpoint purposes.
`ContextCheckpointV1` requires a current repository snapshot. Chat uses version 2 with
`purpose: conversation_continuation` and explicit unavailable repository coverage;
it retains admitted ownership, task/budget state, pending operations, request identity,
installed lineage, and independently authorized durable observations through the same
atomic persistence transaction. It grants no repository coverage or verifier success.
Older readers must reject an unsupported checkpoint version rather than relabel it as
V1; admission records, task allowances, and durable event logs remain independent.

### 3. Risk Router and Controller

| | |
|--|--|
| **Purpose** | Select mode/controller and risk posture |
| **Current** | CLI mode + liteFullRouter + ChatEngine / plan / pipeline controllers, dispatched through the in-process runtime coordinator |
| **Owner** | Mode router + controller for that mode |
| **Sources** | `cli/constants.ts`, `services/liteFullRouter.ts`, `agent/chatEngine.ts`, `pipeline.ts`, `runtime/coordinator.ts`, `runtime/adapters/{chat,plan,deep}.ts` |
| **Maturity** | **IMPLEMENTED** (three controllers); one runtime coordinator facade **IMPLEMENTED** (P03 — CLI and protocol dispatch through the same facade; Deep rejects explicitly) |
| **Gaps** | Deep adapter does not yet invoke the V9 pipeline; durable command admission/ownership is P05 |
| **Target** | Controllers behind one interface without collapsing policies |

### 4. Typed Capability Broker

| | |
|--|--|
| **Purpose** | Map tools to effect class and authorize by policy |
| **Current** | `classifyToolEffect` + H4 `checkToolCapability` in `executeActionWithPolicy` (mode, protected paths, idempotency); profiles/allowlists; thin `toolCapabilities` (bench) |
| **Owner** | Capability/policy layers before execute |
| **Sources** | `executor/contracts.ts`, `agent/capabilityBroker.ts`, `agent/toolExecutor.ts`, `config/toolCapabilities.ts`, `sandbox.ts` |
| **Maturity** | **PARTIAL** → core broker gate on Chat execute path **IMPLEMENTED**; full shell-side effect graph still residual |
| **Gaps** | Broker not full effect graph for all tools |
| **Target** | Narrow non-overlapping tools + capability tokens |

### 5. Isolated Execution Environment

| | |
|--|--|
| **Purpose** | Bound filesystem/network/process effects |
| **Current** | Docker when profile + daemon + image; else host spawn + allowlist + `getSafeEnv()` |
| **Owner** | Sandbox / execution profile |
| **Sources** | `sandbox.ts`, `config/benchmarkContainer.ts`, `config/executionProfiles.ts`, `utils/safeEnv.ts` |
| **Maturity** | **PARTIAL** — strong when Docker active |
| **Gaps** | Day-to-day host work on `safe_repo` requires Docker image or explicit escalation env |
| **Target** | Cleaner product defaults (profile UX) without weakening H13 |

### 6. Transactional Workspace

| | |
|--|--|
| **Purpose** | Pre/post hashes, dirty veto, rollback |
| **Current** | `workspaceTransactions` (chat writes); `worktreeSafety` (deep); worktree isolation agents |
| **Owner** | Workspace controllers |
| **Sources** | `services/workspaceTransactions.ts`, `services/worktreeSafety.ts` |
| **Maturity** | **IMPLEMENTED** for file writes; shell mutations weaker |
| **Gaps** | Shell-side-effect transactions incomplete. Existing-file Undo requires host-witnessed physical identity and a current postimage; absent or conflicting proof preserves current work with an explicit conflict. Atomic capture requires run evidence on the project volume. `worktreeSafety` refuses destructive restoration/deletion without exclusive writer evidence. Neither path asserts shared-writer atomicity. |
| **Target** | All reconcilable mutations revision-linked |

### 7. Independent Verifier Kernel

| | |
|--|--|
| **Purpose** | Controller-owned oracles independent of agent self-report |
| **Current** | Three-part: honesty gate + kernel decide + pipeline required-verifier demotion |
| **Owner** | Controller + shared completion authority |
| **Sources** | `completionGatePolicy.ts`, `executor/kernel.ts`, `services/requiredVerifierContract.ts`, `services/verifierIdentity.ts`, `evidence/chatRevisionBinding.ts`, `evidence/independentVerifier.ts` (**clean-room**) |
| **Maturity** | **PARTIAL** — bind+recheck + identity + honesty scope **IMPLEMENTED**; IndependentVerifier env **or** high-assurance **profile default** (`benchmark_container`, `babel_research`, and the workspace-manager profile); everyday `safe_repo` still off |
| **Gaps** | Clean-room not default on `safe_repo`; broader promotion held-out incomplete |
| **Target** | Broader profile promotion policy + held-out eval gates |

Diagnostic project tests and independent acceptance inputs have different roles
([ADR-017](../adr/ADR-017-diagnostic-tests-and-execution-evidence.md)). Discovery
alone MUST NOT make a test immutable or grant criterion authority. Explicit
user/host verifier obligations and executable criteria bound at admission retain
input custody. Authorized recognized verification commands MUST have a baseline
execution path before any edit, subject to all normal dispatch and isolation
gates; explicit preview and plan restrictions remain effective. Model observations
MUST preserve trusted simulation and process lifecycle facts. Known zero-pass test
results MUST NOT qualify as passing test evidence. Selected current receipts MUST
survive terminal projection without changing the completion kernel's evidence requirements.

**Chat evidence.** A passing command answers a command requirement. A separate
behavior requirement remains open until it has relevant current support. New
acceptance interpretations retain both obligations, including when a command
appears in a bullet list. Preserve the stored interpretation of older runs.
A supported point assertion may witness its matching input and expected
result. It cannot prove a general implementation. A no-change result for a
repair requires current evidence that the requested work is already satisfied.
Offer an eligible missing check once at a safe boundary. A confirmed non-start
may permit a private check under the original limits. Never substitute another
check for a named requirement or repeat an unresolved effect. Publish the
assessed project response after the completion decision.

A check can itself be the requested foreground operation. For a check-only
contract with a required verifier and no edits, the kernel requires both
verified operation acceptance and current, owner-bound covering proof.
A cached result cannot create another execution. A denied command supplies
neither process evidence nor evidence that the task needed no work.

For fresh point requirements, a supported literal assertion must run in the
registered case against the named import. String, boolean and null observations
are tagged in the point identity. Existing numeric encodings stay stable.
A derived numeric export additionally requires a direct immutable relation
to the witnessed binding in the requested module. Unsupported relations stay
unverified. Edit limits remain in force during checks. A scoped check may use
the closed Node input set only under the original command and permissions.

### 8. Failure Classification and Repair

| | |
|--|--|
| **Purpose** | Typed failures → different recovery budgets |
| **Current** | `TerminalOutcome`, stall/progress/budget kills, QA REJECT loop, benchmark failure classes |
| **Owner** | Controllers + budget policies |
| **Sources** | `schemas/agentContracts.ts`, `budgetKillPolicy.ts`, `stallDetector.ts`, pipeline QA |
| **Maturity** | **PARTIAL** |
| **Gaps** | Not one unified failure capsule taxonomy across surfaces |
| **Target** | Typed `FailureClass` with infra vs implementation budgets |

**Test-first recovery.** Keep the failed observation and its candidate identity.
An eligible assertion may precede a sequence of repairs. Advance only along
confirmed authorized edits with fresh preconditions. Preserve the assertions,
original inputs and unrelated work. A conflicting external change invalidates
the next transition. Distinguish unavailable identity from observed drift.
Recheck the final candidate. Baseline and intermediate evidence remains history.

### 9. Evidence and Replay Protocol

| | |
|--|--|
| **Purpose** | Append-only, versioned, replayable episode |
| **Current** | Chat: `thread_events.json` + `session-events.jsonl` + **`episode-events.jsonl`** dual-write; pipeline: one validated `PipelineEpisodeSink` per primary/manual run alongside the authoritative EvidenceBundle; P04 adds a **shadow** `RuntimeFactV1` contract + pure `TaskProjection` that reads existing stores |
| **Owner** | Evidence managers per surface |
| **Sources** | `sessionEvents.ts`, `threadEventLog.ts`, `evidence/episodeStream.ts`, `evidence.ts`, `executor/contracts.ts`, `runtime/events.ts`, `runtime/projection.ts`, `runtime/legacyEventAdapters.ts` |
| **Maturity** | H6 replay consumers + **runtime controller golden** (`runLiveControllerGoldenEpisode` / `episodeReplay.ts`) **IMPLEMENTED**; Chat/pipeline producers, validation/quarantine, hash-linked resume remain baseline; P04 fact contract + pure projection **IMPLEMENTED as shadow** (existing readers remain authoritative) |
| **Gaps** | Fact stream has no durable admission yet (P05); `TaskProjection` parity is proven on fixtures, not a persisted corpus; Full TUI scrollback product UX residual; EvidenceBundle remains authoritative when episode persistence degrades |
| **Target** | Unified episode consumers and replay across Chat + pipeline |

### 10. Evaluation and Promotion System

| | |
|--|--|
| **Purpose** | Measure harness under model-fixed conditions |
| **Current** | Agent benchmarks, SWE-Pro campaign, false_complete labels |
| **Owner** | Benchmark harness |
| **Sources** | `services/agentBenchmark*.ts`, SWE-Pro scripts |
| **Maturity** | H7 local substrate + offline harness-factor factorial **IMPLEMENTED** (`harnessEval.ts`); same-model Chat/Deep LLM factorial **DEFERRED** ([ADR-013](../adr/ADR-013-h7-model-path-experimental-deferral.md)); production model-path reliability claims remain **UNPROVEN** |
| **Gaps** | Stronger repeated-run / infra methodology |
| **Target** | Model-fixed harness eval + held-out promotion |

### 11. Operator and CLI Experience

| | |
|--|--|
| **Purpose** | Clear modes, statuses, doctor, headless CI |
| **Current** | chat/plan/deep/headless; TerminalOutcome → user status |
| **Owner** | CLI / TUI |
| **Sources** | `cli/*`, `interactive/*`, `doctor.ts` |
| **Maturity** | **IMPLEMENTED** with product complexity |
| **Gaps** | Lite/AgentSession historical naming vs ChatEngine |
| **Target** | Single mode parity narrative (this package) |

---

## 6.4 Controller topology

```text
                    ┌─────────────────────────────────────┐
                    │ Shared executor contracts / kernel  │
                    │ contracts.ts · kernel.ts · services │
                    │ completion.decide · effect classes  │
                    └──────────────────▲──────────────────┘
           ┌───────────────────────────┼───────────────────────────┐
           │                           │                           │
   Chat controller              Plan controller             Deep controller
   ChatEngine                   plan / read-only            V9 pipeline +
   mutation: normal             mutation: read_only         Stage 4 executorLoop
   completion: executor         completion: plan_artifact   mutation: governed
   approval: interactive        approval: handoff           completion: proof_carrying
```

**Deep pipeline (orchestration layer, not the kernel):**

```text
Orchestrator → SWE plan → QA PASS|REJECT → (deep only) runExecutorLoop
                                              → finalize verifier contract
```

Shared infrastructure MUST NOT imply identical controller behavior. Controllers MAY differ in orchestration; they MUST share the executor contract boundary for shared execution semantics (invariants 3–4).

The in-process **runtime coordinator** (`runtime/coordinator.ts`, P03) selects exactly one mode adapter per turn for both CLI and protocol surfaces. It owns dispatch and turn ownership only; completion, verifier authority, mode policy, Prompt OS compilation and evidence remain with their existing owners.

---

## 6.5 Authority matrix

**Model-generated claims are proposals, not authoritative facts.**

| Decision or fact | Authoritative owner | Primary code |
|------------------|---------------------|--------------|
| User intent | Frozen task contract / run options | `taskEnvelope.ts`, CLI |
| Mode selection | Router / controller | `cli/constants.ts`, dispatch |
| Mutation permission | Mode policy + capability policy | `modePolicyFor`, toolExecutor |
| Tool authorization | Capability / policy / profile | sandbox, profiles, env tools |
| Actual file changes | Filesystem / Git evidence | workspaceTransactions, worktreeSafety |
| Verifier authority | Controller-owned verifier contract | completionGatePolicy, requiredVerifierContract |
| Verifier result | Verifier receipt (exit + command identity) | receipts / tool log |
| Workspace identity | Revision-capture service | revisionBoundReceipt (**PROTOTYPE** live), workspace hashes |
| Completion outcome | Shared completion authority + controller gates | `kernel.completion.decide`, honesty gate |
| Rollback outcome | Workspace controller | worktreeSafety |
| Human approval | Durable approval record | chatApproval, approval profiles |
| Cost and tokens | Runtime accounting | budgetKillPolicy, cost ledgers |

---

## 6.6 Normative invariants

The `run --budget` and `exec --budget` flags and `BABEL_TOKEN_BUDGET` configure compiled instruction-stack
capacity through `budgetPolicy.ts` and the resolver/compiler admission path.
Their default is 3,600 instruction tokens. They MUST NOT be compared with the
sum of model input and output tokens across a run. Cumulative usage remains
accounting; existing controller turn, review, repair and configured runtime
limits remain authoritative. A separate cumulative ceiling requires its own
explicit policy and MUST NOT silently borrow the instruction-stack default.
The experimental `goal --budget` is a separate, explicit cumulative model-token
ceiling shared across goal iterations; its existing enforcement is preserved.

Language: **MUST** / **MUST NOT** / **SHOULD** / **MAY** / **OWNS** / **SUPERSEDES**.

| ID | Invariant | Status |
|----|-----------|--------|
| H1 | Plan MUST remain read-only (`mutationPolicy: read_only`). | **IMPLEMENTED** |
| H2 | Plan MUST NOT authorize executor-style `VERIFIED_COMPLETE` as allowed success. | **IMPLEMENTED** (kernel maps/rejects) |
| H3 | Chat, Plan, and Deep MUST use the shared executor contract boundary for shared execution behavior. | **IMPLEMENTED** |
| H4 | Mode-specific controllers MAY retain different orchestration policies. | **IMPLEMENTED** |
| H5 | No model response may independently authorize `VERIFIED_COMPLETE`. | **IMPLEMENTED** (gate + kernel) |
| H6 | Completion MUST be decided by controller-owned deterministic logic. | **IMPLEMENTED** |
| H7 | Verification evidence SHOULD be bound to the workspace revision it evaluated. | **IMPLEMENTED FOR SUPPORTED CHECKS** — Chat binds at verifier capture. Deep records physical workspace measurements before and after each host check. |
| H8 | Stale verification evidence MUST NOT authorize current verified completion once revision binding is enforced. | **IMPLEMENTED FOR SUPPORTED CHECKS** — Chat rechecks evidence at finalization. Deep remeasures the physical workspace after post-run hooks and rejects stale or unavailable proof. |
| H9 | Prompt instructions MUST NOT override tool, mutation, isolation, or completion policy. | **IMPLEMENTED** (enforcement outside prompts) |
| H10 | Tool effects MUST be classified before execution or conservatively treated as high risk. | **IMPLEMENTED** (`classifyToolEffect` default external) |
| H11 | Interrupted non-idempotent effects MUST NOT be retried blindly. | **IMPLEMENTED** (effect ledger) |
| H12 | Actual changed files MUST be derived from filesystem or Git evidence, not solely model reports. | **PARTIAL**–**IMPLEMENTED** on write paths |
| H13 | Governed execution requiring isolation MUST eventually fail closed or require explicit boundary escalation. | **IMPLEMENTED** — `evaluateGovernedIsolation` fail-closes unless Docker active or `BABEL_ALLOW_HOST_FALLBACK` / `BABEL_DOCKER_DISABLE` escalates |
| H14 | Verification authority MUST NOT come solely from agent-authored ad hoc checks. | **IMPLEMENTED** (authoritative allowlist) |
| H15 | Evidence schemas MUST be versioned. | **IMPLEMENTED** (executor event/contract versions) |
| H16 | Architecture-changing runtime modifications MUST update this specification, ADR status where relevant, and conformance tests. | **PROCESS** (this package) |
| H17 | Deprecated or historical execution paths MUST NOT be described as active without current runtime support and tests. | **PROCESS** |
| H18 | Documentation MUST NOT point to nonexistent authority files. | **PROCESS** + drift checker |
| H19 | Each Chat submission MUST own one monotonic continuation latch bound to its existing run, turn and submission generation. Only the first owner-matching terminal request wins; session startup and late successful work MUST NOT reset it. | **IMPLEMENTED** (`runtime/run-control.ts`) |
| H20 | New Chat tool effects and native provider requests MUST recheck that captured latch at the physical start, after suspending preparation/approval/persistence, including each retry and compaction request. Already-started work MUST retain its original settlement/accounting owner. | **IMPLEMENTED** (Chat executor, compatible/DeepSeek transports and compaction); other controllers retain their existing cancellation contracts |
| H21 | Only typed host results may request a parent stop. Tool prose and child completion MUST NOT grant parent continuation or verified completion. A stopped submission MUST use the existing finalizer and completion evaluator without further model synthesis. | **IMPLEMENTED** (Chat) |

### Submission continuation ownership

`RunControl` owns whether a Chat submission may start more work. It does not
grant tool permissions, replace durable admission ownership, or decide task
correctness. `runId` and `turnId` come from the existing engine/thread and turn;
`generation` is the existing submission generation. Replacement stops the old
control before publishing the new generation. No reset operation exists.

Preparation, approval and durable dispatch intent precede the final synchronous
check-and-start boundary. `TOOL_NOT_STARTED` requires a proposal with no durable
start. A durable start intent remains in history; the host dispatcher may settle
it as cancelled when its matching owner/operation callback never ran. An
unresolved physical effect stays unknown. Already-started operations
may settle after stop, with late usage charged to their captured original owner.
They cannot reopen the latch or write a replacement submission's results.

Rendered observations remain presentation. Host-only `StopRequest` values carry
terminal intent through action/batch results. Local prerequisite denials remain
local unless existing policy explicitly requests a terminal stop. A completed
latch means dispatch ended; the existing completion gate and executor kernel
still determine whether any success claim is justified.

---

## 6.7 Terminal outcomes

### Implemented (`TerminalOutcome` in `agentContracts.ts`)

| Outcome | Propose | Authorize | Mutation | Evidence |
|---------|---------|-----------|----------|----------|
| `VERIFIED_COMPLETE` | Model / controller request | Kernel + honesty + proof + owned criterion evaluation | Yes (execute) | Current frozen acceptance head and trusted evidence for every required criterion, plus coarse verifier/write gates |
| `UNVERIFIED_PATCH` | Default done / downgrade | Kernel | Yes | Done without green authoritative verifier |
| `BLOCKED_EXTERNAL` | Controllers | Controllers | Possible prior | Env/toolchain |
| `BLOCKED_POLICY` | Gates/critic/stall | Controllers | Possible prior | Policy kill |
| `BUDGET_EXHAUSTED` | Budget controller | Budget controller | Possible prior | Budget |
| `CANCELLED` | User | Runtime | Possible prior | Cancel |
| `INFRA_FAILURE` | Runtime | Runtime | Possible prior | Provider/infra |
| `AGENT_FAILURE` | Runtime | Runtime | Possible prior | Crash/unrecoverable |

Plan terminal (kernel): `PLAN_COMPLETE` — **IMPLEMENTED** for plan mode; not an execute verified completion.

### Planned / not fully first-class product terminals

| Outcome | Status |
|---------|--------|
| `NO_CHANGE_REQUIRED` | **IMPLEMENTED** on the Chat terminal-outcome path; cross-surface parity remains H3 work |
| `INVALID_TASK` | **IMPLEMENTED** on the Chat terminal-outcome path; cross-surface parity remains H3 work |
| `NEEDS_HUMAN_DECISION` | **IMPLEMENTED** on the Chat terminal-outcome path; approvals and governed-pipeline parity remain H3 work |

Do not claim cross-surface support beyond the Chat path until the H3 parity exit gates are met.

---

## 6.8 Verifier architecture

### Current three-part reality (do not collapse)

1. **Chat completion honesty gate** — mid-loop refuse/continue/block (`completionGatePolicy.ts`).
2. **Shared kernel decision** — accept/downgrade `VERIFIED_COMPLETE` (`kernel.ts` `decideCompletion`). Coarse honesty and proof alone cannot certify completion: the kernel also requires the current frozen acceptance contract and a private criterion context tied to the live engine run and physical project. Missing or unsupported evidence downgrades to `UNVERIFIED_PATCH`.
3. **Pipeline required-verifier demotion** — `requiredVerifierContract.ts` reconciles the required plan against the execution log.

### Deep required checks

Deep evaluates the latest attempt for each exact argument vector against the live
executor log. The host must observe that command running from the physical project
root and settling normally. A later successful discovery run cannot clear an
unresolved failure for a named file. The verifier summary and completion decision
use the same physical measurement, including dirty and untracked inputs. Deep
checks again after hooks, trace settlement and memory extraction. A missing,
incomplete or changed measurement prevents verified completion and leaves the
worktree intact.

Required tests need a supported runner report with a positive executed count.
Node file-only passes, empty runs, skipped-only runs and syntax checks under
`npm test` are insufficient. An explicitly requested typecheck can succeed
without test counts. Package scripts must resolve to a supported runner for a
test report to count. These checks establish runner evidence for a measured
workspace. They cannot prove the quality of test assertions or detect transient
edits restored between measurements. Runners without trusted invocation data
and workspaces outside the physical reader's limits remain unverified.

### Also present

| Piece | Maturity |
|-------|----------|
| Structured verifier parse (`parseStructuredVerifierCommand`) | **IMPLEMENTED** |
| R9 dependency integrity hash | **IMPLEMENTED** (detect + escalate) |
| Chat revision-bound receipts (`chatRevisionBinding` + finalize recheck) | **IMPLEMENTED** |
| Chat evidence graph on proof (`evaluateEvidenceSync`) | **IMPLEMENTED** |
| Owned criterion context at the shared kernel (`criterionCompletion.ts`) | **IMPLEMENTED FOR SUPPORTED CHAT EVIDENCE** — before requesting verified completion, Chat refreshes its private graph through `publishCriterionEvidenceFromChatExecution`, using the current frozen contract, run, physical project, candidate revision, compliant proof and executed verifier receipts. Missing, stale or unsupported criterion evidence remains fail-closed. This wiring does not establish qualification for every criterion kind or execution path. |
| Owned literal-file oracle | **UNACCEPTED PROTOTYPE** — the Node path-based reader has reproduced parent/ABA privacy races and must not be connected to trusted verification. A Windows handle-rooted replacement is under qualification. Neither result is criterion authority. Binding, frozen interpreter/definition closure, governed dispatch and durable publication remain incomplete; see [remaining work](../roadmaps/DESKTOP-REMAINING-WORK.md). |
| Structural verifier identity + directional coverage | **IMPLEMENTED** (pipeline + Chat honesty via `verifierIdentity.ts`) |
| Multi-verifier collection coverage matching | **IMPLEMENTED** (`areAllRequiredVerifiersSatisfied` in `completionGatePolicy.ts`) |
| Chat honesty required-command scope | **IMPLEMENTED** (`verifier_scope` when full required / targeted actual) |
| `IndependentVerifier` clean-room | **OPT-IN** — `BABEL_INDEPENDENT_VERIFIER=1`; default Chat path unchanged |
| Default IndependentVerifier on Chat finalize | **OFF** (hot path must not tree-copy) |

### Target

Held-out / clean-room promotion verification by default for high-assurance profiles, model-fixed harness evaluation, adversarial no-op suites.

---

## 6.9 Isolation architecture

| Mechanism | Behavior | Maturity |
|-----------|----------|----------|
| Execution profiles | `safe_repo` (Docker preferred), `dev_local` (host), etc. | **IMPLEMENTED** |
| Docker | `--network none`, cap-drop, project mount | **IMPLEMENTED** when active |
| Host spawn | Allowlist + operator rules + `getSafeEnv()` | **IMPLEMENTED** |
| Host fallback | When Docker/image unavailable | **Fail-closed by default** for `dockerSandbox` profiles |
| Explicit host escalation | `BABEL_ALLOW_HOST_FALLBACK=1` or `BABEL_DOCKER_DISABLE=true` | **IMPLEMENTED** (H13) |
| Fail-closed governed isolation | Block or escalate | **IMPLEMENTED** (H13) |

Host execution without escalation remains allowed for profiles with `dockerSandbox: false` (e.g. `dev_local`).

---

## 6.10 Evidence architecture

### Current streams

| Stream | Surface | Owner |
|--------|---------|-------|
| `thread_events.json` | Chat | threadEventLog |
| `session-events.jsonl` | Chat | sessionEvents |
| `episode-events.jsonl` | Chat + pipeline | `episodeStream`, `PipelineEpisodeSink` |
| Corrupt stream quarantine | Chat + pipeline | typed episode loader |
| EvidenceBundle JSON files | Pipeline (authoritative) | evidence.ts |
| Effect ledger | Mutations | effectLedger |
| Benchmark reports | Eval | agent benchmark |

### Producer relationship (unified episode — Chat + pipeline live)

```text
SessionDescriptor
  → CanonicalExecutorEvent[] (seq + schemaVersion)  // episode-events.jsonl on Chat + pipeline
       tool / mutation / verifier / completion / recovery
  → workspace revision identity
  → artifact refs + cost records
```

`CanonicalExecutorEvent` type and validated append-only `episode-events.jsonl` producers are implemented as a core slice. The overall Evidence and Replay Protocol remains **PARTIAL**: pipeline episode persistence is supplemental to EvidenceBundle, fails closed at load/quarantine boundaries, and reports `active`/`degraded` status without changing terminal outcomes; consumer/TUI replay and release-gate verification remain follow-ups.
---

## 6.11 Change protocol

Changes to any of the following MUST trigger architecture review and updates to this spec, ADR notes if decision changes, source map, conformance tests, and golden fixtures when externally observable:

- `executor/kernel.ts`, `executor/contracts.ts`
- completion gate policy
- mode policies / controller routing
- tool aliases or effect classification
- sandbox backend selection
- verifier authority
- revision identity
- terminal outcomes
- canonical event schemas
- evidence persistence
- rollback semantics

---

## 6.12 Known gaps and canonical hardening sequence

The subsystem maturity tables above remain the normative statement of current gaps. Implementation priority, dependencies, research reconciliation, and measurable exit gates live in the subordinate [Harness Hardening Roadmap v1](./HARNESS_HARDENING_ROADMAP_V1.md).

Current post-foundation priorities are:

1. context integrity and durable compaction;
2. a policy-bound, crash-recoverable live-session substrate;
3. universal task/outcome contracts, transactional effects, and verifier promotion;
4. replay consumers and an actual runtime-generated golden episode; and
5. model-fixed, adversarial promotion evaluation.

Do not create a second active implementation backlog for these gaps.

---

## Source map (normative navigation)

| Priority | Path |
|----------|------|
| 1 | `babel-cli/src/agent/chatEngine.ts` |
| 2 | `babel-cli/src/agent/completionGatePolicy.ts` |
| 3 | `babel-cli/src/evidence/chatRevisionBinding.ts` |
| 4 | `babel-cli/src/executor/kernel.ts` |
| 5 | `babel-cli/src/executor/contracts.ts` |
| 6 | `babel-cli/src/runtime/coordinator.ts` / `runtime/contracts.ts` / `runtime/adapters/{chat,plan,deep}.ts` |
| 7 | `babel-cli/src/runtime/events.ts` / `runtime/projection.ts` / `runtime/legacyEventAdapters.ts` |
| 8 | `babel-cli/src/interactive/execution/chatCore.ts` |
| 9 | `babel-cli/src/agent/chatEngineObservability.ts` |
| 10 | `babel-cli/src/pipeline.ts` |
| 11 | `babel-cli/src/pipeline/executorLoop.ts` |
| 12 | `babel-cli/src/sandbox.ts` |
| 13 | `babel-cli/src/config/executionProfiles.ts` |
| 14 | `babel-cli/src/services/worktreeSafety.ts` |
| 15 | `babel-cli/src/services/requiredVerifierContract.ts` / `verifierIdentity.ts` / `evidence/episodeStream.ts` / `evidence/independentVerifier.ts` |
| 16 | `babel-cli/src/schemas/agentContracts.ts` |
| 17 | `babel-cli/src/config/chatEngineLimits.ts` |
| 18 | `babel-cli/src/runtime/run-control.ts` / `agent/chat-engine-stop-admission.test.ts` |

---

## Document control

- **SUPERSEDES**: prior informal “primary harness” claims in overview/mode docs.
- **Version**: `harness-v1` — increment only with ADR + conformance updates.
- **last_verified**: 2026-09-18 against live `babel-cli` sources (runtime coordinator extraction P03; shadow `RuntimeFactV1` contract + pure `TaskProjection` P04; verifier authority/completion hardening, validated Chat + pipeline episode producers, quarantine/resume, offline integration boundary, and release-gate caveats).

## CLI and provider selection contract (2026-10-30 amendment)

The normative coherence amendment in [ADR-012](../adr/ADR-012-canonical-harness-architecture-v1.md#approved-cliprovider-coherence-amendment-2026-10-30)
applies to all entry points. Work/Plan/thorough review preserve Chat/Plan/Deep
controller identities. A fresh profile has no cloud route. The private settings
resolver owns explicit connections, exact model IDs and provenance; ProviderEngine
owns construction. Protocol owners are `runners/protocol/openai-chat-completions.ts`
and `runners/protocol/native-messages.ts`. Native adapters cannot grant tool or
completion authority. Saved auto-apply enables only the transition between separate
planning and implementation stages; it cannot override permissions or stale scope.

## Execution and delivery contract (2026-12-12 amendment)

| ID | Requirement | Primary implementation and checks |
|----|-------------|-----------------------------------|
| H23 | An unfamiliar CLI or Desktop workspace MUST receive a physical-identity-bound execution grant. Revocation and identity changes MUST prevent the next process start, including after asynchronous preparation. Inspection alone MUST NOT create a grant. Task-bound local execution grants MUST expire on invocation settlement; inherited asynchronous callbacks MUST NOT retain them. | `config/workspaceTrust.ts`, `sandbox.ts`, `workspaceTrust.test.ts`, `trustedLocalCode.test.ts`, native project authority |
| H24 | Routing MUST NOT erase an exact user-authorized foreground operation or an admitted behavioral verification obligation. Operations MUST still satisfy frozen task constraints, mode, execution policy, workspace trust, budget and cancellation. Verification-only tasks may run scoped local checks and create verification assets; they MUST NOT overwrite pre-existing files or gain arbitrary-code authority. Exact check-only requests MUST retain exact command scope in Chat and Deep. | `requestedLocalExecution.ts`, `verificationTask.ts`, `verificationAssetScope.ts`, `chatReadOnly.ts`, task admission and action dispatch |
| H25 | Ready for review and Behavior verified MUST be independent, host-derived facts. A passing command MUST NOT certify a broader feature. Late completion checks MUST settle before authoritative terminal publication. Historical facts MUST NOT become current proof on resume. | `executor/deliveryStatus.ts`, `pipeline/finalCompletion.ts`, `services/completionVerification.ts`, `completionDelivery.integration.test.ts` |
| H26 | Native and text tool observations MUST retain bounded continuation instructions and process origin. Completed process or model prose MUST NOT impersonate a host launch failure or stop request. | `chatArtifactContinuationParity.test.ts`, `implementorEvidence.test.ts`, `controllerEvidenceIsolation.test.ts` |
| H27 | Separate accepted responses MUST have distinct execution identities. Unknown effects remain unresolved across restart; only documented equivalent defaults may share reconciliation identity. | `chatRepeatedSubmissionIdentity.test.ts`, `sessionEventCausality.test.ts` |

Execution trust is an additional boundary, not a replacement for isolation or
authorization. It is scoped to the physical project, stored outside project
content, shared by CLI and Desktop, and checked again immediately before launch.
Trusted embeddings that do not enter the CLI trust scope retain responsibility
for establishing their host boundary. Host Git and search helpers are pinned
outside task-controlled roots; Git callbacks and ripgrep configuration cannot
turn inspection into project-code execution.

Review readiness means a current changed candidate is available for review with
no known failed required check, unresolved effect or integrity error. It grants no
merge permission and does not assert that every requested behavior is correct.
Behavior verification additionally requires the authoritative verified outcome
and current relevant inputs. CLI text, structured results, Desktop and resumed
sessions consume these same facts. Missing metadata establishes neither fact.

Automatic checks after individual edits are removed: models may complete coherent
multi-file changes before requesting a check. Explicit checks and the final
verification gates remain effective. Unavailable physical identity must produce a
specific diagnostic; it must not be relabeled as observed workspace drift.

Verification asset custody requires an authentic host creation receipt and a
committed mutation. Output validation must preserve this private receipt without
accepting lookalike model or subprocess metadata. Correction requires the same
physical file and unchanged bytes, retains the previous inode, and exclusively
creates the replacement. A live continuation may transfer custody only within the
same accepted contract and physical root, while the previous submission remains
retired. Cold-resume custody must not be invented from current dirty files.

A fulfilled verification-approval condition MUST be bound to the latest pending
structured decision, selected user option, task, contract, project root,
original sources and exact restriction projection. The accepted input and
canonical journal own that binding. Reopening MUST validate it again; cached
runtime projections MUST NOT independently grant permission. All unrelated
prohibitions, mode limits and explicit command scopes remain effective.

Undo must not follow a substituted symlink or overwrite a later user edit. Stable
pre/post images and physical entry witnesses govern existing-file restoration;
missing witnesses require retained evidence and a reported conflict. Safe
restoration stages bytes privately and publishes exclusively while retaining the
captured prior inode. Creation removal retains its captured inode as well. A
current observed target entry always wins over a conflicting restoration. These
rules do not establish filesystem metadata or native-platform behavior beyond
the executed qualification controls.
