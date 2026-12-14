<!-- License: Apache-2.0 — see LICENSE -->

# Babel Agent Git Operations

[AGENTS.md](../../AGENTS.md) defines contributor expectations. GitHub enforces the live branch rules. This reference does not grant permission.

## Fresh checkout

Use a clean clone or isolated worktree with ordinary GitHub write access. Verify the remote, task branch, and available tools. Use the host's authorized credential setup; no owner session, repository-specific helper, or private policy file is required.

```sh
gh auth status --hostname github.com
git fetch origin
git remote get-url origin
git status --short
git switch -c codex/my-change origin/main
```

For a PR already in progress, use `gh pr checkout <number>` in an isolated checkout instead of creating a duplicate. Auth and read checks do not prove that a branch
push or PR creation is permitted. Use the first authorized operation to verify write access. The optional `scripts/agent-preflight.ps1` diagnostic only reads Git and GitHub state.

## Publish and merge

1. Run focused product checks. Scan the intended public changes with `pwsh tools/check-public-content-policy.ps1 -RepoRoot .` and `pwsh tools/run-public-secret-scan.ps1 -RepoRoot . -Strict -RequireExternalScanner` using the [publicly pinned Gitleaks version](../../tools/security/policy.json). Keep any local hook installation optional; neither private inputs nor an owner-only scan should be needed.
2. Inspect staged paths, commit the coherent change, and make a normal `git push -u origin <branch>`. Open the PR with `gh pr create --base main`, or update the existing PR. Don't publish incomplete scratch work, secrets, internal transcripts, or personal paths.
3. Read `gh pr checks <number> --required` and `gh pr view <number> --json headRefOid,mergeStateStatus,reviewDecision`. Resolve substantive findings. For a stale branch, fetch then merge `origin/main` into your task branch, push normally, and qualify the new head. Leave unrelated work intact.
4. When eligible, use `gh pr merge <number> --merge --match-head-commit <checked-head-sha>`. GitHub authorizes the operation and applies its live rules. Record the resulting merge SHA. Check the post-merge run on that SHA using `gh run list --branch main --commit <merge-sha>`.

If push outcome is ambiguous, query the
remote branch first. On unexpected divergence, classify ownership and do not automatically rebase, amend, force-push,
or merge. Preserve existing work. See [CI failure recovery](./CI_FAILURE_RECOVERY.md) for a failed required check.

## Handoff

Record repository/branch, `headSha`, `baseSha`, `prNumber`, checks and outcomes, `publication` result, `blocker`, and `nextAction`. Distinguish observed merge from verified `main` and local tests from hosted checks. Keep private operational records out of the public repository.

## Resource-aware iteration

Apply [AGENTS.md](../../AGENTS.md) on the machine running the tools. Inspect available physical memory and effective CPU capacity, including container/VM/job and parent limits; retain reserve for the coordinator, OS, background work, and uncertainty. Swap is not spare capacity. Use recent observed peak incremental costs from comparable required runs, including child processes and nested pools. Account for pending reservations and expected growth without subtracting usage already reflected in available memory twice. Unknown expensive work starts with one conservative useful run, not an extra benchmark.

Hosted reasoning slots, model context/spend, and local process RAM/CPU/I/O are different budgets. More RAM can permit more memory-heavy jobs when CPU/I/O also fit; it cannot raise a hard runtime agent ceiling. Allow independent light reads or hosted reviews alongside heavy jobs when their own budgets fit. Coordinate heavy admissions across agents; an agent slot does not grant an unbudgeted build slot. Queue CPU-heavy validators under sustained pressure even on a RAM-rich host. Re-sample cheaply before new heavy admissions and after completions; back off on shrinking headroom, new swap/OOM events, or slower comparable work. Preserve unrelated processes and keep increased concurrency only when it improves correct end-to-end delivery.

Read batches bound repository/path scope, total command count, in-flight concurrency, and output size. Reuse comparable batch bounds; label and inspect every result and failure before dependent follow-ups. Keep consistency-sensitive reads outside mutations. Shared Git mutations stay serialized with separate observation boundaries, regardless of hardware.

Follow the [delivery rules](../../AGENTS.md#delivery) for evidence reuse. A failed check blocks eligibility until resolved. Continue independent work while CI runs or a repair is pending. Freeze source before final scans, reuse packaging's required build, deduplicate completed failure logs, and qualify shared repairs before propagation. Keep evidence outside public Git; prioritize the work that unblocks the next delivery. These portable instructions are maintained in Babel and workspace-root; either repository must remain usable without the other checkout. Never commit a device's resource snapshot or machine-specific paths as policy.
