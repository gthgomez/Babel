import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { withExecutionPolicyChoice } from '../config/executionPolicySelection.js'
import { SafeExecutor } from '../sandbox.js'
import { projectLiveSession } from './liveSession.js'
import { settleChatVerifierResult } from './chatVerifierSettlement.js'
import { resolveLiveSessionAuthority } from './liveSessionBridge.js'
import { createSessionEventLog, parseSessionEventLog, recordToolProposed, recordToolStarted, recordToolTerminal, serializeSessionEventLog } from './sessionEvents.js'
import { restoreFailedVerifierHistory } from './codingLoop/failedVerifierExecution.js'
import { ingestVerifierResult } from './codingLoop/chatBindings.js'
import { applyWorkingStateEvent, createWorkingState, type RecoveryCandidateBinding, type WorkingState } from './codingLoop/workingState.js'

const BINDING: RecoveryCandidateBinding = {
  schemaVersion: 2, taskId: 'task', contractHash: 'contract', sessionId: 'session',
  repositoryIdentity: 'repository', workspaceRevision: 'baseline', executionContextHash: 'context',
}

function red(state: WorkingState, binding = BINDING) {
  return ingestVerifierResult({ state, tool: 'test_run', target: 'npm test', exitCode: 1,
    stdout: 'FAIL tests failed: parser adds values', stderr: '', summary: 'parser assertion failed',
    recoveryBinding: binding })
}

test('a pre-edit red baseline remains evidence without imposing repair escalation', () => {
  const initial = applyWorkingStateEvent(createWorkingState('Fix the parser.'), {
    type: 'add_evidence', evidence: 'read_file:parser.mjs', file: 'parser.mjs',
  })
  const baseline = red(initial)
  assert.equal(baseline.lastVerifierFailed, true)
  assert.ok(baseline.state.baselineFailureSignature)
  assert.equal(baseline.state.lastVerifier?.exitCode, 1)
  assert.equal(baseline.state.recoveryGate, undefined)
  assert.equal(baseline.state.localization, undefined)
  assert.equal(red(baseline.state).state.recoveryGate, undefined, 'repeating a baseline does not invent a repair attempt')
})

test('an unsuccessful first repair escalates even when the failure matches the baseline', () => {
  const baseline = red(createWorkingState('Fix the parser.'))
  const changed = applyWorkingStateEvent(baseline.state, {
    type: 'mutation', path: 'parser.mjs', fingerprint: 'unsuccessful-first-repair',
  })
  const candidate = { ...BINDING, workspaceRevision: 'first-repair' }
  const failedRepair = red(changed, candidate)
  assert.equal(failedRepair.state.failureSurface?.kind, 'BASELINE_FAILURE')
  assert.equal(failedRepair.state.failureSurface?.causality, 'pre_existing')
  assert.equal(failedRepair.state.recoveryGate?.satisfied, false)
  assert.deepEqual(failedRepair.state.recoveryGate?.binding, candidate)
  assert.equal(failedRepair.state.recoveryGate?.mutationFingerprint, 'unsuccessful-first-repair')
})

test('an existing recovery gate is not discarded merely because restored mutation history is absent', () => {
  const unknown = applyWorkingStateEvent(createWorkingState('Continue the repair.'), {
    type: 'recovery_gate', failureSignature: 'resumed-unbound-red-verifier', requiredEvidence: 'rerun verifier',
  })
  const observed = red(unknown)
  assert.equal(observed.state.recoveryGate?.satisfied, false)
  assert.deepEqual(observed.state.recoveryGate?.binding, BINDING)
})

for (const [name, testCounts] of [
  ['zero tests', { tests_total: 0, tests_skipped: 0 }],
  ['all skipped', { tests_total: 2, tests_skipped: 2 }],
  ['all TODO', { tests_total: 2, tests_skipped: 0, tests_passed: 0, tests_failed: 0 }],
] as const) test(`structured ${name} cannot clear a failed-repair recovery gate`, () => {
  const failed = red(applyWorkingStateEvent(createWorkingState('Fix the parser.'), {
    type: 'mutation', path: 'parser.mjs',
  })).state
  const result = ingestVerifierResult({ state: failed, tool: 'test_run', target: 'npm test', exitCode: 0,
    stdout: '', stderr: '', summary: 'runner exited zero', testCounts })
  assert.equal(result.lastVerifierFailed, true)
  assert.equal(result.state.recoveryGate?.failureSignature, failed.recoveryGate?.failureSignature)
  assert.equal(result.state.failureSurface?.errorSignature, failed.failureSurface?.errorSignature)
})

test('passing tests, count-free type checks and legacy unknown counts retain their recovery behavior', () => {
  for (const { target, testCounts } of [
    { target: 'npm run typecheck', testCounts: undefined },
    { target: 'npm test', testCounts: undefined }, // Compatibility: unknown counts do not establish zero passes.
    { target: 'npm test', testCounts: { tests_total: 2, tests_skipped: 0, tests_passed: 2, tests_failed: 0 } },
  ]) {
    const failed = ingestVerifierResult({ state: applyWorkingStateEvent(createWorkingState('Fix the parser.'), {
      type: 'mutation', path: 'parser.mjs',
    }), tool: 'test_run', target, exitCode: 1, stdout: 'FAIL tests failed', stderr: '', summary: 'red', recoveryBinding: BINDING }).state
    const result = ingestVerifierResult({ state: failed, tool: 'test_run', target, exitCode: 0,
      stdout: '', stderr: '', summary: 'green', ...(testCounts ? { testCounts } : {}) })
    assert.equal(result.lastVerifierFailed, false)
    assert.equal(result.state.recoveryGate, undefined)
  }
})

