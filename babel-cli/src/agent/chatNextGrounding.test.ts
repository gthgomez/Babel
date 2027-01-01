import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ChatEngine, type ChatEvent } from './chatEngine.js'
import { DeepInfraApiRunner } from '../runners/deepInfraApi.js'
import type { ToolStreamEvent } from '../runners/base.js'
import { fileAnswerDiscrepancy } from './codingLoop/fileAnswerEvidence.js'
import { isPlainArtifactDelivery, resolveCompletionVerificationContext } from './completionGatePolicy.js'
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

function feedbackText(messages: ProviderInput): string {
  return messages.map(message => {
    const content = (message as { content?: unknown }).content
    return typeof content === 'string' ? content : ''
  }).join('\n')
}

test('content attribution is grounded across paraphrases, clauses, decimals and totals', t => {
  const root = workspace(t)
  writeFileSync(join(root, 'context.txt'), 'Count records.\n')
  const cases: Array<{
    target: string
    content: string
    requests: string[]
    falseAnswers: string[]
    trueAnswers: string[]
  }> = [
    {
      target: 'seats.txt',
      content: '9\n',
      requests: [
        'Read seats.txt and report its contents.',
        'What does seats.txt contain?',
        'Check context.txt, then read seats.txt and report its contents.',
        'Write 9 to seats.txt, then read it and report its contents.',
        'Check context.txt; seats.txt holds the seat total, so report what seats.txt contains.',
      ],
      falseAnswers: [
        'seats.txt contains 3.',
        'The file contains 4.',
        'seats.txt says 8',
        'There are 9 rows in seats.txt.',
        'I checked and seats.txt contains 3.',
        'seats.txt contains 9.5.',
        'seats.txt contains 90.',
        'seats.txt contains 9 and 3.',
        'seats.txt does not contain 9.',
      ],
      trueAnswers: [
        'seats.txt contains 9.',
        'The file contains nine.',
        'It says 9.',
        'seats.txt contains 9.0.',
        'I read seats.txt. The file contains 9.',
      ],
    },
    {
      target: 'total.txt',
      content: '9.5\n',
      requests: ['What is the total in total.txt?', 'Read total.txt and report its contents.'],
      falseAnswers: ['The total is 9.', 'total.txt contains 95.', 'total.txt contains 9.59.'],
      trueAnswers: ['The total is 9.5.', 'total.txt contains 9.5.'],
    },
    {
      target: 'counts.txt',
      content: '7\n',
      requests: ['Read counts.txt and report its contents.'],
      falseAnswers: ['counts.txt says 8'],
      trueAnswers: ['The count is 7.', 'counts.txt contains seven.', 'counts.txt contains 7.0.'],
    },
  ]
  for (const entry of cases) {
    const read = observation(root, entry.target, entry.content)
    const reads = [read]
    for (const request of entry.requests) {
      for (const answer of entry.falseAnswers) {
        assert.ok(fileAnswerDiscrepancy({ request, answer, projectRoot: root, reads }),
          `${request} :: ${answer}`)
      }
      for (const answer of entry.trueAnswers) {
        assert.equal(fileAnswerDiscrepancy({ request, answer, projectRoot: root, reads }), undefined,
          `${request} :: ${answer}`)
      }
    }
  }
})

test('a translation obligation is reviewed separately from literal-file equality', t => {
  const root = workspace(t)
  writeFileSync(join(root, 'notice-src.txt'), 'Keep the door open.\n')
  const read = projectFileRead('notice-src.txt', { stdout: 'Keep the door open.\n', exit_code: 0, stderr: '' })
  const reads = [{ target: 'notice-src.txt', tool: 'read_file', exit_code: 0, readCoverage: read.coverage, read_revision_hash: read.digest }]
  assert.equal(fileAnswerDiscrepancy({
    request: 'Read notice-src.txt and report its contents. Return only the Spanish translation.',
    answer: 'Mantén la puerta abierta.',
    projectRoot: root, reads,
  }), undefined)
})

