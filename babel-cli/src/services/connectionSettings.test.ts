import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { updateUserSettings } from '../config/userSettings.js'
import { resolveAskModelPolicyWithLiveGate } from './askAnswer.js'
import { runSmallFixModel } from './smallFixProvider.js'
import { z } from 'zod'
import { runWithPrimaryOnlyFallback } from '../execute.js'

function stageResponse(provider: string, content: string, stream: boolean): Response {
  const message = provider === 'gemini' ? { modelVersion: 'Vendor/ExactCase', candidates: [{ content: { parts: [{ text: content }] }, finishReason: 'STOP' }] }
    : provider === 'anthropic' ? { model: 'Vendor/ExactCase', content: [{ type: 'text', text: content }], stop_reason: 'end_turn' }
    : { model: 'Vendor/ExactCase', choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }
  if (!stream) return new Response(JSON.stringify(message))
  const frames = provider === 'gemini' ? [message] : provider === 'anthropic' ? [
    { type: 'message_start', message: { model: 'Vendor/ExactCase', usage: { input_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: content } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }, { type: 'message_stop' },
  ] : [{ model: 'Vendor/ExactCase', choices: [{ delta: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }]
  return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + (provider === 'openai' || provider === 'openai-compatible' || provider === 'openrouter' ? 'data: [DONE]\n\n' : ''))
}

test('connection selectors retain exact model IDs across ask and small-fix production services', async () => {
  const previous = { state: process.env['BABEL_STATE_DIR'], fetch: globalThis.fetch, key: process.env['FIXTURE_ACCOUNT_KEY'] }
  process.env['BABEL_STATE_DIR'] = mkdtempSync(join(tmpdir(), 'babel-service-connection-'))
  process.env['FIXTURE_ACCOUNT_KEY'] = 'fixture-only'
  try {
    updateUserSettings({ schemaVersion: 1, connections: {
      a: { id: 'a', provider: 'openai', apiKeyEnvVar: 'FIXTURE_ACCOUNT_KEY', model: 'Vendor/ExactCase', contextWindow: 16000, maxOutputTokens: 128 },
      b: { id: 'b', provider: 'gemini', apiKeyEnvVar: 'FIXTURE_ACCOUNT_KEY', model: 'Vendor/ExactCase' },
    }, defaults: { connection: 'a' } })
    for (const [id, provider] of [['a', 'openai'], ['b', 'gemini']]) {
      const policy = resolveAskModelPolicyWithLiveGate({ model: `connection/${id}/Vendor/ExactCase` }, true)
      assert.equal(policy?.provider, provider); assert.equal(policy?.providerModelId, 'Vendor/ExactCase'); assert.equal(policy?.connectionId, id)
    }
    let calls = 0
    globalThis.fetch = async (url, init) => {
      calls++; assert.match(String(url), /api.openai.com/)
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-only')
      const body = JSON.parse(String(init?.body)); assert.equal(body.model, 'Vendor/ExactCase')
      return new Response(JSON.stringify({ model: body.model, choices: [{ message: { content: JSON.stringify({ schema_version: 1, summary: 'Fixture edit', replacement_content: 'fixture result', confidence: 'high' }) }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 4 } }))
    }
    const result = await runSmallFixModel('Return a fixture edit', { appendWaterfallLog: () => {} } as never, { task: 'Fixture edit', model: 'connection/a/Vendor/ExactCase', projectRoot: tmpdir() }, { targetFile: 'fixture.txt' })
    assert.equal(result.modelPolicy?.provider, 'openai'); assert.equal(result.answer.replacement_content, 'fixture result'); assert.equal(calls, 1)
  } finally {
    globalThis.fetch = previous.fetch
    if (previous.state === undefined) delete process.env['BABEL_STATE_DIR']; else process.env['BABEL_STATE_DIR'] = previous.state
    if (previous.key === undefined) delete process.env['FIXTURE_ACCOUNT_KEY']; else process.env['FIXTURE_ACCOUNT_KEY'] = previous.key
  }
})

test('ordinary live stages and admitted children retain explicit certified connection routes', async () => {
  const before = { state: process.env['BABEL_STATE_DIR'], key: process.env['FIXTURE_STAGE_KEY'], fetch: globalThis.fetch }
  process.env['BABEL_STATE_DIR'] = mkdtempSync(join(tmpdir(), 'babel-live-stage-'))
  process.env['FIXTURE_STAGE_KEY'] = 'fixture-only'
  const projectRoot = mkdtempSync(join(tmpdir(), 'babel-live-child-'))
  try {
    const providers = ['openai', 'gemini', 'anthropic', 'openai-compatible'] as const
    updateUserSettings({ connections: Object.fromEntries(providers.map((provider, i) => [`c${i}`, { id: `c${i}`, provider, model: 'Vendor/ExactCase', apiKeyEnvVar: 'FIXTURE_STAGE_KEY', maxOutputTokens: 128, contextWindow: 16384, ...(provider === 'openai-compatible' ? { baseUrl: 'https://inference.example/v1' } : {}) }])), defaults: { budgetUsd: 'unlimited' } })
    let dispatched = 0
    for (const [i, provider] of providers.entries()) {
      globalThis.fetch = async (url, init) => {
        dispatched++
        const content = JSON.stringify({ ok: true })
        return stageResponse(provider, content, String(url).includes(':streamGenerateContent') || JSON.parse(String(init?.body)).stream === true)
      }
      const result = await runWithPrimaryOnlyFallback('Return the fixture object', z.object({ ok: z.boolean() }), { stage: 'planning', model: `connection/c${i}/Vendor/ExactCase`, liveOnly: true })
      assert.equal(result.ok, true)
    }
    assert.equal(dispatched, 4)
    updateUserSettings({ defaults: { budgetUsd: 2 } })
    const { runReadOnlyAgentLoop } = await import('../agent/lanes/readOnlyAgentLoop.js')
    globalThis.fetch = async (_url, init) => { dispatched++; return stageResponse('openai', JSON.stringify({ actions: [{ type: 'finish', summary: 'Fixture completion', verification: [] }] }), JSON.parse(String(init?.body)).stream === true) }
    await runReadOnlyAgentLoop({ verb: 'ask', task: 'Inspect', projectRoot, toolContext: { agentId: 'fixture', runId: 'fixture', babelRoot: projectRoot }, model: 'connection/c0/Vendor/ExactCase', provider: 'live', maxRounds: 1,
      inheritedAllowance: { taskOwnerId: 'stage-child', parentTaskOwnerId: 'stage-parent', remainingCostUsd: 2, costBaselineUsd: 0, maxRounds: 1, deadlineAtMs: null } })
    assert.equal(dispatched, 5)
  } finally {
    globalThis.fetch = before.fetch
    if (before.state === undefined) delete process.env['BABEL_STATE_DIR']; else process.env['BABEL_STATE_DIR'] = before.state
    if (before.key === undefined) delete process.env['FIXTURE_STAGE_KEY']; else process.env['FIXTURE_STAGE_KEY'] = before.key
  }
})

test('saved model choices are remembered per connection and project scope', async () => {
  const { selectConnection, selectModel } = await import('./connectionSettings.js')
  const { resolveEffectiveSettings } = await import('../config/userSettings.js')
  const { rmSync } = await import('node:fs')
  const previous = process.env['BABEL_STATE_DIR']
  const state = mkdtempSync(join(tmpdir(), 'babel-selection-memory-'))
  process.env['BABEL_STATE_DIR'] = state
  try {
    updateUserSettings({ connections: {
      a: { id: 'a', provider: 'openai', model: 'a-original' },
      b: { id: 'b', provider: 'gemini', model: 'b-original' },
    }, defaults: { connection: 'a' } })
    selectModel('a-chosen', { connection: 'a' }, { save: 'user' })
    selectModel('b-chosen', { connection: 'b' }, { save: 'user' })
    assert.equal(selectConnection('a', {}).model, 'a-chosen')
    assert.equal(selectConnection('b', {}).model, 'b-chosen')
    selectModel('a-project', { connection: 'a' }, { save: 'project', projectRoot: join(state, 'project') })
    assert.equal(resolveEffectiveSettings({ env: process.env, projectRoot: join(state, 'project'), session: { connection: 'a' } }).model.value, 'a-project')
    assert.equal(selectConnection('a', {}).model, 'a-chosen')
  } finally {
    if (previous === undefined) delete process.env['BABEL_STATE_DIR']; else process.env['BABEL_STATE_DIR'] = previous
    rmSync(state, { recursive: true, force: true })
  }
})

test('OpenRouter saved alias is preserved while dispatch resolves exact provider model IDs', async () => {
  const { selectModel } = await import('./connectionSettings.js')
  const { resolveChatModelPolicy } = await import('../agent/chatModelPolicy.js')
  const { resolveConnectionModelPolicy } = await import('../config/connectionModelPolicy.js')
  const { resolveModelByKey } = await import('../modelPolicy.js')
  const { readUserSettings } = await import('../config/userSettings.js')
  const { rmSync } = await import('node:fs')
  const previous = process.env['BABEL_STATE_DIR']
  const state = mkdtempSync(join(tmpdir(), 'babel-openrouter-model-alias-'))
  process.env['BABEL_STATE_DIR'] = state
  try {
    updateUserSettings({ connections: { openrouter: { id: 'openrouter', provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1017' } }, defaults: { connection: 'openrouter' } })

    const selected = selectModel('deepseek-v4.1-flash-openrouter', { connection: 'openrouter' }, { save: 'user' })
    assert.equal(selected.model, 'deepseek-v4.1-flash-openrouter')
    assert.equal(readUserSettings().defaults?.model, 'deepseek-v4.1-flash-openrouter')

    // Also repair an existing profile that already persisted the internal key.
    updateUserSettings({ defaults: { connection: 'openrouter', model: 'deepseek-v4.1-flash-openrouter' } })
    const legacy = resolveModelByKey({ key: 'connection/openrouter/deepseek-v4.1-flash-openrouter' })
    assert.equal(legacy.provider, 'openrouter')
    assert.equal(legacy.providerModelId, 'deepseek/deepseek-v4.1-flash-1214')
    assert.equal(resolveChatModelPolicy({}).policy.providerModelId, legacy.providerModelId)

    // Unknown custom provider IDs remain exact, with no provider substitution.
    updateUserSettings({ defaults: { connection: 'openrouter', model: 'vendor/custom-model' } })
    const custom = resolveConnectionModelPolicy(undefined, { models: { 'deepseek-v4.1-flash-openrouter': { provider: 'openrouter', model_id: 'deepseek/deepseek-v4.1-flash-1017', tier: 'standard' } } })
    assert.equal(custom?.providerModelId, 'vendor/custom-model')
  } finally {
    if (previous === undefined) delete process.env['BABEL_STATE_DIR']; else process.env['BABEL_STATE_DIR'] = previous
    rmSync(state, { recursive: true, force: true })
  }
})

test('manual exact-ID selection and status remain available while model policy is missing or corrupt', async () => {
  const { selectModel, connectionStatus } = await import('./connectionSettings.js')
  const { getSetupStatus, runProviderSetup } = await import('./providerSetup.js')
  const { resolveModelByKey } = await import('../modelPolicy.js')
  const previous = {
    state: process.env['BABEL_STATE_DIR'],
    policy: process.env['BABEL_MODEL_POLICY_PATH'],
  }
  const root = mkdtempSync(join(tmpdir(), 'babel-unavailable-model-policy-'))
  const state = join(root, 'state')
  const missing = join(root, 'missing-model-policy.json')
  const corrupt = join(root, 'corrupt-model-policy.json')
  process.env['BABEL_STATE_DIR'] = state
  process.env['BABEL_MODEL_POLICY_PATH'] = missing
  updateUserSettings({
    connections: { saved: { id: 'saved', provider: 'openrouter', model: 'vendor/manual-model' } },
    defaults: { connection: 'saved', model: 'vendor/manual-model' },
  })
  try {
    for (const policyPath of [missing, corrupt]) {
      process.env['BABEL_MODEL_POLICY_PATH'] = policyPath
      if (policyPath === corrupt) writeFileSync(corrupt, '{ malformed', 'utf8')

      const status = connectionStatus()
      assert.equal(status.state, 'action_required')
      assert.equal(status.reason, 'model_policy_unavailable')
      assert.equal(status.requestedModel, 'vendor/manual-model')
      assert.equal(status.resolvedModel, null)
      assert.equal(status.modelPolicy.state, 'unavailable')
      assert.match(status.modelPolicy.reason ?? '', /model policy config/i)

      const selected = selectModel('vendor/manual-model', { connection: 'saved' })
      assert.equal(selected.model, 'vendor/manual-model')
      assert.throws(() => resolveModelByKey({ key: 'connection/saved/vendor/manual-model' }), /model policy config/i)
    }

    process.env['BABEL_MODEL_POLICY_PATH'] = missing
    assert.doesNotThrow(() => getSetupStatus())
    const setup = await runProviderSetup({
      interactive: true,
      question: async () => '0',
      write: () => {},
    })
    assert.equal(setup.cancelled, true)
    assert.equal(setup.state, 'action_required')
  } finally {
    if (previous.state === undefined) delete process.env['BABEL_STATE_DIR']; else process.env['BABEL_STATE_DIR'] = previous.state
    if (previous.policy === undefined) delete process.env['BABEL_MODEL_POLICY_PATH']; else process.env['BABEL_MODEL_POLICY_PATH'] = previous.policy
    rmSync(root, { recursive: true, force: true })
  }
})

test('enterprise policy applies to alias and canonical identity before connection selection or resolution', async () => {
  const { selectModel, connectionStatus } = await import('./connectionSettings.js')
  const { resolveChatModelPolicy } = await import('../agent/chatModelPolicy.js')
  const { resolveModelByKey } = await import('../modelPolicy.js')
  const previous = {
    state: process.env['BABEL_STATE_DIR'],
    policy: process.env['BABEL_MODEL_POLICY_PATH'],
    enterprise: process.env['BABEL_ENTERPRISE_POLICY_PATH'],
    enterpriseUser: process.env['BABEL_ENTERPRISE_POLICY_USER_PATH'],
    enterpriseAdmin: process.env['BABEL_ENTERPRISE_POLICY_ADMIN_PATH'],
    optIn: process.env['BABEL_ENTERPRISE_MODEL_OPT_IN'],
  }
  const root = mkdtempSync(join(tmpdir(), 'babel-connection-enterprise-model-'))
  const policyPath = join(root, 'model-policy.json')
  const enterprisePath = join(root, 'enterprise-policy.json')
  const state = join(root, 'state')
  const alias = 'flash-alias'
  const canonical = 'vendor/flash-1'
  const modelPolicy = {
    version: 2,
    default_tier: 'standard',
    models: {
      [alias]: { provider: 'openrouter', model_id: canonical, tier: 'standard' },
      [canonical]: { provider: 'openrouter', model_id: canonical, tier: 'standard' },
    },
  }
  writeFileSync(policyPath, JSON.stringify(modelPolicy), 'utf8')
  process.env['BABEL_STATE_DIR'] = state
  process.env['BABEL_MODEL_POLICY_PATH'] = policyPath
  process.env['BABEL_ENTERPRISE_POLICY_PATH'] = enterprisePath
  process.env['BABEL_ENTERPRISE_POLICY_USER_PATH'] = join(root, 'missing-user-policy.json')
  delete process.env['BABEL_ENTERPRISE_POLICY_ADMIN_PATH']
  delete process.env['BABEL_ENTERPRISE_MODEL_OPT_IN']
  updateUserSettings({
    connections: { saved: { id: 'saved', provider: 'openrouter', model: canonical } },
    defaults: { connection: 'saved', model: canonical },
  })
  let providerCalls = 0
  const oldFetch = globalThis.fetch
  globalThis.fetch = async () => { providerCalls++; throw new Error('unexpected provider call') }
  try {
    writeFileSync(enterprisePath, JSON.stringify({ schema_version: 1, model_policy: { disallowed_backends: [alias] } }), 'utf8')
    assert.throws(() => selectModel(alias, { connection: 'saved' }), /ENTERPRISE_POLICY.*disallowed/)
    assert.throws(() => resolveModelByKey({ key: `connection/saved/${alias}` }), /ENTERPRISE_POLICY.*disallowed/)
    assert.throws(() => resolveChatModelPolicy({ model: `connection/saved/${alias}` }), /ENTERPRISE_POLICY.*disallowed/)
    const aliasBlocked = connectionStatus({ connection: 'saved', model: alias })
    assert.equal(aliasBlocked.resolvedModel, canonical)
    assert.equal(aliasBlocked.modelPolicy.state, 'blocked')

    writeFileSync(enterprisePath, JSON.stringify({ schema_version: 1, model_policy: { disallowed_backends: [canonical] } }), 'utf8')
    assert.throws(() => selectModel(alias, { connection: 'saved' }), /ENTERPRISE_POLICY.*disallowed/)
    assert.throws(() => resolveModelByKey({ key: `connection/saved/${alias}` }), /ENTERPRISE_POLICY.*disallowed/)
    assert.throws(() => resolveChatModelPolicy({ model: `connection/saved/${alias}` }), /ENTERPRISE_POLICY.*disallowed/)

    writeFileSync(enterprisePath, JSON.stringify({ schema_version: 1, model_policy: { require_explicit_opt_in: [alias] } }), 'utf8')
    assert.throws(() => selectModel(alias, { connection: 'saved' }), /requires enterprise explicit opt-in/)
    process.env['BABEL_ENTERPRISE_MODEL_OPT_IN'] = canonical
    assert.equal(selectModel(alias, { connection: 'saved' }).model, alias)
    assert.equal(resolveModelByKey({ key: `connection/saved/${alias}` }).providerModelId, canonical)
    assert.equal(providerCalls, 0)
  } finally {
    globalThis.fetch = oldFetch
    if (previous.state === undefined) delete process.env['BABEL_STATE_DIR']; else process.env['BABEL_STATE_DIR'] = previous.state
    if (previous.policy === undefined) delete process.env['BABEL_MODEL_POLICY_PATH']; else process.env['BABEL_MODEL_POLICY_PATH'] = previous.policy
    if (previous.enterprise === undefined) delete process.env['BABEL_ENTERPRISE_POLICY_PATH']; else process.env['BABEL_ENTERPRISE_POLICY_PATH'] = previous.enterprise
    if (previous.enterpriseUser === undefined) delete process.env['BABEL_ENTERPRISE_POLICY_USER_PATH']; else process.env['BABEL_ENTERPRISE_POLICY_USER_PATH'] = previous.enterpriseUser
    if (previous.enterpriseAdmin === undefined) delete process.env['BABEL_ENTERPRISE_POLICY_ADMIN_PATH']; else process.env['BABEL_ENTERPRISE_POLICY_ADMIN_PATH'] = previous.enterpriseAdmin
    if (previous.optIn === undefined) delete process.env['BABEL_ENTERPRISE_MODEL_OPT_IN']; else process.env['BABEL_ENTERPRISE_MODEL_OPT_IN'] = previous.optIn
    rmSync(root, { recursive: true, force: true })
  }
})

test('malformed model-policy entry with no string model ID stays unresolved', async () => {
  const { connectionStatus, selectModel } = await import('./connectionSettings.js')
  const previous = { state: process.env['BABEL_STATE_DIR'], policy: process.env['BABEL_MODEL_POLICY_PATH'] }
  const root = mkdtempSync(join(tmpdir(), 'babel-malformed-model-entry-'))
  const state = join(root, 'state')
  const policyPath = join(root, 'model-policy.json')
  writeFileSync(policyPath, JSON.stringify({ models: { broken: { provider: 'openrouter' } } }), 'utf8')
  process.env['BABEL_STATE_DIR'] = state
  process.env['BABEL_MODEL_POLICY_PATH'] = policyPath
  updateUserSettings({
    connections: { saved: { id: 'saved', provider: 'openrouter', model: 'broken' } },
    defaults: { connection: 'saved', model: 'broken' },
  })
  try {
    const status = connectionStatus()
    assert.equal(status.modelPolicy.state, 'unavailable')
    assert.equal(status.resolvedModel, null)
    assert.match(status.modelPolicy.reason ?? '', /non-empty model_id/)
    assert.throws(() => selectModel('broken', { connection: 'saved' }), /non-empty model_id/)
  } finally {
    if (previous.state === undefined) delete process.env['BABEL_STATE_DIR']; else process.env['BABEL_STATE_DIR'] = previous.state
    if (previous.policy === undefined) delete process.env['BABEL_MODEL_POLICY_PATH']; else process.env['BABEL_MODEL_POLICY_PATH'] = previous.policy
    rmSync(root, { recursive: true, force: true })
  }
})

test('Chat, connection resolution and status share catalog validation', async (t) => {
  const { connectionStatus, selectModel } = await import('./connectionSettings.js')
  const { resolveChatModelPolicy } = await import('../agent/chatModelPolicy.js')
  const { resolveModelByKey, resolveModelPolicyBackendKey } = await import('../modelPolicy.js')
  const previous = {
    state: process.env['BABEL_STATE_DIR'],
    policy: process.env['BABEL_MODEL_POLICY_PATH'],
  }
  const root = mkdtempSync(join(tmpdir(), 'babel-model-catalog-container-'))
  const state = join(root, 'state')
  const policyPath = join(root, 'model-policy.json')
  const model = 'vendor/manual-model'
  const key = `connection/saved/${model}`
  const fetch = t.mock.method(globalThis, 'fetch', () => {
    throw new Error('unexpected provider call')
  })
  process.env['BABEL_STATE_DIR'] = state
  process.env['BABEL_MODEL_POLICY_PATH'] = policyPath
  updateUserSettings({
    connections: { saved: { id: 'saved', provider: 'openrouter', model } },
    defaults: { connection: 'saved', model },
  })
  try {
    await t.test('the optional catalog can be omitted', () => {
      writeFileSync(policyPath, JSON.stringify({ version: 2 }), 'utf8')
      assert.equal(resolveModelByKey({ key }).providerModelId, model)
      assert.equal(resolveChatModelPolicy({}).policy.providerModelId, model)
      assert.equal(connectionStatus().modelPolicy.state, 'resolved')
    })

    const malformedCases = [
      { label: 'array document', config: [], error: /model policy config .* must be a JSON object/i },
      ...[null, [], 'not-an-object'].map(models => ({
        label: `models: ${JSON.stringify(models)}`,
        config: { version: 2, models },
        error: /model policy config field "models" must be an object/i,
      })),
    ]
    for (const { label, config, error } of malformedCases) {
      await t.test(label, () => {
        writeFileSync(policyPath, JSON.stringify(config), 'utf8')
        assert.throws(() => resolveModelByKey({ key }), error)
        const status = connectionStatus()
        assert.equal(status.modelPolicy.state, 'unavailable')
        assert.equal(status.reason, 'model_policy_unavailable')
        assert.equal(status.resolvedModel, null)
        assert.throws(() => resolveChatModelPolicy({}), error)
        assert.equal(selectModel(model, { connection: 'saved' }).model, model)
      })
    }

    await t.test('an inherited property name is a custom ID unless the catalog defines it', () => {
      const custom = 'constructor'
      const customKey = `connection/saved/${custom}`
      writeFileSync(policyPath, JSON.stringify({ version: 2, models: {} }), 'utf8')
      assert.equal(selectModel(custom, { connection: 'saved' }).model, custom)
      assert.equal(connectionStatus({ connection: 'saved', model: custom }).resolvedModel, custom)
      assert.equal(resolveModelByKey({ key: customKey }).providerModelId, custom)
      assert.equal(resolveChatModelPolicy({ model: customKey }).policy.providerModelId, custom)
      assert.equal(resolveModelPolicyBackendKey(custom), undefined)

      const models = { [custom]: { provider: 'openrouter', model_id: model, tier: 'standard' } }
      writeFileSync(policyPath, JSON.stringify({ version: 2, models }), 'utf8')
      assert.equal(resolveChatModelPolicy({ model: customKey }).policy.providerModelId, model)
      assert.equal(resolveModelPolicyBackendKey(custom), custom)
    })

    assert.equal(fetch.mock.callCount(), 0)
  } finally {
    if (previous.state === undefined) delete process.env['BABEL_STATE_DIR']; else process.env['BABEL_STATE_DIR'] = previous.state
    if (previous.policy === undefined) delete process.env['BABEL_MODEL_POLICY_PATH']; else process.env['BABEL_MODEL_POLICY_PATH'] = previous.policy
    rmSync(root, { recursive: true, force: true })
  }
})

test('session-only model choices survive switching without changing saved preferences', async () => {
  const { selectConnection, selectModel } = await import('./connectionSettings.js')
  const { readUserSettings } = await import('../config/userSettings.js')
  const { rmSync } = await import('node:fs')
  const previous = process.env['BABEL_STATE_DIR']; const state = mkdtempSync(join(tmpdir(), 'babel-session-model-'))
  process.env['BABEL_STATE_DIR'] = state
  try {
    updateUserSettings({ connections: { a: { id: 'a', provider: 'openai', model: 'a-default' }, b: { id: 'b', provider: 'gemini', model: 'b-default' } }, defaults: { connection: 'a' } })
    let session = selectModel('a-session', { connection: 'a' })
    session = selectConnection('b', session)
    session = selectModel('b-session', session)
    session = selectConnection('a', session)
    assert.equal(session.model, 'a-session')
    assert.equal(selectConnection('b', session).model, 'b-session')
    assert.equal(readUserSettings().connections['a']?.model, 'a-default')
    assert.equal(readUserSettings().defaults?.model, undefined)
  } finally { if (previous === undefined) delete process.env['BABEL_STATE_DIR']; else process.env['BABEL_STATE_DIR'] = previous; rmSync(state, { recursive: true, force: true }) }
})

test('legacy direct DeepSeek model keys do not migrate to the saved OpenRouter connection', async () => {
  const { resolveChatModelPolicy } = await import('../agent/chatModelPolicy.js')
  const { resolveChatDeliberationRunner } = await import('../agent/chatEngineProviderRuntime.js')
  const { resolveModelByKey } = await import('../modelPolicy.js')
  const { rmSync } = await import('node:fs')
  const previous = process.env['BABEL_STATE_DIR']; const directKey = process.env['DEEPSEEK_API_KEY']; const routerKey = process.env['OPENROUTER_API_KEY']; const customKey = process.env['FIXTURE_CUSTOM_DIRECT_KEY']; const previousFetch = globalThis.fetch
  const state = mkdtempSync(join(tmpdir(), 'babel-direct-legacy-'))
  process.env['BABEL_STATE_DIR'] = state
  process.env['DEEPSEEK_API_KEY'] = 'sk-synthetic-direct-key'; process.env['OPENROUTER_API_KEY'] = 'synthetic-router-key'; process.env['FIXTURE_CUSTOM_DIRECT_KEY'] = 'sk-synthetic-custom-key'
  try {
    updateUserSettings({ connections: { or: { id: 'or', provider: 'openrouter', model: 'z-ai/glm-5.3-flash' } }, defaults: { connection: 'or' } })
    for (const model of ['deepseek-v4-flash', 'deepseek-v4-pro']) {
      const policy = resolveChatModelPolicy({ model }).policy
      assert.equal(policy.provider, 'deepseek'); assert.equal(policy.providerModelId, model)
      const governed = resolveModelByKey({ key: model, liveOnly: true, bindStagesToSelectedModel: true })
      assert.equal(governed.provider, 'deepseek'); assert.ok(governed.stagePolicies.every(stage => stage.primaryProvider === 'deepseek' && stage.primaryProviderModelId === model))
      let calls = 0
      globalThis.fetch = async (url, init) => {
        calls++; assert.match(String(url), /^https:\/\/api\.deepseek\.com\//); assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer sk-synthetic-direct-key'); assert.equal(JSON.parse(String(init?.body)).model, model)
        return new Response(`data: ${JSON.stringify({ model, choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
      }
      const runner = resolveChatDeliberationRunner(null, policy); assert.ok(runner.executeWithToolsStream)
      for await (const _event of runner.executeWithToolsStream([{ role: 'user', content: 'fixture' }], [])) { /* drain */ }
      assert.equal(calls, 1)
      globalThis.fetch = async (url, init) => {
        calls++; assert.match(String(url), /^https:\/\/api\.deepseek\.com\//); assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer sk-synthetic-direct-key'); assert.equal(JSON.parse(String(init?.body)).model, model)
        return stageResponse('openai', JSON.stringify({ ok: true }), JSON.parse(String(init?.body)).stream === true)
      }
      const result = await runWithPrimaryOnlyFallback('Return fixture JSON', z.object({ ok: z.boolean() }), { stage: 'planning', model, liveOnly: true })
      assert.equal(result.ok, true); assert.equal(calls, 2)
    }
    updateUserSettings({ connections: { direct: { id: 'direct', provider: 'deepseek', model: 'deepseek-v4-flash', apiKeyEnvVar: 'FIXTURE_CUSTOM_DIRECT_KEY' } }, defaults: { connection: 'direct' } })
    const custom = resolveChatModelPolicy({ model: 'deepseek-v4-flash' }).policy
    assert.equal(custom.connectionId, 'direct'); assert.equal(custom.apiKeyEnvVar, 'FIXTURE_CUSTOM_DIRECT_KEY')
    let customCalls = 0
    globalThis.fetch = async (_url, init) => {
      customCalls++; assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer sk-synthetic-custom-key')
      return stageResponse('openai', 'ok', true)
    }
    const customRunner = resolveChatDeliberationRunner(null, custom); assert.ok(customRunner.executeWithToolsStream)
    for await (const _event of customRunner.executeWithToolsStream([{ role: 'user', content: 'fixture' }], [])) { /* drain */ }
    assert.equal(customCalls, 1)
  } finally {
    globalThis.fetch = previousFetch
    for (const [name, value] of Object.entries({ BABEL_STATE_DIR: previous, DEEPSEEK_API_KEY: directKey, OPENROUTER_API_KEY: routerKey, FIXTURE_CUSTOM_DIRECT_KEY: customKey })) { if (value === undefined) delete process.env[name]; else process.env[name] = value }
    rmSync(state, { recursive: true, force: true })
  }
})

test('interactive connection commands restore session model for each connection', async () => {
  const { handleConnectionCommand } = await import('../commands/connectionCommands.js')
  const { rmSync } = await import('node:fs')
  const previous = process.env['BABEL_STATE_DIR']; const stateDir = mkdtempSync(join(tmpdir(), 'babel-tui-model-'))
  process.env['BABEL_STATE_DIR'] = stateDir
  try {
    updateUserSettings({ connections: { a: { id: 'a', provider: 'openai', model: 'a-default' }, b: { id: 'b', provider: 'gemini', model: 'b-default' } }, defaults: { connection: 'a' } })
    const ctx = { state: { pendingPlanBody: 'retained legacy plan' }, resolveCurrentTarget: () => ({ targetRoot: stateDir }), saveSessionState() {} } as unknown as import('../interactive/context.js').ReplContext
    await handleConnectionCommand(ctx, 'provider', ['use', 'a'])
    await handleConnectionCommand(ctx, 'model', ['use', 'vendor/a-exact'])
    await handleConnectionCommand(ctx, 'provider', ['use', 'b'])
    await handleConnectionCommand(ctx, 'model', ['use', 'vendor/b-exact'])
    await handleConnectionCommand(ctx, 'provider', ['use', 'a'])
    assert.equal(ctx.state.model, 'connection/a/vendor/a-exact')
    assert.equal(ctx.state.resolvedModelId, 'vendor/a-exact')
    await handleConnectionCommand(ctx, 'provider', ['use', 'b'])
    assert.equal(ctx.state.model, 'connection/b/vendor/b-exact')
    assert.equal(ctx.state.pendingPlanBody, 'retained legacy plan')
  } finally { if (previous === undefined) delete process.env['BABEL_STATE_DIR']; else process.env['BABEL_STATE_DIR'] = previous; rmSync(stateDir, { recursive: true, force: true }) }
})

test('slash shortcuts select scoped catalog models and explicit provider routes', async () => {
  const { handleCommand } = await import('../interactive/commands.js')
  const { resolveConnectionModelPolicy } = await import('../config/connectionModelPolicy.js')
  const { resolveChatDeliberationRunner } = await import('../agent/chatEngineProviderRuntime.js')
  const { rmSync } = await import('node:fs')
  const previous = process.env['BABEL_STATE_DIR']; const previousKey = process.env['FIXTURE_SHORTCUT_KEY']; const previousFetch = globalThis.fetch
  const stateDir = mkdtempSync(join(tmpdir(), 'babel-tui-shortcuts-'))
  process.env['BABEL_STATE_DIR'] = stateDir
  process.env['FIXTURE_SHORTCUT_KEY'] = 'fixture-only'
  try {
    updateUserSettings({ connections: {
      openrouter: { id: 'openrouter', provider: 'openrouter', model: 'z-ai/glm-5.3-flash', apiKeyEnvVar: 'FIXTURE_SHORTCUT_KEY' },
      cc: { id: 'cc', provider: 'command-code', model: 'vendor/cc-model', apiKeyEnvVar: 'FIXTURE_SHORTCUT_KEY' },
    } })
    const ctx = { state: {}, resolveCurrentTarget: () => ({ targetRoot: stateDir }), saveSessionState() {} } as unknown as import('../interactive/context.js').ReplContext
    const assertDispatch = async (endpoint: string, model: string) => {
      let calls = 0
      globalThis.fetch = async (url, init) => {
        calls++; assert.equal(String(url), endpoint); assert.equal(JSON.parse(String(init?.body)).model, model)
        return new Response(`data: ${JSON.stringify({ model, choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
      }
      const policy = resolveConnectionModelPolicy(ctx.state.model); assert.ok(policy)
      const runner = resolveChatDeliberationRunner(null, policy)
      assert.ok(runner.executeWithToolsStream)
      for await (const _event of runner.executeWithToolsStream([{ role: 'user', content: 'fixture' }], [])) { /* drain */ }
      assert.equal(calls, 1)
    }
    await handleCommand(ctx, '/provider openrouter')
    assert.equal(ctx.state.connectionId, 'openrouter')
    await handleCommand(ctx, '/model glm-5.3-flash')
    assert.equal(ctx.state.model, 'connection/openrouter/z-ai/glm-5.3-flash')
    await assertDispatch('https://openrouter.ai/api/v1/chat/completions', 'z-ai/glm-5.3-flash')
    await handleCommand(ctx, '/model openrouter:deepseek-pro')
    assert.equal(ctx.state.model, 'connection/openrouter/deepseek/deepseek-v4-pro')
    await handleCommand(ctx, '/model commandcode:vendor/cc-model')
    assert.equal(ctx.state.model, 'connection/cc/vendor/cc-model')
    await assertDispatch('https://api.commandcode.ai/provider/v1/chat/completions', 'vendor/cc-model')
    updateUserSettings({ connections: { cc2: { id: 'cc2', provider: 'command-code', model: 'vendor/other' } } })
    await handleCommand(ctx, '/model commandcode:vendor/other')
    assert.equal(ctx.state.model, 'connection/cc/vendor/cc-model', 'ambiguous provider must not switch accounts')
    await handleCommand(ctx, '/model unknown-short-name')
    assert.equal(ctx.state.model, 'connection/cc/vendor/cc-model', 'unknown short name must not silently select a model')
  } finally { globalThis.fetch = previousFetch; if (previousKey === undefined) delete process.env['FIXTURE_SHORTCUT_KEY']; else process.env['FIXTURE_SHORTCUT_KEY'] = previousKey; if (previous === undefined) delete process.env['BABEL_STATE_DIR']; else process.env['BABEL_STATE_DIR'] = previous; rmSync(stateDir, { recursive: true, force: true }) }
})

test('saving a connection also remembers its active model when switching later', async () => {
  const { selectConnection, selectModel } = await import('./connectionSettings.js')
  const { rmSync } = await import('node:fs')
  const previous = process.env['BABEL_STATE_DIR']; const state = mkdtempSync(join(tmpdir(), 'babel-save-connection-'))
  process.env['BABEL_STATE_DIR'] = state
  try {
    updateUserSettings({ connections: { a: { id: 'a', provider: 'openai', model: 'a-original' }, b: { id: 'b', provider: 'gemini', model: 'b-original' } }, defaults: { connection: 'a' } })
    const session = selectModel('a-selected', { connection: 'a' })
    selectConnection('a', session, { save: 'user' })
    selectConnection('b', {}, { save: 'user' })
    assert.equal(selectConnection('a', {}).model, 'a-selected')
  } finally { if (previous === undefined) delete process.env['BABEL_STATE_DIR']; else process.env['BABEL_STATE_DIR'] = previous; rmSync(state, { recursive: true, force: true }) }
})

test('OpenRouter catalog lists requested exact targets with source and unverified qualification', async () => {
  const { listConnectionModels } = await import('./connectionSettings.js')
  const { rmSync } = await import('node:fs')
  const previous = process.env['BABEL_STATE_DIR']; const state = mkdtempSync(join(tmpdir(), 'babel-catalog-'))
  process.env['BABEL_STATE_DIR'] = state
  try {
    updateUserSettings({ connections: { router: { id: 'router', provider: 'openrouter', model: 'z-ai/glm-5.3-flash' } }, defaults: { connection: 'router' } })
    const models = listConnectionModels({}, process.cwd()).models
    for (const id of ['z-ai/glm-5.3-flash', 'deepseek/deepseek-v4.1-flash-1214', 'xiaomi/mimo-v2.6-flash']) {
      const entry = models.find(model => model.id === id)
      assert.ok(entry, `exact model ${id} must be listed`)
      assert.ok(entry.sourceUrl)
      assert.equal(entry.qualification, 'unverified')
    }
    assert.equal(models.find(model => model.id === 'xiaomi/mimo-v2.6-flash')?.nativeToolUse, true)
    assert.equal(models.find(model => model.id === 'deepseek/deepseek-v4.1-flash-1214')?.nativeToolUse, true)
    assert.equal(models.find(model => model.id === 'z-ai/glm-5.3-flash')?.contextWindow, 1310720)
    assert.equal(models.find(model => model.id === 'xiaomi/mimo-v2.6-flash')?.contextWindow, 1050000)
  } finally { if (previous === undefined) delete process.env['BABEL_STATE_DIR']; else process.env['BABEL_STATE_DIR'] = previous; rmSync(state, { recursive: true, force: true }) }
})

test('CommandCode catalog exposes the explicit documented qualification candidates', async () => {
  const { listConnectionModels } = await import('./connectionSettings.js')
  const { rmSync } = await import('node:fs')
  const previous = process.env['BABEL_STATE_DIR']; const state = mkdtempSync(join(tmpdir(), 'babel-commandcode-catalog-'))
  process.env['BABEL_STATE_DIR'] = state
  try {
    updateUserSettings({ connections: { cc: { id: 'cc', provider: 'command-code', model: 'deepseek/deepseek-v4.1-flash' } }, defaults: { connection: 'cc' } })
    const models = listConnectionModels({}, process.cwd()).models
    for (const id of ['deepseek/deepseek-v4.1-flash', 'z-ai/glm-5.3-flash']) {
      const entry = models.find(model => model.id === id)
      assert.ok(entry, `CommandCode model ${id} must be listed`)
      assert.equal(entry.sourceUrl, id === 'deepseek/deepseek-v4.1-flash'
        ? 'https://commandcode.ai/models/deepseek-v4-1-flash' : 'https://api.commandcode.ai/provider/v1/models')
      assert.equal(entry.qualification, 'unverified')
    }
    const { resolveModelByKey } = await import('../modelPolicy.js')
    const selected = resolveModelByKey({ key: 'connection/cc/z-ai/glm-5.3-flash' })
    assert.equal(selected.provider, 'command-code')
    assert.equal(selected.nativeToolUseUnverified, true)
    assert.equal(selected.waterfall[0]?.nativeToolUseUnverified, true)
    assert.ok(selected.stagePolicies.every(stage => stage.orderedBackends.every(backend => backend.nativeToolUseUnverified === true)))
    const known = resolveModelByKey({ key: 'connection/cc/deepseek/deepseek-v4.1-flash' })
    // The explicit CommandCode deepseek route is admitted with native tools;
    // catalog listing still reports qualification as unverified.
    assert.equal(known.nativeToolUse, true); assert.equal(known.nativeToolUseUnverified, undefined)
    const { resolveConnectionModelPolicy } = await import('../config/connectionModelPolicy.js')
    const explicitKnown = resolveConnectionModelPolicy('connection/cc/z-ai/glm-5.3-flash', { models: { fixture: { provider: 'command-code', model_id: 'z-ai/glm-5.3-flash', tier: 'standard', native_tool_use: true } } })
    assert.equal(explicitKnown?.nativeToolUse, true); assert.equal(explicitKnown?.waterfall[0]?.nativeToolUse, true)
    const conflict = resolveConnectionModelPolicy('connection/cc/z-ai/glm-5.3-flash', { models: { fixture: { provider: 'command-code', model_id: 'z-ai/glm-5.3-flash', tier: 'standard', native_tool_use: true, native_tool_use_unverified: true } } })
    assert.equal(conflict?.nativeToolUse, undefined)
    assert.equal(conflict?.nativeToolUseUnverified, true)
  } finally { if (previous === undefined) delete process.env['BABEL_STATE_DIR']; else process.env['BABEL_STATE_DIR'] = previous; rmSync(state, { recursive: true, force: true }) }
})

test('explicit model-policy keys are not rebound to an unrelated selected connection', async () => {
  const { resolveChatModelPolicy } = await import('../agent/chatModelPolicy.js')
  const { rmSync } = await import('node:fs')
  const keys = ['BABEL_STATE_DIR', 'BABEL_DESKTOP_PROVIDER', 'BABEL_DESKTOP_MODEL_ROUTE', 'BABEL_CONNECTION',
    'BABEL_MODEL', 'BABEL_MODEL_POLICY_PATH', 'BABEL_OFFLINE', 'BABEL_LITE_OFFLINE'] as const
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  const state = mkdtempSync(join(tmpdir(), 'babel-explicit-policy-key-'))
  for (const key of keys) delete process.env[key]
  process.env['BABEL_STATE_DIR'] = state
  try {
    updateUserSettings({
      connections: { cc: { id: 'cc', provider: 'command-code', model: 'deepseek/deepseek-v4.1-flash' } },
      defaults: { connection: 'cc', model: 'deepseek/deepseek-v4.1-flash' },
    })
    const openrouter = resolveChatModelPolicy({ model: 'deepseek-v4-flash-openrouter' }).policy
    assert.equal(openrouter.provider, 'openrouter')
    assert.equal(openrouter.providerModelId, 'deepseek/deepseek-v4-flash-0731')
    const generic = resolveChatModelPolicy({ model: 'deepseek' }).policy
    assert.equal(generic.provider, 'openrouter')
    assert.equal(generic.providerModelId, 'deepseek/deepseek-v4.1-flash-1214')

    updateUserSettings({
      connections: { router: { id: 'router', provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash-1017' } },
      defaults: { connection: 'router', model: 'deepseek/deepseek-v4.1-flash-1017' },
    })
    const selected = resolveChatModelPolicy({ model: 'deepseek-v4.1-flash-openrouter' }).policy
    assert.equal(selected.provider, 'openrouter')
    assert.equal(selected.connectionId, 'router')
    assert.equal(selected.providerModelId, 'deepseek/deepseek-v4.1-flash-1214')
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
    rmSync(state, { recursive: true, force: true })
  }
})

test('saved OpenRouter policy keys retain exact attribution across selection, persistence and tool transports', async t => {
  const { resolveChatModelPolicy } = await import('../agent/chatModelPolicy.js')
  const { resolveChatDeliberationRunner, resolveChatFallbackRunner, resolveChatSynthesisRunner } = await import('../agent/chatEngineProviderRuntime.js')
  const { resolveModelByKey } = await import('../modelPolicy.js')
  const { resolveConnectionModelPolicy } = await import('../config/connectionModelPolicy.js')
  const { createProviderRunner } = await import('../runners/providerEngine.js')
  const { OpenRouterApiRunner } = await import('../runners/openRouterApi.js')
  const { parseChatTurn } = await import('../agent/chatToolDefinitions.js')
  const key = 'openrouter/mimo-v2.6-flash-exact'
  const model = 'xiaomi/mimo-v2.6-flash'
  const state = mkdtempSync(join(tmpdir(), 'babel-account-attribution-'))
  const before = { fetch: globalThis.fetch, state: process.env['BABEL_STATE_DIR'], credential: process.env['FIXTURE_ROUTER_KEY'] }
  t.after(() => {
    globalThis.fetch = before.fetch
    if (before.state === undefined) delete process.env['BABEL_STATE_DIR']; else process.env['BABEL_STATE_DIR'] = before.state
    if (before.credential === undefined) delete process.env['FIXTURE_ROUTER_KEY']; else process.env['FIXTURE_ROUTER_KEY'] = before.credential
    rmSync(state, { recursive: true, force: true })
  })
  process.env['BABEL_STATE_DIR'] = state
  process.env['FIXTURE_ROUTER_KEY'] = 'fixture-only'
  updateUserSettings({ connections: { saved: { id: 'saved', provider: 'openrouter', apiKeyEnvVar: 'FIXTURE_ROUTER_KEY', model: key } },
    defaults: { connection: 'saved' } })

  const selected = resolveChatModelPolicy({ model: key }).policy
  const routes = [
    selected, resolveChatModelPolicy({ model: 'connection/saved/' + key }).policy,
    resolveChatModelPolicy({}).policy, resolveModelByKey({ key: selected.resolvedBackendKey }),
    // Canonical selectors written by earlier profiles.
    resolveModelByKey({ key: 'connection/saved/' + model }),
  ]
  const input = { path: 'fixture', content: '' }
  const action = { type: 'tool_calls', actions: [{ type: 'write_file', ...input }] }
  const payload = JSON.stringify(action)
  let observed: string | undefined
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    assert.equal(body.model, model)
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-only')
    const call = { index: 0, id: 'edit', type: 'function', function: { name: 'write_file', arguments: JSON.stringify(input) } }
    const choice = body.stream ? { delta: { tool_calls: [call] }, finish_reason: 'tool_calls' }
      : { message: { content: payload }, finish_reason: 'stop' }
    const frame = { model: observed, choices: [{ index: 0, ...choice }], usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 } }
    return body.stream ? new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } }) : Response.json(frame)
  }
  const flexible = createProviderRunner({ provider: 'openrouter', modelId: model, apiKeyEnvVar: 'FIXTURE_ROUTER_KEY' })
  const concrete = new OpenRouterApiRunner(model, {}, { apiKeyEnvVar: 'FIXTURE_ROUTER_KEY' })
  for (const route of routes) {
    assert.equal(route.providerModelId, model)
    const runner = resolveChatDeliberationRunner(null, route)
    const inputs: unknown[] = []
    const stream = async () => {
      for await (const event of runner.executeWithToolsStream([{ role: 'user', content: 'edit' }], [])) {
        if (event.type === 'tool_use') inputs.push(event.input)
      }
    }
    for (observed of [undefined, 'substituted']) {
      await assert.rejects(stream(), /model mismatch|MODEL_ATTRIBUTION_FAILURE/)
      assert.deepEqual(inputs, [])
      await assert.rejects(runner.executeRaw('edit').then(parseChatTurn), /model mismatch|MODEL_ATTRIBUTION_FAILURE/)
    }
    observed = model
    await stream()
    assert.deepEqual(inputs, [input])
    assert.deepEqual(parseChatTurn(await runner.executeRaw('edit')), action)
    assert.equal(resolveChatFallbackRunner(null, { fallbackModel: 'alternate' }, route), null)
    assert.notEqual(resolveChatDeliberationRunner(flexible, route), flexible)
    assert.notEqual(resolveChatSynthesisRunner(concrete, route), concrete)
  }
  // Account and model alone do not determine the contract. A separately
  // configured flexible alias may point at the same provider model.
  const alias = resolveConnectionModelPolicy('connection/saved/flexible', { models: {
    [key]: { provider: 'openrouter', model_id: model, tier: 'standard' },
    flexible: { provider: 'openrouter', model_id: model, tier: 'standard' },
  } })
  assert.ok(alias)
  observed = 'dated-snapshot-alias'
  const pinned = resolveChatDeliberationRunner(null, selected)
  assert.deepEqual(parseChatTurn(await resolveChatDeliberationRunner(pinned, alias).executeRaw('edit')), action)
  const fallback = resolveChatFallbackRunner(flexible, { fallbackModel: key }, alias)
  assert.ok(fallback)
  await assert.rejects(fallback.executeRaw('edit').then(parseChatTurn), /model mismatch|MODEL_ATTRIBUTION_FAILURE/)

  const { makeChatRunner } = await import('../agent/chatEngineObservability.js')
  const { resolveOrCreateCriticRunner } = await import('../agent/chatEngineCriticBudget.js')
  const { ModelRouter } = await import('../agent/modelRouter.js')
  for (const provider of [undefined, 'openrouter']) {
    const phase = makeChatRunner(selected.resolvedBackendKey, provider)
    const critic = resolveOrCreateCriticRunner(selected.resolvedBackendKey, flexible, () => flexible, provider).runner
    for (const runner of [phase, critic]) await assert.rejects(runner.executeRaw('edit'), /model mismatch/)
  }
  const routerKey = process.env['OPENROUTER_API_KEY']
  try {
    process.env['OPENROUTER_API_KEY'] = 'fixture-router-key'
    assert.equal(new ModelRouter().resolve(key).runner.explicitlyRequiresExactModelId, true)
  } finally {
    if (routerKey === undefined) delete process.env['OPENROUTER_API_KEY']; else process.env['OPENROUTER_API_KEY'] = routerKey
  }

  // A rejected account response must not become a successful retry, an
  // alternate model's result or a replacement candidate on another lane.
  let requests = 0
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    assert.equal(body.model, model)
    requests++
    const content = JSON.stringify(body.stream ? { ok: true } : {
      schema_version: 1, summary: 'Fixture edit', replacement_content: 'replacement', confidence: 'high',
    })
    return stageResponse('openrouter', content, body.stream === true)
  }
  await assert.rejects(runWithPrimaryOnlyFallback('Return a plan', z.object({ ok: z.boolean() }),
    { stage: 'planning', model: selected.resolvedBackendKey, liveOnly: true }), /model mismatch/)
  assert.equal(requests, 1)
  await assert.rejects(runSmallFixModel('Return an edit', { appendWaterfallLog: () => {} } as never,
    { task: 'Edit', model: selected.resolvedBackendKey, projectRoot: state }, { targetFile: 'fixture.txt' }), /model mismatch/)
  assert.equal(requests, 2)
})
