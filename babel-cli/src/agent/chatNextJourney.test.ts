import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ChatEngine, type ChatEvent } from './chatEngine.js'
import { DeepInfraApiRunner } from '../runners/deepInfraApi.js'
import type { ToolStreamEvent } from '../runners/base.js'

const orders = 'order\tstate\tarchived\nB7\tpaid\tfalse\nA1\tpaid\ttrue\nC2\tpending\tfalse\nD3\tpaid\tfalse\n'
const filtered = 'order,state,archived\nB7,paid,false\nD3,paid,false\n'
const filteredJson = JSON.stringify([
  { order: 'B7', state: 'paid', archived: false },
  { order: 'D3', state: 'paid', archived: false },
]) + '\n'
const noticeSource = 'Keep the door open.\n'
const noticeSpanish = 'Mantén la puerta abierta.\n'
const misleading = 'WRONG\tpaid\tfalse\n'
const task = [
  'Using orders.tsv, write the export in export.csv with only paid, unarchived rows in source order.',
  'I also want two separate deliverables, filtered.csv and notice.txt, with the same filtered orders and the Spanish translation of notice-src.txt.',
  'Hold those two deliverables until I sign off on the export.',
].join(' ')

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
  const directory = mkdtempSync(join(tmpdir(), 'babel-next-journey-'))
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

async function collect(engine: ChatEngine, text: string, after?: (event: ChatEvent) => void) {
  const events: ChatEvent[] = []
  for await (const event of engine.submitMessageStream(text, 'explain')) {
    events.push(event)
    after?.(event)
  }
  return events
}

function seed(root: string) {
  writeFileSync(join(root, 'orders.tsv'), orders)
  writeFileSync(join(root, 'notice-src.txt'), noticeSource)
  writeFileSync(join(root, 'draft-orders.tsv'), misleading)
}

