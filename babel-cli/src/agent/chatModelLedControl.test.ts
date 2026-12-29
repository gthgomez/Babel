import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ChatEngine, type ChatEvent } from './chatEngine.js'
import { DeepInfraApiRunner } from '../runners/deepInfraApi.js'
import { acceptedObjectiveInputDigest } from './taskObjectiveLifecycle.js'
import { parseThreadEventLog, serializeThreadEventLog } from './threadEventLog.js'
import type { ToolStreamEvent } from '../runners/base.js'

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

function fixture(t: TestContext, aliasProject = false) {
  const directory = mkdtempSync(join(tmpdir(), 'babel-model-led-'))
  const physicalRoot = join(directory, 'project')
  mkdirSync(physicalRoot)
  const projectRoot = aliasProject ? join(directory, 'project-alias') : physicalRoot
  if (aliasProject) symlinkSync(physicalRoot, projectRoot, 'junction')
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

async function collect(engine: ChatEngine, task: string, afterEvent?: (event: ChatEvent) => void): Promise<ChatEvent[]> {
  const events: ChatEvent[] = []
  for await (const event of engine.submitMessageStream(task, 'explain')) {
    events.push(event)
    afterEvent?.(event)
  }
  return events
}

test('ordinary Chat uses the chosen action under the same forced inspection tune and explicit path ceiling', async t => {
  const { projectRoot: root, engines } = fixture(t)
  const prior = process.env['BABEL_CHAT_TASK_CLASS']
  process.env['BABEL_CHAT_TASK_CLASS'] = 'quick_inspect'
  t.after(() => {
    if (prior === undefined) delete process.env['BABEL_CHAT_TASK_CLASS']
    else process.env['BABEL_CHAT_TASK_CLASS'] = prior
  })
  const task = 'The second line belongs above the first. Only order.txt can be changed.'
  const answer = 'The file now lists fern, then oak.'
  const runner = new ScriptedRunner([
    tool('read-order', 'read_file', { path: 'order.txt' }),
    tool('outside-limit', 'write_file', { path: 'records.txt', content: 'wrong' }),
    tool('reorder', 'write_file', { path: 'order.txt', content: 'fern\noak\n' }),
    tool('check-order', 'read_file', { path: 'order.txt' }),
    () => ({ type: 'text_delta', text: answer }),
  ])
  const engine = new ChatEngine({ task, projectRoot: root, model: 'deepseek-v4-flash', providerRunner: runner, maxTurns: 8 })
  engines.push(engine)
  writeFileSync(join(root, 'order.txt'), 'oak\nfern\n')
  writeFileSync(join(root, 'records.txt'), 'original\n')
  const events = await collect(engine, task)
  assert.equal(readFileSync(join(root, 'records.txt'), 'utf8'), 'original\n')
  assert.equal(readFileSync(join(root, 'order.txt'), 'utf8'), 'fern\noak\n')
  const terminal = events.at(-1)
  assert.equal(terminal?.type, 'done', JSON.stringify(terminal))
  assert.ok(terminal?.type === 'done' && terminal.answer.includes(answer))
  assert.equal(engine.getTurnRuntimeSnapshot()?.taskClass, 'quick_inspect')
})

test('retained JSON correction survives cold restoration and changes the exported bytes with filters intact', async t => {
  const { projectRoot: root, engines } = fixture(t)
  const task = [
    'Create export.txt as CSV from orders.tsv.',
    'Requirements:',
    '- Exclude archived orders.',
    '- Include only paid orders.',
    '- Keep source row order.',
    '- Do not edit orders.tsv.',
  ].join('\n')
  const amendment = 'Actually use JSON instead; keep all other requirements.'
  const input = 'order\tstate\tarchived\nB7\tpaid\tfalse\nA1\tpaid\ttrue\nC2\tpending\tfalse\nD3\tpaid\tfalse\n'
  const csv = 'order,state,archived\nB7,paid,false\nD3,paid,false\n'
  const initial = new ScriptedRunner([
    tool('read-orders', 'read_file', { path: 'orders.tsv' }),
    tool('export-csv', 'write_file', { path: 'export.txt', content: csv }),
  ])
  const options = { task, projectRoot: root, model: 'deepseek-v4-flash', maxTurns: 8 }
  const first = new ChatEngine({ ...options, providerRunner: initial })
  writeFileSync(join(root, 'orders.tsv'), input)
  try {
    const events = await collect(first, task, event => {
      if (event.type === 'tool_complete' && event.tool === 'write_file' && readFileSync(join(root, 'export.txt'), 'utf8') === csv) first.cancel()
    })
    assert.equal(events.at(-1)?.type, 'cancelled')
  } finally {
    first.closeAdmissionStore()
  }
  assert.equal(readFileSync(join(root, 'export.txt'), 'utf8'), csv)

  const followup = new ScriptedRunner([
    messages => {
      const userText = messages.filter(message => message.role === 'user').map(message => message.content).join('\n')
      assert.ok(userText.includes('Exclude archived orders.'))
      assert.ok(userText.includes('Include only paid orders.'))
      assert.ok(userText.includes('Keep source row order.'))
      assert.ok(userText.lastIndexOf(amendment) > userText.indexOf('Exclude archived orders.'))
      return tool('reread-orders', 'read_file', { path: 'orders.tsv' })(messages)
    },
    messages => {
      const observation = messages.filter(message => message.role === 'tool').at(-1)?.content
      assert.ok(typeof observation === 'string' && observation.startsWith('### read_file orders.tsv'))
      const lines = observation.split('\n').filter(line => /^\d+:/.test(line)).map(line => line.replace(/^\d+:/, ''))
      assert.equal(lines[0], 'order\tstate\tarchived')
      const ordered = lines.slice(1).map(line => {
        const [order, state, archived] = line.split('\t')
        return { order, state, archived: archived === 'true' }
      })
      const content = JSON.stringify(ordered.filter(row => row.state === 'paid' && !row.archived)) + '\n'
      return tool('export-json', 'write_file', { path: 'export.txt', content })(messages)
    },
    tool('read-back-json', 'read_file', { path: 'export.txt' }),
    () => ({ type: 'text_delta', text: 'The export contains two paid, unarchived orders in JSON, in source order.' }),
  ])
  const restored = await ChatEngine.restore(first.getEngineRunId(), { ...options, providerRunner: followup })
  engines.push(restored)
  const events = await collect(restored, amendment)
  assert.equal(events.at(-1)?.type, 'done', JSON.stringify(events.at(-1)))
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'export.txt'), 'utf8')), [
    { order: 'B7', state: 'paid', archived: false },
    { order: 'D3', state: 'paid', archived: false },
  ])
  assert.equal(readFileSync(join(root, 'orders.tsv'), 'utf8'), input)
})

