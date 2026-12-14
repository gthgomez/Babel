import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { applyWorkingStateEvent, createWorkingState, formatWorkingStateBlock, recordControllerRecoveryStrategy, restoreWorkingStateSnapshot } from './workingState.js'
import { actualRecoveryEdit, admitObservedEdit, admitRecoveryPlan, formatRecoveryPlanRejection, recoveryObservationId } from './recoveryPlan.js'
import { createSessionEventLog, parseSessionEventLog, recordWorkingStateSnapshot, serializeSessionEventLog } from '../sessionEvents.js'
import { ChatToolActionSchema, buildChatToolDefinitions } from '../chatToolDefinitions.js'
import { parseTextToolTurn } from '../textToolParser.js'

const recoveryModule = new URL('./recoveryPlan.ts', import.meta.url).href
const toolsModule = new URL('../chatToolDefinitions.ts', import.meta.url).href
const decisionModule = new URL('../chatDecisionRequest.ts', import.meta.url).href
const choiceModule = new URL('../decisionChoice.ts', import.meta.url).href

for (const entry of ['./recoveryPlan.ts', '../sessionEvents.ts', '../taskObjectiveLifecycle.ts',
  '../verificationDecisionApproval.ts', '../chatDecisionRequest.ts', '../chatToolDefinitions.ts']) {
  test(`recovery schema initializes from ${entry} in a fresh process`, () => {
    const script = `
      import assert from 'node:assert/strict'
      await import(${JSON.stringify(new URL(entry, import.meta.url).href)})
      const { RecoveryPlanProposalSchema } = await import(${JSON.stringify(recoveryModule)})
      const { ChatToolActionSchema } = await import(${JSON.stringify(toolsModule)})
      const decision = await import(${JSON.stringify(decisionModule)})
      const choice = await import(${JSON.stringify(choiceModule)})
      assert.equal(decision.matchesDecisionChoice, choice.matchesDecisionChoice)
      assert.equal(decision.decisionHasExecutionLimits, choice.decisionHasExecutionLimits)
      const proposal = {
        schemaVersion: 2, recoveryGateRef: 'a'.repeat(32), workspaceRevision: 'revision',
        hypothesisClass: 'logic', targetIdentities: ['parser.ts'], actionFamily: 'write_file',
        criterionId: 'node --test parser.test.mjs', supportingObservationIds: ['a'.repeat(16)],
      }
      assert.equal(RecoveryPlanProposalSchema.safeParse(proposal).success, true)
      assert.equal(RecoveryPlanProposalSchema.safeParse({ ...proposal, targetIdentities: [] }).success, false)
      const write = { type: 'write_file', path: 'parser.ts', content: 'change', repair_plan: proposal }
      assert.equal(ChatToolActionSchema.safeParse(write).success, true)
      assert.equal(ChatToolActionSchema.safeParse({ ...write, repair_plan: { ...proposal, recoveryGateRef: '' } }).success, false)
      assert.equal(choice.matchesDecisionChoice(['Approve local checks', 'Stop'], 'Approve local checks'), true)
      assert.equal(choice.matchesDecisionChoice(['Approve local checks', 'Stop'], 'Approve'), false)
      assert.equal(choice.decisionHasExecutionLimits('Do not run checks', 'choice'), true)
    `
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const result = spawnSync(process.execPath, [
      '--import', new URL('../../testinfra/register-no-ambient-inference.mjs', import.meta.url).href,
      '--import', import.meta.resolve('tsx'), '--input-type=module', '--eval', script,
    ], { encoding: 'utf8', env, timeout: 30_000, windowsHide: true })
    assert.equal(result.status, 0, `${entry}: ${result.error?.message ?? ''}\n${result.stdout}\n${result.stderr}`)
  })
}

const binding = {
  schemaVersion: 2 as const, taskId: 'task', contractHash: 'contract', sessionId: 'session',
  repositoryIdentity: '/repo', workspaceRevision: 'revision-A', executionContextHash: 'context',
}

