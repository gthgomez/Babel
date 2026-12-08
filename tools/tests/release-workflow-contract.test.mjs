import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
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
  const promotion = steps.find(s => s.name.startsWith('Publish the validated'))
  assert.match(promotion.run, /Get-FileHash/)
  assert.match(promotion.run, /npm publish \$archive .*--ignore-scripts/)
  assert.match(steps.find(s => s.name === 'Verify publication').run, /EXPECTED_INTEGRITY/)
  assert.equal(workflow.permissions['actions'], 'read')
})

test('registry reconciliation is copied from trusted workflow code and follows accepted publication', () => {
  const workflow = load(readFileSync(new URL('../../.github/workflows/publish-npm.yml', import.meta.url), 'utf8'))
  const steps = workflow.jobs.publish.steps
  const freeze = steps.findIndex(step => step.name === 'Check out frozen tag commit')
  const promotion = steps.findIndex(step => step.name.startsWith('Publish the validated'))
  const observer = steps.findIndex(step => step.name === 'Verify publication')
  const staging = steps.findIndex(step => step.run?.includes('Copy-Item tools/reconcile-npm-publication.mjs'))
  assert.ok(staging >= 0 && staging < freeze && freeze < promotion && promotion < observer)
  assert.equal(steps[observer].if, '${{ success() && inputs.dry_run != true }}')
  assert.equal(steps[observer].env.EXPECTED_VERSION, '${{ steps.tag.outputs.version }}')
  assert.equal(steps[observer].env.EXPECTED_INTEGRITY, '${{ steps.pack.outputs.integrity }}')
  assert.match(steps[observer].run, /node "\$env:RUNNER_TEMP\/reconcile-npm-publication\.mjs" --submission-accepted/)
  assert.equal(steps.filter(step => /npm publish \$archive/.test(step.run ?? '')).length, 1)
})

const exactVersion = '0.3.0'
const expectedIntegrity = `sha512-${Buffer.alloc(64, 1).toString('base64')}`
const differentIntegrity = `sha512-${Buffer.alloc(64, 2).toString('base64')}`
const publication = { version: exactVersion, integrity: expectedIntegrity }
const versionMetadata = (integrity = expectedIntegrity) =>
  ({ name: 'babel-harness', version: exactVersion, dist: { integrity } })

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

test('an interrupted observer leaves the accepted identity and the read-only resume command', t => {
  const directory = mkdtempSync(join(tmpdir(), 'babel-npm-observer-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const summaryPath = join(directory, 'summary.md')
  const observer = fileURLToPath(new URL('../reconcile-npm-publication.mjs', import.meta.url))
  const stopDuringFetch = 'globalThis.fetch = async () => process.exit(29)'
  const result = spawnSync(process.execPath, [
    '--import', `data:text/javascript,${encodeURIComponent(stopDuringFetch)}`, observer,
    '--submission-accepted', '--version', exactVersion, '--integrity', expectedIntegrity,
  ], { env: { GITHUB_STEP_SUMMARY: summaryPath }, encoding: 'utf8', timeout: 5_000 })
  assert.ifError(result.error)
  assert.equal(result.status, 29)
  const summary = readFileSync(summaryPath, 'utf8')
  assert.match(summary, /submission_accepted/)
  assert.doesNotMatch(summary, /verified_available|integrity_conflict/)
  assert.ok(summary.includes(`node tools/reconcile-npm-publication.mjs --version ${exactVersion} --integrity ${expectedIntegrity}`))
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
