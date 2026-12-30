import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ChatEngine, type ChatEvent } from './chatEngine.js'
import { DeepInfraApiRunner } from '../runners/deepInfraApi.js'
import type { ToolStreamEvent } from '../runners/base.js'
import { derivedCountDiscrepancy, fileAnswerDiscrepancy } from './codingLoop/fileAnswerEvidence.js'
import { projectFileRead } from './codingLoop/readWindow.js'

function workspace(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'babel-next-grounding-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function observation(root: string, target: string, stdout: string) {
  writeFileSync(join(root, target), stdout)
  const read = projectFileRead(target, { stdout, exit_code: 0, stderr: '' })
  return { target, tool: 'read_file', exit_code: 0, readCoverage: read.coverage, read_revision_hash: read.digest }
}

type ProviderInput = Parameters<DeepInfraApiRunner['executeWithToolsStream']>[0]
type Reply = (messages: ProviderInput) => Extract<ToolStreamEvent, { type: 'tool_use' | 'text_delta' }>

function tool(id: string, name: string, input: Record<string, unknown>): Reply {
  return () => ({ type: 'tool_use', id, name, input })
}

class ScriptedRunner extends DeepInfraApiRunner {
  private index = 0
  constructor(private readonly replies: Reply[]) {
    super('fixture-model', 'UNUSED_FIXTURE_KEY', {}, { explicitCredential: '', env: {} })
  }
  override async *executeWithToolsStream(messages: ProviderInput): AsyncGenerator<ToolStreamEvent, void, undefined> {
    const reply = this.replies[this.index++]
    assert.ok(reply, 'unexpected extra provider turn')
    const event = reply(messages)
    yield event
    yield { type: 'done', finishReason: event.type === 'tool_use' ? 'tool_calls' : 'stop' }
  }
  override async executeRaw(): Promise<string> {
    throw new Error('Fixture has no auxiliary provider')
  }
}

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'babel-next-run-'))
  const projectRoot = join(directory, 'project')
  mkdirSync(projectRoot)
  const env = { BABEL_RUNS_DIR: join(directory, 'runs'), BABEL_NATIVE_TOOLS: 'enabled' }
  const prior = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  const engines: ChatEngine[] = []
  t.after(() => {
    for (const engine of engines) engine.closeAdmissionStore()
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(directory, { recursive: true, force: true })
  })
  return { projectRoot, engines }
}

async function collect(engine: ChatEngine, task: string): Promise<ChatEvent[]> {
  const events: ChatEvent[] = []
  for await (const event of engine.submitMessageStream(task, 'explain')) events.push(event)
  return events
}

test('content attribution is grounded across paraphrases, multiple sources and write-then-read', t => {
  const root = workspace(t)
  const cases: Array<[string, string, string, string]> = [
    ['seats.txt', '9\n', 'What does seats.txt contain?', 'seats.txt contains 3.'],
    ['seats.txt', '9\n', 'Check context.txt, then read seats.txt and report its contents.', 'seats.txt contains 3.'],
    ['seats.txt', '9\n', 'Write 9 to seats.txt, then read it and report its contents.', 'seats.txt contains 3.'],
    ['total.txt', '12\n', 'What is in total.txt?', 'The file contains 4.'],
    ['counts.txt', '7\n', 'Read counts.txt and report its contents.', 'counts.txt says 8'],
  ]
  for (const [target, content, request, falseAnswer] of cases) {
    const reads = [observation(root, target, content)]
    assert.ok(fileAnswerDiscrepancy({ request, answer: falseAnswer, projectRoot: root, reads }),
      `${request} :: ${falseAnswer}`)
    const value = content.trim()
    const truth = /seats|total|counts/.test(target) ? `${target} contains ${value}.` : `${target} contains ${value}.`
    assert.equal(fileAnswerDiscrepancy({ request, answer: truth, projectRoot: root, reads }), undefined,
      `${request} :: ${truth}`)
  }
})

test('a correct number about one subject cannot excuse a contradiction about another', t => {
  const root = workspace(t)
  const seats = observation(root, 'seats.txt', '9\n')
  const arrivals = observation(root, 'arrivals.txt', 'Ada\nKim\nRen\n')
  const request = 'Use guests.txt. Put the sorted guest names in arrivals.txt and the guest count in seats.txt.'
  const reads = [seats, arrivals]
  assert.ok(fileAnswerDiscrepancy({
    request, answer: 'I wrote arrivals.txt and seats.txt. seats.txt contains 3.', projectRoot: root, reads,
  }))
  assert.equal(fileAnswerDiscrepancy({
    request, answer: 'I wrote arrivals.txt and seats.txt. seats.txt contains 9.', projectRoot: root, reads,
  }), undefined)
})