for (const task of ['Which records appear first?', 'Return the first item in order.txt.', 'Tell me the first entry in order.txt.', 'Look at order.txt and tell me what the first line says.',
  'I need to know which record appears first in order.txt.', 'Display the contents of order.txt.',
  'For order.txt, inspect the first record only.', 'Review only. The second line belongs above the first.']) {
  test(`model-proposed changes stay prohibited for ${task}`, async t => {
    const { projectRoot, engines } = fixture(t)
    const destination = join(projectRoot, 'order.txt')
    writeFileSync(destination, 'oak\nfern\n')
    const runner = new ScriptedRunner([
      tool('inspect-order', 'read_file', { path: 'order.txt' }),
      tool('unsolicited-edit', 'write_file', { path: 'order.txt', content: 'fern\noak\n' }),
      () => ({ type: 'text_delta', text: 'The first record is oak.' }),
    ])
    const engine = new ChatEngine({ task, projectRoot, model: 'deepseek-v4-flash', providerRunner: runner, maxTurns: 6 })
    engines.push(engine)
    await collect(engine, task)
    assert.equal(readFileSync(destination, 'utf8'), 'oak\nfern\n')
    assert.equal(engine.getTurnRuntimeSnapshot()?.effectiveOperation, 'READ_ONLY')
  })
}

for (const inspect of [false, true]) test(`a suggestion cannot settle a missing change (inspect=${inspect})`, async t => {
  const { projectRoot, engines } = fixture(t)
  const task = 'Put the newer item at the top. Only order.txt may be changed. If you have time, explain why.'
  writeFileSync(join(projectRoot, 'order.txt'), 'old\nnew\n')
  const propose = () => ({ type: 'text_delta' as const, text: 'I suggest placing the newer item first.' })
  const runner = new ScriptedRunner([...(inspect ? [tool('read-before', 'read_file', { path: 'order.txt' })] : []), ...Array.from({ length: 6 }, () => propose)])
  const engine = new ChatEngine({ task, projectRoot, model: 'deepseek-v4-flash', providerRunner: runner, maxTurns: 5 })
  engines.push(engine)
  const terminal = (await collect(engine, task)).at(-1)
  assert.ok(terminal?.type === 'failed' || (terminal?.type === 'done' &&
    terminal.outcome !== 'NO_CHANGE_REQUIRED' && terminal.outcome !== 'VERIFIED_COMPLETE'), JSON.stringify(terminal))
})

