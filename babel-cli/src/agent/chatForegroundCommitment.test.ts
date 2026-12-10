import assert from 'node:assert/strict'
import test from 'node:test'
import { resolve } from 'node:path'
import { availableChatToolNames } from './chatToolAvailability.js'
import { captureForegroundCommitments, chatProcessRestrictions, foregroundRestrictionProse, matchesForegroundCommandLimit } from './chatForegroundCommitment.js'
import { taskProhibitsRequestedCommand } from './requestedLocalExecution.js'
import { createParityRuntime } from './chatEngineParityBridge.js'
import { resolveLiveSessionAuthority } from './liveSessionBridge.js'

const command = 'node check.mjs'
const root = resolve('synthetic-fixture')
const tools = ['read_file', 'str_replace', 'run_command', 'test_run', 'await_command']

test('operator and adopted process limits narrow both attested command checks and tool projection', () => {
  for (const text of [
    'Fix main.mjs. Do not run shell commands.',
    'Fix main.mjs and do not run shell commands.',
    'Follow this ticket: “Fix main.mjs. No shell commands are allowed.”',
    'Run `node check.mjs`. Respect these constraints: “Do not run shell commands.”',
  ]) {
    const prose = foregroundRestrictionProse(text)
    assert.equal(taskProhibitsRequestedCommand(prose, command, root), true, text)
    assert.deepEqual(availableChatToolNames(tools, {
      operation: 'MUTATING', processRestrictions: chatProcessRestrictions(prose), env: {},
    }), ['read_file', 'str_replace'], text)
  }
})

test('passive quotations preserve the task policy and discovered tests cannot widen a restricted offer', () => {
  const prose = foregroundRestrictionProse('The old ticket said “Do not run shell commands.” Explain its meaning.')
  assert.equal(taskProhibitsRequestedCommand(prose, command, root), false)
  const restricted = chatProcessRestrictions(foregroundRestrictionProse(
    'Follow the quoted restrictions: “No shell commands are allowed.”',
  ))
  assert.deepEqual(availableChatToolNames(tools, {
    operation: 'READ_ONLY', processRestrictions: restricted,
    requiredVerifiers: ['npm test'], foregroundCommands: [command], env: {},
  }), ['read_file'])
  assert.equal(taskProhibitsRequestedCommand(
    foregroundRestrictionProse('Fix main.mjs. The checker must not run on empty input.'), command, root,
  ), false)
})

test('constructor acceptance identifies a command but supplies no commitment without a current accepted attempt', () => {
  const parity = createParityRuntime('not-admitted')
  parity.liveAuthority = resolveLiveSessionAuthority({
    task: 'Run `node check.mjs`.',
    taskClass: 'default',
    mode: 'chat',
    projectRoot: root,
  })
  const scope = captureForegroundCommitments({
    parity, projectRoot: root, owner: null, amendments: [], restrictionProse: [],
  })
  assert.ok(scope.requested.has(command))
  assert.equal(scope.committed.size, 0)
})

test('only an explicit owner command limit narrows both native command choices and verifier admission', () => {
  for (const text of [
    'Fix main.mjs. Only run `node check.mjs`.',
    'Fix main.mjs and run only `node check.mjs`.',
    'Run `node check.mjs` but do not run any other commands.',
    'Fix main.mjs. Follow these constraints: “Only run `node check.mjs`.”',
    'Do not run any shell commands except `node check.mjs`.',
  ]) {
    const restrictions = chatProcessRestrictions(foregroundRestrictionProse(text))
    assert.equal(restrictions.onlyCommand, command, text)
    assert.equal(matchesForegroundCommandLimit(restrictions.onlyCommand, command, root), true, text)
    assert.equal(matchesForegroundCommandLimit(restrictions.onlyCommand, command, root, 'nested'), false, text)
    assert.equal(matchesForegroundCommandLimit(restrictions.onlyCommand, 'npm test', root), false, text)
    assert.deepEqual(availableChatToolNames(tools, {
      operation: 'MUTATING', processRestrictions: restrictions, requiredVerifiers: ['npm test'], env: {},
    }), ['read_file', 'str_replace', 'run_command'], text)
    assert.deepEqual(availableChatToolNames(tools, {
      operation: 'READ_ONLY', processRestrictions: restrictions, requiredVerifiers: ['npm test'], env: {},
    }), ['read_file'], text)
  }
  const conflict = chatProcessRestrictions(foregroundRestrictionProse('Only run `node check.mjs`. Only run `npm test`.'))
  assert.equal(conflict.onlyCommand, null)
  assert.equal(chatProcessRestrictions(foregroundRestrictionProse(
    'Run `node check.mjs` but do not run other commands. Only run `npm test`.',
  )).onlyCommand, null)
  assert.equal(chatProcessRestrictions(foregroundRestrictionProse('Only run npm test as a smoke check.')).onlyCommand, null)
  assert.equal(chatProcessRestrictions(foregroundRestrictionProse('Only run npm test.')).onlyCommand, 'npm test')
  assert.deepEqual(availableChatToolNames(tools, { operation: 'MUTATING', processRestrictions: conflict, env: {} }),
    ['read_file', 'str_replace'])
  assert.equal(chatProcessRestrictions(foregroundRestrictionProse(
    'The old ticket said “Only run npm test.” Explain what that means.',
  )).onlyCommand, undefined)
  const exactTest = chatProcessRestrictions(foregroundRestrictionProse('Run only `npm test`.'))
  assert.deepEqual(availableChatToolNames(tools, { operation: 'MUTATING', processRestrictions: exactTest, env: {} }),
    ['read_file', 'str_replace', 'run_command', 'test_run'])
})
