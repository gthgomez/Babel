import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { z } from 'zod'
import {
  buildOpenRouterDeepSeekLiveEnv,
  isExactOpenRouterRoute,
  resolveFamilyModelPolicy,
  resolveBareModelIdBackendKey,
  resolveModelByKey,
  resolveModelPolicyBackendKey,
  resolveOpenRouterDeepSeekModelId,
} from './modelPolicy.js'
import { resolveConnectionModelPolicy } from './config/connectionModelPolicy.js'
import { matchesOpenRouterEndpoint, normalizeOpenRouterExecutionObservation } from './intelligence/routing.js'
import { ProviderEngine } from './runners/providerEngine.js'
import { ProviderModelIdentityError } from './runners/providerResponseStream.js'
import { resolveChatModelPolicy } from './agent/chatModelPolicy.js'
import { updateUserSettings } from './config/userSettings.js'

const current = 'deepseek/deepseek-v4.1-flash-1214'
const old = 'deepseek/deepseek-v4.1-flash-1017'
const policy = JSON.parse(readFileSync(new URL('../../config/model-policy.json', import.meta.url), 'utf8'))
const historicalPolicy = readFileSync(new URL('../../babel-desktop/test/fixtures/model-policy-1017.json', import.meta.url), 'utf8')

function isolatedProfile(t: import('node:test').TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'babel-current-route-'))
  const keys = ['BABEL_STATE_DIR', 'BABEL_CONFIG_DIR', 'BABEL_MODEL_POLICY_PATH', 'BABEL_DESKTOP_PROVIDER',
    'BABEL_DESKTOP_MODEL_ROUTE', 'BABEL_CONNECTION', 'BABEL_MODEL', 'BABEL_OFFLINE', 'BABEL_LITE_OFFLINE',
    'BABEL_COMPACTION_MODEL', 'BABEL_COMPACTION_API_BASE', 'BABEL_COMPACTION_API_KEY',
    'BABEL_DIFF_CRITIC_MODEL', 'BABEL_DIFF_CRITIC_PRO_MODEL']
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  for (const key of keys) delete process.env[key]
  process.env['BABEL_STATE_DIR'] = root
  process.env['BABEL_CONFIG_DIR'] = root
  process.env['BABEL_OFFLINE'] = '0'
  process.env['BABEL_LITE_OFFLINE'] = '0'
  t.after(() => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
    rmSync(root, { recursive: true, force: true })
  })
  return root
}

const toolDelta = { tool_calls: [{ index: 0, id: 'edit', type: 'function',
  function: { name: 'write_file', arguments: '{"path":"marker","content":"ok"}' } }] }
const stream = (frames: object[]): Response => new Response([
  ...frames.map(frame => 'data: ' + JSON.stringify(frame)), 'data: [DONE]', '',
].join('\n\n'), { headers: { 'content-type': 'text/event-stream' } })

test('current Flash defaults and retained backend keys resolve to exact 1214', () => {
  for (const route of [
    resolveFamilyModelPolicy({ family: 'DeepSeek', liveOnly: true }),
    resolveModelByKey({ key: 'deepseek', liveOnly: true }),
    resolveModelByKey({ key: 'deepseek-v4.1-flash-openrouter' }),
    resolveModelByKey({ key: 'openrouter/deepseek-v4.1-flash-exact' }),
  ]) {
    assert.equal(route.provider, 'openrouter')
    assert.equal(route.providerModelId, current)
    assert.equal(isExactOpenRouterRoute(route), true)
    assert.equal(route.contextWindow, 1_048_576)
  }
  assert.equal(buildOpenRouterDeepSeekLiveEnv({}).BABEL_COMPACTION_MODEL, current)
  assert.equal(buildOpenRouterDeepSeekLiveEnv({}).BABEL_DIFF_CRITIC_MODEL, current)
  assert.equal(resolveModelPolicyBackendKey(current), 'openrouter/deepseek-v4.1-flash-exact')
  assert.equal(resolveOpenRouterDeepSeekModelId(old), null, 'explicit old IDs must not be rewritten to 1214')
  assert.throws(() => buildOpenRouterDeepSeekLiveEnv({}, old), /approved selector/)
  assert.equal(resolveOpenRouterDeepSeekModelId('deepseek-v4-flash-openrouter'), 'deepseek/deepseek-v4-flash-0731')
})