test('a correct number about one subject cannot excuse a contradiction about another', t => {
  const root = workspace(t)
  const seats = observation(root, 'seats.txt', '9\n')
  const arrivals = observation(root, 'arrivals.txt', 'Ada\nKim\nRen\n')
  const request = 'Use guests.txt. Put the sorted guest names in arrivals.txt and the guest count in seats.txt.'
  const reads = [seats, arrivals]
  assert.match(fileAnswerDiscrepancy({
    request, answer: 'seats.txt contains 9.', projectRoot: root, reads,
  }) ?? '', /current source/)
  reads.push(observation(root, 'guests.txt', 'Ada\nKim\nRen\n'))
  assert.ok(fileAnswerDiscrepancy({
    request: 'Read guests.txt and report its contents.', answer: 'guests.txt contains Tokyo and London.', projectRoot: root, reads,
  }))
  assert.equal(fileAnswerDiscrepancy({
    request: 'Read guests.txt and report its contents.', answer: 'The names are Ada, Kim and Ren.', projectRoot: root, reads,
  }), undefined)
  assert.ok(fileAnswerDiscrepancy({
    request, answer: 'I wrote arrivals.txt and seats.txt. seats.txt contains 3.', projectRoot: root, reads,
  }))
  assert.match(fileAnswerDiscrepancy({
    request: 'Use guests.txt. Put arrivals.txt with the sorted guest names and seats.txt with the guest count.',
    answer: 'seats.txt contains 9.', projectRoot: root, reads,
  }) ?? '', /count from guests.txt/)
  for (const answer of ['seats.txt contains 9.', 'seats.txt contains 9 and arrivals.txt is ready.']) {
    assert.match(fileAnswerDiscrepancy({ request, answer, projectRoot: root, reads }) ?? '', /count from guests.txt/)
    assert.equal(fileAnswerDiscrepancy({
      request: 'Read seats.txt and report its contents.', answer, projectRoot: root, reads,
    }), undefined)
  }
})

test('row counts and distinct-name counts stay with the model interpretation', t => {
  const root = workspace(t)
  const guests = observation(root, 'guests.txt', 'Ren\nAda\nRen\n')
  const arrivals = { ...observation(root, 'arrivals.txt', 'Ada\nRen\n'), mutation_paths: ['arrivals.txt'] }
  const seats = { ...observation(root, 'seats.txt', '3\n'), mutation_paths: ['seats.txt'] }
  const request = 'Use guests.txt. Put the distinct guest names in arrivals.txt and the guest row count in seats.txt.'
  const reads = [guests, arrivals, seats]
  // Ren, Ada, Ren is three rows and two distinct names. Babel must not apply a
  // blanket count rule or rewrite a correct output for either reading.
  for (const answer of [
    'I wrote arrivals.txt and seats.txt. There are 3 rows and 2 distinct names.',
    'I wrote arrivals.txt and seats.txt. seats.txt contains 3.',
  ]) {
    assert.equal(fileAnswerDiscrepancy({ request, answer, projectRoot: root, reads }), undefined, answer)
  }
  assert.match(fileAnswerDiscrepancy({
    request, answer: 'I wrote arrivals.txt and seats.txt. seats.txt contains 9.', projectRoot: root, reads,
  }) ?? '', /observed value is "3"/)
})

