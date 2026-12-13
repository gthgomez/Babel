import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { operationFingerprint, operationFingerprintCandidates } from './sessionEventCausality.js'
import {
  createSessionEventLog, recordToolProposed, recordToolStarted, recordToolTerminal,
  recordRecoveredOutcomeReconciled, requiresRecoveredOutcomeReconciliation,
  recoveredOutcomeReconciliationFingerprint,
  interruptedToolIdempotencyKeys, interruptedToolRecoveries, hasUnsettledCommand, markInterruptedToolsOnResume,
  parseSessionEventLog, serializeSessionEventLog,
} from './sessionEvents.js'

const command = { type: 'run_command', command: 'npm test' }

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
