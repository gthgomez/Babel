import assert from 'node:assert/strict'
import test from 'node:test'
import { beginUserSubmission } from './turnRuntime.js'
import { createThreadEventLog, endTurn, parseThreadEventLog, serializeThreadEventLog, startTurn, type ThreadEvent } from './threadEventLog.js'
import { restoreTurnRuntime } from './restoreTurnRuntime.js'
import { acceptedObjectiveInputDigest } from './taskObjectiveLifecycle.js'
import { chatProcessRestrictions, foregroundRestrictionProse } from './chatForegroundCommitment.js'
import { explicitlyApprovesVerificationChecks, prepareVerificationDecisionApproval,
  projectVerificationApprovalSource, verificationRestrictionSources } from './verificationDecisionApproval.js'

const root = process.cwd()
const request = 'Validate the parser against its documented behavior only after I approve. Preserve the correct implementation.'
const approved = 'Approve the local verification checks'
const binding = { task_id: 'task-verification', contract_id: 'contract-verification', contract_hash: 'a'.repeat(64), projectRoot: root }

function pending(task = request, operation: 'AUTO' | 'READ_ONLY' = 'AUTO') {
  const log = createThreadEventLog('verification-decision')
  const previous = beginUserSubmission({ userInput: task, projectRoot: root, operation })
  const turn = startTurn(log, { task, model: 'fixture', provider: 'fixture', policyPreset: 'workspace_write',
    ...binding, attempt_id: 'initial-attempt', requestedOperation: operation, objectiveOperation: 'READ_ONLY' })
  endTurn(log, turn, 'NEEDS_HUMAN_DECISION', 'blocked', undefined, { kind: 'answer', content: 'Decision needed.',
    decision_context: { question: 'May I proceed with the requested verification?',
      options: [approved, 'Continue the inspection', 'Stop the task'], impact: 'Local checking stays within the accepted task scope.' } })
  return { log, previous }
}

function accept(task = request, operation: 'AUTO' | 'READ_ONLY' = 'AUTO') {
  const state = pending(task, operation)
  const prepared = prepareVerificationDecisionApproval({ events: state.log.events, binding, reply: approved, previous: state.previous })
  assert.ok(prepared)
  const turn = startTurn(state.log, { task: approved, model: 'fixture', provider: 'fixture', policyPreset: 'workspace_write',
    ...binding, attempt_id: 'approved-attempt', requestedOperation: 'AUTO', objectiveOperation: 'READ_ONLY',
    requestedContinueTask: true, verificationDecisionReply: prepared.reply })
  const started = state.log.events.find((event): event is Extract<ThreadEvent, { kind: 'turn_started' }> =>
    event.kind === 'turn_started' && event.turn_id === turn)!
  return { ...state, prepared, started }
}

test('only a whole, explicit selected verification approval is eligible', () => {
  for (const option of [approved, 'Authorize running the tests', 'Permit verification now'])
    assert.equal(explicitlyApprovesVerificationChecks(option), true, option)
  for (const option of ['I approve', 'Continue', 'Stop the task', 'Approve the edits', 'Do not approve checks',
    'The option says "Approve the checks"', '`Approve the checks`', 'Approve the checks and publish the result',
    'Approve tests only after another review', 'Approve running arbitrary code'])
    assert.equal(explicitlyApprovesVerificationChecks(option), false, option)
})

test('projection removes only an active recognized verification approval condition', () => {
  for (const condition of ['only after I approve', 'once we confirm']) {
    const source = `Validate parser behavior ${condition}. Do not edit src/parser.ts. Do not run npm test.`
    assert.equal(projectVerificationApprovalSource(source), 'Validate parser behavior. Do not edit src/parser.ts. Do not run npm test.')
  }
  assert.equal(projectVerificationApprovalSource('Validate parser behavior. Ask me first.'), 'Validate parser behavior. .')
  for (const source of ['> Validate parser behavior only after I approve.\n\nDescribe the source.',
    '# Examples\nValidate parser behavior only after I approve.\n# Task\nDescribe the source.',
    '```text\nValidate parser behavior only after I approve.\n```\nDescribe the source.',
    'Fix parser.ts only after I approve.', 'Validate behavior after a separate security review.'])
    assert.equal(projectVerificationApprovalSource(source), null, source)
})

test('a committed binding replays the same objective and only fulfills its approval condition', () => {
  const { log, previous, prepared, started } = accept()
  const runtime = beginUserSubmission({ userInput: approved, projectRoot: root, previous,
    continueTask: true, verificationApproval: prepared.projection })
  assert.equal(runtime.durableObjective, request)
  assert.equal(runtime.effectiveOperation, 'READ_ONLY')
  assert.deepEqual(runtime.taskShape?.verification, { allowNewFiles: true })
  assert.equal(chatProcessRestrictions(verificationRestrictionSources(runtime).flatMap(foregroundRestrictionProse)).commands, false)
  const restored = restoreTurnRuntime(parseThreadEventLog(serializeThreadEventLog(log)))!
  assert.equal(restored.durableObjective, request)
  assert.deepEqual(restored.verificationApproval, runtime.verificationApproval)
  assert.deepEqual(restored.taskShape, runtime.taskShape)
  const digest = acceptedObjectiveInputDigest(started)
  const withoutReply = { ...started }
  delete withoutReply.verificationDecisionReply
  assert.notEqual(digest, acceptedObjectiveInputDigest(withoutReply))
})

