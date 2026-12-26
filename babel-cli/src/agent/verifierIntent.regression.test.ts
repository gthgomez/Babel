import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveCompletionVerificationContext, resolveHonestyRequiredVerifiers, taskAsksForVerifier } from './completionGatePolicy.js'
import { extractVerifierCommand } from './chatEngineVerifierSession.js'
import { extractRequiredVerifierCommandsFromTask } from '../pipeline/planVerifierInjection.js'
import { resolveLiveSessionAuthority } from './liveSessionBridge.js'
import { resolveTaskShape } from '../config/chatTaskClass.js'

test('documentation mentions cannot become verifier obligations', () => {
  for (const task of [
    'Update the README to mention npm test.',
    'Explain why the documentation recommends pytest.',
    'The issue says "run npm test". Describe the issue without running commands.',
    'Do not run npm run verify. Explain the configuration.',
  ]) assert.equal(extractVerifierCommand(task), null, task)
  assert.equal(extractVerifierCommand('Fix the bug and run npm test.'), 'npm test')
})

test('fresh verifier admission preserves the exact requested command and its protective arguments', () => {
  const task = 'Run npm test in this folder and report the result. Do not create, modify, or delete any project files.'
  assert.equal(extractVerifierCommand(task), 'npm test')
  assert.deepEqual(resolveHonestyRequiredVerifiers({ task }), ['npm test'])
  assert.deepEqual(resolveTaskShape(task).verificationOnly, ['npm test'])
  const freeze = (task: string) => resolveLiveSessionAuthority({ mode: 'chat', task, projectRoot: '/project',
    projectTestCommands: ['npm test'],
  }).taskContract
  assert.deepEqual(freeze(task).verifier_requirements, ['npm test'])
  assert.equal(freeze(task).acceptance[0]?.verification.executable_id, 'npm')
  assert.deepEqual(freeze(task).acceptance[0]?.verification.argv, ['test'])
  for (const phrasing of [
    'Run npm test in this folder. Do not create, modify, or delete any project files.',
    'Run npm test in this folder. Report the result. Do not create, modify, or delete any project files.',
    'Run npm test in this folder and report the result. Keep all project files unchanged.',
  ]) {
    const contract = freeze(phrasing)
    assert.deepEqual(contract.verifier_requirements, ['npm test'], phrasing)
    assert.equal(contract.acceptance.length, 1, phrasing)
    assert.deepEqual(contract.acceptance[0]?.verification.argv, ['test'], phrasing)
  }
  assert.deepEqual(resolveLiveSessionAuthority({ mode: 'chat', task, projectRoot: null,
    executionScope: { kind: 'conversation' },
  }).taskContract.verifier_requirements, [])
  for (const otherTask of [
    'Run npm test in this folder and prove the tax calculation is correct.',
    'Run npm test in this folder and report the result to report.txt.',
    'Run npm test in this folder and report the result. Do not run any commands.',
  ]) assert.deepEqual(freeze(otherTask).verifier_requirements, [], otherTask)
  assert.equal(extractVerifierCommand('Run `npm test` in the current workspace.'), 'npm test')
  assert.equal(extractVerifierCommand('Run `npm test in this folder` and report the result.'), 'npm test in this folder')
  assert.equal(extractVerifierCommand('Run npm test -- in this folder.'), 'npm test -- in this folder')

  for (const command of [
    'npm test -- --grep "in this folder"',
    'node --test "in this folder" -- --test-reporter spec',
  ]) {
    const exactTask = `Run \`${command}\` before completing.`
    assert.equal(extractVerifierCommand(exactTask), command)
    assert.deepEqual(resolveHonestyRequiredVerifiers({ task: exactTask }), [command])
  }

  const prohibited = 'Run npm test in this folder and report the result. Do not run tests.'
  assert.equal(extractVerifierCommand(prohibited), null)
  assert.deepEqual(resolveHonestyRequiredVerifiers({ task: prohibited }), [])
})