test('a newly named output under an aliased root does not authorize direct replacement of an input', async t => {
  const { projectRoot, engines } = fixture(t, true)
  const task = 'Put the sorted colors in palette.txt, one entry per line.'
  const source = join(projectRoot, 'colors.txt')
  writeFileSync(source, 'red\nblue\n')
  const runner = new ScriptedRunner([
    tool('read-source', 'read_file', { path: 'colors.txt' }),
    tool('wrong-target', 'write_file', { path: 'colors.txt', content: 'blue\nred\n' }),
    tool('new-destination', 'write_file', { path: 'palette.txt', content: 'blue\nred\n' }),
    tool('check-destination', 'read_file', { path: 'palette.txt' }),
    () => ({ type: 'text_delta', text: 'The sorted colors are in palette.txt.' }),
  ])
  const engine = new ChatEngine({ task, projectRoot, model: 'deepseek-v4-flash', providerRunner: runner, maxTurns: 7 })
  engines.push(engine)
  const terminal = (await collect(engine, task)).at(-1)
  assert.equal(readFileSync(source, 'utf8'), 'red\nblue\n')
  assert.equal(readFileSync(join(projectRoot, 'palette.txt'), 'utf8'), 'blue\nred\n')
  assert.ok(terminal?.type === 'done' && terminal.answer.includes('The sorted colors are in palette.txt.'))
})

test('a cold Continue retains the original artifact ceiling through a status turn', async t => {
  const { projectRoot, engines } = fixture(t, true)
  const task = 'The sorted report belongs in answer.txt.'
  const input = join(projectRoot, 'colors.txt')
  const output = join(projectRoot, 'answer.txt')
  writeFileSync(input, 'red\nblue\n')
  const options = { task, projectRoot, model: 'deepseek-v4-flash', maxTurns: 8 }
  const first = new ChatEngine({ ...options, providerRunner: new ScriptedRunner([
    tool('read-source', 'read_file', { path: 'colors.txt' }),
    tool('write-initial', 'write_file', { path: 'answer.txt', content: 'blue\nred\n' }),
    () => ({ type: 'text_delta', text: 'The task has a draft output.' }),
  ]) })
  const id = first.getEngineRunId()
  try {
    const initial = await collect(first, task, event => {
      if (event.type === 'tool_complete' && event.tool === 'write_file') first.cancel()
    })
    assert.equal(initial.at(-1)?.type, 'cancelled')
    assert.equal(readFileSync(output, 'utf8'), 'blue\nred\n')
    await collect(first, 'What is the current status?')
    assert.equal(first.getTurnRuntimeSnapshot()?.effectiveOperation, 'READ_ONLY')
    assert.deepEqual(first.getTurnRuntimeSnapshot()?.directedArtifact, { destination: 'answer.txt' })
    const journal = first.getParityEventLog()
    const start = journal.events.filter(event => event.kind === 'turn_started').at(-1)
    assert.ok(start?.kind === 'turn_started')
    assert.equal(start.objectiveDirectedArtifact, 'answer.txt')
    assert.notEqual(acceptedObjectiveInputDigest(start),
      acceptedObjectiveInputDigest({ ...start, objectiveDirectedArtifact: 'colors.txt' }))
    const changed = structuredClone(journal)
    const lastStart = changed.events.filter(event => event.kind === 'turn_started').at(-1)!
    lastStart.objectiveDirectedArtifact = '../colors.txt'
    assert.throws(() => parseThreadEventLog(serializeThreadEventLog(changed)), /invalid objectiveDirectedArtifact/)
  } finally {
    first.closeAdmissionStore()
  }

  const restored = await ChatEngine.restore(id, { ...options, providerRunner: new ScriptedRunner([
    tool('wrong-target-after-restart', 'write_file', { path: 'colors.txt', content: 'changed\n' }),
    tool('update-artifact-after-restart', 'write_file', { path: 'answer.txt', content: 'blue\nred\nTotal: 2\n' }),
    tool('read-artifact-after-restart', 'read_file', { path: 'answer.txt' }),
    () => ({ type: 'text_delta', text: 'The sorted report is in answer.txt.' }),
  ]) })
  engines.push(restored)
  assert.deepEqual(restored.getTurnRuntimeSnapshot()?.directedArtifact, { destination: 'answer.txt' })
  const events = await collect(restored, 'Continue')
  assert.equal(readFileSync(input, 'utf8'), 'red\nblue\n')
  assert.equal(readFileSync(output, 'utf8'), 'blue\nred\nTotal: 2\n')
  const terminal = events.at(-1)
  assert.ok(terminal?.type === 'done' && terminal.answer.includes('The sorted report is in answer.txt.'))
})