function readyState() {
  let state = applyWorkingStateEvent(createWorkingState('repair parser'), {
    type: 'mutation', path: 'src/parser.ts', fingerprint: 'failed-exact',
    canonicalFingerprint: 'failed-canonical',
  })
  state = applyWorkingStateEvent(state, {
    type: 'verifier', identity: 'npm test', exitCode: 1, summary: 'parser red',
  })
  state = applyWorkingStateEvent(state, {
    type: 'recovery_gate', failureSignature: 'parser-red', requiredEvidence: 'inspect parser',
    failingTargets: ['src/parser.ts'], binding,
    mutationFingerprint: 'failed-exact',
  })
  state = applyWorkingStateEvent(state, {
    type: 'add_evidence', evidence: 'read_file:src/parser.ts#call-1', discriminating: true,
    provenance: {
      tool: 'read_file', target: 'src/parser.ts', failureSignature: 'parser-red',
      binding, observationDigest: 'parser-content', window: { startLine: 1, endLine: 1, totalLines: 1, completeFile: true, byteTruncated: false },
    },
  })
  return state
}

function proposal(state = readyState()) {
  return {
    schemaVersion: 2 as const,
    recoveryGateRef: state.recoveryGate!.recoveryGateRef,
    workspaceRevision: 'revision-A',
    hypothesisClass: 'logic' as const,
    targetIdentities: ['src/parser.ts'], actionFamily: 'str_replace' as const,
    criterionId: 'npm test',
    supportingObservationIds: state.recoveryGate!.observedKeys!.map(recoveryObservationId),
  }
}

const changedEdit = { actionFamily: 'str_replace' as const, targetIdentities: ['src/parser.ts'], editFingerprint: 'changed-canonical', exactFingerprint: 'changed-exact' }

test('an inspection and changed hypothesis text do not admit a repair', () => {
  let state = readyState()
  assert.equal(state.recoveryGate?.satisfied, true)
  state = recordControllerRecoveryStrategy(state, { target: 'src/parser.ts', evidence: 'read_file:src/parser.ts' })
  state = applyWorkingStateEvent(state, { type: 'set_hypothesis', hypothesis: 'a different explanation' })
  assert.equal(state.recoveryGate?.planAdmitted, false)
  assert.equal(state.recoveryGate?.strategyChanged, false)
})

test('controller admits only a scoped plan backed by the observed candidate', () => {
  const state = readyState()
  const valid = admitRecoveryPlan(state, proposal(state), changedEdit, binding)
  assert.equal(valid.admitted, true)
  assert.equal(valid.state.recoveryGate?.planAdmitted, true)
  assert.equal(valid.state.recoveryGate?.admittedPlan?.editFingerprint, 'changed-canonical')
  for (const field of ['taskId', 'contractHash', 'sessionId', 'repositoryIdentity', 'workspaceRevision', 'executionContextHash'] as const) {
    const denied = admitRecoveryPlan(state, proposal(state), changedEdit, { ...binding, [field]: `wrong-${field}` })
    assert.equal(denied.admitted, false, `changed ${field} cannot reuse this gate`)
    assert.equal(denied.state, state)
  }
  for (const altered of [
    { workspaceRevision: 'revision-B' },
    { recoveryGateRef: '0'.repeat(32) },
    { targetIdentities: ['src/other.ts'] },
    { criterionId: 'different test' },
    { supportingObservationIds: ['invented'] },
    { supportingObservationIds: ['0123456789abcdef'] },
    { actionFamily: 'write_file' },
  ]) {
    const denied = admitRecoveryPlan(state, { ...proposal(state), ...altered } as ReturnType<typeof proposal>, changedEdit, binding)
    assert.equal(denied.admitted, false, JSON.stringify(altered))
  }
})

