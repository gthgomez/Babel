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

test('contradictory streamed counters remain invalid after later frames', () => {
  const state = createTextResponseState()
  const read = (usage: unknown) => readTextSseFrame(JSON.stringify({ usage }), state)
  read({ prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 })
  read({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 })
  read({ cost: 0 })
  assert.deepEqual(observeProviderTokenUsage(state.usage), { tokens: null, usage_state: 'invalid' })
  assert.equal(state.usage?.cost, 0)
})
