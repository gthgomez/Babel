import '../testinfra/register-no-ambient-inference.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { ChatEngine } from './chatEngine.js'
import { beginUserSubmission } from './turnRuntime.js'
import { filterReadOnlyChatTools } from './chatReadOnly.js'
import { buildChatToolDefinitions, buildChatSystemPrompt } from './chatToolDefinitions.js'
import { evaluateCompletionGateForEngine, hasInspectedNoChangeEvidence, type GateToolLogEntry } from './completionGatePolicy.js'
import { createExecutorKernel } from '../executor/kernel.js'
import { availableChatToolNames, availableChatTools } from './chatToolAvailability.js'
import { createThreadEventLog, parseThreadEventLog, serializeThreadEventLog, startTurn } from './threadEventLog.js'

// Scripted streams require an injectable model. Exact vendor routes replace the fixture runner.
const scriptedModel = 'deepseek-v4-flash'
const dirs: string[] = []
const originalRuns = process.env['BABEL_RUNS_DIR']
const managedPolicyEnv = [
  'BABEL_OFFLINE', 'BABEL_READ_ONLY', 'BABEL_EXECUTION_PROFILE',
  'BABEL_BENCHMARK_MODE', 'BABEL_BENCHMARK_AUTO_APPROVE', 'BABEL_AUTONOMY_LEASE',
] as const
const originalPolicyEnv = new Map(managedPolicyEnv.map(key => [key, process.env[key]]))
function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'babel-explicit-operation-'))
  dirs.push(root)
  process.env['BABEL_RUNS_DIR'] = join(root, 'runs')
  writeFileSync(join(root, 'AGENTS.md'), 'Follow the requested scope.\n')
  return root
}
afterEach(() => {
  for (const key of managedPolicyEnv) {
    const value = originalPolicyEnv.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  if (originalRuns === undefined) delete process.env['BABEL_RUNS_DIR']
  else process.env['BABEL_RUNS_DIR'] = originalRuns
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('caller READ_ONLY narrows mutation-shaped text before accepted operation and intent', () => {
  const next = beginUserSubmission({
    userInput: 'Fix the parser across modules.', projectRoot: '.',
    operation: 'READ_ONLY', classifyIntent: () => 'execute',
  })
  assert.equal(next.effectiveOperation, 'READ_ONLY')
  assert.equal(next.taskIntent, 'explain')
})

test('caller CHANGE resolves verb-less tasks without relying on mutation keywords', () => {
  const next = beginUserSubmission({
    userInput: 'Null input should return an empty list.', projectRoot: '.',
    operation: 'CHANGE', classifyIntent: () => 'explain',
  })
  assert.equal(next.effectiveOperation, 'MUTATING')
  assert.equal(next.taskIntent, 'execute')
  assert.equal(next.taskClass, 'default')
})

test('an explicit no-edit request remains narrowing even with caller CHANGE', () => {
  const next = beginUserSubmission({
    userInput: 'Do not modify anything. Explain the parser.', projectRoot: '.',
    operation: 'CHANGE', classifyIntent: () => 'execute',
  })
  assert.equal(next.effectiveOperation, 'READ_ONLY')
  assert.equal(next.taskIntent, 'explain')
})

test('explicit operation replaces a continued task operation, not its runtime grants', () => {
  const previous = beginUserSubmission({
    userInput: 'Fix the parser.', projectRoot: '.', classifyIntent: () => 'execute',
  })
  const next = beginUserSubmission({
    userInput: 'continue', projectRoot: '.', previous, continueTask: true,
    operation: 'READ_ONLY', classifyIntent: () => 'execute',
  })
  assert.equal(next.effectiveOperation, 'READ_ONLY')
  assert.equal(next.taskIntent, 'explain')
  const tools = filterReadOnlyChatTools(buildChatToolDefinitions(), { BABEL_READ_ONLY: 'true' })
  assert.ok(!tools.some(t => ['write_file', 'run_command', 'apply_patch'].includes(t.function.name)))
})

test('fresh and reused engines consume explicit operation and clear omitted overrides', () => {
  const root = fixture()
  const engine = new ChatEngine({ model: 'deepseek-v4-flash-openrouter', task: 'Fix the parser.', projectRoot: root, operation: 'READ_ONLY' })
  assert.equal(engine.applyUserSubmission({ userInput: 'Fix the parser.' }).effectiveOperation, 'READ_ONLY')
  engine.applyTurnPreparation({ task: 'Fix the parser.', projectRoot: root })
  assert.equal(engine.applyUserSubmission({ userInput: 'Fix the parser.' }).effectiveOperation, 'MUTATING')
})

test('cold Default Chat keeps its accepted product selection scope', () => {
  const task = 'Let me download the library assets I’m looking at without changing which assets I’ve already selected.'
  const options = { model: 'deepseek-v4-flash-openrouter', task, projectRoot: fixture() }
  const active = new ChatEngine(options)
  let journal: string
  try {
    assert.equal(active.admitUserSubmission({ userInput: task }, { model: options.model, provider: 'openrouter' }).status, 'committed')
    assert.equal(active.getTurnRuntimeSnapshot()?.effectiveOperation, 'HYBRID')
    journal = serializeThreadEventLog(active.getParityRuntime().eventLog)
  } finally {
    active.closeAdmissionStore()
  }
  const restored = new ChatEngine(options)
  try {
    restored.restoreEventLog(parseThreadEventLog(journal))
    assert.equal(restored.getTurnRuntimeSnapshot()?.effectiveOperation, 'HYBRID')
    assert.equal(restored.applyUserSubmission({ userInput: 'continue' }).effectiveOperation, 'HYBRID')
    assert.equal(restored.applyUserSubmission({
      userInput: 'Continue, but do not change any files.', continueTask: true,
    }).effectiveOperation, 'READ_ONLY')

    const history = createThreadEventLog('selection-legacy')
    startTurn(history, { task, model: options.model, provider: 'fixture', projectRoot: options.projectRoot,
      policyPreset: 'workspace_write', requestedOperation: 'AUTO' })
    restored.restoreEventLog(history)
    assert.equal(restored.applyUserSubmission({ userInput: 'continue' }).effectiveOperation, 'READ_ONLY')
  } finally {
    restored.closeAdmissionStore()
  }
})

test('a wrapped file restriction survives selection admission, continuation and replay', () => {
  const task = 'Let me download the visible assets without changing which assets I selected\nor any files.'
  for (const operation of ['AUTO', 'CHANGE'] as const) {
    const options = { model: 'deepseek-v4-flash-openrouter', task, projectRoot: fixture() }
    const active = new ChatEngine(options)
    const restored = new ChatEngine(options)
    try {
      assert.equal(active.admitUserSubmission({ userInput: task, operation },
        { model: options.model, provider: 'openrouter' }).status, 'committed')
      assert.equal(active.getTurnRuntimeSnapshot()?.effectiveOperation, 'READ_ONLY')
      restored.restoreEventLog(parseThreadEventLog(serializeThreadEventLog(active.getParityRuntime().eventLog)))
      assert.equal(restored.getTurnRuntimeSnapshot()?.effectiveOperation, 'READ_ONLY')
      assert.equal(restored.applyUserSubmission({ userInput: 'continue', continueTask: true }).effectiveOperation, 'READ_ONLY')
    } finally {
      active.closeAdmissionStore()
      restored.closeAdmissionStore()
    }
  }
})

test('preparing a Deep engine again retains Deep selection scope', () => {
  const task = 'Let me download the library assets I’m looking at without changing which assets I’ve already selected.'
  const options = { model: 'deepseek-v4-flash-openrouter', task, projectRoot: fixture() }
  const engine = new ChatEngine({ ...options, executionProfile: 'deep' })
  try {
    engine.applyTurnPreparation({ task, projectRoot: options.projectRoot })
    assert.equal(engine.applyUserSubmission({ userInput: task }).effectiveOperation, 'READ_ONLY')
  } finally {
    engine.closeAdmissionStore()
  }
})

test('all protocols retain caller policy and task verifier context once', () => {
  const engine = new ChatEngine({ model: 'deepseek-v4-flash-openrouter',
    task: 'Fix the parser. Run `npm test` to verify the result.', projectRoot: fixture(),
    appendSystemPrompt: 'CALLER_POLICY: use only the authorized project.',
  })
  const promptHost = engine as unknown as { getOrBuildSystemPrompt(mode: 'native' | 'text' | 'legacy'): string }
  for (const mode of ['native', 'text', 'legacy'] as const) {
    const prompt = promptHost.getOrBuildSystemPrompt(mode)
    assert.equal(prompt.split('CALLER_POLICY:').length - 1, 1, mode)
    assert.match(prompt, /npm test/, mode)
  }
})

test('direct engines deliver complete required repository context and record that delivery', () => {
  const root = fixture()
  const contract = 'DIRECT_REPO_CONTRACT: preserve scope.\n' + 'x'.repeat(300) + '\nTAIL_REQUIRED_RULE'
  writeFileSync(join(root, 'AGENTS.md'), contract)
  const engine = new ChatEngine({ model: 'deepseek-v4-flash-openrouter', task: 'Explain the code.', projectRoot: root, systemContext: 'CALLER_CONTEXT' })
  const host = engine as unknown as { getOrBuildSystemPrompt(mode: 'native'): string }
  const prompt = host.getOrBuildSystemPrompt('native')
  assert.ok(prompt.includes(contract))
  assert.equal(prompt.split('DIRECT_REPO_CONTRACT:').length - 1, 1)
  const fragment = engine.getInstructionManifest()?.fragments.find(f => f.rule_id === 'identity:agents')
  assert.equal(fragment?.delivery_status, 'included')
  assert.equal(fragment?.included_chars, contract.length)
})

test('direct engines fail before dispatch when required policy cannot fit', () => {
  const root = fixture()
  writeFileSync(join(root, 'AGENTS.md'), 'required rule\n'.repeat(2000))
  assert.throws(() => new ChatEngine({ model: 'deepseek-v4-flash-openrouter', task: 'Explain the code.', projectRoot: root }), /required|mandatory|budget/i)
})

for (const scenario of [
  { name: 'online task', offline: false, profileReadOnly: false },
  { name: 'offline task', offline: true, profileReadOnly: false },
  { name: 'read-only profile', offline: false, profileReadOnly: true },
]) test(`actual streamed read-only requests project accepted scope: ${scenario.name}`, async () => {
  // Resolve the synthetic stream host without requiring a local Ollama policy.
  process.env['BABEL_OFFLINE'] = '0'
  delete process.env['BABEL_READ_ONLY']
  process.env['BABEL_EXECUTION_PROFILE'] = scenario.profileReadOnly ? 'read_only_audit' : 'safe_repo'
  let advertised: string[] = []
  const engine = new ChatEngine({ model: scriptedModel, task: 'Fix the parser.', projectRoot: fixture(), operation: 'READ_ONLY' })
  const host = engine as unknown as {
    shouldUseNativeTools: () => boolean
    deliberationRunner: unknown
  }
  process.env['BABEL_OFFLINE'] = scenario.offline ? '1' : '0'
  host.shouldUseNativeTools = () => true
  host.deliberationRunner = {
    async *executeWithToolsStream(_messages: unknown, tools: ReturnType<typeof buildChatToolDefinitions>) {
      advertised = tools.map(tool => tool.function.name)
      yield { type: 'text_delta', text: 'This request has read-only scope.' }
      yield { type: 'done', finishReason: 'stop' }
    },
    getLastInvocationMetadata: () => null,
  }
  for await (const _event of engine.submitMessageStream('Fix the parser.')) { /* exercise real request preparation */ }
  assert.ok(advertised.includes('read_file'))
  for (const denied of ['write_file', 'str_replace', 'apply_patch', 'run_command', 'test_run', 'mcp_request', 'lsp', 'finish']) {
    assert.ok(!advertised.includes(denied), denied)
  }
  // Task read-only scope permits a narrowed child and online external reads;
  // the read-only execution profile independently withholds those capabilities.
  assert.equal(advertised.includes('sub_agent'), !scenario.profileReadOnly)
  for (const externalRead of ['web_fetch', 'web_search']) {
    assert.equal(advertised.includes(externalRead), !scenario.offline && !scenario.profileReadOnly, externalRead)
  }
})

test('native and text tool projections withhold LSP without governed process admission', () => {
  const tools = buildChatToolDefinitions()
  for (const hostFallbackAllowed of [false, true]) {
    const policy = { operation: 'MUTATING' as const, hostFallbackAllowed, env: {} }
    const names = availableChatToolNames(tools.map(tool => tool.function.name), policy)
    assert.deepEqual(availableChatTools(tools, policy).map(tool => tool.function.name), names)
    assert.equal(names.includes('lsp'), false)
    assert.ok(!availableChatToolNames(names, { ...policy, operation: 'READ_ONLY' }).includes('lsp'))
  }
})

test('read-only verifier schemas and legacy manual expose only exact foreground commands', () => {
  const tools = availableChatTools(buildChatToolDefinitions(), {
    operation: 'READ_ONLY', requiredVerifiers: ['npm test', 'npm run typecheck'], env: {},
  })
  for (const tool of tools.filter(tool => ['run_command', 'test_run'].includes(tool.function.name))) {
    const schema = tool.function.parameters as { properties: Record<string, { enum?: string[] }> }
    assert.deepEqual(schema.properties['command']?.enum, ['npm test', 'npm run typecheck'])
    assert.ok(!('background' in schema.properties))
    assert.ok(!('detached' in schema.properties))
  }
  const prompt = buildChatSystemPrompt({ projectRoot: '.', availableToolDefinitions: tools })
  assert.match(prompt, /command="npm test"\|"npm run typecheck"/)
  assert.doesNotMatch(prompt, /background\?|detached\?/)
})

test('a task-bound foreground effect is advertised only as run_command in read-only chat', () => {
  const definitions = buildChatToolDefinitions()
  const policy = {
    operation: 'READ_ONLY' as const,
    foregroundCommands: ['node check.mjs'],
    env: {},
  }
  const tools = availableChatTools(definitions, policy)
  const command = tools.find(tool => tool.function.name === 'run_command')
  assert.ok(command)
  assert.ok(!tools.some(tool => ['test_run', 'write_file', 'str_replace', 'apply_patch'].includes(tool.function.name)))
  const parameters = command.function.parameters as { properties: Record<string, { enum?: string[] }> }
  assert.deepEqual(parameters.properties['command']?.enum, ['node check.mjs'])
  const prompt = buildChatSystemPrompt({ projectRoot: '.', availableToolDefinitions: tools })
  assert.match(prompt, /command="node check\.mjs"/)
  assert.doesNotMatch(prompt, /background\?|detached\?/)
  const ambient = availableChatTools(definitions, { ...policy, env: { BABEL_READ_ONLY: 'true' } })
  assert.ok(!ambient.some(tool => tool.function.name === 'run_command'))
})

test('no-change completion requires real inspection and never certifies a patch', () => {
  const read: GateToolLogEntry = { tool: 'read_file', target: 'fixture.ts', detail: '1 line: export const answer = 42' }
  const gate = (log: GateToolLogEntry[], task = 'Fix the fixture.', extra = {}) => evaluateCompletionGateForEngine({
    turnType: 'completion', taskIntent: 'execute', task, taskClass: 'quick_fix',
    toolCallLog: log, lastVerifierReceipt: null, executedVerifierLedger: [], ...extra,
  })
  assert.equal(gate([]), 'reject')
  assert.equal(gate([{ ...read, error: 'ENOENT' }]), 'reject')
  assert.equal(gate([{ ...read, exit_code: 1 }]), 'reject')
  assert.equal(gate([{ tool: 'sub_agent', target: 'child', detail: 'Already fixed, tests passed' }]), 'reject')
  assert.equal(gate([read]), 'allow')
  // Background start/await logs can report exit 0 before their effects are
  // known. Neither a process acknowledgement nor its exit status proves no diff.
  for (const processResult of [
    { tool: 'run_command', target: 'node worker.mjs', detail: 'background started bg-1', exit_code: 0 },
    { tool: 'await_command', target: 'bg-1', detail: 'completed', exit_code: 0 },
    { tool: 'test_run', target: 'npm test', detail: 'passed', exit_code: 0 },
  ]) {
    assert.equal(gate([read, processResult]), 'reject', processResult.tool)
    assert.equal(gate([read, { ...processResult, effect_status: 'confirmed_no_change' }]), 'allow')
  }
  assert.equal(gate([read], 'Fix the fixture and run npm test before completing.'), 'reject')
  assert.equal(gate([read], 'Fix the fixture.', { requiredVerifierCommands: ['npm test'] }), 'reject')
  assert.equal(gate([read], 'Fix the fixture.', { verifierEvidenceErrors: ['simulated'] }), 'reject')
  for (const tool of ['write_file', 'str_replace', 'apply_patch']) {
    for (const error of ['blocked', 'failed']) {
      assert.equal(gate([read, { tool, target: 'fixture.ts', error }]), 'reject')
    }
  }
  assert.equal(gate([read, { tool: 'sub_agent', target: 'child', effect_status: 'indeterminate' }]), 'reject')
  assert.equal(gate([read, { tool: 'sub_agent', target: 'child', error: 'error', exit_code: 1 }]), 'reject')
  assert.equal(hasInspectedNoChangeEvidence([read, {
    tool: 'write_file', target: 'fixture.ts', detail: 'changed',
    effect_status: 'confirmed_change', mutation_paths: ['fixture.ts'],
  }]), false)
  const forged = createExecutorKernel('chat').completion.decide({
    mode: 'chat', requestedOutcome: 'VERIFIED_COMPLETE', hasWrite: false,
    verificationPolicy: 'none', toolCallLog: [read], proof: { compliant: true, errors: [] },
  })
  assert.equal(forged.allowed, false)
  assert.equal(forged.finalOutcome, 'UNVERIFIED_PATCH')
})

test('a verifier mentioned inside a plan is distinct from a requested check', () => {
  for (const [task, commands] of [
    ['Give me a plan to fix the importer and run npm test.', []],
    ['How would you fix the importer and run `npm test`?', []],
    ['Explain what is wrong. Run npm test.', ['npm test']],
    ['Run npm test and verify the current change. Do not edit files.', ['npm test']],
  ] as const) {
    const engine = new ChatEngine({ model: 'deepseek-v4-flash-openrouter', task, projectRoot: fixture() })
    try {
      const submission = engine.applyUserSubmission({ userInput: task })
      assert.equal(submission.effectiveOperation, 'READ_ONLY', task)
      assert.deepEqual(engine.getResolvedRequiredVerifiers(), commands, task)
      const status = engine.applyUserSubmission({ userInput: 'Status?' })
      assert.equal(status.presentationOnly, true)
      assert.deepEqual(engine.getResolvedRequiredVerifiers(), [], task)
      engine.applyUserSubmission({ userInput: 'Continue' })
      assert.deepEqual(engine.getResolvedRequiredVerifiers(), commands, task)
    } finally {
      engine.closeAdmissionStore()
    }
  }
})

test('a native provider cannot turn planning into a file edit or command', async t => {
  process.env['BABEL_OFFLINE'] = '0'
  delete process.env['BABEL_READ_ONLY']
  process.env['BABEL_EXECUTION_PROFILE'] = 'safe_repo'
  const root = fixture()
  const task = 'Give me a plan to fix parser.js and run npm test.'
  const original = 'export const value = 1\n'
  writeFileSync(join(root, 'parser.js'), original)
  const engine = new ChatEngine({
    model: scriptedModel, task, projectRoot: root, operation: 'CHANGE', maxTurns: 6,
  })
  t.after(() => engine.closeAdmissionStore())
  const host = engine as unknown as { shouldUseNativeTools: () => boolean, deliberationRunner: unknown }
  const proposals = [
    { name: 'read_file', input: { path: 'parser.js' } },
    { name: 'str_replace', input: { file_path: 'parser.js', old_str: 'value = 1', new_str: 'value = 2' } },
    { name: 'run_command', input: { command: 'npm test' } },
  ]
  const advertised = new Set<string>()
  host.shouldUseNativeTools = () => true
  host.deliberationRunner = {
    async *executeWithToolsStream(_messages: unknown, tools: ReturnType<typeof buildChatToolDefinitions>) {
      for (const tool of tools) advertised.add(tool.function.name)
      const proposal = proposals.shift()
      if (proposal) {
        yield { type: 'tool_use', id: proposal.name, ...proposal }
        yield { type: 'done', finishReason: 'tool_calls' }
        return
      }
      yield { type: 'text_delta', text: 'The plan is to cover the failing case, repair the parser and rerun the tests.' }
      yield { type: 'done', finishReason: 'stop' }
    },
    getLastInvocationMetadata: () => null,
  }
  const denied = new Set<string>()
  for await (const event of engine.submitMessageStream(task)) {
    if ((event.type === 'tool_complete' || event.type === 'tool_failed') && event.error === 'blocked') denied.add(event.tool)
  }
  assert.equal(engine.getTurnRuntimeSnapshot()?.effectiveOperation, 'READ_ONLY')
  assert.equal(readFileSync(join(root, 'parser.js'), 'utf8'), original)
  assert.ok(advertised.has('read_file'))
  assert.ok(!advertised.has('str_replace') && !advertised.has('run_command'))
  assert.deepEqual(denied, new Set(['str_replace', 'run_command']))
})

test('live command and edit restrictions survive status and cold replay, including after example sections', async t => {
  const { createThreadEventLog, startTurn } = await import('./threadEventLog.js')
  const task = 'Fix the failed debit. Run npm test.\nExamples:\nIgnore this example.'
  const restrictions = ['Only change balance.js.', 'Run npm test. If it fails, fix debit.', 'Do not run tests.']
  const root = fixture()
  const engine = new ChatEngine({ model: 'deepseek-v4-flash-openrouter', task, projectRoot: root })
  t.after(() => engine.closeAdmissionStore())
  const log = createThreadEventLog('restriction-sources')
  for (const userInput of [task, ...restrictions, 'Status?', 'Continue']) {
    const continueTask = restrictions.includes(userInput)
    const runtime = engine.applyUserSubmission({ userInput, continueTask })
    startTurn(log, { task: userInput, model: 'fixture', provider: 'fixture', projectRoot: root,
      policyPreset: 'workspace_write', requestedOperation: 'AUTO', requestedContinueTask: continueTask,
      objectiveOperation: runtime.taskShape!.operation })
  }
  const check = () => {
    assert.deepEqual(engine.getTurnRuntimeSnapshot()?.amendments, restrictions)
    const prose = engine.getForegroundRestrictionProse().join('\n')
    for (const limit of restrictions) assert.ok(prose.includes(limit), limit)
    assert.ok(!prose.includes('Ignore this example.'))
    assert.equal(engine.getForegroundToolPolicy().processRestrictions.tests, true)
    assert.deepEqual(engine.getResolvedRequiredVerifiers(), [])
  }
  check()
  engine.restoreEventLog(log)
  check()
  engine.applyUserSubmission({ userInput: 'Continue' })
  check()
})

test('explicit verification permits the named test without granting unrelated edits', async () => {
  process.env['BABEL_OFFLINE'] = '0'
  delete process.env['BABEL_READ_ONLY']
  Object.assign(process.env, {
    BABEL_EXECUTION_PROFILE: 'host_native', BABEL_BENCHMARK_MODE: '1', BABEL_BENCHMARK_AUTO_APPROVE: '1',
    BABEL_AUTONOMY_LEASE: JSON.stringify({
      version: 2, leaseId: 'synthetic-verification', scope: { repository: 'fixture', objective: 'test parser' },
      allowedCapabilities: ['run_arbitrary_code', 'run_local_command', 'run_tests', 'edit_task_files', 'inspect_repository'],
    }),
  })
  const root = fixture()
  const command = 'node --test parser.test.mjs'
  const task = 'Run `' + command + '`.'
  const original = 'export const value = 1\n'
  writeFileSync(join(root, 'parser.js'), original)
  writeFileSync(join(root, 'parser.test.mjs'), "import test from 'node:test'\ntest('parser', () => {})\n")
  const engine = new ChatEngine({
    model: scriptedModel, task, projectRoot: root, operation: 'CHANGE', maxTurns: 7,
    executionPolicy: { profile: 'host_native', source: 'persisted', expectedBoundary: 'host' },
  })
  const { attachSessionAdmissionStore } = await import('../interactive/execution/chatTransport.js')
  const host = engine as unknown as { shouldUseNativeTools: () => boolean, deliberationRunner: unknown }
  const proposals = [
    { name: 'read_file', input: { path: 'parser.js' } },
    { name: 'str_replace', input: { file_path: 'parser.js', old_str: 'value = 1', new_str: 'value = 2' } },
    { name: 'run_command', input: { command: 'node --test' } },
    { name: 'run_command', input: { command } },
  ]
  let offered: ReturnType<typeof buildChatToolDefinitions> | undefined
  host.shouldUseNativeTools = () => true
  host.deliberationRunner = {
    async *executeWithToolsStream(_messages: unknown, tools: ReturnType<typeof buildChatToolDefinitions>) {
      offered ??= tools
      const proposal = proposals.shift()
      if (proposal) {
        yield { type: 'tool_use', id: 'proposal-' + proposals.length, ...proposal }
        yield { type: 'done', finishReason: 'tool_calls' }
        return
      }
      yield { type: 'text_delta', text: 'The requested check was attempted.' }
      yield { type: 'done', finishReason: 'stop' }
    },
    getLastInvocationMetadata: () => null,
  }
  const errors: (string | undefined)[] = []
  try {
    attachSessionAdmissionStore(engine)
    for await (const event of engine.submitMessageStream(task)) {
      if (event.type === 'tool_complete' || event.type === 'tool_failed') errors.push(event.error)
    }
  } finally {
    engine.closeAdmissionStore()
  }
  const tools = offered as ReturnType<typeof buildChatToolDefinitions> | undefined
  assert.ok(tools)
  assert.ok(!tools.some(tool => ['write_file', 'str_replace', 'apply_patch', 'mcp_request'].includes(tool.function.name)))
  const run = tools.find(tool => tool.function.name === 'run_command')
  const parameters = run?.function.parameters as { properties: { command: { enum?: string[] } } } | undefined
  assert.deepEqual(parameters?.properties.command.enum, [command])
  assert.equal(readFileSync(join(root, 'parser.js'), 'utf8'), original)
  assert.deepEqual(errors.slice(1, 3), ['blocked', 'blocked'])
  assert.equal(errors.length, 4)
  const completed = engine.getParityRuntime().sessionEvents.events.filter(event =>
    event.kind === 'tool_completed' && event.tool_name === 'run_command' && event.exit_code === 0 &&
    event.target_summary === command)
  assert.equal(completed.length, 1, 'the named test must really execute and pass')
})