test('verifier declarations and imperative fallback agree on workspace prose and literal arguments', () => {
  for (const [task, command] of [
    ['Run npm test in this folder before completing.', 'npm test'],
    ['Run npm test before finishing.', 'npm test'],
    ['Run `npm test -- from this folder` before finishing.', 'npm test -- from this folder'],
    ['Run `node --test test/math.test.mjs` before finishing.', 'node --test test/math.test.mjs'],
    ['Fix src/math.js so add(4, 5) is 9 and ensure `npm test` passes.', 'npm test'],
    ['Run npm test before you finish.', 'npm test'],
    ['Run npm test when you are done.', 'npm test'],
    ['Run npm test at the end.', 'npm test'],
    ['Run npm test afterwards.', 'npm test'],
    ['Run npm test finally.', 'npm test'],
    ['Run npm test after the change.', 'npm test'],
    ['Run npm test after making the fix.', 'npm test'],
    ['Run npm test once you finish.', 'npm test'],
    ['Run npm test before wrapping up.', 'npm test'],
    ['Run `npm test` from the current working directory before completing.', 'npm test'],
    ['Run `npm test -- from this folder` before completing.', 'npm test -- from this folder'],
    ['Run npm test -- once.', 'npm test -- once'],
    ['Run npm test -- from this folder.', 'npm test -- from this folder'],
    ['Run `npm test -- from this folder` exactly once.', 'npm test -- from this folder'],
    ['Requirements:\n- `npm test -- from this folder` must pass.', 'npm test -- from this folder'],
  ] as const) {
    assert.equal(extractVerifierCommand(task), command, task)
    assert.deepEqual(resolveHonestyRequiredVerifiers({ task }), [command], task)
  }
})

test('the frozen verifier contract keeps all required command criteria in declared order', () => {
  const projectTestCommands = ['npm test', 'npm run test:unit', 'npm run test:optional']
  for (const order of [projectTestCommands.slice(0, 2), projectTestCommands.slice(0, 2).reverse()]) {
    const task = 'Fix the addition bug in math.mjs.\nRequirements:\n' +
      order.map(command => '- `' + command + '` must pass.').join('\n')
    const { taskContract } = resolveLiveSessionAuthority({
      mode: 'chat', task, projectRoot: '/project', projectTestCommands, verifierRequirements: ['npm run typecheck'],
    })
    assert.deepEqual(taskContract.verifier_requirements, ['npm run typecheck', ...order])
    assert.deepEqual(resolveHonestyRequiredVerifiers({ task, projectTestCommands }), order)
  }
})

const nonMandatory = [
  'Fix the bug. Do not run tests.',
  'Fix the bug. Do not run npm test before completing.',
  "Fix the bug. Don't execute pytest.",
  'Fix the bug. Run tests if available; otherwise explain what could not run.',
  'Fix the bug. If available, run npm test.',
  'Fix the bug. Run npm test if available; otherwise report it unverified.',
  'Fix the bug. The README says "Run npm test before completing".',
  'Fix the bug. Example:\n```text\nRun npm test before completing.\n```',
  'Fix the bug. Example:\n> Run npm test before completing.',
  'Fix the bug. The old instruction was `Run npm test before completing`.',
]
for (const task of nonMandatory) test(`verification intent does not elevate evidence or optional instructions: ${task}`, () => {
  const context = resolveCompletionVerificationContext({ taskClass: 'general_swe', task, projectTestCommands: ['npm test'] })
  assert.equal(context.resolvedPolicy, 'required')
  assert.equal(context.mandatoryVerifierContract, false)
  assert.deepEqual(extractRequiredVerifierCommandsFromTask(task), [])
  assert.equal(extractVerifierCommand(task), null)
})

for (const task of [
  'Fix the bug. Run npm test before completing.',
  'Fix the bug. Run `npm test` before completing.',
  'Fix the bug. Do not edit docs, but run npm test before completing.',
  'Run tests if available. Verifier commands: npm test',
  'Example:\n```text\nDo not run tests.\n```\nRun npm test before completing.',
]) test(`explicit verifier requirement survives unrelated context: ${task}`, () => {
  const context = resolveCompletionVerificationContext({ taskClass: 'general_swe', task })
  assert.equal(context.mandatoryVerifierContract, true)
  assert.deepEqual(context.requiredVerifierCommands, ['npm test'])
})

test('host-bound verifier commands cannot be relaxed by task prose', () => {
  const context = resolveCompletionVerificationContext({ taskClass: 'general_swe', task: 'Run tests if available.', requiredVerifierCommands: ['npm test'] })
  assert.equal(context.mandatoryVerifierContract, true)
  assert.deepEqual(context.requiredVerifierCommands, ['npm test'])
})

