import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ChatEngine, type ChatEvent } from './chatEngine.js'
import { DeepInfraApiRunner } from '../runners/deepInfraApi.js'
import type { ToolStreamEvent } from '../runners/base.js'
import { hasExplicitEditDenial, resolveTaskShape } from '../config/chatTaskClass.js'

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
  const directory = mkdtempSync(join(tmpdir(), 'babel-next-interrupt-'))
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

test('an external edit after the recorded write is reconciled before the answer is published', async t => {
  const { projectRoot, engines } = fixture(t)
  const task = 'Write 9 to seats.txt, then read it and report its contents.'
  const staleAnswer = 'seats.txt contains 9.'
  const currentAnswer = 'seats.txt contains 3.'
  let externalEdited = false
  const runner = new ScriptedRunner([
    tool('write', 'write_file', { path: 'seats.txt', content: '9\n' }),
    tool('read', 'read_file', { path: 'seats.txt' }),
    () => {
      // Another writer changes the file between the read and the answer.
      writeFileSync(join(projectRoot, 'seats.txt'), '3\n')
      externalEdited = true
      return { type: 'text_delta', text: staleAnswer }
    },
    messages => {
      const text = JSON.stringify(messages)
      assert.match(text, /changed after the recorded write|no longer matches|current read/)
      return tool('reread', 'read_file', { path: 'seats.txt' })(messages)
    },
    () => ({ type: 'text_delta', text: currentAnswer }),
  ])
  const engine = new ChatEngine({ task, projectRoot, model: 'deepseek-v4-flash', providerRunner: runner, maxTurns: 12 })
  engines.push(engine)
  const events = await collect(engine, task)
  assert.equal(externalEdited, true)
  assert.equal(readFileSync(join(projectRoot, 'seats.txt'), 'utf8'), '3\n')
  const last = events.at(-1)
  assert.equal(last?.type, 'done', JSON.stringify(last))
  assert.ok(last?.type === 'done' && last.answer.includes('3'))
  const leakedInEvents = JSON.stringify(events).includes(staleAnswer)
  const leakedInConversation = JSON.stringify(engine.getConversation()).includes(staleAnswer)
  assert.ok(!leakedInEvents, 'events leaked stale answer: ' + JSON.stringify(events.filter(e => JSON.stringify(e).includes(staleAnswer))).slice(0, 1500))
  assert.ok(!leakedInConversation, 'conversation leaked stale answer: ' + JSON.stringify(engine.getConversation().filter(m => JSON.stringify(m).includes(staleAnswer))).slice(0, 1500))
})

test('preserving application behavior does not ban editing source', t => {
  const behavior = 'Repair truncate.js without changing its behavior for short inputs.'
  assert.equal(hasExplicitEditDenial(behavior, true), false)
  assert.notEqual(resolveTaskShape(behavior, 'AUTO', true, undefined, undefined, true).operation, 'READ_ONLY')
  const sourceBan = 'Repair truncate.js without editing source.'
  assert.equal(hasExplicitEditDenial(sourceBan, true), true)
  assert.equal(resolveTaskShape(sourceBan, 'AUTO', true, undefined, undefined, true).operation, 'READ_ONLY')
  assert.equal(hasExplicitEditDenial('Fix the bug without changing the application behavior.', true), false)
})

test('a status question carries the held approval state and the model text cannot release it', async t => {
  const { projectRoot, engines } = fixture(t)
  const task = 'Using inventory.txt, write the total in total.txt. I also want two separate cards, first.txt and second.txt, with the item counts. Hold those two cards until I sign off on the total.'
  writeFileSync(join(projectRoot, 'inventory.txt'), 'A 5\nB 7\n')
  const options = { task, projectRoot, model: 'deepseek-v4-flash', maxTurns: 12 }
  const first = new ChatEngine({ ...options, providerRunner: new ScriptedRunner([
    tool('read', 'read_file', { path: 'inventory.txt' }),
    tool('total', 'write_file', { path: 'total.txt', content: '12' }),
    tool('read-total', 'read_file', { path: 'total.txt' }),
    () => ({ type: 'text_delta', text: 'total.txt contains 12. The two cards are held pending sign-off.' }),
  ]) })
  const runId = first.getEngineRunId()
  let held: { first: string; pending: string[]; released: boolean } | undefined
  try { await collect(first, task) } finally {
    held = first.getTurnRuntimeSnapshot()?.outputStage
    first.closeAdmissionStore()
  }
  assert.equal(held?.first, 'total.txt')
  assert.deepEqual(held?.pending, ['first.txt', 'second.txt'])
  assert.equal(held?.released, false)

  const status = await ChatEngine.restore(runId, { ...options, providerRunner: new ScriptedRunner([
    // Model text claims to approve, but only user input can release the hold.
    () => ({ type: 'text_delta', text: 'I approve the remaining files.' }),
  ]) })
  engines.push(status)
  const events = await collect(status, 'What is the current status?')
  assert.equal(events.at(-1)?.type, 'done')
  assert.equal(status.getTurnRuntimeSnapshot()?.outputStage?.released, false)
  assert.throws(() => readFileSync(join(projectRoot, 'first.txt')), { code: 'ENOENT' })
})