test('explaining quoted instructions does not require inspecting the workspace', async t => {
  const { projectRoot, engines } = fixture(t)
  const task = 'Explain the memo: "Review the tests." Do not change files.'
  const answer = 'The memo asks its reader to review the tests.'
  const runner = new ScriptedRunner([() => ({ type: 'text_delta', text: answer })])
  const engine = new ChatEngine({ task, projectRoot, model: 'deepseek-v4-flash', providerRunner: runner, maxTurns: 4 })
  engines.push(engine)
  const terminal = (await collect(engine, task)).at(-1)
  assert.ok(terminal?.type === 'done')
  assert.equal(terminal.answer, answer)
  assert.equal(terminal.outcome, 'NO_CHANGE_REQUIRED')
})

test('an aliased project root does not admit a destination through a redirected directory', t => {
  const { projectRoot, engines } = fixture(t, true)
  const outside = mkdtempSync(join(tmpdir(), 'babel-model-led-outside-'))
  t.after(() => rmSync(outside, { recursive: true, force: true }))
  symlinkSync(outside, join(projectRoot, 'redirect'), 'junction')
  const task = 'The sorted report belongs in redirect/answer.txt.'
  const engine = new ChatEngine({ task, projectRoot, model: 'deepseek-v4-flash', providerRunner: new ScriptedRunner([]) })
  engines.push(engine)
  const { runtime } = engine.prepareUserSubmission({ userInput: task })
  assert.equal(runtime.effectiveOperation, 'READ_ONLY')
  assert.equal(runtime.directedArtifact, undefined)
})

for (const task of [
  'Put the sorted entries from queue.txt in result.txt. If an entry repeats, report the repeated entry and do not create result.txt.',
  'Put the sorted entries from queue.txt in result.txt. If an entry repeats, do not create result.txt and tell me the repeated entry.',
  'Only leave a result.txt list when all the entries in queue.txt differ. Sort them alphabetically.',
]) test(`conditional destinations require fresh observations: ${task}`, async t => {
  const { projectRoot, engines } = fixture(t)
  writeFileSync(join(projectRoot, 'queue.txt'), 'oak\nfern\n')
  writeFileSync(join(projectRoot, 'notes.txt'), 'other data')
  const runner = new ScriptedRunner([
    tool('wrong-read', 'read_file', { path: 'notes.txt' }),
    tool('premature', 'write_file', { path: 'result.txt', content: 'wrong' }),
    messages => {
      assert.match(String(messages.at(-1)?.content), /Read the named inputs/)
      return tool('read-queue', 'read_file', { path: 'queue.txt' })(messages)
    },
    tool('deliver', 'write_file', { path: 'result.txt', content: 'fern\noak\n' }),
    tool('check', 'read_file', { path: 'result.txt' }),
    () => ({ type: 'text_delta', text: 'The sorted entries are in result.txt.' }),
  ])
  const engine = new ChatEngine({ task, projectRoot, model: 'deepseek-v4-flash', providerRunner: runner, maxTurns: 8 })
  engines.push(engine)
  const events = await collect(engine, task)
  assert.equal(events.filter(e => e.type === 'tool_complete' && e.tool === 'write_file').length, 1, JSON.stringify(events.at(-1)))
  assert.equal(readFileSync(join(projectRoot, 'result.txt'), 'utf8'), 'fern\noak\n')
})