test('1214 endpoint canonical evidence never accepts a 1017 endpoint', () => {
  assert.equal(matchesOpenRouterEndpoint(current, current), true)
  assert.equal(matchesOpenRouterEndpoint(current, 'deepseek/deepseek-v4.1-flash-20261214'), true)
  assert.equal(matchesOpenRouterEndpoint(current, old), false)
  assert.equal(matchesOpenRouterEndpoint(current, 'deepseek/deepseek-v4.1-flash-20261017'), false)
})

test('routing normalization accepts canonical endpoint evidence while preserving the exact public ID', () => {
  const normalize = (observed: string, endpoint: string) => normalizeOpenRouterExecutionObservation({
    requestedModel: current, resolvedModel: current, requestedProviderPolicy: { allowFallbacks: false },
    response: { model: observed, openrouter_metadata: { requested: current,
      endpoints: { available: [{ selected: true, provider: 'fixture-lane', model: endpoint }] } } },
    routerMetadataRequired: true,
  })
  assert.equal(normalize(current, 'deepseek/deepseek-v4.1-flash-20261214').resolvedModel, current)
  assert.throws(() => normalize(current, old), /requested exact model/)
  assert.throws(() => normalize('deepseek/deepseek-v4.1-flash-20261214', current), /requested exact model/)
})

test('duplicate compatibility routes prefer one exact contract and retain ambiguous failures', () => {
  const entry = { provider: 'openrouter', model_id: current, tier: 'standard' as const }
  assert.equal(resolveBareModelIdBackendKey({ compatibility: entry, 'openrouter/current': entry }, current), 'openrouter/current')
  assert.throws(() => resolveBareModelIdBackendKey({ 'openrouter/one': entry, 'openrouter/two': entry }, current), /AMBIGUOUS_MODEL/)
  assert.throws(() => resolveBareModelIdBackendKey({ one: entry, two: entry }, current), /AMBIGUOUS_MODEL/)
})

test('saved connection aliases recover exact 1214 attribution and bind every stage', () => {
  for (const model of ['deepseek-v4.1-flash-openrouter', current]) {
    const route = resolveConnectionModelPolicy(`connection/router/${model}`, {
      models: policy.models,
      settings: { schemaVersion: 1, connections: { router: { id: 'router', provider: 'openrouter', model } } },
    })
    assert.equal(route?.providerModelId, current)
    assert.equal(route?.requireExactModelId, true)
    assert.ok(route?.stagePolicies.every(stage => stage.primaryProviderModelId === current))
  }
})

test('external model policy pins a frozen checkout without altering its bundled policy', () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-external-model-'))
  const previous = process.env['BABEL_MODEL_POLICY_PATH']
  const path = join(root, 'policy.json')
  try {
    writeFileSync(path, JSON.stringify({ ...policy, models: {
      ...policy.models,
      'deepseek-v4.1-flash-openrouter': { ...policy.models['deepseek-v4.1-flash-openrouter'], model_id: current },
    } }))
    process.env['BABEL_MODEL_POLICY_PATH'] = path
    const route = resolveModelByKey({ key: 'deepseek-v4.1-flash-openrouter', bindStagesToSelectedModel: true })
    assert.equal(route.policyPath, path)
    assert.equal(route.providerModelId, current)
    assert.ok(route.stagePolicies.every(stage => stage.primaryProviderModelId === current))
  } finally {
    if (previous === undefined) delete process.env['BABEL_MODEL_POLICY_PATH']
    else process.env['BABEL_MODEL_POLICY_PATH'] = previous
    rmSync(root, { recursive: true, force: true })
  }
})

