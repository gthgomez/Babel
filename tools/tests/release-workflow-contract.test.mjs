import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { reconcileNpmPublication } from '../reconcile-npm-publication.mjs'
import { assertTrustedPublishingNpm } from '../check-npm-trusted-publishing.mjs'
const { load } = createRequire(new URL('../../babel-cli/package.json', import.meta.url))('js-yaml')

test('publisher toolchain guards OIDC after frozen source verification and before promotion', () => {
  const publisher = load(readFileSync(new URL('../../.github/workflows/publish-npm.yml', import.meta.url), 'utf8'))
  const producer = load(readFileSync(new URL('../../.github/workflows/typecheck.yml', import.meta.url), 'utf8'))
  const steps = publisher.jobs.publish.steps
  const setup = steps.findIndex(step => step.uses?.startsWith('actions/setup-node@'))
  const verify = steps.findIndex(step => step.name?.startsWith('Verify frozen source'))
  const guard = steps.findIndex(step => step.name === 'Verify npm trusted publishing support')
  const pack = steps.findIndex(step => step.id === 'pack')
  assert.equal(steps[setup].with['node-version'], '24.13.1')
  assert.ok(guard > setup && guard > verify && guard < pack)
  assert.equal(steps[guard].run, 'node tools/check-npm-trusted-publishing.mjs')
  const candidate = producer.jobs['consumer-candidate']
  assert.equal(candidate.steps.find(step => step.uses?.startsWith('actions/setup-node@')).with['node-version'], '22.19.0')
  const tools = candidate.steps.map(step => step.run ?? '').join('\n')
  for (const name of ['qualified-consumer-promotion', 'package-metadata-drift']) {
    assert.ok(tools.includes(`tools/tests/${name}.test.mjs`))
  }
})

test('trusted publishing npm minimum rejects incompatible and unverifiable versions', () => {
  for (const version of ['10.9.3', '11.4.9', '11.5.0', '11.5.1-beta.0', 'unknown']) {
    assert.throws(() => assertTrustedPublishingNpm(version))
  }
  for (const version of ['11.5.1', '11.9.0\n', '12.0.0']) assert.doesNotThrow(() => assertTrustedPublishingNpm(version))
})

function assertFrozenTagBeforeLifecycle(job, lifecycleName) {
  const checkouts = job.steps.filter(step => step.uses?.startsWith('actions/checkout@'))
  assert.equal(checkouts.length, 2)
  assert.equal(checkouts[0].with.ref, '${{ github.workflow_sha }}')
  assert.equal(checkouts[1].with.ref, '${{ steps.tag.outputs.source_sha }}')
  assert.ok(checkouts.every(step => step.with['persist-credentials'] === false))
  const resolve = job.steps.findIndex(step => step.id === 'tag')
  const lifecycle = job.steps.findIndex(step => step.id === 'pack' || step.run?.includes(lifecycleName))
  const verify = job.steps.findIndex(step => step.name?.startsWith('Verify frozen source'))
  assert.ok(resolve >= 0 && resolve < verify && verify < lifecycle)
  const recheck = job.steps.findIndex(step => step.name?.startsWith('Revalidate tag object'))
  assert.ok(recheck > lifecycle)
  assert.match(job.steps[recheck].run, /resolve-release-tag\.mjs/)
}