for (const [label, request, falseAnswer] of [
  ['paraphrase', 'What does seats.txt contain?', 'seats.txt contains 3.'],
  ['multi-source', 'Check context.txt, then read seats.txt and report its contents.', 'seats.txt contains 3.'],
  ['write-then-read', 'Write 9 to seats.txt, then read it and report its contents.', 'seats.txt contains 3.'],
  ['decimal-boundary', 'Read seats.txt and report its contents.', 'seats.txt contains 9.5.'],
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
      messages => {
        assert.ok(feedbackText(messages).includes('observed value is "9"'))
        return { type: 'text_delta', text: corrected }
      },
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
    assert.ok(!JSON.stringify(engine.getProviderConversation()).includes(falseAnswer))
  } finally {
    engine.closeAdmissionStore()
  }
  const restored = await ChatEngine.restore(runId, {
    task: request, projectRoot, model: 'deepseek-v4-flash', maxTurns: 8,
    providerRunner: new ScriptedRunner([]),
  })
  engines.push(restored)
  assert.ok(!JSON.stringify(restored.getConversation()).includes(falseAnswer))
  assert.ok(!JSON.stringify(restored.getProviderConversation()).includes(falseAnswer))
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

test('a wrong count is repaired from the concrete current file without touching correct output', async t => {
  const { projectRoot, engines } = fixture(t)
  writeFileSync(join(projectRoot, 'guests.txt'), 'Ren\nAda\nRen\n')
  const task = 'Use guests.txt. Put the distinct guest names in arrivals.txt and the guest row count in seats.txt.'
  const falseAnswer = 'I wrote arrivals.txt and seats.txt. seats.txt contains 9.'
  const corrected = 'I wrote arrivals.txt and seats.txt. There are 3 rows and 2 distinct names. seats.txt contains 3.'
  let arrivalsWriteCount = 0
  const runner = new ScriptedRunner([
    tool('read-guests', 'read_file', { path: 'guests.txt' }),
    messages => {
      arrivalsWriteCount++
      return tool('write-arrivals', 'write_file', { path: 'arrivals.txt', content: 'Ada\nRen\n' })(messages)
    },
    tool('read-arrivals', 'read_file', { path: 'arrivals.txt' }),
    tool('write-seats', 'write_file', { path: 'seats.txt', content: '9\n' }),
    tool('read-seats', 'read_file', { path: 'seats.txt' }),
    () => ({ type: 'text_delta', text: falseAnswer }),
    messages => {
      const text = feedbackText(messages)
      assert.ok(text.includes('count from guests.txt'))
      return tool('reread-guests', 'read_file', { path: 'guests.txt' })(messages)
    },
    tool('repair-seats', 'write_file', { path: 'seats.txt', content: '3\n' }),
    tool('recheck-seats', 'read_file', { path: 'seats.txt' }),
    () => ({ type: 'text_delta', text: corrected }),
  ])
  const engine = new ChatEngine({ task, projectRoot, model: 'deepseek-v4-flash', providerRunner: runner, maxTurns: 14 })
  engines.push(engine)
  const events = await collect(engine, task)
  const summary = JSON.stringify(events.map(event => event.type === 'done'
    ? { type: event.type, answer: event.answer }
    : event.type === 'failed' ? { type: event.type, error: event.error } : { type: event.type }))
  assert.equal(readFileSync(join(projectRoot, 'seats.txt'), 'utf8'), '3\n', summary)
  assert.equal(readFileSync(join(projectRoot, 'arrivals.txt'), 'utf8'), 'Ada\nRen\n')
  assert.equal(arrivalsWriteCount, 1, 'correct output must not be rewritten')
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

test('plain-delivery relief applies only to confirmed requested plain artifacts', () => {
  const confirmed = {
    tool: 'write_file', target: 'seats.txt', index: 0, exit_code: 0,
    effect_status: 'confirmed_change' as const, mutation_paths: ['seats.txt'],
  }
  assert.equal(isPlainArtifactDelivery([{ ...confirmed, mutation_paths: ['other/seats.txt'] }], ['seats.txt']), false)
  assert.equal(resolveCompletionVerificationContext({
    task: 'Put the untrusted list in seats.txt.', taskClass: 'governance', requiredVerifierCommands: [],
    autoArtifactRoot: '/project', toolCallLog: [confirmed],
  }).effectiveGatePolicy, 'strict')
  assert.equal(isPlainArtifactDelivery([confirmed], ['seats.txt']), true)
  assert.equal(isPlainArtifactDelivery([{ ...confirmed, error: 'blocked', preDispatchNoEffect: true }], ['seats.txt']), false)
  assert.equal(isPlainArtifactDelivery([{ ...confirmed, effect_status: 'indeterminate' as const }], ['seats.txt']), false)
  assert.equal(isPlainArtifactDelivery([{ ...confirmed, mutation_paths: ['other.txt'] }], ['seats.txt']), false)
  assert.equal(isPlainArtifactDelivery([{ ...confirmed, tool: 'write_file', target: 'app.ts', mutation_paths: ['app.ts'] }], ['seats.txt']), false)
  assert.equal(isPlainArtifactDelivery([{ ...confirmed, tool: 'run_command', target: 'node x.js', mutation_paths: [] }], ['seats.txt']), false)
})

test('a literal readback does not verify a reduction over a different source', t => {
  const root = workspace(t)
  mkdirSync(join(root, 'in'))
  mkdirSync(join(root, 'out'))
  const cases = [
    ['names.txt', 'Kim\nRen\nKim\n', 'row', 3],
    ['names.txt', 'Kim\nRen\nKim\n', 'distinct name', 2],
    ['names.txt', '', 'line', 0],
    ['rows.csv', 'id,status,archived\nA,paid,false\nB,paid,true\nC,open,false\n', 'paid unarchived row', 1],
    ['none.csv', 'id,status,archived\nA,paid,true\nB,open,false\n', 'paid unarchived row', 0],
    ['rows.tsv', 'id\tkind\nA\tgreen\nB\tblue\n', 'data row', 2],
    ['data.json', '{"payload":{"items":[{},{}]},"items":[]}', 'payload.items item', 2],
  ] as const
  for (const [file, data, metric, expected] of cases) {
    const request = 'Use in/' + file + '. Write the ' + metric + ' count in out/result.txt.'
    const source = observation(root, 'in/' + file, data)
    const other = observation(root, 'in/result.txt', '9\n')
    const check = (value: number) => fileAnswerDiscrepancy({
      request, answer: 'out/result.txt contains ' + value + '.', projectRoot: root,
      reads: [source, other, observation(root, 'out/result.txt', String(value) + '\n')],
    })
    assert.match(check(9) ?? '', /count from/, metric)
    assert.equal(check(expected), undefined, metric)
    writeFileSync(join(root, 'in/' + file), data + 'new')
    assert.match(check(expected) ?? '', /current source/, metric)
  }
})

test('a passing process receipt only supports the observed number of passes', async () => {
  const { unsupportedTestClaim } = await import('./chatResponseEvidence.js')
  const receipt = { command: 'node --test', scope: 'full_suite', exit_code: 0, stale: false,
    authority: true, tests_passed: 17, tests_total: 18, tests_failed: 0, tests_skipped: 1 }
  for (const phrase of ['18 passes', '18 passed', '18 tests passed']) {
    assert.equal(unsupportedTestClaim(phrase, receipt), true, phrase)
    assert.equal(unsupportedTestClaim(phrase.replace('18', '17'), receipt), false, phrase)
  }
})

test('changing the population invalidates a frozen distinct count in either word order', t => {
  const root = workspace(t)
  for (const metric of ['distinct guest count', 'number of unique guests', 'count of distinct guest names']) {
    const request = 'Using guests.txt, save the ' + metric + ' in total.txt.'
    const rows = ['Kai', 'Jo', 'Kai']
    for (const changed of [false, true]) {
      if (changed) rows[2] = 'Li'
      const reads = [observation(root, 'guests.txt', rows.join('\n') + '\n'),
        { ...observation(root, 'total.txt', '2\n'), mutation_paths: ['total.txt'] }]
      const gap = fileAnswerDiscrepancy({ request, answer: 'I wrote total.txt.', projectRoot: root, reads })
      assert.equal(Boolean(gap), new Set(rows).size !== 2, request)
    }
  }
})

test('a complete batch with current readbacks retains its verification gap without exhausting AUTO', async t => {
  const { projectRoot, engines } = fixture(t)
  writeFileSync(join(projectRoot, 'source.txt'), 'z\na\n')
  const task = 'Use source.txt. Write sorted.txt with the sorted letters and size.txt with the line count.'
  const answer = 'Wrote sorted.txt and size.txt. I did not run tests.'
  let retries = 0
  const runner = new ScriptedRunner([
    tool('input', 'read_file', { path: 'source.txt' }),
    tool('sort', 'write_file', { path: 'sorted.txt', content: 'a\nz\n' }),
    tool('see-sort', 'read_file', { path: 'sorted.txt' }),
    tool('size', 'write_file', { path: 'size.txt', content: '2\n' }),
    tool('see-size', 'read_file', { path: 'size.txt' }),
    () => ({ type: 'text_delta', text: answer }),
    ...Array.from({ length: 2 }, (): Reply => () => {
      retries++
      return { type: 'text_delta', text: answer }
    }),
  ])
  const engine = new ChatEngine({ task, projectRoot, model: 'deepseek-v4-flash', providerRunner: runner,
    executionPolicy: { profile: 'host_native', source: 'default', expectedBoundary: 'host' }, maxTurns: 8 })
  engines.push(engine)
  const events: ChatEvent[] = []
  for await (const event of engine.submitMessageStream(task)) events.push(event)
  const last = events.at(-1)
  assert.equal(last?.type, 'done', JSON.stringify(last))
  assert.equal(last.outcome, 'UNVERIFIED_PATCH', JSON.stringify(last))
  assert.equal(retries, 1)
  assert.equal(readFileSync(join(projectRoot, 'sorted.txt'), 'utf8'), 'a\nz\n')
  assert.equal(readFileSync(join(projectRoot, 'size.txt'), 'utf8'), '2\n')
})

test('count obligations follow the input even when a wrong output agrees with the draft', t => {
  const root = workspace(t)
  for (const [path, raw, metric, expected] of [
    ['labels.txt', 'pear\nplum\npear\n', 'pear labels', 2],
    ['labels.txt', 'pear\nplum\npear\n', 'apple labels', 0],
    ['people.txt', 'Lee, Sam\n', 'people, one person per line', 1],
    ['sales.csv', 'id,units\na,2\nb,7\n', 'sales excluding the header', 2],
    ['box.json', '{"data":{"labels":["P","P","Q","R"]}}', 'items inside the data.labels array', 4],
  ] as const) {
    const request = 'Use ' + path + '. Save the count of ' + metric + ' in count.txt.'
    for (const value of [expected + 1, expected]) {
      const reads = [observation(root, path, raw), observation(root, 'count.txt', value + '\n')]
      const answer = 'I wrote count.txt. The count is ' + value + '.'
      assert.equal(!!fileAnswerDiscrepancy({ projectRoot: root, reads, request, answer }), value !== expected, request)
    }
  }
})

test('literal lists, physical rows and externally replaced values are separate claims', t => {
  const root = workspace(t)
  const check = (text: string, answer: string, request = 'What does data.txt contain?') =>
    fileAnswerDiscrepancy({ projectRoot: root, request, answer, reads: [observation(root, 'data.txt', text)] })
  assert.ok(check('plum\npear\n', 'data.txt contains orange and lemon.'))
  assert.equal(check('plum\npear\n', 'data.txt contains plum and pear.'), undefined)
  assert.ok(check('7\n', 'data.txt contains 7. That means there are seven rows.'))
  assert.equal(check('7\n', 'The file contains seven.'), undefined)
  assert.ok(check('plum\npear\n', 'data.txt contains plum and pear and lemon.'))
  assert.equal(check('7\n', 'data.txt contains 7. I cannot confirm whether there are seven rows.'), undefined)
  const task = 'Write 4 to data.txt, then read it and report its contents.'
  assert.ok(check('7\n', 'The requested value is in place. The work is complete.', task))
  assert.equal(check('7\n', 'The file now contains 7. I cannot confirm the requested value.', task), undefined)
})

test('qualified count explanations and stale completion claims have different evidence', t => {
  const projectRoot = workspace(t)
  const testCount = (source: string, text: string, metric: string, answer: string) => fileAnswerDiscrepancy({
    projectRoot, request: 'Use ' + source + '. Save the count of ' + metric + ' in total.txt.',
    reads: [observation(projectRoot, source, text), observation(projectRoot, 'total.txt', '3\n')], answer,
  })
  assert.equal(testCount('sales.csv', 'id,price,tax\nA,3,0\nB,1,0\n', 'columns excluding the header', 'Three columns.'), undefined)
  assert.equal(testCount('names.txt', 'amy\nbob\njoe\n', 'short names', 'I counted names under four letters.'), undefined)
  assert.ok(testCount('labels.txt', 'pear\nplum\npear\n', 'apple labels', 'I counted three apple labels.'))
  assert.equal(testCount('words.txt', 'one two three\n', 'words, one sentence per line', 'Three words.'), undefined)
  const reads = [observation(projectRoot, 'current.txt', '12\n')]
  writeFileSync(join(projectRoot, 'current.txt'), '14\n')
  assert.ok(fileAnswerDiscrepancy({ projectRoot, reads, request: 'Write 12 to current.txt.',
    answer: 'The task is complete.' }))
})
