import { strict as assert } from 'node:assert'
import { mkdtempSync, writeFileSync, mkdirSync, linkSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { foregroundRestrictionProse } from './chatForegroundCommitment.js'
import { taskProhibitsDirectTestEdit } from './requestedLocalExecution.js'
import { conditionalRepairCommand, soleConditionalRepairCommand, taskEditDenial } from './task-edit-constraints.js'
import type { ChatToolAction } from './chatToolDefinitions.js'

function write(path: string): ChatToolAction {
  return { type: 'write_file', path, content: 'new' }
}

function workspace(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(join(tmpdir(), 'babel-task-scope-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src/code.ts'), 'a')
  writeFileSync(join(root, 'src/other.ts'), 'b')
  return root
}

test('explicit paths constrain every edit including patches, nested names and opaque effects', t => {
  const root = workspace(t)
  for (const request of ['Fix the bug. Only change src/code.ts.', 'Fix src/code.ts only. Do not edit src/other.ts.', 'Please modify only `src/code.ts`.',
    'Correct `src/code.ts` only.', 'Only adjust src/code.ts.', 'Please amend only src/code.ts.', 'Rectify src/code.ts only.',
    'Only change src/code.ts and run npm test.', 'Fix imports, but only edit src/code.ts.', 'Fix imports. Edit src/code.ts only.']) {
    const guard = (action: ChatToolAction) => taskEditDenial(foregroundRestrictionProse(request), action, root, () => false)
    assert.equal(guard(write('./src/code.ts')), undefined, request)
    assert.equal(guard(write('/app/src/code.ts')), undefined, request)
    for (const path of ['code.ts', 'src/code.ts.bak', 'src/other.ts', 'src/../code.ts']) {
      assert.equal(guard(write(path))?.detail, 'task-path-limit', request + path)
    }
    assert.ok(guard({ type: 'apply_patch', patch: '--- a/src/code.ts\n+++ b/src/code.ts\n@@ -1 +1 @@\n-a\n+c\n--- a/src/other.ts\n+++ b/src/other.ts\n@@ -1 +1 @@\n-b\n+d\n' }))
    assert.ok(guard({ type: 'sub_agent', task: 'fix both', mutation: true }))
    assert.ok(guard({ type: 'run_command', command: 'node modify.mjs' }))
    assert.equal(guard({ type: 'read_file', path: 'src/other.ts' }), undefined)
  }
})

test('a mutation child cannot widen a test preservation clause, while read-only delegation remains available', t => {
  const root = workspace(t)
  for (const request of ['Fix the bug. Do not correct tests.', 'Fix the bug. Do not amend our test suite.', 'Keep the tests intact.',
    'Correct the total, do not amend tests.',
    'Correct the total. Do not change the API or amend tests.', 'Fix the bug. Do not adjust `src/other.ts` or tests.']) {
    const guard = (action: ChatToolAction) => taskEditDenial(foregroundRestrictionProse(request), action, root, () => false)
    assert.ok(guard({ type: 'sub_agent', task: 'fix both', mutation: true }), request)
    assert.equal(guard({ type: 'sub_agent', task: 'investigate', mutation: false }), undefined, request)
    assert.equal(guard(write('src/code.ts')), undefined, request)
  }
  assert.equal(taskEditDenial(['Fix the tests.'], { type: 'sub_agent', task: 'fix both', mutation: true }, root, () => false), undefined)
  const protectedTargets = foregroundRestrictionProse('Fix the bug. Do not adjust `src/other.ts` or tests.')
  assert.ok(taskEditDenial(protectedTargets, write('src/other.ts'), root, () => false))
})

test('ordinary file mentions and examples never narrow the source search', t => {
  const root = workspace(t)
  for (const text of ['Fix src/other.ts.', 'Only change behavior for admins.', 'An old message said “Only edit other.js.”',
    'Fix it. Example: Only change old.ts.', 'Fix the bug without changing the API.']) {
    assert.equal(taskEditDenial(foregroundRestrictionProse(text), write('src/code.ts'), root, () => false), undefined, text)
  }
  const deny = ['Fix the import. Do not edit src/code.ts.']
  assert.ok(taskEditDenial(deny, write('src/code.ts'), root, () => false))
  assert.equal(taskEditDenial(deny, write('src/other.ts'), root, () => false), undefined)
  assert.ok(taskEditDenial(['Only edit README.'], write('src/other.ts'), root, () => false))
  for (const directive of ['Fix this without changing src/code.ts.', 'No changes to src/code.ts.', 'Keep src/code.ts unchanged.']) {
    assert.ok(taskEditDenial([directive], write('src/code.ts'), root, () => false), directive)
    assert.equal(taskEditDenial([directive], write('src/other.ts'), root, () => false), undefined, directive)
  }
  const scope = ['Only change src/code.ts and src/other.ts.']
  assert.equal(taskEditDenial(scope, write('src/other.ts'), root, () => false), undefined)
  assert.ok(taskEditDenial(scope, write('src/third.ts'), root, () => false))
  assert.ok(taskEditDenial([...scope, 'Only edit src/other.ts.'], write('src/code.ts'), root, () => false))
})

test('named input preservation protects direct edits alongside a separately governed foreground operation', t => {
  const root = workspace(t)
  const prose = ['Add an exporter and run it to generate the output. Leave warehouse.json unchanged.']
  const exporter = { type: 'run_command', command: 'python3 exporter.py warehouse.json warehouse.csv' } as const
  assert.ok(taskEditDenial(prose, write('warehouse.json'), root, () => false))
  assert.equal(taskEditDenial(prose, write('exporter.py'), root, () => false), undefined)
  assert.equal(taskEditDenial(prose, exporter, root, () => false), undefined)
  assert.equal(taskEditDenial(prose, exporter, root, () => false, true)?.detail, 'task-path-limit')
  const exactCheck = ['Run npm test. Leave warehouse.json unchanged.']
  assert.equal(taskEditDenial(exactCheck, { type: 'test_run', command: 'npm test' }, root, () => false, true)?.detail,
    'task-path-limit')
})

test('scope cannot be widened with a physical alias or a hard link', t => {
  const root = workspace(t)
  if (process.platform !== 'win32') {
    symlinkSync('other.ts', join(root, 'src/link.ts'))
    assert.ok(taskEditDenial(['Only edit src/link.ts.'], write('src/link.ts'), root, () => false))
  }
  linkSync(join(root, 'src/code.ts'), join(root, 'alias.ts'))
  assert.ok(taskEditDenial(['Only change alias.ts.'], write('alias.ts'), root, () => false))
})

test('protect tests consistently without prohibiting implementation writes', t => {
  const root = workspace(t)
  for (const request of ['Do not change any tests.', 'No changes to tests.', 'Fix this without changing the tests.',
    'Keep the existing tests unchanged.', 'Fix the rounding bug without modifying the API or any tests.',
    'Fix the rounding bug. Do not change tests, package scripts, or public APIs.',
    'No test files may be modified.', 'Tests must not be edited.', 'Fix this without changing the tests and rerun npm test.',
    'Do not edit tests and rerun npm test.', 'Do not edit test files.']) {
    assert.ok(taskProhibitsDirectTestEdit([request], { type: 'write_file', path: 'src/case.test.ts', content: '' }, root), request)
    assert.equal(taskProhibitsDirectTestEdit([request], { type: 'write_file', path: 'src/code.ts', content: '' }, root), false)
  }
})

test('a conditional request requires matching observed failure before editing', t => {
  const root = workspace(t)
  for (const [request, command] of [
    ['Run npm test. If it fails, fix the addition bug and rerun it.', 'npm test'],
    ['Please run `node --test` and if it fails, fix the issue.', 'node --test'],
    ['If npm test fails, fix it.', 'npm test'],
    ['Run npm test and fix any failures.', 'npm test'],
    ['Run npm test. Fix debit only if it fails.', 'npm test'],
    ['Run npm test. If tests fail, fix debit.', 'npm test'],
    ['Fix debit only if npm test fails.', 'npm test'],
    ['Run npm test, then fix debit only if the tests fail.', 'npm test'],
  ] as const) {
    const prose = foregroundRestrictionProse(request)
    assert.equal(conditionalRepairCommand(prose), command, request)
    assert.equal(taskEditDenial(prose, write('src/code.ts'), root, () => false)?.detail, 'repair-prerequisite', request)
    assert.equal(taskEditDenial(prose, write('src/code.ts'), root, c => c === command), undefined)
    assert.equal(taskEditDenial(prose, { type: 'run_command', command }, root, () => false), undefined)
    assert.ok(taskEditDenial(prose, { type: 'run_command', command: 'node modify.mjs' }, root, () => false))
    assert.ok(taskEditDenial(prose, { type: 'run_command', command, cwd: 'src' }, root, () => false))
  }
  assert.equal(conditionalRepairCommand(['Fix debit only if tests fail.']), null)
  assert.equal(conditionalRepairCommand(['If the suite fails, repair the project.']), null)
  assert.equal(conditionalRepairCommand(['Fix the bug and run npm test.']), undefined)
  assert.equal(conditionalRepairCommand(['Fix loading when the request fails.']), undefined)
  assert.equal(conditionalRepairCommand(['Run npm test. If it fails, report what happened.']), undefined)
})

test('a passing prerequisite cannot discharge an independent deliverable', () => {
  const check = 'Run npm test. If it fails, fix the bug and rerun it.'
  assert.equal(soleConditionalRepairCommand([check]), 'npm test')
  assert.equal(soleConditionalRepairCommand(['Run npm test. Fix debit only if the tests fail.']), 'npm test')
  assert.equal(soleConditionalRepairCommand(['Run npm test and if it fails, fix the bug.']), 'npm test')
  assert.equal(soleConditionalRepairCommand(['Implement cents rounding, if npm test fails fix the bug.']), undefined)
  assert.equal(soleConditionalRepairCommand(['Implement cents rounding.', check]), undefined)
  assert.equal(soleConditionalRepairCommand([check, 'Also add a test.']), undefined)
  assert.equal(soleConditionalRepairCommand(['If npm test fails, fix it and update the docs.']), undefined)
  assert.equal(soleConditionalRepairCommand(['Run npm test. If it fails, fix it. If it passes, add a test.']), undefined)
})


test('relative exclusions bind prior explicit targets and constrain all effect routes', t => {
  const root = workspace(t)
  for (const request of [
    'Fix src/code.ts. Do not edit anything else.',
    'Update `src/code.ts`. Do not modify any other files.',
    'Fix src/code.ts, but do not change anything else.',
  ]) {
    const prose = foregroundRestrictionProse(request)
    assert.equal(taskEditDenial(prose, write('src/code.ts'), root, () => false), undefined, request)
    assert.equal(taskEditDenial(prose, { type: 'read_file', path: 'src/other.ts' }, root, () => false), undefined)
    for (const action of [write('src/other.ts'), write('src/code.ts.bak'),
      { type: 'run_command', command: 'node alter.mjs' },
      { type: 'sub_agent', task: 'edit the project', mutation: true },
      { type: 'apply_patch', patch: '--- a/src/code.ts\n+++ b/src/code.ts\n@@ -1 +1 @@\n-a\n+c\n--- a/src/other.ts\n+++ b/src/other.ts\n@@ -1 +1 @@\n-b\n+d\n' },
    ] as ChatToolAction[]) assert.equal(taskEditDenial(prose, action, root, () => false)?.detail, 'task-path-limit', request)
  }
  const both = foregroundRestrictionProse('Fix src/code.ts and src/other.ts. Do not edit anything else.')
  for (const path of ['src/code.ts', 'src/other.ts']) assert.equal(taskEditDenial(both, write(path), root, () => false), undefined)
  assert.ok(taskEditDenial(both, write('src/third.ts'), root, () => false))
  const intersect = foregroundRestrictionProse('Fix src/code.ts. Do not edit anything else. Update src/other.ts. Do not edit anything else.')
  assert.equal(taskEditDenial(intersect, write('src/code.ts'), root, () => false), undefined)
  assert.ok(taskEditDenial(intersect, write('src/other.ts'), root, () => false), 'later prose cannot widen an earlier exclusivity limit')
  for (const request of [
    'Fix the bug. Do not edit anything else.',
    'Do not edit anything else. Fix src/code.ts.',
    'Fix src/code.ts or src/other.ts. Do not edit anything else.',
    'Fix ../outside.ts. Do not edit anything else.',
    'The note says "Fix src/code.ts." Do not edit anything else.',
  ]) assert.ok(taskEditDenial(foregroundRestrictionProse(request), write('src/code.ts'), root, () => false), request)
})

test('an explicit edit deadline and a completion deadline have different dispatch requirements', t => {
  const root = workspace(t)
  const beforeEdit = ['Adjust the rounding in src/code.ts.', 'Run `npm test` before editing.']
  const beforeFinish = ['Adjust the rounding in src/code.ts.', 'Run `npm test` before finishing.']
  const action = write('src/code.ts')
  const notRun = () => false
  assert.equal(taskEditDenial(beforeFinish, action, root, notRun, false, notRun), undefined)
  assert.equal(taskEditDenial(beforeEdit, action, root, notRun, false, notRun)?.detail, 'edit-prerequisite')
  assert.equal(taskEditDenial(beforeEdit, { type: 'run_command', command: 'npm test', cwd: '.' }, root, notRun, false, notRun), undefined)
  assert.equal(taskEditDenial(beforeEdit, { type: 'run_command', command: 'npm test', cwd: 'src' }, root, notRun, false, notRun)?.detail, 'edit-prerequisite')
  assert.equal(taskEditDenial(beforeEdit, action, root, notRun, false, command => command === 'npm test'), undefined)
})

test('a current input cannot override an approval, a second prohibition or path confinement', t => {
  const root = workspace(t)
  const condition = 'If an entry repeats, do not create summary.txt.'
  const destinations = ['summary.txt', 'count.txt']
  const check = (text: string, action = write('summary.txt')) => taskEditDenial(
    foregroundRestrictionProse(text), action, root, () => false, false, undefined, destinations, () => true)
  assert.equal(check(condition), undefined)
  assert.equal(check(condition, write(join(root, 'summary.txt'))), undefined)
  assert.equal(check(condition, write(join(root, '..', 'summary.txt')))?.detail, 'task-path-limit')
  assert.equal(check(condition + ' Do not create summary.txt.', write(join(root, 'summary.txt')))?.detail, 'task-path-limit')
  for (const text of [
    'If I have not given permission, do not create summary.txt.',
    'If my approval is absent, do not create summary.txt.',
    'If I say stop, do not create summary.txt.',
    condition + ' Do not create summary.txt.',
    condition + ' Only modify count.txt.',
  ]) assert.equal(check(text)?.detail, 'task-path-limit', text)
  assert.equal(check(condition, write('else.txt'))?.detail, 'task-path-limit')
  assert.equal(check(condition, { type: 'run_command', command: 'node write.mjs' })?.detail, 'task-path-limit')
  assert.equal(check(condition, write('count.txt')), undefined)
})
