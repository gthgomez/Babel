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
  assert.equal(readiness.label, 'Spending off')
  assert.equal(readiness.canSend, false)
  assert.match(readiness.message, /settings set budgetUsd/)
  rejectOld(new Response(null, { status: 401 }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(readiness.canSend, false)
  updateUserSettings({ defaults: { budgetUsd: 2 } })
  readiness.refresh()
  assert.equal(readiness.canSend, true)
  assert.equal(fetch.mock.callCount(), 2, 'authorizing spending does not probe or send a task')
  assert.deepEqual(changes, ['Checking authentication', 'Spending off', 'Authentication accepted'])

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
