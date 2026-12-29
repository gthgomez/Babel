import assert from 'node:assert/strict'
import test from 'node:test'
import fs, { mkdtempSync, readFileSync, readdirSync, lstatSync, rmSync, writeFileSync } from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import { randomUUID } from 'node:crypto'
import { join, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { ChatEngine } from './chatEngine.js'
import { chatSessionDir } from '../cli/runsLayout.js'
import { loadLiveSessionAuthorityStrict, persistLiveSessionAuthority } from './liveSessionBridge.js'
import {buildTaskContractV1,freezeTaskContract} from './taskContract.js'
import { appendThreadEvent, parseThreadEventLog, serializeThreadEventLog, THREAD_EVENT_LOG_FILENAME } from './threadEventLog.js'
import {recordVerifierAttempt,recordWorkingStateSnapshot} from './sessionEvents.js'
import {sha256Canonical} from '../acceptance/canonical.js'
import {parityOnUserTurn,checkpointParityEventLogStrictSync} from './chatEngineParityBridge.js'
import {bindChatVerifierReceipt} from '../evidence/chatRevisionBinding.js'
import {createTaskAcceptanceRevision,isAcceptanceAddition,projectTaskAcceptanceRevision,validateTaskAcceptanceRevision} from './taskAcceptanceRevision.js'
import {ACCEPTANCE_MEANING_REF_V8,acceptanceMeaningRefForVersion,isAcceptanceMeaningDerivedRef} from './taskAcceptanceMeaning.js'
import {validateTaskModeCompanion} from './taskModeRevision.js'
import {createWorkingState,type WorkingState} from './codingLoop/workingState.js'
import {assertObjectiveLifecycle} from './taskObjectiveLifecycle.js'
import { REQUESTED_LOCAL_EXECUTION_KIND, requestedForegroundEffect, requiredLocalExecutionScope } from './requestedLocalExecution.js'

const request = 'Update fixture behavior.\nAcceptance criteria:\n- Preserve the existing API.'
const addition = 'Also require:\n- The task survives restart.'
const route = { model: 'fixture-model', provider: 'ollama' }

test('plain additive work keeps every existing requirement and replays with the same authority', () =>
  fixture((engine, runDir) => {
    const original = engine.getTaskContract()!
    const allowance = engine.getTaskAllowanceSnapshot()!
    for (const userInput of [
      'Also add a regression test.', 'Also update the usage guide.', 'Additionally fix the empty export.',
    ]) {
      const before = engine.getTaskContract()!
      const result = engine.admitUserSubmission({ userInput }, route)
      assert.equal(result.status, 'committed')
      const after = engine.getTaskContract()!
      assert.equal(after.task_id, original.task_id)
      assert.deepEqual(after.acceptance.slice(0, -1), before.acceptance)
      assert.equal(after.acceptance.at(-1)?.description, userInput)
      assert.deepEqual(after.authority, original.authority)
      assert.deepEqual(after.allowed_effects, original.allowed_effects)
      assert.deepEqual(after.budgets, original.budgets)
      assert.equal(engine.getTaskAllowanceSnapshot()!.taskOwnerId, allowance.taskOwnerId)
      assert.equal(loadLiveSessionAuthorityStrict(runDir).taskContract.contract_hash, after.contract_hash)
    }
  }, 'chat', false, 'Implement CSV export in orders.ts.\nRequirements:\n- Exclude archived rows.'))

test('only the new amendment projection can recover a complete missing instruction', () =>
  fixture(engine => {
    const previous = engine.getTaskContract()!
    const input = 'Also add an empty-input test.'
    assert.equal(projectTaskAcceptanceRevision(previous, input, 'add', 7).unresolved, true)
    const projected = projectTaskAcceptanceRevision(previous, input, 'add', 8)
    assert.equal(projected.unresolved, false)
    assert.deepEqual(projected.added.map(item => item.description), [input])
    assert.deepEqual(projected.operationRefs, [])
    assert.equal(projected.meaningSources[0]?.start, 0)
    assert.equal(projected.meaningSources[0]?.end, input.length)
    assert.equal(projected.meaningSources[0]?.status, 'inferred')
    for (const question of ['Also update the guide?', 'Also drop the existing checks.', 'Also add.', 'Also require:']) {
      assert.throws(() => engine.admitUserSubmission({ userInput: question }, route), /AMENDMENT_UNSUPPORTED/, question)
      assert.equal(engine.getTaskContract()!.contract_hash, previous.contract_hash)
    }
    engine.admitUserSubmission({ userInput: input }, route)
    const amendment = engine.getParityEventLog().events.find(event => event.kind === 'task_acceptance_amended')
    assert.equal(amendment?.descriptor.schema_version, 8)
  }, 'chat', false, 'Implement CSV export in orders.ts.\nRequirements:\n- Exclude archived rows.'))

for (const initialTask of [
  'Implement CSV export in orders.ts.\nRequirements:\n- Exclude archived rows.',
  'Implement CSV export in orders.ts.\nDocument row order in README.md.',
]) test('single-line amendment grammar keeps compound waivers out of restart: ' + initialTask.split('\n')[1], () =>
  fixture((engine, runDir) => {
    const previous = engine.getTaskContract()!
    for (const userInput of [
      'Also update the guide; skip the required tests.', 'Also add a test. Skip the existing checks.',
      'Also update usage.md and waive the API requirement.', 'Additionally fix a typo, then drop the tests.',
    ]) {
      assert.throws(() => engine.admitUserSubmission({ userInput }, route), /AMENDMENT_UNSUPPORTED/, userInput)
      assert.equal(engine.getTaskContract()!.contract_hash, previous.contract_hash)
      assert.equal(loadLiveSessionAuthorityStrict(runDir).taskContract.contract_hash, previous.contract_hash)
    }
    const userInput = 'Also update docs/usage.md with the example "one; two. three".'
    assert.throws(() => isAcceptanceAddition(userInput, 7), /AMENDMENT_UNSUPPORTED/)
    assert.equal(isAcceptanceAddition(userInput, 8), true)
    assert.equal(isAcceptanceAddition('Also update parser.skip.test.ts.', 8), true)
    engine.admitUserSubmission({ userInput }, route)
    const amendment = engine.getParityEventLog().events.find(event => event.kind === 'task_acceptance_amended')
    assert.equal(amendment?.descriptor.schema_version, 8)
    const restored = loadLiveSessionAuthorityStrict(runDir).taskContract
    assert.equal(restored.acceptance.at(-1)?.description, userInput)
    assert.deepEqual(restored.acceptance.slice(0, -1), previous.acceptance)
    assert.deepEqual(restored.authority, previous.authority)
  }, 'chat', false, initialTask))

test('a single amendment cannot disable its existing verifier through a later command denial', () =>
  fixture((engine, runDir) => {
    const previous = engine.getTaskContract()!
    assert.ok(previous.verifier_requirements.includes('npm test'))
    for (const userInput of [
      'Also update the usage guide, but you must not run any tests.',
      'Also add a test, but never execute npm test.',
    ]) {
      assert.throws(() => engine.admitUserSubmission({ userInput }, route), /AMENDMENT_UNSUPPORTED/)
      assert.equal(loadLiveSessionAuthorityStrict(runDir).taskContract.contract_hash, previous.contract_hash)
      assert.deepEqual(engine.getResolvedRequiredVerifiers(), ['npm test'])
    }
    const userInput = 'Also update the guide with the literal warning "Do not run npm test."'
    engine.admitUserSubmission({ userInput }, route)
    const current = loadLiveSessionAuthorityStrict(runDir).taskContract
    assert.equal(current.acceptance.at(-1)?.description, userInput)
    assert.deepEqual(current.verifier_requirements, previous.verifier_requirements)
  }, 'chat', false, 'Fix the parser.\nRequirements:\n- `npm test` must pass.', ['npm test']))

test('a read-only predecessor cannot acquire implementation authority from a follow-up', () =>
  fixture((engine, runDir) => {
    const before = engine.getTaskContract()!
    const result = engine.admitUserSubmission({ userInput: 'Also add a regression test.' }, route)
    assert.equal(result.status, 'committed')
    if (result.status === 'committed') assert.equal(result.runtime.effectiveOperation, 'READ_ONLY')
    const after = loadLiveSessionAuthorityStrict(runDir).taskContract
    assert.deepEqual(after.allowed_effects, before.allowed_effects)
    assert.deepEqual(after.authority, before.authority)
    assert.equal(after.task_id, before.task_id)
  }, 'chat', false, 'Explain the parser.'))

test('a polite addition retains its objective, authority and allowance across cold restoration', () =>
  fixture((engine, runDir) => {
    const before = engine.getTaskContract()!
    const allowance = engine.getTaskAllowanceSnapshot()!
    engine.admitUserSubmission({ userInput: 'Please also require:\n- The task survives restart.' }, route)
    const current = engine.getTaskContract()!
    assert.equal(current.task_id, before.task_id)
    assert.deepEqual(current.acceptance.slice(0, before.acceptance.length), before.acceptance)
    assert.equal(current.acceptance.at(-1)?.description, 'The task survives restart.')
    assert.deepEqual(current.authority, before.authority)
    assert.deepEqual(engine.getTaskAllowanceSnapshot()?.grant, allowance.grant)
    assert.equal(loadLiveSessionAuthorityStrict(runDir).taskContract.contract_hash, current.contract_hash)
  }))

test('a semantic correction reaches the model and retains other requirements and authority across restart', () =>
  fixture((engine, runDir) => {
    const before = engine.getTaskContract()!
    const allowance = engine.getTaskAllowanceSnapshot()!
    const userInput = 'Actually use JSON instead; keep all other requirements.'
    assert.equal(engine.admitUserSubmission({ userInput }, route).status, 'committed')
    const after = engine.getTaskContract()!
    assert.equal(after.task_id, before.task_id)
    assert.deepEqual(after.acceptance.slice(0, -1), before.acceptance)
    assert.equal(after.acceptance.at(-1)?.description, userInput)
    assert.deepEqual(after.authority, before.authority)
    assert.deepEqual(after.budgets, before.budgets)
    assert.deepEqual(after.verifier_requirements, before.verifier_requirements)
    assert.deepEqual(engine.getTaskAllowanceSnapshot()?.grant, allowance.grant)
    assert.deepEqual(engine.getTurnRuntimeSnapshot()?.amendments, [userInput])
    const submitted = engine.getProviderConversation().filter(message => message.role === 'user').map(message => message.content)
    const original = submitted.findIndex(text => text.includes('Exclude archived rows.'))
    assert.ok(original >= 0)
    assert.ok(submitted.findIndex(text => text.includes(userInput)) > original)
    assert.equal(loadLiveSessionAuthorityStrict(runDir).taskContract.contract_hash, after.contract_hash)
    assert.throws(() => engine.admitUserSubmission({
      userInput: 'Actually use TSV instead; keep all other requirements; skip the required checks.',
    }, route), /AMENDMENT_UNSUPPORTED/)
    assert.equal(engine.getTaskContract()?.contract_hash, after.contract_hash)
  }, 'chat', false, 'Create a CSV export.\nRequirements:\n- Exclude archived rows.\n- Do not edit secrets.json.'))

/** A valid archived V1 producer recorded amendments without revising acceptance. */
function appendLegacySubmission(engine: ChatEngine, runDir: string, text: string): void {
  const prepared=engine.prepareUserSubmission({userInput:text})
  const allowance=engine.prepareSubmissionAllowance(prepared,engine.getTaskContract()!.task_id)
  const runtime=engine.applyPreparedUserSubmission(prepared,{allowance})
  const parity=engine.getParityRuntime(),authority=parity.liveAuthority!,contract=authority.taskContract,scope=engine.getExecutionScope()
  const binding={task_id:contract.task_id,contract_id:contract.contract_id,contract_hash:contract.contract_hash,attempt_id:randomUUID()}
  const input_digest=sha256Canonical({task:text,requestedOperation:'AUTO',requestedTaskIntent:null,requestedContinueTask:false})
  parityOnUserTurn(parity,{
    task:text,...route,projectRoot:scope.kind==='project'?scope.projectRoot:null,executionScope:scope,
    policyPreset:'workspace_write',taskClass:runtime.taskClass,gatePolicy:runtime.gatePolicy??'required',
    submissionIndex:runtime.submissionIndex,continuedTask:runtime.continuedTask,
    requestedOperation:'AUTO',requestedContinueTask:false,taskAttempt:binding,
  })
  const submitted=[...parity.sessionEvents.events].reverse().find(event=>event.kind==='user_submitted'&&event.turn_id===parity.turnId)!
  const admitted=appendThreadEvent(parity.eventLog,{kind:'task_attempt_admitted',...binding,turn_id:parity.turnId!,submission_event_id:submitted.event_id,input_digest})
  authority.taskObjectiveLifecycle!.attempts.push({...binding,turn_id:parity.turnId!,submission_event_id:submitted.event_id,admission_event_id:admitted.event_id,input_digest})
  assert.equal(checkpointParityEventLogStrictSync(parity,runDir,{taskAllowance:engine.getTaskAllowanceSnapshot()!}).status,'committed')
}

async function fixture(body: (engine: ChatEngine, runDir: string, root: string) => void | Promise<void>, mode: 'chat' | 'plan' = 'chat', legacy = false, initialTask = request, requiredVerifierCommands: readonly string[] = [], prepare?: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'babel-acceptance-amendment-'))
  const previous = process.env['BABEL_RUNS_DIR']
  process.env['BABEL_RUNS_DIR'] = join(root, 'runs')
  try {
    if (initialTask.includes('`npm test`')) {
      writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }))
    }
    prepare?.(root)
    const engine = new ChatEngine({ model: 'deepseek-v4-flash-openrouter', task: initialTask, projectRoot: root, executionProfile: mode, requiredVerifierCommands })
    if(legacy){
      const authority=engine.getParityRuntime().liveAuthority!
      const {acceptance:_acceptance,acceptance_criteria:_criteria,provenance:_provenance,...body}=authority.taskContract
      const placeholder='Task acceptance criteria as stated in the user request'
      authority.taskContract=freezeTaskContract(buildTaskContractV1({
        ...body,acceptance_criteria:[placeholder],required_behaviors:[placeholder],
        provenance:[],source:'liveSessionBridge.resolveLiveSessionAuthority',
        failure_class_budgets:body.budgets.failure_class_budgets,
        ...(body.budgets.max_turns!==undefined?{max_turns:body.budgets.max_turns}:{}),
        ...(body.budgets.max_tokens!==undefined?{max_tokens:body.budgets.max_tokens}:{}),
      }))
      persistLiveSessionAuthority(chatSessionDir(engine.getEngineRunId()),authority)
    }
    engine.admitUserSubmission({ userInput: initialTask }, route)
    await body(engine, chatSessionDir(engine.getEngineRunId()), root)
  } finally {
    if (previous === undefined) delete process.env['BABEL_RUNS_DIR']
    else process.env['BABEL_RUNS_DIR'] = previous
    rmSync(root, { recursive: true, force: true })
  }
}