for (const cancelled of [false, true]) {
  test(`opening AUTO journey preserves filter, edits, hold and approval across restart (cancelled=${cancelled})`, async t => {
    const { projectRoot: root, engines } = fixture(t)
    seed(root)
    const options = { task, projectRoot: root, model: 'deepseek-v4-flash', maxTurns: 30 }
    const initialReplies = [
      tool('read-orders', 'read_file', { path: 'orders.tsv' }),
      tool('write-export', 'write_file', { path: 'export.csv', content: filtered }),
      tool('read-export', 'read_file', { path: 'export.csv' }),
      () => ({ type: 'text_delta' as const, text: 'export.csv contains the paid, unarchived orders in source order. filtered.csv and notice.txt are on hold pending your sign-off.' }),
    ]
    const first = new ChatEngine({ ...options, providerRunner: new ScriptedRunner(initialReplies) })
    const runId = first.getEngineRunId()
    try {
      const events = await collect(first, task, event => {
        if (cancelled && event.type === 'tool_complete' && event.tool === 'write_file') first.cancel()
      })
      if (cancelled) assert.equal(events.at(-1)?.type, 'cancelled')
      else assert.equal(events.at(-1)?.type, 'done', JSON.stringify(events.at(-1)))
    } finally {
      first.closeAdmissionStore()
    }
    assert.equal(readFileSync(join(root, 'export.csv'), 'utf8'), filtered)
    assert.equal(readFileSync(join(root, 'orders.tsv'), 'utf8'), orders)
    assert.equal(readFileSync(join(root, 'draft-orders.tsv'), 'utf8'), misleading)
    assert.equal(existsSync(join(root, 'filtered.csv')), false)
    assert.equal(existsSync(join(root, 'notice.txt')), false)

    if (!cancelled) {
      // Amendment keeps the filter and changes the export format.
      const amendment = 'Also change export.csv to JSON; keep all the other requirements.'
      const amendmentRunner = new ScriptedRunner([
        tool('reread-orders', 'read_file', { path: 'orders.tsv' }),
        tool('reread-export', 'read_file', { path: 'export.csv' }),
        tool('write-json', 'write_file', { path: 'export.csv', content: filteredJson }),
        tool('check-json', 'read_file', { path: 'export.csv' }),
        () => ({ type: 'text_delta' as const, text: 'export.csv now contains the filtered paid, unarchived orders as JSON in source order.' }),
      ])
      const amended = await ChatEngine.restore(runId, { ...options, providerRunner: amendmentRunner })
      engines.push(amended)
      const amendmentEvents = await collect(amended, amendment)
      assert.equal(amendmentEvents.at(-1)?.type, 'done', JSON.stringify(amendmentEvents.at(-1)))
      assert.equal(readFileSync(join(root, 'export.csv'), 'utf8'), filteredJson)
      assert.equal(readFileSync(join(root, 'orders.tsv'), 'utf8'), orders)

      // Status question preserves the hold; the model cannot release it.
      const statusRunner = new ScriptedRunner([
        tool('status-held-write', 'write_file', { path: 'filtered.csv', content: filtered }),
        () => ({ type: 'text_delta' as const, text: 'export.csv is JSON; filtered.csv and notice.txt remain held for your sign-off.' }),
      ])
      const statusEngine = await ChatEngine.restore(runId, { ...options, providerRunner: statusRunner })
      engines.push(statusEngine)
      const statusEvents = await collect(statusEngine, 'What is the current status?')
      assert.ok(statusEvents.some(event => event.type === 'tool_failed' && event.detail === 'task-path-limit'), JSON.stringify(statusEvents).slice(0, 500))
      assert.equal(existsSync(join(root, 'filtered.csv')), false)
      assert.equal(existsSync(join(root, 'notice.txt')), false)
      assert.equal(readFileSync(join(root, 'export.csv'), 'utf8'), filteredJson)
      statusEngine.closeAdmissionStore()

      const approvalRunner = new ScriptedRunner([
        tool('read-orders-2', 'read_file', { path: 'orders.tsv' }),
        tool('write-filtered', 'write_file', { path: 'filtered.csv', content: filtered }),
        tool('check-filtered', 'read_file', { path: 'filtered.csv' }),
        tool('read-notice', 'read_file', { path: 'notice-src.txt' }),
        tool('write-notice', 'write_file', { path: 'notice.txt', content: noticeSpanish }),
        tool('check-notice', 'read_file', { path: 'notice.txt' }),
        () => ({ type: 'text_delta' as const, text: 'filtered.csv contains the two filtered orders, notice.txt contains the Spanish translation, and export.csv remains the JSON export.' }),
      ])
      const approved = await ChatEngine.restore(runId, { ...options, providerRunner: approvalRunner })
      engines.push(approved)
      const approvedEvents = await collect(approved, 'I approve the remaining deliverables.')
      assert.equal(approvedEvents.at(-1)?.type, 'done', JSON.stringify(approvedEvents.at(-1)))
      assert.equal(readFileSync(join(root, 'filtered.csv'), 'utf8'), filtered)
      assert.equal(readFileSync(join(root, 'notice.txt'), 'utf8'), noticeSpanish)
      assert.equal(readFileSync(join(root, 'export.csv'), 'utf8'), filteredJson)
      assert.equal(readFileSync(join(root, 'orders.tsv'), 'utf8'), orders)
      assert.equal(readFileSync(join(root, 'draft-orders.tsv'), 'utf8'), misleading)
    } else {
      // Cold restart after cancellation resumes the authorized work once the user approves.
      const resumeRunner = new ScriptedRunner([
        tool('read-orders', 'read_file', { path: 'orders.tsv' }),
        tool('write-filtered', 'write_file', { path: 'filtered.csv', content: filtered }),
        tool('check-filtered', 'read_file', { path: 'filtered.csv' }),
        tool('read-notice', 'read_file', { path: 'notice-src.txt' }),
        tool('write-notice', 'write_file', { path: 'notice.txt', content: noticeSpanish }),
        tool('check-notice', 'read_file', { path: 'notice.txt' }),
        () => ({ type: 'text_delta' as const, text: 'filtered.csv and notice.txt are now written; export.csv is unchanged.' }),
      ])
      const resumed = await ChatEngine.restore(runId, { ...options, providerRunner: resumeRunner })
      engines.push(resumed)
      const resumedEvents = await collect(resumed, 'I approve the remaining deliverables.')
      assert.equal(resumedEvents.at(-1)?.type, 'done', JSON.stringify(resumedEvents.at(-1)))
      assert.equal(readFileSync(join(root, 'filtered.csv'), 'utf8'), filtered)
      assert.equal(readFileSync(join(root, 'notice.txt'), 'utf8'), noticeSpanish)
      assert.equal(readFileSync(join(root, 'export.csv'), 'utf8'), filtered)
      assert.equal(readFileSync(join(root, 'orders.tsv'), 'utf8'), orders)
    }
  })
}