test('settlement forwards native no-pass counts and does not charge the initial baseline as a repair failure', async t => {
  const projectRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'babel-baseline-settlement-')))
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  writeFileSync(join(projectRoot, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test fixture.test.mjs' } }))
  writeFileSync(join(projectRoot, 'fixture.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; test('red', () => assert.equal(1, 2));\n")
  for (const args of [['init', '-q'], ['add', 'package.json', 'fixture.test.mjs'],
    ['-c', 'user.name=Babel fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture']]) {
    execFileSync('git', args, { cwd: projectRoot, windowsHide: true })
  }
  const authority = resolveLiveSessionAuthority({ mode: 'chat', projectRoot, task: 'Fix the failing behavior.' })
  const sessionEvents = createSessionEventLog('baseline-settlement')
  const owner = { workspaceRoot: projectRoot, taskId: authority.taskContract.task_id,
    contractHash: authority.taskContract.contract_hash, sessionId: sessionEvents.session_id }
  const candidate = { ...BINDING, taskId: owner.taskId, contractHash: owner.contractHash, sessionId: owner.sessionId }
  let repairCharges = 0
  const host = {
    options: { projectRoot }, _streamNativeToolCallIds: [], _turnIndex: 0,
    parity: { turnId: 'turn', sessionEvents, liveAuthority: authority }, isSubmissionCurrent: () => true,
    workingState: createWorkingState('Fix the failing behavior.'), persistRecoveryWorkingState: () => undefined,
    recoveredTaskMutationPaths: () => [], executedVerifierLedger: [], verifierReceiptCache: new Map(),
    writeCount: 0, platformUnusableVerifiers: new Set<string>(),
    lastVerifierReceipt: null as Awaited<ReturnType<typeof import('./chatEngineVerifierAdapter.js').captureAndRecordVerifierReceipt>>,
    lastVerifierFailed: false, consumeFailureBudget: () => { repairCharges += 1 },
    currentRecoveryBinding: () => candidate, settleStaleActionResult: () => { throw new Error('unexpected stale settlement') },
  }
  let index = 0
  const run = async (canBind = true) => {
    const toolCallId = `verify-${index++}`
    recordToolProposed(sessionEvents, { turn_id: 'turn', tool_call_id: toolCallId, tool_name: 'test_run', target_summary: 'npm test' })
    recordToolStarted(sessionEvents, { turn_id: 'turn', tool_call_id: toolCallId, tool_name: 'test_run', target_summary: 'npm test' })
    const result = await withExecutionPolicyChoice({ profile: 'host_native', source: 'persisted', expectedBoundary: 'host' },
      () => new SafeExecutor(projectRoot).shellExecAsync('npm test', '.', 20_000, 'test_run'))
    assert.equal(result.process_started, true)
    assert.equal(result.process_termination, 'exited')
    if (!canBind) writeFileSync(join(projectRoot, 'oversized.bin'), Buffer.alloc(1_000_001))
    await settleChatVerifierResult({ host: host as never, action: { type: 'test_run', command: 'npm test' }, result,
      target: 'npm test', tool: 'test_run', meta: { index, idempotencyKey: toolCallId }, ownerGeneration: 0,
      confirmedShellMutation: false, obsParts: [], verifierOwner: owner,
      foregroundDispatch: { owner, candidate, identity: { cwd: projectRoot, envKey: 'fixture-env' } } })
    const attempt = sessionEvents.events.at(-1)
    assert.ok(attempt?.kind === 'verifier_attempt')
    assert.equal(attempt.authoritative, canBind)
    assert.equal(Boolean(attempt.receipt), canBind)
    recordToolTerminal(sessionEvents, { turn_id: 'turn', tool_call_id: toolCallId, tool_name: 'test_run',
      exit_code: result.exit_code, failed: result.exit_code !== 0 })
    if (result.exit_code !== 0) {
      assert.ok(attempt.failed_execution)
      assert.equal(attempt.failed_execution.order.seq, attempt.seq)
      assert.equal(host.workingState.settledFailedVerifier?.toolCallId, toolCallId)
      const restored = parseSessionEventLog(serializeSessionEventLog(sessionEvents))
      assert.deepEqual(restoreFailedVerifierHistory(restored, owner).history, [attempt.failed_execution])
    }
    assert.equal(projectLiveSession({ sessionLog: sessionEvents }).verifier.attempts, index,
      'one physical verifier invocation yields one attempt even when it also supplies failure history')
  }
  await run()
  assert.equal(host.lastVerifierReceipt?.exit_code, 1)
  assert.equal(repairCharges, 0, 'the first baseline is evidence of the defect, not a failed implementation attempt')
  assert.equal(host.workingState.recoveryGate, undefined)
  host.workingState = red(applyWorkingStateEvent(host.workingState, { type: 'mutation', path: 'implementation.mjs' })).state
  assert.ok(host.workingState.recoveryGate)
  for (const spec of ["test.todo('pending')", "test('skipped', { skip: true }, () => {})", "describe('empty suite', () => {})"]) {
    writeFileSync(join(projectRoot, 'fixture.test.mjs'), `import { test, describe } from 'node:test'; ${spec};\n`)
    await run()
    assert.equal(host.lastVerifierReceipt?.exit_code, 0)
    assert.equal(host.lastVerifierReceipt?.tests_passed, 0)
    assert.equal(host.lastVerifierFailed, true, spec)
    assert.ok(host.workingState.recoveryGate, spec)
  }
  writeFileSync(join(projectRoot, 'fixture.test.mjs'), "import test from 'node:test'; test('red', () => { throw new Error('red') });\n")
  await run(false)
  assert.equal(host.workingState.recoveryGate?.failureSignature, 'unbound-red-verifier')
})