test('current 1214 route sends the pinned ID and rejects stale native tool delivery', async t => {
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  const selected = resolveModelByKey({ key: 'deepseek-v4.1-flash-openrouter' })
  const runner = new ProviderEngine({ provider: 'openrouter', modelId: selected.providerModelId,
    requireExactModelId: isExactOpenRouterRoute(selected), explicitCredential: 'fixture-only',
    env: { BABEL_REASONING_EFFORT: 'max', BABEL_OPENROUTER_ALLOW_FALLBACKS: '0' } })
  let dispatches = 0
  globalThis.fetch = async (_url, init) => {
    dispatches++
    const body = JSON.parse(String(init?.body))
    assert.equal(body.model, current)
    assert.equal(body.reasoning_effort, 'max')
    assert.equal(body.provider.allow_fallbacks, false)
    return new Response('data: ' + JSON.stringify({ model: old, choices: [{ delta: { tool_calls: [
      { index: 0, id: 'edit', type: 'function', function: { name: 'write_file', arguments: '{"path":"marker","content":"ok"}' } },
    ] }, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } })
  }
  let delivered = 0
  await assert.rejects(async () => {
    for await (const event of runner.executeWithToolsStream([{ role: 'user', content: 'fixture' }], [])) {
      if (event.type === 'tool_use') delivered++
    }
  }, ProviderModelIdentityError)
  assert.equal(delivered, 0)
  assert.equal(dispatches, 1)
})

for (const [name, metadata, accepted] of [
  ['selected 1017 endpoint', { endpoints: { available: [{ selected: true, model: old }] } }, false],
  ['successful 1017 attempt', { attempts: [{ status: 200, model: old }] }, false],
  ['contradictory requested ID', { requested: old }, false],
  ['canonical 1214 endpoint', { endpoints: { available: [{ selected: true, model: 'deepseek/deepseek-v4.1-flash-20261214' }] } }, true],
  ['failed historical attempt', { attempts: [{ status: 503, model: old }] }, true],
] as const) {
  test('current native tool delivery checks ' + name, async t => {
    const originalFetch = globalThis.fetch
    t.after(() => { globalThis.fetch = originalFetch })
    const runner = new ProviderEngine({ provider: 'openrouter', modelId: current, requireExactModelId: true,
      explicitCredential: 'fixture-only', env: {} })
    globalThis.fetch = async () => new Response([
      'data: ' + JSON.stringify({ model: current, choices: [{ delta: { tool_calls: [
        { index: 0, id: 'edit', type: 'function', function: { name: 'write_file', arguments: '{"path":"marker","content":"ok"}' } },
      ] }, finish_reason: 'tool_calls' }] }),
      'data: ' + JSON.stringify({ openrouter_metadata: metadata, choices: [] }),
      'data: [DONE]', '',
    ].join('\n\n'), { headers: { 'content-type': 'text/event-stream' } })
    let delivered = 0
    const consume = async (): Promise<void> => {
      for await (const event of runner.executeWithToolsStream([{ role: 'user', content: 'fixture' }], [])) {
        if (event.type === 'tool_use') delivered++
      }
    }
    if (accepted) await consume()
    else await assert.rejects(consume(), ProviderModelIdentityError)
    assert.equal(delivered, accepted ? 1 : 0)
  })
}

for (const mode of ['unconfigured', 'saved', 'desktop'] as const) {
  test('named exact 1214 key works through ordinary Chat: ' + mode, t => {
    isolatedProfile(t)
    if (mode === 'saved') updateUserSettings({ connections: { review: { id: 'review', provider: 'openrouter', model: current } },
      defaults: { connection: 'review', model: current } })
    if (mode === 'desktop') {
      process.env['BABEL_DESKTOP_PROVIDER'] = 'openrouter'
      process.env['BABEL_DESKTOP_MODEL_ROUTE'] = 'openrouter/deepseek-v4.1-flash-exact'
    }
    const route = resolveChatModelPolicy({ model: 'openrouter/deepseek-v4.1-flash-exact' }).policy
    assert.equal(route.providerModelId, current)
    assert.equal(isExactOpenRouterRoute(route), true)
    assert.ok(route.stagePolicies.every(stage => stage.primaryProviderModelId === current && stage.orderedBackends.length === 1))
  })
}

test('ordinary generic and compatibility Chat selectors bind every stage to current 1214', t => {
  isolatedProfile(t)
  for (const model of ['deepseek', 'deepseek-v4.1-flash-openrouter', current]) {
    const route = resolveChatModelPolicy({ model }).policy
    assert.equal(route.providerModelId, current)
    assert.equal(isExactOpenRouterRoute(route), true)
    assert.ok(route.stagePolicies.every(stage => stage.primaryProviderModelId === current && stage.orderedBackends.length === 1))
  }
})

test('the frozen-policy recipe uses a saved exact selector and rejects stale wire identity', async t => {
  const root = isolatedProfile(t)
  const copied = JSON.parse(historicalPolicy)
  copied.models['openrouter/deepseek-v4.1-flash-exact'].model_id = current
  const path = join(root, 'comparison-policy.json')
  writeFileSync(path, JSON.stringify(copied))
  const before = readFileSync(path)
  process.env['BABEL_MODEL_POLICY_PATH'] = path
  updateUserSettings({ connections: { review: { id: 'review', provider: 'openrouter', model: current } } })
  const route = resolveChatModelPolicy({ model: 'connection/review/openrouter/deepseek-v4.1-flash-exact' }).policy
  assert.equal(route.providerModelId, current)
  assert.equal(route.requireExactModelId, true)
  assert.ok(route.stagePolicies.every(stage => stage.primaryProviderModelId === current))
  const previousFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = previousFetch })
  let dispatches = 0
  globalThis.fetch = async (_url, init) => {
    dispatches++
    assert.equal(JSON.parse(String(init?.body)).model, current)
    return stream([{ model: old, choices: [{ delta: toolDelta, finish_reason: 'tool_calls' }] }])
  }
  const runner = new ProviderEngine({ provider: 'openrouter', modelId: route.providerModelId,
    requireExactModelId: isExactOpenRouterRoute(route), explicitCredential: 'fixture-only', env: {} })
  let delivered = 0
  await assert.rejects(async () => {
    for await (const event of runner.executeWithToolsStream([{ role: 'user', content: 'fixture' }], [])) {
      if (event.type === 'tool_use') delivered++
    }
  }, ProviderModelIdentityError)
  assert.equal(dispatches, 1)
  assert.equal(delivered, 0)
  assert.deepEqual(readFileSync(path), before)
})