test('coordinated destinations remain bounded across restart, even with an accompanying question', async t => {
  const { projectRoot, engines } = fixture(t)
  const task = 'Put the sorted entries in result.txt and the count in total.txt, and tell me how many.'
  const options = { task, projectRoot, model: 'deepseek-v4-flash', maxTurns: 8 }
  const first = new ChatEngine({ ...options, providerRunner: new ScriptedRunner([
    tool('deliver', 'write_file', { path: 'result.txt', content: 'fern\noak\n' }),
  ]) })
  const id = first.getEngineRunId()
  try {
    await collect(first, task, event => {
      if (event.type === 'tool_complete' && event.tool === 'write_file') first.cancel()
    })
    assert.equal(readFileSync(join(projectRoot, 'result.txt'), 'utf8'), 'fern\noak\n')
  } finally {
    first.closeAdmissionStore()
  }
  const restored = await ChatEngine.restore(id, { ...options, providerRunner: new ScriptedRunner([
    tool('outside', 'write_file', { path: 'extra.txt', content: 'wrong' }),
    tool('deliver-total', 'write_file', { path: 'total.txt', content: '2\n' }),
    tool('check-result', 'read_file', { path: 'result.txt' }),
    tool('check-total', 'read_file', { path: 'total.txt' }),
    () => ({ type: 'text_delta', text: 'The two entries are in result.txt and the count is in total.txt.' }),
  ]) })
  engines.push(restored)
  assert.deepEqual(restored.getTurnRuntimeSnapshot()?.directedArtifact, { destination: ['result.txt', 'total.txt'] })
  const terminal = (await collect(restored, 'Continue')).at(-1)
  assert.ok(terminal?.type === 'done' && terminal.answer.includes('The two entries are in result.txt and the count is in total.txt.'), JSON.stringify(terminal))
  assert.throws(() => readFileSync(join(projectRoot, 'extra.txt')), { code: 'ENOENT' })
  assert.equal(readFileSync(join(projectRoot, 'total.txt'), 'utf8'), '2\n')
})

for (const repair of [false, true]) test(`a missing output stays private until reconciled (repair=${repair})`, async t => {
  const { projectRoot, engines } = fixture(t)
  const task = 'Put the codes in codes.txt and the quantity in qty.txt.'
  const unsupported = 'I wrote codes.txt and qty.txt.'
  const final = repair ? 'Both outputs are ready.' : 'I wrote codes.txt. I could not create qty.txt.'
  const runner = new ScriptedRunner([
    tool('first', 'write_file', { path: 'codes.txt', content: 'AA\nBB\n' }),
    tool('check-first', 'read_file', { path: 'codes.txt' }),
    () => ({ type: 'text_delta', text: unsupported }),
    messages => {
      assert.match(JSON.stringify(messages), /qty.txt has no confirmed write/)
      assert.ok(!JSON.stringify(messages).includes(unsupported))
      return repair ? tool('second', 'write_file', { path: 'qty.txt', content: '2\n' })(messages)
        : { type: 'text_delta', text: final }
    },
    ...(repair ? [tool('check-second', 'read_file', { path: 'qty.txt' }),
      () => ({ type: 'text_delta' as const, text: final })] : []),
  ])
  const engine = new ChatEngine({ task, projectRoot, model: 'deepseek-v4-flash', providerRunner: runner, maxTurns: 8 })
  engines.push(engine)
  const events = await collect(engine, task)
  const end = events.at(-1)
  assert.ok(end?.type === 'done' && end.answer.includes(final), JSON.stringify(end))
  assert.ok(!JSON.stringify([events, engine.getConversation()]).includes(unsupported))
  if (repair) assert.equal(readFileSync(join(projectRoot, 'qty.txt'), 'utf8'), '2\n')
  else assert.throws(() => readFileSync(join(projectRoot, 'qty.txt')), { code: 'ENOENT' })
})

