<!--
status: ACTIVE
last_verified: 2026-10-16
-->
# Babel PR Review

Technical reference for review evidence. Contributor review/merge policy is owned
only by [AGENTS.md](../AGENTS.md#delivery). This file adds no
startup checklist or authorization. The optional command surface is documented in
[the review skill](../.agents/skills/babel-pr-review/SKILL.md).

## GitHub enforcement

Use [Git operations](guides/AGENT_GIT_OPERATIONS.md) for repository delivery. GitHub's effective rules and required checks decide whether a PR can merge. Review evidence is advisory unless GitHub or an applicable change-specific instruction requires it. Babel's product review service does not authorize repository merges.

For independent engineering review, give a fresh read-only reviewer the objective, exact base and head, complete diff, relevant source, tests and factual validation evidence. Record coverage, findings, limits and verdict. Resolve supported defects and refresh affected review after repairs. If authorized, attribute any relayed findings clearly. Preserve separate account and approval requirements wherever they apply.

## Optional product review

Babel's existing review tooling remains available for test and review orchestration. Its provenance, evidence, and isolation checks still apply to its own claims; none is a routine repository delivery prerequisite.

## Finding evidence and revision history

Structured findings drive the returned review, including cached results. A valid
path and line establish `LOCATION_VALID`, not a real bug. For nonempty findings the
controller launches a separate read-only process with a fresh snapshot and no prior
conversation to try to falsify the claims. Its exact finding set, provider/model
observations, completion, and source excerpts are checked before a claim becomes
`SOURCE_SUPPORTED` or `SOURCE_REFUTED`. These are source assessments, not execution
proof. The worker cannot build or run tests; `REPRODUCED` requires separately
obtained actual execution evidence. An inconclusive or mislocated serious claim
remains visible and blocking. Refuting findings alone does not turn a previous
BLOCK or uncertain review into approval; a fresh complete review is required.
On the next review invocation, a cached BLOCK with no actionable blockers is
retained as evidence but bypassed for reuse so that fresh review can run.

The extra process runs only for findings, sequentially after the initial review.
Its calls, failures, usage, and source assessments remain in private artifacts and
are included in review summaries. No live benchmark result is implied by the
deterministic tests of this integration.

Private revision history separates immutable observation IDs from defect identity.
Fingerprint version 2 preserves path case and uses symbol, defect class, and behavior
when supplied; otherwise only matching normalized claims are linked. Different
wording is not automatically the same defect. Legacy fingerprints remain legacy
observations and are not silently remapped. Changed trusted source invalidates old
review caches. Missing findings on a revision mean `not_observed`, never `fixed`.

The host-side `tools/babel-pr-adjudicate.mts` records may add optional
`defect_lifecycle` metadata:
`state` (`fixed`, `not_reproduced`, `pre_existing`, or `dismissed`), a `reason`,
`dependency_paths`, and optional `supersedes_defect_id`. These remain explicitly
`operator_recorded_not_independently_verified`, with their evidence references.
Labels appended after a review bind to recorded observation/head pairs and keep
their original revision. Legacy observations without those bindings are not
assigned an invented revision. Dependency comparisons use the disposition's
revision; replaying its label cannot clear a reopening.
Dependency changes reopen dispositions and preserve their reasons; unavailable
comparison evidence cannot preserve them as current. Supersession links do not
erase observations or merge distinct bugs. History is advisory and grants no
merge authority.

The private history additions are a risky format extension for strict older
readers. On rollback, preserve and archive the active history before starting a
new timeline under the restored source; do not rewrite old observations or
reuse newer cached review evidence.

## Benchmark and CI limits

Reviewer benchmark input is an allowlist of content-derived opaque ID, files,
candidate diff, and scope. Names, categories, difficulty, splits, answer keys,
and future evaluator fields stay evaluator-only. Reviewer failures are failures,
not clean approvals. The ten deterministic fixtures exercise wiring; they do not
establish production precision, recall, or parity with another review product.
Unlabeled real defects remain unknown until evidence supports an adjudication.
