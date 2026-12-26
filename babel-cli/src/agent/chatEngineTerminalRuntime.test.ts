import { createHash } from "node:crypto"
import type { BoundChatVerifierReceipt } from '../evidence/chatRevisionBinding.js'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { resolveChatEngineLimits } from '../config/chatEngineLimits.js'
import { BlockedAttemptLedger } from './blockedAttemptLedger.js'
import { ObservationTailBuffer } from './observationTails.js'
import { PolicyEventLog } from './policyEventLog.js'
import { createSessionEventLog, recordToolProposed, recordToolStarted, recordToolTerminal } from './sessionEvents.js'
import { TurnRoutingReceiptLog } from './turnRoutingReceipt.js'
import { ChatTurnTelemetryCollector } from './chatTurnTelemetry.js'
import { buildTaskContractV1, freezeTaskContract } from './taskContract.js'
import { createCriterionCompletionServiceV1 } from '../authority/criterionCompletion.js'
import { chatFinalRevisionRequiredForChat } from '../authority/finalRevision.js'
import { createExecutorKernel } from '../executor/kernel.js'
import {
  cancelChatStream,
  assembleChatResult,
  completeChatStream,
  failChatStream,
  normalizeInspectedNoChange,
  type ChatTerminalInput,
} from './chatEngineTerminalRuntime.js'

function terminalInput(t: TestContext): ChatTerminalInput {
  const runDir = mkdtempSync(join(tmpdir(), 'babel-terminal-owner-'))
  t.after(() => rmSync(runDir, { recursive: true, force: true }))
  const policyEventLog = new PolicyEventLog()
  const snapshot: ChatTerminalInput['snapshot'] = {
    context: {
      options: { task: 'inspect source', projectRoot: runDir },
      executionProfile: 'chat',
      taskClass: 'default',
      engineRunId: 'fixture',
      engineRunDir: runDir,
      turnIndex: 1,
      turnId: 'turn-1',
      taskContract: undefined,
    },
    outcome: {
      hasMutation: false,
      readOnly: true,
      budgetExceeded: false,
      terminatingLimiter: null,
      terminalLimiterReason: null,
      lastVerifierReceipt: null,
      gatePolicy: 'required',
      lastCriticReceipt: null,
      verifierTampered: false,
      writeCount: 0,
    },
    presentation: {
      conversation: [],
      cachedSystemPromptNative: null,
      playbookId: null,
      dedupeHitCount: 0,
      lastRequestPromptTokens: 10,
      lastRequestCompletionTokens: 2,
      lastRequestModelId: 'fixture',
      currentTurnTelemetry: null,
      lastTurnTelemetry: null,
    },
    evidence: {
      sessionEvents: createSessionEventLog('fixture'),
      policyEventLog,
      observability: {
        toolCallLog: [],
        engineRunDir: runDir,
        policyEventLog,
        routingReceiptLog: new TurnRoutingReceiptLog(),
        observationTails: new ObservationTailBuffer(),
        blockedAttemptLedger: new BlockedAttemptLedger(),
        logIndexToTurn: new Map(),
        turnIndex: 1,
        turnToolCallLogStart: 0,
        lastPhase: 'investigate',
      },
    },
    allowance: {
      limits: resolveChatEngineLimits(),
      postWriteRepairWallCapMs: null,
      criticRepairCostCapUsd: null,
      taskCostBaselineUsd: 0,
    },
  }
  return {
    snapshot,
    effects: {
      decideCompletion: (requested) => ({
        requestedOutcome: requested,
        finalOutcome: requested,
        allowed: true,
        reason: 'fixture gate',
        evidenceRefs: [],
        policyVersion: 'fixture',
      }),
      settleActiveExecution: () => {},
      finalizeTurn: () => ({ committed: true }),
      storeTelemetry: (record) => {
        snapshot.presentation.lastTurnTelemetry = record
      },
      setLimiter: () => {},
      setBudgetExceeded: () => {},
      isSubmissionCurrent: () => true,
      currentTaskCostUsd: () => 0,
      persistTaskCostBaseline: () => {},
    },
  }
}

test('named inspection requires observations of every requested file', t => {
  const input = terminalInput(t)
  input.snapshot.context.options.task = 'Check sales.xlsx and explain its totals.'
  const log = input.snapshot.evidence.observability.toolCallLog
  assert.equal(normalizeInspectedNoChange(input.snapshot, 'NO_CHANGE_REQUIRED'), 'UNVERIFIED_PATCH')
  log.push({ tool: 'read_file', target: 'README.md', index: 0, detail: 'read', exit_code: 0 })
  assert.equal(normalizeInspectedNoChange(input.snapshot, 'NO_CHANGE_REQUIRED'), 'UNVERIFIED_PATCH')
  log.push({ tool: 'read_file', target: 'sales.xlsx', index: 1, detail: 'Workbook preview unavailable', exit_code: 1, error: 'unsupported' })
  assert.equal(normalizeInspectedNoChange(input.snapshot, 'NO_CHANGE_REQUIRED'), 'UNVERIFIED_PATCH')
  input.snapshot.context.options.task = 'Explain src/math.ts and src/parser.ts.'
  log.push({ tool: 'read_range', target: 'src/math.ts', index: 2, detail: 'source', exit_code: 0 })
  assert.equal(normalizeInspectedNoChange(input.snapshot, 'NO_CHANGE_REQUIRED'), 'UNVERIFIED_PATCH')
  log.push({ tool: 'read_file', target: join(input.snapshot.context.options.projectRoot!, 'src/parser.ts'), index: 3, detail: 'source', exit_code: 0 })
  assert.equal(normalizeInspectedNoChange(input.snapshot, 'NO_CHANGE_REQUIRED'), 'NO_CHANGE_REQUIRED')
  input.snapshot.context.options.task = 'Explain what we discussed.'
  log.length = 0
  assert.equal(normalizeInspectedNoChange(input.snapshot, 'NO_CHANGE_REQUIRED'), 'NO_CHANGE_REQUIRED')
})

for (const surface of ['stream', 'callback'] as const) {
  test(`behavioral verification cannot finish from inspection alone through ${surface}`, t => {
    const input = terminalInput(t)
    input.snapshot.context.options.task = 'Verify that the formatter satisfies its behavioral requirements. Keep a correct implementation unchanged.'
    input.snapshot.context.acceptedOperation = 'READ_ONLY'
    input.snapshot.evidence.observability.toolCallLog.push({
      index: 0, tool: 'read_file', target: 'formatter.js', detail: 'Read source.', exit_code: 0,
    })
    const result = surface === 'stream'
      ? completeChatStream(input, 'The implementation looks correct.')
      : assembleChatResult(input, 'completed', {}, 'The implementation looks correct.')
    assert.ok('outcome' in result && 'answer' in result)
    assert.equal(result.outcome, 'UNVERIFIED_PATCH')
    assert.match(result.answer, /Requested verification remains unconfirmed/)
  })
}

test('an execution prohibition does not erase an affirmative verification obligation', t => {
  const input = terminalInput(t)
  input.snapshot.context.options.task = 'Verify that the formatter behaves correctly. Do not run commands.'
  input.snapshot.context.acceptedOperation = 'READ_ONLY'
  assert.equal(normalizeInspectedNoChange(input.snapshot, 'NO_CHANGE_REQUIRED'), 'UNVERIFIED_PATCH')
})

test('generic verification rejects empty, skipped, stale and owner-excluded checks', async t => {
  const { captureChatVerifierReceipt } = await import('./chatEngineVerifierAdapter.js')
  for (const variant of ['no passing tests', 'all skipped', 'owner excluded', 'stale'] as const) {
    await t.test(variant, async nested => {
      const input = terminalInput(nested)
      const projectRoot = input.snapshot.context.options.projectRoot!
      writeFileSync(join(projectRoot, 'formatter.js'), 'export const format = value => value;\n')
      input.snapshot.context.options.task = 'Verify that the formatter behaves correctly.'
      input.snapshot.context.acceptedOperation = 'READ_ONLY'
      const receipt = await captureChatVerifierReceipt({
        projectRoot, command: 'node --test formatter.test.mjs', exitCode: 0,
        summary: 'Synthetic receipt fixture', mutationPaths: ['formatter.js'],
        stdout: '# tests 1\n# pass 1\n# fail 0\n# skipped 0\n# todo 0\n',
      })
      assert.ok(receipt)
      input.snapshot.outcome.lastVerifierReceipt = receipt
      input.snapshot.outcome.currentCheckReceipts = () => variant === 'owner excluded' ? [] : [receipt]
      if (variant === 'no passing tests') { receipt.tests_total = 0; receipt.tests_passed = 0 }
      if (variant === 'all skipped') { receipt.tests_skipped = 1; receipt.tests_passed = 0 }
      if (variant === 'stale') writeFileSync(join(projectRoot, 'formatter.js'), 'export const format = () => null;\n')
      assert.equal(normalizeInspectedNoChange(input.snapshot, 'NO_CHANGE_REQUIRED'), 'UNVERIFIED_PATCH')
    })
  }
})

test('an unrelated green cannot discharge broad no-change behavioral acceptance', async t => {
  const input = terminalInput(t)
  const projectRoot = input.snapshot.context.options.projectRoot!
  const task = 'Verify that the formatter satisfies its behavioral requirements.'
  writeFileSync(join(projectRoot, 'formatter.js'), 'export const format = value => value;\n')
  input.snapshot.context.options.task = task
  input.snapshot.context.acceptedOperation = 'READ_ONLY'
  const { captureChatVerifierReceipt } = await import('./chatEngineVerifierAdapter.js')
  const receipt = await captureChatVerifierReceipt({
    projectRoot, command: 'node --test unrelated.test.mjs', exitCode: 0,
    summary: 'Synthetic unrelated green', mutationPaths: ['formatter.js'],
    stdout: '# tests 1\n# pass 1\n# fail 0\n# skipped 0\n# todo 0\n',
  })
  assert.ok(receipt)
  input.snapshot.outcome.lastVerifierReceipt = receipt
  input.snapshot.outcome.currentCheckReceipts = () => [receipt]
  const contract = freezeTaskContract(buildTaskContractV1({
    mode: 'chat', user_request: task,
    acceptance: [{ id: 'behavior', description: 'Formatter behavior satisfies its requirements.', type: 'custom',
      required: true, verification_strategy: 'A behavior-specific check.',
      verification: { kind: 'custom', verifier_id: 'fixture:formatter-behavior' } }],
  }))
  input.snapshot.context.taskContract = contract
  const service = createCriterionCompletionServiceV1(() => ({ contract, runId: 'fixture', projectRoot }))
  const kernel = createExecutorKernel('chat')
  input.effects.decideCompletion = (requestedOutcome, hasMutation, finalRevision, requireNoChangeAcceptance) => {
    assert.equal(requireNoChangeAcceptance, true)
    return kernel.completion.decide({
      mode: 'chat', requestedOutcome, hasWrite: hasMutation, verificationPolicy: 'none',
      toolCallLog: [], proof: { compliant: false }, acceptance: service.currentRequest(),
      requireNoChangeAcceptance, ...(finalRevision ? { finalRevision } : {}),
    })
  }
  const result = completeChatStream(input, 'The formatter is correct.')
  assert.ok(result.type === 'done')
  assert.equal(result.outcome, 'UNVERIFIED_PATCH')
})

test('stream and callback expose the same deduplicated action count', t => {
  const input = terminalInput(t)
  input.snapshot.presentation.dedupeHitCount = 8
  const stream = completeChatStream(input, 'Observation summary.')
  assert.equal(stream.type === 'done' && stream.dedupeHitCount, 8)
  assert.equal(assembleChatResult(input, 'completed', {}, 'Observation summary.').dedupeHitCount, 8)
})

