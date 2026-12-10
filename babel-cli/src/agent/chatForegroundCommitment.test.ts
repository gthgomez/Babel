import assert from 'node:assert/strict'
import test from 'node:test'
import { resolve } from 'node:path'
import { availableChatToolNames } from './chatToolAvailability.js'
import { captureForegroundCommitments, chatProcessRestrictions, foregroundRestrictionProse } from './chatForegroundCommitment.js'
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
