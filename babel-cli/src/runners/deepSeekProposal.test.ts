import assert from 'node:assert/strict'
import test from 'node:test'
import { z } from 'zod'
import type { ProviderInvocationCompleted, RunnerCallbacks, ToolStreamEvent } from './base.js'
import { DeepSeekApiRunner } from './deepSeekApi.js'

const model = 'deepseek-v4-flash'
const messages = [{ role: 'user' as const, content: 'Read note.txt.' }]
const terminal = 'data: [DONE]\n\n'
const raw = '[TOOL:read_file]\npath: note.txt'
const usage = { prompt_tokens: 140, completion_tokens: 10, total_tokens: 150 }
const frame = (delta: object, finish: string | null = null, observed = model): string =>
  'data: ' + JSON.stringify({ model: observed, choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n'
const call = (id = 'c1', name = 'read_file', args = '{"path":"note.txt"}', index = 0) =>
  ({ index, id, type: 'function', function: { name, arguments: args } })
const tools = frame({ tool_calls: [call()] })
const text = frame({ content: raw })
const originalFetch = globalThis.fetch
const runner = (): DeepSeekApiRunner => new DeepSeekApiRunner(model, { explicitCredential: 'sk-fixture-only', env: {} })

test.afterEach(() => { globalThis.fetch = originalFetch })

test('DeepSeek requires a finish for a buffered JSON response even when the text is well formed', async () => {
  const requests: Array<{ response_format?: unknown; stream: boolean }> = []
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)))
    return Response.json({ model, choices: [{ message: { content: '{"ok":true}' } }], usage })
  }
  const instance = runner()
  await assert.rejects(instance.execute('fixture', z.object({ ok: z.boolean() })), /finish reason/)
  await assert.rejects(instance.executeRaw('fixture'), /finish reason/)
  await assert.rejects(instance.execute('fixture', z.object({ ok: z.boolean() }), { onChunk: () => {} }), /finish reason/)
  assert.deepEqual(requests.map(request => request.stream), [false, false, true])
  assert.deepEqual(requests.map(request => request.response_format), [{ type: 'json_object' }, undefined, { type: 'json_object' }])
  assert.equal(instance.getLastInvocationMetadata()?.total_tokens, 150)
})

async function observe(mode: 'text' | 'native', signal?: AbortSignal) {
  const instance = runner()
  const completions: ProviderInvocationCompleted[] = []
  const proposals: ToolStreamEvent[] = []
  const starts: string[] = []
  const callbacks: RunnerCallbacks = {
    onInvocationStarted: start => { starts.push(start.inference_id) },
    onInvocationCompleted: result => { completions.push(result) },
  }
  let output = ''
  let error: unknown
  try {
    if (mode === 'native') {
      for await (const event of instance.executeWithToolsStream(messages, [], undefined, signal, 'auto', callbacks)) {
        if (event.type === 'error') { error = new Error(event.message); break }
        if (event.type === 'tool_use') proposals.push(event)
        if (event.type === 'done') break
      }
    } else {
      let buffer = ''
      for await (const chunk of instance.executeRawStream(messages[0]!.content, undefined, signal, callbacks)) buffer += chunk
      output = buffer
    }
  } catch (caught) { error = caught }
  assert.deepEqual(completions.map(result => result.inference_id), starts)
  return { error, output, proposals, completions, metadata: instance.getLastInvocationMetadata() }
}

