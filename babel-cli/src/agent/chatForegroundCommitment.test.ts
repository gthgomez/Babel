import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { resolveTaskShape } from '../config/chatTaskClass.js'
import { availableChatToolNames } from './chatToolAvailability.js'
import { captureForegroundCommitments, chatProcessRestrictions, foregroundRestrictionProse, matchesCompletedForegroundCommand, matchesForegroundCommandLimit } from './chatForegroundCommitment.js'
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

test('a discovered suite cannot override a skipped, restricted or approval-dependent check', () => {
  for (const instruction of [
    'Do not run the project tests.', 'Do not run any test commands.', 'Skip tests.',
    "Don't run any checks.", 'Never run the tests unless I ask.', 'Run tests only after my approval.',
    'Skip running the test suite.', 'Ask before running tests.', 'Do not run the suite yet.',
    'Wait for approval before running npm test.', 'No tests please.', 'Do not run tests until I confirm.',
  ]) {
    const prose = foregroundRestrictionProse('Fix the shipping calculation. ' + instruction)
    const limits = chatProcessRestrictions(prose)
    assert.ok(limits.tests || limits.commands, instruction)
    assert.equal(taskProhibitsRequestedCommand(prose, 'npm test', root), true, instruction)
    assert.ok(!availableChatToolNames(tools, {
      operation: 'MUTATING', processRestrictions: limits, requiredVerifiers: ['npm test'], env: {},
    }).includes('test_run'), instruction)
  }
  for (const text of [
    'Fix shipping. Do not edit the tests.', 'Fix shipping. Run tests after the fix.',
    'Fix shipping. The legacy ticket said “Skip tests.”', 'Fix shipping without changing the project tests.',
    'Fix shipping. Do not run the server.', 'Fix shipping. Run the project tests.',
  ]) {
    const policy = chatProcessRestrictions(foregroundRestrictionProse(text))
    assert.equal(policy.tests || policy.commands, false, text)
  }
})

test('a restricted npm script does not remove separately permitted direct Node execution', () => {
  for (const prohibition of ['Do not run npm test.', 'Do not run npm scripts.']) {
    const text = foregroundRestrictionProse('Fix the calculation. ' + prohibition + ' Run the Node tests directly.')
    assert.equal(taskProhibitsRequestedCommand(text, 'npm test', root), true)
    assert.equal(taskProhibitsRequestedCommand(text, 'node --test math.test.mjs', root), false)
  }
})

test('requirements and lists preserve the same process restrictions as standalone prose', () => {
  for (const directive of ['Do not run the project tests.', 'Skip tests.', 'Do not run any commands without my approval.',
    'Run tests after I approve.', 'Do not execute anything.', 'Skip npm test.', 'No npm test.', 'Do not use npm.',
    'Hold off on running tests.', 'No subprocesses.', 'Please pause before testing.', 'Fix only, skip tests.',
    'Run tests. Ask me first.', 'Ask me first. Then run tests.', 'Run tests.\n- Only after approval.']) {
    for (const prefix of ['', 'Requirements: ', 'Requirements:\n- ', '1. ', '* [ ] ']) {
      const prose = foregroundRestrictionProse('Fix checkout.\n' + prefix + directive)
      assert.equal(taskProhibitsRequestedCommand(prose, 'npm test', root), true, prefix + directive)
    }
  }
})

test('preview-only scope withholds edits and commands even when the requested process is known', () => {
  for (const request of [
    'Preview only. Change the export and run npm test.',
    'Run npm test. Preview only.',
    'Only preview the change. Fix main.mjs. Run npm test.',
    'Change the export and run npm test, preview only.',
    'Preview: change foo.js. Run npm test.',
    'I only want a preview. Change foo.js.',
    'Give me a preview only. Modify foo.js.',
    'Show the diff only. Change foo.js.',
    'Change foo.js (preview only).',
    'Only show a diff. Change foo.js.',
    'Show only the diff. Change foo.js.',
    'Give me only a preview. Set x to 2.',
    'Change the export for preview only.',
    'Fix it. Actually, just tell me how.',
    'Set x to 3 and run npm test. Don’t do it yet.',
    'Set x to 3. Leave it alone.',
    'Dry run only. Change foo.js. Run npm test.',
    'Change foo.js. Wait for my approval before doing anything.',
    'Change value from 1 to 2. Wait for permission to proceed.',
    'Change value from 1 to 2. Wait for permission before you do anything.',
    'Change foo.js and get my permission to proceed.',
    'Change foo.js. Ask for approval to proceed.',
    'Set x to 2 but wait for my explicit approval to proceed with the change.',
    'Fix foo.js. Please wait until I confirm the plan.',
    'Change foo.js. Hold off for our confirmation of the next step.',
    'Set x to 2. Wait for approval before applying the edits.',
    'Please hold off until I approve. Change foo.js. Run npm test.',
    'Change foo.js. Ask me before proceeding.',
    'Please preview: change foo.js. Run npm test.',
    '## Preview only\nChange foo.js. Run npm test.',
  ]) {
    const shape = resolveTaskShape(request, 'CHANGE')
    assert.equal(shape.operation, 'READ_ONLY', request)
    const prose = foregroundRestrictionProse(request)
    assert.equal(taskProhibitsRequestedCommand(prose, 'npm test', root), true, request)
    assert.deepEqual(availableChatToolNames(tools, {
      operation: shape.operation, processRestrictions: chatProcessRestrictions(prose),
      requiredVerifiers: ['npm test'], foregroundCommands: ['npm test'], env: {},
    }), ['read_file'], request)
  }
  for (const request of [
    'Fix the "preview only" label. Run npm test.',
    'Fix the preview. Show the diff. Run npm test.',
    'Fix the wizard. Show me the diff only after all tests pass.',
    'The docs say “check it. Preview only.” Change this.',
    'Modify the renderer.\nExamples:\nPreview only. Run npm test.',
  ]) {
    assert.notEqual(resolveTaskShape(request).operation, 'READ_ONLY', request)
    assert.equal(chatProcessRestrictions(foregroundRestrictionProse(request)).commands, false, request)
  }
})

test('a completed prerequisite is matched against its physical dispatch directory', t => {
  const fixture = mkdtempSync(join(tmpdir(), 'babel-foreground-'))
  t.after(() => rmSync(fixture, { recursive: true, force: true }))
  const project = join(fixture, 'actual')
  const alias = join(fixture, 'alias')
  mkdirSync(join(project, 'child'), { recursive: true })
  symlinkSync(project, alias, 'junction')
  const actual = realpathSync.native(project)
  assert.equal(matchesCompletedForegroundCommand(command, command, alias, actual), true)
  assert.equal(matchesCompletedForegroundCommand(command, command, alias, join(actual, 'child')), false)
  assert.equal(matchesCompletedForegroundCommand(command, 'node other.mjs', alias, actual), false)
  assert.equal(matchesCompletedForegroundCommand(command, command, alias, '.'), false)
  assert.equal(matchesForegroundCommandLimit(command, command, alias, actual), false)
})
