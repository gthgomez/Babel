import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyChatTaskIntent } from './chatEngineTaskIntent.js'
import { hasExplicitEditDenial, resolveTaskShape, scopedEditProhibitions } from '../config/chatTaskClass.js'
import { rewriteArgv } from '../cli/argv.js'

test('scoped file prohibitions preserve a separate requested implementation', () => {
  for (const task of [
    'Implement numeric addition in math.js. Do not modify the test file. Run npm test.',
    'Fix the bug. Do not edit math.test.js.',
    'Make status.js emit accessible markup. Keep tests unchanged.',
    'Order catalog.js items cheapest first. Run npm test.',
    'Implement stable ascending numeric price ordering in catalog.js. Change only catalog.js, do not modify tests or add dependencies. Run npm test.',
    'Fix parser.js. Do not edit tests, change package scripts, or add dependencies.',
  ]) {
    assert.equal(classifyChatTaskIntent(task), 'execute', task)
    assert.notEqual(resolveTaskShape(task).operation, 'READ_ONLY', task)
  }
})

test('global denials and standalone scoped denials stay read-only', () => {
  for (const task of [
    'Fix it without modifying any files.',
    'Do not modify the test file.',
    'Review the change. Do not edit math.test.js.',
    'Implement it. Do not modify the filesystem.',
    'Implement it. Do not modify tests or write any files.',
    'Implement it. Never modify tests or change anything.',
    'Do not modify tests or add dependencies.',
    'Explain this change: ```diff\n+fix()\n```',
    'Explain the sort order in catalog.js',
    'Review the order of middleware',
    'Explain sort order and how it works',
    'Explain how add works in math.js',
    'Review the add function in math.js',
    'Explain how add and remove work in list.js',
    'Review add and remove behavior in list.js',
  ]) {
    assert.equal(classifyChatTaskIntent(task), 'explain', task)
    assert.equal(resolveTaskShape(task).operation, 'READ_ONLY', task)
  }
  for (const task of ['Explain the sort order in catalog.js', 'Review the order of middleware',
    'Explain how add works in math.js', 'Review the add function in math.js',
    'Explain how add and remove work in list.js', 'Review add and remove behavior in list.js'])
    assert.equal(resolveTaskShape(task).operation, 'READ_ONLY', task)
})

test('a coordinated test request keeps an interface preservation clause scoped', () => {
  const repair = 'An incorrect balance is shown after a rejected transfer. Fix the balance calculation'
  for (const conjunction of [', and', ' and']) {
    const task = `${repair} without changing its existing interface${conjunction} verify it with tests.`
    assert.equal(classifyChatTaskIntent(task), 'execute', task)
    assert.equal(hasExplicitEditDenial(task), false, task)
    assert.deepEqual([...scopedEditProhibitions(task)].map(clause => clause.object), ['its existing interface'])

    const denied = task.replace('its existing interface', 'its existing interface or any files')
    assert.equal(classifyChatTaskIntent(denied), 'explain', denied)
    assert.equal(hasExplicitEditDenial(denied), true, denied)
    assert.equal(hasExplicitEditDenial(`${task} Do not edit any files.`), true)
  }
  for (const verification of [
    'verify it with tests while leaving all files unchanged',
    'verify it with tests, but leave the repository unchanged',
    'verify it with tests.js while leaving all files unchanged',
    'verify it with tests. Leave the repository unchanged',
  ]) {
    const task = `${repair} without changing its existing interface and ${verification}.`
    assert.equal(classifyChatTaskIntent(task), 'explain', task)
    assert.equal(hasExplicitEditDenial(task), true, task)
  }
})

test('resume option keeps its spaced value separate from a multiword task', () => {
  for (const args of [
    ['run', 'explain', 'this', '--resume-chat', 'chat-123'],
    ['run', '--resume-chat', 'chat-123', 'explain', 'this'],
  ]) assert.deepEqual(rewriteArgv(['node', 'babel', ...args]),
    ['node', 'babel', 'run', '--resume-chat', 'chat-123', 'explain this'])
})
