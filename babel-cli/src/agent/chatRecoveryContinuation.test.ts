import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { chatSessionDir } from '../cli/runsLayout.js'
import { recordNewSessionPolicy } from '../config/sessionExecutionPolicy.js'
import { attachSessionAdmissionStore } from '../interactive/execution/chatTransport.js'
import { openResumedChatEngine } from '../interactive/execution/chatResumeHeadless.js'
import type { ResolvedModelPolicy } from '../modelPolicy.js'
import type { ProviderMessage, ToolStreamEvent } from '../runners/base.js'
import { ChatEngine, type ChatEvent } from './chatEngine.js'
import { resumedToolRecoveryGuidance } from './sessionEvents.js'

const policy: ResolvedModelPolicy = {
  policyPath: 'fixture', family: 'fixture', selectedTier: 'cheap', resolvedBackendKey: 'fixture',
  provider: 'opencode-go', providerModelId: 'fixture-model', expensive: false, enabled: true, experimental: true,
  blockedWithoutExplicitOptIn: false, approximateInputTokens: 0, approximateOutputTokens: 0, warnings: [],
  waterfall: [], stagePolicies: [], contextWindow: 128000, contextLimit: 128000, maxOutputTokens: 1024, nativeToolUse: true,
}
const choice = { profile: 'host_native', source: 'default', expectedBoundary: 'host' } as const
const task = 'Summarize records.txt without changing files.'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'babel-recovery-continuation-'))
  const projectRoot = join(dir, 'project')
  mkdirSync(projectRoot)
  writeFileSync(join(projectRoot, 'records.txt'), 'The record contains 17 widgets.\n')
  const prior = { ...process.env }
  Object.assign(process.env, { BABEL_RUNS_DIR: join(dir, 'runs'), BABEL_CHAT_MAX_COST: 'unlimited',
    BABEL_NATIVE_TOOLS: 'enabled', BABEL_TOOL_PROFILE: 'native', BABEL_COMPACTION: 'off', BABEL_EXECUTION_PROFILE: 'host_native' })
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key]
    Object.assign(process.env, prior)
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, projectRoot }
}

async function collect(engine: ChatEngine, input = task) {
  const events: ChatEvent[] = []
  for await (const event of engine.submitMessageStream(input, 'explain')) events.push(event)
  return events
}

for (const removeBudget of [false, true]) test(`exhausted task remains exhausted across cold continuations (missingBudget=${removeBudget})`, async t => {
  const { projectRoot } = fixture(t)
  let primary = 0
  let auxiliary = 0
  const runner = {
    async *executeWithToolsStream(): AsyncGenerator<ToolStreamEvent> {
      primary++
      yield { type: 'tool_use', id: 'record-' + primary, name: 'read_range', input: { file_path: 'records.txt', start_line: 1, end_line: 1 } }
      yield { type: 'done', finishReason: 'tool_calls' }
    },
    async executeRaw() { auxiliary++; return 'New auxiliary answer' },
    getLastInvocationMetadata: () => null,
  }
  const options = { projectRoot, task, model: 'fixture-model', providerRunner: runner as never,
    providerPolicy: policy, maxTurns: 2, executionPolicy: choice }
  const engine = new ChatEngine(options)
  recordNewSessionPolicy(engine)
  attachSessionAdmissionStore(engine)
  await collect(engine)
  const sessionId = engine.getEngineRunId()
  const originalTurns = (engine as unknown as { taskAllowance: { consumed: { turns: number } } }).taskAllowance.consumed.turns
  assert.equal(primary, 2)
  assert.equal(auxiliary, 0)
  assert.equal(originalTurns, 2)
  if (!removeBudget) {
    for (let count = 0; count < 2; count++) {
      const events = await collect(engine, 'Continue.')
      const terminals = events.filter(event => event.type === 'failed' || event.type === 'done')
      assert.equal(terminals.length, 1)
      const terminal = terminals[0]!
      assert.ok(terminal.type === 'done' && terminal.budgetExceeded, 'warm continuation reports exhausted budget')
      assert.equal(primary, 2)
      assert.equal(auxiliary, 0)
    }
  }
  engine.closeAdmissionStore()
  if (removeBudget) rmSync(join(chatSessionDir(sessionId), 'task-budget.json'))
  for (let count = 0; count < 2; count++) {
    const resumed = await openResumedChatEngine(sessionId, options)
    try {
      const events = await collect(resumed, 'Continue.')
      assert.ok(events.some(event => event.type === 'failed' || event.type === 'done'))
      if (!removeBudget) assert.ok(events.some(event => event.type === 'done' && event.budgetExceeded),
        'cold continuation reports exhausted budget')
      assert.equal(primary, 2, 'Continue cannot issue another primary request after the durable cap')
      assert.equal(auxiliary, 0, 'Continue cannot mint an auxiliary request after the durable cap')
      if (removeBudget) assert.match(JSON.stringify(events), /OBJECTIVE_BUDGET_UNAVAILABLE/)
      else assert.equal((resumed as unknown as { taskAllowance: { consumed: { turns: number } } }).taskAllowance.consumed.turns, originalTurns)
    } finally { resumed.closeAdmissionStore() }
  }
  assert.equal(readFileSync(join(projectRoot, 'records.txt'), 'utf8'), 'The record contains 17 widgets.\n')
})

