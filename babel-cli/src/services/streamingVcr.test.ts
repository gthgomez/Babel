import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Writable } from 'node:stream'
import { finished } from 'node:stream/promises'
import test from 'node:test'
import { VcrPlayer, VcrRecorder } from './streamingVcr.js'
import { parseChatCompletionsStreamFrame, readChatCompletionsStreamChoice } from '../runners/protocol/openai-chat-completions-sse.js'
import { createTextResponseState, readBufferedTextResponse, readTextSseFrame } from '../runners/providerResponseStream.js'
import { observeProviderTokenUsage } from '../runners/providerResponseMetadata.js'

test('streaming fixtures retain visible text and usage without provider-private state', async () => {
  const root = await mkdtemp(join(tmpdir(), 'babel-private-sse-fixture-'))
  try {
    const path = join(root, 'stream.jsonl')
    const recorder = new VcrRecorder(path)
    const flushed = finished((recorder as unknown as { stream: Writable }).stream)
    const usage = { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 }
    recorder.record('data: ' + JSON.stringify({
      choices: [{ delta: { content: 'Visible reply', reasoning_content: 'synthetic marker',
        reasoning_details: [{ data: 'another synthetic marker' }],
        tool_calls: [{ index: 0, function: { arguments: '{"signature":"example project value"}' } }] }, finish_reason: 'stop' }],
      usage,
    }))
    recorder.record('data: {"choices":[{"delta":{"reasoning_content":"late synthetic marker"}}]}')
    recorder.record('data: malformed synthetic marker')
    recorder.record('data: "other synthetic marker"')
    recorder.record('data: {"choices":{"delta":{"reasoning":"malformed marker"}}}')
    recorder.record('data: {"choices":[{"reasoning_content":"choice marker","delta":{"content":"visible","parts":[{"type":"thinking","text":"nested marker"}]}}]}')
    for (const [type, field] of [['reasoning.text', 'text'], ['reasoning.encrypted', 'data'], ['reasoning.summary', 'summary']] as const) {
      recorder.record('data: ' + JSON.stringify({ choices: [{ delta: { parts: [{ type, [field]: 'nested marker' }] } }] }))
    }
    recorder.record('data: {"choices":[{"delta":{"reasoning_content":"shadowed marker","reasoning_content":null,"content":"visible"}}]}')
    recorder.record('data: {"choices":[{"delta":{"reasoning_content":"shadowed container"},"delta":{"content":"visible"}}]}')
    recorder.record('data: [DONE]')
    recorder.close()
    await flushed
    const playback = await new VcrPlayer(path).readAllLines()
    assert.deepEqual(playback, [
      'data: ' + JSON.stringify({ choices: [{ delta: { content: 'Visible reply',
        reasoning_content: '[provider reasoning omitted]', reasoning_details: false,
        tool_calls: [{ index: 0, function: { arguments: '{"signature":"example project value"}' } }] }, finish_reason: 'stop' }], usage }),
      'data: {"choices":[{"delta":{"reasoning_content":"[provider reasoning omitted]"}}]}',
      'data: {',
      'data: {',
      'data: {"choices":{"delta":{"reasoning":"[provider reasoning omitted]"}}}',
      'data: {"choices":[{"reasoning_content":"[provider reasoning omitted]","delta":{"content":"visible","parts":[{"type":"thinking","text":"[provider reasoning omitted]"}]}}]}',
      'data: {"choices":[{"delta":{"parts":[{"type":"reasoning.text","text":"[provider reasoning omitted]"}]}}]}',
      'data: {"choices":[{"delta":{"parts":[{"type":"reasoning.encrypted","data":"[provider reasoning omitted]"}]}}]}',
      'data: {"choices":[{"delta":{"parts":[{"type":"reasoning.summary","summary":"[provider reasoning omitted]"}]}}]}',
      'data: {"choices":[{"delta":{"reasoning_content":null,"content":"visible"}}]}',
      'data: {"choices":[{"delta":{"content":"visible"}}]}',
      'data: [DONE]',
    ])
    const late = parseChatCompletionsStreamFrame(playback[1]!.slice(6))
    assert.throws(() => readChatCompletionsStreamChoice(late.choices, 'stop'), /output after the reported finish/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('text responses reject unexpected tool requests in either transport', () => {
  for (const call of [{ tool_calls: [{ index: 0 }] }, { function_call: { name: 'ignored' } }]) {
    const buffered = { choices: [{ message: { content: '4', ...call }, finish_reason: 'stop' }] }
    const streamed = { choices: [{ delta: { content: '4', ...call }, finish_reason: 'stop' }] }
    assert.throws(() => readBufferedTextResponse(buffered, createTextResponseState()), /Unexpected tool request/)
    assert.throws(() => readTextSseFrame(JSON.stringify(streamed), createTextResponseState()), /Unexpected tool request/)
  }
})

test('text responses reject non-assistant roles and choice errors in either transport', () => {
  for (const content of [{ role: 'user', content: '4' }, { role: '', content: '4' }]) {
    assert.throws(() => readBufferedTextResponse({ choices: [{ message: content, finish_reason: 'stop' }] },
      createTextResponseState()), /Unexpected role/)
    assert.throws(() => readTextSseFrame(JSON.stringify({ choices: [{ delta: content, finish_reason: 'stop' }] }),
      createTextResponseState()), /Unexpected role/)
  }
  for (const key of ['message', 'delta'] as const) {
    const frame = { choices: [{ [key]: { content: '4' }, finish_reason: 'stop', error: false }] }
    assert.throws(() => key === 'message' ? readBufferedTextResponse(frame, createTextResponseState())
      : readTextSseFrame(JSON.stringify(frame), createTextResponseState()), /Provider reported a choice error/)
  }
  const buffered = readBufferedTextResponse({ choices: [{ message: { role: 'assistant', content: '4' }, finish_reason: 'stop' }] },
    createTextResponseState())
  assert.equal(buffered.text, '4')
})

test('contradictory streamed counters remain invalid after later frames', () => {
  const state = createTextResponseState()
  const read = (usage: unknown) => readTextSseFrame(JSON.stringify({ usage }), state)
  read({ prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 })
  read({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 })
  read({ cost: 0 })
  assert.deepEqual(observeProviderTokenUsage(state.usage), { tokens: null, usage_state: 'invalid' })
  assert.equal(state.usage?.cost, 0)
})

for (const prefix of ['gen-', 'chatcmpl-', 'provider+', '']) {
  test(`a different response ID cannot supply text usage (${prefix || 'opaque'})`, () => {
    const state = createTextResponseState()
    const read = (frame: unknown) => readTextSseFrame(JSON.stringify(frame), state)
    const id = `${prefix}fixture-a`
    read({ id, usage: { prompt_tokens: 7 } })
    read({ id, usage: { completion_tokens: 2 } })
    read({ usage: { cost: 0.01 } })
    assert.deepEqual(observeProviderTokenUsage(state.usage), { tokens: 9, usage_state: 'complete' })
    assert.equal(state.usage?.cost, 0.01)
    read({ id: `${prefix}fixture-b`, usage: { completion_tokens: 2, cost: 0.03 } })
    read({ id, usage: { total_tokens: 9, cost: 0.01 } })
    assert.deepEqual(observeProviderTokenUsage(state.usage), { tokens: null, usage_state: 'invalid' })
    assert.equal(state.usage?.cost, undefined)
  })
}

test('a malformed response ID prevents a usable usage receipt', () => {
  const state = createTextResponseState()
  readTextSseFrame(JSON.stringify({ id: 'complete', usage: { prompt_tokens: 7 } }), state)
  readTextSseFrame(JSON.stringify({ id: 42, usage: { completion_tokens: 2, cost: 0.01 } }), state)
  assert.deepEqual(observeProviderTokenUsage(state.usage), { tokens: null, usage_state: 'invalid' })
  assert.equal(state.usage?.cost, undefined)
})