for (const name of ['release', 'publish-npm']) test(`${name} resolves trusted tag identity before executing project lifecycle code`, () => {
  const workflow = load(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8'))
  if (name === 'publish-npm') {
    const job = Object.values(workflow.jobs)[0]
    assertFrozenTagBeforeLifecycle(job, 'npm --prefix')
    const recheck = job.steps.findIndex(step => step.name?.startsWith('Revalidate tag object'))
    const promote = job.steps.findIndex(step => step.name?.startsWith('Publish the validated'))
    assert.ok(recheck < promote)
    assert.match(job.steps[recheck].run, /RUNNER_TEMP\/resolve-release-tag\.mjs/)
    return
  }
  for (const jobName of ['build-portable', 'build-linux']) {
    assertFrozenTagBeforeLifecycle(workflow.jobs[jobName], 'npm --prefix')
  }
  const draft = workflow.jobs['draft-release']
  const checkout = draft.steps.find(step => step.uses?.startsWith('actions/checkout@'))
  assert.equal(checkout.with.ref, '${{ github.workflow_sha }}')
  assert.equal(checkout.with['persist-credentials'], false)
  const recheck = draft.steps.findIndex(step => step.name?.startsWith('Revalidate tag object'))
  const promote = draft.steps.findIndex(step => step.name?.startsWith('Create draft'))
  assert.ok(recheck >= 0 && recheck < promote)
  assert.match(draft.steps[recheck].run, /resolve-release-tag\.mjs/)
  assert.equal(draft.steps.filter(step => step.uses?.startsWith('actions/checkout@')).length, 1)
})
test('dry run and publication share validation, exact bytes and a registry integrity comparison', () => {
  const workflow = load(readFileSync(new URL('../../.github/workflows/publish-npm.yml', import.meta.url), 'utf8'))
  const steps = workflow.jobs.publish.steps
  assert.match(steps.find(s => s.id === 'pack').run, /qualified-consumer-promotion\.mjs/)
  const receipt = steps.find(s => s.name === 'Record the exact validated candidate')
  assert.match(receipt.run, /Get-FileHash -Algorithm SHA256/)
  assert.match(receipt.run, /Get-FileHash -Algorithm SHA512/)
  assert.equal(receipt.env.EXPECTED_INTEGRITY, '${{ steps.pack.outputs.integrity }}')
  assert.equal(receipt.if, undefined, 'validate and record the candidate during a dry run too')
  const promotion = steps.find(s => s.name.startsWith('Publish the validated'))
  assert.match(promotion.run, /Get-FileHash/)
  assert.match(promotion.run, /npm publish \$archive .*--ignore-scripts/)
  assert.equal(promotion.if, '${{ inputs.dry_run != true }}')
})

test('only attempt one has publication authority and verification reads its immutable receipt', () => {
  const workflow = load(readFileSync(new URL('../../.github/workflows/publish-npm.yml', import.meta.url), 'utf8'))
  const { publish, verify } = workflow.jobs
  assert.equal(publish.if, "${{ github.run_attempt == '1' }}")
  assert.equal(publish.permissions['id-token'], 'write')
  assert.deepEqual(verify.permissions ?? workflow.permissions, { contents: 'read', actions: 'read' })
  assert.equal(verify.needs, 'publish')
  assert.equal(verify.if, "${{ !cancelled() && inputs.dry_run != true && (github.run_attempt != '1' || needs.publish.result == 'success') }}")

  const recheck = publish.steps.findIndex(step => step.name.startsWith('Revalidate tag object'))
  const receipt = publish.steps.findIndex(step => step.name === 'Record the exact validated candidate')
  const upload = publish.steps.findIndex(step => step.uses?.startsWith('actions/upload-artifact@'))
  const promotion = publish.steps.findIndex(step => step.id === 'publish')
  assert.ok(recheck < receipt && receipt < upload && upload < promotion)
  assert.equal(publish.steps[upload].with['if-no-files-found'], 'error')
  assert.notEqual(publish.steps[upload].with.overwrite, true)
  assert.equal(publish.steps[upload].if, '${{ inputs.dry_run != true }}')
  assert.equal(publish.outputs.submission_accepted, '${{ steps.publish.outputs.submission_accepted }}')
  const checkout = verify.steps.filter(step => step.uses?.startsWith('actions/checkout@'))
  assert.equal(checkout.length, 1)
  assert.equal(checkout[0].with.ref, '${{ github.workflow_sha }}')
  assert.equal(checkout[0].with['persist-credentials'], false)
  const download = verify.steps.find(step => step.uses?.startsWith('actions/download-artifact@'))
  assert.equal(download.with.name, publish.steps[upload].with.name)
  assert.equal(download.with['run-id'], '${{ github.run_id }}')
  assert.equal(download.with['github-token'], '${{ github.token }}')
  assert.equal(verify.steps.at(-1).env.SUBMISSION_ACCEPTED, '${{ needs.publish.outputs.submission_accepted }}')
  assert.ok(verify.steps.every(step => !step.with?.['registry-url'] && !/\bnpm\b.*\bpublish\b/.test(step.run ?? '')))
  assert.equal(publish.steps.filter(step => /npm publish \$archive/.test(step.run ?? '')).length, 1)
})

const exactVersion = '0.3.0'
const expectedIntegrity = `sha512-${Buffer.alloc(64, 1).toString('base64')}`
const differentIntegrity = `sha512-${Buffer.alloc(64, 2).toString('base64')}`
const publication = { version: exactVersion, integrity: expectedIntegrity }
const versionMetadata = (integrity = expectedIntegrity) =>
  ({ name: 'babel-harness', version: exactVersion, dist: { integrity } })

test('the workflow publisher invokes stubbed npm only on the first validated non-dry attempt', t => {
  const pwsh = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0'], { timeout: 15_000 })
  if (pwsh.error?.code === 'ENOENT') {
    t.skip('PowerShell is required to exercise the workflow shell')
    return
  }
  assert.ifError(pwsh.error)
  assert.equal(pwsh.status, 0)

  const workflow = load(readFileSync(new URL('../../.github/workflows/publish-npm.yml', import.meta.url), 'utf8'))
  const { publish, verify } = workflow.jobs
  const directory = mkdtempSync(join(tmpdir(), 'babel-npm-workflow-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const archive = `babel-harness-${exactVersion}.tgz`
  const bytes = 'synthetic archive data'
  const source = 'a'.repeat(40)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
  mkdirSync(join(directory, 'npm-candidate'))
  writeFileSync(join(directory, 'npm-candidate', archive), bytes)
  const outputPath = join(directory, 'outputs.txt')
  const run = (script, overrides = {}) => {
    const scriptPath = join(directory, 'step.ps1')
    const stubs = [
      'function npm { Write-Output "STUB_NPM $args"; $global:LASTEXITCODE = [int]$env:STUB_NPM_EXIT }',
      'function node { Write-Output "STUB_NODE $args"; $global:LASTEXITCODE = 0 }',
    ].join('\n')
    writeFileSync(scriptPath, stubs + '\n' + script)
    const result = spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', scriptPath], {
      encoding: 'utf8', timeout: 15_000,
      env: { ...process.env, GITHUB_RUN_ATTEMPT: '1', GITHUB_RUN_ID: '123456789',
        RUNNER_TEMP: directory, GITHUB_OUTPUT: outputPath, DRY_RUN: 'false', ARCHIVE_NAME: archive,
        EXPECTED_DIGEST: sha256, EXPECTED_INTEGRITY: integrity, PACK_SOURCE: source, EXPECTED_SOURCE: source,
        RELEASE_TAG: `v${exactVersion}`, RELEASE_OBJECT: 'b'.repeat(40), RELEASE_VERSION: exactVersion,
        SUBMISSION_ACCEPTED: 'true', STUB_NPM_EXIT: '0', ...overrides },
    })
    assert.ifError(result.error)
    return result
  }
  const record = publish.steps.find(step => step.name === 'Record the exact validated candidate').run
  const wrongSource = run(record, { PACK_SOURCE: 'c'.repeat(40) })
  assert.equal(wrongSource.status, 1, wrongSource.stderr)
  assert.match(wrongSource.stderr, /Package source does not match frozen tag/)
  const wrongIntegrity = run(record, { EXPECTED_INTEGRITY: expectedIntegrity })
  assert.equal(wrongIntegrity.status, 1, wrongIntegrity.stderr)
  assert.match(wrongIntegrity.stderr, /Validated package integrity changed/)
  const recorded = run(record)
  assert.equal(recorded.status, 0, recorded.stderr)
  const receipt = JSON.parse(readFileSync(join(directory, 'npm-publication-candidate.json'), 'utf8'))
  assert.deepEqual(receipt, {
    runId: '123456789', runAttempt: '1', tag: `v${exactVersion}`, tagObjectSha: 'b'.repeat(40),
    sourceSha: source, version: exactVersion, archive, sha256, integrity,
  })

  const upload = publish.steps.find(step => step.id === 'publish').run
  for (const overrides of [{ GITHUB_RUN_ATTEMPT: '2' }, { GITHUB_RUN_ATTEMPT: '' }, { DRY_RUN: 'true' },
    { EXPECTED_DIGEST: '0'.repeat(64) }]) {
    const blocked = run(upload, overrides)
    assert.equal(blocked.status, 1, blocked.stderr)
    assert.doesNotMatch(blocked.stdout, /STUB_NPM/)
  }
  const failed = run(upload, { STUB_NPM_EXIT: '29' })
  assert.equal(failed.status, 29)
  assert.throws(() => readFileSync(outputPath), { code: 'ENOENT' })
  const fresh = run(upload)
  assert.equal(fresh.status, 0, fresh.stderr)
  assert.match(fresh.stdout, /STUB_NPM publish .*--provenance --access public --ignore-scripts/)
  assert.equal(readFileSync(outputPath, 'utf8').trim(), 'submission_accepted=true')

  const observer = verify.steps.at(-1).run
  const firstObservation = run(observer)
  assert.equal(firstObservation.status, 0, firstObservation.stderr)
  assert.match(firstObservation.stdout, /STUB_NODE .*--receipt .*--submission-accepted/)
  const rerun = run(observer, { GITHUB_RUN_ATTEMPT: '2' })
  assert.equal(rerun.status, 0, rerun.stderr)
  assert.match(rerun.stdout, /STUB_NODE .*--receipt .*--run-id 123456789 --tag v0\.3\.0/)
  assert.doesNotMatch(rerun.stdout, /STUB_NPM|--submission-accepted/)
})

test('the observer tolerates delayed visibility and advances only after exact registry metadata', async () => {
  const delays = []
  const responses = [
    new Response(null, { status: 404 }),
    new Response(null, { status: 503 }),
    Response.json({ name: 'babel-harness', version: exactVersion }),
    Response.json(versionMetadata()),
  ]
  const result = await reconcileNpmPublication(publication, {
    sleep: async ms => { delays.push(ms) },
    fetchVersion: async (url, request) => {
      assert.equal(url, 'https://registry.npmjs.org/babel-harness/0.3.0')
      assert.equal(request.method, 'GET')
      assert.equal(request.redirect, 'error')
      assert.equal(request.headers['Cache-Control'], 'no-cache')
      assert.equal(new Headers(request.headers).has('Authorization'), false)
      assert.ok(request.signal instanceof AbortSignal)
      return responses.shift()
    },
  })
  assert.deepEqual(delays, [5_000, 10_000, 20_000])
  assert.deepEqual(result, {
    package: 'babel-harness', version: exactVersion, expectedIntegrity,
    status: 'verified_available', observedIntegrity: expectedIntegrity, attempts: 4,
  })
})

test('exhausted visibility is pending and the same version and digest can be checked again', async () => {
  const delays = []
  const pending = await reconcileNpmPublication(publication, {
    sleep: async ms => { delays.push(ms) },
    fetchVersion: async () => new Response(null, { status: 404 }),
  })
  assert.equal(pending.status, 'visibility_pending')
  assert.equal(pending.lastObservation, 'version_not_visible')
  assert.equal(pending.attempts, 6)
  assert.deepEqual(delays, [5_000, 10_000, 20_000, 40_000, 60_000])

  const resumed = await reconcileNpmPublication({ version: pending.version, integrity: pending.expectedIntegrity }, {
    sleep: () => assert.fail('the first resumed read should finish'),
    fetchVersion: async () => Response.json(versionMetadata()),
  })
  assert.equal(resumed.status, 'verified_available')
  assert.equal(resumed.attempts, 1)
})

test('an integrity conflict is terminal only for the exact package and version', async () => {
  const responses = [
    Response.json({ ...versionMetadata(differentIntegrity), version: '0.2.0' }),
    Response.json(versionMetadata(differentIntegrity)),
  ]
  const delays = []
  const conflict = await reconcileNpmPublication(publication, {
    sleep: async ms => { delays.push(ms) },
    fetchVersion: async () => responses.shift(),
  })
  assert.equal(conflict.status, 'integrity_conflict')
  assert.equal(conflict.observedIntegrity, differentIntegrity)
  assert.equal(conflict.attempts, 2)
  assert.deepEqual(delays, [5_000])
})

test('the npm observer rejects unsafe or ambiguous identity before reading the registry', async () => {
  const fetchVersion = () => assert.fail('no registry read is authorized without exact identity')
  await assert.rejects(reconcileNpmPublication({ ...publication, version: 'latest' }, { fetchVersion }), /exact stable release version/)
  await assert.rejects(reconcileNpmPublication({ ...publication, version: '0.3.0\n' }, { fetchVersion }), /exact stable release version/)
  await assert.rejects(reconcileNpmPublication({ ...publication, integrity: 'sha512-wrong' }, { fetchVersion }), /canonical SHA-512/)
})

test('the CLI records accepted submission separately and keeps pending neutral while conflicts fail', () => {
  const observer = fileURLToPath(new URL('../reconcile-npm-publication.mjs', import.meta.url))
  const run = (fixture, ...flags) => {
    const mock = `
      import { createRequire, syncBuiltinESMExports } from 'node:module'
      const require = createRequire(process.execPath)
      require('node:timers/promises').setTimeout = async () => {}
      syncBuiltinESMExports()
      globalThis.fetch = async () => ${fixture}
    `
    const result = spawnSync(process.execPath, [
      '--import', `data:text/javascript,${encodeURIComponent(mock)}`, observer,
      '--version', exactVersion, '--integrity', expectedIntegrity, ...flags,
    ], { encoding: 'utf8', timeout: 5_000 })
    assert.ifError(result.error)
    return { ...result, records: result.stdout.trim().split('\n').map(line => JSON.parse(line).status) }
  }
  const pending = run('new Response(null, { status: 404 })', '--submission-accepted')
  assert.equal(pending.status, 0)
  assert.deepEqual(pending.records, ['submission_accepted', 'visibility_pending'])
  assert.match(pending.stderr, /read-only observer/)

  const resumed = run(`Response.json(${JSON.stringify(versionMetadata())})`)
  assert.equal(resumed.status, 0)
  assert.deepEqual(resumed.records, ['verified_available'])

  const conflict = run(`Response.json(${JSON.stringify(versionMetadata(differentIntegrity))})`, '--submission-accepted')
  assert.equal(conflict.status, 1)
  assert.deepEqual(conflict.records, ['submission_accepted', 'integrity_conflict'])
  assert.match(conflict.stderr, /different immutable integrity/)
})

test('an interrupted observer can resume from the original receipt without claiming a second acceptance', t => {
  const directory = mkdtempSync(join(tmpdir(), 'babel-npm-observer-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const summaryPath = join(directory, 'summary.md')
  const receiptPath = join(directory, 'candidate.json')
  const receipt = {
    runId: '123456789', runAttempt: '1', tag: `v${exactVersion}`, tagObjectSha: 'a'.repeat(40),
    sourceSha: 'b'.repeat(40), version: exactVersion, archive: `babel-harness-${exactVersion}.tgz`,
    sha256: 'c'.repeat(64), integrity: expectedIntegrity,
  }
  writeFileSync(receiptPath, JSON.stringify(receipt))
  const observer = fileURLToPath(new URL('../reconcile-npm-publication.mjs', import.meta.url))
  const run = (mock, runId = receipt.runId, tag = receipt.tag, ...flags) => {
    const result = spawnSync(process.execPath, [
      '--import', `data:text/javascript,${encodeURIComponent(mock)}`, observer,
      '--receipt', receiptPath, '--run-id', runId, '--tag', tag, ...flags,
    ], { env: { GITHUB_STEP_SUMMARY: summaryPath }, encoding: 'utf8', timeout: 5_000 })
    assert.ifError(result.error)
    return result
  }
  const stopDuringFetch = 'globalThis.fetch = async () => process.exit(29)'
  const interrupted = run(stopDuringFetch, receipt.runId, receipt.tag, '--submission-accepted')
  assert.equal(interrupted.status, 29)
  const summary = readFileSync(summaryPath, 'utf8')
  assert.match(summary, /submission_accepted/)
  assert.doesNotMatch(summary, /verified_available|integrity_conflict/)
  assert.match(summary, new RegExp(receipt.sha256))
  assert.ok(summary.includes(`node tools/reconcile-npm-publication.mjs --version ${exactVersion} --integrity ${expectedIntegrity}`))

  const match = run(`globalThis.fetch = async (url, request) => {
    if (url !== 'https://registry.npmjs.org/babel-harness/0.3.0' || request.method !== 'GET') process.exit(30)
    return Response.json(${JSON.stringify(versionMetadata())})
  }`)
  assert.equal(match.status, 0, match.stderr)
  const observed = JSON.parse(match.stdout)
  assert.equal(observed.status, 'verified_available')
  assert.equal(observed.expectedIntegrity, receipt.integrity)
  assert.equal(observed.observedIntegrity, receipt.integrity)
  assert.equal(observed.sourceSha, receipt.sourceSha)
  assert.equal(observed.tagObjectSha, receipt.tagObjectSha)
  assert.equal(observed.archiveSha256, receipt.sha256)

  const mismatch = run(`globalThis.fetch = async () => Response.json(${JSON.stringify(versionMetadata(differentIntegrity))})`)
  assert.equal(mismatch.status, 1)
  assert.equal(JSON.parse(mismatch.stdout).status, 'integrity_conflict')
  for (const [runId, tag] of [['876543210', receipt.tag], [receipt.runId, 'v0.0.1']]) {
    const rejected = run(stopDuringFetch, runId, tag)
    assert.equal(rejected.status, 1)
    assert.equal(rejected.stdout, '')
    assert.match(rejected.stderr, /Candidate receipt does not/)
  }
  rmSync(receiptPath)
  const missing = run(stopDuringFetch)
  assert.equal(missing.status, 1)
  assert.equal(missing.stdout, '')
  assert.match(missing.stderr, /ENOENT/)
})

test('release promotion exercises the exact AppImage bytes and the npm/GitHub channel identity', () => {
  const workflow = load(readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8'))
  assert.equal(workflow.permissions.actions, 'read')
  for (const jobName of ['build-portable', 'build-linux']) {
    const job = workflow.jobs[jobName]
    const download = job.steps.find(step => step.name === 'Download the npm-qualified CLI candidate')
    assert.ok(download, `${jobName} must download the qualified candidate`)
    assert.match(download.run, /qualified-consumer-promotion\.mjs/)
    assert.match(download.run, /--source-sha "\$env:RELEASE_SOURCE"|--source-sha "\$RELEASE_SOURCE"/)
    assert.match(download.run, /release_artifact_inventory\.mjs/, 'copied tool must keep its relative import resolvable')
    const build = job.steps.find(step => step.name.startsWith('Build'))
    assert.match(build.run, /--cli-archive/)
  }
  const linux = workflow.jobs['build-linux']
  const smoke = linux.steps.findIndex(step => step.name === 'Launch the packaged AppImage on the released bytes')
  const stage = linux.steps.findIndex(step => step.name === 'Stage Linux release files')
  const sums = linux.steps.findIndex(step => step.name === 'Re-verify SHA256SUMS')
  assert.ok(sums >= 0 && sums < smoke && smoke < stage)
  assert.match(linux.steps[smoke].run, /smoke-linux-appimage\.mjs/)
  assert.match(linux.steps[smoke].run, /release-linux-out/)
  assert.ok(linux.steps.some(step => step.uses?.startsWith('actions/upload-artifact@') && step.with?.name === 'release-linux-smoke'))

  const draft = workflow.jobs['draft-release']
  assert.equal(draft.permissions.actions, 'read')
  const verify = draft.steps.findIndex(step => step.name === 'Verify exact staged release bytes before promotion')
  const promote = draft.steps.findIndex(step => step.name.startsWith('Create draft'))
  assert.ok(verify >= 0 && verify < promote)
  const run = draft.steps[verify].run
  assert.match(run, /tools\/verify-release-bytes\.mjs/)
  assert.match(run, /--npm-candidate "\$RUNNER_TEMP\/npm-candidate"/)
  assert.match(run, /--appimage-evidence release-linux-smoke\/result\.json/)
  assert.match(run, /--result "\$RUNNER_TEMP\/release-qualification\.json"/)
  assert.equal(draft.steps[verify].env.REVIEWED_CHECKOUT_SHA, '${{ github.workflow_sha }}')
  const install = draft.steps.findIndex(step => step.name === 'Install advisory review dependencies')
  assert.ok(install >= 0 && install < verify, 'advisory tooling deps must exist before verification')
  assert.match(draft.steps[install].run, /npm --prefix babel-cli ci --ignore-scripts/)
  const record = draft.steps.find(step => step.uses?.startsWith('actions/upload-artifact@') && step.with?.name === 'release-qualification')
  assert.ok(record)
  assert.equal(record.if, 'always()', 'a failed review must still retain its record')
  const combine = draft.steps.find(step => step.name === 'Combine checksums and stage the draft').run
  assert.match(combine, /sha256sum \.\/\*\.tgz/)
  assert.match(combine, /sha256sum -c SHA256SUMS/)
})
