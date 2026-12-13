import assert from 'node:assert/strict'
import test from 'node:test'
import * as taskClass from '../config/chatTaskClass.js'
import { getRequestedTargetContract } from '../stages/taskShape.js'
import { classifyChatTaskIntent } from './chatEngineTaskIntent.js'
import { chatProcessRestrictions, foregroundRestrictionProse } from './chatForegroundCommitment.js'
import { availableChatTools } from './chatToolAvailability.js'
import { buildChatToolDefinitions } from './chatToolDefinitions.js'
import { beginUserSubmission, type BeginUserSubmissionInput } from './turnRuntime.js'
import { createThreadEventLog, startTurn } from './threadEventLog.js'
import { restoreTurnRuntime } from './restoreTurnRuntime.js'

function submit(userInput: string, extra: Partial<BeginUserSubmissionInput> = {}) {
  return beginUserSubmission({
    userInput, projectRoot: '.', classifyIntent: classifyChatTaskIntent, ...extra,
  })
}

const topics = [
  'Give me a plan to fix the serializer in io.ts.',
  'Do you have a plan to fix the serializer?',
  'Do you have any advice on how to improve the parser?',
  'What is your strategy to refactor the loader?',
  'Could you draft a migration plan to replace the cache?',
  'Please outline the steps to refactor the importer.',
  'Brainstorm ways to fix and improve caching.',
  'With a fresh perspective help me brainstorm and advise me on how we could improve routing.',
  'Advise us on whether to update the config.',
  'Before we implement anything, explain how you would fix the serializer.',
  'Before changing io.ts, describe the fix.',
  'How would you repair the parser and update the tests?',
  'What would it take to add a filter?',
  'Check whether the export works. Report the result only.',
]

test('a plan, advice or inspection stays read-only across intent, override, replay and file targets', () => {
  for (const task of topics) {
    assert.equal(classifyChatTaskIntent(task), 'explain', task)
    for (const state of [
      submit(task), submit(task, { operation: 'CHANGE', taskIntent: 'execute' }),
      submit(task, { replayOperation: 'MUTATING' }),
    ]) {
      assert.equal(state.effectiveOperation, 'READ_ONLY', task)
      assert.equal(state.taskIntent, 'explain', task)
      assert.equal(state.taskText, task)
    }
    assert.deepEqual(getRequestedTargetContract(task).requestedTargets, [], task)
  }
})

test('a separate implementation instruction and an explicit output file are actionable', () => {
  for (const task of [
    'Correct the addition bug. Check the result.',
    'Please rectify this rounding error.',
    'Could you correct the off-by-one in the loader?',
    'Would you please fix the serializer in io.ts?',
    'Plan the migration and then implement it.',
    'Brainstorm options, then update the importer.',
    'Give me a plan to fix caching. Then apply it.',
    'Write a plan to docs/migration.md.',
    'Implement the proposed plan.',
    'Run npm test. If it fails, fix the importer and rerun it.',
  ]) {
    const state = submit(task)
    assert.notEqual(state.effectiveOperation, 'READ_ONLY', task)
    assert.equal(state.taskIntent, 'execute', task)
    assert.equal(submit(task, { operation: 'READ_ONLY' }).effectiveOperation, 'READ_ONLY', task)
  }
})

test('a direct correction names what to change without having to diagnose a defect', () => {
  for (const goal of [
    'Correct the displayed total when an order has discounts.',
    'Please rectify this rounding calculation.',
    'Could you correct our date formatting?',
    'Correct these labels on the summary screen.',
    'Adjust the report so it shows local dates.',
    'Amend the timeout calculation.',
  ]) {
    for (const tail of ['', ' Check that it works.', ' Run npm test.']) {
      const task = goal + tail
      const state = submit(task)
      assert.equal(state.taskIntent, 'execute', task)
      assert.equal(taskClass.requestsImplementation(task), true, task)
      assert.equal(state.taskShape?.verification, undefined, task)
      assert.equal(state.taskShape?.verificationOnly, undefined, task)
      assert.equal(submit(task, { operation: 'READ_ONLY' }).effectiveOperation, 'READ_ONLY', task)
      assert.equal(submit(task, { replayOperation: 'READ_ONLY' }).effectiveOperation, 'READ_ONLY', task)
      assert.equal(submit(task + ' Ask me before editing.').effectiveOperation, 'READ_ONLY', task)
    }
  }
})

