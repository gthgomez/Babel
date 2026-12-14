import assert from 'node:assert/strict'
import test from 'node:test'
import type { FinalRevisionWitnessV1 } from '../authority/finalRevision.js'
import { deriveDeliveryStatus, historicalDeliveryStatus, isDeliveryStatus } from './deliveryStatus.js'
import { createExecutorKernel } from './kernel.js'
import type { ExecutorCompletionInput, ExecutorVerifierReceipt } from './contracts.js'

const current: FinalRevisionWitnessV1 = {
  schema_version: 1, contract: 'final-revision-v1', status: 'verified',
  candidate: { schema_version: 1, contract: 'final-revision-v1', scope: { kind: 'repository' },
    git_commit_hash: null, composite_tree_hash: 'a'.repeat(64), captured_at: 1 },
  verified_against: 'required_verifier', stale_paths: [], unverified_paths: [], reason: null,
}

test('a current patch is reviewable independently of missing behavioral evidence', () => {
  const result = deriveDeliveryStatus({ outcome: 'UNVERIFIED_PATCH', hasChanges: true,
    finalRevision: current, reason: 'acceptance_missing' })
  assert.equal(result.ready_for_review, true)
  assert.equal(result.behavior_verified, false)
  assert.equal(result.verification_reason, 'acceptance_missing')
  assert.equal(isDeliveryStatus(result), true)
})

test('verified behavior requires the authoritative outcome and a current candidate', () => {
  assert.equal(deriveDeliveryStatus({ outcome: 'VERIFIED_COMPLETE', hasChanges: true,
    finalRevision: current, reason: 'accepted' }).behavior_verified, true)
  for (const status of ['stale', 'unavailable'] as const) {
    const result = deriveDeliveryStatus({ outcome: 'VERIFIED_COMPLETE', hasChanges: true,
      finalRevision: { ...current, status }, reason: status })
    assert.equal(result.behavior_verified, false)
    assert.equal(result.ready_for_review, false)
  }
  assert.equal(deriveDeliveryStatus({ outcome: 'VERIFIED_COMPLETE', hasChanges: true,
    reason: 'missing_revision' }).behavior_verified, false)
})

test('failed checks, uncertain effects and integrity errors cannot produce a ready badge', () => {
  for (const flag of ['failedRequiredCheck', 'unresolvedEffects', 'integrityErrors'] as const) {
    const result = deriveDeliveryStatus({ outcome: 'VERIFIED_COMPLETE', hasChanges: true,
      finalRevision: current, reason: flag, [flag]: true })
    assert.equal(result.ready_for_review, false)
    assert.equal(result.behavior_verified, false)
  }
  for (const outcome of ['CANCELLED', 'AGENT_FAILURE', 'BUDGET_EXHAUSTED', 'BLOCKED_POLICY'] as const) {
    assert.equal(deriveDeliveryStatus({ outcome, hasChanges: true,
      finalRevision: current, reason: outcome }).ready_for_review, false)
  }
})

test('historical metadata and a no-change answer never fabricate a ready patch', () => {
  const result = deriveDeliveryStatus({ outcome: 'NO_CHANGE_REQUIRED', hasChanges: false,
    finalRevision: current, reason: 'inspected' })
  assert.equal(result.ready_for_review, false)
  assert.equal(result.behavior_verified, false)
  const historic = historicalDeliveryStatus(deriveDeliveryStatus({ outcome: 'VERIFIED_COMPLETE', hasChanges: true,
    finalRevision: current, reason: 'accepted' }))
  assert.equal(historic.behavior_verified, false)
  assert.equal(historic.ready_for_review, false)
  assert.equal(historic.revision, current.candidate!.composite_tree_hash)
  assert.equal(isDeliveryStatus({ ...historic, behavior_verified: 'yes' }), false)
})

test('shared completion retains unresolved effects even with a current byte witness', () => {
  const kernel = createExecutorKernel('chat')
  const input: ExecutorCompletionInput = {
    mode: 'chat', requestedOutcome: 'UNVERIFIED_PATCH', hasWrite: true,
    verificationPolicy: 'required', toolCallLog: [],
    finalRevision: { ...current, status: 'unverified', reason: 'verifier_missing' },
  }
  const settled = { tool: 'write_file', target: 'output.txt', exit_code: 0,
    effect_status: 'confirmed_change' as const }
  assert.equal(kernel.completion.decide({ ...input, toolCallLog: [settled] }).delivery?.ready_for_review, true)
  for (const evidence of [
    { effect_status: 'indeterminate' as const },
    { retry_forbidden: true },
    { processExecuted: true, processCompleted: false },
  ]) {
    const rows = [{ ...settled, ...evidence }]
    const result = kernel.completion.decide({ ...input, toolCallLog: rows })
    assert.equal(result.finalOutcome, 'UNVERIFIED_PATCH')
    assert.equal(result.delivery?.ready_for_review, false)
    assert.equal(result.delivery?.behavior_verified, false)
    assert.equal(result.reason, 'completion_downgraded:unresolved_operation_effect')
    const noChange = kernel.completion.decide({ ...input, hasWrite: false,
      requestedOutcome: 'NO_CHANGE_REQUIRED', finalRevision: current, toolCallLog: rows })
    assert.equal(noChange.allowed, false)
    assert.equal(noChange.finalOutcome, 'UNVERIFIED_PATCH')
    const denied = kernel.completion.decide({ ...input, toolCallLog: [settled,
      { ...rows[0]!, preDispatchNoEffect: true }] })
    assert.equal(denied.delivery?.ready_for_review, true, 'a proven pre-dispatch denial did not start an effect')
  }
})

test('review readiness follows current required checks, independent of the last display receipt', () => {
  const kernel = createExecutorKernel('chat')
  const input: ExecutorCompletionInput = {
    mode: 'chat', requestedOutcome: 'UNVERIFIED_PATCH', hasWrite: true,
    verificationPolicy: 'required', requiredVerifierCommands: ['node --test required.test.cjs'],
    toolCallLog: [{ tool: 'write_file', target: 'output.txt', effect_status: 'confirmed_change' }],
    finalRevision: { ...current, status: 'unverified', reason: 'verifier_missing' },
  }
  const receipt: ExecutorVerifierReceipt = {
    receiptId: 'fixture', command: 'node --test optional.test.cjs', exitCode: 1,
    authority: false, authoritySource: 'built_in_runner', capturedAt: 2, stale: false,
    boundRevision: { gitCommitHash: null, compositeTreeHash: 'a'.repeat(64), fileHashes: {}, capturedAt: 1 },
  }
  const result = kernel.completion.decide({ ...input, lastVerifierReceipt: receipt })
  assert.equal(result.delivery?.ready_for_review, true)
  assert.equal(result.delivery?.behavior_verified, false)
  const required = { ...receipt, command: 'node --test required.test.cjs', authority: true }
  assert.equal(kernel.completion.decide({ ...input, lastVerifierReceipt: required }).delivery?.ready_for_review, false)
  assert.equal(kernel.completion.decide({ ...input, lastVerifierReceipt: { ...required, stale: true } }).delivery?.ready_for_review, true)
  assert.equal(kernel.completion.decide({ ...input, executedVerifierLedger: [required], lastVerifierReceipt: receipt }).delivery?.ready_for_review, false)
})
