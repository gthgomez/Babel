import assert from 'node:assert/strict'
import test from 'node:test'
import type { ProviderMessage } from '../runners/base.js'
import { withSessionRecoveryGuidance } from './chatRecoveryGuidance.js'
import { createSessionEventLog, markInterruptedToolsOnResume, recordToolProposed, recordToolStarted,
  recordToolTerminal, resumedToolRecoveryGuidance, shouldSkipToolReExec } from './sessionEvents.js'

test('unknown physical outcomes reach canonical context as controller advice without replay authority', () => {
  const log = createSessionEventLog('recovery-context')
  const source: ProviderMessage[] = [{ role: 'system', content: 'Policy' }, { role: 'user', content: 'Continue.' }]
  assert.equal(withSessionRecoveryGuidance(source, log), source)
  const operation = { turn_id: 'prior', tool_call_id: 'effect', tool_name: 'run_command',
    idempotency_key: 'effect', effect_class: 'non_idempotent_local_effect' as const }
  recordToolProposed(log, operation)
  recordToolStarted(log, operation)
  markInterruptedToolsOnResume(log)
  const snapshot = JSON.stringify(log)
  const result = withSessionRecoveryGuidance(source, log)
  assert.deepEqual(source, [{ role: 'system', content: 'Policy' }, { role: 'user', content: 'Continue.' }])
  assert.equal(JSON.stringify(log), snapshot)
  assert.equal(result.at(-1)?.role, 'user')
  assert.equal(result[1]?.role, 'assistant')
  assert.equal(result[1]?.provenance, 'controller')
  assert.equal(result[1]?.authoritative, false)
  assert.match(result[1]?.content ?? '', /RESUME_REPAIR/)
  assert.match(result[1]?.content ?? '', /TOOL_OUTCOME_UNKNOWN/)
  assert.match(result[1]?.content ?? '', /manual_review_no_auto_retry/)
  assert.equal(shouldSkipToolReExec(log, 'effect'), true)
})

test('settled no-effect read feedback needs no repair warning; interrupted and ambiguous lifecycles stay visible', () => {
  const base = createSessionEventLog('read-feedback')
  const operation = { turn_id: 'turn', tool_call_id: 'read', tool_name: 'read_file',
    idempotency_key: 'read', effect_class: 'read_only' as const }
  recordToolProposed(base, operation)
  recordToolTerminal(base, { ...operation, cancelled: true,
    reason: 'pre_dispatch_denied_or_invalid', recovery_state: 'TOOL_NOT_STARTED' })
  assert.equal(resumedToolRecoveryGuidance(base), null)
  assert.equal(shouldSkipToolReExec(base, 'read'), true)
  for (const started of [false, true]) {
    const log = createSessionEventLog('interrupted-read-' + started)
    recordToolProposed(log, operation)
    if (started) recordToolStarted(log, operation)
    markInterruptedToolsOnResume(log)
    assert.match(resumedToolRecoveryGuidance(log) ?? '', started ? /TOOL_OUTCOME_UNKNOWN/ : /TOOL_NOT_STARTED/)
  }
  // These malformed projections are independently rejected by durable causal
  // admission. Even if supplied directly, advice must not hide their ambiguity.
  for (const scenario of ['unknown', 'started', 'missing', 'reused', 'mislabeled', 'different-turn'] as const) {
    const log = structuredClone(base)
    const proposal = log.events[0]!
    const terminal = log.events[1]!
    if (scenario === 'unknown') Object.assign(terminal, { recovery_state: 'TOOL_OUTCOME_UNKNOWN' })
    if (scenario === 'started') log.events.splice(1, 0, { ...proposal, kind: 'tool_started' } as never)
    if (scenario === 'missing') log.events.shift()
    if (scenario === 'reused') log.events.push({ ...proposal, tool_call_id: 'other' } as never)
    if (scenario === 'mislabeled') for (const event of log.events) Object.assign(event, { tool_name: 'run_command' })
    if (scenario === 'different-turn') Object.assign(terminal, { turn_id: 'other-turn' })
    const before = JSON.stringify(log)
    assert.match(resumedToolRecoveryGuidance(log) ?? '', /RESUME_REPAIR/, scenario)
    assert.equal(shouldSkipToolReExec(log, 'read'), true, 'advice cannot change replay rules')
    assert.equal(JSON.stringify(log), before)
  }
})

test('a known denied mutation is feedback while missing, reused, or started identities retain recovery barriers', () => {
  const base = createSessionEventLog('denied-write-feedback')
  const operation = { turn_id: 'turn', tool_call_id: 'write', tool_name: 'write_file',
    idempotency_key: 'write', effect_class: 'reconcilable_mutation' as const }
  recordToolProposed(base, operation)
  recordToolTerminal(base, { ...operation, cancelled: true, preDispatchNoEffect: true,
    reason: 'pre_dispatch_denied_or_invalid', recovery_state: 'TOOL_NOT_STARTED' })
  assert.equal(resumedToolRecoveryGuidance(base), null)
  assert.equal(shouldSkipToolReExec(base, 'write'), true)
  for (const scenario of ['missing marker', 'unknown', 'started', 'missing proposal', 'reused', 'mislabeled', 'different turn'] as const) {
    const log = structuredClone(base)
    const proposal = log.events[0]!
    const terminal = log.events[1]!
    if (scenario === 'missing marker') delete (terminal as { preDispatchNoEffect?: true }).preDispatchNoEffect
    if (scenario === 'unknown') Object.assign(terminal, { recovery_state: 'TOOL_OUTCOME_UNKNOWN' })
    if (scenario === 'started') log.events.splice(1, 0, { ...proposal, kind: 'tool_started' } as never)
    if (scenario === 'missing proposal') log.events.shift()
    if (scenario === 'reused') log.events.push({ ...proposal, tool_call_id: 'other' } as never)
    if (scenario === 'mislabeled') Object.assign(terminal, { effect_class: 'read_only' })
    if (scenario === 'different turn') Object.assign(terminal, { turn_id: 'other-turn' })
    const snapshot = JSON.stringify(log)
    assert.match(resumedToolRecoveryGuidance(log) ?? '', /RESUME_REPAIR/, scenario)
    assert.equal(shouldSkipToolReExec(log, 'write'), true)
    assert.equal(JSON.stringify(log), snapshot)
  }
})