test('a separate direct correction or literal file target survives inspection and evidence stripping', () => {
  for (const task of [
    'Inspect the code. Correct the displayed total.',
    'Review the importer. Then rectify the date range.',
    'Correct `src/math.ts`.',
    'Please adjust src/totals.js.',
    'Only amend `src/math.ts`.',
    'Correct only `src/math.ts`.',
    'Rectify src/math.ts only.',
  ]) {
    assert.equal(submit(task).taskIntent, 'execute', task)
    assert.equal(submit(task + ' Do not change files.').effectiveOperation, 'READ_ONLY', task)
  }
})

test('correction topics, denials and prior verification scopes stay read-only', () => {
  for (const task of [
    'Check that our order total is correct.',
    'Is it correct that the total includes tax?',
    'Correct totals matter. Check that it works.',
    'Inspect the example. "Read the first file. Correct the displayed total."',
    'Review the code. Correct behavior matters.',
    'Review the importer. Example: Correct the date range.',
    'Describe how to correct `src/math.ts`.',
    'Do not correct `src/math.ts`.',
    'Read this quote: “Inspect the code. Correct `src/math.ts`.”',
    'Correct me if I am wrong. Does it round twice?',
    'Describe how to adjust the dates.',
    'Would it be safe to correct the rounding calculation?',
    'Tell me whether to amend the format.',
    'Before correcting the amount, explain the current logic.',
    'Check the label. Do not correct anything.',
    'Check the date formatting without adjusting it.',
    'Report the results. For example: Correct the displayed total.',
    'Correct the displayed total. Do not modify the code.',
  ]) {
    const state = submit(task)
    assert.equal(state.effectiveOperation, 'READ_ONLY', task)
  }
  const previous = submit('Check whether rounding is correct.')
  assert.equal(submit('Also correct the rounding.', { previous }).effectiveOperation, 'READ_ONLY')
})

test('a description of correctness or an example is not an edit request', () => {
  for (const task of [
    'Is the addition correct? Check the result.',
    'Describe the correct output.',
    'Correct behavior is important. Explain the existing code.',
    'Explain how to correct this bug.',
    'Do not correct the rounding error. Just explain it.',
    'Correct the addition bug. Do not change files.',
  ]) assert.equal(submit(task).effectiveOperation, 'READ_ONLY', task)
})

test('passive write denials and approval prerequisites narrow every submission', () => {
  for (const denial of [
    'No files may be modified.', 'No source files should be changed.',
    'Files must not be edited.', 'The codebase must remain unchanged.',
    'No modifications are permitted.', 'Do not edit any files.',
    'Wait for my approval before making changes.', 'Ask before editing any files.',
    'Wait until I approve.', 'Ask for my approval first.', 'Wait until we confirm.',
    'Ask me first.', 'Get my permission first.', 'Wait for explicit approval.',
  ]) {
    const task = 'Fix the importer. ' + denial
    assert.equal(taskClass.hasExplicitEditDenial(task), true, task)
    assert.equal(taskClass.analyzeTaskShape(task).operation, 'READ_ONLY', task)
    assert.equal(submit(task, { operation: 'CHANGE' }).effectiveOperation, 'READ_ONLY', task)
    assert.equal(submit(task, { replayOperation: 'MUTATING' }).effectiveOperation, 'READ_ONLY', task)
  }
})

test('a protected object or quoted example leaves a separate production repair in scope', () => {
  for (const clause of [
    'Without changing the API.', 'Without changing the public API.',
    'Without modifying the contract.', 'Do not change the existing API.',
    'No changes to the API.', 'No changes to tests.', 'Do not change any tests.',
    'Do not modify test files.', 'No test files may be modified.',
    'Tests must not be edited.', 'The sample says “No files may be modified.”',
    '\nExamples:\nNo files may be changed.',
  ]) {
    const task = 'Fix the importer. ' + clause
    assert.equal(taskClass.hasExplicitEditDenial(task), false, task)
    assert.notEqual(submit(task).effectiveOperation, 'READ_ONLY', task)
    assert.equal(submit(task + '\nDo not modify any files.').effectiveOperation, 'READ_ONLY', task)
    assert.equal(submit(clause).effectiveOperation, 'READ_ONLY', clause)
  }
})

