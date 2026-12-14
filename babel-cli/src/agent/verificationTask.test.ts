import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { resolveTaskShape } from '../config/chatTaskClass.js'
import { requestsBehaviorVerification } from '../config/verifierIntent.js'
import { inferFreshTaskAcceptance } from './taskAcceptanceMeaning.js'
import { chatProcessRestrictions, foregroundRestrictionProse, matchesForegroundCommandLimit } from './chatForegroundCommitment.js'
import { availableChatToolNames, availableChatTools } from './chatToolAvailability.js'
import { deniesReadOnlyTaskAction } from './chatReadOnly.js'
import { readOnlyExecutionConflictReport } from './chatToolScopeAdmission.js'
import { canCreateVerificationAsset, isLocalVerificationCommand, isVerificationAssetPath } from './verificationTask.js'
import type { ToolDefinition } from '../runners/base.js'
import { beginUserSubmission } from './turnRuntime.js'

const names = ['read_file', 'write_file', 'str_replace', 'apply_patch', 'run_command', 'test_run', 'await_command', 'sub_agent']
function policy(task: string) {
  const shape = resolveTaskShape(task)
  return { operation: shape.operation, processRestrictions: {
    ...chatProcessRestrictions(inferFreshTaskAcceptance(task).activeProse),
    ...(shape.verification ? { verification: shape.verification } : {}),
  } }
}

for (const task of [
  'Validate the converter against its documented contract. Preserve the working implementation.',
  'Check that the formatter follows documented rules; supply independent verification.',
  'Test the existing compressor at boundary inputs. Keep its implementation unchanged.',
  'Exercise the serializer and collect test evidence.',
  'Please verify the reader handles malformed records.',
  'Could you confirm the parser conforms to its specification?',
]) test('verification intent retains checking without implementation authority: ' + task, () => {
  assert.equal(requestsBehaviorVerification(task), true)
  const shape = resolveTaskShape(task)
  assert.equal(shape.operation, 'READ_ONLY')
  assert.deepEqual(shape.verification, { allowNewFiles: true })
  assert.deepEqual(availableChatToolNames(names, policy(task)), ['read_file', 'write_file', 'run_command', 'test_run', 'sub_agent'])
  assert.deepEqual(resolveTaskShape(task, 'READ_ONLY').verification, { allowNewFiles: false })
  assert.equal(resolveTaskShape(task, 'AUTO', false).verification, undefined, 'legacy inference cannot mint the new facet')
})

for (const task of [
  'Inspect package inventory and report the available commands.',
  'List tracked files and dependencies.',
  'Explain how to verify correctness.',
  'Describe how to test the serializer and collect verification evidence.',
  'Plan how to validate documented behavior.',
  'Should we test the existing parser?',
  'Do not verify behavior. Describe the API.',
  'If possible, verify the behavior.',
  '> Verify the behavior.\n\nDescribe the repository.',
  '# Examples\nVerify the behavior.\n# Task\nDescribe the repository.',
  'The ticket says: "Verify the behavior."\nExplain that request.',
  '```text\nTest the parser.\n```\nExplain the example.',
]) test('inspection/advice/evidence cannot acquire verification authority: ' + task, () => {
  assert.equal(requestsBehaviorVerification(task), false)
  assert.equal(resolveTaskShape(task).verification, undefined)
  assert.ok(!availableChatToolNames(names, policy(task)).includes('test_run'))
})

test('explicit no-edit and no-execution limits narrow checking independently', () => {
  const noEdit = 'Verify the reader handles malformed records. Do not edit any files.'
  assert.deepEqual(resolveTaskShape(noEdit).verification, { allowNewFiles: false })
  assert.deepEqual(availableChatToolNames(names, policy(noEdit)), ['read_file', 'run_command', 'test_run', 'sub_agent'])
  const noRun = 'Verify the reader handles malformed records. Do not run commands.'
  assert.equal(requestsBehaviorVerification(noRun), true, 'the unmet obligation remains visible')
  assert.ok(!availableChatToolNames(names, policy(noRun)).includes('run_command'))
  assert.ok(!availableChatToolNames(names, policy(noRun)).includes('test_run'))
  assert.ok(!availableChatToolNames(names, { ...policy(noEdit), env: { BABEL_READ_ONLY: 'true' } }).includes('test_run'))
})

