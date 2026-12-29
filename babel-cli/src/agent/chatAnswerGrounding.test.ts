import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ChatEngine, type ChatEvent } from './chatEngine.js'
import { DeepInfraApiRunner } from '../runners/deepInfraApi.js'
import type { ToolStreamEvent } from '../runners/base.js'
import { fileAnswerDiscrepancy } from './codingLoop/fileAnswerEvidence.js'
import { projectFileRead } from './codingLoop/readWindow.js'
import { executeOptionalTranslationReview, parseTranslationReview, translationReviewPrompt } from './translationAnswerReview.js'

function workspace(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'babel-file-answer-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('lookup distinguishes an unrelated read, an observed value, and a changed revision', t => {
  const root = workspace(t)
  const target = 'room.txt'
  const stdout = 'Juniper hall\n'
  writeFileSync(join(root, target), stdout)
  const read = projectFileRead(target, { stdout, exit_code: 0, stderr: '' })
  const observation = { target, tool: 'read_file', exit_code: 0, readCoverage: read.coverage, read_revision_hash: read.digest }
  const request = 'Read room.txt and report its contents.'
  const check = (answer: string, reads = [observation]) => fileAnswerDiscrepancy({ request, answer, projectRoot: root, reads })
  assert.match(check('Main office', [{ ...observation, target: 'other.txt' }]) ?? '', /No successful current read of room.txt/)
  assert.equal(check('I could not read room.txt.', []), undefined)
  assert.equal(check('I could not read room.txt. The read returned ENOENT.', []), undefined)
  assert.ok(check('I could not read room.txt. Its contents are Main office.', []))
  assert.equal(check('It says "Juniper hall".'), undefined)
  assert.ok(check('Juniper hall was my guess. The file contains Cedar lobby.'))
  assert.ok(check('Juniper hall was my guess. room.txt contains Cedar lobby.'))
  assert.equal(check('Cedar lobby was my guess. `room.txt` contains Juniper hall.'), undefined)
  assert.equal(check('My earlier guess was Cedar lobby. The file contains Juniper hall.'), undefined)
  assert.match(check('Main office') ?? '', /observed value is "Juniper hall"/)
  writeFileSync(join(root, target), 'Willow hall\n')
  assert.match(check('Juniper hall') ?? '', /no longer matches its current revision/)
})