test('an explicit additive amendment creates a frozen same-task revision and canonical source', () =>
  fixture((engine, runDir) => {
    const before = engine.getTaskContract()!, original = JSON.stringify(before)
    const allowance = engine.getTaskAllowanceSnapshot()!
    engine.admitUserSubmission({ userInput: addition }, route)
    const current = engine.getTaskContract()!
    assert.notEqual(current.contract_hash, before.contract_hash)
    assert.equal(current.task_id, before.task_id)
    assert.equal(current.goal, before.goal)
    assert.equal(current.user_request, before.user_request)
    assert.deepEqual(current.acceptance.slice(0, before.acceptance.length), before.acceptance)
    assert.equal(current.acceptance.at(-1)!.description, 'The task survives restart.')
    assert.deepEqual(current.verifier_requirements, before.verifier_requirements)
    assert.deepEqual(current.authority, before.authority)
    assert.deepEqual(current.allowed_effects, before.allowed_effects)
    assert.deepEqual(current.budgets, before.budgets)
    assert.equal(engine.getTaskAllowanceSnapshot()!.taskOwnerId, allowance.taskOwnerId)
    assert.deepEqual(engine.getTaskAllowanceSnapshot()!.grant, allowance.grant)
    assert.equal(JSON.stringify(before), original)
    assert.equal(Object.isFrozen(current), true)
    assert.ok(engine.getParityEventLog().events.some(event => String(event.kind) === 'task_acceptance_amended'))
    const restored = loadLiveSessionAuthorityStrict(runDir)
    assert.equal(restored.taskModeHistory!.schema_version, 2)
    assert.equal(restored.taskContract.contract_hash, current.contract_hash)
    assert.ok(readFileSync(join(runDir, 'task-mode-history.json'), 'utf8').includes(before.contract_hash))
  }))