test('an old log or missing approval binding cannot gain execution permission on replay', () => {
  const { log, started } = accept()
  delete started.verificationDecisionReply
  const restored = restoreTurnRuntime(log)!
  assert.deepEqual(restored.taskShape?.verification, { allowNewFiles: false })
  assert.equal(chatProcessRestrictions(verificationRestrictionSources(restored).flatMap(foregroundRestrictionProse)).commands, true)
})

for (const [name, mutate] of [
  ['context digest', (_log: ReturnType<typeof createThreadEventLog>, started: Extract<ThreadEvent, { kind: 'turn_started' }>) => { started.verificationDecisionReply!.context_digest = 'b'.repeat(64) }],
  ['source digest', (_log: ReturnType<typeof createThreadEventLog>, started: Extract<ThreadEvent, { kind: 'turn_started' }>) => { started.verificationDecisionReply!.source_digest = 'b'.repeat(64) }],
  ['projection digest', (_log: ReturnType<typeof createThreadEventLog>, started: Extract<ThreadEvent, { kind: 'turn_started' }>) => { started.verificationDecisionReply!.projection_digest = 'b'.repeat(64) }],
  ['request reference', (_log: ReturnType<typeof createThreadEventLog>, started: Extract<ThreadEvent, { kind: 'turn_started' }>) => { started.verificationDecisionReply!.request_event_id = 'not-the-request' }],
  ['wrong task', (_log: ReturnType<typeof createThreadEventLog>, started: Extract<ThreadEvent, { kind: 'turn_started' }>) => { started.task_id = 'another-task' }],
  ['wrong root', (_log: ReturnType<typeof createThreadEventLog>, started: Extract<ThreadEvent, { kind: 'turn_started' }>) => { started.projectRoot = root + '/another' }],
  ['wrong contract', (_log: ReturnType<typeof createThreadEventLog>, started: Extract<ThreadEvent, { kind: 'turn_started' }>) => { started.contract_hash = 'b'.repeat(64) }],
  ['unselected reply', (_log: ReturnType<typeof createThreadEventLog>, started: Extract<ThreadEvent, { kind: 'turn_started' }>) => { started.task = 'Approve another verification' }],
  ['Stop reply', (_log: ReturnType<typeof createThreadEventLog>, started: Extract<ThreadEvent, { kind: 'turn_started' }>) => { started.task = 'Stop the task' }],
  ['context copy', (log: ReturnType<typeof createThreadEventLog>) => { log.events.find(event => event.kind === 'turn_ended')!.context_copy = true }],
] as const) test('replay rejects a tampered ' + name, () => {
  const { log, started } = accept()
  mutate(log, started)
  assert.throws(() => restoreTurnRuntime(log), /VERIFICATION_DECISION_REPLY_INVALID/)
})

test('a stale, unselected or unbound approval does not prepare authority', () => {
  for (const choice of ['Continue the inspection', 'Stop the task', 'Approve the checks', 'I approve']) {
    const { log, previous } = pending()
    assert.equal(prepareVerificationDecisionApproval({ events: log.events, previous, binding, reply: choice }), null)
  }
  const { log, previous } = pending()
  startTurn(log, { task: 'Describe the files', model: 'fixture', provider: 'fixture', policyPreset: 'workspace_write',
    ...binding, task_id: 'new-task', attempt_id: 'new-attempt' })
  assert.equal(prepareVerificationDecisionApproval({ events: log.events, previous, binding, reply: approved }), null)
})

test('no-edit, no-run, path and host limits survive fulfilled checking approval', () => {
  for (const [task, operation, files] of [
    [request + ' Do not edit any files.', 'AUTO', false], [request, 'READ_ONLY', false],
    [request + ' Do not run commands.', 'AUTO', true],
    [request + ' Only edit checks/parser.test.mjs. Never change parser.ts.', 'AUTO', true],
  ] as const) {
    const { log } = accept(task, operation)
    const runtime = restoreTurnRuntime(log)!
    assert.equal(runtime.taskShape?.verification?.allowNewFiles, files)
    const prose = verificationRestrictionSources(runtime).join('\n')
    for (const limit of ['Do not edit any files.', 'Do not run commands.', 'Only edit checks/parser.test.mjs.', 'Never change parser.ts.'])
      if (task.includes(limit)) assert.ok(prose.includes(limit), limit)
  }
})

test('a later restriction narrows the approved objective and a fresh task loses its projection', () => {
  const { log } = accept()
  const previous = restoreTurnRuntime(log)!
  const narrowed = beginUserSubmission({ userInput: 'Do not run commands. Do not edit any files.', projectRoot: root, previous, continueTask: true })
  assert.deepEqual(narrowed.taskShape?.verification, { allowNewFiles: false })
  assert.equal(chatProcessRestrictions(verificationRestrictionSources(narrowed).flatMap(foregroundRestrictionProse)).commands, true)
  const fresh = beginUserSubmission({ userInput: request, projectRoot: root, previous })
  assert.equal(fresh.verificationApproval, undefined)
  assert.equal(chatProcessRestrictions(verificationRestrictionSources(fresh).flatMap(foregroundRestrictionProse)).commands, true)
})