for (const mode of ['text', 'native'] as const) {
  const proposal = mode === 'text' ? text : tools
  const finish = mode === 'text' ? 'stop' : 'tool_calls'
  const valid = proposal + frame({}, finish) + terminal

  test('DeepSeek ' + mode + ' rejects incomplete or conflicting streams before releasing actions', async () => {
    for (const invalid of [
      proposal + terminal,
      proposal + frame({}, finish),
      proposal + frame({}, 'unknown') + terminal,
      proposal + frame({}, 'content_filter') + terminal,
      proposal + frame({}, 'length') + frame({}, finish) + terminal,
      proposal + frame({}, finish, 'other-model') + terminal,
      proposal + frame({}, finish) + proposal + terminal,
      proposal + 'data:{"error":{"message":"stream failure"}}\n\n' + frame({}, finish) + terminal,
      proposal + 'data:{invalid}\n\n' + frame({}, finish) + terminal,
      frame({ content: 'unfinished' }, 'tool_calls') + terminal,
    ]) {
      globalThis.fetch = async () => new Response(invalid)
      const result = await observe(mode)
      assert.ok(result.error, invalid)
      assert.equal(result.output, '')
      assert.deepEqual(result.proposals, [])
      assert.deepEqual(result.completions.map(e => e.status), ['failed'])
    }
  })

  test('DeepSeek ' + mode + ' settles reported cutoff usage exactly once even if the consumer stops', async () => {
    for (const partial of [frame({ content: 'partial' }), proposal]) {
      globalThis.fetch = async () => new Response(partial + frame({}, 'length') +
        'data: ' + JSON.stringify({ model, choices: [], usage }) + '\n\n' + terminal)
      const result = await observe(mode)
      assert.match(String(result.error), /finish_reason: length/)
      assert.deepEqual(result.proposals, [])
      assert.deepEqual(result.completions.map(e => [e.status, e.usage_metadata?.total_tokens]), [['failed', 150]])
      assert.equal(result.metadata?.total_tokens, 150)
      assert.equal(result.metadata?.observed_model_id, model)
    }
  })

  test('DeepSeek ' + mode + ' stops at the first DONE and never dispatches an already aborted invocation', async () => {
    let requests = 0
    globalThis.fetch = async () => {
      requests++
      return new Response((valid + valid).replaceAll('data: ', 'data:'))
    }
    const aborted = await observe(mode, AbortSignal.abort())
    assert.ok(aborted.error)
    assert.equal(requests, 0)
    assert.deepEqual(aborted.completions, [])
    const result = await observe(mode)
    assert.equal(requests, 1)
    assert.equal(result.error, undefined)
    assert.equal(result.output, mode === 'text' ? raw : '')
    assert.equal(result.proposals.length, mode === 'native' ? 1 : 0)
    assert.equal(result.metadata?.observed_model_id, model)
    assert.deepEqual(result.completions.map(e => e.status), ['delivered'])
  })

  test('DeepSeek ' + mode + ' makes one attempt with zero retries and enforces the response deadline', async t => {
    const keys = ['BABEL_DEEPSEEK_REQUEST_MAX_RETRIES', 'BABEL_DEEPSEEK_REQUEST_TIMEOUT_MS']
    const prior = keys.map(key => process.env[key])
    t.after(() => keys.forEach((key, index) => {
      if (prior[index] === undefined) delete process.env[key]
      else process.env[key] = prior[index]
    }))
    process.env['BABEL_DEEPSEEK_REQUEST_MAX_RETRIES'] = '0'
    process.env['BABEL_DEEPSEEK_REQUEST_TIMEOUT_MS'] = '80'
    let requests = 0
    let cancelled = 0
    globalThis.fetch = async () => {
      requests++
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode(requests === 1 ? valid : proposal)) },
        cancel() { cancelled++ },
      }))
    }
    const first = await observe(mode)
    assert.equal(first.error, undefined)
    assert.deepEqual(first.completions.map(e => e.status), ['delivered'])
    assert.equal(requests, 1)
    const second = await observe(mode)
    assert.match(String(second.error), /request timeout after 80ms/)
    assert.deepEqual(second.proposals, [])
    assert.deepEqual(second.completions.map(e => e.status), ['failed'])
    assert.equal(requests, 2)
    assert.equal(cancelled, 2)
  })
}

test('DeepSeek validates all identities and arguments before emitting any tool proposal', async () => {
  const first = frame({ tool_calls: [call('c1', 'write_file', '{"path":"note.txt",')] })
  const end = frame({}, 'tool_calls') + terminal
  const tail = '"content":"  green\\n"}'
  for (const data of [
    first + frame({ tool_calls: [call('c2', 'write_file', tail)] }),
    first + frame({ tool_calls: [call('c1', 'read_file', tail)] }),
    frame({ tool_calls: [call(), call('c2', 'write_file', '{', 1)] }),
    frame({ tool_calls: [call(), call('c2', 'write_file', '[]', 1)] }),
  ]) {
    globalThis.fetch = async () => new Response(data + end)
    const result = await observe('native')
    assert.ok(result.error)
    assert.deepEqual(result.proposals, [])
    assert.deepEqual(result.completions.map(e => e.status), ['failed'])
  }
  globalThis.fetch = async () => new Response(first + frame({ tool_calls: [call('c1', 'write_file', tail)] }) + end)
  const valid = await observe('native')
  assert.deepEqual(valid.proposals, [{ type: 'tool_use', name: 'write_file', id: 'c1', input: { path: 'note.txt', content: '  green\n' } }])
  assert.deepEqual(valid.completions.map(e => e.status), ['delivered'])
})
