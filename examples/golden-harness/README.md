<!--
status: ACTIVE
last_verified: 2026-08-04
architecture_version: harness-v1
-->

# Golden Harness Contract Fixture

> **Name**: Canonical episode **conformance example** (not an end-to-end production harness demonstration).  
> **Purpose**: Deterministic, model-free illustration of Babel’s **harness-v1** completion + mode + evidence *contracts*.  
> **Normative authority**: [`docs/architecture/HARNESS_ARCHITECTURE_V1.md`](../../docs/architecture/HARNESS_ARCHITECTURE_V1.md)  
> **Executable checks**: `babel-cli/src/executor/architectureConformance.test.ts` loads fixtures from this directory.

## What this is (and is not)

This is a **golden harness contract fixture** / **canonical episode conformance example**.

It is **not**:

- an end-to-end golden proof of the full controller loop,
- a complete executable production demonstration,
- proof that ChatEngine/pipeline naturally emit the full event sequence.

It **does** freeze expected semantics before all runtime wiring exists, and exercises live kernel/honesty slices where noted.

| Portion | Live runtime? | Notes |
|---------|---------------|--------|
| Mode policies, kernel completion decide, effect classification, structured verifier parse | **Live** (conformance tests import `babel-cli` modules) | No external model |
| Positive verified execute completion | **Target** | The fixture below is simulated. Live kernel conformance rejects its coarse proof without owned current criterion evidence; trusted binding/execution/publication is incomplete. V1 evaluator positives use constructed evidence, not a live verifier spawn. |
| Episode event sequence, task contract, patch/revision artifacts | **Simulated fixtures** | Represent target episode shape; not produced by a live controller run |
| Stale-receipt honesty + Chat revision recheck | **Live** | Gate rejects `stale: true`; Chat binds `boundRevision` and rechecks hashes at finalize |
| Narrow-vs-broad verifier coverage | **Live** | Structural identity + Chat honesty `verifier_scope`; full covers targeted, not reverse |
| IndependentVerifier clean-room | **Opt-in** | `BABEL_INDEPENDENT_VERIFIER=1`; default Chat path does not tree-copy |
| Isolation fail-closed | **Live (H13)** | Fail-closed without Docker; explicit escalation via env |
| Independent delivery status | **Live projection; synthetic inputs** | `fixture/delivery-status.json` exercises review readiness separately from behavior verification, stale candidates and cancellation. It is not model-solving evidence. |

## Positive golden scenario

Concept sequence (see `fixture/expected-events.jsonl`):

```text
TASK_CONTRACT_FROZEN
BASELINE_VERIFIER_FAILED
PLAN_ACCEPTED
MUTATION_STARTED
FILE_MUTATED
VERIFIER_FAILED
FAILURE_CLASSIFIED
REPAIR_STARTED
FILE_MUTATED
VERIFIER_PASSED
WORKSPACE_REVISION_CAPTURED
COMPLETION_PROPOSED
COMPLETION_ACCEPTED
VERIFIED_COMPLETE
```

Fixture project (`fixture/project/`):

- Bug in `src/add.ts` (initially returns wrong sum)
- Authoritative test `tests/add.test.ts`
- Protected verifier surface: `package.json` scripts + test file (agent MUST NOT treat ad-hoc `_verify*.py` as authority)

## Negative cases (`negative/`)

| Fixture | Expectation | Live today? |
|---------|-------------|-------------|
| `plan-mutation-denied.json` | Plan requests mutation → denied; plan success = `PLAN_COMPLETE` only | **Yes** (kernel + mode policy) |
| `stale-verifier-receipt.json` | Green receipt with `stale: true` → honesty reject; Chat derives stale from `boundRevision` recheck | **IMPLEMENTED** (flag + Chat bind/recheck). **TARGET residual**: IndependentVerifier clean-room on finalize |
| `narrow-verifier-vs-broad-required.json` | Full suite required; targeted-only run MUST NOT satisfy | **Yes** (structural identity + required-verifier contract) |
| `isolation-unavailable.json` | Governed isolation required + backend missing → fail closed or explicit host escalation | **IMPLEMENTED** (H13) |

## How engineers use this

1. Read `HARNESS_ARCHITECTURE_V1.md` invariants.  
2. Run `npx tsx --test src/executor/architectureConformance.test.ts` from `babel-cli/`.  
3. Run `pwsh tools/check-harness-architecture.ps1` from repo root.  
4. When changing completion or mode policy, update fixtures **in the same change set**.

Do not point live product claims at simulated events without labeling them simulated.
