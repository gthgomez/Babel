# Workspace trust and delivery status

Babel can inspect an unfamiliar workspace before you trust it. The first operation
that needs to execute code asks for one decision about the selected physical
workspace. Approving it enables normal execution under your existing task and
execution settings. Tests, hooks, package scripts and language servers can run
workspace code, so they use the same boundary.

For an unattended run, review and grant the workspace explicitly:

```sh
babel trust --project-root /path/to/project --status
babel trust --project-root /path/to/project --yes
```

To withdraw that grant:

```sh
babel trust --project-root /path/to/project --revoke
```

Headless mode does not grant trust automatically. An unknown workspace stops
before starting its command and reports the missing decision. A revoked grant
also blocks the next start in a running session. Replacing the project directory
or its Git identity requires another decision. CLI and Desktop share the default
per-user grant. A CLI revocation remains in effect when Desktop reopens the project.
A standalone CLI with an explicit `BABEL_STATE_DIR` uses the trust records in
that directory.

## Reading the result

| Result fact | Meaning |
|-------------|---------|
| Ready for review | Babel has a current changed candidate with settled effects and no known required-check or integrity failure. Review the patch and its remaining limitations. |
| Behavior verified | The authoritative completion decision has current evidence for the required behavior. A successful command alone does not establish a broader feature. |
| Not established | Babel lacks the evidence for that fact. Read the recorded reason, commands, changes and unresolved requirements. |
| Historical result | The recorded outcome belongs to an earlier candidate. Resume preserves it as history and requires revalidation for current proof. |

A patch can be ready for review while its behavior remains unverified. Such a run
retains `UNVERIFIED_PATCH` and exits with code 6 on CLI execution surfaces. Failed,
blocked and cancelled runs retain their own outcomes. Review readiness does not
authorize publishing, merging or deploying the result.

Large-file reads provide a `read_range` continuation. Large process observations
retain an output handle for `read_artifact`. Both native and text tool protocols
can retrieve those continuations. Missing output must be retrieved or reported as
unknown; it cannot be inferred from an abbreviated observation.