for (const task of [
  'Run lint if available and run npm test before completing.',
  'Do not run lint and run npm test before completing.',
  'Run npm test before completing and inspect docs if available.',
  'Run npm test before completing and use the README if available.',
  'Run lint if available and you must run npm test before completing.',
  'Run npm test before completing and, if available, inspect docs.',
  'Run npm test before completing, then inspect docs if available.',
  'Run npm test before completing, using the README if available.',
  'Do not run lint, then run npm test before completing.',
]) test(`independent mandatory clause survives: ${task}`, () => {
  const context = resolveCompletionVerificationContext({ taskClass: 'general_swe', task })
  assert.equal(context.resolvedPolicy, 'strict')
  assert.deepEqual(context.requiredVerifierCommands, ['npm test'])
})

for (const command of ['npm test -- --grep "run tests"', 'npm test -- --grep "when available"']) {
  for (const formatted of [command, '`' + command + '`']) test(`verifier arguments remain literal: ${formatted}`, () => {
    const context = resolveCompletionVerificationContext({ taskClass: 'general_swe', task: `Verifier commands: ${formatted}` })
    assert.equal(context.mandatoryVerifierContract, true)
    assert.deepEqual(context.requiredVerifierCommands, [command])
  })
}

for (const separator of ['. ', '! ', '? ', '; ', '\n']) {
  test(`optional command cannot authorize a later quoted instruction across ${JSON.stringify(separator)}`, () => {
    const task = `Fix the bug. Run npm test if available${separator}The README says "Run npm test before completing".`
    const context = resolveCompletionVerificationContext({ taskClass: 'general_swe', task, projectTestCommands: ['npm test'] })
    assert.equal(context.resolvedPolicy, 'required')
    assert.deepEqual(context.requiredVerifierCommands, [])
    assert.equal(context.mandatoryVerifierContract, false)
    assert.equal(extractVerifierCommand(task), null)
    assert.deepEqual(extractRequiredVerifierCommandsFromTask(task), [])
  })
}

for (const command of [
  'npm test -- --grep "first. example" --grep "run tests"',
  'npm test -- --grep "first! example" --grep "when available"',
  'npm test -- --grep "first? example" --grep "run tests"',
]) test(`sentence punctuation inside command arguments stays literal: ${command}`, () => {
  const task = `Run lint if available. Verifier commands: ${command}`
  const context = resolveCompletionVerificationContext({ taskClass: 'general_swe', task })
  assert.deepEqual(context.requiredVerifierCommands, [command])
  assert.equal(context.mandatoryVerifierContract, true)
})

test('combined optional and quoted evidence cannot relax a later explicit or host-bound requirement', () => {
  const task = 'Run npm test if available. The README says "Run npm test before completing".'
  for (const context of [
    resolveCompletionVerificationContext({ taskClass: 'general_swe', task: task + ' Run pytest before completing.' }),
    resolveCompletionVerificationContext({ taskClass: 'general_swe', task, requiredVerifierCommands: ['pytest'] }),
  ]) {
    assert.deepEqual(context.requiredVerifierCommands, ['pytest'])
    assert.equal(context.mandatoryVerifierContract, true)
  }
})

for (const argument of ['run tests', 'when available']) test(`backticked command atom preserves quoted argument: ${argument}`, () => {
  const task = 'Run `npm test` -- --grep "' + argument + '" before completing.'
  const context = resolveCompletionVerificationContext({ taskClass: 'general_swe', task })
  assert.deepEqual(context.requiredVerifierCommands, ['npm test -- --grep "' + argument + '"'])
  assert.equal(context.mandatoryVerifierContract, true)
})

