import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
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

const current = 'deepseek/deepseek-v4.1-flash-1214'
const old = 'deepseek/deepseek-v4.1-flash-1017'
const policy = JSON.parse(readFileSync(new URL('../../config/model-policy.json', import.meta.url), 'utf8'))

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