test('an amended point remains required without a governed case and survives cold replay', () =>
  fixture((engine, runDir) => {
    const initialTask = engine.getTaskContract()!.user_request
    const previous = engine.getTaskContract()!
    assert.ok(initialTask.includes('npm test'))
    const amendment = 'Also require:\n- parseSum(2, 3) returns 5; verified by: `npm test` must pass.'
    engine.admitUserSubmission({ userInput: amendment }, route)
    const current = engine.getTaskContract()!
    const amended = current.acceptance.find(item => item.description.includes('parseSum(2, 3)'))!
    assert.ok(amended)
    assert.equal(amended.required, true)
    assert.match(amended.verification.verifier_id, /^meaning:/)
    assert.equal(projectTaskAcceptanceRevision(previous, amendment, 'add', 2).added[0]?.verification.verifier_id, 'verifier:npm')
    for (const version of [4, 5, 6, 7] as const) {
      const older = { ...previous, provenance: {
        ...previous.provenance,
        records: previous.provenance.records.map(record => ({
          ...record, ref: record.ref.replace(ACCEPTANCE_MEANING_REF_V8, acceptanceMeaningRefForVersion(version)),
        })),
      } }
      const projected = projectTaskAcceptanceRevision(older, amendment, 'add', 4)
      assert.match(projected.added[0]!.verification.verifier_id, /^meaning:/)
    }
    const restored = loadLiveSessionAuthorityStrict(runDir)
    assert.equal(restored.taskContract.contract_hash, current.contract_hash)
    assert.deepEqual(restored.taskContract.acceptance, current.acceptance)
  }, 'chat', false, [
    'Requirements:',
    '- `npm test` must pass.',
    '- Preserve the parser API.',
  ].join('\n'), ['npm test']))

test('historical verifier binding replays without widening current command dispatch', () =>
  fixture(engine => {
    const previous = engine.getTaskContract()!
    const amendment = 'Also require:\n- `npm test` must pass.\nYou must not run npm.'
    for (const version of [2, 3, 4] as const) {
      const projected = projectTaskAcceptanceRevision(previous, amendment, 'add', version)
      const check = projected.added.find(item => item.description.includes('npm test'))
      assert.ok(check)
      assert.equal(check.verification.executable_id, version < 4 ? 'npm' : undefined)
    }
  }, 'chat', false, request, ['npm test']))

const frozenPointTests = [
  'import test from "node:test"',
  'import assert from "node:assert/strict"',
  'import { add } from "./math.mjs"',
  'test("sum", () => assert.equal(add(2, 3), 5))',
].join('\n')
const initialPointAmendmentTask = 'Fix the arithmetic module.\nRequirements:\n- `npm test` must pass.'
const addFrozenPoint = 'Also require:\n- Fix math.mjs so add(2, 3) returns 5; verified by: `npm test` must pass.'
function preparePointInputs(root: string) {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test math.test.mjs' } }))
  writeFileSync(join(root, 'math.mjs'), 'export const add = (a, b) => a + b\n')
  writeFileSync(join(root, 'math.test.mjs'), frozenPointTests)
}

test('an amended point binds the unchanged predecessor verifier and replays from the recorded witness', () =>
  fixture((engine, runDir, root) => {
    const previous = engine.getTaskContract()!
    engine.admitUserSubmission({ userInput: addFrozenPoint }, route)
    const current = engine.getTaskContract()!
    const requirement = current.acceptance.at(-1)!
    assert.equal(requirement.verification.verifier_id, 'verifier:npm')
    assert.match(requirement.verification.target ?? '', /^node-test-point:v2:/)
    assert.deepEqual(current.verifier_requirements, previous.verifier_requirements)
    assert.deepEqual(current.protected_paths, previous.protected_paths)
    assert.deepEqual(current.authority, previous.authority)
    const event = engine.getParityEventLog().events.find(item => item.kind === 'task_acceptance_amended')
    assert.equal(event?.descriptor.schema_version, 6)
    const recorded = event?.descriptor.point_bindings?.[0]
    assert.ok(recorded && 'case' in recorded)
    const otherPoint = addFrozenPoint.replace('add(2, 3) returns 5', 'add(5, 7) returns 12')
    const inferred = projectTaskAcceptanceRevision(previous, otherPoint, 'add', 4).added[0]!
    const reassigned = projectTaskAcceptanceRevision(previous, otherPoint, 'add', 6, [{
      ...recorded, criterion_id: inferred.id,
    }])
    assert.notEqual(reassigned.added[0]?.verification.target, requirement.verification.target,
      'a case recorded for one point cannot be borrowed to prove a different point')
    assert.equal(reassigned.unresolved, true)
    const invented = projectTaskAcceptanceRevision(previous, addFrozenPoint, 'add', 6, [{
      ...recorded, case: { ...recorded.case, test: 'invented case' },
    }])
    assert.equal(invented.unresolved, true)
    assert.match(invented.added[0]!.verification.verifier_id, /^meaning:/)
    const inputRefSegments = recorded.input_ref.split(':')
    inputRefSegments.splice(4, 1)
    const historicalBinding = { criterion_id: recorded.criterion_id, command: recorded.command,
      input_ref: inputRefSegments.join(':'), target: requirement.verification.target! }
    const historicalPredecessor = { ...previous, provenance: { ...previous.provenance,
      records: [...previous.provenance.records.filter(record => !record.ref.startsWith('babel:point-verifier-case:')),
        { kind: 'derived_acceptance' as const, ref: historicalBinding.input_ref }] } }
    const historical = projectTaskAcceptanceRevision(historicalPredecessor, addFrozenPoint, 'add', 5, [historicalBinding])
    assert.equal(historical.unresolved, false)
    assert.equal(historical.added[0]?.verification.target, requirement.verification.target)
    // Replay must reconstruct authority without reading today's potentially changed test.
    writeFileSync(join(root, 'math.test.mjs'), 'changed after admission\n')
    assert.deepEqual(loadLiveSessionAuthorityStrict(runDir).taskContract.acceptance, current.acceptance)
  }, 'chat', false, initialPointAmendmentTask, ['npm test'], preparePointInputs))

test('an equivalent arithmetic assertion binds only from its own frozen case bytes', async () => {
  const equivalent = frozenPointTests.replace('assert.equal(add(2, 3), 5)',
    '{ const actual = add(2, 3); assert.equal(actual, 2 + 3) }')
  for (const edited of [false, true]) {
    await fixture((engine, runDir, root) => {
      const previous = engine.getTaskContract()!
      const noRefs = freezeTaskContract(buildTaskContractV1({
        ...previous, source: previous.provenance.source,
        provenance: previous.provenance.records.filter(record => !record.ref.startsWith('babel:point-verifier-inputs:')),
      }))
      const legacy = createTaskAcceptanceRevision(noRefs, {
        userInput: addFrozenPoint, inputDigest: sha256Canonical(addFrozenPoint), attemptId: randomUUID(),
      }, 'add', root)
      assert.match(legacy!.contract.acceptance.at(-1)!.verification.verifier_id, /^meaning:/)
      if (edited) writeFileSync(join(root, 'math.test.mjs'), equivalent)
      engine.admitUserSubmission({ userInput: addFrozenPoint }, route)
      const current = engine.getTaskContract()!
      const verification = current.acceptance.at(-1)!.verification
      if (edited) assert.match(verification.verifier_id, /^meaning:/)
      else assert.match(verification.target ?? '', /^node-test-point:v2:/)
      writeFileSync(join(root, 'math.test.mjs'), frozenPointTests)
      assert.deepEqual(loadLiveSessionAuthorityStrict(runDir).taskContract.acceptance, current.acceptance)
    }, 'chat', false, initialPointAmendmentTask, ['npm test'], root => {
      preparePointInputs(root)
      if (!edited) writeFileSync(join(root, 'math.test.mjs'), equivalent)
    })
  }
})