test('a test label cannot replace the exact verifier criterion and the rejection identifies that mismatch', () => {
  const state = readyState()
  const rejected = admitRecoveryPlan(state, {...proposal(state),criterionId:'parser adds values'},changedEdit,binding)
  assert.equal(rejected.admitted,false)
  assert.equal(rejected.reason,'criterion_identity_mismatch')
  assert.equal(rejected.state,state,'a rejected proposal consumes no evidence or mutation permit')
  assert.equal(admitRecoveryPlan(state,proposal(state),changedEdit,binding).admitted,true)
})

test('rejected recovery fields identify their exact mismatch without consuming the permit', () => {
  const state=readyState()
  for(const [alteration,reason] of [
    [{recoveryGateRef:'0'.repeat(32)},'recovery_gate_ref_mismatch'],
    [{workspaceRevision:'wrong'},'workspace_revision_mismatch'],
    [{targetIdentities:['src/parser.ts:parse']},'target_identity_mismatch'],
    [{actionFamily:'write_file'},'action_family_mismatch'],
  ] as const) {
    const rejected=admitRecoveryPlan(state,{...proposal(state),...alteration},changedEdit,binding)
    assert.equal(rejected.reason,reason);assert.equal(rejected.state,state)
    assert.match(formatRecoveryPlanRejection(state,reason,changedEdit),new RegExp(reason))
  }
  assert.match(formatRecoveryPlanRejection(state,'target_identity_mismatch',changedEdit),/target_identities_expected=\["src\/parser.ts"\]/)
  assert.match(formatRecoveryPlanRejection(state,'unsupported_observation'),new RegExp(state.recoveryGate!.readRecords![0]!.id))
  assert.match(formatRecoveryPlanRejection(state,'unsupported_observation'),/Current valid observation IDs:/)
  assert.match(formatRecoveryPlanRejection({...state,recoveryGate:{...state.recoveryGate!,permitConsumed:true}}),/Rerun the verifier/)
})

test('rendered recovery identities round-trip without truncation while prose stays bounded', () => {
  const longFailure = `1 failing doctest; expected "['first',\n 'second']" but received a wrapped representation\n${'diagnostic context '.repeat(14)}`
  const longRevision = `revision-${'r'.repeat(280)}`
  const longVerifier = `verifier-${'v'.repeat(280)}`
  const longBinding = { ...binding, workspaceRevision: longRevision }
  let state = applyWorkingStateEvent(createWorkingState('x'.repeat(400)), {
    type: 'verifier', identity: longVerifier, exitCode: 1, summary: 's'.repeat(400),
  })
  state = applyWorkingStateEvent(state, {
    type: 'recovery_gate', failureSignature: longFailure, requiredEvidence: 'inspect parser',
    failingTargets: ['src/parser.ts'], binding: longBinding, mutationFingerprint: 'failed-exact',
  })
  state = applyWorkingStateEvent(state, {
    type: 'add_evidence', evidence: 'read_file:src/parser.ts#call-1', discriminating: true,
    provenance: {
      tool: 'read_file', target: 'src/parser.ts', failureSignature: longFailure,
      binding: longBinding, observationDigest: 'parser-content', window: { startLine: 1, endLine: 1, totalLines: 1, completeFile: true, byteTruncated: false },
    },
  })

  const rendered = formatWorkingStateBlock(state)
  const field = (name: string) => {
    const line = rendered.split('\n').find((value) => value.startsWith(`  ${name}: `))
    assert.ok(line, `missing ${name}`)
    return JSON.parse(line.slice(name.length + 4)) as string
  }
  const parsedFailure = field('recovery_failure')
  const parsedRevision = field('recovery_revision')
  const parsedVerifier = field('last_verifier_identity')
  const parsedRecoveryGateRef = field('recovery_gate_ref')
  assert.equal(parsedFailure, longFailure)
  assert.equal(parsedRevision, longRevision)
  assert.equal(parsedVerifier, longVerifier)
  assert.equal(parsedRecoveryGateRef, state.recoveryGate!.recoveryGateRef)
  assert.ok(rendered.includes(JSON.stringify('x'.repeat(240))))
  assert.ok(!rendered.includes('x'.repeat(241)))

  const legacyState = applyWorkingStateEvent(createWorkingState(), {
    type: 'verifier', identity: 'npm test', exitCode: 1, summary: 'parser red',
  })
  const legacyVerifier = formatWorkingStateBlock(legacyState).split('\n')
    .find((line) => line.startsWith('  last_verifier: '))
  assert.ok(legacyVerifier)
  assert.equal(legacyVerifier.slice('  last_verifier: '.length).split(' exit=')[0], 'npm test')

  const actual = { ...changedEdit }
  const proposalFromRendered = {
    ...proposal(state), recoveryGateRef: parsedRecoveryGateRef, workspaceRevision: parsedRevision,
    criterionId: parsedVerifier,
  }
  assert.equal(admitRecoveryPlan(state, proposalFromRendered, actual, longBinding).admitted, true)
  assert.equal(admitRecoveryPlan(state, {
    ...proposalFromRendered,
    // A normalized diagnostic echo is not authority; the active host gate and
    // its read records remain the source of truth.
    failureSignature: parsedFailure.replaceAll('f', 'F').replaceAll('\n', ' '),
  }, actual, longBinding).admitted, true)
  for (const altered of [
    { ...proposalFromRendered, recoveryGateRef: `${parsedRecoveryGateRef}x` },
    { ...proposalFromRendered, workspaceRevision: `${parsedRevision}x` },
    { ...proposalFromRendered, criterionId: `${parsedVerifier}x` },
  ]) {
    assert.equal(admitRecoveryPlan(state, altered, actual, longBinding).admitted, false)
  }
})