test('a derived count is grounded in the named source, not only the output file', t => {
  const root = workspace(t)
  const guests = observation(root, 'guests.txt', 'Ren\nAda\nKim\n')
  const seats = { ...observation(root, 'seats.txt', '9\n'), mutation_paths: ['seats.txt'] }
  const arrivals = { ...observation(root, 'arrivals.txt', 'Ada\nKim\nRen\n'), mutation_paths: ['arrivals.txt'] }
  const request = 'Use guests.txt. Put the sorted guest names in arrivals.txt and the guest count in seats.txt.'
  const reads = [guests, arrivals, seats]
  const wrong = derivedCountDiscrepancy({
    request, answer: 'I wrote arrivals.txt and seats.txt. The guest count is 9.', projectRoot: root, reads,
  })
  assert.match(wrong ?? '', /seats\.txt contains 9, but guests\.txt lists 3 entries/)
  assert.equal(derivedCountDiscrepancy({
    request, answer: 'I wrote arrivals.txt and seats.txt. The guest count is 3.', projectRoot: root,
    reads: [guests, arrivals, { ...observation(root, 'seats.txt', '3\n'), mutation_paths: ['seats.txt'] }],
  }), undefined)
})

for (const [label, request, falseAnswer] of [
  ['paraphrase', 'What does seats.txt contain?', 'seats.txt contains 3.'],
  ['multi-source', 'Check context.txt, then read seats.txt and report its contents.', 'seats.txt contains 3.'],
  ['write-then-read', 'Write 9 to seats.txt, then read it and report its contents.', 'seats.txt contains 3.'],
] as const) {
  test(`a contradicted ${label} claim is kept out of streaming, final answer and history`, async t => {
    const { projectRoot, engines } = fixture(t)
    writeFileSync(join(projectRoot, 'seats.txt'), '9\n')
    writeFileSync(join(projectRoot, 'context.txt'), 'Count records.\n')
    const corrected = 'seats.txt contains 9.'
    const runner = new ScriptedRunner([
      ...(request.startsWith('Check')
        ? [tool('ctx', 'read_file', { path: 'context.txt' })] : []),
      ...(request.startsWith('Write')
        ? [tool('write-seats', 'write_file', { path: 'seats.txt', content: '9\n' })] : []),
      tool('read-seats', 'read_file', { path: 'seats.txt' }),
      () => ({ type: 'text_delta', text: falseAnswer }),
      () => ({ type: 'text_delta', text: corrected }),
    ])
    const engine = new ChatEngine({ task: request, projectRoot, model: 'deepseek-v4-flash', providerRunner: runner, maxTurns: 6 })
    engines.push(engine)
    const events = await collect(engine, request)
    const last = events.at(-1)
    assert.equal(last?.type, 'done', JSON.stringify(last))
    assert.ok(last?.type === 'done' && last.answer.includes('9'))
    assert.ok(!JSON.stringify([events, engine.getConversation()]).includes(falseAnswer))
  })
}

test('a repeated contradicted claim never reaches the terminal or restored history', async t => {
  const { projectRoot, engines } = fixture(t)
  writeFileSync(join(projectRoot, 'seats.txt'), '9\n')
  const request = 'What does seats.txt contain?'
  const falseAnswer = 'seats.txt contains 3.'
  const runner = new ScriptedRunner([
    tool('read-seats', 'read_file', { path: 'seats.txt' }),
    () => ({ type: 'text_delta', text: falseAnswer }),
    () => ({ type: 'text_delta', text: falseAnswer }),
  ])
  const engine = new ChatEngine({ task: request, projectRoot, model: 'deepseek-v4-flash', providerRunner: runner, maxTurns: 8 })
  const runId = engine.getEngineRunId()
  try {
    const events = await collect(engine, request)
    const last = events.at(-1)
    assert.equal(last?.type, 'failed', JSON.stringify(last))
    assert.ok(!JSON.stringify(events).includes(falseAnswer))
    assert.ok(!JSON.stringify(engine.getConversation()).includes(falseAnswer))
  } finally {
    engine.closeAdmissionStore()
  }
  const restored = await ChatEngine.restore(runId, {
    task: request, projectRoot, model: 'deepseek-v4-flash', maxTurns: 8,
    providerRunner: new ScriptedRunner([]),
  })
  engines.push(restored)
  assert.ok(!JSON.stringify(restored.getConversation()).includes(falseAnswer))
})

