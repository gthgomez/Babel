import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatEngine } from './chatEngine.js'
import { decisionHasExecutionLimits, matchesDecisionChoice } from './chatDecisionRequest.js'
import { DeepInfraApiRunner } from '../runners/deepInfraApi.js'
import type { ToolStreamEvent } from '../runners/base.js'
import { SafeExecutor } from '../sandbox.js'
import { resetDockerAvailabilityCache, setDockerAvailableForTest } from '../config/benchmarkContainer.js'
import { normalizeChatAnswer } from './chatResponseContract.js'
import { buildChatToolDefinitions } from './chatToolDefinitions.js'
import { parseTextToolTurn } from './textToolParser.js'
import { amendLatestTurnEndedForTurn, createThreadEventLog, endTurn, parseThreadEventLog, rebuildProviderMessagesFromEvents,
  serializeThreadEventLog, startTurn } from './threadEventLog.js'

test('native tools expose a bounded decision request that does not carry action authority', () => {
  const tool = buildChatToolDefinitions().find(item => item.function.name === 'request_user_decision')
  assert.ok(tool)
  assert.deepEqual(tool.function.parameters.required, ['question', 'options', 'impact'])
  assert.equal(tool.function.parameters.additionalProperties, false)
})

test('decision continuation recognizes one complete displayed choice and keeps case-sensitive choices distinct', () => {
  const choices = ['Preserve A', 'Preserve a', 'Preserve both lines\nKeep the separator']
  assert.equal(matchesDecisionChoice(choices, 'Preserve A'), true)
  assert.equal(matchesDecisionChoice(choices, 'preserve a'), false)
  assert.equal(matchesDecisionChoice(choices, 'Preserve'), false)
  assert.equal(matchesDecisionChoice(choices, 'Preserve A\nAnd run a command'), false)
  assert.equal(matchesDecisionChoice(choices, 'Preserve both lines\nKeep the separator'), true)
  for (const restricted of ['Skip invalid rows and do not run the exporter', 'Skip invalid rows and do not generate output.csv',
    'Inspect only', 'A. Inspect only', '1. Stop', 'Option C: Please cancel this task', '- Only review the source',
    'Option A - Inspect only', 'Option A — Inspect only', '(A) Inspect only'])
    assert.equal(decisionHasExecutionLimits(restricted, 'choice'), true)
  assert.equal(decisionHasExecutionLimits('B. Apply the fix', 'choice'), false)
  assert.equal(decisionHasExecutionLimits('Save the report as JSON', 'choice'), false)
  for (const label of ['B', '(B)', '[2]', 'Option B', 'Choose option B', '*** Continue ***',
    'Choose the alternative [2]', 'Please choose Option (C)', 'Select plan — 6', '👍'])
    assert.equal(decisionHasExecutionLimits(label, 'choice'), true)
  assert.equal(decisionHasExecutionLimits('Choose A to apply the fix, or B to inspect only.', 'context'), true)
  assert.equal(decisionHasExecutionLimits('How should invalid rows be handled in the report?', 'context'), false)
})

test('provider history restores structured decision context and drops it on terminal correction', () => {
  const log = createThreadEventLog()
  const turnId = startTurn(log, { task: 'Fix the export.', model: 'fixture', provider: 'fixture', projectRoot: process.cwd(), policyPreset: 'fixture' })
  const content = 'Presentation-only text that must not enter provider history.'
  endTurn(log, turnId, 'NEEDS_HUMAN_DECISION', 'blocked', undefined, {
    kind: 'answer', content, decision_context: { question: 'How should invalid rows be handled?', options: ['A. Skip them', 'B. Stop'], impact: 'The result differs.' },
  })
  const restored = parseThreadEventLog(serializeThreadEventLog(log))
  const user = { role: 'user', content: 'Fix the export.', name: 'user_input' }
  assert.deepEqual(rebuildProviderMessagesFromEvents(restored), [user, {
    role: 'assistant', content: 'How should invalid rows be handled?\n- A. Skip them\n- B. Stop\nThe result differs.',
  }])
  assert.ok(amendLatestTurnEndedForTurn(restored, turnId, { outcome: 'INFRA_FAILURE', status: 'failed', reason: { code: 'unknown', cause_class: null } }))
  const corrected = parseThreadEventLog(serializeThreadEventLog(restored))
  assert.deepEqual(rebuildProviderMessagesFromEvents(corrected), [user])
  const terminal = corrected.events.at(-1)
  assert.ok(terminal?.kind === 'turn_ended')
  assert.deepEqual(terminal.response, { kind: 'answer', content })
})

