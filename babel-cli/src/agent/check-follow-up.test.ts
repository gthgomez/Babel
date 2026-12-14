import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createSessionEventLog, recordCompletionDecision, recordMutationBatch, recordPolicyIntervened,
  recordToolProposed, recordToolStarted, recordToolTerminal, recordVerifierAttempt, recordWorkingStateSnapshot,
} from './sessionEvents.js'
import { createWorkingState } from './codingLoop/workingState.js'
import { checkFollowUp, focusedCheckAction } from './check-follow-up.js'
import { HOST_CHECK_UNAVAILABLE } from './host-check-reasons.js'

test('show the failing test only for its settled command, call and current workspace', () => {
  const log = createSessionEventLog('session')
  const receipt = { command: 'npm test', exit_code: 1, summary: 'red', authority: true,
    host_check: { kind: 'private-node-snapshot' as const, environment_policy: 'private-node-offline-v1' as const, tool_call_id: 'check', inputs_digest: 'f'.repeat(64) } }
  const state = createWorkingState('Fix checkout')
  state.failureSurface = {
    kind: 'TEST_FAILURE', causality: 'unknown', changedSincePrevious: false, verifierId: 'npm test', exitCode: 1, errorSignature: 'failure',
    failingTests: ['free shipping at 50'], failingFiles: ['checkout.test.js'], evidenceRefs: [],
  }
  const tool = { turn_id: 'turn', tool_call_id: 'check', tool_name: 'test_run' }
  recordToolProposed(log, tool)
  recordToolStarted(log, tool)
  recordPolicyIntervened(log, 'turn', { source: 'completion_gate', action: 'host_check_snapshot', detail: 'check' })
  const red = { ...tool, authoritative: true, command_preview: 'npm test', receipt, exit_code: 1 }
  recordVerifierAttempt(log, red)
  recordWorkingStateSnapshot(log, state, 'turn')
  assert.deepEqual(checkFollowUp(log.events), {})
  recordToolTerminal(log, { ...tool, exit_code: 1 })
  assert.equal(checkFollowUp(log.events).snapshot, true)
  assert.match(checkFollowUp(log.events).failure ?? '', /free shipping at 50/)
  recordMutationBatch(log, 'turn', { paths: ['checkout.js'], changed_bytes: 1, status: 'committed' })
  assert.deepEqual(checkFollowUp(log.events), {})
  recordVerifierAttempt(log, { ...red, tool_call_id: 'other', receipt: { ...receipt, stale: true } })
  recordWorkingStateSnapshot(log, state, 'turn')
  assert.deepEqual(checkFollowUp(log.events), {})
  recordVerifierAttempt(log, { ...red, exit_code: 0, tool_call_id: 'fresh', receipt: { ...receipt, exit_code: 0 } })
  assert.deepEqual(checkFollowUp(log.events), {})
})

test('only trusted automatic check reasons and the final uncovered behavior are shown', () => {
  const log = createSessionEventLog('session')
  const unavailable = { source: 'completion_gate', action: 'host_check_unavailable' }
  recordPolicyIntervened(log, 'turn', { ...unavailable, detail: 'untrusted output' })
  assert.deepEqual(checkFollowUp(log.events), {})
  recordPolicyIntervened(log, 'turn', { ...unavailable, detail: HOST_CHECK_UNAVAILABLE[2] })
  assert.equal(checkFollowUp(log.events).unavailable, HOST_CHECK_UNAVAILABLE[2])
  const missing = {
    requestedOutcome: 'VERIFIED_COMPLETE', finalOutcome: 'UNVERIFIED_PATCH', allowed: false,
    reason: 'unbound', evidenceRefs: [], policyVersion: '1',
  }
  recordCompletionDecision(log, 'turn', { ...missing, acceptanceEvidence: [{
    requirement_id: 'checkout', description: 'Calculate\nshipping', required: true, status: 'missing',
    proof_plan: 'propose_focused_check', evidence_refs: [],
  }] })
  assert.match(focusedCheckAction(log.events) ?? '', /Calculate shipping/)
  assert.match(focusedCheckAction(log.events) ?? '', /Start a new task that names the expected result and an existing test/)
  recordCompletionDecision(log, 'turn', { ...missing, finalOutcome: 'AGENT_FAILURE' })
  assert.equal(focusedCheckAction(log.events), undefined)
})