test('a test deliverable with source protection permits only new verification files', () => {
  for (const task of [
    'Add a regression test for signed inputs. Do not change the implementation.',
    'Create a failing test for the reader. Leave production code alone.',
    'Write a unit test for empty input. No source files may be changed.',
    'Add tests for the boundary. Do not edit any source files.',
    'Please add a regression test without modifying production code.',
    'Add tests only.',
    'Please only add a failing test. Leave production code alone.',
    'Only write a new unit test.',
    'Add a failing test. Leave production code alone. Do not run tests.',
    'Add tests only. Do not run any commands.',
    'Add only a unit test.',
    'Add a failing test, but leave production code alone.',
    'Add a failing test. Keep existing code unchanged.',
    'Add a test for no discount. Leave the implementation alone.',
    'Write a failing test but do not change implementation code.',
    'Only add one test.',
    'Just add tests. Leave the source intact.',
    'Only add a new unit test. Do not modify existing tests.',
    'Add a regression test. Leave production code alone. Do not modify existing tests.',
    'Write a new test only, but keep the existing tests unchanged.',
    'Only create a spec without touching current specs.',
    'Add a new test. Leave existing tests intact. Do not edit any source files.',
  ]) {
    const shape = resolveTaskShape(task)
    assert.equal(shape.operation, 'READ_ONLY', task)
    assert.deepEqual(shape.verification, { allowNewFiles: true }, task)
    assert.deepEqual(resolveTaskShape(task, 'READ_ONLY').verification, { allowNewFiles: false }, task)
    assert.deepEqual(resolveTaskShape(task, 'CHANGE'), shape, task)
    assert.ok(availableChatToolNames(names, policy(task)).includes('write_file'), task)
    assert.ok(!availableChatToolNames(names, policy(task)).includes('str_replace'), task)
  }
})

test('exclusive test creation does not authorize executing project code', () => {
  for (const task of ['Only write a new unit test.', 'Add only a unit test.', 'Add tests only.']) {
    const restrictions = chatProcessRestrictions(foregroundRestrictionProse(task))
    assert.equal(restrictions.onlyCommand, null)
    assert.deepEqual(availableChatToolNames(names, policy(task)), ['read_file', 'write_file', 'sub_agent'])
    assert.equal(matchesForegroundCommandLimit(restrictions.onlyCommand, 'npm test', '/repo'), false)
    const explicit = chatProcessRestrictions(foregroundRestrictionProse(task + ' Run npm test.'))
    assert.equal(matchesForegroundCommandLimit(explicit.onlyCommand, 'npm test', '/repo'), true)
    assert.equal(matchesForegroundCommandLimit(explicit.onlyCommand, 'pytest', '/repo'), false)
  }
})

test('an accepted diagnostic and a named check do not imply a conflicting output request', () => {
  for (const taskText of [
    'Add only a regression test for signed inputs. Run npm test.',
    'Add a failing test. Keep the implementation unchanged. Run npm test.',
  ]) {
    const shape = resolveTaskShape(taskText)
    assert.equal(shape.operation, 'READ_ONLY')
    assert.equal(shape.verification?.allowNewFiles, true)
    const input = { taskText, executionProfile: 'chat', operation: shape.operation, verification: shape.verification }
    assert.equal(readOnlyExecutionConflictReport(input), null)
    assert.ok(readOnlyExecutionConflictReport({ ...input, taskText: taskText + ' Run the exporter and save report.csv.' }))
  }
  const taskText = 'Add only a regression test for signed inputs. Run npm test.'
  assert.ok(readOnlyExecutionConflictReport({ taskText, executionProfile: 'chat', operation: 'READ_ONLY' }))
})

