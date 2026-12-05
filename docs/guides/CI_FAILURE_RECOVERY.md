# Diagnose a Babel CI failure

1. Find the current head and its actual required check: `gh pr view <number> --json headRefOid,mergeStateStatus` and `gh pr checks <number> --required`.
2. Inspect the failed job or missing result in the linked GitHub Actions run. In an authenticated checkout, `gh run view <run-id> --log-failed` shows the failed steps. Look at the failing validation job, not just the **Babel CI** summary.
3. Run that step's command at the same commit and on the affected OS. Reproduce or verify the failure before changing code; fix the smallest cause and run adjacent checks.
4. Push the repair normally and verify the new head. Rerun an existing attempt only for a clearly transient setup failure, not a product failure. An old green result cannot qualify a newer head.

Keep private details and downloaded logs outside the public checkout. After merge, check the push workflow on the actual merge commit.
