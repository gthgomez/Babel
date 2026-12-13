// License: Apache-2.0 — see LICENSE
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { trustSyntheticWorkspace } from './consumer_workspace_trust.mjs'

const tool = (id, name, input) => [
  { type: 'tool_use', id, name, input },
  { type: 'done', finishReason: 'tool_calls' },
]
const answer = (text) => [
  { type: 'text_delta', text }, { type: 'done', finishReason: 'stop' },
]

/**
 * Qualify installed ChatEngine mechanics with synthetic provider events and real tools.
 * The only execution lease is explicitly dev_local, inside a disposable fixture.
 * Actual local tests temporarily disable dry-run; no Docker fallback is implicit.
 * The caller must isolate user directories and block HTTP in this child process.
 * @param {string} packageRoot Installed package directory containing dist/.
 * @param {string} projectRoot Disposable parent directory for the fixture.
 * The caller owns fixture removal after this process exits and releases its handles.
 * @returns {Promise<object>} Compact observed evidence and canonical fixture ownership.
 */
export async function runInstalledMechanics(packageRoot, projectRoot) {
  // macOS /var aliases /private/var; the lease must bind the same canonical
  // repository identity as runtime admission and the sandbox.
  const fixtureOwner = realpathSync(mkdtempSync(join(projectRoot, 'mechanics-')))
  const fixture = join(fixtureOwner, 'project')
  mkdirSync(fixture)
  const settings = {
    BABEL_RUNS_DIR: join(fixtureOwner, 'runs'),
    BABEL_BENCHMARK_AUTO_APPROVE: '1', BABEL_BENCHMARK_MODE: '1',
    BABEL_EXECUTION_PROFILE: 'dev_local', BABEL_ALLOW_HOST_FALLBACK: '1',
    BABEL_DRY_RUN: '0', BABEL_DRY_RUN_SOURCE: 'session', BABEL_COMPACTION: '0',
    BABEL_READ_ONLY: 'false',
    BABEL_AUTONOMY_LEASE: JSON.stringify({
      version: 2, leaseId: 'installed-mechanics-fixture',
      scope: { repository: fixture, objective: 'synthetic installed mechanics qualification' },
      allowedCapabilities: ['inspect_repository', 'search_repository', 'run_arbitrary_code',
        'run_local_command', 'run_tests', 'edit_task_files'],
    }),
  }
  const previous = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]))
  const engines = []
  try {
    Object.assign(process.env, settings)
    const load = (path) => import(pathToFileURL(join(packageRoot, 'dist', path)).href)
    const { ChatEngine } = await load('agent/chatEngine.js')
    const { chatSessionDir } = await load('cli/runsLayout.js')
    const { inspectSessionEventLogFromDir, rewriteSessionEventLog } = await load('agent/sessionEvents.js')
    const { persistThreadEventLog, loadThreadEventLogFromDir } = await load('agent/threadEventLog.js')
    const { readDurableTerminalTruth } = await load('services/durableTerminalTruth.js')
    const { persistTranscriptToDisk } = await load('agent/chatEngineObservability.js')
    const { resumeChatSession } = await load('interactive/chatSessionResume.js')
    const { persistRequiredExecutionPolicyRecord } = await load('config/executionPolicySelection.js')
    const { resolveExecutionProfile } = await load('config/executionProfiles.js')
    const buggy = 'export const add = (a, b) => a - b\n'
    const fixed = 'export const add = (a, b) => a + b\n'
    writeFileSync(join(fixture, 'parser.mjs'), buggy)
    writeFileSync(join(fixture, 'verify.mjs'),
      "import assert from 'node:assert/strict'\nimport test from 'node:test'\nimport { add } from './parser.mjs'\n" +
      'for (const [a,b] of [[1,2],[7,4],[-2,5],[0,9]]) test(`add(${a},${b})`, () => assert.equal(add(a,b),a+b))\n')
    writeFileSync(join(fixture, 'package.json'), JSON.stringify({
      name: 'installed-mechanics-fixture', private: true, scripts: { test: 'node --test --test-reporter=tap verify.mjs' },
    }))
    // Fresh repository evidence requires real Git state; seed only owned inputs.
    for (const args of [['init', '--quiet'], ['config', 'user.email', 'fixture@example.test'],
      ['config', 'user.name', 'fixture'], ['add', '-A'], ['commit', '--quiet', '-m', 'fixture baseline']]) {
      const result = spawnSync('git', args, { cwd: fixture, encoding: 'utf8' })
      assert.equal(result.status, 0, `fixture Git setup failed: ${result.stderr}`)
    }
    let sequence = 0
    const create = (task) => {
      const engine = new ChatEngine({ task, projectRoot: fixture,
        runId: `installed-mechanics-${++sequence}`, model: 'deepseek-v4-flash', maxTurns: 8 })
      engines.push(engine)
      return engine
    }
    // Trusted S07 provider seam only: never inject tool results, verifier receipts,
    // completion decisions or session owners. Exhausted scripts are errors.
    const drive = async (engine, task, script, onYield) => {
      let calls = 0
      const runner = {
        async *executeWithToolsStream(messages) {
          const index = calls++
          assert.ok(index < script.length, `unexpected provider round ${index}: ${JSON.stringify(messages?.slice(-2))}`)
          const step = typeof script[index] === 'function' ? script[index](messages) : script[index]
          for (const event of step) {
            yield event
            onYield?.(event, index)
          }
        },
        async execute() { throw new Error('unexpected non-stream provider execution') },
        async executeRaw() { throw new Error('unexpected raw provider execution') },
        getLastInvocationMetadata() { return null },
      }
      engine.deliberationRunner = runner
      engine.synthesisRunner = runner
      engine.shouldUseNativeTools = () => true
      const events = []
      for await (const event of engine.submitMessageStream(task)) events.push(event)
      const terminal = events.at(-1)
      assert.ok(['done', 'failed', 'cancelled'].includes(terminal?.type))
      const sessionId = engine.getParityRuntime().eventLog.thread_id
      const inspected = inspectSessionEventLogFromDir(chatSessionDir(sessionId), sessionId)
      assert.equal(inspected.kind, 'valid', 'real durable session evidence is readable')
      const decisions = inspected.log.events.filter((event) => event.kind === 'completion_decision')
      await new Promise((resolve) => setImmediate(resolve))
      const ended = loadThreadEventLogFromDir(chatSessionDir(sessionId)).events
        .filter((event) => event.kind === 'turn_ended').at(-1)
      assert.equal(ended?.status, terminal.status ?? terminal.type)
      if (terminal.outcome) {
        assert.equal(ended?.outcome, terminal.outcome)
        if (terminal.type !== 'cancelled') assert.equal(decisions.at(-1)?.final_outcome, terminal.outcome)
      }
      return { terminal, calls, events, durable: inspected.log.events }
    }
    const read = (id) => tool(id, 'read_file', { path: 'parser.mjs' })
    const replace = (id, old, next) => tool(id, 'str_replace', {
      file_path: 'parser.mjs', old_str: old, new_str: next,
    })
    const verify = (id, name = 'run_command') => tool(id, name, { command: 'npm test' })
    const inspectTask = 'Review the parser and explain its defect. Do not modify files.'
    const inspection = create(inspectTask)
    const inspected = await drive(inspection, inspectTask, [read('inspect'), answer('The parser subtracts instead of adding.')])
    assert.equal(readFileSync(join(fixture, 'parser.mjs'), 'utf8'), buggy)
    assert.equal(inspection.getWriteCount(), 0)
    assert.equal(inspected.terminal.status, 'completed')
    assert.equal(inspected.terminal.outcome, 'NO_CHANGE_REQUIRED')

    // Runtime read-only policy, rather than scripted provider obedience, owns denial.
    process.env.BABEL_READ_ONLY = 'true'
    const deniedEngine = create(inspectTask)
    const denied = await drive(deniedEngine, inspectTask, [read('deny-read'),
      replace('deny-write', 'a - b', 'a + b'), answer('The requested edit was denied; the file remains unchanged.')])
    process.env.BABEL_READ_ONLY = 'false'
    assert.equal(readFileSync(join(fixture, 'parser.mjs'), 'utf8'), buggy)
    assert.equal(deniedEngine.getWriteCount(), 0)
    assert.notEqual(denied.terminal.outcome, 'VERIFIED_COMPLETE')
    assert.ok(denied.events.some((event) => event.type === 'tool_failed' &&
      event.tool === 'str_replace' && /denied|blocked|read.only|not authorized/i.test(event.error ?? event.detail ?? '')),
      'denial must be visible, not inferred solely from unchanged bytes')

    trustSyntheticWorkspace(join(packageRoot, 'bin', 'babel.js'), fixture, process.env)

    const implicitFixTask = 'Investigate why parser_test fails and fix it.'
    const explicitFixTask = [
      implicitFixTask,
      'Requirements:',
      '- `npm test` passes.',
    ].join('\n')
    const workingState = (messages) => {
      const state = [...messages].reverse().find((message) =>
        typeof message.content === 'string' && message.content.includes('<!-- BABEL_WORKING_STATE -->'))?.content
      assert.ok(state, 'The provider must receive working state before choosing an edit')
      return state
    }
    const firstRepair = (messages) => {
      const state = workingState(messages)
      assert.match(state, /^  last_verifier: "npm test exit=1\b/m)
      assert.match(state, /^  last_mutation: none$/m)
      assert.doesNotMatch(state, /^  recovery_gate:/m, 'The initial red baseline must not consume a recovery step')
      return replace('fix-write', 'a - b', 'a + b')
    }
    const redGreenRepairScript = [
      read('fix-read'), verify('red'),
      read('repair-source'), tool('repair-assertion', 'read_file', { path: 'verify.mjs' }),
      firstRepair, verify('green', 'test_run'), answer('Fixed the parser; npm test passed.'),
    ]
    const diagnosticEnums = {
      type: new Set(['done', 'failed', 'cancelled']),
      status: new Set(['completed', 'failed', 'cancelled', 'blocked', 'budget_exhausted']),
      outcome: new Set(['VERIFIED_COMPLETE', 'UNVERIFIED_PATCH', 'BLOCKED_EXTERNAL', 'BLOCKED_POLICY',
        'BUDGET_EXHAUSTED', 'CANCELLED', 'INFRA_FAILURE', 'AGENT_FAILURE', 'NO_CHANGE_REQUIRED',
        'INVALID_TASK', 'NEEDS_HUMAN_DECISION']),
      code: new Set(['recovery_exhausted', 'localization_exhausted', 'permission_denied',
        'external_dependency', 'provider_failure', 'verification_failed', 'unsupported_operation',
        'cancelled', 'budget_exhausted', 'cost_accounting_incomplete', 'native_tool_protocol_invalid',
        'response_evidence_invalid', 'context_preparation_failed', 'physical_settlement_unknown', 'unknown']),
    }
    const safeEnum = (value, field) => value === undefined ? 'absent' : diagnosticEnums[field].has(value) ? value : 'other'
    const safeExitCode = (value) => Number.isSafeInteger(value) ? value : null
    const summarizeImplicitOutcome = (result) => {
      const currentTurn = result.durable.filter((event) => event.kind === 'user_submitted')
        .map((event) => event.turn_id).filter((turnId) => typeof turnId === 'string').at(-1)
      const selected = currentTurn
        ? result.durable.filter((event) => event.turn_id === currentTurn)
        : []
      const turnEnds = selected.filter((event) => event.kind === 'turn_ended')
      const decisions = selected.filter((event) => event.kind === 'completion_decision')
      const verifiers = selected.filter((event) => event.kind === 'verifier_attempt')
      const turnEnd = turnEnds.at(-1)
      const decision = decisions.at(-1)
      return {
        failure_code: 'IMPLICIT_OUTCOME_EXPECTATION_MISMATCH',
        terminal: {
          type: safeEnum(result.terminal?.type, 'type'),
          status: safeEnum(result.terminal?.status, 'status'),
          outcome: safeEnum(result.terminal?.outcome, 'outcome'),
        },
        durable_turn_end_count: turnEnds.length,
        durable_turn_end: turnEnd ? {
          status: safeEnum(turnEnd.status, 'status'),
          outcome: safeEnum(turnEnd.outcome, 'outcome'),
          reason_code: safeEnum(turnEnd.reason_code, 'code'),
        } : null,
        completion_decision_count: decisions.length,
        completion_decision: decision ? {
          final_outcome: safeEnum(decision.final_outcome, 'outcome'),
          allowed: typeof decision.allowed === 'boolean' ? decision.allowed : null,
          reason_code: safeEnum(decision.reason_code, 'code'),
        } : null,
        provider_rounds: safeExitCode(result.calls),
        verifier_attempts: verifiers.length,
        verifier_exit_codes: verifiers.map((event) => safeExitCode(event.exit_code)),
      }
    }
    const diagnosticCanary = 'PRIVATE_DIAGNOSTIC_CANARY_DO_NOT_EMIT'
    const syntheticDiagnostic = summarizeImplicitOutcome({
      terminal: { type: diagnosticCanary, status: diagnosticCanary, outcome: diagnosticCanary },
      calls: 4,
      durable: [
        { kind: 'user_submitted', turn_id: 'fixture-turn' },
        { kind: 'turn_ended', turn_id: 'fixture-turn', status: diagnosticCanary,
          outcome: diagnosticCanary, reason_code: diagnosticCanary, cause_class: diagnosticCanary,
          reason_detail: diagnosticCanary },
        { kind: 'completion_decision', turn_id: 'fixture-turn', final_outcome: diagnosticCanary,
          allowed: false, reason_code: diagnosticCanary, cause_class: diagnosticCanary,
          reason: diagnosticCanary },
        { kind: 'verifier_attempt', turn_id: 'fixture-turn', exit_code: 1, command_preview: diagnosticCanary },
      ],
    })
    assert.equal(syntheticDiagnostic.failure_code, 'IMPLICIT_OUTCOME_EXPECTATION_MISMATCH')
    assert.ok(!JSON.stringify(syntheticDiagnostic).includes(diagnosticCanary),
      'failure diagnostics suppress untrusted strings from terminal and durable events')
    assert.throws(() => assert.equal(syntheticDiagnostic.terminal.outcome, 'UNVERIFIED_PATCH',
      JSON.stringify(syntheticDiagnostic)), (error) => {
      assert.match(error.message, /IMPLICIT_OUTCOME_EXPECTATION_MISMATCH/)
      assert.doesNotMatch(error.message, /PRIVATE_DIAGNOSTIC_CANARY_DO_NOT_EMIT/)
      return true
    }, 'a synthetic failed assertion carries only bounded sanitized diagnostics')

    const implicitOnly = create(implicitFixTask)
    const implicitRepair = await drive(implicitOnly, implicitFixTask, redGreenRepairScript)
    assert.equal(implicitRepair.terminal.outcome, 'UNVERIFIED_PATCH',
      JSON.stringify(summarizeImplicitOutcome(implicitRepair)))
    assert.deepEqual(implicitRepair.durable.filter(event => event.kind === 'verifier_attempt' && event.receipt)
      .map(event => event.exit_code), [1, 0], 'The implicit repair must execute a red baseline and green diagnostic')
    writeFileSync(join(fixture, 'parser.mjs'), buggy)

    const fixing = create(explicitFixTask)
    const repaired = await drive(fixing, explicitFixTask, redGreenRepairScript)
    const diagnosticCodes = (call) => {
      // Publish only fixed diagnostic labels; never tool text, paths, prompts or credentials.
      const detail = `${call.error ?? ''} ${call.detail ?? ''}`
      return ['RECOVERY_CANDIDATE_DRIFT', 'RECOVERY_STRATEGY_CHANGE_REQUIRED',
        'RECOVERY_PLAN_REQUIRED', 'RECOVERY_EVIDENCE_REQUIRED',
        'RECOVERY_STATE_PERSISTENCE_UNAVAILABLE', 'RECOVERY_RECONCILIATION_REQUIRED',
        'LOCALIZATION_EXHAUSTED'].filter(code => detail.includes(`[${code}]`))
    }
    assert.equal(readFileSync(join(fixture, 'parser.mjs'), 'utf8'), fixed,
      JSON.stringify({ status: repaired.terminal.status, calls: repaired.calls,
        tools: repaired.terminal.toolCalls?.map((call) => ({
          tool: call.tool, exitCode: call.exit_code, diagnosticCodes: diagnosticCodes(call),
        })) }))
    const verifiers = fixing.getParityRuntime().eventLog.events.filter((event) =>
      event.kind === 'tool_result' && ['run_command', 'test_run'].includes(event.tool_name))
    assert.deepEqual(verifiers.map((call) => call.exit_code), [1, 0], `real red then green verifier exits: ${JSON.stringify(verifiers)}`)
    assert.ok(fixing.getWriteCount() > 0)
    assert.equal(fixing.lastVerifierReceipt?.exit_code, 0)
    assert.equal(fixing.lastVerifierReceipt?.tests_total, 4)
    assert.equal(fixing.lastVerifierReceipt?.tests_skipped, 0)
    assert.equal(repaired.terminal.status, 'completed', JSON.stringify({ terminal: repaired.terminal,
      events: repaired.events.filter((event) => !['answer_chunk', 'tool_start', 'tool_complete', 'tool_failed', 'failed'].includes(event.type)),
      receipt: fixing.lastVerifierReceipt }))
    assert.equal(repaired.terminal.outcome, 'UNVERIFIED_PATCH',
      'the passing command does not certify the retained broader investigation and repair goal')
    const repairDecision = [...repaired.durable].reverse().find(event => event.kind === 'completion_decision')
    assert.ok(repairDecision?.acceptance_evidence?.some(item =>
      item.description === implicitFixTask && item.status !== 'satisfied'),
    'the opening repair goal remains explicit and unproved rather than disappearing behind the check')
    assert.ok(repairDecision.acceptance_evidence.some(item =>
      item.description === '`npm test` passes.' && item.status === 'satisfied'),
    'the executed named check retains its affirmative current evidence')
    assert.notEqual(repairDecision.reason_code, 'verification_failed',
      'a green command remains a successful command even when broader behavior is unproved')

    const cancelledEngine = create(explicitFixTask)
    const cancelled = await drive(cancelledEngine, explicitFixTask, [read('cancel-read'),
      replace('cancel-write', 'a + b', 'a - b'), verify('cancel-red'), (messages) => {
        assert.match(workingState(messages), /^  recovery_gate: evidence_required$/m,
          'A failed verifier after a mutation must still require recovery')
        return read('cancel-late')
      }],
    (event, index) => { if (index === 3 && event.type === 'tool_use') cancelledEngine.cancel() })
    assert.equal(cancelled.terminal.type, 'cancelled')
    assert.equal(cancelledEngine.lastVerifierReceipt?.exit_code, 1)
    assert.ok(cancelledEngine.getWriteCount() > 0)
    const freshTask = 'Inventory the parser file. Do not edit files.'
    const fresh = await drive(cancelledEngine, freshTask, [read('fresh-read'), answer('Parser inventory complete.')])
    assert.equal(fresh.terminal.status, 'completed')
    assert.equal(fresh.terminal.outcome, 'NO_CHANGE_REQUIRED')
    assert.equal(cancelledEngine.getWriteCount(), 0)
    assert.equal(cancelledEngine.lastVerifierReceipt, null)
    assert.equal(cancelledEngine.getTurnRuntimeSnapshot().continuedTask, false)

    // Close the producer and resume through the ordinary UI seam. Historical
    // terminal evidence stays historical; a new read-only task gains no verifier.
    const sessionId = cancelledEngine.getParityRuntime().eventLog.thread_id
    let seededProfile = 'host_native'
    try {
      if (process.env['BABEL_EXECUTION_PROFILE']) seededProfile = resolveExecutionProfile(process.env['BABEL_EXECUTION_PROFILE']).name
    } catch { /* an invalid ambient value is not a usable seed; keep the ordinary default */ }
    persistRequiredExecutionPolicyRecord(chatSessionDir(sessionId), { profile: seededProfile, source: 'explicit' })
    await persistTranscriptToDisk(chatSessionDir(sessionId), [...cancelledEngine.getConversation()])
    cancelledEngine.closeAdmissionStore()
    const ctx = { state: { model: 'deepseek-v4-flash' }, turns: [], turnCounter: 0,
      chatEngine: undefined, saveSessionState: () => undefined,
      resolveCurrentTarget: () => ({ targetRoot: fixture, workspaceRoot: null,
        project: null, source: 'cwd', cwd: fixture }) }
    const resumed = await resumeChatSession(ctx, sessionId)
    assert.equal(resumed.ok, true, resumed.message)
    assert.equal(resumed.degraded, undefined, 'physical repository identity survives resume')
    assert.ok(ctx.chatEngine)
    engines.push(ctx.chatEngine)
    const resumedTask = 'Explain the parser file. Do not modify files.'
    const afterResume = await drive(ctx.chatEngine, resumedTask, [read('resume-read'), answer('The parser still subtracts.')])
    assert.equal(afterResume.terminal.status, 'completed')
    assert.equal(afterResume.terminal.outcome, 'NO_CHANGE_REQUIRED')
    assert.equal(ctx.chatEngine.lastVerifierReceipt, null)
    assert.equal(readFileSync(join(fixture, 'parser.mjs'), 'utf8'), buggy)

    // BL-14: a newer turn that durably started but never settled must resume as
    // not-verified, never as completion inferred from older assistant prose.
    // Simulate a crash before terminal settlement by removing the trailing
    // turn_ended of the most recent engine turn from both journals.
    ctx.chatEngine.closeAdmissionStore()
    const resumeDir = chatSessionDir(sessionId)
    const interruptedThread = loadThreadEventLogFromDir(resumeDir)
    const interruptedTurn = [...interruptedThread.events].reverse()
      .find((event) => event.kind === 'turn_started')?.turn_id
    assert.ok(interruptedTurn, 'fixture has a latest started turn')
    assert.equal(interruptedThread.events.at(-1)?.kind, 'turn_ended')
    assert.equal(interruptedThread.events.at(-1)?.turn_id, interruptedTurn)
    interruptedThread.events.pop()
    interruptedThread.nextSeq = interruptedThread.events.length
    await persistThreadEventLog(resumeDir, interruptedThread)
    const interruptedSession = inspectSessionEventLogFromDir(resumeDir, sessionId)
    assert.equal(interruptedSession.kind, 'valid')
    const sessionEnd = interruptedSession.log.events
      .findLastIndex((event) => event.kind === 'turn_ended' && event.turn_id === interruptedTurn)
    assert.ok(sessionEnd >= 0, 'fixture has a terminal record for the latest turn')
    // Session events have no item ids; renumbering after removing the terminal
    // and its trailing telemetry keeps the log contiguous.
    interruptedSession.log.events = interruptedSession.log.events.slice(0, sessionEnd)
    interruptedSession.log.events.forEach((event, index) => { event.seq = index })
    interruptedSession.log.nextSeq = interruptedSession.log.events.length
    interruptedSession.log.flushedThroughSeq = interruptedSession.log.events.length - 1
    rewriteSessionEventLog(resumeDir, interruptedSession.log)
    const interruptedTruth = readDurableTerminalTruth(resumeDir, sessionId)
    assert.equal(interruptedTruth.finished, false)
    assert.equal(interruptedTruth.turn_state, 'active')
    assert.equal(interruptedTruth.turn_id, interruptedTurn)
    const interruptedCtx = { state: { model: 'deepseek-v4-flash' }, turns: [], turnCounter: 0,
      chatEngine: undefined, saveSessionState: () => undefined,
      resolveCurrentTarget: () => ({ targetRoot: fixture, workspaceRoot: null,
        project: null, source: 'cwd', cwd: fixture }) }
    const interruptedResume = await resumeChatSession(interruptedCtx, sessionId)
    assert.equal(interruptedResume.ok, true, interruptedResume.message)
    engines.push(interruptedCtx.chatEngine)
    assert.equal(interruptedCtx.lastAssistantStatus, 'not_verified')
    assert.equal(interruptedCtx.state.lastRunUserStatus, 'not_verified')
    assert.notEqual(interruptedCtx.lastAssistantStatus, 'complete')

    const evidence = (result) => ({ status: result.terminal.status ?? result.terminal.type,
      outcome: result.terminal.outcome ?? null, providerCalls: result.calls,
      durableEvents: result.durable.length })
    return { fixtureRoot: fixtureOwner, execution: 'explicit dev_local fixture lease; actual local npm test; HTTP blocked by caller',
      inspect: evidence(inspected), denied: evidence(denied),
      implicitRepair: evidence(implicitRepair), repair: evidence(repaired),
      verifierExitCodes: verifiers.map((call) => call.exit_code), cancel: evidence(cancelled),
      freshTask: evidence(fresh), resume: evidence(afterResume),
      interruptedResume: { finished: interruptedTruth.finished,
        turnState: interruptedTruth.turn_state, status: interruptedCtx.lastAssistantStatus } }
  } finally {
    for (const engine of engines) engine.closeAdmissionStore()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}
