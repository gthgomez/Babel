import test from 'node:test'
import { createInterface } from 'node:readline/promises'
import { PassThrough } from 'node:stream'
import { bindTerminalStop, terminalStatus } from '../commands/chatgptCommand.js'
import assert from 'node:assert/strict'
import { availableModels, planModels, PlanRunner } from './chatgptPlan.js'
import { acceptCallback } from './chatgptSignIn.js'

async function collect<T>(events: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = []
  for await (const event of events) result.push(event)
  return result
}

const model = planModels[0]
const tool = { type: 'function' as const, function: { name: 'read_file', description: 'read', parameters: { type: 'object' } } }
const call = { namespace: 'babel', type: 'function_call', call_id: 'one', name: 'read_file', arguments: '{"path":"a.txt"}' }
function stream(output: unknown[], name: string = model): Response {
  return new Response('data: ' + JSON.stringify({ type: 'response.completed', response: {
    model: name, status: 'completed', output, usage: { total_tokens: 11 },
  } }) + '\r\n\r\n', { headers: { 'content-type': 'text/event-stream' } })
}

test('ChatGPT plan filters unlisted, hidden and substituted models', () => {
  assert.deepEqual(availableModels({ models: [...planModels, 'other'].map(slug => ({ slug, visibility: 'list' })) }), planModels)
  assert.deepEqual(availableModels({ models: [{ slug: model, visibility: 'hidden' }] }), [])
  assert.throws(() => new PlanRunner('other', async () => stream([]), 2))
})

test('registration rejects missing or conflicting state and client and mixed error responses', () => {
  const url = (query: string) => new URL('http://127.0.0.1/auth/callback?' + query)
  const valid = 'code=sample&state=abc&client_id=oaiapp_example'
  assert.equal(acceptCallback(url(valid), 'abc').client, 'oaiapp_example')
  for (const bad of [valid + '&state=abc', valid + '&error=denied', 'code=x&state=abc', valid.replace('abc','xyz')]) {
    assert.throws(() => acceptCallback(url(bad), 'abc'))
  }
  assert.throws(() => acceptCallback(url(valid), 'abc', 'oaiapp_other'))
})

test('only completed matching tool calls are exposed and receipt IDs round trip', async () => {
  const bodies: string[] = []
  const runner = new PlanRunner(model, async body => { bodies.push(body); return stream([call]) }, 1)
  const messages = [
    { role: 'assistant' as const, content: '', tool_calls: [{ type: 'function' as const, id: 'old', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool' as const, content: 'data', tool_call_id: 'old' },
  ]
  const result = await collect(runner.executeWithToolsStream(messages, [tool]))
  assert.deepEqual(result[0], { type: 'tool_use', id: 'one', name: 'read_file', input: { path: 'a.txt' } })
  const body = JSON.parse(bodies[0]!)
  assert.equal(body.model, model)
  assert.equal(body.tools[0].type, 'namespace')
  assert.equal(body.tools[0].name, 'babel')
  assert.equal(body.input[0].namespace, 'babel')
  assert.equal(body.stream, true)
  assert.equal(body.store, false)
  assert.equal(body.input[1].call_id, 'old')
  assert.equal(runner.getLastInvocationMetadata()?.total_tokens, 11)
  await assert.rejects(runner.executeRaw('again'))
  assert.equal(bodies.length, 1)
})

test('truncation, bad arguments, duplicate IDs, unknown tools, model drift and billing errors stop the session', async () => {
  for (const response of [
    stream([call, call]), stream([{ ...call, arguments: '[' }]), stream([{ ...call, name: 'other' }]),
    stream([call], planModels[1]), new Response('data: {}\n\n', { headers: { 'content-type': 'text/event-stream' } }),
    new Response('private detail', { status: 429 }),
  ]) {
    const runner = new PlanRunner(model, async () => response, 3)
    const result = await collect(runner.executeWithToolsStream([], [tool]))
    assert.deepEqual(result.map(r => r.type), ['error'])
    assert.doesNotMatch(JSON.stringify(result), /private detail/)
    assert.equal(runner.remaining, 0)
  }
})

test('late subscription limits cannot leak partial proposals or trigger another request', async () => {
  const failure = { type: 'response.failed', response: { error: {
    code: 'subscription_sharing_usage_limit_exceeded', message: 'private detail',
  } } }
  const runner = new PlanRunner(model, async () => new Response(
    'data: {"type":"response.output_text.delta","delta":"Done"}\n\ndata: ' + JSON.stringify(failure) + '\n\n',
    { headers: { 'content-type': 'text/event-stream' } }), 2)
  const output = await collect(runner.executeWithToolsStream([], [tool]))
  assert.deepEqual(output.map(t => t.type), ['error'])
  assert.match(JSON.stringify(output), /subscription_sharing_usage_limit_exceeded/)
  assert.doesNotMatch(JSON.stringify(output), /private detail|Done/)
  assert.equal(runner.remaining, 0)
})

test('AUTO dispatches a Responses proposal through Babel and returns its real tool result', async t => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const { ChatEngine } = await import('../agent/chatEngine.js')
  const { planPolicy } = await import('./chatgptPlan.js')
  const root = mkdtempSync(join(tmpdir(), 'babel-chatgpt-'))
  const projectRoot = join(root, 'project')
  const prior = process.env.BABEL_RUNS_DIR
  process.env.BABEL_RUNS_DIR = join(root, 'runs')
  t.after(() => {
    if (prior === undefined) delete process.env.BABEL_RUNS_DIR
    else process.env.BABEL_RUNS_DIR = prior
    rmSync(root, { recursive: true, force: true })
  })
  mkdirSync(projectRoot)
  writeFileSync(join(projectRoot, 'a.txt'), 'violet')
  const bodies: string[] = []
  const runner = new PlanRunner(model, async body => {
    bodies.push(body)
    return stream(bodies.length === 1 ? [call] :
      [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'violet' }] }])
  }, 3)
  const task = 'Read a.txt and tell me what it contains. Do not edit anything.'
  const engine = new ChatEngine({ model, providerRunner: runner, providerPolicy: planPolicy(model), task, projectRoot })
  try {
    const result = await collect(engine.submitMessageStream(task, 'explain'))
    assert.equal(result.at(-1)?.type, 'done')
    assert.equal(bodies.length, 2, runner.failure)
    const second = JSON.parse(bodies[1]!)
    const receipt = second.input.find((item: { type: string }) => item.type === 'function_call_output')
    assert.equal(receipt.call_id, 'one')
    assert.match(receipt.output, /violet/)
  } finally { engine.closeAdmissionStore() }
})