test('interrupted native output survives cold continuation as unverified model context', async t => {
  const { projectRoot } = fixture(t)
  let calls = 0
  const requests: ProviderMessage[][] = []
  const runner = {
    async *executeWithToolsStream(messages: ProviderMessage[]): AsyncGenerator<ToolStreamEvent> {
      requests.push(messages.map(message => ({ ...message })))
      if (++calls === 1) {
        yield { type: 'text_delta', text: 'Partial answer before loss: there are 17 widgets.' }
        yield { type: 'done', finishReason: 'length' }
      } else {
        yield { type: 'text_delta', text: 'The previous response was interrupted.' }
        yield { type: 'done', finishReason: 'stop' }
      }
    },
    async executeRaw() { throw new Error('No auxiliary inference is needed') },
    getLastInvocationMetadata: () => null,
  }
  const options = { projectRoot, task, model: 'fixture-model', providerRunner: runner as never,
    providerPolicy: policy, maxTurns: 4, executionPolicy: choice }
  const engine = new ChatEngine(options)
  recordNewSessionPolicy(engine)
  attachSessionAdmissionStore(engine)
  const first = await collect(engine)
  assert.ok(first.some(event => event.type === 'failed'))
  assert.equal(first.some(event => event.type === 'done'), false)
  const sessionId = engine.getEngineRunId()
  engine.closeAdmissionStore()
  const restored = await openResumedChatEngine(sessionId, options)
  try {
    const retained = restored.getProviderConversation().find(message => message.name === 'interrupted_model_output')
    assert.ok(retained)
    assert.equal(retained.role, 'assistant')
    assert.equal(retained.provenance, 'model')
    assert.equal(retained.authoritative, false)
    assert.match(retained.content, /Partial answer before loss/)
    assert.match(retained.content, /unverified model text/)
    await collect(restored, 'Continue.')
    assert.equal(calls, 2)
    assert.ok(requests[1]?.some(message => message.name === 'interrupted_model_output' && message.content.includes('17 widgets')))
    assert.equal(restored.getTaskContract()?.user_request, task)
  } finally { restored.closeAdmissionStore() }
})

test('a cached read tail remains recoverable without claiming another physical read', async t => {
  const { projectRoot } = fixture(t)
  let calls = 0
  let resumed = false
  let resumedWire: ProviderMessage[] = []
  const runner = {
    async *executeWithToolsStream(messages: ProviderMessage[]): AsyncGenerator<ToolStreamEvent> {
      if (!resumed) {
        yield { type: 'tool_use', id: 'read-' + (++calls), name: 'read_file', input: { path: 'records.txt' } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        resumedWire = messages
        calls++
        yield { type: 'text_delta', text: 'The record contains 17 widgets.' }
        yield { type: 'done', finishReason: 'stop' }
      }
    },
    async executeRaw() { return 'The record contains 17 widgets.' },
    getLastInvocationMetadata: () => null,
  }
  const options = { projectRoot, task, model: 'fixture-model', providerRunner: runner as never,
    providerPolicy: policy, maxTurns: 8, executionPolicy: choice }
  const engine = new ChatEngine(options)
  recordNewSessionPolicy(engine)
  attachSessionAdmissionStore(engine)
  for await (const event of engine.submitMessageStream(task, 'explain')) {
    if (event.type === 'tool_complete' && calls === 2) engine.cancel()
  }
  const before = engine.getParityRuntime().sessionEvents.events
  assert.equal(before.filter(event => event.kind === 'tool_started').length, 1, 'the cache did not claim another read dispatch')
  assert.ok(before.some(event => event.kind === 'tool_cancelled' && event.recovery_state === 'TOOL_NOT_STARTED'))
  assert.equal(resumedToolRecoveryGuidance(engine.getParityRuntime().sessionEvents), null)
  const sessionId = engine.getEngineRunId()
  engine.closeAdmissionStore()
  resumed = true
  const restored = await openResumedChatEngine(sessionId, options)
  try {
    const events = await collect(restored, 'Continue.')
    assert.equal(calls, 3, JSON.stringify(events))
    assert.equal(events.some(event => event.type === 'failed' && event.reason_detail === 'observation_recovery_unavailable'), false)
    assert.equal(restored.getParityRuntime().sessionEvents.events.filter(event => event.kind === 'tool_started').length, 1)
    assert.equal(resumedToolRecoveryGuidance(restored.getParityRuntime().sessionEvents), null)
    assert.doesNotMatch(JSON.stringify(resumedWire), /RESUME_REPAIR/)
  } finally { restored.closeAdmissionStore() }
})