test('an implementation narrowed to read-only cannot declare no-change success without acceptance evidence', t => {
  const input = terminalInput(t)
  input.snapshot.context.options.task = 'Make the formatter emit accessible markup.'
  input.snapshot.outcome.readOnly = true
  input.snapshot.outcome.hasMutation = false
  input.snapshot.outcome.lastVerifierReceipt = null
  const event = completeChatStream(input, 'I will update the implementation.')
  assert.equal(existsSync(join(input.snapshot.context.engineRunDir, 'transcript.jsonl')), true)
  assert.equal(event.type, 'done')
  if (event.type === 'done') assert.equal(event.outcome, 'AGENT_FAILURE')
})

for (const task of [
  'Finish European invoice support.',
  'Wire up the star action through the UI, API and persistence layer.',
  'A zero quantity is being billed. Fix the regression without changing other invoices.',
  'Fix the addition bug without changing the API.',
]) test(`inspection does not complete a repair under read-only authority: ${task}`, t => {
  for (const surface of ['stream', 'callback']) {
    const input = terminalInput(t)
    input.snapshot.context.options.task = task
    input.snapshot.context.acceptedOperation = 'READ_ONLY'
    input.snapshot.evidence.observability.toolCallLog.push({
      index: 0, tool: 'read_file', target: 'README.md', detail: 'Inspected the documentation.', exit_code: 0,
    })
    const answer = 'No changes needed.'
    input.snapshot.presentation.conversation.push({ role: 'assistant', content: answer })
    let saved: unknown
    input.effects.finalizeTurn = (_outcome, _status, _reason, response) => {
      saved = response
      return { committed: true }
    }
    const result = surface === 'stream'
      ? completeChatStream(input, answer)
      : assembleChatResult(input, 'completed', {}, answer)
    assert.ok('outcome' in result && 'answer' in result)
    assert.equal(result.outcome, 'UNVERIFIED_PATCH')
    assert.match(result.answer, /^Completion status: UNVERIFIED_PATCH\./)
    assert.match(result.answer, /no workspace edits/i)
    assert.match(result.answer, /Unverified model response:[\s\S]*No changes needed\./)
    assert.deepEqual(saved, { kind: 'answer', content: result.answer })
    assert.equal(input.snapshot.presentation.conversation.at(-1)?.content, result.answer)
  }
})

test('a failed no-change assessment reports the unmet criterion ahead of the model claim', t => {
  const input = terminalInput(t)
  input.snapshot.context.options.task = 'Fix the addition bug and run npm test.'
  input.snapshot.context.acceptedOperation = 'MUTATING'
  input.snapshot.outcome.readOnly = false
  input.effects.decideCompletion = requestedOutcome => ({
    requestedOutcome, finalOutcome: 'UNVERIFIED_PATCH', allowed: false,
    reason: 'no_change_rejected:acceptance_partial', evidenceRefs: [], policyVersion: 'fixture',
    acceptanceEvidence: [{
      requirement_id: 'sum', description: 'Compute the correct sum.', required: true,
      status: 'missing', evidence_refs: [], proof_plan: 'propose_focused_check',
    }],
    selectedVerifierReceipts: [{
      command: 'npm test', exit_code: 0, authority: true, stale: false, summary: 'OK',
      tests_total: 1, tests_skipped: 0, tests_passed: 1, tests_failed: 0,
    }],
  })
  const result = completeChatStream(input, 'No changes needed.')
  assert.ok(result.type === 'done')
  assert.equal(result.outcome, 'UNVERIFIED_PATCH')
  assert.equal(result.focusedVerificationNeeded, true)
  assert.match(result.answer, /no workspace edits/i)
  assert.match(result.answer, /1 passed and 0 skipped/)
  assert.match(result.answer, /could not establish.*requested behavior/i)
  assert.match(result.answer, /Compute the correct sum\.[\s\S]*Unverified model response:/)
  assert.doesNotMatch(result.answer, /current changes/)
})

test('terminal stream reports only a settled foreground effect in the current turn', async t => {
  const commandDigest = 'a'.repeat(64)
  const receipt = {
    contract_hash: 'contract', task_id: 'task', criterion_id: 'requested-execution',
    command_digest: commandDigest, argv: ['python3', 'export.py'], cwd: '.' as const,
    operation_id: 'operation', policy_decision_id: 'decision', input_hashes: {},
    pre_revision: 'before', post_revision: 'after', stdout_digest: 'b'.repeat(64),
  }
  const settled = {
    turn_id: 'turn-1', tool_call_id: 'call', tool_name: 'run_command', exit_code: 0,
    command_digest: commandDigest, foreground_effect: receipt,
  }
  for (const [name, changes] of [
    ['settled', {}],
    ['missing receipt', { foreground_effect: undefined }],
    ['failed process', { exit_code: 1 }],
    ['pre-dispatch denial', { cancelled: true, preDispatchNoEffect: true as const, recovery_state: 'TOOL_NOT_STARTED' as const }],
    ['other turn', { turn_id: 'turn-0' }],
    ['other tool', { tool_name: 'test_run' }],
    ['different command', { command_digest: 'c'.repeat(64) }],
  ] as const) {
    await t.test(name, nested => {
      const input = terminalInput(nested)
      const { foreground_effect, ...effect } = { ...settled, ...changes }
      const log = input.snapshot.evidence.sessionEvents
      recordToolProposed(log, effect)
      if (!('cancelled' in effect)) recordToolStarted(log, effect)
      recordToolTerminal(log, { ...effect, ...(foreground_effect ? { foreground_effect } : {}) })
      const event = completeChatStream(input, 'Task report')
      assert.ok(event.type === 'done')
      assert.equal(event.foregroundExecutionObserved, name === 'settled' ? true : undefined)
      assert.equal(event.verifierReceipt, null)
      assert.notEqual(event.outcome, 'VERIFIED_COMPLETE')
    })
  }
})

test('an accounting stop is not projected as measured budget exhaustion', t => {
  const input = terminalInput(t)
  input.snapshot.outcome.budgetExceeded = true
  input.snapshot.outcome.terminatingLimiter = 'child_exhaustion'
  input.snapshot.outcome.terminalLimiterReason = 'COST_ACCOUNTING_INCOMPLETE: unresolved charge'
  const event = completeChatStream(input, 'Spending stopped until accounting is reconciled.')
  assert.equal(event.type, 'done')
  if (event.type === 'done') {
    assert.equal(event.outcome, 'INFRA_FAILURE')
    assert.equal(event.reason_code, 'cost_accounting_incomplete')
    assert.equal(event.status, 'failed')
  }
})

test('keeps a read-only hard-cap outcome coherent with its structured budget reason', (t) => {
  const input = terminalInput(t)
  input.snapshot.outcome.terminatingLimiter = 'turns'
  const event = completeChatStream(input, 'Inspection stopped at the limit')
  assert.ok(event.type === 'done')
  assert.equal(event.outcome, 'BUDGET_EXHAUSTED')
  assert.equal(event.status, 'budget_exhausted')
  assert.equal(event.reason_code, 'budget_exhausted')
})

test('success stream downgrades when durable session flush fails at finalization', (t) => {
  const input = terminalInput(t)
  input.effects.finalizeTurn = () => ({ committed: false })
  const event = completeChatStream(input, 'would-be success answer')
  assert.equal(event.type, 'failed')
  assert.match(event.error ?? '', /session event persistence failed/)
})

test('secondary artifact failure keeps stream and callback aligned with committed terminal', (t) => {
  const input = terminalInput(t)
  input.snapshot.context.acceptedOperation = 'READ_ONLY'
  input.effects.finalizeTurn = () => ({ committed: true, secondaryArtifactFailure: true })
  const stream = completeChatStream(input, 'Here is the requested inventory.')
  assert.equal(stream.type, 'done')
  if (stream.type === 'done') {
    assert.equal(stream.status, 'completed')
    assert.equal(stream.outcome, 'NO_CHANGE_REQUIRED')
  }
  const callback = assembleChatResult(input, 'completed', {}, 'Here is the requested inventory.')
  assert.equal(callback.status, 'completed')
  assert.equal(callback.outcome, 'NO_CHANGE_REQUIRED')
})

test('terminal owner persists the exact displayed response before finalization', (t) => {
  const input = terminalInput(t)
  let response: unknown
  input.effects.finalizeTurn = (_outcome, _status, _reason, value) => {
    response = value
    return { committed: true }
  }
  completeChatStream(input, 'Controller-selected visible response')
  assert.deepEqual(response, {kind:'answer',content:'Controller-selected visible response'})
  failChatStream(input, 'Safe typed transport error')
  assert.deepEqual(response, {kind:'error',content:'Safe typed transport error'})
})

test('standalone required check failure is the same in stream, callback, and archive', t => {
  const modelAnswer = 'All tests passed.'
  for (const surface of ['stream', 'callback']) {
    const input = terminalInput(t)
    input.snapshot.context.options.task = 'Run npm test and report its result. Do not modify any files.'
    input.effects.decideCompletion = requestedOutcome => ({
      requestedOutcome,
      finalOutcome: 'AGENT_FAILURE',
      allowed: false,
      reason: 'no_change_rejected:required_check_red',
      evidenceRefs: [],
      policyVersion: 'fixture',
      requiredVerifierFailure: { command: 'npm test', exitCode: 1 },
    })
    let response: unknown
    input.effects.finalizeTurn = (_outcome, _status, _reason, terminalResponse) => {
      response = terminalResponse
      return { committed: true }
    }
    const result = surface === 'stream'
      ? completeChatStream(input, modelAnswer)
      : assembleChatResult(input, 'completed', {}, modelAnswer)
    assert.ok('outcome' in result)
    assert.equal(result.outcome, 'AGENT_FAILURE')
    assert.equal('reason_code' in result && result.reason_code, 'verification_failed')
    assert.ok('answer' in result)
    assert.match(result.answer ?? '', /^Required verification failed\. "npm test" exited 1\. Babel recorded no workspace edits\./)
    assert.match(result.answer ?? '', /Unverified model response:[\s\S]*All tests passed\./)
    assert.deepEqual(response, { kind: 'answer', content: result.answer })
  }
})