test('headerless SSE still needs exact identity and an actual completion receipt', async () => {
  for (const valid of [true, false]) {
    const response = valid ? stream([call]) : new Response('event: response.created\ndata: {}\n\n')
    const runner = new PlanRunner(model, async () => new Response(response.body), 1)
    const lifecycle: string[] = []
    const output = await collect(runner.executeWithToolsStream([], [tool], undefined, undefined, 'auto', {
      onInvocationStarted: () => lifecycle.push('started'),
      onInvocationCompleted: event => lifecycle.push(event.status),
    }))
    assert.deepEqual(output.map(r => r.type), valid ? ['tool_use', 'done'] : ['error'])
    assert.deepEqual(lifecycle, ['started', valid ? 'delivered' : 'failed'])
  }
})

test('an expired grant stops before dispatch and a partial stream retains actual usage', async () => {
  let calls = 0
  const expired = new PlanRunner(model, async () => { calls++; return stream([call]) }, 1, () => false)
  const receipts: Array<boolean | undefined> = []
  const callbacks = { onInvocationCompleted: (value: { inference_started?: boolean }) => { receipts.push(value.inference_started) } }
  await assert.rejects(expired.executeRaw('test', callbacks), /expired/)
  assert.equal(calls, 0)
  const incomplete = { type: 'response.incomplete', response: { model, usage: { total_tokens: 87 } } }
  const runner = new PlanRunner(model, async () => new Response(new TextEncoder().encode(
    'data: ' + JSON.stringify(incomplete) + '\n\n')), 2)
  await assert.rejects(runner.executeRaw('test', callbacks), /incomplete/)
  assert.equal(runner.getLastInvocationMetadata()?.total_tokens, 87)
  assert.deepEqual(receipts, [false, true])
})

test('system instructions use developer authority and delegation is not offered on the plan route', () => {
  const runner = new PlanRunner(model, async () => stream([]), 1)
  const body = JSON.parse(runner.buildNativeToolsWireBody([{ role: 'system', content: 'test' }],
    [tool, { ...tool, function: { ...tool.function, name: 'sub_agent' } }]))
  assert.equal(body.input[0].role, 'developer')
  assert.equal(body.tools[0].tools.length, 1)
  assert.equal(body.tools[0].tools[0].name, 'read_file')
})

test('cancellation before dispatch and after transport both withhold proposals', async () => {
  for (const before of [true, false]) {
    const controller = new AbortController()
    let sends = 0
    const runner = new PlanRunner(model, async () => {
      sends++
      controller.abort()
      return stream([call])
    }, 2)
    if (before) controller.abort()
    const result = await collect(runner.executeWithToolsStream([], [tool], undefined, controller.signal))
    assert.deepEqual(result.map(event => event.type), ['error'])
    assert.equal(sends, before ? 0 : 1)
  }
})

test('incomplete calls and substituted models never execute, observed usage survives rejection', async () => {
  for (const observed of [model, planModels[1]]) {
    const runner = new PlanRunner(model, async () => stream([{ ...call, status: 'incomplete' }], observed), 2)
    const result = await collect(runner.executeWithToolsStream([], [tool]))
    assert.deepEqual(result.map(event => event.type), ['error'])
    assert.equal(runner.getLastInvocationMetadata()?.observed_model_id, observed)
    assert.equal(runner.getLastInvocationMetadata()?.total_tokens, 11)
    assert.equal(runner.remaining, 0)
  }
})

test('terminal interrupts and EOF cancel active work once and unblock the prompt', async () => {
  for (const interrupt of [true, false]) {
    const input = new PassThrough()
    const terminal = createInterface({ input, output: new PassThrough(), terminal: true })
    let cancellations = 0
    const signal = bindTerminalStop(terminal, () => { cancellations++ })
    const pending = assert.rejects(terminal.question('> ', { signal }), { name: 'AbortError' })
    if (interrupt) input.write(String.fromCharCode(3))
    else input.end()
    await pending
    terminal.close()
    assert.equal(cancellations, 1)
  }
})

test('interactive terminal keeps host disposition visible even when prose omits it', () => {
  assert.match(terminalStatus({ outcome: 'UNVERIFIED_PATCH', budgetExceeded: true }),
    /UNVERIFIED_PATCH.*Behavior verified unknown.*Budget exhausted/)
})
