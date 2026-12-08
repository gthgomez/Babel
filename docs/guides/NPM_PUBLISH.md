# npm publication checklist (maintainer)

<!--
status: ACTIVE
last_verified: 2026-10-13
-->

This checklist records owner actions required before `babel-harness` can be published from a qualified source commit. Repository automation prepares candidates; it does not register package names, configure trusted publishers, or publish without explicit authorization.

## Preconditions

1. **Package name ownership** — Confirm the `babel-harness` name (or an approved scoped alternative) is owned on npmjs.com by the release operator.
2. **Trusted publisher binding** — Configure npm trusted publishing for repository `gthgomez/Babel`, workflow filename `publish-npm.yml` (not the full `.github/workflows/` path), package `babel-harness`, with environment left blank (see workflow header). The owner binding must allow direct `npm publish`, which this workflow uses; a staged-publish-only binding cannot authorize it. OIDC requires `id-token: write`; do not commit long-lived `NPM_TOKEN` values.
3. **Qualified immutable candidate** — The frozen release source commit must have a successful `typecheck.yml` `consumer-candidate` producer and green nine-row `consumer-artifact` matrix. Publication promotes that exact tarball; it does not rebuild on the publish runner.
4. **Version identity** — Annotated tag `vMAJOR.MINOR.PATCH` must match `babel-cli/package.json` and the candidate manifest version.
5. **Authorization** — Obtain explicit owner approval for the release tag, GitHub release publication, and npm publish (dry run first).

## Publisher client

[The npm trusted-publishing documentation](https://docs.npmjs.com/trusted-publishers/) requires npm CLI 11.5.1 or later and Node 22.14.0 or later (verified 2026-10-13). The publisher pins Node 24.13.1, whose bundled npm is 11.8.0, and checks compatibility before promoting the archive. The qualified immutable consumer producer stays on Node 22.19.0 (bundled npm 10.9.3); it prepares bytes and does not authenticate an npm publication. A dry run omits publication and cannot prove OIDC authentication.

## Dry run

1. Dispatch `publish-npm.yml` with `dry_run: true` against the intended `v*` tag.
2. Confirm logs report the selected candidate archive name and SHA-256 from the qualified consumer artifact.
3. Confirm no `npm publish` occurred.

## Post-publish verification

The workflow records `submission_accepted` when npm accepts the upload. `verified_available` records registry visibility and matching immutable integrity. `integrity_conflict` fails verification and requires investigation.

For a publication run using the current workflow, GitHub’s **Re-run** action keeps the original run ID and uses read-only verification. The verification job fails if the original candidate receipt is missing or invalid. **Run workflow** creates a new run. Its first attempt can publish when `dry_run: false`, so reserve a new publication dispatch for an explicitly authorized release. Older runs use their original workflow revision. Use the local read-only observer below to check those uploads. [GitHub rerun behavior](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)

If the status is `visibility_pending` or observation was interrupted, use the read-only recheck in the workflow summary. To recover its inputs, open **Actions → Publish npm package → the original run**. Use the number at the end of its `/actions/runs/…` URL as `RUN_ID`.

1. Under **Artifacts**, download `npm-publication-candidate` and open `npm-publication-candidate.json`. It records the initial attempt’s exact `version`, `integrity` (SHA‑512), archive SHA‑256, source commit, and annotated tag object. The CLI equivalent downloads into a local `npm-receipt` directory.

   ```sh
   gh run download RUN_ID --repo gthgomez/Babel --name npm-publication-candidate --dir npm-receipt
   ```

2. If the artifact is unavailable, select **Attempt 1**, open **Publish babel-harness to npm**, and expand **Record the exact validated candidate**. This step logs the same JSON before upload. If neither source contains the exact version and candidate integrity, leave the upload unverified.

   ```sh
   gh run view RUN_ID --repo gthgomez/Babel --attempt 1 --log
   ```

From the repository root, pass the downloaded receipt, the original run ID and the intended release tag to the observer.

```sh
node tools/reconcile-npm-publication.mjs --receipt npm-receipt/npm-publication-candidate.json --run-id RUN_ID --tag RELEASE_TAG
```

If you recovered the JSON from the log, copy its exact `version` and `integrity` into the following command.

```sh
node tools/reconcile-npm-publication.mjs --version VERSION --integrity INTEGRITY
```

Resume with the observer after an accepted upload. Attach the final observation, source SHA, candidate digest, and workflow run IDs to the GitHub release notes.

## Out of scope for agents

Registering names, creating npm tokens, configuring OIDC on npmjs.com, or running live paid provider evaluations remain human/owner operations.