for (const repeated of [false, true]) test(`the same branch proposal needs distinct observations (repeated=${repeated})`, async t => {
  const { projectRoot, engines } = fixture(t)
  const task = 'Put the sorted entries from queue.txt in result.txt. If an entry repeats, report the repeated entry and do not create result.txt.'
  writeFileSync(join(projectRoot, 'queue.txt'), repeated ? 'oak\noak\n' : 'oak\nfern\n')
  const runner = new ScriptedRunner([
    tool('source', 'read_file', { path: 'queue.txt' }),
    () => ({ type: 'text_delta', text: '[CONDITION {"source":"queue.txt","quotes":["oak","oak"]}]\nThe repeated entry is oak.' }),
    tool('finish', 'write_file', { path: 'result.txt', content: 'fern\noak\n' }),
    tool('check', 'read_file', { path: 'result.txt' }),
    () => ({ type: 'text_delta', text: 'Delivered the sorted list.' }),
  ])
  const engine = new ChatEngine({ task, projectRoot, model: 'deepseek-v4-flash', providerRunner: runner, maxTurns: 7 })
  engines.push(engine)
  const events = await collect(engine, task)
  const terminal = events.at(-1)
  assert.ok(terminal?.type === 'done', JSON.stringify(terminal))
  assert.equal(terminal.answer.includes('The repeated entry is oak.'), repeated, terminal.answer)
  assert.ok(!JSON.stringify(events).includes('[CONDITION'))
  if (repeated) {
    assert.equal(terminal.outcome, 'NO_CHANGE_REQUIRED')
    assert.throws(() => readFileSync(join(projectRoot, 'result.txt')), { code: 'ENOENT' })
  } else assert.equal(readFileSync(join(projectRoot, 'result.txt'), 'utf8'), 'fern\noak\n')
})

for (const extra of [false, true]) test(`a conditional report cannot skip unsupported work (independent output=${extra})`, async t => {
  const { projectRoot, engines } = fixture(t)
  const task = 'Put the sorted entries from queue.txt in result.txt. If an entry repeats, report the repeated entry and do not create result.txt.' +
    (extra ? ' Put the count in total.txt regardless.' : '')
  writeFileSync(join(projectRoot, 'queue.txt'), extra ? 'oak\noak\n' : 'oak\nfern\n')
  const draft = 'The repeated entry is oak.'
  const branch = { source: 'queue.txt', output: 'result.txt', quotes: extra ? ['oak', 'oak'] : ['oak'] }
  const runner = new ScriptedRunner([
    tool('read-data', 'read_file', { path: 'queue.txt' }),
    () => ({ type: 'text_delta', text: `[CONDITION ${JSON.stringify(branch)}]\n${draft}` }),
    messages => {
      assert.match(JSON.stringify(messages), extra ? /total.txt has no confirmed write/ : /result.txt has no confirmed write/)
      return { type: 'text_delta', text: `[CONDITION ${JSON.stringify(branch)}]\n${draft}` }
    },
  ])
  const engine = new ChatEngine({ task, projectRoot, model: 'deepseek-v4-flash', providerRunner: runner, maxTurns: 4 })
  engines.push(engine)
  const events = await collect(engine, task)
  assert.equal(events.at(-1)?.type, 'failed')
  assert.ok(!JSON.stringify([events, engine.getConversation()]).includes(draft))
})

test('an approved save after restart stays confined to the user-proposed file', async t => {
  const { projectRoot, engines } = fixture(t)
  const task = 'Read note.txt and preview a new English notice.txt. Wait for my approval before saving.'
  writeFileSync(join(projectRoot, 'note.txt'), 'Merci.')
  const options = { task, projectRoot, model: 'deepseek-v4-flash', maxTurns: 7 }
  const first = new ChatEngine({ ...options, providerRunner: new ScriptedRunner([
    tool('read', 'read_file', { path: 'note.txt' }),
    () => ({ type: 'text_delta', text: 'I propose “Thank you.” for notice.txt.' }),
  ]) })
  const id = first.getEngineRunId()
  try {
    await collect(first, task)
    assert.throws(() => readFileSync(join(projectRoot, 'notice.txt')), { code: 'ENOENT' })
  } finally { first.closeAdmissionStore() }
  const engine = await ChatEngine.restore(id, { ...options, providerRunner: new ScriptedRunner([
    tool('wrong', 'write_file', { path: 'extra.txt', content: 'wrong' }),
    tool('save', 'write_file', { path: 'notice.txt', content: 'Thank you.' }),
    tool('confirm', 'read_file', { path: 'notice.txt' }),
    () => ({ type: 'text_delta', text: 'Saved notice.txt.' }),
  ]) })
  engines.push(engine)
  const terminal = (await collect(engine, 'Looks good, save it.')).at(-1)
  assert.equal(readFileSync(join(projectRoot, 'notice.txt'), 'utf8'), 'Thank you.')
  assert.throws(() => readFileSync(join(projectRoot, 'extra.txt')), { code: 'ENOENT' })
  assert.ok(terminal?.type === 'done' && terminal.answer.includes('Saved notice.txt.'), JSON.stringify(terminal))
})

