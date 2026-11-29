import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { updateUserSettings } from '../config/userSettings.js'
import { checkSelectedConnection, connectionStatus } from './connectionSettings.js'

test('connection metadata checks use the selected account and preserve the inference boundary', async t => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'babel-provider-metadata-'))
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  const env = { BABEL_STATE_DIR: join(projectRoot, 'profile'), FIXTURE_ROUTER_KEY: 'fixture-only' }
  updateUserSettings({ connections: {
    router: { id: 'router', provider: 'openrouter', model: 'vendor/exact', apiKeyEnvVar: 'FIXTURE_ROUTER_KEY' },
    command: { id: 'command', provider: 'command-code', model: 'vendor/exact' },
    custom: { id: 'custom', provider: 'openai-compatible', model: 'vendor/exact', baseUrl: 'https://example.invalid' },
  }, defaults: { connection: 'router' } }, { env })

  const observed: Array<{ url: string; authenticated: boolean }> = []
  t.mock.method(globalThis, 'fetch', async (...[resource, init]: Parameters<typeof fetch>) => {
    assert.equal(init?.method, 'GET')
    assert.equal(init?.redirect, 'error')
    assert.equal(init?.body, undefined)
    const url = String(resource)
    const authorization = new Headers(init?.headers).get('authorization')
    const isRouter = url === 'https://openrouter.ai/api/v1/models/user'
    assert.ok(isRouter ? authorization === `Bearer ${env.FIXTURE_ROUTER_KEY}` : authorization === null)
    observed.push({ url, authenticated: isRouter })
    return Response.json({ data: isRouter ? [
      { id: 'vendor/Exact', supported_parameters: ['tools'] },
      { id: env.FIXTURE_ROUTER_KEY, supported_parameters: ['tools'] },
      { id: 'vendor/not-a-tool-model', supported_parameters: [] },
    ] : [
      { id: 'vendor/Exact', supported_endpoints: ['/chat/completions'] },
      { id: 'vendor/other', supported_endpoints: ['/systemone'] },
    ] })
  })

  assert.equal(connectionStatus({}, projectRoot, env).connectivity, 'unverified')
  assert.equal((await checkSelectedConnection({ connection: 'custom' }, projectRoot, env)).status, 'unavailable')
  assert.equal((await checkSelectedConnection({}, projectRoot, { ...env, BABEL_OFFLINE: '1' })).status, 'offline')
  assert.deepEqual(observed, [])
  assert.deepEqual(await checkSelectedConnection({}, projectRoot, env), {
    connection: 'router', provider: 'openrouter', inference: 'unverified', status: 'authenticated', models: ['vendor/Exact'],
  })
  assert.deepEqual(await checkSelectedConnection({ connection: 'command' }, projectRoot, env), {
    connection: 'command', provider: 'command-code', inference: 'unverified', status: 'public_catalog', models: ['vendor/Exact'],
  })
  assert.deepEqual(observed, [
    { url: 'https://openrouter.ai/api/v1/models/user', authenticated: true },
    { url: 'https://api.commandcode.ai/provider/v1/models', authenticated: false },
  ])
})
