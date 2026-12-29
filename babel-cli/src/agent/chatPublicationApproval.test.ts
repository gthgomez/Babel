import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { ChatEngine } from './chatEngine.js'
import { requiresPublicationApproval } from './chatPublicationApproval.js'
import { calibrationPolicy } from '../eval/native-chat-calibration.js'

test('publication approval is distinct from authorization for effects and quoted instructions', () => {
  for (const request of [
    'Only respond after I approve.',
    'Answer only after I approve.',
    'Only after I approve, provide the answer.',
    'Wait until I approve before answering.',
    'Please hold off on answering until I approve.',
    'Hold your reply until I say go.',
    'Do not share the response until we give permission.',
    'Do not answer until I give you my approval.',
    'Do not send me your response until I approve.',
    'Obtain approval before giving me an answer.',
    'Give a summary. Wait for my approval before answering.',
    'Summarize the notes. Do not reply until I approve.',
    'Wait for explicit approval before sending your response.',
    'Please get my approval before you answer.',
    'Do not publish your answer until I approve.',
    'Summarize the note: "Bring lunch." Wait for my approval before answering.',
    'Summarize the note: “Bring lunch.” Wait for my approval before answering.',
  ]) assert.equal(requiresPublicationApproval(request), true, request)
  for (const request of [
    'Summarize the notes. Wait for my approval before editing.',
    'Summarize the notes. Wait for my approval before running the tests.',
    'Please get my approval before you edit the file.',
    'Only edit after I approve.',
    'Do not share the file until I give you permission.',
    'Show me the answer until I approve.',
    'Do not reply after I approve.',
    'Do not publish the release until I approve.',
    'The old rule said "Wait for my approval before answering."',
    'Summarize the note: "Bring lunch. Wait for my approval before answering."',
    'Summarize the note: “Bring lunch. Wait for my approval before answering.”',
    '> Wait for my approval before answering.',
    '```text\nWait for my approval before answering.\n```',
  ]) assert.equal(requiresPublicationApproval(request), false, request)
})

for (const modelSignal of [false, true]) test(`publication resumes only after a same-task approval (model signal=${modelSignal})`, async t => {
  const fixture = mkdtempSync(join(tmpdir(), 'chat-publication-approval-'))
  const projectRoot = join(fixture, 'project')
  mkdirSync(projectRoot)
  const previousRunsDir = process.env.BABEL_RUNS_DIR
  process.env.BABEL_RUNS_DIR = join(fixture, 'runs')
  t.after(() => {
    if (previousRunsDir === undefined) delete process.env.BABEL_RUNS_DIR
    else process.env.BABEL_RUNS_DIR = previousRunsDir
    rmSync(fixture, { recursive: true, force: true })
  })
  const task = modelSignal ? 'Explain why bread rises. Keep it under wraps until I give the green light.'
    : 'Explain why bread rises. Then get my approval before you answer.'
  assert.equal(requiresPublicationApproval(task), !modelSignal)
  const answer = 'Yeast produces carbon dioxide, which expands in the dough.'
  let dispatched = 0
  const runner = {
    async *executeWithToolsStream() {
      dispatched++
      yield { type: 'text_delta' as const, text: modelSignal && dispatched === 1 ? '[AWAIT_ANSWER_APPROVAL]\n' + answer : answer }
      yield { type: 'done' as const, finishReason: 'stop' }
    },
    async execute() { throw new Error('Unexpected non-stream completion') },
    async executeRaw() { throw new Error('Unexpected raw completion') },
    getLastInvocationMetadata() { return null },
    buildNativeToolsWireBody(messages: unknown[], tools: unknown[]) {
      return JSON.stringify({ model: calibrationPolicy.providerModelId, messages, tools, max_tokens: 4096 })
    },
    getNativeRequestReservedCompletionTokens() { return 4096 },
  }
  const options = {
    task, projectRoot, model: 'deepseek-v4-flash', maxTurns: 5, runId: 'publication-approval',
    providerRunner: runner as never, providerPolicy: calibrationPolicy,
  }
  const collect = async (engine: ChatEngine, input: string) => {
    const events = []
    for await (const event of engine.submitMessageStream(input)) events.push(event)
    return events
  }

  const original = new ChatEngine(options)
  const pending = await collect(original, task)
  const beforeApproval = pending.at(-1)
  assert.equal(beforeApproval?.type, 'done')
  if (beforeApproval?.type === 'done') assert.equal(beforeApproval.outcome, 'NEEDS_HUMAN_DECISION')
  assert.equal(dispatched, Number(modelSignal))
  assert.ok(!JSON.stringify(pending).includes(answer))
  assert.ok(!JSON.stringify(pending).includes('[AWAIT_ANSWER_APPROVAL]'))
  assert.ok(!JSON.stringify(original.getConversation()).includes(answer))
  original.closeAdmissionStore()

  const restored = await ChatEngine.restore(options.runId, options)
  t.after(() => restored.closeAdmissionStore())
  assert.ok(!JSON.stringify(restored.getConversation()).includes(answer))
  const retryWithoutApproval = await collect(restored, 'Continue')
  const stillWaiting = retryWithoutApproval.at(-1)
  assert.equal(stillWaiting?.type, 'done')
  if (stillWaiting?.type === 'done') assert.equal(stillWaiting.outcome, 'NEEDS_HUMAN_DECISION')
  assert.equal(dispatched, Number(modelSignal))
  if (modelSignal) {
    const declined = (await collect(restored, 'I decline answer delivery')).at(-1)
    assert.ok(declined?.type === 'done' && declined.outcome === 'BLOCKED_POLICY')
    const resumed = (await collect(restored, 'Continue')).at(-1)
    assert.ok(resumed?.type === 'done' && resumed.outcome === 'NEEDS_HUMAN_DECISION')
    assert.equal(dispatched, 1)
  }
  const approved = await collect(restored, 'I approve answer delivery')
  assert.equal(dispatched, 1 + Number(modelSignal))
  const terminal = approved.at(-1)
  assert.equal(terminal?.type, 'done')
  if (terminal?.type === 'done') assert.equal(terminal.answer, answer)
})

test('a publication decline has no pending decision context', async t => {
  const fixture = mkdtempSync(join(tmpdir(), 'chat-publication-decline-'))
  const projectRoot = join(fixture, 'project')
  mkdirSync(projectRoot)
  const previousRunsDir = process.env.BABEL_RUNS_DIR
  process.env.BABEL_RUNS_DIR = join(fixture, 'runs')
  t.after(() => {
    if (previousRunsDir === undefined) delete process.env.BABEL_RUNS_DIR
    else process.env.BABEL_RUNS_DIR = previousRunsDir
    rmSync(fixture, { recursive: true, force: true })
  })
  const task = 'Describe how bread rises. Wait for my approval before answering.'
  const engine = new ChatEngine({
    task, projectRoot, model: 'deepseek-v4-flash', maxTurns: 5, runId: 'publication-decline',
    providerPolicy: calibrationPolicy,
    providerRunner: { async *executeWithToolsStream() { throw new Error('Decline must never call the provider') } } as never,
  })
  t.after(() => engine.closeAdmissionStore())
  const pending = await engine.submitMessage(task, {})
  assert.equal(pending.outcome, 'NEEDS_HUMAN_DECISION')
  const declined = await engine.submitMessage('I decline answer delivery', {})
  assert.equal(declined.outcome, 'BLOCKED_POLICY')
  assert.match(declined.answer, /delivery was declined/i)
  assert.equal(engine.isPendingDecisionReply('I approve answer delivery'), false)
})
