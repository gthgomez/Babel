import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { operationFingerprint, operationFingerprintCandidates } from './sessionEventCausality.js'
import { buildChatCausalEvidence } from './chatCausalEvidence.js'
import { projectLiveSession } from './liveSession.js'
import { mapSessionEventsToCanonicalTurnEvents } from '../interactive/projection/canonicalEvents.js'
import { projectRecordedVerifierChecks } from '../interactive/projection/verifierCheckProjection.js'
import {
  appendSessionEvent, createSessionEventLog, recordModelInputReceipt, recordToolProposed, recordToolStarted, recordToolTerminal,
  recordVerifierAttempt,
  recordRecoveredOutcomeReconciled, requiresRecoveredOutcomeReconciliation,
  recoveredOutcomeReconciliationFingerprint,
  interruptedToolIdempotencyKeys, interruptedToolRecoveries, hasUnsettledCommand, markInterruptedToolsOnResume,
  parseSessionEventLog, serializeSessionEventLog,
} from './sessionEvents.js'

const command = { type: 'run_command', command: 'npm test' }

test('cold projections grant authority only to a later verifier-capable result', () => {
  for (const scenario of ['legacy-launch', 'wrong-tool', 'wrong-command', 'acknowledged-launch', 'foreground', 'await'] as const) {
    const log = createSessionEventLog(scenario)
    const toolName = scenario === 'wrong-tool' ? 'read_file' : scenario === 'await' ? 'await_command' : 'run_command'
    const call = { turn_id: 'turn', tool_name: toolName, tool_call_id: 'call', idempotency_key: 'call' }
    recordToolProposed(log, call)
    recordToolStarted(log, call)
    const exactCommand = scenario === 'wrong-command' ? 'npm run other' : 'npm test'
    const terminal = () => recordToolTerminal(log, {
      ...call, exit_code: 0, content: scenario === 'legacy-launch' ? 'Started background job bg-1' : 'tests passed',
      ...(scenario === 'await' || scenario === 'wrong-command' ? {
        verifier_command_digest: createHash('sha256').update(exactCommand).digest('hex'),
        verifier_stdout_digest: 'b'.repeat(64),
      } : {}),
    })
    if (scenario === 'legacy-launch') terminal()
    if (scenario === 'acknowledged-launch') appendSessionEvent(log, { ...call, kind: 'background_acknowledged' })
    recordVerifierAttempt(log, { ...call, command_preview: 'npm test', authoritative: true, exit_code: 0,
      receipt: { command: 'npm test', summary: 'passed', exit_code: 0, authority: true },
    })
    if (scenario !== 'legacy-launch') terminal()

    const reopened = parseSessionEventLog(serializeSessionEventLog(log), log.session_id)
    const authoritative = scenario === 'foreground' || scenario === 'await'
    assert.equal(projectLiveSession({ sessionLog: reopened }).verifier.authoritative, authoritative, scenario)
    const node = buildChatCausalEvidence(reopened.events).nodes.find(event => event.kind === 'verifier_attempt')
    assert.equal(node?.status, authoritative ? 'authoritative' : 'non_authoritative', scenario)
    assert.equal(projectRecordedVerifierChecks(reopened.events).length, authoritative ? 1 : 0, scenario)
    assert.equal(mapSessionEventsToCanonicalTurnEvents(reopened.events).filter(event =>
      event.type === 'verification_evaluated').length, authoritative ? 1 : 0, scenario)
  }
})

test('only the exact open command may acknowledge a job without claiming an exit', () => {
  const log = createSessionEventLog('jobs')
  const command = { turn_id: 't', tool_name: 'run_command', tool_call_id: 'launch', idempotency_key: 'key' }
  const ack = { ...command, kind: 'background_acknowledged' as const }
  const receive = () => recordModelInputReceipt(log, {
    turn_id: 't', inference_id: 'next', provider: 'openrouter', input_ref: 'thread_events.json',
    requested_model_id: 'fixture', normalized_model_id: 'fixture', sent_model_id: 'fixture',
    input_digest: 'c'.repeat(64), delivered_tool_call_ids: [command.tool_call_id],
  })
  recordToolProposed(log, command)
  assert.throws(() => appendSessionEvent(log, ack), /background acknowledgement/)
  recordToolStarted(log, command)
  assert.throws(receive, /no prior terminal result/)
  for (const patch of [{ tool_call_id: 'other' }, { turn_id: 'other' }, { idempotency_key: 'other' },
    { tool_name: 'read_file' }, { exit_code: 0 }, { session_id: 'other' }]) {
    assert.throws(() => appendSessionEvent(log, { ...ack, ...patch }), /background acknowledgement/)
  }
  const record = appendSessionEvent(log, ack)
  assert.throws(() => appendSessionEvent(log, ack), /background acknowledgement/)
  receive()
  const serialized = serializeSessionEventLog(log)
  for (const patch of [{ turn_id: 'other' }, { tool_name: 'read_file' }, { exit_code: 0 }]) {
    const changed = serialized.replace(JSON.stringify(record), JSON.stringify({ ...record, ...patch }))
    assert.notEqual(changed, serialized)
    assert.throws(() => parseSessionEventLog(changed), /background acknowledgement/)
  }
  const restored = parseSessionEventLog(serialized)
  assert.deepEqual(interruptedToolIdempotencyKeys(restored), [command.idempotency_key])
  const [cancelled] = markInterruptedToolsOnResume(restored)
  assert.ok(cancelled?.kind === 'tool_cancelled' && cancelled.recovery_state === 'TOOL_OUTCOME_UNKNOWN')
  assert.deepEqual(markInterruptedToolsOnResume(restored), [])
  assert.equal(hasUnsettledCommand(restored), true)
  recordToolTerminal(log, { ...command, exit_code: 0 })
  assert.deepEqual(interruptedToolIdempotencyKeys(log), [])
  assert.equal(hasUnsettledCommand(log), false)
  assert.throws(() => appendSessionEvent(log, ack), /background acknowledgement/)
  const other = { ...command, tool_name: 'read_file', tool_call_id: 'read', idempotency_key: 'r' }
  recordToolProposed(log, other)
  recordToolStarted(log, other)
  assert.throws(() => appendSessionEvent(log, { ...ack, ...other }), /background acknowledgement/)
})