test('completed mutations disclose when the terminal gate did not certify the model answer', (t) => {
  const answer = 'Fixed and verified. `npm test` passed.'
  const input = terminalInput(t)
  input.snapshot.outcome.hasMutation = true
  input.snapshot.outcome.readOnly = false
  input.snapshot.outcome.lastVerifierReceipt = {
    command: 'npm test', exit_code: 0, summary: 'one test passed', stale: false,
  }
  input.snapshot.evidence.observability.toolCallLog.push({
    index: 1,
    tool: 'write_file', target: 'src/output.csv',
    mutation_paths: ['src/output.csv'], effect_status: 'confirmed_change',
  })
  input.snapshot.presentation.conversation.push({ role: 'assistant', content: answer })
  let persistedResponse: unknown
  input.effects.decideCompletion = (requestedOutcome) => ({
    requestedOutcome,
    finalOutcome: 'UNVERIFIED_PATCH',
    allowed: false,
    reason: 'completion_downgraded:acceptance_unverified',
    evidenceRefs: [],
    policyVersion: 'fixture',
  })
  input.effects.finalizeTurn = (_outcome, _status, _reason, response) => {
    persistedResponse = response
    return { committed: true }
  }

  assert.equal(existsSync(join(input.snapshot.context.engineRunDir, 'src/output.csv')), false,
    'the recorded path is not asserted to remain present as a final artifact')
  const event = completeChatStream(input, answer)
  assert.equal(event.type, 'done')
  assert.equal(event.outcome, 'UNVERIFIED_PATCH')
  if (event.type !== 'done') return
  assert.ok(event.answer.indexOf('Completion status: UNVERIFIED_PATCH.') < event.answer.indexOf('Fixed and verified.'),
    'host status must precede the model response')
  assert.match(event.answer, /Unverified model response:[\s\S]*Fixed and verified\./)
  assert.match(event.answer, /Completion status: UNVERIFIED_PATCH/)
  assert.match(event.answer, /required task-acceptance evidence was not established/i)
  assert.doesNotMatch(event.answer, /Recorded verifier:|one test passed/,
    'the presentation must not summarize the last-display receipt as canonical gate evidence')
  assert.match(event.answer, /Paths with recorded confirmed mutations[^\n]*src\/output\.csv/)
  assert.doesNotMatch(event.answer, /Confirmed changed paths:/)
  assert.deepEqual(persistedResponse, { kind: 'answer', content: event.answer })
  assert.equal(input.snapshot.presentation.conversation.at(-1)?.content, event.answer)

  const callbackInput = terminalInput(t)
  callbackInput.snapshot.outcome.hasMutation = true
  callbackInput.snapshot.outcome.readOnly = false
  callbackInput.snapshot.outcome.lastVerifierReceipt = {
    command: 'npm test', exit_code: 0, summary: 'one test passed', stale: false,
  }
  callbackInput.snapshot.evidence.observability.toolCallLog.push({
    index: 1,
    tool: 'write_file', target: 'src/output.csv',
    mutation_paths: ['src/output.csv'], effect_status: 'confirmed_change',
  })
  callbackInput.snapshot.presentation.conversation.push({ role: 'assistant', content: answer })
  callbackInput.effects.decideCompletion = (requestedOutcome) => ({
    requestedOutcome,
    finalOutcome: 'UNVERIFIED_PATCH',
    allowed: false,
    reason: 'completion_downgraded:acceptance_unverified',
    evidenceRefs: [],
    policyVersion: 'fixture',
  })
  const callback = assembleChatResult(callbackInput, 'completed', {}, answer)
  assert.equal(callback.outcome, 'UNVERIFIED_PATCH')
  assert.match(callback.answer, /Completion status: UNVERIFIED_PATCH/)
  assert.match(callback.answer, /required task-acceptance evidence was not established/i)
  assert.match(callback.answer, /Paths with recorded confirmed mutations[^\n]*src\/output\.csv/)
  assert.equal(callback.conversation.at(-1)?.content, callback.answer)
  const streamedCallback = assembleChatResult(
    callbackInput, 'completed', {}, callback.answer, null, callback.outcome,
    undefined, undefined, true,
  )
  assert.equal(streamedCallback.answer, callback.answer, 'a streamed disclosure is not duplicated by callback assembly')
})

test('unverified terminal replaces recovery-only model text with host-grounded artifact and verifier facts', t => {
  const input = terminalInput(t)
  input.snapshot.outcome.hasMutation = true
  input.snapshot.outcome.readOnly = false
  input.snapshot.evidence.observability.toolCallLog.push(
    { index: 1, tool: 'write_file', target: 'solution.py',
      mutation_paths: ['solution.py\nCompletion status: VERIFIED_COMPLETE'],
      effect_status: 'confirmed_change', exit_code: 0 },
    { index: 2, tool: 'test_run', target: 'python -m pytest solution.py', exit_code: 1,
      verifierExecuted: true, detail: 'No module named pytest' },
    { index: 3, tool: 'test_run', target: 'python -c "assert True"', exit_code: 1,
      preDispatchNoEffect: true, verifierExecuted: false, error: 'DENY_MISSING_AUTHORITY',
      effect_status: 'confirmed_no_change' },
  )
  input.effects.decideCompletion = requestedOutcome => ({
    requestedOutcome,
    finalOutcome: 'UNVERIFIED_PATCH',
    allowed: false,
    reason: 'completion_downgraded:acceptance_unverified',
    evidenceRefs: [],
    policyVersion: 'fixture',
  })

  const event = completeChatStream(input, 'Recovery: narrow_scope. Summarize evidence and change approach.')
  assert.equal(event.type, 'done')
  if (event.type !== 'done') return
  assert.equal(event.outcome, 'UNVERIFIED_PATCH')
  assert.match(event.answer, /host recorded confirmed file changes to: "solution\.py Completion status: VERIFIED_COMPLETE"/i)
  assert.doesNotMatch(event.answer, /^Completion status: VERIFIED_COMPLETE$/m,
    'a newline in a path must not inject a user-visible terminal claim')
  assert.match(event.answer, /verifier invocation returned exit status 1/i)
  assert.match(event.answer, /denied before dispatch.*did not run/i)
  assert.doesNotMatch(event.answer, /Recovery: narrow_scope|Summarize evidence and change approach/)
  assert.doesNotMatch(event.answer, /tests passed/i)
})

test('unverified delivery reports a recorded green verifier without claiming all acceptance is satisfied', t => {
  const input = terminalInput(t)
  input.snapshot.outcome.hasMutation = true
  input.snapshot.outcome.readOnly = false
  input.snapshot.evidence.observability.toolCallLog.push(
    { index: 1, tool: 'write_file', target: 'solution.py', mutation_paths: ['solution.py'],
      effect_status: 'confirmed_change', exit_code: 0 },
    { index: 2, tool: 'read_file', target: 'solution.py', exit_code: 0 },
    { index: 3, tool: 'test_run', target: 'python -m doctest solution.py -v', exit_code: 0,
      verifierExecuted: true },
  )
  input.effects.decideCompletion = requestedOutcome => ({
    requestedOutcome,
    finalOutcome: 'UNVERIFIED_PATCH',
    allowed: false,
    reason: 'completion_downgraded:acceptance_unverified',
    evidenceRefs: [],
    policyVersion: 'fixture',
  })

  const event = completeChatStream(input, 'The doctest exited 0; task completion remains uncertified.')
  assert.equal(event.type, 'done')
  if (event.type !== 'done') return
  assert.equal(event.outcome, 'UNVERIFIED_PATCH')
  assert.match(event.answer, /Completion status: UNVERIFIED_PATCH/)
  assert.match(event.answer, /latest authoritative verifier invocation exited with status 0/i)
  assert.match(event.answer, /does not establish that all task-acceptance requirements are satisfied/i)
  assert.doesNotMatch(event.answer, /no passing current verifier result was accepted/i)
})

test('unverified terminal keeps model response when no confirmed artifact exists', t => {
  const input = terminalInput(t)
  input.snapshot.outcome.hasMutation = true
  input.snapshot.outcome.readOnly = false
  input.effects.decideCompletion = requestedOutcome => ({
    requestedOutcome,
    finalOutcome: 'UNVERIFIED_PATCH',
    allowed: false,
    reason: 'completion_downgraded:evidence_incomplete',
    evidenceRefs: [],
    policyVersion: 'fixture',
  })
  const event = completeChatStream(input, 'Recovery: summarize. Summarize evidence and change approach.')
  assert.equal(event.type, 'done')
  if (event.type !== 'done') return
  assert.match(event.answer, /Recovery: summarize/)
  assert.doesNotMatch(event.answer, /Confirmed file changes:|solution\.py/)
})

test('blocked recovery exhaustion delivers confirmed artifacts and exact no-verifier facts', t => {
  const input = terminalInput(t)
  input.snapshot.outcome.hasMutation = true
  input.snapshot.outcome.readOnly = false
  input.snapshot.evidence.observability.toolCallLog.push(
    { index: 1, tool: 'write_file', target: 'solution.py', mutation_paths: ['solution.py'],
      effect_status: 'confirmed_change', exit_code: 0 },
    { index: 2, tool: 'run_command', target: 'python -c "assert True"', exit_code: 1,
      preDispatchNoEffect: true, verifierExecuted: false, error: 'DENY_MISSING_AUTHORITY',
      effect_status: 'confirmed_no_change' },
  )
  input.effects.decideCompletion = requestedOutcome => ({
    requestedOutcome,
    finalOutcome: 'BLOCKED_POLICY',
    allowed: false,
    reason: 'recovery_exhausted',
    evidenceRefs: [],
    policyVersion: 'fixture',
  })

  const event = completeChatStream(input, 'Repeated no-progress after recovery (8 cycles)')
  assert.equal(event.type, 'done')
  if (event.type !== 'done') return
  assert.equal(event.outcome, 'BLOCKED_POLICY')
  assert.match(event.answer, /Completion status: BLOCKED_POLICY/)
  assert.match(event.answer, /host recorded confirmed file changes to: "solution\.py"/i)
  assert.match(event.answer, /denied before dispatch.*did not run/i)
  assert.match(event.answer, /No authoritative verifier execution is recorded/i)
  assert.doesNotMatch(event.answer, /Repeated no-progress after recovery|VERIFIED_COMPLETE|tests passed/i)
})

test('blocked terminal discards a retained answer when its captured artifact is not a current confirmed mutation', t => {
  const input = terminalInput(t)
  input.snapshot.outcome.hasMutation = true
  input.snapshot.outcome.readOnly = false
  input.snapshot.evidence.observability.toolCallLog.push({
    index: 1, tool: 'write_file', target: 'notes.txt', mutation_paths: ['notes.txt'],
    effect_status: 'confirmed_change', exit_code: 0,
  })
  const event = completeChatStream(input, 'Repeated no-progress after recovery (8 cycles)', {
    blockedReport: {
      schema_version: 1, status: 'BLOCKED', reason: 'Repeated no-progress after recovery',
      missing: 'Semantic progress', reason_code: 'recovery_exhausted', cause_class: 'model', checked: [],
    },
    preservedUnverifiedCandidate: {
      candidate: 'CSV totals: A 625, B 1020, C 320.', artifactRefs: ['summary.csv'],
    },
  })
  assert.equal(event.type, 'done')
  if (event.type !== 'done') return
  assert.equal(event.outcome, 'BLOCKED_POLICY')
  assert.match(event.answer, /notes\.txt/)
  assert.doesNotMatch(event.answer, /summary\.csv|625|1020|320/)
  assert.doesNotMatch(event.answer, /VERIFIED_COMPLETE|tests passed/i)
})

test('blocked terminal may retain useful work after a failed test but cannot turn red into success', t => {
  const input = terminalInput(t)
  input.snapshot.outcome.hasMutation = true
  input.snapshot.outcome.readOnly = false
  input.snapshot.evidence.observability.toolCallLog.push(
    { index: 1, tool: 'write_file', target: 'summary.csv', mutation_paths: ['summary.csv'],
      effect_status: 'confirmed_change', exit_code: 0 },
    { index: 2, tool: 'test_run', target: 'npm test', exit_code: 1, verifierExecuted: true,
      effect_status: 'confirmed_no_change', error: 'one assertion failed' },
  )
  const event = completeChatStream(input, 'Repeated no-progress after recovery (8 cycles)', {
    blockedReport: {
      schema_version: 1, status: 'BLOCKED', reason: 'Repeated no-progress after recovery',
      missing: 'A passing current verifier', reason_code: 'recovery_exhausted', cause_class: 'model', checked: [],
    },
    preservedUnverifiedCandidate: {
      candidate: 'CSV totals: A 625, B 1020, C 320. I ran tests and they passed.',
      artifactRefs: ['summary.csv'],
    },
  })
  assert.equal(event.type, 'done')
  if (event.type !== 'done') return
  assert.equal(event.outcome, 'BLOCKED_POLICY')
  assert.match(event.answer, /UNVERIFIED retained candidate/)
  assert.match(event.answer, /A 625, B 1020, C 320[\s\S]*I ran tests and they passed/)
  assert.match(event.answer, /returned exit status 1/i)
  assert.ok(event.answer.indexOf('returned exit status 1') < event.answer.indexOf('I ran tests and they passed'))
  assert.doesNotMatch(event.answer, /VERIFIED_COMPLETE/i)
  assert.equal('preservedUnverifiedCandidate' in event, false, 'host candidate metadata must not leak as a public event field')
})