for (const mode of ['native', 'raw-stream', 'structured-stream'] as const) {
  for (const [name, metadata] of [
    ['selected old endpoint', { endpoints: { available: [{ selected: true, model: old }] } }],
    ['successful old attempt', { attempts: [{ status: 200, model: old }] }],
    ['old requested ID', { requested: old }],
  ] as const) {
    for (const [footerName, footer] of [['empty', {}], ['sparse', { pipeline: 'fixture' }], ['exact', { requested: current, model: current }]] as const) {
      test(`${mode} rejects ${name} before a ${footerName} footer can erase it`, async t => {
        const previousFetch = globalThis.fetch
        t.after(() => { globalThis.fetch = previousFetch })
        let dispatches = 0
        globalThis.fetch = async () => {
          dispatches++
          return stream([
            { model: current, openrouter_metadata: metadata, choices: [{ delta: mode === 'native' ? toolDelta : { content: '{"ok":true}' },
              finish_reason: mode === 'native' ? 'tool_calls' : 'stop' }] },
            { openrouter_metadata: footer, choices: [] },
          ])
        }
        const runner = new ProviderEngine({ provider: 'openrouter', modelId: current, requireExactModelId: true,
          explicitCredential: 'fixture-only', env: {} })
        let delivered = 0
        const consume = async (): Promise<void> => {
          if (mode === 'native') {
            for await (const event of runner.executeWithToolsStream([{ role: 'user', content: 'fixture' }], [])) {
              if (event.type === 'tool_use') delivered++
            }
          } else if (mode === 'raw-stream') {
            for await (const _chunk of runner.executeRawStream('fixture')) { /* consume */ }
          } else await runner.execute('fixture', z.object({ ok: z.literal(true) }), { onChunk: () => {} })
        }
        await assert.rejects(consume(), ProviderModelIdentityError)
        assert.equal(delivered, 0)
        assert.equal(dispatches, 1)
      })
    }
  }
}

for (const observed of [old, current]) {
  test('explicit retired 1017 preserves identity guard when observed model is ' + observed, async t => {
    const previousFetch = globalThis.fetch
    t.after(() => { globalThis.fetch = previousFetch })
    globalThis.fetch = async () => stream([{ model: observed, choices: [{ delta: toolDelta, finish_reason: 'tool_calls' }] }])
    const runner = new ProviderEngine({ provider: 'openrouter', modelId: old, explicitCredential: 'fixture-only', env: {} })
    let delivered = 0
    const consume = async (): Promise<void> => {
      for await (const event of runner.executeWithToolsStream([{ role: 'user', content: 'fixture' }], [])) {
        if (event.type === 'tool_use') delivered++
      }
    }
    if (observed === old) await consume()
    else await assert.rejects(consume(), ProviderModelIdentityError)
    assert.equal(delivered, observed === old ? 1 : 0)
    assert.equal(resolveOpenRouterDeepSeekModelId(old), null)
  })
}