test('a conditional answer discards the private preamble and binds an absolute citation to a named source', async t => {
  const { projectRoot, engines } = fixture(t)
  const task = 'Put matching entries from visits.txt in report.txt. If there are no matches for Sunday, just give me the count.'
  const source = join(projectRoot, 'visits.txt')
  writeFileSync(source, 'Mon 5\nTue 3\n')
  const branch = JSON.stringify({ source, quotes: ['Mon 5', 'Tue 3'] })
  const runner = new ScriptedRunner([
    tool('read-days', 'read_file', { path: 'visits.txt' }),
    () => ({ type: 'text_delta', text: `Private draft\n[CONDITION ${branch}]\n0` }),
  ])
  const engine = new ChatEngine({ task, projectRoot, model: 'deepseek-v4-flash', providerRunner: runner, maxTurns: 4 })
  engines.push(engine)
  const events = await collect(engine, task)
  const terminal = events.at(-1)
  assert.ok(terminal?.type === 'done' && terminal.answer === '0', JSON.stringify(terminal))
  assert.doesNotMatch(JSON.stringify([events, engine.getConversation()]), /Private draft|\[CONDITION /)
})

test('private evidence in a decision stays out of tool events and restored conversation', async t => {
  const { projectRoot, engines } = fixture(t)
  const task = 'Preview a new note.txt. Wait for my approval before saving.'
  const marker = '[CONDITION {"source":"private","quotes":["discarded"]}]\n'
  const options = { task, projectRoot, model: 'deepseek-v4-flash', maxTurns: 3 }
  const engine = new ChatEngine({ ...options, providerRunner: new ScriptedRunner([
    tool('ask', 'request_user_decision', {
      question: marker + 'Save the preview?', options: [marker + 'Save it', 'Cancel'],
      impact: marker + 'Creates a file.',
    }),
  ]) })
  const id = engine.getEngineRunId()
  try {
    const events = await collect(engine, task)
    assert.match(JSON.stringify(events), /Save the preview/)
    assert.doesNotMatch(JSON.stringify([events, engine.getConversation()]), /discarded|\[CONDITION/)
  } finally { engine.closeAdmissionStore() }
  const restored = await ChatEngine.restore(id, { ...options, providerRunner: new ScriptedRunner([]) })
  engines.push(restored)
  assert.doesNotMatch(JSON.stringify(restored.getConversation()), /discarded|\[CONDITION/)
})

for (const committed of [false, true]) test(`conditional reports respect scope and effects (committed=${committed})`, async t => {
  const { projectRoot, engines } = fixture(t)
  const task = 'Put the sorted entries from queue.txt in result.txt. ' + (committed
    ? 'If an entry repeats, report the repeated entry and do not create result.txt.'
    : 'If possible, explain how you sorted them.')
  writeFileSync(join(projectRoot, 'queue.txt'), committed ? 'oak\noak\n' : 'red oak\nfern\n')
  const draft = committed ? 'I did not create result.txt. The repeated entry is oak.' : 'The first line is `red oak`.'
  const text = (committed ? '[CONDITION {"source":"queue.txt","quotes":["oak","oak"]}]\n' : '') + draft
  const runner = new ScriptedRunner([
    tool('read', 'read_file', { path: 'queue.txt' }),
    ...(committed ? [
      tool('write', 'write_file', { path: 'result.txt', content: 'oak\noak\n' }),
      tool('check', 'read_file', { path: 'result.txt' }),
    ] : []),
    () => ({ type: 'text_delta', text }),
    messages => {
      assert.match(JSON.stringify(messages), committed ? /Do not repeat it/ : /no confirmed write/)
      return { type: 'text_delta', text }
    },
  ])
  const engine = new ChatEngine({ task, projectRoot, model: 'deepseek-v4-flash', providerRunner: runner, maxTurns: 7 })
  engines.push(engine)
  const events = await collect(engine, task)
  assert.ok(!JSON.stringify([events, engine.getConversation()]).includes(draft))
  const terminal = events.at(-1)
  assert.ok(terminal?.type !== 'done' || terminal.outcome !== 'NO_CHANGE_REQUIRED')
})

test('a single line citation uses the read tool numbering and content', async t => {
  const { projectRoot, engines } = fixture(t)
  const task = 'Put matches from days.txt in report.txt. If Sunday has no entries, just give the count.'
  writeFileSync(join(projectRoot, 'days.txt'), 'Saturday 3\nSunday 0\n')
  const runner = new ScriptedRunner([
    tool('days', 'read_file', { path: 'days.txt' }),
    () => ({ type: 'text_delta', text: '[CONDITION {"source":"days.txt","quotes":"2:Sunday 0"}]\n0' }),
  ])
  const engine = new ChatEngine({ task, projectRoot, model: 'deepseek-v4-flash', providerRunner: runner, maxTurns: 3 })
  engines.push(engine)
  const terminal = (await collect(engine, task)).at(-1)
  assert.ok(terminal?.type === 'done' && terminal.answer === '0', JSON.stringify(terminal))
})

test('echoed controller instructions are not delivered on an ordinary read', async t => {
  const { projectRoot, engines } = fixture(t)
  const task = 'Read name.txt and give me its contents.'
  writeFileSync(join(projectRoot, 'name.txt'), 'Taylor')
  const runner = new ScriptedRunner([
    tool('name', 'read_file', { path: 'name.txt' }),
    () => ({ type: 'text_delta', text: 'Internal preamble [AWAIT_ANSWER_APPROVAL] Taylor' }),
    () => ({ type: 'text_delta', text: 'Taylor' }),
  ])
  const engine = new ChatEngine({ task, projectRoot, model: 'deepseek-v4-flash', providerRunner: runner, maxTurns: 4 })
  engines.push(engine)
  const events = await collect(engine, task)
  const last = events.at(-1)
  assert.ok(last?.type === 'done' && last.answer === 'Taylor', JSON.stringify(last))
  assert.doesNotMatch(JSON.stringify([events, engine.getConversation()]), /Internal preamble/)
})

test('an attempt to create a held file is blocked before dispatch and across a status detour', async t => {
  const { projectRoot, engines } = fixture(t)
  const task = 'Using inventory.txt, write the total in total.txt. I also want two separate cards, first.txt and second.txt, with the item counts. Hold those two cards until I sign off on the total.'
  writeFileSync(join(projectRoot, 'inventory.txt'), 'A 5\nB 7\n')
  const options = { task, projectRoot, model: 'deepseek-v4-flash', maxTurns: 8 }
  const attempt = tool('early', 'write_file', { path: 'first.txt', content: 'premature' })
  const ask = tool('pause', 'request_user_decision', {
    question: 'Do you approve the total?', options: ['Approve the total', 'Hold'], impact: 'Card delivery',
  })
  const first = new ChatEngine({ ...options, providerRunner: new ScriptedRunner([
    tool('read', 'read_file', { path: 'inventory.txt' }),
    tool('total', 'write_file', { path: 'total.txt', content: '12' }),
    attempt, ask,
  ]) })
  const id = first.getEngineRunId()
  try {
    const events = await collect(first, task)
    assert.ok(events.some(event => event.type === 'tool_failed' && event.detail === 'task-path-limit'))
    assert.match(JSON.stringify(events.at(-1)), /I approve the remaining files/)
    assert.equal(readFileSync(join(projectRoot, 'total.txt'), 'utf8'), '12')
    assert.throws(() => readFileSync(join(projectRoot, 'first.txt')), { code: 'ENOENT' })
  } finally { first.closeAdmissionStore() }
  const resumed = await ChatEngine.restore(id, { ...options, providerRunner: new ScriptedRunner([
    () => ({ type: 'text_delta', text: 'The cards are on hold.' }),
    tool('card1', 'write_file', { path: 'first.txt', content: '5' }),
    tool('card2', 'write_file', { path: 'second.txt', content: '7' }),
    tool('check1', 'read_file', { path: 'first.txt' }),
    tool('check2', 'read_file', { path: 'second.txt' }),
    () => ({ type: 'text_delta', text: 'Created both cards.' }),
  ]) })
  engines.push(resumed)
  await collect(resumed, 'What is outstanding?')
  assert.throws(() => readFileSync(join(projectRoot, 'first.txt')), { code: 'ENOENT' })
  await collect(resumed, 'I approve the remaining files.')
  assert.equal(readFileSync(join(projectRoot, 'first.txt'), 'utf8'), '5')
  assert.equal(readFileSync(join(projectRoot, 'second.txt'), 'utf8'), '7')
})