test('text-tool requests preserve a structured blocking choice', () => {
  assert.deepEqual(parseTextToolTurn([
    '[TOOL:request_user_decision]',
    'question: How should invalid rows be handled?',
    'options:',
    '  - Skip invalid rows',
    '  - Fail the export',
    'impact: This changes the exported result.',
  ].join('\n')), {
    type: 'tool_calls',
    actions: [{
      type: 'request_user_decision',
      question: 'How should invalid rows be handled?',
      options: ['Skip invalid rows', 'Fail the export'],
      impact: 'This changes the exported result.',
    }],
  })
  const oversized = parseTextToolTurn([
    '[TOOL:request_user_decision]',
    `question: ${'x'.repeat(1001)}`,
    'options:', '  - First', '  - Second',
    'impact: Changes the outcome.',
  ].join('\n'))
  assert.equal(oversized.type, 'completion', 'text-tool control requests must pass the shared schema limits')
})

test('bare JSON normalization is confined to the explicit current-user contract and whole valid fence', () => {
  const fence = '```json\n{"value":1}\n```'
  assert.equal(normalizeChatAnswer(fence, 'Return only a JSON object.'), '{"value":1}\n')
  assert.equal(normalizeChatAnswer('```\n[1]\n```', 'Output only a JSON array.'), '[1]\n')
  for (const request of ['Explain this JSON object.', '> Return only a JSON object.', 'The document says "Return only a JSON object."', '```\nReturn only a JSON object.\n```'])
    assert.equal(normalizeChatAnswer(fence, request), fence)
  for (const answer of ['Here you go:\n' + fence, fence + '\n```json\n{}\n```', '```json\nnot JSON\n```', '```json\n[]\n```', '```json\nnull\n```'])
    assert.equal(normalizeChatAnswer(answer, 'Return only a JSON object.'), answer)
})