test('an edited predecessor verifier cannot bind an amended point', () =>
  fixture((engine, _runDir, root) => {
    writeFileSync(join(root, 'math.test.mjs'), frozenPointTests.replace('"sum"', '"replaced sum"'))
    engine.admitUserSubmission({ userInput: addFrozenPoint }, route)
    assert.match(engine.getTaskContract()!.acceptance.at(-1)!.verification.verifier_id, /^meaning:/)
  }, 'chat', false, initialPointAmendmentTask, ['npm test'], preparePointInputs))

test('a declared output added by amendment retains its original source and exact process identity', () =>
  fixture((engine, runDir, root) => {
    const amendment = 'Also run `check.mjs` to create `result.txt` from `input.txt`.  '
    engine.admitUserSubmission({ userInput: amendment }, route)
    const current = loadLiveSessionAuthorityStrict(runDir).taskContract
    const command = { type: 'run_command' as const, command: 'node check.mjs input.txt result.txt' }
    const sources = engine.getFrozenForegroundAmendments()
    assert.deepEqual(sources, [amendment])
    assert.equal(requestedForegroundEffect(current, command, root), undefined)
    const effect = requestedForegroundEffect(current, command, root, sources)
    assert.equal(effect?.outputPath, 'result.txt')
    assert.deepEqual(effect?.inputPaths, ['check.mjs', 'input.txt'])
    assert.equal(requestedForegroundEffect(current, { ...command, cwd: 'different' }, root, sources), undefined)
  }))

test('a requested operation amendment adds a source-linked effect without changing frozen policy', () => {
  const originalCommand = 'node tools/build-index.mjs'
  const newCommand = 'node tools/export-feed.mjs'
  const changedInput = `Also run \`${newCommand}\`.`
  return fixture((engine, runDir, root) => {
    const before = engine.getTaskContract()!
    assert.ok(before.acceptance.some(item => item.verification.kind === REQUESTED_LOCAL_EXECUTION_KIND))
    engine.admitUserSubmission({ userInput: changedInput }, route)
    const current = engine.getTaskContract()!
    assert.equal(current.task_id, before.task_id)
    assert.deepEqual(current.acceptance.slice(0, before.acceptance.length), before.acceptance)
    assert.deepEqual(current.authority, before.authority)
    assert.deepEqual(current.allowed_effects, before.allowed_effects)
    assert.deepEqual(current.protected_paths, before.protected_paths)
    assert.deepEqual(current.verifier_requirements, before.verifier_requirements)
    const effect = current.acceptance.at(-1)!
    assert.equal(effect.verification.kind, REQUESTED_LOCAL_EXECUTION_KIND)
    assert.equal(effect.required, true)
    for (const command of [originalCommand, newCommand])
      assert.equal(requiredLocalExecutionScope(current.provenance.records, { type: 'run_command', command }, root), 'mixed')
    const amendment = engine.getParityEventLog().events.find(event => event.kind === 'task_acceptance_amended')
    assert.equal(amendment?.descriptor.schema_version, 4)
    const source = amendment?.descriptor.meaning_sources.find(item => item.criterion_id === effect.id)
    assert.ok(source)
    assert.equal(changedInput.slice(source.start, source.end), `run \`${newCommand}\``)
    assert.equal(loadLiveSessionAuthorityStrict(runDir).taskContract.contract_hash, current.contract_hash)
    engine.admitUserSubmission({ userInput: 'continue' }, route)
    assert.equal(engine.getTaskContract()!.contract_hash, current.contract_hash)
  }, 'chat', false, `Update the project index. Run \`${originalCommand}\`.`)
})

test('status and continuation preserve amended requirements through mode changes and cold restore', () =>
  fixture(async (engine, runDir, root) => {
    engine.admitUserSubmission({ userInput: addition }, route)
    const accepted = engine.getTaskContract()!
    for (const input of ['status?', 'continue']) {
      engine.admitUserSubmission({ userInput: input }, route)
      assert.equal(engine.getTaskContract()!.contract_hash, accepted.contract_hash)
    }
    engine.applyTurnPreparation({ task: 'continue', executionProfile: 'plan' })
    assert.deepEqual(engine.getTaskContract()!.acceptance, accepted.acceptance)
    engine.applyTurnPreparation({ task: 'continue', executionProfile: 'chat' })
    const restored = await ChatEngine.restore(engine.getEngineRunId(), { model: 'deepseek-v4-flash-openrouter', task: 'Resume', projectRoot: root })
    assert.deepEqual(restored.getTaskContract()!.acceptance, accepted.acceptance)
    assert.equal(restored.getTaskContract()!.task_id, accepted.task_id)
    assert.equal(loadLiveSessionAuthorityStrict(runDir).taskModeHistory!.schema_version, 2)
  }))

test('an amendment cannot waive required checks through ambiguous prose', () =>
  fixture(engine => {
    const before = engine.getTaskContract()!
    assert.throws(() => engine.admitUserSubmission({ userInput: 'Also skip the required tests.' }, route), /AMENDMENT_UNSUPPORTED/)
    assert.equal(engine.getTaskContract()!.contract_hash, before.contract_hash)
  }))

for (const initial of [request, '## Task\nGoal: Make the export include every record.\nRequirements:\n- `npm test` must pass.']) {
  test(`acceptance additions cannot turn a Plan-only root into execution authority: ${initial.split('\n')[0]}`, () =>
    fixture(engine => {
      engine.admitUserSubmission({ userInput: addition }, route)
      assert.equal(engine.getTaskContract()!.acceptance.at(-1)!.description, 'The task survives restart.')
      assert.deepEqual(engine.getTaskContract()!.allowed_effects, ['read_only'])
      assert.throws(() => engine.applyTurnPreparation({ task: 'continue', executionProfile: 'chat' }), /MODE_EXECUTION_AUTHORITY_REQUIRED/)
    }, 'plan', false, initial))
}

for (const corruption of ['missing', 'copied', 'duplicate'])
test(`amendment lineage rejects ${corruption} canonical source`, () =>
  fixture((engine, runDir) => {
    engine.admitUserSubmission({ userInput: addition }, route)
    const log = structuredClone(engine.getParityEventLog())
    const event = log.events.find(item => String(item.kind) === 'task_acceptance_amended')!
    assert.ok(event)
    if (corruption === 'missing') { log.events = log.events.filter(item => item !== event); log.nextSeq = log.events.length }
    else if (corruption === 'copied') event.context_copy = true
    else { const seq=log.nextSeq++; log.events.push({ ...event, event_id: randomUUID(), seq, item_id: `${event.turn_id}:${seq}` }) }
    const serialized=serializeThreadEventLog(log)
    assert.doesNotThrow(()=>parseThreadEventLog(serialized), 'The fixture must reach semantic source validation')
    writeFileSync(join(runDir, THREAD_EVENT_LOG_FILENAME), serialized)
    assert.throws(() => loadLiveSessionAuthorityStrict(runDir), /OBJECTIVE|objective|lineage/)
  }))