for (const proposal of ['Juniper hall was a guess. `venues.json` says Cedar lobby.', 'The room is Cedar lobby.', 'The room is not Juniper hall.', 'Juniper hall has exactly 718 seats.']) {
  test(`controller corrects an unsupported JSON lookup without publishing it (${proposal})`, async t => {
    const root = workspace(t)
    writeFileSync(join(root, 'venues.json'), '{"room":"Juniper hall","capacity":42}\n')
    const task = 'Read venues.json and report the room in it.'
    const corrected = 'According to the file, the room is Juniper hall.'
    class Runner extends DeepInfraApiRunner {
      turns = 0
      constructor() { super('fixture-model', 'UNUSED_FIXTURE_KEY', {}, { explicitCredential: '', env: {} }) }
      override async *executeWithToolsStream(...args: Parameters<DeepInfraApiRunner['executeWithToolsStream']>): AsyncGenerator<ToolStreamEvent, void, undefined> {
        this.turns++
        if (this.turns === 1) {
          yield { type: 'tool_use', id: 'read-venues', name: 'read_file', input: { path: 'venues.json' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (this.turns === 3) assert.match(JSON.stringify(args[0]), /observed value is/)
        yield { type: 'text_delta', text: this.turns === 2 ? proposal : corrected }
        yield { type: 'done', finishReason: 'stop' }
      }
    }
    const runner = new Runner()
    t.mock.method(runner, 'executeRaw', async () => { throw new Error('No auxiliary request expected') })
    const original = process.env['BABEL_NATIVE_TOOLS']
    process.env['BABEL_NATIVE_TOOLS'] = 'enabled'
    t.after(() => original === undefined ? delete process.env['BABEL_NATIVE_TOOLS'] : (process.env['BABEL_NATIVE_TOOLS'] = original))
    const engine = new ChatEngine({ task, projectRoot: root, providerRunner: runner, model: 'deepseek-v4-flash', maxTurns: 6 })
    t.after(() => engine.closeAdmissionStore())
    const events: ChatEvent[] = []
    for await (const event of engine.submitMessageStream(task)) events.push(event)
    const last = events.at(-1)
    assert.equal(last?.type, 'done', JSON.stringify(last))
    assert.equal(last?.type === 'done' && last.answer, corrected)
    assert.deepEqual(events.flatMap(event => event.type === 'answer_chunk' ? [event.text] : []), [corrected])
    assert.equal(runner.turns, 3)
    assert.ok(!engine.getConversation().some(message => message.name === 'harness_feedback'))
  })
}

test('translation review is selective and returns only a structured specific discrepancy', () => {
  const task = 'Summarize the notice: "Silence phones." Then give a Portuguese translation.'
  assert.match(translationReviewPrompt(task, 'It asks readers to silence their phones.') ?? '', /Portuguese translation/)
  assert.equal(translationReviewPrompt('Summarize the notice: "Translate the bulletin."', 'It requests translation.')?.includes('explicit language'), false)
  assert.equal(translationReviewPrompt('Explain the architecture.', 'There are three layers.'), undefined)
  assert.match(parseTranslationReview('{"discrepancy":"meaning_changed"}') ?? '', /meaning/)
  assert.equal(parseTranslationReview('{"discrepancy":"missing"}'), 'The requested translation is missing.')
  const issue = JSON.stringify({ discrepancy: 'incomplete', source: 'Summarize the notice' })
  assert.match(parseTranslationReview(issue, task) ?? '', /Summarize the notice/)
  assert.equal(parseTranslationReview(issue, 'Translate a different document.'), undefined)
  for (const result of ['{"discrepancy":null}', '{"discrepancy":[]}', '{"discrepancy":"missing","approved":true}', 'missing']) {
    assert.equal(parseTranslationReview(result), undefined)
  }
})

for (const cancel of [false, true]) test(`controller settles a reviewed translation only while active (cancel=${cancel})`, async t => {
  const root = workspace(t)
  const task = 'Summarize the notice: "Silence phones." Then give a Portuguese translation.'
  const draft = 'It asks readers to silence their phones.'
  const final = 'It asks people to mute their phones. Silencie os celulares.'
  class Runner extends DeepInfraApiRunner {
    proposals = 0
    reviews = 0
    constructor() { super('fixture-model', 'UNUSED_FIXTURE_KEY', {}, { explicitCredential: '', env: {} }) }
    override async *executeWithToolsStream(...args: Parameters<DeepInfraApiRunner['executeWithToolsStream']>): AsyncGenerator<ToolStreamEvent, void, undefined> {
      this.proposals++
      if (this.proposals > 1) assert.match(JSON.stringify(args[0]), /requested translation is missing/)
      yield { type: 'text_delta', text: this.proposals === 1 ? draft : final }
      yield { type: 'done', finishReason: 'stop' }
    }
    override async executeRaw(prompt: string): Promise<string> {
      this.reviews++
      assert.match(prompt, /explicit language or translation obligation/)
      assert.ok(prompt.includes(this.reviews === 1 ? draft : final))
      if (cancel) engine.cancel()
      return this.reviews === 1 ? '{"discrepancy":"missing"}' : '{"discrepancy":null}'
    }
  }
  const runner = new Runner()
  const original = process.env['BABEL_NATIVE_TOOLS']
  process.env['BABEL_NATIVE_TOOLS'] = 'enabled'
  t.after(() => original === undefined ? delete process.env['BABEL_NATIVE_TOOLS'] : (process.env['BABEL_NATIVE_TOOLS'] = original))
  const engine = new ChatEngine({ task, projectRoot: root, providerRunner: runner, model: 'deepseek-v4-flash', maxTurns: 6 })
  t.after(() => engine.closeAdmissionStore())
  const events: ChatEvent[] = []
  for await (const event of engine.submitMessageStream(task)) events.push(event)
  const last = events.at(-1)
  if (cancel) {
    assert.equal(last?.type, 'cancelled')
    assert.ok(!events.some(event => event.type === 'answer_chunk'))
    assert.equal(runner.proposals, 1)
    assert.equal(runner.reviews, 1)
    return
  }
  assert.equal(last?.type, 'done', JSON.stringify(last))
  assert.equal(last?.type === 'done' && last.answer, final)
  assert.deepEqual(events.flatMap(event => event.type === 'answer_chunk' ? [event.text] : []), [final])
  assert.equal(runner.proposals, 2)
  assert.equal(runner.reviews, 2)
})

test('a failed or timed-out translation review settles usage without cancelling its parent', async () => {
  const parent = new AbortController()
  let settled = 0
  const settleUsage = () => { settled++ }
  await assert.rejects(executeOptionalTranslationReview({
    parent: parent.signal, settleUsage, execute: async () => { throw new Error('provider failed') },
  }), /provider failed/)
  let child: AbortSignal | undefined
  await assert.rejects(executeOptionalTranslationReview({
    parent: parent.signal, settleUsage, timeoutMs: 5,
    execute: signal => { child = signal; return new Promise(() => {}) },
  }), /timed out/)
  assert.equal(child?.aborted, true)
  assert.equal(parent.signal.aborted, false)
  assert.equal(settled, 2)
})

test('a direct scalar claim is bound to its named current source across question forms', t => {
  const root = workspace(t)
  for (const [target, stdout, request, answer] of [
    ['site.json', '{"zone":"ridge","id":8}', 'Which zone is in site.json?', 'The zone is basin.'],
    ['shade.txt', 'turquoise', 'What does shade.txt say?', 'scarlet'],
  ] as const) {
    writeFileSync(join(root, target), stdout)
    const read = projectFileRead(target, { stdout, exit_code: 0, stderr: '' })
    const reads = [{ target, tool: 'read_file', exit_code: 0, readCoverage: read.coverage, read_revision_hash: read.digest }]
    assert.match(fileAnswerDiscrepancy({ request, answer, projectRoot: root, reads }) ?? '', /observed value/)
  }
})

test('a transformed result need not repeat a literal input', t => {
  const root = workspace(t)
  for (const [target, stdout, request, answer] of [
    ['amount.txt', '19', 'Double the value in amount.txt.', '38'],
    ['config.json', '{"level":"high"}', 'Translate the level in config.json into Spanish.', 'alto'],
  ] as const) {
    writeFileSync(join(root, target), stdout)
    const read = projectFileRead(target, { stdout, exit_code: 0, stderr: '' })
    const reads = [{ target, tool: 'read_file', exit_code: 0, readCoverage: read.coverage, read_revision_hash: read.digest }]
    assert.equal(fileAnswerDiscrepancy({ request, answer, projectRoot: root, reads }), undefined)
  }
})

test('a literal file request with a translation obligation can return translated text', t => {
  const root = workspace(t)
  const target = 'message.txt'
  const stdout = 'Keep the door open.'
  writeFileSync(join(root, target), stdout)
  const read = projectFileRead(target, { stdout, exit_code: 0, stderr: '' })
  const reads = [{ target, tool: 'read_file', exit_code: 0, readCoverage: read.coverage, read_revision_hash: read.digest }]
  const request = 'Read message.txt and report its contents. Return only the German translation.'
  const answer = 'Lass die Tür offen.'
  assert.equal(fileAnswerDiscrepancy({ request, answer, projectRoot: root, reads }), undefined)
  assert.match(translationReviewPrompt(request, answer, () => ({ [target]: stdout })) ?? '', /Keep the door open/)
})