test('a separate completed call cannot settle a historical command that reused its key', () => {
  const log = createSessionEventLog('old-lifecycle')
  const start = { idempotency_key: 'reused', tool_name: 'run_command', tool_call_id: 'command', turn_id: 'initial' }
  const read = { idempotency_key: 'reused', tool_name: 'read_file', tool_call_id: 'read', turn_id: 'other' }
  const digest = operationFingerprint(start.tool_name, command)
  recordToolProposed(log, { ...start, args_digest: digest })
  recordToolStarted(log, start)
  recordToolProposed(log, read)
  recordToolStarted(log, read)
  recordToolTerminal(log, { ...read, exit_code: 0 })
  const cold = parseSessionEventLog(serializeSessionEventLog(log))
  assert.deepEqual(interruptedToolIdempotencyKeys(cold), ['reused'])
  assert.deepEqual(interruptedToolRecoveries(cold).map(e => e.toolCallId), ['command'])
  const [cancelled] = markInterruptedToolsOnResume(cold)
  assert.ok(cancelled?.kind === 'tool_cancelled' && cancelled.turn_id === start.turn_id &&
    cancelled.tool_call_id === start.tool_call_id && cancelled.args_digest === digest)
  assert.equal(hasUnsettledCommand(cold), true)
  assert.deepEqual(markInterruptedToolsOnResume(cold), [])
  assert.equal(hasUnsettledCommand(parseSessionEventLog(serializeSessionEventLog(cold))), true)
})

test('explicit foreground defaults do not create a new operation after an unknown effect', () => {
  for (const defaults of [{ cwd: '.' }, { background: false }, { detached: false },
    { cwd: '.', background: false, detached: false }]) {
    assert.equal(operationFingerprint('run_command', command),
      operationFingerprint('run_command', { ...command, ...defaults }))
  }
  for (const different of [{ cwd: 'other' }, { cwd: 'link/..' }, { background: true },
    { command: 'npm run deploy' }]) {
    assert.notEqual(operationFingerprint('run_command', command),
      operationFingerprint('run_command', { ...command, ...different }))
  }
  assert.notEqual(operationFingerprint('write_file', { path: '.', content: 'x' }),
    operationFingerprint('write_file', { content: 'x' }))
})

test('legacy default-spelled digests remain fenced and authorize only their exact stored record', () => {
  const legacy = createHash('sha256')
    .update('run_command\n{"background":false,"command":"npm test","cwd":".","type":"run_command"}')
    .digest('hex')
  const candidates = operationFingerprintCandidates('run_command', command)
  assert.ok(candidates.includes(legacy))
  const log = createSessionEventLog('restored-effects')
  recordToolProposed(log, { turn_id: 'old', tool_call_id: 'call-old', tool_name: 'run_command',
    idempotency_key: 'old-effect', effect_class: 'non_idempotent_local_effect', args_digest: legacy })
  recordToolStarted(log, { turn_id: 'old', tool_call_id: 'call-old', tool_name: 'run_command',
    idempotency_key: 'old-effect', effect_class: 'non_idempotent_local_effect' })
  recordToolTerminal(log, { turn_id: 'old', tool_call_id: 'call-old', tool_name: 'run_command',
    idempotency_key: 'old-effect', cancelled: true, recovery_state: 'TOOL_OUTCOME_UNKNOWN',
    effect_class: 'non_idempotent_local_effect', args_digest: legacy })
  assert.equal(requiresRecoveredOutcomeReconciliation(log, candidates), true)
  assert.equal(recoveredOutcomeReconciliationFingerprint(log, candidates, 'old-effect'), legacy)
  assert.equal(recoveredOutcomeReconciliationFingerprint(log, candidates, 'other-effect'), undefined)
  assert.equal(requiresRecoveredOutcomeReconciliation(log,
    operationFingerprintCandidates('run_command', { ...command, cwd: 'other' })), false)
  recordRecoveredOutcomeReconciled(log, { turn_id: 'new', recovered_idempotency_key: 'old-effect',
    operation_fingerprint: legacy, reconciliation_ref: 'checked-effect' })
  assert.equal(requiresRecoveredOutcomeReconciliation(log, candidates), false)
})