test('recovery gate references persist for the same red and rotate on a new failure episode', () => {
  const state = readyState()
  const previousRef = state.recoveryGate!.recoveryGateRef
  const sameRed = applyWorkingStateEvent(state, {
    type: 'recovery_gate', failureSignature: 'parser-red', binding,
    requiredEvidence: 'inspect again',
  })
  assert.equal(sameRed.recoveryGate?.recoveryGateRef, previousRef)
  let newFailure = applyWorkingStateEvent(state, {
    type: 'recovery_gate', failureSignature: 'parser-red with different output', binding,
    requiredEvidence: 'inspect the new failure',
  })
  assert.match(newFailure.recoveryGate?.recoveryGateRef ?? '', /^[0-9a-f]{32}$/)
  assert.notEqual(newFailure.recoveryGate?.recoveryGateRef, previousRef)
  assert.equal(newFailure.recoveryGate?.satisfied, false)
  newFailure = applyWorkingStateEvent(newFailure, {
    type: 'add_evidence', evidence: 'read_file:src/parser.ts#new-call', discriminating: true,
    provenance: {
      tool: 'read_file', target: 'src/parser.ts', failureSignature: 'parser-red with different output',
      binding, observationDigest: 'new-parser-content',
      window: { startLine: 1, endLine: 1, totalLines: 1, completeFile: true, byteTruncated: false },
    },
  })
  assert.equal(newFailure.recoveryGate?.satisfied, true)
  assert.equal(admitRecoveryPlan(state, proposal(state), changedEdit, binding).admitted, true)
  assert.equal(admitRecoveryPlan(newFailure, proposal(state), changedEdit, binding).reason, 'recovery_gate_ref_mismatch')
  assert.equal(admitRecoveryPlan(newFailure, proposal(newFailure), changedEdit, binding).admitted, true)

  const changedCandidateBinding = { ...binding, workspaceRevision: 'revision-B' }
  let changedCandidate = applyWorkingStateEvent(state, {
    type: 'recovery_gate', failureSignature: 'parser-red', binding: changedCandidateBinding,
    requiredEvidence: 'inspect the new candidate',
  })
  changedCandidate = applyWorkingStateEvent(changedCandidate, {
    type: 'add_evidence', evidence: 'read_file:src/parser.ts#candidate-B', discriminating: true,
    provenance: {
      tool: 'read_file', target: 'src/parser.ts', failureSignature: 'parser-red',
      binding: changedCandidateBinding, observationDigest: 'candidate-B-content',
      window: { startLine: 1, endLine: 1, totalLines: 1, completeFile: true, byteTruncated: false },
    },
  })
  assert.notEqual(changedCandidate.recoveryGate?.recoveryGateRef, previousRef)
  assert.equal(changedCandidate.recoveryGate?.satisfied, true)
  assert.equal(admitRecoveryPlan(changedCandidate, proposal(state), changedEdit, changedCandidateBinding).reason,
    'recovery_gate_ref_mismatch')
})

