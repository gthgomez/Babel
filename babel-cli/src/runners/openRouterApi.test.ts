import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { z } from 'zod'
import type { ResolvedExecutionEnvelope } from '../intelligence/types.js'
import { OpenRouterApiRunner } from './openRouterApi.js'

const originalFetch = globalThis.fetch

test('OpenRouter carries reported and withheld billing through buffered and native streaming receivers', async () => {
  const model = 'deepseek/deepseek-v4.1-flash'
  for (const cost of [0, 0.0031, null]) {
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost }
    for (const mode of ['buffered', 'native', 'structured_stream']) {
      globalThis.fetch = (async () => mode !== 'buffered'
        ? new Response(`data: ${JSON.stringify({ model, provider: 'FixtureProvider', choices: [{ delta: { content: mode === 'native' ? 'fixture' : '{"ok":true}' }, finish_reason: 'stop' }], usage })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
        : new Response(JSON.stringify({ model, provider: 'FixtureProvider', choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }], usage }))) as typeof fetch
      const runner = new OpenRouterApiRunner(model, { maxTokens: 100 }, { env: { OPENROUTER_API_KEY: 'synthetic-fixture-key' } })
      if (mode === 'native') {
        for await (const _event of runner.executeWithToolsStream([{ role: 'user', content: 'Reply' }], [])) { /* consume actual receiver */ }
      } else await runner.execute('Reply', z.object({ ok: z.literal(true) }), mode === 'structured_stream' ? { onChunk: () => {} } : undefined)
      assert.equal(runner.getLastInvocationMetadata()?.estimated_cost_usd, cost)
      assert.equal(runner.getLastInvocationMetadata()?.provider_reported_total_charge_usd, cost)
      assert.equal(runner.getLastInvocationMetadata()?.cost_precision, cost === null ? 'unknown' : 'exact')
      assert.equal(runner.getLastInvocationMetadata()?.observed_model_id, model)
      assert.equal(runner.getLastInvocationMetadata()?.total_tokens, 15)
    }
  }
})
const originalRoutingEnv = {
  allowFallbacks: process.env['BABEL_OPENROUTER_ALLOW_FALLBACKS'],
  requireParameters: process.env['BABEL_OPENROUTER_REQUIRE_PARAMETERS'],
  providerOrder: process.env['BABEL_OPENROUTER_PROVIDER_ORDER'],
}

test.afterEach(() => {
  globalThis.fetch = originalFetch
  for (const [key, value] of [
    ['BABEL_OPENROUTER_ALLOW_FALLBACKS', originalRoutingEnv.allowFallbacks],
    ['BABEL_OPENROUTER_REQUIRE_PARAMETERS', originalRoutingEnv.requireParameters],
    ['BABEL_OPENROUTER_PROVIDER_ORDER', originalRoutingEnv.providerOrder],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

test('OpenRouter uses the declared credential variable and sampling body', async () => {
  let observedUrl = ''
  let observedAuthorization = ''
  let observedMetadataHeader = ''
  let postedBody = ''
  let startedEvent: any
  let observedBody: Record<string, unknown> = {}
  globalThis.fetch = (async (input, init) => {
    observedUrl = String(input)
    observedAuthorization = String((init?.headers as Record<string, string>)?.Authorization ?? '')
    observedMetadataHeader = String((init?.headers as Record<string, string>)?.['X-OpenRouter-Metadata'] ?? '')
    postedBody = String(init?.body ?? '')
    observedBody = JSON.parse(postedBody) as Record<string, unknown>
    return new Response(
      JSON.stringify({
        model: 'example/fixed-model',
        provider: 'ExampleProvider',
        choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
      { status: 200 },
    )
  }) as typeof fetch

  const runner = new OpenRouterApiRunner(
    'example/fixed-model',
    { maxTokens: 321, temperature: 0.25 },
    { apiKeyEnvVar: 'CUSTOM_ROUTER_KEY', env: { CUSTOM_ROUTER_KEY: 'synthetic-router-key' } },
  )
  const result = await runner.execute('respond', z.object({ ok: z.literal(true) }), {
    onInvocationStarted: (event) => { startedEvent = event },
  })

  assert.deepEqual(result, { ok: true })
  assert.equal(observedUrl, 'https://openrouter.ai/api/v1/chat/completions')
  assert.equal(observedAuthorization, 'Bearer synthetic-router-key')
  assert.equal(observedMetadataHeader, 'enabled')
  assert.equal(observedBody.model, 'example/fixed-model')
  assert.equal(observedBody.max_tokens, 321)
  assert.equal(observedBody.temperature, 0.25)
  assert.equal(startedEvent.input_bytes, Buffer.byteLength(postedBody, 'utf8'))
  assert.equal(startedEvent.input_digest, createHash('sha256').update(postedBody, 'utf8').digest('hex'))
  assert.equal(startedEvent.accounting_kind, 'exact_serialized_body')
  assert.notEqual(startedEvent.request_id, startedEvent.attempt_id)
  assert.equal(startedEvent.context_limit_tokens, null)
  assert.equal(startedEvent.context_limit_source, 'unknown')
  const metadata = runner.getLastInvocationMetadata()
  assert.equal(metadata?.provider, 'openrouter')
  assert.equal(metadata?.provider_model_id, 'example/fixed-model')
  assert.equal(metadata?.requested_model_id, 'example/fixed-model')
  assert.equal(metadata?.normalized_model_id, 'example/fixed-model')
  assert.equal(metadata?.sent_model_id, 'example/fixed-model')
  assert.equal(metadata?.observed_model_id, 'example/fixed-model')
  assert.equal(metadata?.upstream_provider, 'ExampleProvider')
  assert.equal(metadata?.prompt_tokens, 10)
  assert.equal(metadata?.completion_tokens, 5)
})

test('OpenRouter telemetry reports the OpenRouter retry provider and pinned cost', async () => {
  let attempts = 0
  const retryProviders: string[] = []
  const postedBodies: string[] = []
  let startedEvent: any
  globalThis.fetch = (async (_input, init) => {
    attempts += 1
    postedBodies.push(String(init?.body ?? ''))
    if (attempts === 1) return new Response('busy', { status: 503 })
    return new Response(
      JSON.stringify({
        model: 'z-ai/glm-5.3-flash',
        provider: 'ExampleProvider',
        choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000, total_tokens: 2_000_000 },
      }),
      { status: 200 },
    )
  }) as typeof fetch

  const runner = new OpenRouterApiRunner(
    'z-ai/glm-5.3-flash',
    { maxTokens: 321, temperature: 0.25 },
    { env: { OPENROUTER_API_KEY: 'synthetic-router-key' } },
  )
  await runner.execute(
    'respond',
    z.object({ ok: z.literal(true) }),
    {
      onRetry: (event) => retryProviders.push(event.provider),
      onInvocationStarted: (event) => { startedEvent = event },
    },
  )

  assert.deepEqual(retryProviders, ['openrouter'])
  assert.equal(postedBodies.length, 2)
  assert.equal(postedBodies[0], postedBodies[1])
  assert.equal(startedEvent.input_bytes, Buffer.byteLength(postedBodies[0]!, 'utf8'))
  assert.equal(startedEvent.input_digest, createHash('sha256').update(postedBodies[0]!, 'utf8').digest('hex'))
  assert.notEqual(startedEvent.request_id, startedEvent.attempt_id)
  assert.equal(startedEvent.context_limit_tokens, 1_310_720)
  assert.equal(startedEvent.context_limit_source, 'policy')
  assert.equal(runner.getLastInvocationMetadata()?.observed_model_id, 'z-ai/glm-5.3-flash')
  assert.equal(runner.getLastInvocationMetadata()?.upstream_provider, 'ExampleProvider')
  assert.equal(runner.getLastInvocationMetadata()?.estimated_cost_usd, 0.325)
})

test('scientific OpenRouter routing disables silent upstream fallback', async () => {
  let observedBody: Record<string, unknown> = {}
  globalThis.fetch = (async (_input, init) => {
    observedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    return new Response(JSON.stringify({
      model: 'deepseek/deepseek-v4-flash-0731',
      openrouter_metadata: {
        endpoints: { available: [{ provider: 'ExampleProvider', selected: true }] },
      },
      choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
    }), { status: 200 })
  }) as typeof fetch

  const runner = new OpenRouterApiRunner(
    'deepseek/deepseek-v4-flash-0731',
    {},
    {
      env: {
        OPENROUTER_API_KEY: 'synthetic-router-key',
        BABEL_OPENROUTER_ALLOW_FALLBACKS: '0',
        BABEL_OPENROUTER_REQUIRE_PARAMETERS: '1',
        BABEL_OPENROUTER_PROVIDER_ORDER: 'OpenInference,DeepInfra',
      },
    },
  )
  await runner.execute('respond', z.object({ ok: z.literal(true) }))

  assert.deepEqual(observedBody.provider, {
    allow_fallbacks: false,
    require_parameters: true,
    order: ['OpenInference', 'DeepInfra'],
  })
  assert.equal(runner.getLastInvocationMetadata()?.upstream_provider, 'ExampleProvider')
})

test('OpenRouter streaming telemetry preserves the observed model id', async () => {
  globalThis.fetch = (async () =>
    new Response(
      [
        'data: {"model":"z-ai/glm-5.3-flash","provider":"ExampleProvider","choices":[{"delta":{"content":"hello"}}]}',
        'data: {"model":"z-ai/glm-5.3-flash","provider":"ExampleProvider","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}}',
        'data: [DONE]',
        '',
      ].join('\n'),
      { status: 200 },
    )) as typeof fetch

  const runner = new OpenRouterApiRunner(
    'z-ai/glm-5.3-flash',
    {},
    { env: { OPENROUTER_API_KEY: 'synthetic-router-key' } },
  )
  let text = ''
  const phases: string[] = []
  for await (const chunk of runner.executeRawStream('respond', undefined, undefined, {
    onInvocationPhase: (event) => phases.push(event.phase),
  })) {
    text += chunk
  }

  assert.equal(text, 'hello')
  const metadata = runner.getLastInvocationMetadata()
  assert.equal(metadata?.provider, 'openrouter')
  assert.equal(metadata?.sent_model_id, 'z-ai/glm-5.3-flash')
  assert.equal(metadata?.observed_model_id, 'z-ai/glm-5.3-flash')
  assert.equal(metadata?.upstream_provider, 'ExampleProvider')
  for (const phase of ['request_created', 'request_dispatched', 'response_started', 'first_byte', 'stream_completed', 'response_normalized']) {
    assert.ok(phases.includes(phase), `missing provider phase ${phase}`)
  }
})

test('OpenRouter exact GLM route rejects a different observed model', async () => {
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        model: 'z-ai/another-model',
        choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
      }),
      { status: 200 },
    )) as typeof fetch

  const runner = new OpenRouterApiRunner(
    'z-ai/glm-5.3-flash',
    {},
    { env: { OPENROUTER_API_KEY: 'synthetic-router-key' } },
  )
  await assert.rejects(
    () => runner.execute('respond', z.object({ ok: z.literal(true) })),
    /refusing model substitution/,
  )
})

test('OpenRouter exact GLM route rejects a missing observed model identity', async () => {
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
      }),
      { status: 200 },
    )) as typeof fetch

  const runner = new OpenRouterApiRunner(
    'z-ai/glm-5.3-flash',
    {},
    { env: { OPENROUTER_API_KEY: 'synthetic-router-key' } },
  )
  await assert.rejects(
    () => runner.execute('respond', z.object({ ok: z.literal(true) })),
    /omitted observed model identity/,
  )
})

test('OpenRouter exact DeepSeek route pins the full provider model id', async () => {
  let observedBody: Record<string, unknown> = {}
  globalThis.fetch = (async (input, init) => {
    observedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    return new Response(
      JSON.stringify({
        model: 'deepseek/deepseek-v4-flash-0731',
        choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
      }),
      { status: 200 },
    )
  }) as typeof fetch

  const runner = new OpenRouterApiRunner(
    'deepseek/deepseek-v4-flash-0731',
    {},
    { env: { OPENROUTER_API_KEY: 'synthetic-router-key' } },
  )
  await runner.execute('respond', z.object({ ok: z.literal(true) }))

  assert.equal(observedBody.model, 'deepseek/deepseek-v4-flash-0731')
  assert.equal(runner.getLastInvocationMetadata()?.observed_model_id, 'deepseek/deepseek-v4-flash-0731')
})

test('OpenRouter exact DeepSeek route rejects observed model substitution', async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({
    model: 'deepseek/deepseek-v4-pro',
    choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
  }), { status: 200 })) as typeof fetch

  const runner = new OpenRouterApiRunner(
    'deepseek/deepseek-v4-flash-0731',
    {},
    { env: { OPENROUTER_API_KEY: 'synthetic-router-key' } },
  )
  await assert.rejects(
    () => runner.execute('respond', z.object({ ok: z.literal(true) })),
    /refusing model substitution/,
  )
})

test('OpenRouter sends a capability-resolved effort and records requested/sent distinctly', async () => {
  let observedBody: Record<string, unknown> = {}
  globalThis.fetch = (async (_input, init) => {
    observedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    return new Response(JSON.stringify({
      model: 'deepseek/deepseek-v4.1-flash',
      choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }), { status: 200 })
  }) as typeof fetch

  const runner = new OpenRouterApiRunner(
    'deepseek/deepseek-v4.1-flash',
    {},
    { env: { OPENROUTER_API_KEY: 'synthetic-router-key' }, reasoningEffort: 'medium' },
  )
  await runner.execute('respond', z.object({ ok: z.literal(true) }))
  assert.equal(observedBody.reasoning_effort, 'high', 'medium must translate to the advertised high tier')
  const metadata = runner.getLastInvocationMetadata()
  assert.equal(metadata?.requested_reasoning_effort, 'medium')
  assert.equal(metadata?.normalized_reasoning_effort, 'high')
  assert.equal(metadata?.sent_reasoning_effort, 'high')
  assert.equal(metadata?.observed_reasoning_effort, null)
})

test('OpenRouter fails closed when an explicit effort has no capability evidence', async () => {
  let fetchCalls = 0
  globalThis.fetch = async () => {
    fetchCalls += 1
    throw new Error('Unsupported effort reached fetch')
  }

  const runner = new OpenRouterApiRunner(
    'unknown/route',
    {},
    { env: { OPENROUTER_API_KEY: 'synthetic-router-key' }, reasoningEffort: 'high' },
  )
  await assert.rejects(
    () => runner.execute('respond', z.object({ ok: z.literal(true) })),
    /no verified reasoning-effort capability metadata/,
  )
  assert.equal(fetchCalls, 0)
})

test('OpenRouter omits effort for the provider default', async () => {
  let observedBody: Record<string, unknown> = {}
  globalThis.fetch = (async (_input, init) => {
    observedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    return new Response(JSON.stringify({
      model: 'deepseek/deepseek-v4.1-flash',
      choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
    }), { status: 200 })
  }) as typeof fetch

  const runner = new OpenRouterApiRunner(
    'deepseek/deepseek-v4.1-flash',
    {},
    { env: { OPENROUTER_API_KEY: 'synthetic-router-key' }, reasoningEffort: 'default' },
  )
  await runner.execute('respond', z.object({ ok: z.literal(true) }))
  assert.equal('reasoning_effort' in observedBody, false)
  assert.equal(runner.getLastInvocationMetadata()?.sent_reasoning_effort, null)
})

function openRouterEnvelope(model: string, sendEffort: boolean): ResolvedExecutionEnvelope {
  return {
    schemaVersion: 1,
    mode: 'production_resilient',
    labModelHash: 'fixture-lab',
    providerProfileHash: 'fixture-provider',
    configurationHash: 'c'.repeat(64),
    model: {
      requested: model, resolved: model, userRequestedModelId: model,
      catalogModelId: model, wireModelId: model, canonicalRevisionSlug: model,
      aliasUsed: false, aliasId: null, aliasTarget: null,
    },
    provider: { gateway: 'openrouter' },
    protocol: 'chat_completions',
    context: {},
    output: { requested: 100, effective: 100, source: 'fixture', resolution: 'pass' },
    reasoning: {
      requestedEffort: 'medium',
      effectiveEffort: 'high',
      ...(sendEffort ? { wireParameter: 'reasoning_effort' } : {}),
      resolution: 'translated',
      semanticEffectVerified: null,
    },
    sampling: {},
    tools: { requested: true, effective: true, choice: 'auto', parallel: false, resolution: 'pass' },
    structuredOutput: { mode: 'none', strict: false, resolution: 'omitted' },
    routing: {
      allowFallbacks: false, requireParameters: true, metadataEnabled: true,
      order: [], allowContextTransformation: false, resolution: 'pass',
    },
    affordability: { status: 'unknown' },
  }
}

for (const transport of ['buffered', 'native'] as const) {
  for (const sendEffort of [true, false]) {
    test(`OpenRouter ${transport} receipt matches the sealed envelope with effort ${sendEffort ? 'present' : 'omitted'}`, async () => {
      const model = 'deepseek/deepseek-v4.1-flash'
      const bodies: string[] = []
      const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
      globalThis.fetch = async (_input, init) => {
        bodies.push(String(init?.body ?? ''))
        if (transport === 'native') {
          const event = { model, choices: [{ delta: { content: 'fixture' }, finish_reason: 'stop' }], usage }
          return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
            headers: { 'content-type': 'text/event-stream' },
          })
        }
        return new Response(JSON.stringify({
          model, choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }], usage,
        }))
      }

      const runner = new OpenRouterApiRunner(model, {}, {
        env: { OPENROUTER_API_KEY: 'synthetic-router-key', BABEL_REASONING_EFFORT: 'xhigh' },
        reasoningEffort: 'low',
        executionEnvelope: openRouterEnvelope(model, sendEffort),
      })
      if (transport === 'native') {
        for await (const _event of runner.executeWithToolsStream([{ role: 'user', content: 'Reply' }], [])) {
          // Consume the full stream so the invocation receipt is settled.
        }
      } else {
        assert.deepEqual(await runner.execute('Reply', z.object({ ok: z.literal(true) })), { ok: true })
      }

      assert.equal(bodies.length, 1)
      const body = JSON.parse(bodies[0]!)
      assert.equal(body.model, model)
      assert.equal(body.stream, transport === 'native')
      assert.equal(body.max_tokens, 100)
      assert.equal(body.provider.allow_fallbacks, false)
      assert.equal(body.provider.require_parameters, true)
      assert.equal(Object.hasOwn(body, 'reasoning_effort'), sendEffort)
      assert.equal(body.reasoning_effort, sendEffort ? 'high' : undefined)

      const metadata = runner.getLastInvocationMetadata()
      assert.equal(metadata?.sent_reasoning_effort, body.reasoning_effort ?? null)
      assert.equal(metadata?.requested_reasoning_effort, 'medium')
      assert.equal(metadata?.normalized_reasoning_effort, 'high')
      assert.equal(metadata?.observed_reasoning_effort, null)
      assert.equal(metadata?.observed_model_id, model)
      assert.equal(metadata?.total_tokens, 15)
    })
  }
}

test('OpenRouter native SSE receipts separate received fragments, reported tokens and sent-cap equality', async () => {
  const model = 'deepseek/deepseek-v4.1-flash-1017'
  for (const fixture of [
    { name: 'equal', finish: 'length', usage: { prompt_tokens: 13, completion_tokens: 32000, cost: 0, completion_tokens_details: { reasoning_tokens: 0 } }, reasoning: '0', source: 'details', completion: '32000', match: 'yes' },
    { name: 'missing', finish: 'length', usage: undefined, reasoning: 'unknown', source: 'absent', completion: 'unknown', match: 'unknown' },
    { name: 'conflicting', finish: 'length', usage: { prompt_tokens: 13, completion_tokens: 17, cost: 0.00001, reasoning_tokens: 23, completion_tokens_details: { reasoning_tokens: 27 } }, reasoning: 'unknown', source: 'conflict', completion: '17', match: 'no' },
    { name: 'early EOF', finish: null, usage: { prompt_tokens: 13, completion_tokens: 17, cost: 0.00001, completion_tokens_details: { reasoning_tokens: 0 } }, reasoning: '0', source: 'details', completion: '17', match: 'no', detail: 'stream', normalized: 'PROVIDER_ERROR' },
    { name: 'malformed tool', finish: 'tool_calls', usage: { prompt_tokens: 13, completion_tokens: 17, cost: 0.00001, completion_tokens_details: { reasoning_tokens: 0 } }, reasoning: '0', source: 'details', completion: '17', match: 'no', detail: 'tool_arguments', normalized: 'PROTOCOL_ERROR' },
    { name: 'normal', finish: 'stop', usage: { prompt_tokens: 13, completion_tokens: 17, cost: 0.00001, reasoning_tokens: 2 }, reasoning: '2', source: 'top_level', completion: '17', match: 'no' },
  ]) {
    const doneMarker = fixture.finish !== null
    const failed = fixture.finish !== 'stop'
    const normalized = fixture.normalized ?? (failed ? 'OUTPUT_BUDGET_EXHAUSTED' : 'NATURAL_COMPLETION')
    const reason = fixture.detail ?? (failed ? 'length' : undefined)
    const frames = [
      { model, provider: 'Fixture upstream', choices: [{ index: 0, delta: { reasoning_content: 'SYNTHETIC_REASONING_CANARY', reasoning: 'SYNTHETIC_REASONING_ALIAS' } }] },
      {
        choices: [{
          index: 0,
          delta: failed ? { tool_calls: [{ index: 0, id: 'SYNTHETIC_TOOL_CANARY', type: 'function', function: { name: 'read_file', arguments: '{"path":' } }] }
            : { content: 'SYNTHETIC_ANSWER_CANARY' },
          finish_reason: fixture.finish,
        }],
        usage: fixture.usage,
      },
      ...(fixture.name === 'conflicting' ? [{ choices: [], usage: { completion_tokens_details: { reasoning_tokens: 0 } } }] : []),
    ]
    let sentBody: Record<string, unknown> = {}
    globalThis.fetch = async (_input, init) => {
      sentBody = JSON.parse(String(init?.body))
      return new Response(
        frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + (doneMarker ? 'data: [DONE]\n\n' : ''),
        { headers: { 'content-type': 'text/event-stream' } },
      )
    }
    const runner = new OpenRouterApiRunner(model, { maxTokens: 32000 }, { env: { OPENROUTER_API_KEY: 'synthetic-fixture-key' } })
    const phases: import('./base.js').ProviderInvocationPhaseEvent[] = []
    const results: import('./base.js').ProviderInvocationCompleted[] = []
    const outputKinds = []
    for await (const event of runner.executeWithToolsStream([{ role: 'user', content: 'Explain the fixture' }], [], undefined, undefined, 'auto', {
      onInvocationPhase: phase => phases.push(phase),
      onInvocationCompleted: result => results.push(result),
    })) outputKinds.push(event.type)

    assert.equal(sentBody['max_tokens'], 32000)
    assert.equal(sentBody['reasoning_effort'], undefined)
    const counts = phases.filter(p => p.detail?.startsWith('text_fragments='))
    assert.deepEqual(counts.map(p => [p.phase, p.detail]), [[doneMarker ? 'stream_completed' : 'stream_progress',
      `text_fragments=${failed ? 0 : 1} reasoning_fragments=1 tool_fragments=${failed ? 1 : 0}`]], fixture.name)
    assert.equal(phases.some(p => p.phase === 'stream_completed'), doneMarker)
    const usage = phases.filter(p => p.detail?.includes('sse_completion_tokens='))
    const terminalPhase = !doneMarker ? 'provider_error' : failed ? 'response_normalization_failed' : 'response_normalized'
    assert.deepEqual(usage.map(p => [p.phase, p.detail]), [[terminalPhase,
      `${reason ? `${reason} ` : ''}sse_completion_tokens=${fixture.completion} sse_reasoning_tokens=${fixture.reasoning} reasoning_source=${fixture.source} sent_cap_numeric_match=${fixture.match}`]])
    assert.equal(results.length, 1)
    const result = results[0]!
    assert.equal(result.normalized_finish_reason, normalized)
    assert.equal(result.failure_attribution, fixture.normalized === 'PROVIDER_ERROR' ? 'PROVIDER_SERVICE_FAILURE'
      : fixture.normalized === 'PROTOCOL_ERROR' ? 'PROTOCOL_ADAPTER_FAILURE' : 'UNKNOWN')
    assert.equal(result.provider_effective_output_budget, null)
    assert.equal(result.usage_metadata?.actual_reasoning_tokens, fixture.reasoning === 'unknown' ? null : Number(fixture.reasoning))
    if (fixture.usage) assert.equal(result.usage_metadata?.provider_reported_total_charge_usd, fixture.usage.cost)
    assert.equal(outputKinds.includes('tool_use'), false)
    assert.equal(outputKinds.includes('error'), failed)
    assert.doesNotMatch(JSON.stringify([phases, results]), /SYNTHETIC_(REASONING|ANSWER|TOOL)|synthetic-fixture-key/)
  }
})
