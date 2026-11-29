# Diagnose a Public Release Gate failure

Run the diagnostic against the current PR head while the workflow is running or after it finishes.

```text
node tools/ci-failure.mjs --repo gthgomez/Babel --pr <number> --head <full-head-sha>
```

Use `--run <id> --attempt <number>` to pin the report to a run you already identified. The tool reads the open PR, selects the latest Public Release Gate `pull_request` run for its current head and base, and fetches that attempt's job inventory. It refreshes the PR and workflow identity before returning a report. Exit status 2 means that the selection could not be verified. Exit status 0 means the diagnostic was able to read the evidence. Check the report's `status` and `conclusion` for the workflow result.

## Read the earliest failure

- `firstFailure` gives the earliest observed root step and its elapsed seconds from run creation. During an active run this is the earliest failure visible when the tool read the jobs.
- `roots` lists the failed jobs and steps. It groups repeated consumer errors when their logs confirm the same error. Unknown failures retain their job IDs and step numbers. Unrecognized job and step names are omitted from the report. Open the exact job from the workflow run for its full details.
- `suppressed` records coverage summaries with a visible failed dependency that completed before the aggregate started and TAP-inventory failures following a failed unit shard in the same job. Inspect the original job when the report keeps an aggregate failure with no visible upstream cause.
- Add `--logs` to inspect up to four relevant completed GitHub job logs. A recognized error can supply a more precise timestamp and focused reproduction argv. The report labels step, job and log timestamps and leaves an unavailable reproduction empty. `logs.requested` and `logs.available` show how much optional evidence was available.

If the job log endpoint is unavailable, use the GitHub workflow attempt log archive. For example, `gh api repos/gthgomez/Babel/actions/runs/<id>/attempts/<number>/logs > attempt.zip` retrieves the archive for the pinned attempt. Match files by their job names to the attempt's job IDs, save the corresponding log text as `<job-id>.txt` in a scratch directory, and pass `--log-dir <directory>`. The diagnostic reads up to 12 matching files and attributes any log evidence to the supplied files. Keep downloaded workflow logs and archives outside the checkout.

## Reproduce a known failure

Use the source at the reported head and the working directory in `reproduction.cwd`. The command is returned as an argv array. The consumer probe exercises the unset-proxy default without installing an artifact. It applies to both the producer's install canary and the installed-consumer matrix. The compensation probe selects the failed test by name on Windows, using the CLI dependencies and the same no-ambient-inference bootstrap as the unit shard. A focused reproduction isolates the reported symptom. The required CI lane still verifies the complete candidate.

## Consider a scoped retry

Add `--retry-guidance` with an explicit run ID and attempt 1. A command can appear when the completed failure has one identified root on a GitHub-hosted runner's setup step, with a matching shutdown error in the GitHub job log. Pending, ambiguous, repeated and user-supplied log evidence leaves `retry` empty. Product failures require diagnosis and repair at the reported head.

Refresh the report just before an authorized manual retry. The returned `gh run rerun --job` argv is scoped to the recorded job and GitHub can also run its dependent jobs. After one retry, inspect the new attempt's evidence. Existing exact-head CI and independent review gates determine qualification.