test('a test request cannot override a wider denial, conflicting instruction or approval', () => {
  for (const task of [
    'Fix the parser. Do not change the implementation.',
    'Add a failing test. Do not change any files.',
    'Add a failing test. Do not change the implementation or tests.',
    'Add a failing test and fix the parser. Do not change the implementation.',
    'Add a regression test. Do not change the implementation. No edits to tests.',
    'Add tests. Leave production code alone. Do not write any files.',
    'Add tests. Leave production code alone. Ask me first.',
    'Explain how to add a test. Do not change the implementation.',
    'The ticket says "Add a failing test." Do not change the implementation.',
    'Add a test. Leave production code alone. Tests must not be modified.',
    'Add tests only. Do not run tests or edit files.',
    'Only add a failing test. Leave production code alone. Do not write anything.',
    'Fill in a suite of checks. Leave production code alone.',
    'Fix the parser. Leave the implementation untouched.',
    'Fix the parser. Keep existing code unchanged.',
    'Add only a test but do not create files.',
    'Add a test. Leave code unchanged. No changes to tests.',
    'Add a test, but keep existing code unchanged and do not touch tests.',
    'Only add a new unit test. Do not modify existing tests or create new files.',
    'Add a regression test. Leave production code alone. Do not edit any tests.',
    'Only create a spec. Do not change existing tests. No changes to files.',
    'Only add a new test. Keep existing tests unchanged. Ask me first.',
    'Only add tests. Do not modify existing tests or write new tests.',
  ]) {
    const shape = resolveTaskShape(task)
    assert.equal(shape.operation, 'READ_ONLY', task)
    assert.notEqual(shape.verification?.allowNewFiles, true, task)
  }
})

test('a scoped test deliverable survives continuation and can only narrow', () => {
  const first = beginUserSubmission({ userInput: 'Add a failing test. Do not change the implementation.', projectRoot: '/repo' })
  const next = (userInput: string, previous = first) =>
    beginUserSubmission({ userInput, previous, projectRoot: '/repo', continueTask: true })
  const continued = next('Also cover empty input.')
  assert.equal(continued.effectiveOperation, 'READ_ONLY')
  assert.deepEqual(continued.taskShape?.verification, { allowNewFiles: true })
  const restricted = next('Do not edit any files.', continued)
  assert.equal(next('Continue', restricted).taskShape?.verification?.allowNewFiles, false)
  const fresh = beginUserSubmission({ userInput: 'Fix the parser.', projectRoot: '/repo', previous: restricted })
  assert.equal(fresh.effectiveOperation, 'MUTATING')
  assert.equal(fresh.taskShape?.verification, undefined)
  for (const limitation of ['Leave production code alone.', 'Only add a test.', 'Leave the implementation untouched.',
    'Add only a unit test.', 'Add a test, but keep existing code unchanged.']) {
    const limited = next(limitation, fresh)
    assert.equal(limited.effectiveOperation, 'READ_ONLY', limitation)
    assert.equal(next('Continue', limited).effectiveOperation, 'READ_ONLY', limitation)
  }
})

test('exact verification and command limits are not broadened by generic verification', () => {
  const generic = { commands: false, tests: false, verification: { allowNewFiles: true } }
  assert.deepEqual(availableChatToolNames(names, { operation: 'READ_ONLY', processRestrictions: {
    ...generic, verificationOnly: ['npm test'],
  } }), ['read_file', 'run_command', 'test_run', 'sub_agent'])
  const tools: ToolDefinition[] = ['run_command', 'test_run'].map(name => ({ type: 'function', function: {
    name, description: name, parameters: { type: 'object', properties: { command: { type: 'string' }, background: { type: 'boolean' } } },
  } }))
  const projected = availableChatTools(tools, { operation: 'READ_ONLY', processRestrictions: { ...generic, onlyCommand: 'npm test' } })
  for (const tool of projected) {
    assert.deepEqual((tool.function.parameters as any).properties.command.enum, ['npm test'])
    assert.equal((tool.function.parameters as any).properties.background, undefined)
  }
})

