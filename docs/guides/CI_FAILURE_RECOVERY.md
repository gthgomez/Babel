# Diagnose a Babel CI failure

1. Find the current head and its actual required check: `gh pr view <number> --json headRefOid,mergeStateStatus` and `gh pr checks <number> --required`.
2. Inspect the failed job or missing result in the linked GitHub Actions run. In an authenticated checkout, `gh run view <run-id> --log-failed` shows the failed steps. Look at the failing validation job, not just the **Babel CI** summary.
3. Reproduce the step at that commit on the affected OS when available. Otherwise verify the failure from the job evidence and use portable controls to isolate the cause. Fix the smallest supported cause and run adjacent checks. The affected platform remains unqualified until its actual required check passes.
4. Push the repair normally and verify the new head. Rerun an existing attempt only for a clearly transient setup failure, not a product failure. An old green result cannot qualify a newer head.

Keep private details and downloaded logs outside the public checkout. After merge, check the push workflow on the actual merge commit.

After cancellation or a new push, run `node tools/ci-failure.mjs --repo OWNER/REPO --history RUN_ID,NEXT_RUN_ID` outside the workflow. Supply the run IDs to compare. The report retrieves every attempt of those runs and separates failed prerequisites from the aggregate. Missing roles describe that attempt alone, including partial reruns. Empty PR lists mean no association was established. The next observed attempt or revision of the same PR and workflow is a comparison point and does not establish the cause of cancellation or recovery. This diagnostic never grants merge permission.