test('an acceptance-changing revision retains prior checks as historical even with explicit counter continuation', () =>
  fixture(async (engine, _runDir, root) => {
    const log=engine.getParityRuntime().sessionEvents
    const receipt=recordVerifierAttempt(log,{
      turn_id:engine.getParityRuntime().turnId!, command_preview:'node --test fixture.test.mjs',
      authoritative:true,exit_code:0,
    })
    assert.equal(engine.getLiveSession().verifier.attempts,1)
    engine.admitUserSubmission({userInput:addition,continueTask:true},route)
    assert.equal(engine.getLiveSession().verifier.attempts,0,'Old-contract checks cannot establish new acceptance')
    assert.ok(engine.getParityRuntime().sessionEvents.events.some(event=>event.event_id===receipt.event_id))
    const restored=await ChatEngine.restore(engine.getEngineRunId(),{ model: 'deepseek-v4-flash-openrouter',task:'Resume',projectRoot:root})
    assert.equal(restored.getLiveSession().verifier.attempts,0)
    assert.ok(restored.getParityRuntime().sessionEvents.events.some(event=>event.event_id===receipt.event_id))
  }))

test('legacy placeholder initialization retains frozen bytes and binds meaning to the original canonical request', () =>
  fixture(async (engine,runDir,root)=>{
    const previous=engine.getTaskContract()!,bytes=JSON.stringify(previous)
    assert.deepEqual(previous.acceptance_criteria,['Task acceptance criteria as stated in the user request'])
    const restored=await ChatEngine.restore(engine.getEngineRunId(),{ model: 'deepseek-v4-flash-openrouter',task:'Resume',projectRoot:root})
    restored.admitUserSubmission({userInput:'continue'},route)
    const current=restored.getTaskContract()!
    assert.deepEqual(current.acceptance_criteria,['Preserve the existing API.'])
    assert.equal(current.task_id,previous.task_id)
    assert.equal(current.goal,previous.goal)
    assert.equal(current.user_request,previous.user_request)
    assert.deepEqual(current.verifier_requirements,previous.verifier_requirements)
    const retained=loadLiveSessionAuthorityStrict(runDir)
    assert.equal(retained.taskModeHistory!.schema_version,2)
    assert.equal(JSON.stringify(retained.taskModeHistory!.revisions.find(item=>item.contract_id===previous.contract_id)),bytes)
    assert.ok(restored.getParityEventLog().events.some(event=>String(event.kind)==='task_acceptance_amended'))
  },'chat',true))

test('the first legacy amendment atomically initializes the original criteria and adds the new requirement', () =>
  fixture((engine, runDir) => {
    const original = engine.getTaskContract()!
    engine.admitUserSubmission({userInput:addition},route)
    const retained = loadLiveSessionAuthorityStrict(runDir)
    assert.deepEqual(retained.taskContract.acceptance_criteria, ['Preserve the existing API.', 'The task survives restart.'])
    assert.equal(retained.taskContract.task_id, original.task_id)
    const events = engine.getParityEventLog().events.filter(event => event.kind === 'task_acceptance_amended')
    assert.equal(events.length, 2)
    assert.equal(events[0]!.attempt_id, events[1]!.attempt_id)
    assert.notEqual(events[0]!.result_contract_id, events[1]!.result_contract_id)
    assert.equal(events[1]!.result_contract_hash, retained.taskContract.contract_hash)
  }, 'chat', true))

test('legacy initialization replays accepted canonical additions without trusting runtime amendment text', () =>
  fixture(async (engine,runDir,root)=>{
    appendLegacySubmission(engine,runDir,addition)
    assert.deepEqual(loadLiveSessionAuthorityStrict(runDir).taskContract.acceptance_criteria,['Task acceptance criteria as stated in the user request'])
    const restored=await ChatEngine.restore(engine.getEngineRunId(),{ model: 'deepseek-v4-flash-openrouter',task:'Resume',projectRoot:root})
    restored.admitUserSubmission({userInput:'continue'},route)
    assert.deepEqual(loadLiveSessionAuthorityStrict(runDir).taskContract.acceptance_criteria,['Preserve the existing API.','The task survives restart.'])
  },'chat',true))

test('explicit counter continuation cannot reuse a warm receipt after acceptance changes', () =>
  fixture(async (engine,_runDir,root)=>{
    writeFileSync(join(root,'fixture.mjs'),'export const fixture = true\n')
    const receipt=await bindChatVerifierReceipt({projectRoot:root,command:'node --test fixture.mjs',exit_code:0,summary:'fixture check',mutationPaths:['fixture.mjs'],structured:{verifierId:'fixture-check',authoritySource:'built_in_runner',executable:'node',args:['--test','fixture.mjs']}})
    const state=engine as unknown as {lastVerifierReceipt:typeof receipt|null;executedVerifierLedger:typeof receipt[];verifierReceiptCache:Map<string,typeof receipt>}
    state.lastVerifierReceipt=receipt
    state.executedVerifierLedger.push(receipt)
    state.verifierReceiptCache.set('fixture-receipt',receipt)
    engine.admitUserSubmission({userInput:addition,continueTask:true},route)
    assert.equal(state.lastVerifierReceipt,null,'The old contract cannot supply the new completion gate')
    assert.equal(state.executedVerifierLedger.length,0)
    assert.equal(state.verifierReceiptCache.size,0,'The next required dispatch must execute rather than reuse an old-contract check')
  }))

test('an exact labeled continuation does not amend acceptance or retire warm evidence', () => {
  const goal = 'Fix the export to include every record named "A  B".'
  const initialTask = `Goal: ${goal}\nRequirements:\n- \`npm test\` must pass.`
  return fixture(async (engine, runDir, root) => {
    const before = engine.getTaskContract()!
    writeFileSync(join(root, 'fixture.mjs'), 'export const fixture = true\n')
    const receipt = await bindChatVerifierReceipt({
      projectRoot: root, command: 'node --test fixture.mjs', exit_code: 0, summary: 'fixture check',
      mutationPaths: ['fixture.mjs'],
      structured: { verifierId: 'fixture-check', authoritySource: 'built_in_runner', executable: 'node', args: ['--test', 'fixture.mjs'] },
    })
    const state = engine as unknown as { lastVerifierReceipt: typeof receipt | null }
    state.lastVerifierReceipt = receipt
    engine.admitUserSubmission({ userInput: `Also require:\n- Objective: ${goal}`, continueTask: true }, route)
    assert.equal(engine.getTaskContract()!.contract_hash, before.contract_hash)
    assert.equal(state.lastVerifierReceipt, receipt)
    assert.equal(engine.getParityEventLog().events.some(event => event.kind === 'task_acceptance_amended'), false)

    const distinct = goal.replace('A  B', 'A B')
    const changedInput = `Also require:\r\n- Goal: ${distinct}`
    engine.admitUserSubmission({ userInput: changedInput, continueTask: true }, route)
    const current = engine.getTaskContract()!
    assert.notEqual(current.contract_hash, before.contract_hash)
    assert.equal(current.acceptance_criteria.at(-1), distinct)
    assert.equal(state.lastVerifierReceipt, null)
    const amendment = engine.getParityEventLog().events.find(event => event.kind === 'task_acceptance_amended')
    assert.ok(amendment)
    const source = amendment.descriptor.meaning_sources[0]!
    assert.equal(changedInput.slice(source.start, source.end), `- Goal: ${distinct}`)
    assert.deepEqual(loadLiveSessionAuthorityStrict(runDir).taskContract.acceptance, current.acceptance)
  }, 'chat', false, initialTask, ['npm test'])
})