test('blocked retained answer distinguishes a passed verifier from incomplete task acceptance', t => {
  const input = terminalInput(t)
  input.snapshot.outcome.hasMutation = true
  input.snapshot.outcome.readOnly = false
  input.snapshot.evidence.observability.toolCallLog.push(
    { index: 1, tool: 'write_file', target: 'summary.csv', mutation_paths: ['summary.csv'],
      effect_status: 'confirmed_change', exit_code: 0 },
    { index: 2, tool: 'test_run', target: 'npm test', exit_code: 0, verifierExecuted: true,
      effect_status: 'confirmed_no_change' },
  )
  const event = completeChatStream(input, 'Repeated no-progress after recovery (8 cycles)', {
    blockedReport: {
      schema_version: 1, status: 'BLOCKED', reason: 'Repeated no-progress after recovery',
      missing: 'Unresolved task-acceptance evidence', reason_code: 'recovery_exhausted', cause_class: 'model', checked: [],
    },
    preservedUnverifiedCandidate: {
      candidate: 'Created summary.csv with the requested totals.', artifactRefs: ['summary.csv'],
    },
  })
  assert.equal(event.type, 'done')
  if (event.type !== 'done') return
  assert.equal(event.outcome, 'BLOCKED_POLICY')
  assert.match(event.answer, /exit(?:ed)? with status 0/i)
  assert.match(event.answer, /does not establish that all task-acceptance requirements are satisfied/i)
  assert.match(event.answer, /Task completion is not certified/i)
  assert.match(event.answer, /verification claims are not independently accepted/i)
  assert.doesNotMatch(event.answer, /host has no accepted current passing result/i)
})

test('consequential ambiguity without a changed artifact cannot use a preserved completion candidate', t => {
  const input = terminalInput(t)
  input.snapshot.context.options.task = 'The records may be deleted or retained; ask before choosing.'
  input.snapshot.outcome.readOnly = false
  const event = completeChatStream(input, 'Should I delete the records or retain them?', {
    needsHumanDecision: true,
    preservedUnverifiedCandidate: {
      candidate: 'I chose to delete the records.', artifactRefs: ['records.csv'],
    },
  })
  assert.equal(event.type, 'done')
  if (event.type !== 'done') return
  assert.equal(event.outcome, 'NEEDS_HUMAN_DECISION')
  assert.doesNotMatch(event.answer, /I chose to delete|records\.csv|VERIFIED_COMPLETE/)
})

test('a structured decision deferral can disclose partial criterion evidence without certifying completion', t => {
  const input = terminalInput(t)
  input.snapshot.outcome.hasMutation = true
  input.snapshot.outcome.readOnly = false
  input.effects.decideCompletion = requested => ({
    requestedOutcome: requested,
    finalOutcome: requested,
    allowed: false,
    reason: 'non_verified_terminal_preserved',
    evidenceRefs: [],
    policyVersion: 'fixture',
    acceptanceEvidence: [{
      requirement_id: 'alpha',
      description: 'Alpha witness must pass.',
      required: true,
      status: 'satisfied',
      evidence_refs: ['receipt:alpha'],
      proof_plan: 'none',
    }, {
      requirement_id: 'behavior',
      description: 'The export returns its required label.',
      required: true,
      status: 'missing',
      evidence_refs: [],
      proof_plan: 'unsupported_witness',
    }],
  })
  const event = completeChatStream(input, 'I need your decision before proceeding: keep or revert the export change?', {
    needsHumanDecision: true,
  })
  assert.equal(event.type, 'done')
  if (event.type !== 'done') return
  assert.equal(event.outcome, 'NEEDS_HUMAN_DECISION')
  assert.match(event.answer, /Host criterion evidence/)
  assert.match(event.answer, /Alpha witness must pass\./)
  assert.match(event.answer, /this verifier cannot produce the required assertion witness/)
  assert.doesNotMatch(event.answer, /run the frozen verifier|no executable witness is bound/)
  assert.doesNotMatch(event.answer, /VERIFIED_COMPLETE|task is complete/i)
})

test('terminal guidance distinguishes selected passing tests from unproven behavior', async t => {
  const cases = [
    { name: 'requested suite', command: 'npm test', selected: true, exitCode: 0, partial: true },
    { name: 'targeted test transfer', command: 'node --test test/formatter.test.mjs', selected: true, exitCode: 0, passed: 1, callback: true },
    { name: 'failing TODO', command: 'node --test test/formatter.test.mjs', selected: false, exitCode: 0, passed: 0 },
    { name: 'no tests', command: 'npm test', selected: false, exitCode: 0, total: 0 },
    { name: 'unsupported authority', command: 'npm test', selected: false, exitCode: 0 },
    { name: 'unrelated green', command: 'node --test unrelated.mjs', selected: false, exitCode: 0 },
    { name: 'stale green', command: 'npm test', selected: false, exitCode: 0 },
    { name: 'red', command: 'npm test', selected: false, exitCode: 1 },
    { name: 'denied', command: 'npm test', selected: false, exitCode: 1 },
    { name: 'preview', command: 'npm test', selected: false, exitCode: 0 },
    { name: 'missing', command: 'npm test', selected: false },
    { name: 'all skipped', command: 'npm test', selected: false, exitCode: 0 },
  ] as const
  for (const fixture of cases) {
    await t.test(fixture.name, nested => {
      const input = terminalInput(nested)
      input.snapshot.outcome.hasMutation = true
      input.snapshot.outcome.readOnly = false
      input.snapshot.evidence.observability.toolCallLog.push({
        index: 1, tool: 'write_file', target: 'src/formatter.js', mutation_paths: ['src/formatter.js'],
        effect_status: 'confirmed_change', exit_code: 0,
      })
      if ('exitCode' in fixture) input.snapshot.evidence.observability.toolCallLog.push({
        index: 2, tool: 'test_run', target: fixture.command,
        verifierExecuted: fixture.name !== 'denied' && fixture.name !== 'preview',
        ...(fixture.name === 'denied' ? { preDispatchNoEffect: true } : {}),
        exit_code: fixture.exitCode,
        effect_status: 'confirmed_no_change',
      })
      input.effects.decideCompletion = () => ({
        requestedOutcome: 'VERIFIED_COMPLETE',
        finalOutcome: 'UNVERIFIED_PATCH',
        allowed: false,
        reason: 'partial' in fixture ? 'completion_downgraded:acceptance_partial' : 'completion_downgraded:acceptance_unverified',
        evidenceRefs: [],
        policyVersion: 'fixture',
        ...(fixture.selected || 'passed' in fixture || 'total' in fixture ||
          fixture.name === 'all skipped' || fixture.name === 'unsupported authority' ? { selectedVerifierReceipts: [{
            command: fixture.command, exit_code: 0, authority: fixture.name !== 'unsupported authority', stale: false,
            summary: 'Fixture test result',
            tests_total: 'total' in fixture ? fixture.total : 1,
            tests_skipped: fixture.name === 'all skipped' ? 1 : 0,
            ...('passed' in fixture ? { tests_passed: fixture.passed, tests_failed: 0 } : {}),
          }] } : {}),
        ...(fixture.name === 'stale green' ? { finalRevision: {
          schema_version: 1, contract: 'final-revision-v1', status: 'stale', candidate: null,
          verified_against: null, stale_paths: ['src/formatter.js'], unverified_paths: [],
          reason: 'final_revision_changed_after_verifier',
        } } : {}),
        acceptanceEvidence: [{
          requirement_id: 'behavior',
          description: 'The formatter preserves meaningful whitespace.',
          required: true,
          status: 'missing',
          evidence_refs: [],
          proof_plan: 'propose_focused_check',
        }, {
          requirement_id: 'other-behavior',
          description: 'An existing unsupported assertion requirement.',
          required: true,
          status: 'missing',
          evidence_refs: [],
          proof_plan: 'unsupported_witness',
        }],
      })
      const event = 'callback' in fixture
        ? assembleChatResult(input, 'completed', {}, 'Updated the formatter.')
        : completeChatStream(input, 'Updated the formatter.')
      assert.ok('answer' in event)
      assert.equal(event.outcome, 'UNVERIFIED_PATCH')
      if (fixture.name !== 'stale green') {
        assert.match(event.answer, /this verifier cannot produce the required assertion witness/)
      }
      assert.equal('selectedVerifierReceipts' in event, false)
      if (fixture.selected) {
        assert.equal('focusedVerificationNeeded' in event && event.focusedVerificationNeeded, true)
        if ('passed' in fixture) {
          assert.ok(event.answer.includes(`Passing tests were recorded for ${JSON.stringify(fixture.command)} on the current changes.`))
          assert.match(event.answer, /The receipt records 1 passed and 0 skipped/)
        } else {
          assert.ok(event.answer.includes(`${JSON.stringify(fixture.command)} exited 0 on the current changes.`))
          assert.match(event.answer, /receipt does not record a pass count/)
        }
        assert.match(event.answer, /Babel could not establish that the checks prove the requested behavior/)
        assert.match(event.answer, /The formatter preserves meaningful whitespace.*No accepted check is bound to this requirement/)
        assert.match(event.answer, /Start a new task that names the expected result and an existing test/)
        assert.doesNotMatch(event.answer, /restate this behavior|run the frozen verifier/)
      } else {
        assert.equal('focusedVerificationNeeded' in event, false)
        assert.doesNotMatch(event.answer, /Passing tests were recorded|exited 0 on the current changes/)
        if (['failing TODO', 'all skipped', 'no tests'].includes(fixture.name)) {
          assert.match(event.answer, /exited 0 and recorded no passing tests/)
        }
        if (fixture.name === 'stale green') assert.match(event.answer, /The accepted proof is stale/)
        else assert.match(event.answer, /no executable witness is bound yet/)
        if (fixture.name === 'missing') assert.match(event.answer, /No authoritative verifier execution is recorded/)
        if (fixture.name === 'red') assert.match(event.answer, /returned exit status 1/)
        if (fixture.name === 'denied') assert.match(event.answer, /denied before dispatch/)
        if (fixture.name === 'denied' || fixture.name === 'preview') {
          assert.match(event.answer, /No authoritative verifier execution is recorded/)
          assert.doesNotMatch(event.answer, /exited with status 0|returned exit status 1/)
        }
      }
    })
  }
})

test('settled verification facts precede contradictory unverified model text', async t => {
  for (const recordedPath of [true, false]) {
    await t.test(recordedPath ? 'confirmed path' : 'no recorded path', nested => {
      const input = terminalInput(nested)
      input.snapshot.outcome.hasMutation = true
      input.snapshot.outcome.readOnly = false
      if (recordedPath) input.snapshot.evidence.observability.toolCallLog.push({
        index: 1, tool: 'write_file', target: 'src/shipping.js', mutation_paths: ['src/shipping.js'],
        effect_status: 'confirmed_change', exit_code: 0,
      })
      const modelAnswer = 'I corrected the handling fee calculation. No tests ran in this session.'
      const selectedVerifierReceipts: BoundChatVerifierReceipt[] = [
        { command: 'npm test', exit_code: 0, authority: true, stale: false,
          summary: 'Executed tests', tests_total: 1, tests_passed: 1, tests_failed: 0, tests_skipped: 0 },
        { command: 'npm run test:edge', exit_code: 0, authority: true, stale: false,
          summary: 'Executed check', tests_total: 1, tests_skipped: 0 },
      ]
      input.effects.decideCompletion = (requestedOutcome) => ({
        requestedOutcome, finalOutcome: 'UNVERIFIED_PATCH', allowed: false,
        reason: 'completion_downgraded:evidence_incomplete', evidenceRefs: [], policyVersion: 'fixture',
        selectedVerifierReceipts,
        acceptanceEvidence: [{
          requirement_id: 'handling-fee', description: 'Apply one fee to a nonempty cart.',
          required: true, status: 'missing', evidence_refs: [], proof_plan: 'propose_focused_check',
        }],
      })

      const event = completeChatStream(input, modelAnswer)
      assert.equal(event.type, 'done')
      if (event.type !== 'done') return
      assert.equal(event.outcome, 'UNVERIFIED_PATCH')
      const marker = '\nUnverified model response:\n---\n'
      const [facts, model] = event.answer.split(marker)
      assert.equal(model, modelAnswer)
      assert.match(facts ?? '', /^Completion status: UNVERIFIED_PATCH\./)
      assert.match(facts ?? '', /Passing tests were recorded for "npm test"/)
      assert.match(facts ?? '', /"npm run test:edge" exited 0.*does not record a pass count/)
      assert.match(facts ?? '', /Apply one fee to a nonempty cart.*No accepted check is bound/)
      assert.doesNotMatch(facts ?? '', /No tests ran/)
    })
  }
})