test('the requested outcome is distinct from permission and command execution', () => {
  for (const task of [
    'Fix fixture.txt without changing it.', 'Fix this file without changing it.',
    'Fix the importer. No files may be modified.', 'Repair the parser. Do not edit any files.',
    'Run npm test. If it fails, fix the importer and rerun it.',
  ]) assert.equal(taskClass.requestsImplementation(task), true, task)
  for (const task of [...topics,
    'Run npm test and verify the existing work. Do not edit any files.',
    'Run `node tools/report.mjs`.', 'Never change any files.', 'Do not modify the API.',
  ]) assert.equal(taskClass.requestsImplementation(task), false, task)
})

test('continuations preserve new restrictions through status and cold replay', () => {
  const task = 'Fix the importer.'
  const restriction = 'Do not modify any tests.'
  const previous = submit(task)
  const restricted = submit(restriction, { previous, continueTask: true })
  assert.equal(restricted.taskText, task + '\n' + restriction)
  assert.notEqual(restricted.effectiveOperation, 'READ_ONLY')
  const status = submit('What is the current status?', { previous: restricted, operation: 'CHANGE' })
  assert.equal(status.presentationOnly, true)
  assert.equal(status.effectiveOperation, 'READ_ONLY')
  assert.equal(status.taskText, restricted.taskText)
  const continued = submit('Continue', { previous: status })
  assert.equal(continued.taskText, restricted.taskText)
  assert.equal(continued.taskIntent, 'execute')
  assert.equal(continued.effectiveOperation, restricted.effectiveOperation)
  const log = createThreadEventLog('admission-restrictions')
  for (const [text, explicit] of [[task, false], [restriction, true], ['status?', false], ['Continue', false]] as const) {
    startTurn(log, { task: text, model: 'fixture', provider: 'fixture', projectRoot: '.',
      policyPreset: 'workspace_write', requestedOperation: 'AUTO', requestedContinueTask: explicit,
      objectiveOperation: 'MUTATING' })
  }
  assert.equal(restoreTurnRuntime(log)?.taskText, restricted.taskText)
})

test('test-only replay needs a recorded and still permitted grant', () => {
  const task = 'Add a failing test. Do not change the implementation.'
  for (const grant of [undefined, false, true]) {
    const log = createThreadEventLog('test-asset-admission')
    startTurn(log, { task, model: 'fixture', provider: 'fixture', projectRoot: '.',
      policyPreset: 'workspace_write', requestedOperation: 'AUTO', objectiveOperation: 'READ_ONLY',
      ...(grant === undefined ? {} : { objectiveVerificationFiles: grant }) })
    const restored = restoreTurnRuntime(log)!
    assert.equal(restored.effectiveOperation, 'READ_ONLY')
    assert.equal(restored.taskShape?.verification?.allowNewFiles === true, grant === true)
    const continued = submit('Continue', { previous: restored })
    assert.equal(continued.taskShape?.verification?.allowNewFiles === true, grant === true)
  }
})

test('native schemas mirror the read-only delegation ceiling', () => {
  const state = submit('Give me a plan to improve caching.')
  const tools = availableChatTools(buildChatToolDefinitions(), { operation: state.effectiveOperation, env: {} })
  const child = tools.find(tool => tool.function.name === 'sub_agent')
  assert.ok(child)
  const parameters = child.function.parameters as { properties: { mutation: { enum?: boolean[] } } }
  assert.deepEqual(parameters.properties.mutation.enum, [false])
  assert.ok(tools.some(tool => tool.function.name === 'read_file'))
  assert.ok(!tools.some(tool => ['write_file', 'str_replace', 'apply_patch', 'run_command', 'test_run'].includes(tool.function.name)))
})

test('requests to finish or connect a feature and preserve sibling behavior are implementation work', () => {
  for (const task of [
    'Finish regional date formatting support.',
    'Please complete the payments integration.',
    'Could you wire up the archive action across the client and server?',
    'Wire the filter into the search panel.',
    'Tenant records are duplicated. Fix the regression without changing other tenants.',
    'Fix the import without modifying unrelated records.',
  ]) {
    assert.notEqual(submit(task).effectiveOperation, 'READ_ONLY', task)
    assert.equal(classifyChatTaskIntent(task), 'execute', task)
    assert.equal(submit(task + ' Files must not be changed.').effectiveOperation, 'READ_ONLY', task)
  }
  for (const task of [
    'Finish your explanation.', 'Complete the review.', 'Explain how to wire up payments.',
    'The ticket says “Finish support for exports.”', 'How would you finish the importer?',
    'Fix a record without changing other records or any files.',
  ]) assert.equal(submit(task).effectiveOperation, 'READ_ONLY', task)
})