test('an ordinary flexible alias keeps flexible attribution across metadata frames', async t => {
  const previousFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = previousFetch })
  globalThis.fetch = async () => stream([
    { model: current, openrouter_metadata: { requested: old }, choices: [{ delta: toolDelta, finish_reason: 'tool_calls' }] },
    { openrouter_metadata: {}, choices: [] },
  ])
  const runner = new ProviderEngine({ provider: 'openrouter', modelId: 'fixture/flexible', explicitCredential: 'fixture-only', env: {} })
  let delivered = 0
  for await (const event of runner.executeWithToolsStream([{ role: 'user', content: 'fixture' }], [])) {
    if (event.type === 'tool_use') delivered++
  }
  assert.equal(delivered, 1)
})

test('existing Desktop bundled policy upgrades picker, Chat, auxiliaries and actual wire together', async t => {
  const root = isolatedProfile(t)
  const desktop = await import(new URL('../../babel-desktop/native/provider-routing.mjs', import.meta.url).href)
  const path = join(root, 'model-policy.json')
  writeFileSync(path, historicalPolicy)
  writeFileSync(join(root, 'desktop-routing.json'), JSON.stringify({ provider: 'openrouter', model: 'deepseek-v4.1-flash-openrouter' }))
  const picker = desktop.qualifiedProviders(root).find((provider: { id: string }) => provider.id === 'openrouter')
  assert.equal(picker.routes.find((route: { id: string }) => route.id === 'deepseek-v4.1-flash-openrouter').modelId, current)
  const env = desktop.applyProviderRoute({}, root)
  for (const [key, value] of Object.entries(env)) process.env[key] = String(value)
  const route = resolveChatModelPolicy({}).policy
  assert.equal(route.providerModelId, current)
  assert.equal(isExactOpenRouterRoute(route), true)
  assert.ok(route.stagePolicies.every(stage => stage.primaryProviderModelId === current))
  assert.equal(env.BABEL_COMPACTION_MODEL, current)
  assert.equal(env.BABEL_DIFF_CRITIC_MODEL, current)
  assert.equal(env.BABEL_DIFF_CRITIC_PRO_MODEL, current)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).models['deepseek-v4.1-flash-openrouter'].model_id, current)
  assert.doesNotThrow(() => desktop.saveProviderRoute({ configDirectory: root, provider: 'openrouter', model: 'deepseek-v4.1-flash-openrouter' }))
  const previousFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = previousFetch })
  let dispatches = 0
  globalThis.fetch = async (_url, init) => {
    dispatches++
    assert.equal(JSON.parse(String(init?.body)).model, current)
    return Response.json({ model: current, choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
  }
  const runner = new ProviderEngine({ provider: 'openrouter', modelId: route.providerModelId,
    requireExactModelId: isExactOpenRouterRoute(route), explicitCredential: 'fixture-only', env: {} })
  assert.equal(await runner.executeRaw('fixture'), 'ok')
  assert.equal(dispatches, 1)
})

test('Desktop preserves external overrides and refuses to rewrite a custom private pin', async t => {
  const root = isolatedProfile(t)
  const desktop = await import(new URL('../../babel-desktop/native/provider-routing.mjs', import.meta.url).href)
  const path = join(root, 'model-policy.json')
  const custom = JSON.parse(historicalPolicy)
  custom.models['deepseek-v4.1-flash-openrouter'].notes.push('Intentional custom pin.')
  writeFileSync(path, JSON.stringify(custom))
  writeFileSync(join(root, 'desktop-routing.json'), JSON.stringify({ provider: 'openrouter', model: 'deepseek-v4.1-flash-openrouter' }))
  const before = readFileSync(path)
  assert.throws(() => desktop.applyProviderRoute({}, root), /custom identity.*exact model ID in Settings/)
  assert.deepEqual(readFileSync(path), before)
  const external = join(root, 'external-policy.json')
  writeFileSync(external, historicalPolicy)
  const externalBefore = readFileSync(external)
  const env = desktop.applyProviderRoute({ BABEL_MODEL_POLICY_PATH: external }, root)
  assert.equal(env.BABEL_MODEL_POLICY_PATH, external)
  assert.equal(env.BABEL_COMPACTION_MODEL, old)
  assert.equal(env.BABEL_DIFF_CRITIC_MODEL, old)
  for (const [key, value] of Object.entries(env)) process.env[key] = String(value)
  const selected = resolveChatModelPolicy({}).policy
  assert.equal(selected.providerModelId, old)
  assert.equal(isExactOpenRouterRoute(selected), true)
  assert.deepEqual(readFileSync(path), before)
  assert.deepEqual(readFileSync(external), externalBefore)
  // A custom old alias can be retained while Settings saves a different exact route.
  const exact = 'openrouter/' + current
  assert.doesNotThrow(() => desktop.saveProviderRoute({ configDirectory: root, provider: 'openrouter', model: exact, manualModelId: current }))
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).models['deepseek-v4.1-flash-openrouter'], custom.models['deepseek-v4.1-flash-openrouter'])
})