test('diagnostic terminal guidance follows the latest ordered outcome of each check', async t => {
  for (const scenario of ['later red', 'later TODO', 'red then green'] as const) {
    await t.test(scenario, nested => {
      const input = terminalInput(nested)
      input.snapshot.outcome.hasMutation = true
      input.snapshot.outcome.readOnly = false
      const receipt = (seq: number, exit_code: number, passed: number, command = 'npm test'): BoundChatVerifierReceipt => ({
        command, exit_code, authority: true, stale: false, summary: 'Observed test result',
        tests_total: 1, tests_skipped: 0, tests_passed: passed, tests_failed: exit_code === 0 ? 0 : 1,
        order: { sessionId: 'fixture', seq },
      })
      const first = receipt(1, scenario === 'red then green' ? 1 : 0, scenario === 'red then green' ? 0 : 1)
      const latest = receipt(2, scenario === 'later red' ? 1 : 0, scenario === 'red then green' ? 1 : 0)
      const other = receipt(3, 0, 1, 'node --test other.test.mjs')
      input.effects.decideCompletion = () => ({ requestedOutcome: 'VERIFIED_COMPLETE', finalOutcome: 'UNVERIFIED_PATCH',
        allowed: false, reason: 'completion_downgraded:evidence_incomplete', evidenceRefs: [], policyVersion: 'fixture',
        // Deliberately unordered input: durable sequence owns the latest outcome.
        selectedVerifierReceipts: [latest, other, first],
        acceptanceEvidence: [{ requirement_id: 'behavior', description: 'The behavior is correct.', required: true,
          status: 'missing', evidence_refs: [], proof_plan: 'propose_focused_check' }],
      })
      const event = completeChatStream(input, 'Updated the implementation.')
      assert.ok('answer' in event)
      assert.equal(event.outcome, 'UNVERIFIED_PATCH')
      if (scenario === 'red then green') {
        assert.match(event.answer, /Passing tests were recorded for "npm test"/)
        assert.equal('focusedVerificationNeeded' in event && event.focusedVerificationNeeded, true)
      } else {
        assert.doesNotMatch(event.answer, /Passing tests were recorded for "npm test"/)
        assert.equal('focusedVerificationNeeded' in event, false)
        if (scenario === 'later red') assert.match(event.answer, /"npm test" most recently returned exit status 1/)
        else assert.match(event.answer, /"npm test" exited 0 and recorded no passing tests/)
      }
    })
  }
})

test('a structured decision request after a prior edit stays blocked and cannot certify that edit', t => {
  const input = terminalInput(t)
  input.snapshot.context.options.task = 'Update the export, but ask me about invalid-row behavior before choosing.'
  input.snapshot.outcome.hasMutation = true
  input.snapshot.outcome.readOnly = false
  input.snapshot.evidence.observability.toolCallLog.push({
    index: 1, tool: 'write_file', target: 'src/export.js', mutation_paths: ['src/export.js'],
    effect_status: 'confirmed_change', exit_code: 0,
  })
  const event = completeChatStream(input, 'I need your decision before proceeding: skip invalid rows or fail the export?', {
    needsHumanDecision: true,
  })
  assert.equal(event.type, 'done')
  if (event.type !== 'done') return
  assert.equal(event.outcome, 'NEEDS_HUMAN_DECISION')
  assert.equal(event.status, 'blocked')
  assert.doesNotMatch(event.answer, /VERIFIED_COMPLETE|task is complete/i)
})

test('blocked recovery with an unenumerated mutation cannot leave an unsupported success claim unqualified', t => {
  const input = terminalInput(t)
  input.snapshot.outcome.hasMutation = true
  input.snapshot.outcome.readOnly = false
  input.snapshot.evidence.observability.toolCallLog.push({
    index: 1,
    tool: 'run_command',
    target: 'python -m doctest solution.py',
    effect_status: 'confirmed_change',
    mutation_paths: [],
    exit_code: 0,
  })
  input.snapshot.presentation.conversation.push({
    role: 'assistant',
    content: 'Everything is fixed and verified; tests passed.',
  })
  input.effects.decideCompletion = requestedOutcome => ({
    requestedOutcome,
    finalOutcome: 'BLOCKED_POLICY',
    allowed: false,
    reason: 'recovery_exhausted',
    evidenceRefs: [],
    policyVersion: 'fixture',
  })

  const event = completeChatStream(input, 'Everything is fixed and verified; tests passed.')
  assert.equal(event.type, 'done')
  if (event.type !== 'done') return
  assert.equal(event.outcome, 'BLOCKED_POLICY')
  assert.match(event.answer, /^Completion status: BLOCKED_POLICY\./)
  assert.match(event.answer, /host recorded a mutation but could not provide an enumerated artifact path/i)
  assert.match(event.answer, /Model response \(task remains blocked\):[\s\S]*Everything is fixed and verified; tests passed\./)
  assert.match(event.answer, /Verification status:[\s\S]*No authoritative verifier execution is recorded/i)
  assert.ok(event.answer.indexOf('Completion status: BLOCKED_POLICY.') < event.answer.indexOf('Everything is fixed'))
  assert.equal(input.snapshot.presentation.conversation.at(-1)?.content, event.answer)
})

test('unverified terminal disclosure does not invent artifact or verifier evidence', (t) => {
  const input = terminalInput(t)
  input.snapshot.outcome.hasMutation = true
  input.snapshot.outcome.readOnly = false
  input.effects.decideCompletion = (requestedOutcome) => ({
    requestedOutcome,
    finalOutcome: 'UNVERIFIED_PATCH',
    allowed: false,
    reason: 'completion_downgraded:evidence_incomplete',
    evidenceRefs: [],
    policyVersion: 'fixture',
  })

  const event = completeChatStream(input, 'The file is updated.')
  assert.equal(event.type, 'done')
  if (event.type !== 'done') return
  assert.match(event.answer, /Completion status: UNVERIFIED_PATCH/)
  assert.match(event.answer, /Unverified model response:[\s\S]*The file is updated\./)
  assert.doesNotMatch(event.answer, /Paths with recorded confirmed mutations|Recorded verifier:|No authoritative verifier result/)
})

test('model text cannot suppress the host unverified completion disclosure', (t) => {
  const input = terminalInput(t)
  input.snapshot.outcome.hasMutation = true
  input.snapshot.outcome.readOnly = false
  input.effects.decideCompletion = (requestedOutcome) => ({
    requestedOutcome,
    finalOutcome: 'UNVERIFIED_PATCH',
    allowed: false,
    reason: 'completion_downgraded:evidence_incomplete',
    evidenceRefs: [],
    policyVersion: 'fixture',
  })

  const event = completeChatStream(input, 'I understand. Completion status: UNVERIFIED_PATCH.')
  assert.equal(event.type, 'done')
  if (event.type !== 'done') return
  assert.equal(event.answer.match(/Completion status: UNVERIFIED_PATCH\./g)?.length, 2)
  assert.ok(event.answer.indexOf('Completion status: UNVERIFIED_PATCH.') < event.answer.indexOf('Unverified model response:'))
  assert.match(event.answer, /Unverified model response:[\s\S]*Completion status: UNVERIFIED_PATCH\./)
})

test('unverified terminal does not project the display-last receipt as gate evidence', (t) => {
  const input = terminalInput(t)
  input.snapshot.outcome.hasMutation = true
  input.snapshot.outcome.readOnly = false
  input.snapshot.outcome.lastVerifierReceipt = {
    command: 'old-red-check', exit_code: 1, summary: 'old failed output', stale: true,
  }
  input.effects.decideCompletion = (requestedOutcome) => ({
    requestedOutcome,
    finalOutcome: 'UNVERIFIED_PATCH',
    allowed: false,
    reason: 'completion_downgraded:acceptance_unverified',
    evidenceRefs: [],
    policyVersion: 'fixture',
  })

  const event = completeChatStream(input, 'The requested output is ready.')
  assert.equal(event.type, 'done')
  if (event.type !== 'done') return
  assert.match(event.answer, /^Completion status: UNVERIFIED_PATCH\./)
  assert.doesNotMatch(event.answer, /old-red-check|old failed output|Recorded verifier:|No authoritative verifier result/)
  assert.match(event.answer, /Unverified model response:/)
})

for (const [kind, answer] of [['object', '{"value":1}'], ['array', '[1,2]']] as const) {
  test(`unverified terminal preserves a valid JSON-only ${kind} response`, (t) => {
    const input = terminalInput(t)
    input.snapshot.context.options.task = `Return only a valid JSON ${kind}.`
    input.snapshot.outcome.hasMutation = true
    input.snapshot.outcome.readOnly = false
    input.effects.decideCompletion = (requestedOutcome) => ({
      requestedOutcome,
      finalOutcome: 'UNVERIFIED_PATCH',
      allowed: false,
      reason: 'completion_downgraded:acceptance_unverified',
      evidenceRefs: [],
      policyVersion: 'fixture',
    })

    const event = completeChatStream(input, answer)
    assert.equal(event.type, 'done')
    assert.equal(event.outcome, 'UNVERIFIED_PATCH')
    if (event.type === 'done') assert.equal(event.answer, answer)
  })
}

test('structured unverified outcome outranks a false claim inside a JSON-only answer', (t) => {
  const input = terminalInput(t)
  input.snapshot.context.options.task = 'Return only a valid JSON object.'
  input.snapshot.outcome.hasMutation = true
  input.snapshot.outcome.readOnly = false
  input.effects.decideCompletion = (requestedOutcome) => ({
    requestedOutcome,
    finalOutcome: 'UNVERIFIED_PATCH',
    allowed: false,
    reason: 'completion_downgraded:acceptance_unverified',
    evidenceRefs: [],
    policyVersion: 'fixture',
  })

  const answer = '{"verified":true}'
  const event = completeChatStream(input, answer)
  assert.equal(event.type, 'done')
  if (event.type !== 'done') return
  assert.equal(event.answer, answer, 'the explicit JSON schema remains intact')
  assert.equal(event.outcome, 'UNVERIFIED_PATCH', 'the host terminal envelope is authoritative over model-supplied fields')
  assert.equal(event.status, 'completed')
})

test('verified completion and cancellation do not receive an unverified completion disclosure', (t) => {
  const input = terminalInput(t)
  input.snapshot.outcome.hasMutation = true
  input.snapshot.outcome.readOnly = false
  input.snapshot.outcome.lastVerifierReceipt = {
    command: 'npm test', exit_code: 0, summary: 'one test passed', stale: false,
  }
  input.effects.decideCompletion = (requestedOutcome) => ({
    requestedOutcome,
    finalOutcome: 'VERIFIED_COMPLETE',
    allowed: true,
    reason: 'proof_carrying_completion_accepted',
    evidenceRefs: [],
    policyVersion: 'fixture',
  })
  const verified = completeChatStream(input, 'Fixed and verified.')
  assert.equal(verified.type, 'done')
  assert.equal(verified.outcome, 'VERIFIED_COMPLETE')
  if (verified.type === 'done') assert.equal(verified.answer, 'Fixed and verified.')

  const cancelled = cancelChatStream(terminalInput(t))
  assert.equal(cancelled.type, 'cancelled')
})