test('a verifier and a claim about existing work do not request implementation', () => {
  for (const task of [
    'Verify the current change by running `npm test`. Do not edit any files.',
    'Check the proposed fix and report the result.',
    'Verify the existing patch with npm test.',
    'Create a proposal. Do not run the exporter. Do not edit files.',
  ]) {
    assert.equal(taskClass.requestsImplementation(task), false, task)
    assert.equal(submit(task).effectiveOperation, 'READ_ONLY', task)
  }
})

test('passive restrictions survive list markers and approval can be scoped to another action', () => {
  for (const suffix of ['\n- No files may be modified.', '\nRequirements:\n- Files must not be changed.',
    ' Only after I approve.', ' Wait for approval before editing.', ' Ask me before modifying files.']) {
    const task = 'Fix the importer.' + suffix
    assert.equal(submit(task).effectiveOperation, 'READ_ONLY', task)
  }
  for (const task of [
    'Fix the importer. Wait for approval before deployment.',
    'Fix the importer. Ask for my approval before publishing.',
    'Fix the importer. Ask for my approval before running tests.',
    'Fix src/code.ts only. Do not edit src/other.ts.',
    'Fix the importer without changing the tests and rerun npm test.',
    'Use this plan to fix the importer.',
  ]) {
    assert.notEqual(submit(task).effectiveOperation, 'READ_ONLY', task)
    assert.equal(submit(task + ' No files may be modified.').effectiveOperation, 'READ_ONLY', task)
  }
})

test('a protected object alone does not authorize edits', () => {
  for (const scope of ['Do not change any tests.', 'Preserve the API.', 'No changes to tests.']) {
    assert.equal(submit(scope, { operation: 'CHANGE' }).effectiveOperation, 'READ_ONLY', scope)
    assert.equal(classifyChatTaskIntent(scope), 'explain', scope)
  }
})

test('explicit continuations retain each limit independently of the original operation', () => {
  const task = 'Fix the failed debit.'
  const restrictions = [
    'Only change balance.js.',
    'Do not run tests.',
    'Run npm test. If it fails, fix debit.',
    'Only run `node --test balance.test.js`.',
    'Do not modify any files.',
  ]
  let previous = submit(task)
  for (const [index, userInput] of restrictions.entries()) {
    const expected = restrictions.slice(0, index + 1)
    const resumed = submit(userInput, { previous, continueTask: true })
    assert.equal(resumed.durableObjective, task)
    assert.deepEqual(resumed.amendments, expected)
    assert.equal(resumed.taskText, [task, ...expected].join('\n'))
    const status = submit('Status?', { previous: resumed })
    assert.equal(status.effectiveOperation, 'READ_ONLY')
    previous = submit('Continue', { previous: status, operation: 'CHANGE' })
    assert.equal(previous.taskText, resumed.taskText)
    assert.equal(previous.effectiveOperation, resumed.effectiveOperation)
  }
  assert.equal(previous.effectiveOperation, 'READ_ONLY')
  assert.equal(submit('Only change one file.', { previous, continueTask: true, operation: 'CHANGE' }).effectiveOperation,
    'READ_ONLY')
})

test('standalone verification requests retain exact task scope across operation defaults', () => {
  for (const task of [
    'Run npm test.', 'Run the test suite.', 'Execute pytest.',
    'Verify the current change by running `npm test`.',
    'Run npm test and report any failures.',
  ]) {
    assert.equal(submit(task, { operation: 'CHANGE' }).effectiveOperation, 'READ_ONLY', task)
  }
  for (const task of [
    'Run `node tools/export.mjs`.', 'Run `npm test`. If it fails, fix the parser.',
    'Fix the parser. Run `npm test`.', 'Run `node --test parser.test.mjs`. Then update the loader.',
  ]) {
    const snapshot = submit(task)
    assert.notEqual(snapshot.effectiveOperation, 'READ_ONLY', task)
    assert.equal(snapshot.taskShape?.verificationOnly, undefined, task)
  }
  for (const command of ['node --test parser.test.mjs', 'npm test', 'pytest tests/test_parser.py']) {
    const snapshot = submit('Run `' + command + '`.')
    assert.deepEqual(snapshot.taskShape?.verificationOnly, [command])
    assert.deepEqual(submit('Continue', { previous: snapshot }).taskShape?.verificationOnly, [command])
    const amended = submit('Also add a new feature.', { previous: snapshot, operation: 'CHANGE' })
    assert.deepEqual(amended.taskShape?.verificationOnly, [command])
  }
})

