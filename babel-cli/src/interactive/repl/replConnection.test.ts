import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkSelectedConnection } from '../../services/connectionSettings.js'
import { updateUserSettings } from '../../config/userSettings.js'
import { InteractiveConnectionReadiness } from './replConnection.js'

test('interactive checks bind to their credential and a metadata success cannot erase an inference rejection', async t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-interactive-connection-'))
  const oldState = process.env['BABEL_STATE_DIR']
  const oldKey = process.env['BABEL_TEST_METADATA_KEY']
  process.env['BABEL_STATE_DIR'] = root
  process.env['BABEL_TEST_METADATA_KEY'] = 'fixture-startup-old'
  t.after(() => {
    if (oldState === undefined) delete process.env['BABEL_STATE_DIR']
    else process.env['BABEL_STATE_DIR'] = oldState
    if (oldKey === undefined) delete process.env['BABEL_TEST_METADATA_KEY']
    else process.env['BABEL_TEST_METADATA_KEY'] = oldKey
    rmSync(root, { recursive: true, force: true })
  })
  updateUserSettings({
    connections: { primary: { id: 'primary', provider: 'deepseek', model: 'deepseek-v4-pro', apiKeyEnvVar: 'BABEL_TEST_METADATA_KEY' } },
    defaults: { connection: 'primary' },
    setup: { completed: true },
  })
  const catalogue = () => Response.json({ object: 'list', data: [{ id: 'deepseek-v4-pro', object: 'model' }] })
  let rejectOld!: (response: Response) => void
  const old = new Promise<Response>(resolve => { rejectOld = resolve })
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.deepseek.com/models')
    assert.equal(init.method, 'GET')
    assert.equal(init.body, undefined)
    assert.equal(init.redirect, 'error')
    return new Headers(init.headers).get('Authorization') === 'Bearer fixture-startup-old' ? old : catalogue()
  })

  const changes: string[] = []
  let seeChange: (() => void) | undefined
  const readiness = new InteractiveConnectionReadiness(() => ({
    session: {}, root, activeModel: 'connection/primary/deepseek-v4-pro',
  }), () => {
    changes.push(readiness.label)
    seeChange?.()
  })
  readiness.refresh()
  assert.equal(readiness.label, 'Checking authentication')
  assert.equal(readiness.canSend, false)
  assert.equal(readiness.continueUnverified(), false)

  process.env['BABEL_TEST_METADATA_KEY'] = 'fixture-startup-new'
  readiness.refresh()
  await new Promise<void>(resolve => { seeChange = resolve })
  seeChange = undefined
  assert.equal(readiness.label, 'Authentication accepted')
  assert.equal(readiness.canSend, true, 'a configured connection can send without a Babel cap')
  rejectOld(new Response(null, { status: 401 }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(readiness.canSend, true)
  assert.deepEqual(changes, ['Checking authentication', 'Authentication accepted'])

  const rejectInference = readiness.captureRejection()
  rejectInference({ connection: 'elsewhere', provider: 'deepseek' })
  assert.equal(readiness.canSend, true)
  rejectInference({ connection: 'primary', provider: 'deepseek' })
  assert.equal(readiness.canSend, false)
  readiness.recordCheck(await checkSelectedConnection({}, root))
  assert.equal(readiness.label, 'Authentication rejected')
  assert.equal(readiness.canSend, false)
  assert.equal(fetch.mock.callCount(), 3)
})

test('guide continuation only applies to the unverified selection shown to the user', t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-guide-'))
  const oldState = process.env['BABEL_STATE_DIR']
  const oldKey = process.env['BABEL_TEST_GUIDE_KEY']
  t.after(() => {
    if (oldState === undefined) delete process.env['BABEL_STATE_DIR']
    else process.env['BABEL_STATE_DIR'] = oldState
    if (oldKey === undefined) delete process.env['BABEL_TEST_GUIDE_KEY']
    else process.env['BABEL_TEST_GUIDE_KEY'] = oldKey
    rmSync(root, { recursive: true, force: true })
  })
  process.env['BABEL_STATE_DIR'] = root
  process.env['BABEL_TEST_GUIDE_KEY'] = 'fixture-guide'
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network') })
  updateUserSettings({
    connections: { primary: { id: 'primary', provider: 'command-code', model: 'vendor/cc-model', apiKeyEnvVar: 'BABEL_TEST_GUIDE_KEY' } },
    defaults: { connection: 'primary' }, setup: { completed: true },
  })
  const readiness = new InteractiveConnectionReadiness(() => ({
    session: {}, root, activeModel: 'connection/primary/vendor/cc-model',
  }), () => {})
  readiness.refresh()
  const stale = readiness.continuation()
  assert.equal(readiness.accountLabel, 'Command Code · primary')
  assert.ok(stale)
  process.env['BABEL_TEST_GUIDE_KEY'] = 'fixture-replacement'
  assert.equal(stale(), false)
  readiness.refresh()
  assert.equal(readiness.canSend, false)
  assert.equal(readiness.continuation()?.(), true)
  assert.equal(readiness.canSend, true)
  const catalog = {
    connection: 'primary', provider: 'command-code', status: 'public_catalog', models: ['vendor/cc-model'],
    credentialSource: 'environment', authentication: 'unverified', inference: 'unverified',
    catalog: 'public', modelVisibility: 'listed',
  } as const
  readiness.recordCheck({ ...catalog, models: [...catalog.models] })
  assert.equal(readiness.canSend, true)
  assert.equal(readiness.label, 'Authentication unverified')
  const reply = readiness.captureReply()
  assert.ok(reply)
  const receipt = { connection: 'primary', provider: 'command-code', sentModel: 'vendor/cc-model',
    observedModel: 'vendor/cc-model', offline: false }
  reply({ ...receipt, connection: 'another' })
  reply({ ...receipt, observedModel: null })
  reply({ ...receipt, offline: true })
  assert.equal(readiness.label, 'Authentication unverified')
  reply(receipt)
  readiness.recordCheck({ ...catalog, models: [...catalog.models] })
  assert.equal(readiness.label, 'Connected this session')
  const restarted = () => {
    const fresh = new InteractiveConnectionReadiness(() => ({
      session: {}, root, activeModel: 'connection/primary/vendor/cc-model',
    }), () => {})
    fresh.refresh()
    return fresh
  }
  assert.match(restarted().label, /^Last reply .*Key unchecked/)
  assert.equal(restarted().canSend, false)
  assert.equal(readiness.canSend, true)
  assert.equal(readiness.continuation(), undefined)
  readiness.captureRejection()({ connection: 'primary', provider: 'command-code' })
  reply(receipt)
  assert.equal(restarted().label, 'Authentication unverified')
  assert.equal(readiness.label, 'Authentication rejected')
  readiness.recordCheck({ ...catalog, models: [...catalog.models] })
  assert.equal(readiness.continuation(), undefined)
  assert.equal(readiness.canSend, false)
  assert.equal(fetch.mock.callCount(), 0)
})