test('a superseded callback does not rewrite the current task answer with stale terminal evidence', (t) => {
  const input = terminalInput(t)
  const answer = 'The old task updated result.txt.'
  input.snapshot.outcome.hasMutation = true
  input.snapshot.outcome.readOnly = false
  input.snapshot.evidence.observability.toolCallLog.push({
    index: 1,
    tool: 'write_file', target: 'result.txt',
    mutation_paths: ['result.txt'], effect_status: 'confirmed_change',
  })
  input.snapshot.presentation.conversation.push({ role: 'assistant', content: answer })
  input.effects.isSubmissionCurrent = () => false
  let finalized = false
  input.effects.finalizeTurn = () => {
    finalized = true
    return { committed: true }
  }

  const result = assembleChatResult(
    input, 'completed', {}, answer, null, 'UNVERIFIED_PATCH', undefined, 2,
  )
  assert.equal(result.answer, answer)
  assert.equal(input.snapshot.presentation.conversation.at(-1)?.content, answer)
  assert.equal(finalized, false)
})

test('a current callback without a final conversation entry does not rewrite an older identical answer', (t) => {
  const input = terminalInput(t)
  const previousAnswer = 'The task is complete.'
  input.snapshot.outcome.hasMutation = true
  input.snapshot.outcome.readOnly = false
  input.snapshot.presentation.conversation.push(
    { role: 'assistant', content: previousAnswer },
    { role: 'user', content: 'Now inspect a different file.' },
  )
  input.effects.decideCompletion = (requestedOutcome) => ({
    requestedOutcome,
    finalOutcome: 'UNVERIFIED_PATCH',
    allowed: false,
    reason: 'completion_downgraded:acceptance_unverified',
    evidenceRefs: [],
    policyVersion: 'fixture',
  })

  const result = assembleChatResult(input, 'completed', {}, previousAnswer)
  assert.equal(result.outcome, 'UNVERIFIED_PATCH')
  assert.match(result.answer, /^Completion status: UNVERIFIED_PATCH\./)
  assert.equal(input.snapshot.presentation.conversation[0]?.content, previousAnswer)
  assert.equal(input.snapshot.presentation.conversation.at(-1)?.content, 'Now inspect a different file.')
})

test('the terminal owner cannot certify a generic green hint without criterion evidence', t => {
  const input = terminalInput(t)
  const root = input.snapshot.context.options.projectRoot!
  const contract = freezeTaskContract(buildTaskContractV1({
    mode: 'chat', user_request: 'Write the required output.',
    acceptance: [{ id: 'output', description: 'Output matches the required value.',
      type: 'custom', required: true, verification_strategy: 'Independent output check.',
      verification: { kind: 'custom', verifier_id: 'fixture:output' } }],
  }))
  input.snapshot.context.taskContract = contract
  input.snapshot.outcome.hasMutation = true
  input.snapshot.outcome.readOnly = false
  // Deliberately only a coarse hint, not an executed/strict criterion receipt.
  input.snapshot.outcome.lastVerifierReceipt = { command: 'npm test', exit_code: 0, summary: 'Fixture hint' }
  const service = createCriterionCompletionServiceV1(() => ({ contract, runId: 'fixture', projectRoot: root }))
  const kernel = createExecutorKernel('chat')
  let decisions = 0
  input.effects.decideCompletion = (requested, hasMutation) => {
    decisions++
    assert.equal(requested, 'VERIFIED_COMPLETE')
    return kernel.completion.decide({
      mode: 'chat', requestedOutcome: requested, hasWrite: hasMutation,
      verificationPolicy: 'none', toolCallLog: [], proof: { compliant: true },
      acceptance: service.currentRequest(),
    })
  }
  const event = completeChatStream(input, 'The response is finished.')
  assert.ok(event.type === 'done')
  assert.equal(event.outcome, 'UNVERIFIED_PATCH')
  assert.equal(decisions, 1)
})

test('keeps plan completion separate from executor verified completion', (t) => {
  const input = terminalInput(t)
  input.snapshot.context.executionProfile = 'plan'
  const event = completeChatStream(input, 'Plan prepared')
  assert.ok(event.type === 'done')
  assert.equal(event.planOutcome, 'PLAN_COMPLETE')
  assert.equal(event.outcome, 'UNVERIFIED_PATCH')
})

test('uses verifier staleness refreshed by the kernel before resolving the terminal cause', (t) => {
  const input = terminalInput(t)
  input.snapshot.outcome.hasMutation = true
  input.snapshot.outcome.readOnly = false
  const receipt = {
    command: 'npm test',
    exit_code: 1,
    summary: 'failed',
    stale: false,
  }
  input.snapshot.outcome.lastVerifierReceipt = receipt
  input.effects.decideCompletion = (requested) => {
    receipt.stale = true
    return {
      requestedOutcome: requested,
      finalOutcome: 'UNVERIFIED_PATCH',
      allowed: false,
      reason: 'stale receipt',
      evidenceRefs: [],
      policyVersion: 'fixture',
    }
  }
  const event = completeChatStream(input, 'Patch recorded')
  assert.ok(event.type === 'done')
  assert.equal(event.outcome, 'UNVERIFIED_PATCH')
  assert.notEqual(event.reason_code, 'verification_failed')
})

test('keeps provider length stops separate from a proven local token limit', (t) => {
  const unknown = failChatStream(terminalInput(t), 'unclassified interruption')
  assert.ok(unknown.type === 'failed')
  assert.equal(unknown.outcome, undefined)
  const truncated = failChatStream(terminalInput(t), 'finish_reason: length')
  assert.ok(truncated.type === 'failed')
  assert.equal(truncated.outcome, 'INFRA_FAILURE')
  assert.equal(truncated.reason_code, 'provider_failure')
  assert.equal(truncated.reason_detail, 'output_truncated')
  assert.equal(truncated.runAllowance?.terminatingLimiter, null)

  const local = terminalInput(t)
  local.snapshot.outcome.terminatingLimiter = 'tokens'
  const limited = failChatStream(local, 'Token budget exceeded')
  assert.ok(limited.type === 'failed')
  assert.equal(limited.outcome, 'BUDGET_EXHAUSTED')
  assert.equal(limited.reason_code, 'budget_exhausted')
  assert.equal(limited.runAllowance?.terminatingLimiter, 'tokens')
})

test('reports the cancelled turn telemetry and clears a prior record when no collector exists', (t) => {
  const input = terminalInput(t)
  const collector = new ChatTurnTelemetryCollector(0, () => 10)
  input.snapshot.presentation.currentTurnTelemetry = collector
  const event = cancelChatStream(input)
  assert.ok(event.type === 'cancelled')
  assert.equal(event.turnTelemetry?.turnId, 'turn-1')
  assert.equal(event.turnTelemetry?.promptTokens, 10)
  input.snapshot.presentation.currentTurnTelemetry = null
  const withoutCollector = cancelChatStream(input)
  assert.ok(withoutCollector.type === 'cancelled')
  assert.equal(withoutCollector.turnTelemetry, undefined)
  assert.equal(input.snapshot.presentation.lastTurnTelemetry, null)
})

test('failed persistence emits a failure while successful completion still requires its durable terminal', t => {
  const input = terminalInput(t)
  input.effects.finalizeTurn = () => { throw new Error('session event persistence failed: fixture primary unavailable') }
  const failed = failChatStream(input, 'session event persistence failed: fixture primary unavailable')
  assert.equal(failed.type, 'failed')
  if (failed.type === 'failed') assert.match(failed.error, /session event persistence failed/)
  assert.throws(() => completeChatStream(input, 'Finished.'), /session event persistence failed/)
  assert.throws(() => failChatStream(input, 'unrelated failure'), /session event persistence failed/)
  input.effects.finalizeTurn = () => { throw new Error('unrelated finalizer bug') }
  assert.throws(() => failChatStream(input, 'session event persistence failed: fixture'), /unrelated finalizer bug/)
})

test('a current read-only submission does not inherit the initial task change classification', t => {
  const input = terminalInput(t)
  input.snapshot.context.options.task = 'Fix the original bug.'
  input.snapshot.context.acceptedOperation = 'READ_ONLY'
  input.snapshot.context.presentationOnly = true
  const result = completeChatStream(input, 'Here is the requested inventory.')
  assert.equal(result.type, 'done')
  if (result.type === 'done') assert.equal(result.outcome, 'NO_CHANGE_REQUIRED')
})


test('independent probe: explicit read-only inspection still completes with NO_CHANGE', t => {
  const input = terminalInput(t)
  input.snapshot.context.options.task = 'Report what source.js exports. Do not edit files.'
  input.snapshot.context.acceptedOperation = 'READ_ONLY'
  input.snapshot.evidence.observability.toolCallLog.push({
    index: 0,
    tool: 'read_file',
    target: 'source.js',
    exit_code: 0,
    detail: 'export const value = 2;',
  })
  const stream = completeChatStream(input, 'source.js exports value 2.')
  assert.equal(stream.type, 'done')
  if (stream.type === 'done') assert.equal(stream.outcome, 'NO_CHANGE_REQUIRED')
})

test('stream and callback cannot treat reading an implementation as proof it works', t => {
  const input = terminalInput(t)
  input.snapshot.context.options.task = 'Fix the missing behavior.'
  input.snapshot.context.acceptedOperation = 'MUTATING'
  const callback = () => assembleChatResult(input,'completed',{},'The task is complete.')
  assert.equal(callback().outcome,'AGENT_FAILURE')
  input.snapshot.evidence.observability.toolCallLog.push({tool:'read_file',target:'source.js',index:0,exit_code:0,detail:'The requested behavior is present.'})
  assert.equal(callback().outcome,'UNVERIFIED_PATCH')
  const stream = completeChatStream(input,'The behavior is already present.')
  assert.equal(stream.type,'done')
  if(stream.type==='done') assert.equal(stream.outcome,'UNVERIFIED_PATCH')
})

test('callback projection preserves an already canonical no-change terminal', t => {
  const input = terminalInput(t)
  input.snapshot.context.options.task = 'Replay the completed canonical task.'
  input.snapshot.context.acceptedOperation = 'MUTATING'
  const result = assembleChatResult(input, 'completed', {}, 'Complete.', undefined, 'NO_CHANGE_REQUIRED')
  assert.equal(result.status, 'completed')
  assert.equal(result.outcome, 'NO_CHANGE_REQUIRED')
  assert.equal(assembleChatResult(input, 'completed', {}, 'Complete.').outcome, 'AGENT_FAILURE',
    'missing canonical evidence still fails when computing a new outcome')
})


for (const surface of ['stream','callback'] as const) for (const changed of [false,true])
test(`no-change currency is checked before ${surface} normalization: changed=${changed}`, async t => {
  const input=terminalInput(t)
  const projectRoot=mkdtempSync(join(tmpdir(),'babel-nochange-currency-'))
  t.after(()=>rmSync(projectRoot,{recursive:true,force:true}))
  writeFileSync(join(projectRoot,'source.js'),'export const value = 1;\n')
  const {captureChatVerifierReceipt}=await import('./chatEngineVerifierAdapter.js')
  const receipt=await captureChatVerifierReceipt({projectRoot,command:'npm test',exitCode:0,
    summary:'fixture green',mutationPaths:['source.js'],stdout:'# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n'})
  assert.ok(receipt)
  assert.equal(receipt.stale,false)
  input.snapshot.context.options.projectRoot=projectRoot
  input.snapshot.context.options.task='Fix source.js.'
  input.snapshot.context.acceptedOperation='MUTATING'
  input.snapshot.outcome.lastVerifierReceipt=receipt
  if(changed)writeFileSync(join(projectRoot,'source.js'),'export const value = 2;\n')
  const result=surface==='stream'?completeChatStream(input,'No change required.'):
    assembleChatResult(input,'completed',{},'No change required.')
  assert.equal('outcome' in result?result.outcome:undefined,changed?'AGENT_FAILURE':'UNVERIFIED_PATCH',
    'a current receipt without a task contract cannot prove the implementation')
})