test('an unbound recovery gate never admits a plan even when its display reference is copied', () => {
  const unbound = applyWorkingStateEvent(createWorkingState('repair'), {
    type: 'recovery_gate', failureSignature: 'red', requiredEvidence: 'inspect',
  })
  const copied = {
    ...proposal(readyState()), recoveryGateRef: unbound.recoveryGate!.recoveryGateRef!,
  }
  const denied = admitRecoveryPlan(unbound, copied, changedEdit, null)
  assert.equal(denied.admitted, false)
  assert.equal(denied.reason, 'unbound_or_missing_plan')
  assert.equal(denied.state, unbound)
})

test('same edit and changed prose cannot reopen the failed strategy', () => {
  const state = readyState()
  assert.equal(admitRecoveryPlan(state, proposal(state), {
    ...changedEdit, editFingerprint: 'failed-canonical', exactFingerprint: 'failed-exact',
  }, binding).admitted, false)
  assert.equal(admitRecoveryPlan(state, { ...proposal(state), hypothesisClass: 'data_flow' }, {
    ...changedEdit, editFingerprint: 'failed-canonical', exactFingerprint: 'failed-exact',
  }, binding).admitted, false)
})

test('admitted repair is single-use and a later candidate cannot replay it', () => {
  const state = readyState()
  const admitted = admitRecoveryPlan(state, proposal(state), changedEdit, binding)
  assert.equal(admitted.admitted, true)
  const consumed = applyWorkingStateEvent(admitted.state, { type: 'recovery_plan_consumed' })
  assert.equal(consumed.recoveryGate?.planAdmitted, false)
  assert.equal(admitRecoveryPlan(consumed, proposal(state), changedEdit, binding).admitted, false)
  const drifted = applyWorkingStateEvent(admitted.state, { type: 'recovery_candidate_drift' })
  assert.equal(admitRecoveryPlan(drifted, proposal(state), changedEdit, { ...binding, workspaceRevision: 'revision-B' }).admitted, false)
})

test('each proven no-effect repair permits a changed edit without replaying the old permit', () => {
  const initial = readyState()
  const first = admitRecoveryPlan(initial, proposal(initial), changedEdit, binding)
  assert.equal(first.admitted, true)
  const consumed = applyWorkingStateEvent(first.state, { type: 'recovery_plan_consumed' })
  const corrected = { ...changedEdit, editFingerprint: 'corrected-v2', exactFingerprint: 'corrected-exact' }
  assert.equal(admitRecoveryPlan(consumed, proposal(initial), corrected, binding).admitted, false)
  const wrongEffect = applyWorkingStateEvent(consumed, {
    type: 'recovery_proven_no_effect', fingerprint: corrected.exactFingerprint,
  })
  assert.equal(wrongEffect.recoveryGate?.permitConsumed, true)
  const restored = restoreWorkingStateSnapshot(consumed)
  assert.ok(restored)
  const staleEffect = applyWorkingStateEvent(restored, {
    type: 'recovery_proven_no_effect', fingerprint: changedEdit.exactFingerprint,
  })
  assert.equal(staleEffect.recoveryGate?.permitConsumed, true)
  const noEffect = applyWorkingStateEvent(consumed, {
    type: 'recovery_proven_no_effect', fingerprint: changedEdit.exactFingerprint,
  })
  assert.equal(admitRecoveryPlan(noEffect, proposal(initial), changedEdit, binding).admitted, false)
  const legacy = structuredClone(noEffect)
  delete legacy.recoveryGate!.noEffectEditFingerprints
  const recoveredLegacy = restoreWorkingStateSnapshot(legacy)
  assert.ok(recoveredLegacy)
  const second = admitRecoveryPlan(recoveredLegacy, proposal(initial), corrected, binding)
  assert.equal(second.admitted, true)
  const spent = applyWorkingStateEvent(second.state, { type: 'recovery_plan_consumed' })
  const reopened = applyWorkingStateEvent(spent, {
    type: 'recovery_proven_no_effect', fingerprint: corrected.exactFingerprint,
  })
  const recovered = restoreWorkingStateSnapshot(reopened)
  assert.ok(recovered)
  assert.equal(admitRecoveryPlan(recovered, proposal(initial), changedEdit, binding).admitted, false)
  assert.equal(admitRecoveryPlan(recovered, proposal(initial), corrected, binding).admitted, false)
  assert.equal(admitRecoveryPlan(recovered, proposal(initial), {
    ...corrected, editFingerprint: 'third-v2', exactFingerprint: 'third-exact',
  }, binding).admitted, true)
})