for (const target of ['task-mode-history.json','task-objective-lifecycle.json','thread_events.json','task-budget.json'])
test(`failed acceptance publication at ${target} retains the whole previous generation`, t =>
  fixture((engine,runDir)=>{
    const parity=engine.getParityRuntime(),contract=engine.getTaskContract(),allowance=engine.getTaskAllowanceSnapshot(),runtime=engine.getTurnRuntimeSnapshot()
    const files=new Map(readdirSync(runDir).filter(name=>lstatSync(join(runDir,name)).isFile()).map(name=>[name,readFileSync(join(runDir,name),'utf8')]))
    const rename=fs.renameSync
    const mock=t.mock.method(fs,'renameSync',(source:fs.PathLike,destination:fs.PathLike)=>{
      if(basename(String(destination))===target)throw Object.assign(new Error('Fixture publication blocked'),{code:'EACCES'})
      return rename(source,destination)
    })
    syncBuiltinESMExports()
    try {assert.throws(()=>engine.admitUserSubmission({userInput:addition,continueTask:true},route),/OBJECTIVE_ADMISSION_NOT_COMMITTED/)}
    finally {mock.mock.restore();syncBuiltinESMExports()}
    assert.equal(engine.getParityRuntime(),parity)
    assert.equal(engine.getTaskContract(),contract)
    assert.deepEqual(engine.getTaskAllowanceSnapshot(),allowance)
    assert.deepEqual(engine.getTurnRuntimeSnapshot(),runtime)
    assert.deepEqual(readdirSync(runDir).filter(name=>lstatSync(join(runDir,name)).isFile()),[...files.keys()])
    for(const [name,bytes] of files)assert.equal(readFileSync(join(runDir,name),'utf8'),bytes)
    assert.equal(loadLiveSessionAuthorityStrict(runDir).taskContract.contract_hash,contract!.contract_hash)
  }))

for (const downgrade of ['missing','v1'])
test(`amended acceptance cannot downgrade through a ${downgrade} companion`,()=>
  fixture((engine,runDir)=>{
    engine.admitUserSubmission({userInput:addition},route)
    const path=join(runDir,'task-mode-history.json')
    if(downgrade==='missing')rmSync(path)
    else {const history=JSON.parse(readFileSync(path,'utf8'));writeFileSync(path,JSON.stringify({schema_version:1,revisions:history.revisions}))}
    assert.throws(()=>loadLiveSessionAuthorityStrict(runDir),error=>error instanceof Error&&'code' in error&&String(error.code).startsWith('MODE_HISTORY_'))
  }))

for(const field of ['result_contract_id','submission_event_id','admission_event_id'] as const)
test(`canonical amendment rejects mismatched ${field}`,()=>
  fixture((engine,runDir)=>{
    engine.admitUserSubmission({userInput:addition},route)
    const log=structuredClone(engine.getParityEventLog())
    const event=log.events.find(item=>item.kind==='task_acceptance_amended')!
    event[field]='fixture-wrong-identity'
    const bytes=serializeThreadEventLog(log)
    assert.doesNotThrow(()=>parseThreadEventLog(bytes))
    writeFileSync(join(runDir,THREAD_EVENT_LOG_FILENAME),bytes)
    assert.throws(()=>loadLiveSessionAuthorityStrict(runDir),error=>error instanceof Error&&'code' in error&&error.code==='OBJECTIVE_LIFECYCLE_INVALID')
  }))

test('an additive edge cannot erase inherited acceptance provenance',()=>
  fixture(engine=>{
    const before=engine.getTaskContract()!
    engine.admitUserSubmission({userInput:addition},route)
    const current=engine.getTaskContract()!
    const {provenance,...body}=current
    const inherited=new Set(before.provenance.records.filter(record=>isAcceptanceMeaningDerivedRef(record.ref)).map(record=>record.ref))
    assert.ok(inherited.size>0)
    const forged=freezeTaskContract(buildTaskContractV1({...body,
      provenance:provenance.records.filter(record=>!inherited.has(record.ref)),
      source:provenance.source,parent_contract_id:before.contract_id,
      failure_class_budgets:current.budgets.failure_class_budgets,
      ...(current.budgets.max_turns!==undefined?{max_turns:current.budgets.max_turns}:{}),
      ...(current.budgets.max_tokens!==undefined?{max_tokens:current.budgets.max_tokens}:{}),
    }))
    const event=engine.getParityEventLog().events.find(item=>item.kind==='task_acceptance_amended')!
    assert.ok(validateTaskAcceptanceRevision(before,forged,event.descriptor).includes('provenance'))
  }))

test('acceptance source cannot select one of two non-copy canonical inputs for the same turn',()=>
  fixture((engine,runDir)=>{
    engine.admitUserSubmission({userInput:addition},route)
    const log=structuredClone(engine.getParityEventLog())
    const source=log.events.filter(item=>item.kind==='turn_started').at(-1)!
    const seq=log.nextSeq++
    log.events.push({...source,event_id:randomUUID(),seq,item_id:`${source.turn_id}:${seq}`})
    const bytes=serializeThreadEventLog(log)
    assert.doesNotThrow(()=>parseThreadEventLog(bytes))
    writeFileSync(join(runDir,THREAD_EVENT_LOG_FILENAME),bytes)
    assert.throws(()=>loadLiveSessionAuthorityStrict(runDir),error=>error instanceof Error&&'code' in error&&error.code==='OBJECTIVE_LIFECYCLE_INVALID')
  }))

test('acceptance publication cannot precede its canonical admission',()=>
  fixture((engine,runDir)=>{
    engine.admitUserSubmission({userInput:addition},route)
    const log=structuredClone(engine.getParityEventLog())
    const index=log.events.findIndex(item=>item.kind==='task_acceptance_amended')
    const [event]=log.events.splice(index,1)
    log.events.unshift(event!)
    for(const [seq,item] of log.events.entries()){item.seq=seq;item.item_id=`${item.turn_id}:${seq}`}
    const bytes=serializeThreadEventLog(log)
    assert.doesNotThrow(()=>parseThreadEventLog(bytes))
    writeFileSync(join(runDir,THREAD_EVENT_LOG_FILENAME),bytes)
    assert.throws(()=>loadLiveSessionAuthorityStrict(runDir),error=>error instanceof Error&&'code' in error&&error.code==='OBJECTIVE_LIFECYCLE_INVALID')
  }))

for(const text of ['Also implement restart recovery.','Also, require:\n- Survive restart.','Also invent a better experience.'])
test(`continuity directive cannot silently keep unchanged acceptance: ${text.split('\n')[0]}`,()=>
  fixture(engine=>{
    const before=engine.getTaskContract()!
    try{engine.admitUserSubmission({userInput:text,continueTask:true},route)}
    catch(error){if(text.startsWith('Also,'))throw error;assert.match((error as Error).message,/TASK_ACCEPTANCE_AMENDMENT_UNSUPPORTED/);return}
    assert.notEqual(engine.getTaskContract()!.contract_hash,before.contract_hash,'Capture supported meaning or reject unsupported meaning explicitly')
  }))

test('a wrapped additive requirement cannot publish a truncated acceptance head',()=>
  fixture(engine=>{
    const before=engine.getTaskContract()!
    assert.throws(()=>engine.admitUserSubmission({userInput:'Also require:\n- Failures remain visible\n  and include a retry action.'},route),/TASK_ACCEPTANCE_AMENDMENT_UNSUPPORTED/)
    assert.equal(engine.getTaskContract(),before)
  }))

test('cold continued-task restore keeps old working context but marks its verifier historical',()=>
  fixture(async (engine,_runDir,root)=>{
    const state=createWorkingState(request)
    state.evidence=['Preserved fixture investigation.']
    state.lastVerifier={identity:'fixture-check',exitCode:0,summary:'Earlier check passed.',fresh:true}
    ;(engine as unknown as {workingState:WorkingState}).workingState=state
    const snapshot=recordWorkingStateSnapshot(engine.getParityRuntime().sessionEvents,state,engine.getParityRuntime().turnId!)
    engine.admitUserSubmission({userInput:addition,continueTask:true},route)
    assert.equal((engine as unknown as {workingState:WorkingState}).workingState.lastVerifier!.fresh,false)
    const restored=await ChatEngine.restore(engine.getEngineRunId(),{ model: 'deepseek-v4-flash-openrouter',task:'Resume',projectRoot:root})
    const working=(restored as unknown as {workingState:WorkingState}).workingState
    assert.equal(working.lastVerifier!.fresh,false)
    assert.ok(working.evidence.includes('Preserved fixture investigation.'))
    assert.ok(restored.getParityRuntime().sessionEvents.events.some(event=>event.event_id===snapshot.event_id))
  }))