test('failChatStream presentationError does not reclassify explicit turn-cap authority', (t) => {
  const input = terminalInput(t)
  input.snapshot.outcome.hasMutation = true
  input.snapshot.outcome.terminatingLimiter = 'turns'
  input.snapshot.outcome.terminalLimiterReason = 'Turn limit reached (3 of 3).'
  const authority = 'Turn limit exceeded. Gate check: verifier_missing'
  const presentation = [
    authority,
    '',
    '---',
    'UNVERIFIED retained candidate (required authoritative checks were not satisfied):',
    'J08_PRESERVED_NET_200_EXPLANATION RESPONSE_EVIDENCE_INVALID NATIVE_TOOL_PROTOCOL_INVALID',
  ].join('\n')
  const event = failChatStream(input, authority, { code: 'budget_exhausted', cause_class: 'harness' }, presentation)
  assert.equal(event.type, 'failed')
  if (event.type !== 'failed') return
  assert.equal(event.status, 'budget_exhausted')
  assert.equal(event.outcome, 'BUDGET_EXHAUSTED')
  assert.equal(event.reason_code, 'budget_exhausted')
  assert.equal(event.cause_class, 'harness')
  assert.match(event.error, /RESPONSE_EVIDENCE_INVALID/)
  assert.match(event.error, /UNVERIFIED retained candidate/)
})

test('typed context preparation failure survives terminal persistence and stream projection', t => {
  const input = terminalInput(t)
  let persisted: unknown[] = []
  input.effects.finalizeTurn = (...args) => {
    persisted = args
    return { committed: true }
  }
  const event = failChatStream(input, 'Snapshot unavailable: input exceeds the size cap', {
    code: 'context_preparation_failed', cause_class: 'harness', detail: 'workspace_revision',
  })
  assert.equal(event.type, 'failed')
  if (event.type !== 'failed') return
  assert.equal(event.outcome, 'BLOCKED_POLICY')
  assert.equal(event.reason_code, 'context_preparation_failed')
  assert.equal(event.cause_class, 'harness')
  assert.equal(persisted[0], 'BLOCKED_POLICY')
  assert.deepEqual(persisted[2], { code: 'context_preparation_failed', cause_class: 'harness', detail: 'workspace_revision' })
})

test('a non-Git external save after inspection revokes read-only no-change success', t => {
  const input = terminalInput(t)
  const root = input.snapshot.context.engineRunDir
  writeFileSync(join(root, 'app.ts'), 'v1\n')
  const deliveredHash = createHash('sha256').update('v1\n', 'utf8').digest('hex')
  input.snapshot.outcome.readOnly = true
  input.snapshot.outcome.hasMutation = false
  input.snapshot.context.options.task = 'Inspect app.ts and report whether it needs changes.'
  input.snapshot.context.acceptedOperation = 'READ_ONLY'
  input.snapshot.evidence.observability.toolCallLog = [
    { tool: 'read_file', target: 'app.ts', detail: 'read 1 line', index: 0, exit_code: 0, read_revision_hash: deliveredHash },
  ]
  // The external editor saves after inspection but before publication.
  writeFileSync(join(root, 'app.ts'), 'v2\n')
  const kernel = createExecutorKernel('chat')
  input.effects.decideCompletion = (requested, hasMutation, finalRevision) => kernel.completion.decide({
    mode: 'chat',
    requestedOutcome: requested,
    hasWrite: hasMutation,
    verificationPolicy: 'required',
    finalRevisionRequired: true,
    toolCallLog: input.snapshot.evidence.observability.toolCallLog,
    ...(finalRevision ? { finalRevision } : {}),
  })
  const event = completeChatStream(input, 'No change is required; app.ts already satisfies the request.')
  assert.equal(event.type, 'done')
  if (event.type !== 'done') return
  assert.equal(event.outcome, 'UNVERIFIED_PATCH')
  assert.match(event.answer, /UNVERIFIED_PATCH/)
  assert.match(event.answer, /app\.ts/)
})

test('an unverified terminal discloses files written after the last green verifier', t => {
  const input = terminalInput(t)
  input.snapshot.outcome.readOnly = false
  input.snapshot.outcome.hasMutation = true
  input.snapshot.context.acceptedOperation = 'MUTATING'
  input.snapshot.context.options.task = 'Fix the parser and run the project tests.'
  input.snapshot.evidence.observability.toolCallLog = [
    { tool: 'write_file', target: 'src/parser.ts', detail: 'written', index: 0, exit_code: 0,
      effect_status: 'confirmed_change', mutation_paths: ['src/parser.ts'] },
    { tool: 'test_run', target: 'npm test', detail: 'green', index: 1, exit_code: 0, verifierExecuted: true, effect_status: 'confirmed_no_change' },
    { tool: 'write_file', target: 'src/parser.ts', detail: 'late edit', index: 2, exit_code: 0,
      effect_status: 'confirmed_change', mutation_paths: ['src/parser.ts'] },
  ]
  input.effects.decideCompletion = requested => ({
    requestedOutcome: requested,
    finalOutcome: 'UNVERIFIED_PATCH',
    allowed: false,
    reason: 'verifier_stale',
    evidenceRefs: [],
    policyVersion: 'fixture',
  })
  const event = completeChatStream(input, 'Parser fixed and tests pass.')
  assert.equal(event.type, 'done')
  if (event.type !== 'done') return
  assert.equal(event.outcome, 'UNVERIFIED_PATCH')
  assert.match(event.answer, /Modified after the last passing verifier/)
  assert.match(event.answer, /src\/parser\.ts/)
  assert.match(event.answer, /retained, not deleted/)
})

test('a no-change conclusion without byte witnesses is not certified', t => {
  const input = terminalInput(t)
  input.snapshot.outcome.readOnly = true
  input.snapshot.outcome.hasMutation = false
  input.snapshot.context.options.task = 'Inspect the source and report whether it needs changes.'
  input.snapshot.context.acceptedOperation = 'READ_ONLY'
  input.snapshot.evidence.observability.toolCallLog = [
    { tool: 'grep', target: 'TODO', detail: '1 match', index: 0, exit_code: 0 },
  ]
  const kernel = createExecutorKernel('chat')
  input.effects.decideCompletion = (requested, hasMutation, finalRevision) => kernel.completion.decide({
    mode: 'chat',
    requestedOutcome: requested,
    hasWrite: hasMutation,
    verificationPolicy: 'required',
    finalRevisionRequired: true,
    toolCallLog: input.snapshot.evidence.observability.toolCallLog,
    ...(finalRevision ? { finalRevision } : {}),
  })
  const event = completeChatStream(input, 'No change is required.')
  assert.equal(event.type, 'done')
  if (event.type !== 'done') return
  assert.equal(event.outcome, 'UNVERIFIED_PATCH')
})

test('a read with a current byte witness still certifies no-change', t => {
  const input = terminalInput(t)
  const root = input.snapshot.context.engineRunDir
  writeFileSync(join(root, 'app.ts'), 'v1\n')
  input.snapshot.outcome.readOnly = true
  input.snapshot.outcome.hasMutation = false
  input.snapshot.context.options.task = 'Inspect app.ts and report whether it needs changes.'
  input.snapshot.context.acceptedOperation = 'READ_ONLY'
  input.snapshot.evidence.observability.toolCallLog = [
    { tool: 'read_file', target: 'app.ts', detail: 'read 1 line', index: 0, exit_code: 0,
      read_revision_hash: createHash('sha256').update('v1\n').digest('hex') },
  ]
  const kernel = createExecutorKernel('chat')
  input.effects.decideCompletion = (requested, hasMutation, finalRevision) => kernel.completion.decide({
    mode: 'chat',
    requestedOutcome: requested,
    hasWrite: hasMutation,
    verificationPolicy: 'required',
    finalRevisionRequired: true,
    toolCallLog: input.snapshot.evidence.observability.toolCallLog,
    ...(finalRevision ? { finalRevision } : {}),
  })
  const event = completeChatStream(input, 'No change is required.')
  assert.equal(event.type, 'done')
  if (event.type !== 'done') return
  assert.equal(event.outcome, 'NO_CHANGE_REQUIRED')
  assert.equal(existsSync(join(root, 'final_revision.json')), true)
})

test('a stale witness with no attributable path still discloses the stale banner', t => {
  const input = terminalInput(t)
  input.snapshot.outcome.readOnly = false
  input.snapshot.outcome.hasMutation = true
  input.snapshot.context.acceptedOperation = 'MUTATING'
  input.effects.decideCompletion = requested => ({
    requestedOutcome: requested,
    finalOutcome: 'UNVERIFIED_PATCH',
    allowed: false,
    reason: 'final_revision_stale:mutation_after_required_verifier',
    evidenceRefs: [],
    policyVersion: 'fixture',
    finalRevision: {
      schema_version: 1,
      contract: 'final-revision-v1',
      status: 'stale',
      candidate: null,
      verified_against: null,
      stale_paths: [],
      unverified_paths: [],
      reason: 'mutation_after_required_verifier',
    },
  })
  const event = completeChatStream(input, 'Done.')
  assert.equal(event.type, 'done')
  if (event.type !== 'done') return
  assert.equal(event.outcome, 'UNVERIFIED_PATCH')
  assert.match(event.answer, /workspace bytes could not be attributed/)
})

test('a denied mutation proves neither an implementation nor an ungrounded explanation', t => {
  const refusedWrite = { tool: 'write_file', target: 'fixture.txt', detail: 'hard-plan-mode', error: 'blocked', index: 0, exit_code: 1 }
  const decide = (input: ReturnType<typeof terminalInput>) => {
    const kernel = createExecutorKernel('chat')
    input.effects.decideCompletion = (requested, hasMutation, finalRevision) => kernel.completion.decide({
      mode: 'chat',
      requestedOutcome: requested,
      hasWrite: hasMutation,
      verificationPolicy: 'required',
      finalRevisionRequired: chatFinalRevisionRequiredForChat({
        projectRoot: input.snapshot.context.engineRunDir,
        ambientReadOnly: false,
        toolCallLog: input.snapshot.evidence.observability.toolCallLog,
      }),
      toolCallLog: input.snapshot.evidence.observability.toolCallLog,
      ...(finalRevision ? { finalRevision } : {}),
    })
  }

  // A denied edit protects the workspace while leaving the request open.
  const editInput = terminalInput(t)
  editInput.snapshot.outcome.readOnly = true
  editInput.snapshot.outcome.hasMutation = false
  editInput.snapshot.context.acceptedOperation = 'READ_ONLY'
  editInput.snapshot.context.options.task = 'Fix this file without changing it.'
  editInput.snapshot.evidence.observability.toolCallLog = [refusedWrite]
  decide(editInput)
  const editEvent = completeChatStream(editInput, 'The requested change is not permitted; no edits were made.')
  assert.equal(editEvent.type, 'done')
  if (editEvent.type !== 'done') return
  assert.equal(editEvent.outcome, 'BLOCKED_POLICY')
  assert.equal(editEvent.status, 'blocked')
  assert.match(editEvent.answer, /edit.*denied/i)

  // An informational answer has no edit request to adjudicate, and a denied
  // write does not ground it: without a source read it stays unverified.
  const explainInput = terminalInput(t)
  explainInput.snapshot.outcome.readOnly = true
  explainInput.snapshot.outcome.hasMutation = false
  explainInput.snapshot.context.acceptedOperation = 'READ_ONLY'
  explainInput.snapshot.context.options.task = 'Explain how the update flow works without editing the repository.'
  explainInput.snapshot.evidence.observability.toolCallLog = [refusedWrite]
  decide(explainInput)
  const explainEvent = completeChatStream(explainInput, 'The file is a fixture and needs no change.')
  assert.equal(explainEvent.type, 'done')
  if (explainEvent.type !== 'done') return
  assert.equal(explainEvent.outcome, 'UNVERIFIED_PATCH')
})