test('Desktop refresh preserves an explicitly selected retired manual snapshot', async t => {
  const root = isolatedProfile(t)
  const desktop = await import(new URL('../../babel-desktop/native/provider-routing.mjs', import.meta.url).href)
  const copied = JSON.parse(historicalPolicy)
  const key = 'openrouter/' + old
  const manual = { provider: 'openrouter', model_id: old, tier: 'standard', enabled: true, desktop_manual: true }
  copied.models[key] = manual
  const path = join(root, 'model-policy.json')
  writeFileSync(path, JSON.stringify(copied))
  writeFileSync(join(root, 'desktop-routing.json'), JSON.stringify({ provider: 'openrouter', model: key }))
  const env = desktop.applyProviderRoute({}, root)
  for (const [name, value] of Object.entries(env)) process.env[name] = String(value)
  const selected = resolveChatModelPolicy({}).policy
  assert.equal(selected.providerModelId, old)
  assert.equal(isExactOpenRouterRoute(selected), true)
  assert.ok(selected.stagePolicies.every(stage => stage.primaryProviderModelId === old))
  assert.equal(env.BABEL_COMPACTION_MODEL, old)
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).models[key], manual)
  assert.doesNotThrow(() => desktop.saveProviderRoute({ configDirectory: root, provider: 'openrouter', model: key }))
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).models[key], manual)
})


for (const mode of ['native', 'raw-stream', 'structured-stream'] as const) {
  test('early exact identity rejection records protocol attribution for ' + mode, async t => {
    const previousFetch = globalThis.fetch
    t.after(() => { globalThis.fetch = previousFetch })
    let dispatches = 0
    globalThis.fetch = async () => {
      dispatches++
      return stream([{ model: current, openrouter_metadata: { requested: old }, choices: [{
        delta: mode === 'native' ? toolDelta : { content: '{"ok":true}' },
        finish_reason: mode === 'native' ? 'tool_calls' : 'stop',
      }] }])
    }
    const runner = new ProviderEngine({ provider: 'openrouter', modelId: current, requireExactModelId: true,
      explicitCredential: 'fixture-only', env: {} })
    const completed: import('./runners/base.js').ProviderInvocationCompleted[] = []
    const phases: import('./runners/base.js').ProviderInvocationPhaseEvent[] = []
    const callbacks = { onInvocationCompleted: (event: import('./runners/base.js').ProviderInvocationCompleted) => { completed.push(event) },
      onInvocationPhase: (event: import('./runners/base.js').ProviderInvocationPhaseEvent) => { phases.push(event) } }
    let tools = 0
    await assert.rejects(async () => {
      if (mode === 'native') {
        for await (const event of runner.executeWithToolsStream([{ role: 'user', content: 'fixture' }], [], undefined, undefined, 'auto', callbacks)) {
          if (event.type === 'tool_use') tools++
        }
      } else if (mode === 'raw-stream') {
        for await (const _chunk of runner.executeRawStream('fixture', undefined, undefined, callbacks)) { /* consume */ }
      } else await runner.execute('fixture', z.object({ ok: z.literal(true) }), { ...callbacks, onChunk: () => {} })
    }, ProviderModelIdentityError)
    assert.equal(dispatches, 1)
    assert.equal(tools, 0)
    assert.equal(completed.length, 1)
    const result = completed[0]!
    assert.equal(result.status, 'failed')
    assert.equal(result.failure_stage, 'response_normalization')
    assert.equal(result.failure_class, 'PROTOCOL_ERROR')
    assert.equal(result.normalized_finish_reason, 'PROTOCOL_ERROR')
    assert.equal(result.failure_attribution, 'PROTOCOL_ADAPTER_FAILURE')
    assert.equal(result.retryable, false)
    assert.equal(phases.some(event => event.phase === 'response_normalization_failed'), true)
    assert.equal(phases.some(event => event.phase === 'provider_error'), false)
  })
}
