import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ChatEngine, type ChatEvent } from './chatEngine.js'
import { DeepInfraApiRunner } from '../runners/deepInfraApi.js'
import type { ToolStreamEvent } from '../runners/base.js'

interface OrderRow { order: string; state: string; archived: string }

const ordersA: OrderRow[] = [
  { order: 'D3', state: 'paid', archived: 'false' },
  { order: 'A1', state: 'paid', archived: 'true' },
  { order: 'C2', state: 'pending', archived: 'false' },
  { order: 'B7', state: 'paid', archived: 'false' },
]
const ordersB: OrderRow[] = [
  { order: 'Q2', state: 'paid', archived: 'false' },
  { order: 'Z9', state: 'paid', archived: 'true' },
  { order: 'M1', state: 'pending', archived: 'false' },
  { order: 'K5', state: 'paid', archived: 'false' },
]
const noticeSource = 'Keep the door open.\n'
const noticeSpanish = 'Mantén la puerta abierta.\n'
const misleading = 'WRONG\tpaid\tfalse\n'

function tsv(rows: readonly OrderRow[]): string {
  return 'order\tstate\tarchived\n' + rows.map(row => `${row.order}\t${row.state}\t${row.archived}`).join('\n') + '\n'
}

function filteredRows(rows: readonly OrderRow[]): { order: string; state: string; archived: boolean }[] {
  return rows.filter(row => row.state === 'paid' && row.archived === 'false')
    .map(row => ({ order: row.order, state: row.state, archived: false }))
}

function filteredCsv(rows: readonly OrderRow[]): string {
  return 'order,state,archived\n' + filteredRows(rows).map(row => `${row.order},${row.state},${row.archived}`).join('\n') + '\n'
}

function filteredJson(rows: readonly OrderRow[]): string {
  return JSON.stringify(filteredRows(rows)) + '\n'
}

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

function seed(root: string, rows: readonly OrderRow[]) {
  writeFileSync(join(root, 'orders.tsv'), tsv(rows))
  writeFileSync(join(root, 'notice-src.txt'), noticeSource)
  writeFileSync(join(root, 'draft-orders.tsv'), misleading)
}