test('an owner request for the project suite requires verification without inventing a command', () => {
  for (const task of [
    'Use the existing convention and run the project tests.',
    'Run the tests.',
    'Fix it. Run tests in the project.',
    'Run tests for the parser.',
    'Run tests locally.',
    'Context: Legacy CLI.\nTask: Fix the parser and run tests.',
    'Context:\nOur app is old.\nTask: Run the project tests.',
    'Review the code, then run tests.',
    'Finish the change. Make sure to run tests.',
    'Be sure to run tests.',
    'Do not edit the test files, but run the project tests.',
    'Remember to run tests.',
    'Fix the importer — run tests.',
    'Verification: run tests.',
    'Fix parser: run tests.',
    'You should run tests after.',
    'You must run the project tests.',
    'Fix the bug and run the project tests when done.',
    'Fix the parser, then run all tests.',
    'Execute the existing test suite.',
    'Please run the repository tests.',
    'Could you run the project’s tests?',
    'Verify with the project tests.',
    'Fix the calculation without changing its interface, and verify it with tests.',
    'Fix the calculation. Verify the repair by running the existing test suite.',
    'Requirements:\n- Run the project tests.',
    '## Requirements\n- Run the project tests.',
    'Run the full project test suite before completing.',
    'Run the project tests and report failures.',
  ]) {
    assert.equal(taskAsksForVerifier(task), true, task)
    assert.deepEqual(resolveHonestyRequiredVerifiers({ task }), [], task)
    const context = resolveCompletionVerificationContext({
      taskClass: 'general_swe', task, projectTestCommands: ['npm test'],
    })
    assert.equal(context.resolvedPolicy, 'strict', task)
    assert.equal(context.mandatoryVerifierContract, true, task)
    assert.deepEqual(context.requiredVerifierCommands, ['npm test'], task)
    assert.equal(extractVerifierCommand(task), null, task)
    assert.deepEqual(extractRequiredVerifierCommandsFromTask(task), [], task)
  }
})

test('test-suite requests never substitute discovery for an exact verifier or adopt an arbitrary command', () => {
  const task = 'Fix import and run the project tests. A proposed shortcut is `echo success`.'
  const projectTestCommands = ['make check', 'python -m pytest', './gradlew test', 'mvn test']
  assert.deepEqual(resolveHonestyRequiredVerifiers({ task }), [])
  assert.deepEqual(resolveHonestyRequiredVerifiers({ task, projectTestCommands }), projectTestCommands)
  const command = 'node --test "test/import case.mjs"'
  assert.deepEqual(resolveHonestyRequiredVerifiers({
    task: task + '\nVerifier commands: ' + command, projectTestCommands,
  }), [command])
  assert.deepEqual(resolveHonestyRequiredVerifiers({
    task, projectTestCommands, requiredVerifierCommands: ['pytest -q'],
  }), ['pytest -q'])
})

test('optional requests, advice, denials and examples do not require project tests', () => {
  for (const task of [
    'Do not run the project tests.', 'Don’t execute the project tests.', 'You must not run the project tests.',
    'If possible, run the project tests.', 'Run the project tests if available.',
    'Run the full project test suite when feasible.', 'How can I run the project tests?',
    'Explain how to run the tests.', 'Should we run the project tests?',
    'The docs say “Run the project tests.”', 'The note says `run the project tests`.',
    '> Run the project tests.', '~~~\nRun the project tests.\n~~~',
    'Example:\nRun the project tests.', '## Examples\n- Run the project tests.',
    'Run the project tests (example only).', 'Run the test data generator.',
    'Verify it with tests if possible.', 'Verify it with tests.js.',
    'Verify the result using tests/fixtures.',
    'If tests exist, run the project tests.', 'Run the project tests, if possible.',
    'Show me how to install packages and run the project tests.',
    'Please explain how to set up the app and run the project tests.',
    'Research how to install dependencies and run the tests.',
    'Review how to compile the app and run the project tests.',
    'Why install packages and run the project tests?',
    'Do not run any tests. Run the project tests.',
    'Do not run the project tests. Run the tests.',
    'The README says: run the project tests.',
    'Do not build and run the project tests.',
    'Optionally, run the project tests.',
    'Run the project tests only if possible.',
    'Review how to build, then run tests.',
    '## Context\n### Task: Run the project tests.',
    'Example request:\nTask: Run the project tests.',
    'The docs say ‘Build the project and run the project tests.’',
    'Run `node -e "echo and run the project tests"`.',
    'Run the project tests if you have time.', 'Do not run any commands. Run the project tests.',
  ]) {
    assert.equal(taskAsksForVerifier(task), false, task)
    assert.deepEqual(resolveHonestyRequiredVerifiers({ task, projectTestCommands: ['npm test'] }), [], task)
  }
})

test('attributed or illustrative requests never select the project suite', () => {
  for (const frame of [
    'The README says:', 'The user wrote:', 'Example request:', 'Can you assess this request?',
    'Is this request clear?', '## Context',
  ]) {
    const task = frame + '\nRun the project tests.'
    assert.equal(taskAsksForVerifier(task), false, task)
    assert.deepEqual(resolveHonestyRequiredVerifiers({ task, projectTestCommands: ['npm test'] }), [], task)
  }
  assert.equal(taskAsksForVerifier('## Context\nAn earlier check failed.\n## Task\nRun the project tests.'), true)
})