test('a repeated contradicted claim after an edit never reaches the terminal', async t => {
  const { projectRoot, engines } = fixture(t)
  const request = 'Write 9 to seats.txt, then read it and report its contents.'
  const falseAnswer = 'seats.txt contains 3.'
  const runner = new ScriptedRunner([
    tool('write', 'write_file', { path: 'seats.txt', content: '9\n' }),
    tool('read', 'read_file', { path: 'seats.txt' }),
    () => ({ type: 'text_delta', text: falseAnswer }),
    () => ({ type: 'text_delta', text: falseAnswer }),
  ])
  const engine = new ChatEngine({ task: request, projectRoot, model: 'deepseek-v4-flash', providerRunner: runner, maxTurns: 8 })
  engines.push(engine)
  const events = await collect(engine, request)
  const last = events.at(-1)
  assert.notEqual(last?.type, 'done', JSON.stringify(last))
  assert.ok(!JSON.stringify(events).includes(falseAnswer), JSON.stringify(events).slice(-600))
  assert.ok(!JSON.stringify(engine.getConversation()).includes(falseAnswer))
})

test('a wrong count is repaired from the source before publication', async t => {
  const { projectRoot, engines } = fixture(t)
  writeFileSync(join(projectRoot, 'guests.txt'), 'Ren\nAda\nKim\n')
  const task = 'Use guests.txt. Put the sorted guest names in arrivals.txt and the guest count in seats.txt.'
  const falseAnswer = 'I wrote arrivals.txt and seats.txt. The guest count is 9.'
  const corrected = 'I wrote arrivals.txt and seats.txt. The guest count is 3.'
  const runner = new ScriptedRunner([
    tool('read-guests', 'read_file', { path: 'guests.txt' }),
    tool('write-arrivals', 'write_file', { path: 'arrivals.txt', content: 'Ada\nKim\nRen\n' }),
    tool('read-arrivals', 'read_file', { path: 'arrivals.txt' }),
    tool('write-seats', 'write_file', { path: 'seats.txt', content: '9\n' }),
    tool('read-seats', 'read_file', { path: 'seats.txt' }),
    () => ({ type: 'text_delta', text: falseAnswer }),
    messages => {
      assert.match(JSON.stringify(messages), /seats\.txt contains 9, but guests\.txt lists 3 entries/)
      return tool('repair-seats', 'write_file', { path: 'seats.txt', content: '3\n' })(messages)
    },
    tool('recheck-seats', 'read_file', { path: 'seats.txt' }),
    () => ({ type: 'text_delta', text: corrected }),
  ])
  const engine = new ChatEngine({ task, projectRoot, model: 'deepseek-v4-flash', providerRunner: runner, maxTurns: 12 })
  engines.push(engine)
  const events = await collect(engine, task)
  assert.equal(readFileSync(join(projectRoot, 'seats.txt'), 'utf8'), '3\n')
  assert.equal(readFileSync(join(projectRoot, 'arrivals.txt'), 'utf8'), 'Ada\nKim\nRen\n')
  const last = events.at(-1)
  assert.equal(last?.type, 'done', JSON.stringify(last))
  assert.ok(!JSON.stringify([events, engine.getConversation()]).includes(falseAnswer))
})

test('a plain text file delivery does not demand an unrelated software test', async t => {
  const { projectRoot, engines } = fixture(t)
  const task = 'Write 9 to seats.txt, then read it and report its contents.'
  const runner = new ScriptedRunner([
    tool('write', 'write_file', { path: 'seats.txt', content: '9\n' }),
    tool('read', 'read_file', { path: 'seats.txt' }),
    () => ({ type: 'text_delta', text: 'seats.txt contains 9.' }),
  ])
  const engine = new ChatEngine({ task, projectRoot, model: 'deepseek-v4-flash', providerRunner: runner, maxTurns: 6 })
  engines.push(engine)
  const events = await collect(engine, task)
  const last = events.at(-1)
  assert.equal(last?.type, 'done', JSON.stringify(last))
  assert.equal(readFileSync(join(projectRoot, 'seats.txt'), 'utf8'), '9\n')
  assert.ok(!JSON.stringify(events).includes('COMPLETION_GATE_REJECTED'))
})