test('edit identity preserves significant newlines, whitespace, and per-file patch association', () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-recovery-plan-'))
  try {
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'src', 'parser.ts'), 'export const value = 1\n')
    writeFileSync(join(root, 'src', 'other.ts'), 'export const value = 1\n')
    const base = actualRecoveryEdit({
      type: 'str_replace', file_path: 'src/parser.ts', old_str: 'value = 1', new_str: 'value = 2',
    }, root)
    const commentOnly = actualRecoveryEdit({
      type: 'str_replace', file_path: './src/parser.ts', old_str: 'value = 1',
      new_str: 'value  =  2 // another explanation',
    }, root)
    const changed = actualRecoveryEdit({
      type: 'str_replace', file_path: 'src/parser.ts', old_str: 'value = 1', new_str: 'value = 3',
    }, root)
    assert.ok(base && commentOnly && changed)
    assert.notEqual(base.editFingerprint, commentOnly.editFingerprint)
    assert.notEqual(base.exactFingerprint, commentOnly.exactFingerprint)
    assert.notEqual(base.editFingerprint, changed.editFingerprint)

    const newlineA = actualRecoveryEdit({ type: 'write_file', path: 'src/parser.ts', content: 'function f(){return\n{ok:true};}' }, root)
    const newlineB = actualRecoveryEdit({ type: 'write_file', path: 'src/parser.ts', content: 'function f(){return {ok:true};}' }, root)
    assert.ok(newlineA && newlineB)
    assert.notEqual(newlineA.editFingerprint, newlineB.editFingerprint)
    assert.equal(new Function('function f(){return\n{ok:true};} return f()')(), undefined)
    assert.deepEqual(new Function('function f(){return {ok:true};} return f()')(), { ok: true })

    const patch = (file: string, value: number) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-value = 0\n+value = ${value}\n`
    const patchA = patch('src/parser.ts', 1) + patch('src/other.ts', 2)
    const patchB = patch('src/parser.ts', 2) + patch('src/other.ts', 1)
    assert.notEqual(
      actualRecoveryEdit({ type: 'apply_patch', patch: patchA }, root)?.editFingerprint,
      actualRecoveryEdit({ type: 'apply_patch', patch: patchB }, root)?.editFingerprint,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a new bound observation admits a distinct second repair in the same class, file, and criterion', () => {
  const firstState = readyState()
  const first = admitRecoveryPlan(firstState, proposal(firstState), changedEdit, binding)
  assert.equal(first.admitted, true)
  let state = applyWorkingStateEvent(first.state, { type: 'recovery_plan_consumed' })
  assert.equal(admitRecoveryPlan(state, proposal(firstState), changedEdit, binding).admitted, false)
  state = applyWorkingStateEvent(state, {
    type: 'mutation', path: 'src/parser.ts', fingerprint: changedEdit.exactFingerprint,
    canonicalFingerprint: changedEdit.editFingerprint,
  })
  state = applyWorkingStateEvent(state, { type: 'verifier', identity: 'npm test', exitCode: 1, summary: 'still red' })
  const nextBinding = { ...binding, workspaceRevision: 'revision-B' }
  state = applyWorkingStateEvent(state, {
    type: 'recovery_gate', failureSignature: 'parser-still-red', requiredEvidence: 'inspect parser again',
    failingTargets: ['src/parser.ts'], binding: nextBinding, mutationFingerprint: changedEdit.exactFingerprint,
  })
  const stale = admitRecoveryPlan(state, proposal(firstState), {
    ...changedEdit, editFingerprint: 'second-canonical', exactFingerprint: 'second-exact',
  }, nextBinding)
  assert.equal(stale.admitted, false)
  state = applyWorkingStateEvent(state, {
    type: 'add_evidence', evidence: 'read_file:src/parser.ts#call-2', discriminating: true,
    provenance: {
      tool: 'read_file', target: 'src/parser.ts', failureSignature: 'parser-still-red',
      binding: nextBinding, observationDigest: 'new-discriminating-content', window: { startLine: 1, endLine: 1, totalLines: 1, completeFile: true, byteTruncated: false },
    },
  })
  const secondProposal = {
    ...proposal(state), workspaceRevision: 'revision-B',
  }
  const secondEdit = { ...changedEdit, editFingerprint: 'second-canonical', exactFingerprint: 'second-exact' }
  assert.equal(admitRecoveryPlan(state, secondProposal, changedEdit, nextBinding).admitted, false, 'same edit remains blocked')
  const second = admitRecoveryPlan(state, secondProposal, secondEdit, nextBinding)
  assert.equal(second.admitted, true)
  state = applyWorkingStateEvent(second.state, { type: 'recovery_plan_consumed' })
  state = applyWorkingStateEvent(state, {
    type: 'mutation', path: 'src/parser.ts', fingerprint: secondEdit.exactFingerprint,
    canonicalFingerprint: secondEdit.editFingerprint,
  })
  state = applyWorkingStateEvent(state, { type: 'verifier', identity: 'npm test', exitCode: 0, summary: 'green' })
  assert.equal(state.lastVerifier?.exitCode, 0)
  assert.equal(state.recoveryGate, undefined)
})

test('a resumed legacy lossy fingerprint cannot veto a literal CRLF repair', () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-pr242-legacy-repair-'))
  try {
    const lf = actualRecoveryEdit({ type: 'write_file', path: 'src/parser.ts', content: 'a\nb\n' }, root)
    const crlf = actualRecoveryEdit({ type: 'write_file', path: 'src/parser.ts', content: 'a\r\nb\r\n' }, root)
    assert.ok(lf && crlf)
    const snapshot = readyState()
    snapshot.lastMutation = { path: 'src/parser.ts', at: 1,
      canonicalFingerprint: lf.editFingerprint.slice(3), fingerprint: 'old-exact' }
    snapshot.recoveryGate!.mutationFingerprint = 'old-exact'
    const restored = restoreWorkingStateSnapshot(snapshot)
    assert.ok(restored)
    const plan = { ...proposal(restored), actionFamily: 'write_file' as const }
    assert.equal(admitRecoveryPlan(restored, plan, crlf, binding).admitted, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('native and text tool paths carry a repair plan to the controller', () => {
  const state = readyState()
  const repairPlan = proposal(state)
  const action = {
    type: 'str_replace', file_path: 'src/parser.ts', old_str: 'value = 1',
    new_str: 'value = 2', repair_plan: repairPlan,
  }
  assert.equal(ChatToolActionSchema.safeParse(action).success, true)
  const native = buildChatToolDefinitions().find((tool) => tool.function.name === 'str_replace')
  assert.ok(native)
  assert.ok('repair_plan' in (native.function.parameters as { properties: Record<string, unknown> }).properties)
  const textTurn = parseTextToolTurn(`[TOOL:str_replace]\nfile_path: src/parser.ts\nold_str: value = 1\nnew_str: value = 2\nrepair_plan: ${JSON.stringify(repairPlan)}`)
  assert.equal(textTurn.type, 'tool_calls')
  if (textTurn.type === 'tool_calls') {
    assert.equal(textTurn.actions[0]?.type, 'str_replace')
    assert.deepEqual((textTurn.actions[0] as typeof action).repair_plan, repairPlan)
  }
})

test('versioned session snapshot preserves the consumed ledger and downgrades legacy permits', () => {
  const state = readyState()
  const log = createSessionEventLog('recovery-plan-snapshot')
  recordWorkingStateSnapshot(log, state, 'turn-1')
  const restoredLog = parseSessionEventLog(serializeSessionEventLog(log), 'recovery-plan-snapshot')
  const event = restoredLog.events.at(-1)
  assert.equal(event?.kind, 'working_state_snapshot')
  if (event?.kind !== 'working_state_snapshot') return
  const restored = restoreWorkingStateSnapshot(event.state)
  assert.equal(restored?.recoveryGate?.satisfied, true)
  assert.deepEqual(restored?.consumedRecoveryEvidence, state.consumedRecoveryEvidence)
  assert.equal(restored?.recoveryGate?.planAdmitted, false)

  const legacy = structuredClone(state)
  delete legacy.recoveryGate!.readRecords
  delete legacy.recoveryGate!.binding
  delete legacy.recoveryGate!.recoveryGateRef
  legacy.recoveryGate!.satisfied = true
  legacy.recoveryGate!.planAdmitted = true
  const downgraded = restoreWorkingStateSnapshot(legacy)
  assert.equal(downgraded?.recoveryGate?.satisfied, false)
  assert.equal(downgraded?.recoveryGate?.planAdmitted, false)
  assert.equal(downgraded?.recoveryGate?.readRecords?.length, 0)
  assert.match(downgraded?.recoveryGate?.recoveryGateRef ?? '', /^[0-9a-f]{32}$/)
})

test('an explicitly malformed plan cannot become an omitted plan via a text edit', () => {
  for (const raw of ['', 'null', '{', '{}', 'invalid']) {
    const turn = parseTextToolTurn(`[TOOL:str_replace]\nfile_path: src/parser.ts\nold_str: value = 1\nnew_str: value = 2\nrepair_plan: ${raw}`)
    assert.notEqual(turn.type, 'tool_calls')
  }
})

test('host binding requires every existing target and cannot refresh a stale or spent permit', () => {
  const state = readyState()
  const read = state.recoveryGate!.readRecords![0]!
  const multi = { ...changedEdit, targetIdentities: ['src/parser.ts', 'src/b.ts'] }
  assert.equal(admitObservedEdit(state, multi, binding).reason, 'missing_target_read')
  assert.equal(admitObservedEdit(state, { ...changedEdit, existingTargetIdentities: [] }, binding).admitted, false)
  assert.equal(admitObservedEdit(state, changedEdit, { ...binding, contractHash: 'changed' }).admitted, false)
  const tampered = structuredClone(state)
  tampered.recoveryGate!.readRecords![0]!.id = 'a'.repeat(16)
  assert.equal(admitObservedEdit(tampered, changedEdit, binding).reason, 'unsupported_observation')
  const next = admitObservedEdit(state, changedEdit, binding)
  assert.equal(next.admitted, true)
  assert.deepEqual(next.state.recoveryGate?.admittedPlan?.supportingObservationIds, [read.id])
  assert.equal(admitObservedEdit(next.state, changedEdit, binding).admitted, false)
  const spent = applyWorkingStateEvent(next.state, { type: 'recovery_plan_consumed' })
  assert.equal(admitObservedEdit(spent, changedEdit, binding).admitted, false)
})
