import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { ChatEngine } from './chatEngine.js'
import type { ResolvedModelPolicy } from '../modelPolicy.js'
import type { ProviderMessage } from '../runners/base.js'
import { withExecutionPolicyChoice } from '../config/executionPolicySelection.js'
import { grantWorkspaceTrust, inspectWorkspaceTrust } from '../config/workspaceTrust.js'
import { attachSessionAdmissionStore } from '../interactive/execution/chatTransport.js'
import { createChatPlanExecuteHandoff } from './planExecuteMode.js'
import { PipelineTrace, enableInMemoryTelemetryForTests, getFinishedTestSpans, resetTelemetryForTests } from '../telemetry/tracing.js'

const policy: ResolvedModelPolicy = {
  policyPath: 'fixture', family: 'fixture', selectedTier: 'cheap', resolvedBackendKey: 'fixture',
  provider: 'opencode-go', providerModelId: 'fixture-model', expensive: false, enabled: true,
  experimental: true, blockedWithoutExplicitOptIn: false, approximateInputTokens: 0, approximateOutputTokens: 0,
  warnings: [], waterfall: [], stagePolicies: [], contextWindow: 128000, contextLimit: 128000,
  maxOutputTokens: 1024, nativeToolUse: true,
}
const choice = { profile: 'host_native', source: 'persisted', expectedBoundary: 'host' } as const
function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'babel-repair-boundaries-'))
  const root = join(base, 'project'); mkdirSync(root)
  const previous = process.env
  process.env = { ...previous, BABEL_RUNS_DIR: join(base, 'runs'), BABEL_STATE_DIR: join(base, 'state'),
    BABEL_EXECUTION_PROFILE: 'host_native', BABEL_BENCHMARK_MODE: '1', BABEL_BENCHMARK_AUTO_APPROVE: '1',
    BABEL_TOOL_PROFILE: 'native', BABEL_DRY_RUN: 'false', BABEL_DIFF_CRITIC: '0', BABEL_CHAT_MAX_COST: 'unlimited',
    BABEL_AUTONOMY_LEASE: JSON.stringify({ version: 2, leaseId: 'repair-boundary-fixture',
      scope: { repository: 'fixture', objective: 'verify recovery boundaries' },
      allowedCapabilities: ['run_arbitrary_code', 'run_local_command', 'run_tests', 'edit_task_files', 'inspect_repository'] }) }
  let admitted: ChatEngine | undefined
  t.after(() => {
    admitted?.closeAdmissionStore()
    process.env = previous
    rmSync(base, { recursive: true, force: true })
  })
  grantWorkspaceTrust(inspectWorkspaceTrust(root), process.env)
  return { base, root, attach(engine: ChatEngine) {
    admitted = engine
    attachSessionAdmissionStore(engine)
  } }
}
for (const readOnly of [false, true]) test(`native provider receives a saved plan only for an implementation: readOnly=${readOnly}`, async t => {
  const { root, attach } = fixture(t)
  const task = readOnly ? 'Inspect source.txt and explain it. Do not edit files.' : 'Implement a useful counter in source.txt.'
  writeFileSync(join(root, 'source.txt'), 'initial\n')
  let wire: ProviderMessage[] = []
  const runner = { async *executeWithToolsStream(messages: ProviderMessage[]) {
    wire = messages; yield { type: 'text_delta', text: 'Observed the request.' }; yield { type: 'done', finishReason: 'stop' }
  }, async executeRaw() { return '{}' }, getLastInvocationMetadata: () => null }
  const engine = withExecutionPolicyChoice(choice, () => new ChatEngine({ task, projectRoot: root, model: 'fixture-model',
    providerRunner: runner as never, providerPolicy: policy, executionPolicy: choice, maxTurns: 1,
    planHandoff: createChatPlanExecuteHandoff({ planId: 'saved-plan', planBody: 'SAVED_PLAN_BODY_731: add the counter in two steps.' }) }))
  attach(engine)
  for await (const _event of engine.submitMessageStream(task)) { /* actual native projection */ }
  assert.equal(JSON.stringify(wire).includes('SAVED_PLAN_BODY_731'), !readOnly)
  if (!readOnly) {
    const plan = wire.find(message => message.name === 'plan_handoff')
    assert.equal(plan?.provenance, 'controller')
    assert.equal(plan?.authoritative, false)
  }
})
for (const finish of ['return', 'provider-error'] as const) test(`real Chat turn spans settle on ${finish}`, async t => {
  const { base, root, attach } = fixture(t)
  const path = join(base, 'telemetry.json')
  writeFileSync(path, JSON.stringify({ schema_version: 1, telemetry: { opt_in: true } }))
  process.env['BABEL_OTEL_ENABLED'] = 'true'; process.env['BABEL_ENTERPRISE_POLICY_PATH'] = path
  process.env['BABEL_ENTERPRISE_POLICY_USER_PATH'] = join(base, 'missing.json')
  delete process.env['BABEL_ENTERPRISE_POLICY_ADMIN_PATH']; delete process.env['BABEL_OTEL_EXPORTER_OTLP_ENDPOINT']
  await enableInMemoryTelemetryForTests()
  t.after(resetTelemetryForTests)
  const boot = await PipelineTrace.start({ runDir: base, orchestratorVersion: 'fixture', requestedMode: 'test',
    metadata: { hasSessionStartPath: false, hasLocalLearningRoot: false } })
  assert.equal(boot.enabled, true)
  const runner = { async *executeWithToolsStream() { throw new Error('synthetic provider interruption'); yield { type: 'done' } },
    async executeRaw() { throw new Error('no auxiliary request expected') }, getLastInvocationMetadata: () => null }
  const task = 'Explain the project source.'
  const engine = withExecutionPolicyChoice(choice, () => new ChatEngine({ task, projectRoot: root, model: 'fixture-model',
    providerRunner: runner as never, providerPolicy: policy, executionPolicy: choice, maxTurns: 1 }))
  attach(engine)
  const stream = engine.submitMessageStream(task)
  const events = []
  for await (const event of stream) { events.push(event); if (finish === 'return' && event.type === 'thinking') break }
  await boot.finish('TEST_COMPLETE')
  const spans = getFinishedTestSpans().filter(span => span.name === 'babel.chat.turn')
  assert.equal(spans.length, 1, JSON.stringify({ events, spans: getFinishedTestSpans().map(s => s.name) }))
  assert.equal(spans[0]!.ended, true)
})
test('missing exact criterion checks become bounded native guidance without proving a broader goal', { timeout: 30000 }, async t => {
  const { root, attach } = fixture(t)
  for (const name of ['alpha', 'beta']) writeFileSync(join(root, `${name}.test.cjs`), `require('node:test')('${name}',()=>{})\n`)
  const task = 'Fix value.cjs so the default value is seven.\nRequirements:\n- node --test alpha.test.cjs must pass.\n- node --test beta.test.cjs must pass.'
  writeFileSync(join(root, 'value.cjs'), 'module.exports=7\n')
  let requests = 0, sawExactGap = false
  const runner = { async *executeWithToolsStream(messages: ProviderMessage[]) {
    const index = requests++
    const text = JSON.stringify(messages)
    if (index === 0) {
      yield { type: 'tool_use', id: 'generic-check', name: 'test_run', input: { command: 'node --test' } }
      yield { type: 'done', finishReason: 'tool_calls' }
    } else if (!sawExactGap && text.includes('completion check lacks current evidence')) {
      sawExactGap = text.includes('node --test alpha.test.cjs') && text.includes('node --test beta.test.cjs')
      for (const name of ['alpha','beta']) yield { type: 'tool_use', id: `${name}-${index}`, name: 'test_run', input: { command: `node --test ${name}.test.cjs` } }
      yield { type: 'done', finishReason: 'tool_calls' }
    } else { yield { type: 'text_delta', text: 'The observed checks passed.' }; yield { type: 'done', finishReason: 'stop' } }
  }, async executeRaw() { return JSON.stringify({ verdict: 'pass', confidence: 1, reasons: [] }) }, getLastInvocationMetadata: () => null }
  const engine = withExecutionPolicyChoice(choice, () => new ChatEngine({ task, projectRoot: root, model: 'fixture-model',
    providerRunner: runner as never, providerPolicy: policy, executionPolicy: choice, maxTurns: 6 }))
  attach(engine)
  const events = []
  for await (const event of engine.submitMessageStream(task)) events.push(event)
  assert.equal(sawExactGap, true, JSON.stringify(events.at(-1)))
  const calls = engine.getParityRuntime().sessionEvents.events.filter(e => e.kind === 'tool_started')
  assert.ok(calls.length <= 5, 'evidence recovery stays bounded')
  const terminal = events.at(-1)
  for (const name of ['alpha', 'beta']) assert.ok(calls.some(e => e.kind === 'tool_started' && e.target_summary === `node --test ${name}.test.cjs`))
  assert.notEqual(terminal?.type === 'done' && terminal.outcome, 'VERIFIED_COMPLETE', 'passing checks alone cannot prove the broader behavioral requirement')
})