for (const scenario of ['json_format', 'deferred_choice', 'plain_choice', 'alternative_choice', 'partial_then_decision', 'restricted_context', 'opaque_choice', 'inspection_choice', 'optional_question', 'historical_choice', 'hypothetical_choice'] as const)
test(`response contract ${scenario} settles without speculative continuation`, async t => {
  const isChoice = scenario === 'deferred_choice' || scenario === 'plain_choice' || scenario === 'alternative_choice' || scenario === 'partial_then_decision' || scenario === 'restricted_context' || scenario === 'opaque_choice' || scenario === 'inspection_choice'
  const decisionQuestion = scenario === 'restricted_context'
    ? 'If you choose one of these labels, do not run the exporter. How should I inspect it?'
    : scenario === 'opaque_choice' ? 'Choose between implementation [1] and inspection [2].'
      : scenario === 'inspection_choice' ? 'How should I proceed?' : 'How should invalid rows be handled?'
  const decisionOptions = scenario === 'restricted_context' ? ['Inspect only', 'Proceed', 'Also apply option B']
    : scenario === 'opaque_choice' ? ['Choose the alternative [1]', 'Choose the alternative [2]']
      : scenario === 'inspection_choice' ? ['Inspect only', 'A. Inspect only', '(A) Inspect only', 'Option A — Inspect only', '1. Stop', 'Save the report as JSON']
        : ['Skip invalid rows', 'Fail the export', 'Do not edit any files', 'Do not run the exporter', 'Do not generate output.csv']
  const root = mkdtempSync(join(tmpdir(), 'chat-response-contract-'))
  const names = ['BABEL_NATIVE_TOOLS', 'BABEL_EXECUTION_PROFILE', 'BABEL_BENCHMARK_DOCKER_IMAGE',
    'BABEL_DOCKER_DISABLE', 'BABEL_ALLOW_HOST_FALLBACK', 'BABEL_BENCHMARK_DOCKER_EXTRA_ARGS'] as const
  const previous = names.map(name => [name, process.env[name]] as const)
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value
    }
    resetDockerAvailabilityCache()
    rmSync(root, { recursive: true, force: true })
  })
  process.env['BABEL_NATIVE_TOOLS'] = 'enabled'
  process.env['BABEL_EXECUTION_PROFILE'] = 'safe_repo'
  process.env['BABEL_BENCHMARK_DOCKER_IMAGE'] = 'synthetic/response-contract:unit'
  delete process.env['BABEL_DOCKER_DISABLE']
  delete process.env['BABEL_ALLOW_HOST_FALLBACK']
  delete process.env['BABEL_BENCHMARK_DOCKER_EXTRA_ARGS']
  setDockerAvailableForTest(true)
  const source = 'export const copy = items => [...items]\n'
  const partialSource = 'export const copy = items => Array.from(items)\n'
  writeFileSync(join(root, 'example.js'), source)
  writeFileSync(join(root, 'package.json'), '{"type":"module","scripts":{"test":"node --test"}}\n')
  let mutations = 0
  let verifiers = 0
  const unexpected = () => { mutations++; throw new Error('No mutation or shell is needed') }
  t.mock.method(SafeExecutor.prototype, 'fileWrite', (path: string, content: string) => {
    if (scenario === 'partial_then_decision' && path === 'example.js' && content === partialSource) {
      mutations++
      writeFileSync(join(root, path), content)
      return { exit_code: 0, stdout: 'Wrote example.js', stderr: '' }
    }
    return unexpected()
  })
  t.mock.method(SafeExecutor.prototype, 'shellExec', unexpected)
  t.mock.method(SafeExecutor.prototype, 'shellExecAsync', async () => unexpected())
  t.mock.method(SafeExecutor.prototype, 'testRunAsync', async () => {
    verifiers++
    return { exit_code: 0, stdout: '# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n', stderr: '' }
  })
  const payload = '{\n  "value": 1\n}\n'
  class Runner extends DeepInfraApiRunner {
    turns = 0
    constructor() { super('fixture-model', 'UNUSED_FIXTURE_KEY', {}, { explicitCredential: '', env: {} }) }
    override async *executeWithToolsStream(): AsyncGenerator<ToolStreamEvent, void, undefined> {
      this.turns++
      if (this.turns === 1) {
        if (scenario === 'partial_then_decision')
          yield { type: 'tool_use', id: 'partial-edit', name: 'write_file', input: { path: 'example.js', content: partialSource } }
        else
          yield { type: 'tool_use', id: 'inspect-example', name: 'read_file', input: { path: 'example.js' } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else if (isChoice && this.turns === 2) {
        yield { type: 'tool_use', id: 'decision-request', name: 'request_user_decision', input: {
          question: decisionQuestion,
          options: decisionOptions,
          impact: 'This changes the exported result and error behavior.',
        } }
        yield { type: 'tool_use', id: 'must-not-run', name: 'test_run', input: { command: 'npm test' } }
        yield { type: 'tool_use', id: 'must-not-write', name: 'write_file', input: { path: 'example.js', content: 'export const copy = () => []\n' } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        if (this.turns > (isChoice ? 3 : 2))
          throw new Error('A valid final answer must not prompt speculative continuation')
        const answer = scenario === 'json_format'
          ? ['```json\n', payload, '```']
          : scenario === 'optional_question'
            ? ['The function copies each item. Would you like a summary of the diff?']
            : scenario === 'historical_choice'
              ? ['The old documentation asked whether to skip invalid rows. That choice is resolved: current behavior keeps valid rows.']
              : scenario === 'hypothetical_choice'
                ? ['For a future task, if I need a decision, I will ask. This function copies each item.']
                : ['The request is clear enough to answer.']
        for (const text of answer)
          yield { type: 'text_delta', text }
        yield { type: 'done', finishReason: 'stop' }
      }
    }
  }
  const task = scenario === 'json_format' ? 'Read example.js. Return only a JSON object with exactly the value key.'
      : scenario === 'optional_question' || scenario === 'historical_choice' || scenario === 'hypothetical_choice'
      ? 'Read example.js and explain how it works without modifying it.'
      : scenario === 'partial_then_decision'
        ? 'Improve example.js, but ask before choosing how invalid export rows are handled.'
      : 'Make this better.'
  const runner = new Runner()
  const engine = new ChatEngine({ task, projectRoot: root, model: 'deepseek-v4-flash', providerRunner: runner, maxTurns: 5 })
  let streamedAnswer=''
  const result = await engine.submitMessage(task, {onAnswerChunk:chunk=>{streamedAnswer+=chunk}})
  const structuredDecisionAnswer = [
    `I need your decision before proceeding: ${decisionQuestion}`,
    '', 'Options:', ...decisionOptions.map(option => `- ${option}`), '',
    'Why it matters: This changes the exported result and error behavior.',
    'No additional actions were dispatched with this decision request. Earlier changes, if any, remain unverified.',
  ].join('\n')
  const expectedAnswer = scenario === 'json_format' ? payload
    : isChoice ? structuredDecisionAnswer
      : scenario === 'optional_question' ? 'The function copies each item. Would you like a summary of the diff?'
        : scenario === 'historical_choice' ? 'The old documentation asked whether to skip invalid rows. That choice is resolved: current behavior keeps valid rows.'
          : scenario === 'hypothetical_choice' ? 'For a future task, if I need a decision, I will ask. This function copies each item.'
            : 'The request is clear enough to answer.'
  if (scenario === 'partial_then_decision' || isChoice) {
    assert.ok(
      result.answer.startsWith(structuredDecisionAnswer),
      `decision deferral answer prefix mismatch:\n${result.answer}`,
    )
    assert.match(
      result.answer,
      /Host criterion evidence \(per-criterion report; overall completion status is unchanged\):/,
      'partial criterion evidence should accompany structured decision deferrals',
    )
  } else assert.equal(result.answer, expectedAnswer)
  assert.equal(runner.turns, 2)
  if (isChoice) {
    assert.equal(result.outcome, 'NEEDS_HUMAN_DECISION')
    assert.equal(result.status, 'blocked')
    assert.equal(verifiers, 0, JSON.stringify(result.toolCalls))
    assert.ok(result.toolCalls?.some(call => call.tool === 'request_user_decision'))
    assert.ok(result.toolCalls?.some(call => call.tool === 'test_run' && call.error === 'decision_required'))
    assert.ok(result.toolCalls?.some(call => call.tool === 'write_file' && call.error === 'decision_required'))
    if (scenario === 'restricted_context' || scenario === 'opaque_choice') {
      for (const choice of decisionOptions)
        assert.throws(() => engine.prepareUserSubmission({ userInput: choice }), /Restate the requested action and its execution limits/)
    }
    if (scenario === 'inspection_choice') {
      for (const userInput of decisionOptions.slice(0, -1))
        assert.throws(() => engine.prepareUserSubmission({ userInput }), /Restate the requested action and its execution limits/)
      assert.equal(engine.prepareUserSubmission({ userInput: 'Save the report as JSON' }).objectiveDisposition, 'preserve')
    }
    if (scenario === 'partial_then_decision') {
      const picked = engine.prepareUserSubmission({ userInput: 'Skip invalid rows' })
      assert.equal(picked.objectiveDisposition, 'preserve')
      assert.equal(picked.runtime.continuedTask, true)
      assert.equal(picked.runtime.durableObjective, task)
      assert.equal(engine.prepareUserSubmission({ userInput: 'Skip invalid rows', operation: 'READ_ONLY' }).runtime.effectiveOperation, 'READ_ONLY')
      assert.equal(engine.prepareUserSubmission({ userInput: 'Something else' }).objectiveDisposition, 'replace')
      for (const restriction of ['Do not edit any files', 'Do not run the exporter', 'Do not generate output.csv'])
        assert.throws(() => engine.prepareUserSubmission({ userInput: restriction }), /Restate the requested action and its execution limits/)
      const taskId = engine.getTaskContract()?.task_id
      const owner = engine.getTaskAllowanceSnapshot()?.taskOwnerId
      assert.ok(taskId && owner)
      await engine.submitMessage('Skip invalid rows', {})
      assert.equal(engine.getTaskContract()?.task_id, taskId)
      assert.equal(engine.getTaskAllowanceSnapshot()?.taskOwnerId, owner)
      assert.equal(engine.getTurnRuntimeSnapshot()?.continuedTask, true)
      assert.equal(engine.getWriteCount(), 1)
      assert.equal(engine.prepareUserSubmission({ userInput: 'Skip invalid rows' }).objectiveDisposition, 'replace')
    }
  } else {
    assert.notEqual(result.outcome, 'NEEDS_HUMAN_DECISION')
    if (scenario === 'json_format') {
      assert.deepEqual(JSON.parse(result.answer), { value: 1 })
      assert.equal(streamedAnswer,payload,'fragmented native previews settle exactly once as the bare JSON payload')
    }
  }
  assert.equal(mutations, scenario === 'partial_then_decision' ? 1 : 0)
  assert.equal(readFileSync(join(root, 'example.js'), 'utf8'), scenario === 'partial_then_decision' ? partialSource : source)
})

test('a superseded structured decision request cannot emit or persist the old answer', async t => {
  const root = mkdtempSync(join(tmpdir(), 'chat-stale-decision-'))
  const names = ['BABEL_NATIVE_TOOLS', 'BABEL_EXECUTION_PROFILE', 'BABEL_BENCHMARK_DOCKER_IMAGE',
    'BABEL_DOCKER_DISABLE', 'BABEL_ALLOW_HOST_FALLBACK', 'BABEL_BENCHMARK_DOCKER_EXTRA_ARGS'] as const
  const previous = names.map(name => [name, process.env[name]] as const)
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value
    }
    resetDockerAvailabilityCache()
    rmSync(root, { recursive: true, force: true })
  })
  process.env['BABEL_NATIVE_TOOLS'] = 'enabled'
  process.env['BABEL_EXECUTION_PROFILE'] = 'safe_repo'
  process.env['BABEL_BENCHMARK_DOCKER_IMAGE'] = 'synthetic/stale-decision:unit'
  delete process.env['BABEL_DOCKER_DISABLE']
  delete process.env['BABEL_ALLOW_HOST_FALLBACK']
  delete process.env['BABEL_BENCHMARK_DOCKER_EXTRA_ARGS']
  setDockerAvailableForTest(true)
  writeFileSync(join(root, 'example.js'), 'export const value = 1\n')
  let writes = 0
  t.mock.method(SafeExecutor.prototype, 'fileWrite', () => { writes++; throw new Error('Decision batch writes must not dispatch') })
  class Runner extends DeepInfraApiRunner {
    turns = 0
    constructor() { super('fixture-model', 'UNUSED_FIXTURE_KEY', {}, { explicitCredential: '', env: {} }) }
    override async *executeWithToolsStream(): AsyncGenerator<ToolStreamEvent, void, undefined> {
      this.turns++
      if (this.turns === 1) {
        yield { type: 'tool_use', id: 'old-read', name: 'read_file', input: { path: 'example.js' } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else if (this.turns === 2) {
        yield { type: 'tool_use', id: 'old-decision', name: 'request_user_decision', input: {
          question: 'Which output format should the report use?',
          options: ['CSV', 'JSON'], impact: 'This determines the generated file format.',
        } }
        yield { type: 'tool_use', id: 'old-write', name: 'write_file', input: { path: 'example.js', content: 'export const value = 2\n' } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        yield { type: 'text_delta', text: 'The current source exports value 1.' }
        yield { type: 'done', finishReason: 'stop' }
      }
    }
  }
  const runner = new Runner()
  const engine = new ChatEngine({ task: 'Make a report', projectRoot: root, model: 'deepseek-v4-flash', providerRunner: runner, maxTurns: 5 })
  const oldStream = engine.submitMessageStream('Make a report and save it.')
  const oldEvents: Array<{ type: string; tool?: string }> = []
  let firstDecisionEvent = false
  while (!firstDecisionEvent) {
    const next = await oldStream.next()
    assert.equal(next.done, false)
    oldEvents.push(next.value as { type: string; tool?: string })
    firstDecisionEvent = next.value?.type === 'tool_complete' && next.value.tool === 'request_user_decision'
  }
  const successorEvents = []
  for await (const event of engine.submitMessageStream('Explain the current source without editing.')) successorEvents.push(event)
  assert.ok(successorEvents.some(event => event.type === 'done'), 'successor submission completes')

  const staleEvents = []
  for await (const event of oldStream) staleEvents.push(event)
  assert.deepEqual(staleEvents, [], 'a superseded stream emits no remaining decision or terminal content')
  assert.equal(engine.getConversation().some(message => message.role === 'assistant' && message.content.includes('Which output format should the report use?')), false,
    'superseded decision answer is not persisted into the successor conversation')
  assert.equal(engine['toolCallLog'].some(call => call.toolCallId === 'old-write'), false,
    'superseded sibling action is not recorded after its outcome was suppressed')
  assert.equal(writes, 0, 'co-emitted write remains undispatched')
})

test('malformed text decision requests fail closed before sibling actions', async t => {
  const root = mkdtempSync(join(tmpdir(), 'chat-invalid-decision-'))
  const names = ['BABEL_NATIVE_TOOLS', 'BABEL_EXECUTION_PROFILE', 'BABEL_BENCHMARK_DOCKER_IMAGE',
    'BABEL_DOCKER_DISABLE', 'BABEL_ALLOW_HOST_FALLBACK', 'BABEL_BENCHMARK_DOCKER_EXTRA_ARGS',
    'BABEL_TOOL_PROFILE', 'BABEL_RUNS_DIR', 'BABEL_STATE_DIR'] as const
  const previous = names.map(name => [name, process.env[name]] as const)
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value
    }
    resetDockerAvailabilityCache()
    rmSync(root, { recursive: true, force: true })
  })
  process.env['BABEL_NATIVE_TOOLS'] = 'disabled'
  process.env['BABEL_TOOL_PROFILE'] = 'text'
  process.env['BABEL_EXECUTION_PROFILE'] = 'safe_repo'
  process.env['BABEL_BENCHMARK_DOCKER_IMAGE'] = 'synthetic/invalid-decision:unit'
  process.env['BABEL_RUNS_DIR'] = join(root, 'runs')
  process.env['BABEL_STATE_DIR'] = join(root, 'state')
  delete process.env['BABEL_DOCKER_DISABLE']
  delete process.env['BABEL_ALLOW_HOST_FALLBACK']
  delete process.env['BABEL_BENCHMARK_DOCKER_EXTRA_ARGS']
  setDockerAvailableForTest(true)
  writeFileSync(join(root, 'example.js'), 'export const value = 1\n')
  let writes = 0
  t.mock.method(SafeExecutor.prototype, 'fileWrite', (path: string, content: string) => {
    writes++
    writeFileSync(join(root, path), content)
    return { exit_code: 0, stdout: `Wrote ${path}`, stderr: '' }
  })
  class TextRunner extends DeepInfraApiRunner {
    turns = 0
    constructor() { super('fixture-model', 'UNUSED_FIXTURE_KEY', {}, { explicitCredential: '', env: {} }) }
    override async *executeRawStream(): AsyncGenerator<string, void, undefined> {
      this.turns++
      yield [
        '[TOOL:request_user_decision]',
        'question: Which output format should the report use?',
        'options:',
        '  - JSON',
        'impact: This determines the generated file format.',
        '[TOOL:write_file]',
        'path: example.js',
        'content:',
        '  export const value = 2',
      ].join('\n')
    }
  }
  const runner = new TextRunner()
  const engine = new ChatEngine({ task: 'Make a report and save it.', projectRoot: root, model: 'deepseek-v4-flash', providerRunner: runner, maxTurns: 3 })
  const events = []
  for await (const event of engine.submitMessageStream('Make a report and save it.')) events.push(event)
  assert.equal(writes, 0, 'malformed decision request invalidates the whole co-emitted action batch')
  assert.equal(runner.turns, 2, 'one bounded protocol correction is offered before failing closed')
  assert.equal(readFileSync(join(root, 'example.js'), 'utf8'), 'export const value = 1\n')
  const terminal = events.at(-1)
  assert.ok(terminal?.type === 'failed', 'repeated malformed control is not reported as completion')
  assert.equal(terminal.reason_code, 'native_tool_protocol_invalid')
  engine.closeAdmissionStore()
})
