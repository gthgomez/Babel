import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { editProviderCredential } from '../config/interactiveCredential.js'
import { VirtualTerminal } from '../interactive/testing/ptyHarness.js'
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
    credentialSource: 'environment', authentication: 'accepted_by_metadata_endpoint', catalog: 'account', modelVisibility: 'unverified',
  })
  assert.deepEqual(await checkSelectedConnection({ connection: 'command' }, projectRoot, env), {
    connection: 'command', provider: 'command-code', inference: 'unverified', status: 'public_catalog', models: ['vendor/Exact'],
    credentialSource: 'missing', authentication: 'unverified', catalog: 'public', modelVisibility: 'unverified',
  })
  assert.deepEqual(observed, [
    { url: 'https://openrouter.ai/api/v1/models/user', authenticated: true },
    { url: 'https://api.commandcode.ai/provider/v1/models', authenticated: false },
  ])
})

test('a rejected inherited key is actionable and explicit replacement makes no automatic request', async t => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'babel-provider-repair-'))
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  const env = { BABEL_STATE_DIR: projectRoot, BABEL_CONFIG_DIR: projectRoot, OPENROUTER_API_KEY: 'fixture-rejected-key' }
  updateUserSettings({ connections: {
    personal: { id: 'personal', provider: 'openrouter', model: 'vendor/exact' },
  }, defaults: { connection: 'personal' } }, { env })
  const fetch = t.mock.method(globalThis, 'fetch', async (...[resource, init]: Parameters<typeof globalThis.fetch>) => {
    assert.equal(String(resource), 'https://openrouter.ai/api/v1/models/user')
    const key = new Headers(init?.headers).get('authorization')
    return key === 'Bearer fixture-repaired-key'
      ? Response.json({ data: [{ id: 'vendor/exact', supported_parameters: ['tools'] }] })
      : new Response('fixture-rejected-key', { status: 401 })
  })
  const rejected = await checkSelectedConnection({}, projectRoot, env)
  assert.equal(rejected.status, 'rejected')
  assert.equal(rejected.authentication, 'rejected')
  assert.equal(rejected.inference, 'unverified')
  assert.ok('nextCommand' in rejected)
  assert.equal(rejected.nextCommand, '/provider key personal --session')
  assert.equal(JSON.stringify(rejected).includes('fixture-rejected-key'), false)
  const terminal = new VirtualTerminal({ isTTY: true })
  const pending = editProviderCredential('OPENROUTER_API_KEY', env, { destination: 'session', input: terminal.stdin, output: terminal.stderr })
  await terminal.waitForOutput('Paste API key (masked):', 2000)
  terminal.sendLine('fixture-repaired-key')
  assert.equal((await pending).kind, 'saved')
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(connectionStatus({}, projectRoot, env).credential.source, 'session')
  const repaired = await checkSelectedConnection({}, projectRoot, env)
  assert.equal(repaired.status, 'authenticated')
  assert.equal(repaired.catalog, 'account')
  assert.equal(repaired.modelVisibility, 'listed')
  assert.equal(repaired.inference, 'unverified')
  assert.equal(fetch.mock.callCount(), 2)
  assert.equal(terminal.getRawOutput().includes('fixture-repaired-key'), false)
})

test('an inherited key rejection cannot supersede a newer session check', async t => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'babel-aged-metadata-'))
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  const env = { BABEL_STATE_DIR: projectRoot, BABEL_CONFIG_DIR: projectRoot, OPENROUTER_API_KEY: 'fixture-inherited-key' }
  updateUserSettings({ connections: {
    personal: { id: 'personal', provider: 'openrouter', model: 'vendor/exact' },
  }, defaults: { connection: 'personal' } }, { env })
  let respond!: (response: Response) => void
  const delayed = new Promise<Response>(resolve => { respond = resolve })
  t.mock.method(globalThis, 'fetch', async (...[, request]: Parameters<typeof fetch>) =>
    new Headers(request?.headers).get('authorization') === 'Bearer fixture-inherited-key'
      ? delayed : Response.json({ data: [{ id: 'vendor/exact', supported_parameters: ['tools'] }] }))
  const oldCheck = checkSelectedConnection({}, projectRoot, env)
  const terminal = new VirtualTerminal({ isTTY: true })
  const repair = editProviderCredential('OPENROUTER_API_KEY', env, { destination: 'session', input: terminal.stdin, output: terminal.stderr })
  await terminal.waitForOutput('Paste API key (masked):', 2000)
  terminal.sendLine('fixture-session-key')
  assert.equal((await repair).kind, 'saved')
  assert.equal((await checkSelectedConnection({}, projectRoot, env)).status, 'authenticated')
  respond(new Response('fixture response', { status: 401 }))
  const late = await oldCheck
  assert.equal(late.status, 'superseded')
  assert.equal(late.authentication, 'unverified')
  assert.ok('credentialSource' in late)
  assert.equal(late.credentialSource, 'environment')
  assert.equal('nextCommand' in late, false)
})

test('metadata check detects a new generation without a second request or different key bytes', async t => {
  const { recordCredentialSource } = await import('../config/envBootstrap.js')
  const projectRoot = mkdtempSync(join(tmpdir(), 'babel-metadata-generation-'))
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  const env = { BABEL_STATE_DIR: projectRoot, BABEL_CONFIG_DIR: projectRoot, OPENROUTER_API_KEY: 'fixture-key' }
  recordCredentialSource(env, 'OPENROUTER_API_KEY', 'session')
  updateUserSettings({ connections: {
    personal: { id: 'personal', provider: 'openrouter', model: 'vendor/exact' },
  }, defaults: { connection: 'personal' } }, { env })
  let respond!: (response: Response) => void
  const delayed = new Promise<Response>(resolve => { respond = resolve })
  const fetch = t.mock.method(globalThis, 'fetch', () => delayed)
  const pending = checkSelectedConnection({}, projectRoot, env)
  recordCredentialSource(env, 'OPENROUTER_API_KEY', 'session')
  respond(new Response(null, { status: 401 }))
  const result = await pending
  assert.equal(result.status, 'superseded')
  assert.equal(result.authentication, 'unverified')
  assert.equal(fetch.mock.callCount(), 1)
})