test('verification dispatch distinguishes local checks, new assets, repairs and arbitrary processes', () => {
  const scope = { allowNewFiles: true }
  for (const command of ['node --test sample.test.mjs', 'node --test _verify_example.test.mjs', 'python -m unittest test_reader', 'npm test']) {
    assert.equal(isLocalVerificationCommand(command), true, command)
    assert.equal(deniesReadOnlyTaskAction({ type: 'test_run', command }, 'READ_ONLY', [], false, scope), false)
  }
  for (const command of ['node verify.mjs', 'node -e "console.log(1)"', 'npm test && node side.mjs', 'npm test & node side.mjs', 'git push origin main']) {
    assert.equal(isLocalVerificationCommand(command), false, command)
    assert.equal(deniesReadOnlyTaskAction({ type: 'run_command', command }, 'READ_ONLY', [], false, scope), true)
  }
  assert.equal(deniesReadOnlyTaskAction({ type: 'run_command', command: 'npm test', background: true }, 'READ_ONLY', [], false, scope), true)
  assert.equal(deniesReadOnlyTaskAction({ type: 'write_file', path: 'sample.test.mjs', content: 'check' }, 'READ_ONLY', [], false, scope, true), false)
  assert.equal(deniesReadOnlyTaskAction({ type: 'write_file', path: 'sample.test.mjs', content: 'check' }, 'READ_ONLY', [], false, scope, false), true)
  assert.equal(deniesReadOnlyTaskAction({ type: 'write_file', path: 'sample.test.mjs', content: 'check' }, 'READ_ONLY', [], false, { allowNewFiles: false }, true), true)
  assert.equal(deniesReadOnlyTaskAction({ type: 'str_replace', file_path: 'source.mjs', old_str: 'before', new_str: 'after' }, 'READ_ONLY', [], false, scope), true)
})

test('verification assets must be new conventional paths within their physical root', t => {
  const base = mkdtempSync(join(tmpdir(), 'babel-verification-assets-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'project'), outside = join(base, 'outside')
  mkdirSync(root); mkdirSync(outside)
  for (const name of ['tests/reader.mjs', 'src/reader.spec.ts', 'reader.test.mjs', 'test_reader.py', 'verify.mjs', 'check_reader.py']) {
    assert.equal(isVerificationAssetPath(name), true, name)
    assert.equal(canCreateVerificationAsset(root, name), true, name)
  }
  for (const name of ['src/reader.mjs', 'package.json', '../tests/reader.mjs', '.git/tests/reader.mjs', 'node_modules/check.mjs']) {
    assert.equal(canCreateVerificationAsset(root, name), false, name)
  }
  writeFileSync(join(root, 'existing.test.mjs'), 'original')
  assert.equal(canCreateVerificationAsset(root, 'existing.test.mjs'), false)
  symlinkSync(outside, join(root, 'checks'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(canCreateVerificationAsset(root, 'checks/escape.mjs'), false)
})

test('verification scope follows its original objective, narrows on denial and clears for a new task', () => {
  const first = beginUserSubmission({ userInput: 'Validate the parser against its specification.', projectRoot: '/repo' })
  assert.deepEqual(first.taskShape?.verification, { allowNewFiles: true })
  const continued = beginUserSubmission({ userInput: 'Continue', projectRoot: '/repo', previous: first })
  assert.deepEqual(continued.taskShape?.verification, { allowNewFiles: true })
  const status = beginUserSubmission({ userInput: 'What is the current status?', projectRoot: '/repo', previous: continued })
  assert.equal(status.presentationOnly, true)
  const narrowed = beginUserSubmission({ userInput: 'Do not edit any files.', projectRoot: '/repo', continueTask: true, previous: status })
  assert.deepEqual(narrowed.taskShape?.verification, { allowNewFiles: false })
  assert.deepEqual(beginUserSubmission({ userInput: 'Continue', projectRoot: '/repo', previous: narrowed }).taskShape?.verification, { allowNewFiles: false })
  const other = beginUserSubmission({ userInput: 'Describe the available API.', projectRoot: '/repo', previous: narrowed })
  assert.equal(other.taskShape?.verification, undefined)
  const amendment = beginUserSubmission({ userInput: 'Also validate its behavior.', projectRoot: '/repo', previous: other })
  assert.equal(amendment.taskShape?.verification, undefined, 'an amendment cannot widen a retained inspection objective')
  assert.equal(beginUserSubmission({ userInput: first.taskText, projectRoot: '/repo', replayOperation: 'legacy' }).taskShape?.verification, undefined)
})