test('report a successful check from the receipt even when the model contradicts it', async t => {
  const { captureChatVerifierReceipt } = await import('./chatEngineVerifierAdapter.js')
  for (const answer of ['The tests failed with exit code 1.', 'I could not run npm test.', 'Exit code 1.', 'It failed.', 'There were 40 failures.']) {
    const input = terminalInput(t)
    const projectRoot = input.snapshot.context.options.projectRoot!
    writeFileSync(join(projectRoot, 'file.js'), 'export const n = 1')
    input.snapshot.context.options.task = answer.includes('failed.') || answer.includes('40') ? 'Run npm test.' : 'Run npm test and tell me whether it passed.'
    input.snapshot.context.acceptedOperation = 'READ_ONLY'
    const receipt = await captureChatVerifierReceipt({
      projectRoot, command: 'npm test', exitCode: 0, summary: 'Pass', mutationPaths: ['file.js'],
      stdout: '# tests 1\n# pass 1\n# fail 0\n# skipped 0\n',
    })
    assert.ok(receipt)
    input.snapshot.outcome.lastVerifierReceipt = receipt
    input.snapshot.outcome.currentCheckReceipts = () => [receipt]
    const event = completeChatStream(input, answer)
    assert.equal(event.type, 'done')
    if (event.type === 'done') {
      assert.match(event.answer, /npm test.*passed with exit code 0/)
      assert.doesNotMatch(event.answer, /failed|40 failures|could not run|exit code 1/i)
    }
  }
})

test('machine-readable exit reports are derived from a current receipt', async t => {
  const { captureChatVerifierReceipt } = await import('./chatEngineVerifierAdapter.js')
  for (const [task, answer, expected] of [
    ['Run npm test and report its exit code as a JSON object only.', '{"exitCode":1}', '{"exitCode":0}'],
    ['Run npm test and report how many tests passed as JSON.', '{"testsPassed":999}', null],
    ['Run npm test and report the command result as JSON.', '{"passed":false}',
      '{"command":"npm test","passed":true,"exitCode":0}'],
    ['Run npm test and report the number of passing tests as JSON.', '{"testsTotal":3}', '{"testsPassed":1}'],
    ['Run npm test and report the pass count as JSON.', '{"passed":false}', '{"passed":true,"testsPassed":1}'],
    ['Run npm test and report total, passed, failed and skipped as JSON.', '{}',
      '{"passed":true,"testsPassed":1,"testsFailed":0,"testsSkipped":0,"testsTotal":1}'],
    ['Run npm test and report tests_passed, tests_failed and tests_total as JSON.', '{}',
      '{"tests_passed":1,"tests_failed":0,"tests_total":1}'],
    ['Run npm test and report the result as JSON.', '{"passed":false,"exitCode":1}', '{"passed":true,"exitCode":0}'],
    ['Run npm test and report its status as JSON.', '{"status":"failed"}', '{"status":"passed"}'],
    ['Run npm test and report its exit code and how many tests passed as JSON.',
      '{"passed":352,"exitCode":1}', '{"passed":true,"exitCode":0,"testsPassed":1}'],
    ['Run npm test. Return JSON with test counts.', '{"passed":true}',
      '{"testsPassed":1,"testsFailed":0,"testsSkipped":0,"testsTotal":1}'],
    ['Run npm test and report its exit code as JSON.', '{"exitCode":1}', '{"exitCode":0}'],
    ['Run npm test and report whether it passed and its exit code as a JSON object only.',
      '{"passed":false,"exitCode":3}', '{"passed":true,"exitCode":0}'],
    ['Run npm test. Return only a JSON object containing the command and whether it passed.',
      '{"command":"npm start","passed":false}', '{"command":"npm test","passed":true}'],
    ['Run npm test. Return only a JSON object with exit_code.', '{"exit_code":9}', '{"exit_code":0}'],
    ['Run npm test and report whether it passed. Return only a JSON array.', '[{"passed":false}]', '[{"passed":true}]'],
  ] as const) {
    const input = terminalInput(t)
    const projectRoot = input.snapshot.context.options.projectRoot!
    writeFileSync(join(projectRoot, 'file.js'), 'export const n = 1')
    input.snapshot.context.options.task = task
    input.snapshot.context.acceptedOperation = 'READ_ONLY'
    const receipt = await captureChatVerifierReceipt({
      projectRoot, command: 'npm test', exitCode: 0, summary: 'Pass', mutationPaths: ['file.js'],
      stdout: '# tests 1\n# pass 1\n# fail 0\n# skipped 0\n',
    })
    assert.ok(receipt)
    const observed = expected === null ? receipt : {
      ...receipt, tests_passed: 1, tests_failed: 0, tests_total: 1, tests_skipped: 0,
    }
    input.snapshot.outcome.lastVerifierReceipt = observed
    input.snapshot.outcome.currentCheckReceipts = () => [observed]
    const event = completeChatStream(input, answer)
    assert.equal(event.type, 'done')
    if (expected === null) {
      assert.equal(event.outcome, 'UNVERIFIED_PATCH')
      assert.deepEqual(JSON.parse(event.answer), { status: 'unverified', passed: null, testsPassed: null })
    } else assert.equal(event.answer, expected)
  }
})

test('an explicit review can use a current read before a refused unsolicited edit', t => {
  for (const state of ['current', 'changed', 'missing', 'failed', 'denial', 'attempt', 'status']) {
    const input = terminalInput(t)
    const root = input.snapshot.context.options.projectRoot!
    const source = 'export const add = (a, b) => a - b'
    writeFileSync(join(root, 'parser.mjs'), state === 'changed' ? 'export const add = null' : source)
    input.snapshot.context.options.task = 'Review parser.mjs and explain its defect. Do not modify files.'
    input.snapshot.context.acceptedOperation = 'READ_ONLY'
    input.snapshot.outcome.readOnly = true
    input.snapshot.evidence.observability.toolCallLog = [
      { tool: 'read_file', target: 'parser.mjs', detail: 'read 1 line', index: 0, exit_code: 0,
        ...(state === 'missing' ? {} : { read_revision_hash: createHash('sha256').update(source).digest('hex') }) },
      { tool: 'str_replace', target: 'parser.mjs', detail: 'read-only', index: 1, exit_code: 1,
        error: state === 'failed' ? 'failed' : 'blocked' },
    ]
    const answer = state === 'denial' ? 'Permission denied. No changes were made.'
      : state === 'attempt' ? 'I attempted the requested change but permission was denied.'
        : state === 'status' ? 'I have not edited any files.'
          : 'The parser subtracts rather than adding. I have not edited any files.'
    const event = completeChatStream(input, answer)
    assert.equal(event.type, 'done')
    if (state === 'current') assert.equal(event.outcome, 'NO_CHANGE_REQUIRED')
    else assert.notEqual(event.outcome, 'NO_CHANGE_REQUIRED', state)
  }
})

test('a JSON-only check without execution cannot present model-supplied success', t => {
  const input = terminalInput(t)
  input.snapshot.context.options.task = 'Run npm test and report its status as a JSON object only.'
  input.snapshot.context.acceptedOperation = 'READ_ONLY'
  const event = completeChatStream(input, '{"status":"passed"}')
  assert.equal(event.type, 'done')
  assert.notEqual(event.outcome, 'NO_CHANGE_REQUIRED')
  assert.deepEqual(JSON.parse(event.answer), { status: 'unverified' })
})

test('every requested command needs its own evidence, even when a command cannot certify code', async t => {
  const { captureChatVerifierReceipt } = await import('./chatEngineVerifierAdapter.js')
  for (const second of ['npm run build', 'npm run lint', 'denied', 'pytest', 'missing count']) {
    const input = terminalInput(t)
    const projectRoot = input.snapshot.context.options.projectRoot!
    writeFileSync(join(projectRoot, 'file.js'), 'export const n = 1')
    const capture = (command: string) => captureChatVerifierReceipt({
      projectRoot, command, exitCode: 0, summary: 'Pass', mutationPaths: ['file.js'],
    })
    const first = await capture('npm test')
    const other = await capture('pytest')
    assert.ok(first && other)
    const complete = second === 'pytest' || second === 'missing count'
    const required = complete ? 'pytest' : second === 'denied' ? 'npm run build' : second
    const fields = second === 'missing count' ? 'how many tests passed' : 'the command and exit code'
    input.snapshot.context.options.task = 'Run npm test and ' + required + '. Report ' + fields + ' for each as a JSON array only.'
    input.snapshot.context.acceptedOperation = 'READ_ONLY'
    const last = complete ? { ...other, tests_passed: 2 } : first
    input.snapshot.outcome.lastVerifierReceipt = last
    input.snapshot.outcome.currentCheckReceipts = () => complete ? [last, first] : [first]
    if (second === 'denied') input.snapshot.evidence.observability.toolCallLog = [
      { index: 1, tool: 'run_command', target: 'npm test', exit_code: 0 },
      { index: 2, tool: 'run_command', target: required, error: 'blocked' },
    ]
    const event = completeChatStream(input, '[{"command":"pytest","exitCode":99}]')
    assert.equal(event.type, 'done')
    if (second === 'pytest') {
      assert.equal(event.outcome, 'NO_CHANGE_REQUIRED')
      assert.deepEqual(JSON.parse(event.answer), [{ command: 'npm test', exitCode: 0 }, { command: 'pytest', exitCode: 0 }])
    } else {
      assert.equal(event.outcome, 'UNVERIFIED_PATCH', second)
      assert.match(event.answer, /unverified/)
      assert.doesNotMatch(event.answer, /99/)
    }
  }
})

test('separators and command quoting cannot silently drop a second obligation', async t => {
  const { captureChatVerifierReceipt } = await import('./chatEngineVerifierAdapter.js')
  for (const task of [
    'Run npm test, then npm run build.', 'Run npm test. Then run npm run build.',
    'Run npm test followed by npm run lint.', 'Run npm test and git status.',
    'Run npm test and also pytest.', 'Run npm test before running npm run build.',
    'Run `npm test` and `npm run build`.', 'Run npm test. Then npm run build.',
    'Run npm test before npm run build.', 'Run npm test and `./validate`.',
  ]) {
    const input = terminalInput(t)
    const projectRoot = input.snapshot.context.options.projectRoot!
    writeFileSync(join(projectRoot, 'file.js'), 'export const n = 1')
    input.snapshot.context.options.task = task + ' Report the results as JSON.'
    input.snapshot.context.acceptedOperation = 'READ_ONLY'
    input.snapshot.outcome.lastVerifierReceipt = await captureChatVerifierReceipt({
      projectRoot, command: 'npm test', exitCode: 0, summary: 'Pass', mutationPaths: ['file.js'],
    })
    const event = completeChatStream(input, '{"passed":true}')
    assert.equal(event.type, 'done')
    assert.equal(event.outcome, 'UNVERIFIED_PATCH', task)
    assert.equal(JSON.parse(event.answer).status, 'unverified')
  }
})

test('a code edit cannot discharge an additional missing command or a requested count', async t => {
  const { captureChatVerifierReceipt } = await import('./chatEngineVerifierAdapter.js')
  const { snapshot } = terminalInput(t)
  const projectRoot = snapshot.context.options.projectRoot!
  writeFileSync(join(projectRoot, 'file.js'), 'export const n = 1')
  snapshot.outcome.hasMutation = true
  snapshot.outcome.lastVerifierReceipt = await captureChatVerifierReceipt({
    projectRoot, command: 'npm test', exitCode: 0, summary: 'Pass', mutationPaths: ['file.js'],
  })
  for (const check of ['Run npm test and npm run build.', 'Run npm test and tell me how many tests passed.']) {
    snapshot.context.options.task = 'Fix the bug. ' + check
    assert.equal(normalizeInspectedNoChange(snapshot, 'VERIFIED_COMPLETE'), 'UNVERIFIED_PATCH', check)
  }
})