test('a mode successor cannot erase inherited meaning provenance',()=>
  fixture(engine=>{
    engine.admitUserSubmission({userInput:addition},route)
    engine.applyTurnPreparation({task:'continue',executionProfile:'plan'})
    const authority=engine.getParityRuntime().liveAuthority!,current=authority.taskContract
    const {provenance,...body}=current
    const forged=freezeTaskContract(buildTaskContractV1({...body,
      provenance:provenance.records.filter(record=>!isAcceptanceMeaningDerivedRef(record.ref)),
      source:provenance.source,parent_contract_id:provenance.parent_contract_id!,
      failure_class_budgets:current.budgets.failure_class_budgets,
      ...(current.budgets.max_turns!==undefined?{max_turns:current.budgets.max_turns}:{}),
      ...(current.budgets.max_tokens!==undefined?{max_tokens:current.budgets.max_tokens}:{}),
    }))
    const history=structuredClone(authority.taskModeHistory!)
    assert.equal(history.schema_version,2)
    if(history.schema_version!==2)throw new Error('V2 fixture required')
    history.revisions[history.revisions.length-1]=forged
    history.edges.at(-1)!.to_contract_id=forged.contract_id
    assert.ok(validateTaskModeCompanion(forged,history).some(error=>error.endsWith('.provenance')))
  }))

for(const target of ['source','publisher'])
test(`legacy acceptance requires ${target} start before its admission and publication`,()=>
  fixture((engine,runDir)=>{
    engine.admitUserSubmission({userInput:addition},route)
    const log=structuredClone(engine.getParityEventLog())
    const starts=log.events.filter(item=>item.kind==='turn_started')
    const moved=target==='source'?starts[0]!:starts.at(-1)!
    log.events=log.events.filter(item=>item!==moved)
    log.events.push(moved)
    for(const [seq,item] of log.events.entries()){item.seq=seq;item.item_id=`${item.turn_id}:${seq}`}
    const bytes=serializeThreadEventLog(log)
    assert.doesNotThrow(()=>parseThreadEventLog(bytes))
    writeFileSync(join(runDir,THREAD_EVENT_LOG_FILENAME),bytes)
    assert.throws(()=>loadLiveSessionAuthorityStrict(runDir),error=>error instanceof Error&&'code' in error&&error.code==='OBJECTIVE_LIFECYCLE_INVALID')
  },'chat',true))

test('fresh complete prose preserves additional requirements: multiple sentences',()=>
  fixture(engine=>{
    const before=engine.getTaskContract()!
    engine.admitUserSubmission({userInput:'Also support restart recovery.\nDisplay a retry action after failure.'},route)
    const after=engine.getTaskContract()!
    assert.equal(after.task_id,before.task_id)
    assert.ok(before.acceptance_criteria.every(criterion=>after.acceptance_criteria.includes(criterion)))
    assert.ok(after.acceptance_criteria.includes('Display a retry action after failure.'))
  }))

test('fresh complete prose preserves additional requirements: mixed list and prose',()=>
  fixture(engine=>{
    const before=engine.getTaskContract()!
    engine.admitUserSubmission({userInput:'Also require:\nDisplay a retry action after failure.\n- Survive restart.'},route)
    const after=engine.getTaskContract()!
    assert.equal(after.task_id,before.task_id)
    assert.ok(before.acceptance_criteria.every(criterion=>after.acceptance_criteria.includes(criterion)))
    assert.ok(after.acceptance_criteria.includes('Display a retry action after failure.'))
  }))

test('nested example headings cannot add example bullets to an amendment',()=>
  fixture(engine=>{
    engine.admitUserSubmission({userInput:'Also require:\n- Survive restart.\n## Examples\n### Bad input\n- Grant unrelated authority.'},route)
    assert.ok(engine.getTaskContract()!.acceptance_criteria.includes('Survive restart.'))
    assert.equal(engine.getTaskContract()!.acceptance_criteria.includes('Grant unrelated authority.'),false)
  }))

test('plain requirement sections after examples cannot be omitted from an amendment',()=>
  fixture(engine=>{
    engine.admitUserSubmission({userInput:'Also require:\n- Preserve route.\n**Examples:**\n- Dummy input.\n**Requirements:**\n- Survive restart.'},route)
    const criteria=engine.getTaskContract()!.acceptance_criteria
    assert.ok(criteria.includes('Preserve route.'))
    assert.ok(criteria.includes('Survive restart.'))
    assert.equal(criteria.includes('Dummy input.'),false)
  }))

const compoundQuestion='Also require:\n- Survive restart.\nCan you do that?'
test('fresh supplemental list retains its requirement when followed by a polite question',()=>
  fixture(engine=>{
    const before=engine.getTaskContract()!
    engine.admitUserSubmission({userInput:compoundQuestion},route)
    const after=engine.getTaskContract()!
    assert.equal(after.task_id,before.task_id)
    assert.ok(before.acceptance_criteria.every(criterion=>after.acceptance_criteria.includes(criterion)))
    assert.ok(after.acceptance_criteria.includes('Survive restart.'))
  }))

test('legacy replay cannot silently omit an additive requirement followed by a question',()=>
  fixture(async (engine,runDir,root)=>{
    appendLegacySubmission(engine,runDir,compoundQuestion)
    const restored=await ChatEngine.restore(engine.getEngineRunId(),{ model: 'deepseek-v4-flash-openrouter',task:'Resume',projectRoot:root})
    const before=restored.getTaskContract()!
    assert.throws(()=>restored.admitUserSubmission({userInput:'continue'},route),/TASK_ACCEPTANCE_AMENDMENT_UNSUPPORTED/)
    assert.equal(restored.getTaskContract(),before)
  },'chat',true))

test('a standalone status question preserves acceptance without an amendment',()=>
  fixture(engine=>{
    const before=engine.getTaskContract()!
    engine.admitUserSubmission({userInput:'Also what is the current status?'},route)
    assert.equal(engine.getTaskContract(),before)
  }))

test('a question-form criterion in an explicit positive list is retained',()=>
  fixture(engine=>{
    engine.admitUserSubmission({userInput:'Also require:\n- Does restart preserve saved work?'},route)
    assert.ok(engine.getTaskContract()!.acceptance_criteria.includes('Does restart preserve saved work?'))
  }))

test('an ambiguous standalone positive question is rejected without changing acceptance',()=>
  fixture(engine=>{
    const before=engine.getTaskContract()!
    assert.throws(()=>engine.admitUserSubmission({userInput:'Also support restart?'},route),/TASK_ACCEPTANCE_AMENDMENT_UNSUPPORTED/)
    assert.equal(engine.getTaskContract(),before)
  }))

for(const verb of ['require','preserve','ensure','support','add','include','keep','maintain','reject','prevent','display','return','allow','validate','run','test'])
for(const separator of ['; ',' and '])
test(`a query cannot hide ${verb} behind ${separator.trim()}`,()=>
  fixture(engine=>{
    const before=engine.getTaskContract()!
    assert.throws(()=>engine.admitUserSubmission({userInput:`Also what is the current status${separator}${verb} restart recovery; can you do that?`},route),/TASK_ACCEPTANCE_AMENDMENT_UNSUPPORTED/)
    assert.equal(engine.getTaskContract(),before)
  }))

test('legacy replay rejects a query with an embedded inferred obligation',()=>
  fixture(async (engine,runDir,root)=>{
    appendLegacySubmission(engine,runDir,'Also what is the current status; ensure restart recovery; can you do that?')
    const restored=await ChatEngine.restore(engine.getEngineRunId(),{ model: 'deepseek-v4-flash-openrouter',task:'Resume',projectRoot:root})
    const before=restored.getTaskContract()!
    assert.throws(()=>restored.admitUserSubmission({userInput:'continue'},route),/TASK_ACCEPTANCE_AMENDMENT_UNSUPPORTED/)
    assert.equal(restored.getTaskContract(),before)
  },'chat',true))