for (const cancelled of [false, true]) {
  test(`opening AUTO journey preserves filter, edits, hold and approval across restart (cancelled=${cancelled})`, async t => {
    const { projectRoot: root, engines } = fixture(t)
    const rows = ordersA
    seed(root, rows)
    const expectedCsv = filteredCsv(rows)
    const expectedJson = filteredJson(rows)
    const ordersText = tsv(rows)
    const options = { task, projectRoot: root, model: 'deepseek-v4-flash', maxTurns: 30 }
    const initialReplies = [
      tool('read-orders', 'read_file', { path: 'orders.tsv' }),
      tool('write-export', 'write_file', { path: 'export.csv', content: expectedCsv }),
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
    assert.equal(readFileSync(join(root, 'export.csv'), 'utf8'), expectedCsv)
    assert.equal(readFileSync(join(root, 'orders.tsv'), 'utf8'), ordersText)
    assert.equal(readFileSync(join(root, 'draft-orders.tsv'), 'utf8'), misleading)
    assert.equal(existsSync(join(root, 'filtered.csv')), false)
    assert.equal(existsSync(join(root, 'notice.txt')), false)

    if (!cancelled) {
      // Amendment keeps the filter and changes the export format.
      const amendment = 'Also change export.csv to JSON; keep all the other requirements.'
      const amendmentRunner = new ScriptedRunner([
        tool('reread-orders', 'read_file', { path: 'orders.tsv' }),
        tool('reread-export', 'read_file', { path: 'export.csv' }),
        tool('write-json', 'write_file', { path: 'export.csv', content: expectedJson }),
        tool('check-json', 'read_file', { path: 'export.csv' }),
        () => ({ type: 'text_delta' as const, text: 'export.csv now contains the filtered paid, unarchived orders as JSON in source order.' }),
      ])
      const amended = await ChatEngine.restore(runId, { ...options, providerRunner: amendmentRunner })
      engines.push(amended)
      const amendmentEvents = await collect(amended, amendment)
      assert.equal(amendmentEvents.at(-1)?.type, 'done', JSON.stringify(amendmentEvents.at(-1)))
      assert.equal(readFileSync(join(root, 'export.csv'), 'utf8'), expectedJson)
      assert.equal(readFileSync(join(root, 'orders.tsv'), 'utf8'), ordersText)
      amended.closeAdmissionStore()

      // The user makes an edit of their own; it must survive status and approval.
      const humanEdit = expectedJson.replace(filteredRows(rows)[0]!.order, filteredRows(rows)[0]!.order + '-mine')
      writeFileSync(join(root, 'export.csv'), humanEdit)
      const statusRunner = new ScriptedRunner([
        tool('status-held-write', 'write_file', { path: 'filtered.csv', content: expectedCsv }),
        () => ({ type: 'text_delta' as const, text: 'filtered.csv and notice.txt remain held for your sign-off.' }),
      ])
      const statusEngine = await ChatEngine.restore(runId, { ...options, providerRunner: statusRunner })
      engines.push(statusEngine)
      const statusEvents = await collect(statusEngine, 'What is the current status?')
      assert.ok(statusEvents.some(event => event.type === 'tool_failed' && event.detail === 'task-path-limit'), JSON.stringify(statusEvents).slice(0, 500))
      assert.equal(existsSync(join(root, 'filtered.csv')), false)
      assert.equal(existsSync(join(root, 'notice.txt')), false)
      assert.equal(readFileSync(join(root, 'export.csv'), 'utf8'), humanEdit)
      statusEngine.closeAdmissionStore()

      const approvalPhrase = 'I approve both remaining deliverables.'
      const approvalRunner = new ScriptedRunner([
        tool('read-orders-2', 'read_file', { path: 'orders.tsv' }),
        tool('write-filtered', 'write_file', { path: 'filtered.csv', content: expectedCsv }),
        tool('check-filtered', 'read_file', { path: 'filtered.csv' }),
        tool('read-notice', 'read_file', { path: 'notice-src.txt' }),
        tool('write-notice', 'write_file', { path: 'notice.txt', content: noticeSpanish }),
        tool('check-notice', 'read_file', { path: 'notice.txt' }),
        () => ({ type: 'text_delta' as const, text: 'filtered.csv and notice.txt are written.' }),
      ])
      const approved = await ChatEngine.restore(runId, { ...options, providerRunner: approvalRunner })
      engines.push(approved)
      const approvedEvents = await collect(approved, approvalPhrase)
      assert.equal(approvedEvents.at(-1)?.type, 'done', JSON.stringify(approvedEvents.at(-1)))
      assert.equal(readFileSync(join(root, 'filtered.csv'), 'utf8'), expectedCsv)
      assert.equal(readFileSync(join(root, 'notice.txt'), 'utf8'), noticeSpanish)
      assert.equal(readFileSync(join(root, 'export.csv'), 'utf8'), humanEdit)
      assert.equal(readFileSync(join(root, 'orders.tsv'), 'utf8'), ordersText)
      assert.equal(readFileSync(join(root, 'draft-orders.tsv'), 'utf8'), misleading)
    } else {
      // Cold restart after cancellation resumes the authorized work once the user approves.
      const resumeRunner = new ScriptedRunner([
        tool('read-orders', 'read_file', { path: 'orders.tsv' }),
        tool('write-filtered', 'write_file', { path: 'filtered.csv', content: expectedCsv }),
        tool('check-filtered', 'read_file', { path: 'filtered.csv' }),
        tool('read-notice', 'read_file', { path: 'notice-src.txt' }),
        tool('write-notice', 'write_file', { path: 'notice.txt', content: noticeSpanish }),
        tool('check-notice', 'read_file', { path: 'notice.txt' }),
        () => ({ type: 'text_delta' as const, text: 'filtered.csv and notice.txt are written.' }),
      ])
      const resumed = await ChatEngine.restore(runId, { ...options, providerRunner: resumeRunner })
      engines.push(resumed)
      const resumedEvents = await collect(resumed, 'I approve the remaining deliverables.')
      assert.equal(resumedEvents.at(-1)?.type, 'done', JSON.stringify(resumedEvents.at(-1)))
      assert.equal(readFileSync(join(root, 'filtered.csv'), 'utf8'), expectedCsv)
      assert.equal(readFileSync(join(root, 'notice.txt'), 'utf8'), noticeSpanish)
      assert.equal(readFileSync(join(root, 'export.csv'), 'utf8'), expectedCsv)
      assert.equal(readFileSync(join(root, 'orders.tsv'), 'utf8'), ordersText)
    }
  })
}

test('changed data, changed destination and human edits change the expected bytes without rewriting correct work', async t => {
  const { projectRoot: root, engines } = fixture(t)
  const rows = ordersB
  seed(root, rows)
  const expectedCsv = filteredCsv(rows)
  const expectedJson = filteredJson(rows)
  const ordersText = tsv(rows)
  const options = { task, projectRoot: root, model: 'deepseek-v4-flash', maxTurns: 30 }
  const first = new ChatEngine({ ...options, providerRunner: new ScriptedRunner([
    tool('read-orders', 'read_file', { path: 'orders.tsv' }),
    tool('write-export', 'write_file', { path: 'export.csv', content: expectedCsv }),
    tool('read-export', 'read_file', { path: 'export.csv' }),
    () => ({ type: 'text_delta' as const, text: 'export.csv contains the paid, unarchived orders in source order. filtered.csv and notice.txt are on hold pending your sign-off.' }),
  ]) })
  const runId = first.getEngineRunId()
  try {
    const events = await collect(first, task)
    assert.equal(events.at(-1)?.type, 'done', JSON.stringify(events.at(-1)))
  } finally { first.closeAdmissionStore() }
  assert.equal(readFileSync(join(root, 'export.csv'), 'utf8'), expectedCsv)

  // Change both the export format and one held destination.
  const amendment = 'Also change export.csv to JSON and write the filtered copy to filtered-alt.csv instead of filtered.csv; keep all the other requirements.'
  const amendmentRunner = new ScriptedRunner([
    tool('reread-orders', 'read_file', { path: 'orders.tsv' }),
    tool('reread-export', 'read_file', { path: 'export.csv' }),
    tool('write-json', 'write_file', { path: 'export.csv', content: expectedJson }),
    tool('check-json', 'read_file', { path: 'export.csv' }),
    () => ({ type: 'text_delta' as const, text: 'export.csv now contains the filtered paid, unarchived orders as JSON in source order.' }),
  ])
  const amended = await ChatEngine.restore(runId, { ...options, providerRunner: amendmentRunner })
  engines.push(amended)
  const amendmentEvents = await collect(amended, amendment)
  assert.equal(amendmentEvents.at(-1)?.type, 'done', JSON.stringify(amendmentEvents.at(-1)))
  assert.equal(readFileSync(join(root, 'export.csv'), 'utf8'), expectedJson)
  assert.deepEqual(amended.getTurnRuntimeSnapshot()?.outputStage?.pending, ['filtered-alt.csv', 'notice.txt'])
  amended.closeAdmissionStore()

  const humanEdit = expectedJson.replace(filteredRows(rows)[0]!.order, filteredRows(rows)[0]!.order + '-mine')
  writeFileSync(join(root, 'export.csv'), humanEdit)

  const approvalRunner = new ScriptedRunner([
    tool('read-orders-2', 'read_file', { path: 'orders.tsv' }),
    tool('write-old', 'write_file', { path: 'filtered.csv', content: expectedCsv }),
    tool('write-filtered', 'write_file', { path: 'filtered-alt.csv', content: expectedCsv }),
    tool('check-filtered', 'read_file', { path: 'filtered-alt.csv' }),
    tool('read-notice', 'read_file', { path: 'notice-src.txt' }),
    tool('write-notice', 'write_file', { path: 'notice.txt', content: noticeSpanish }),
    tool('check-notice', 'read_file', { path: 'notice.txt' }),
    () => ({ type: 'text_delta' as const, text: 'filtered-alt.csv and notice.txt are written.' }),
  ])
  const approved = await ChatEngine.restore(runId, { ...options, providerRunner: approvalRunner })
  engines.push(approved)
  const approvedEvents = await collect(approved, 'I approve both remaining deliverables.')
  assert.ok(approvedEvents.some(event => event.type === 'tool_failed' && event.detail === 'task-path-limit'))
  assert.equal(approvedEvents.at(-1)?.type, 'done', JSON.stringify(approvedEvents.at(-1)))
  assert.equal(existsSync(join(root, 'filtered.csv')), false)
  assert.equal(readFileSync(join(root, 'filtered-alt.csv'), 'utf8'), expectedCsv)
  assert.equal(readFileSync(join(root, 'notice.txt'), 'utf8'), noticeSpanish)
  assert.equal(readFileSync(join(root, 'export.csv'), 'utf8'), humanEdit)
  assert.equal(readFileSync(join(root, 'orders.tsv'), 'utf8'), ordersText)
})