test('approval for a separate check withholds the check but leaves an independent repair in scope', () => {
  for (const check of [
    'Run tests only after my approval.',
    'Run tests. Ask me first.',
    'Run the project tests. Wait for my approval.',
    'Run `npm test` only after my approval.',
    'Run cargo test after I approve.',
    'Run `node --test parser.test.mjs` after I approve.',
    'Requirements:\n- Run tests after I approve.',
    'Ask for my approval before running tests.',
  ]) {
    const task = 'Fix the parser. ' + check
    assert.equal(taskClass.hasExplicitEditDenial(task), false, task)
    assert.notEqual(submit(task).effectiveOperation, 'READ_ONLY', task)
    assert.notEqual(submit(task, { operation: 'CHANGE' }).effectiveOperation, 'READ_ONLY', task)
    assert.equal(chatProcessRestrictions(foregroundRestrictionProse(task)).tests, true, task)
    assert.equal(submit(task + ' No files may be changed.').effectiveOperation, 'READ_ONLY', task)
  }
})

test('approval still gates edits in a shared clause, an unqualified request or a separate edit restriction', () => {
  for (const task of [
    'Fix the parser. Ask me first.',
    'Fix the parser only after my approval.',
    'Fix the parser and run tests only after my approval.',
    'Run tests and fix the parser after I approve.',
    'Run tests. Fix the parser. Ask me first.',
    'Fix the parser and run tests. Ask me first.',
    'Fix the parser. Run tests. Ask me before editing.',
    'Fix the parser. Run tests after I approve. Wait for my approval before making edits.',
    'Fix the parser. Run tests. Ask me first. No files may be modified.',
    'Fix the parser. Run tests. Ask for my approval before editing the app.',
  ]) {
    assert.equal(taskClass.hasExplicitEditDenial(task), true, task)
    assert.equal(submit(task, { operation: 'CHANGE' }).effectiveOperation, 'READ_ONLY', task)
  }
})


test('positive intent uses active owner sections consistently with acceptance', () => {
  for (const task of [
    '# Non-goals\n- Update fixture.txt.\n# Task\nDescribe code.',
    '# Examples\nFix fixture.txt.\n# Task\nDescribe code.',
    'Non-goals:\n- Create output.json.\nRequirements:\n- Explain the existing format.',
  ]) {
    assert.equal(taskClass.analyzeTaskShape(task).operation, 'READ_ONLY', task)
    assert.equal(submit(task).effectiveOperation, 'READ_ONLY', task)
  }
  for (const task of [
    'Port parser.js to TypeScript.',
    'Please port parser.js to TypeScript.',
    '# Non-goals\n- Update fixture.txt.\n# Task\nFix parser.js.',
    'Fix fixture.txt. Do not edit anything else.',
    'Update fixture.txt. Do not modify any other files.',
    'Fix fixture.txt, but do not change anything else.',
  ]) {
    assert.equal(taskClass.hasExplicitEditDenial(task), false, task)
    assert.notEqual(submit(task).effectiveOperation, 'READ_ONLY', task)
    assert.equal(submit(task, { operation: 'READ_ONLY' }).effectiveOperation, 'READ_ONLY', task)
  }
  for (const task of [
    'Explain how to port parser.js to TypeScript.',
    'Review the network port.',
    'Do not port parser.js.',
    'Port parser.js to TypeScript. Do not edit any files.',
    'Fix the bug. Do not edit anything else.',
    'Do not edit anything else. Fix fixture.txt.',
    '# Examples\nFix fixture.txt.\n# Task\nDo not edit anything else.',
  ]) assert.equal(submit(task, { operation: 'CHANGE' }).effectiveOperation, 'READ_ONLY', task)
})