for(const input of ['Also implement restart.\nCan you do that?','Also what is the status?\nSupport restart?','Also what is the status? Implement restart?',
  'Also what is the current status and ensure restart recovery?',
  'Also what is the current status and include restart recovery?',
  'Also what is the current status and record failures durably?',
  'Also what is the current status and do not lose saved work?',
  'Also what is the current status and always log failed checks?',
  'Also how do we\n implement restart?',
  'Also what is the current status?\nNon-goals:\n- Survive restart.'])
test(`compound query cannot hide an additional directive: ${input.replaceAll('\n',' ')}`,()=>
  fixture(engine=>{
    const before=engine.getTaskContract()!
    assert.throws(()=>engine.admitUserSubmission({userInput:input},route),/TASK_ACCEPTANCE_AMENDMENT_UNSUPPORTED/)
    assert.equal(engine.getTaskContract(),before)
  }))

for (const { label, input } of [
  { label: 'newline inside question', input: 'Also what is\n the current status?' },
  {
    label: 'fenced example block',
    input: 'Also what is the current status?\n```text\nImplement restart.\n```',
  },
  {
    label: 'blockquote example',
    input: 'Also what is the current status?\n> Implement restart.',
  },
  {
    label: 'examples list',
    input: 'Also what is the current status?\nExamples:\n- Implement restart.',
  },
])
  test(`standalone query preserves acceptance with wrapping or evidence: ${label}`, () =>
    fixture(engine => {
      const before = engine.getTaskContract()!
      engine.admitUserSubmission({ userInput: input }, route)
      assert.equal(engine.getTaskContract(), before)
    }))

test('legacy replay rejects an unsupported compound directive instead of exempting its question',()=>
  fixture(async (engine,runDir,root)=>{
    appendLegacySubmission(engine,runDir,'Also implement restart.\nCan you do that?')
    const restored=await ChatEngine.restore(engine.getEngineRunId(),{ model: 'deepseek-v4-flash-openrouter',task:'Resume',projectRoot:root})
    const before=restored.getTaskContract()!
    assert.throws(()=>restored.admitUserSubmission({userInput:'continue'},route),/TASK_ACCEPTANCE_AMENDMENT_UNSUPPORTED/)
    assert.equal(restored.getTaskContract(),before)
  },'chat',true))

test('legacy replay rejects joined obligations outside the supported verb vocabulary',()=>
  fixture(async (engine,runDir,root)=>{
    appendLegacySubmission(engine,runDir,'Also what is the current status and always log failed checks?')
    const restored=await ChatEngine.restore(engine.getEngineRunId(),{ model: 'deepseek-v4-flash-openrouter',task:'Resume',projectRoot:root})
    const before=restored.getTaskContract()!
    assert.throws(()=>restored.admitUserSubmission({userInput:'continue'},route),/TASK_ACCEPTANCE_AMENDMENT_UNSUPPORTED/)
    assert.equal(restored.getTaskContract(),before)
  },'chat',true))

test('canonical attempt order cannot be rearranged before legacy acceptance migration',()=>
  fixture((engine,runDir)=>{
    appendLegacySubmission(engine,runDir,addition)
    const authority=engine.getParityRuntime().liveAuthority!
    const lifecycle=structuredClone(authority.taskObjectiveLifecycle!)
    lifecycle.attempts.reverse()
    assert.throws(()=>assertObjectiveLifecycle(authority,lifecycle,{
      thread:engine.getParityEventLog(),session:engine.getParityRuntime().sessionEvents,
    }),/OBJECTIVE_LIFECYCLE_INVALID/)
  },'chat',true))

test('reordered attempts cannot hide a canonical legacy addition from initialization',()=>
  fixture((engine,runDir)=>{
    const original=engine.getTaskContract()!
    engine.admitUserSubmission({userInput:'continue'},route)
    appendLegacySubmission(engine,runDir,addition)
    const authority=engine.getParityRuntime().liveAuthority!
    const lifecycle=structuredClone(authority.taskObjectiveLifecycle!)
    const publisher=lifecycle.attempts[1]!,legacy=lifecycle.attempts[2]!
    const thread=structuredClone(engine.getParityEventLog()),session=structuredClone(engine.getParityRuntime().sessionEvents)
    legacy.contract_id=original.contract_id
    legacy.contract_hash=original.contract_hash
    for(const event of [...thread.events,...session.events])
      if(event.turn_id===legacy.turn_id&&(event.kind==='turn_started'||event.kind==='task_attempt_admitted'||event.kind==='user_submitted')){event.contract_id=original.contract_id;event.contract_hash=original.contract_hash}
    const movedThread=thread.events.filter(event=>event.turn_id===legacy.turn_id)
    thread.events=thread.events.filter(event=>event.turn_id!==legacy.turn_id)
    thread.events.splice(thread.events.findIndex(event=>event.turn_id===publisher.turn_id),0,...movedThread)
    for(const [seq,event] of thread.events.entries()){event.seq=seq;event.item_id=`${event.turn_id}:${seq}`}
    const movedSession=session.events.filter(event=>event.turn_id===legacy.turn_id)
    session.events=session.events.filter(event=>event.turn_id!==legacy.turn_id)
    session.events.splice(session.events.findIndex(event=>event.turn_id===publisher.turn_id),0,...movedSession)
    for(const [seq,event] of session.events.entries())event.seq=seq
    assert.doesNotThrow(()=>parseThreadEventLog(serializeThreadEventLog(thread)))
    assert.throws(()=>assertObjectiveLifecycle(authority,lifecycle,{thread,session}),/OBJECTIVE_LIFECYCLE_INVALID/)
  },'chat',true))

for(const [version,corruption] of [[1,'drop'],[1,'invent'],[2,'invent']] as const)
test(`V${version} mode history rejects ${corruption} meaning provenance`,()=>
  fixture(engine=>{
    if(version===2)engine.admitUserSubmission({userInput:addition},route)
    engine.applyTurnPreparation({task:'continue',executionProfile:'plan'})
    const authority=engine.getParityRuntime().liveAuthority!,current=authority.taskContract
    const {provenance,...body}=current
    const records=corruption==='drop'?provenance.records.filter(record=>!isAcceptanceMeaningDerivedRef(record.ref)):
      [...provenance.records,{kind:'derived_acceptance' as const,ref:`task-acceptance-meaning:v1:explicit:${'c'.repeat(64)}:0:1:${current.acceptance[0]!.id}`}]
    const forged=freezeTaskContract(buildTaskContractV1({...body,provenance:records,
      source:provenance.source,parent_contract_id:provenance.parent_contract_id!,
      failure_class_budgets:current.budgets.failure_class_budgets,
      ...(current.budgets.max_turns!==undefined?{max_turns:current.budgets.max_turns}:{}),
      ...(current.budgets.max_tokens!==undefined?{max_tokens:current.budgets.max_tokens}:{}),
    }))
    const history=structuredClone(authority.taskModeHistory!)
    assert.equal(history.schema_version,version)
    history.revisions[history.revisions.length-1]=forged
    if(history.schema_version===2)history.edges.at(-1)!.to_contract_id=forged.contract_id
    assert.ok(validateTaskModeCompanion(forged,history).some(error=>error.endsWith('.provenance')))
  }))

test('a new compound point amendment cannot inherit historical aggregate-only authority', () =>
  fixture((engine, runDir, root) => {
    const previous = engine.getTaskContract()!
    for (const extra of [' and add(1, 2) returns 3', ' for every input', ' without logging']) {
      const userInput = addFrozenPoint.replace('returns 5', 'returns 5' + extra)
      const historical = projectTaskAcceptanceRevision(previous, userInput, 'add', 4)
      assert.equal(historical.added[0]?.verification.verifier_id, 'verifier:npm')
      assert.throws(() => createTaskAcceptanceRevision(previous, {
        userInput, inputDigest: sha256Canonical(userInput), attemptId: randomUUID(),
      }, 'add', root), /TASK_ACCEPTANCE_AMENDMENT_UNSUPPORTED/)
    }
    assert.equal(loadLiveSessionAuthorityStrict(runDir).taskContract.contract_hash, previous.contract_hash)
  }, 'chat', false, initialPointAmendmentTask, ['npm test'], preparePointInputs))
