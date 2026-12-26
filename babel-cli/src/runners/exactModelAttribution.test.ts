import assert from 'node:assert/strict'
import test from 'node:test'

import { AnthropicApiRunner } from './anthropicApi.js'
import { createProviderRunner } from './providerEngine.js'
import type { ToolStreamEvent } from './base.js'

function sseResponse(model: string): Response {
  const chunk = (extra: string): string =>
    `data: {"model":"${model}","choices":[{"index":0,"delta":${extra}}]}\n\n`
  const body =
    chunk('{"role":"assistant","content":"ok"}') +
    'data: {"model":"' + model + '","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n' +
    'data: [DONE]\n\n'
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

async function runCompatible(t: { after: (fn: () => void) => void }, observed: string, exact: boolean): Promise<ToolStreamEvent[]> {
  const priorFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = priorFetch })
  globalThis.fetch = (async () => sseResponse(observed)) as typeof fetch
  const runner = createProviderRunner({
    provider: 'openai-compatible',
    modelId: 'requested-model',
    baseUrl: 'http://127.0.0.1:4310/v1',
    authentication: 'none',
    env: {},
    ...(exact ? { requireExactModelId: true } : {}),
  })
  const events: ToolStreamEvent[] = []
  for await (const event of runner.executeWithToolsStream([{ role: 'user', content: 'hi' }], [])) {
    events.push(event)
  }
  return events
}

test('exact OpenAI-compatible route refuses a substituted observed model', async (t) => {
  await assert.rejects(
    runCompatible(t, 'substituted-model', true),
    /MODEL_ATTRIBUTION_FAILURE.*substituted-model.*requested-model/,
  )
})

test('exact OpenAI-compatible route accepts the requested observed model', async (t) => {
  const events = await runCompatible(t, 'requested-model', true)
  assert.ok(events.some((event) => event.type === 'done'))
})

test('non-exact route still tolerates provider aliasing', async (t) => {
  const events = await runCompatible(t, 'dated-snapshot-alias', false)
  assert.ok(events.some((event) => event.type === 'done'))
})

test('exact Anthropic native route refuses substituted or absent observed models', () => {
  const runner = new AnthropicApiRunner({
    modelId: 'requested-claude',
    explicitCredential: 'synthetic',
    env: {},
    requireExactModelId: true,
  })
  const validate = (runner as unknown as {
    validateObservedModelId: (observed: string | null) => void
  }).validateObservedModelId.bind(runner)
  assert.doesNotThrow(() => validate('requested-claude'))
  assert.throws(() => validate('other-claude'), /MODEL_ATTRIBUTION_FAILURE/)
  assert.throws(() => validate(null), /MODEL_ATTRIBUTION_FAILURE/)
})
