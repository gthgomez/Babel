# Review-evidence markers and local gates

How independent review evidence reaches the trusted-control-plane audit, and
the local checks that keep pushes green.

## Markers

The `trusted-control-plane` audit validates owner-authenticated V3 review
markers for protected changes. Routine review evidence is advisory.
Posting a marker does **not** start, cancel, or rerun any
workflow: the audit is intentionally not subscribed to comments, so an
owner comment cannot restart privileged jobs. The audit reads markers on its
next lifecycle run: `pull_request_target` events `opened`, `synchronize`,
`reopened`, `ready_for_review`, `converted_to_draft`, `labeled` or
`unlabeled`, or the `workflow_run` listener when a **successful**
`Public Release Gate` `pull_request` run completes (`conclusion == 'success'`;
failed or cancelled product runs do not resume it). To obtain a fresh audit
after posting evidence, use one of those
events (for example, push the remediation commit); do not promise or retry a
comment-triggered rerun. Marker bodies start with one of:

- `<!-- babel-controller-independent-review-v3 -->` — human independent review
- `<!-- babel-controller-ai-reviews-v2 -->` — independent AI review

Post via the helper, which writes the marker, reviewer identity, exact
reviewed head, verdict, summary, and findings:

```powershell
pwsh tools/post-ai-review.ps1 -PR <n> -HeadSha <full-40-hex> `
  -Verdict APPROVE|CHANGES_REQUESTED -Reviewer "<identity>" `
  -Summary "<paragraph>" [-FindingsFile <markdown-file>]
```

Evidence binds to the head it names; after remediation commits, post the
remediation mapping for the new head. The `trusted-control-plane` workflow calls
`scripts/trusted-merge-gate.ps1`, which materializes the trusted-base gate
components and invokes `scripts/agent-pr-gate.ps1`. Its
default invocation takes one current snapshot and reports pending checks.
`-CheckWaitSeconds <0..1800>` explicitly requests a bounded wait with backoff;
cheap review and identity blockers are checked first. The `workflow_run`
listener resumes the trusted audit only after a successful Public Release Gate
`pull_request` run; failed or cancelled runs do not. Marker comments provide
review evidence and do not restart product checks.

## Required CI scope

`typecheck.yml` uses `tools/ci-merge-lane.mjs` to pick documentation, ordinary
integration or comprehensive coverage. The exact base classifier and its risk
policy can raise the candidate's coverage requirements. Missing trusted inputs
require comprehensive qualification.

Opening or updating a draft starts focused feedback. Marking it ready runs the
qualification for that scope. Converting it back to draft cancels superseded
qualification. Label changes refresh the trusted metadata audit only. A newer
eligible run invalidates an older success for the same head until it completes.

## Local execution vs planning preflight

`scripts/agent-preflight.ps1` emits readiness JSON (auth, branch, worktree). It
does **not** verify policy-manifest drift, committed `AGENTS.md` interactive
budget, or push-candidate scans. Those are execution checks.

Before committing policy paths, run (or rely on an installed pre-commit hook):

```bash
node tools/validate-push-candidates.mjs --staged-manifest
```

Staged/committed checks measure the **single repository-root `AGENTS.md` body**
(UTF-16 code units after Node UTF-8 decode). They do not replace
`chatStackCompile` canonical LF/CRLF admission when instruction text changes.

Before push, run the read-only helper (configured hook ownership label, cheap
checks, then ls-remote frontier for the **current branch**). `--candidate`
must equal current `HEAD`; frontier runs before success:

```bash
node tools/verify-changed-publication-surface.mjs --candidate "$(git rev-parse HEAD)"
```

Full push validation (manifest per candidate, gitleaks, public-content) remains the
real execution stage:

```bash
node tools/validate-push-candidates.mjs origin < push-records.txt
```

**Hook activation:** Babel hooks live in `.githooks/` (pre-commit runs
`--staged-manifest` then leak scans). They run only when a host actually
invokes that path on commit/push. The helper reports configured
`core.hooksPath` as `repo:.githooks`, `host-managed`, or `unset`, always with
`hook_execution=unverified` — presence of files or config does not prove the
publisher runs them. Do **not** replace or chain-swap a host-managed hook
dispatcher; run the explicit CLI validators above when execution is unverified.
Never print host-specific absolute paths in public output.

The tracked POSIX entrypoints are executable. The installer checks that property
and preserves an existing dispatcher; Windows activation remains unverified.
Executable bits and `hooksPath` are prerequisites, not proof that checks ran.
Record the actual hook output or execute the explicit validators before publication.

## Pre-push hook

Install with `pwsh tools/install-hooks.ps1` (or
`git config core.hooksPath .githooks`). The pre-push hook requires both Node.js
and PowerShell and fails closed if either is unavailable. It validates the
exact committed candidates being pushed against the content policy and
policy-integrity manifest, then requires gitleaks. Every candidate's cheap path
and manifest checks run before expensive scanning. The validator uses the actual
pushed ref records and an authenticated destination advertisement; corrections
can supersede older CI. Merge still requires the current candidate's results.

Committed blobs are materialized without checkout filters or candidate code;
symlinks are inspected as target text. A push-owned in-memory cache reuses
file-local content decisions bound to bytes, path, validator, policy and UTC
date. Links, titles and other tree-wide rules are checked for every snapshot.
No persistent PASS file is trusted. Stage timing, heartbeats, exit status and
bounded rule/path-digest diagnostics make progress observable without exposing
rejected source. The hook never regenerates tracked files.
