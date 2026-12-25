/**
 * Literal-observation witnesses extend exact case-level proof to property
 * reads and string return values without enabling aggregate assertion credit.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { resolveLiveSessionAuthority } from './liveSessionBridge.js'
import {
  ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX,
  acceptanceCriterionPoint,
  assertionWitnessCaseNames,
  assertionWitnessExecuted,
} from './taskAcceptanceExecutableBinding.js'
import { POINT_TARGET_PREFIX, pointVerifierWitness } from './pointVerifierWitness.js'
import { taskBehaviorPointForVerification } from './taskBehaviorPoint.js'

function createFixture(t: TestContext, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'babel-literal-witness-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [relative, content] of Object.entries(files)) {
    const absolute = join(root, relative)
    mkdirSync(join(absolute, '..'), { recursive: true })
    writeFileSync(absolute, content)
  }
  return root
}

const VALUE_PACKAGE = JSON.stringify({
  name: 'literal-witness-fixture',
  private: true,
  type: 'module',
  scripts: { test: 'node --test test/value.test.mjs' },
}) + '\n'

const MESSAGE_PACKAGE = JSON.stringify({
  name: 'literal-witness-fixture',
  private: true,
  type: 'module',
  scripts: { test: 'node --test test/message.test.mjs' },
}) + '\n'

function testFile(importLine: string, title: string, body: string): string {
  return [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    importLine,
    '',
    `test(${JSON.stringify(title)}, () => {`,
    `  ${body}`,
    '})',
    '',
  ].join('\n')
}

test('a property goal binds only to an exact direct assertion on the imported binding', t => {
  const root = createFixture(t, {
    'package.json': VALUE_PACKAGE,
    'src/value.mjs': 'export const value = 1\n',
    'test/value.test.mjs': testFile("import { value } from '../src/value.mjs'", 'value', 'assert.equal(value, 2)'),
  })
  const contract = resolveLiveSessionAuthority({
    mode: 'chat',
    projectRoot: root,
    task: 'Fix src/value.mjs so value is 2.\nRequirements:\n- `npm test` must pass.',
    projectTestCommands: ['npm test'],
  }).taskContract
  const goal = contract.acceptance.find(item => item.description.startsWith('Fix src/value.mjs'))
  assert.ok(goal)
  assert.ok(goal.verification.target?.startsWith(POINT_TARGET_PREFIX), JSON.stringify(goal.verification))
  const point = acceptanceCriterionPoint(goal)
  assert.ok(point)
  assert.deepEqual(point, { symbol: 'value', args: [], expected: 2, property: true, modulePath: 'src/value.mjs' })
  assert.ok(pointVerifierWitness(root, 'npm test', point, {}))
})

test('property witnesses reject weak, differently-typed and unrelated assertions', t => {
  const cases: Array<[string, string]> = [
    ['type-only test', testFile("import { value } from '../src/value.mjs'", 'value', 'assert.equal(typeof value, "number")')],
    ['wrong literal type', testFile("import { value } from '../src/value.mjs'", 'value', 'assert.equal(value, "2")')],
    ['wrong value', testFile("import { value } from '../src/value.mjs'", 'value', 'assert.equal(value, 9)')],
    ['derived comparison', testFile("import { value } from '../src/value.mjs'", 'value', 'assert.equal(value * 2, 4)')],
    ['return before assertion', testFile("import { value } from '../src/value.mjs'", 'value', 'return\n  assert.equal(value, 2)')],
    ['swallowed assertion', testFile("import { value } from '../src/value.mjs'", 'value', 'try { assert.equal(value, 2) } catch {}')],
  ]
  for (const [label, content] of cases) {
    const root = createFixture(t, {
      'package.json': VALUE_PACKAGE,
      'src/value.mjs': 'export const value = 1\n',
      'test/value.test.mjs': content,
    })
    const contract = resolveLiveSessionAuthority({
      mode: 'chat',
      projectRoot: root,
      task: 'Fix src/value.mjs so value is 2.\nRequirements:\n- `npm test` must pass.',
      projectTestCommands: ['npm test'],
    }).taskContract
    const goal = contract.acceptance.find(item => item.description.startsWith('Fix src/value.mjs'))
    assert.equal(goal?.verification.target, undefined, label)
  }
})

test('a zero-argument call returning a string preserves punctuation and requires the exact literal', t => {
  const packageJson = MESSAGE_PACKAGE
  const source = "export function format() { return 'a b' }\n"
  const good = createFixture(t, {
    'package.json': packageJson,
    'src/message.mjs': source,
    'test/message.test.mjs': testFile("import { format } from '../src/message.mjs'", 'format', "assert.equal(format(), 'a, b')"),
  })
  const goodContract = resolveLiveSessionAuthority({
    mode: 'chat',
    projectRoot: good,
    task: "Fix src/message.mjs so format() returns 'a, b'.\nRequirements:\n- `npm test` must pass.",
    projectTestCommands: ['npm test'],
  }).taskContract
  const goal = goodContract.acceptance.find(item => item.description.startsWith('Fix src/message.mjs'))
  assert.ok(goal)
  assert.match(goal.verification.target ?? '', new RegExp(`^${POINT_TARGET_PREFIX}`))
  assert.deepEqual(acceptanceCriterionPoint(goal), {
    symbol: 'format', args: [], expected: 'a, b', modulePath: 'src/message.mjs',
  })

  const bad = createFixture(t, {
    'package.json': packageJson,
    'src/message.mjs': source,
    'test/message.test.mjs': testFile("import { format } from '../src/message.mjs'", 'format', "assert.equal(format(), 'a b')"),
  })
  const badContract = resolveLiveSessionAuthority({
    mode: 'chat',
    projectRoot: bad,
    task: "Fix src/message.mjs so format() returns 'a, b'.\nRequirements:\n- `npm test` must pass.",
    projectTestCommands: ['npm test'],
  }).taskContract
  const badGoal = badContract.acceptance.find(item => item.description.startsWith('Fix src/message.mjs'))
  assert.equal(badGoal?.verification.target, undefined)
})

test('two matching property assertions leave the criterion unbound', t => {
  const root = createFixture(t, {
    'package.json': VALUE_PACKAGE,
    'src/value.mjs': 'export const value = 1\n',
    'test/value.test.mjs': [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { value } from '../src/value.mjs'",
      "test('first', () => assert.equal(value, 2))",
      "test('second', () => assert.equal(value, 2))",
      '',
    ].join('\n'),
  })
  const contract = resolveLiveSessionAuthority({
    mode: 'chat',
    projectRoot: root,
    task: 'Fix src/value.mjs so value is 2.\nRequirements:\n- `npm test` must pass.',
    projectTestCommands: ['npm test'],
  }).taskContract
  const goal = contract.acceptance.find(item => item.description.startsWith('Fix src/value.mjs'))
  assert.equal(goal?.verification.target, undefined)
})

test('an unobservable additive-export request remains unbound under compatibility wording', t => {
  const root = createFixture(t, {
    'package.json': VALUE_PACKAGE,
    'src/value.mjs': 'export const value = 1\n',
    'test/value.test.mjs': testFile("import { value } from '../src/value.mjs'", 'value', 'assert.equal(value, 1)'),
  })
  const contract = resolveLiveSessionAuthority({
    mode: 'chat',
    projectRoot: root,
    task: [
      'Add a doubled export to src/value.mjs. Keep existing exports backward compatible. Do not break public APIs.',
      'Requirements:',
      '- `npm test` must pass.',
    ].join('\n'),
    projectTestCommands: ['npm test'],
  }).taskContract
  const goal = contract.acceptance.find(item => item.description.startsWith('Add a doubled export'))
  assert.ok(goal)
  assert.equal(goal.required, true)
  assert.equal(goal.verification.target, undefined)
})

test('string, boolean and null literal call arguments bind exact executed observations', () => {
  assert.deepEqual(
    taskBehaviorPointForVerification("Fix parser.mjs so parseExpression('2+3') returns 5."),
    { modulePath: 'parser.mjs', symbol: 'parseExpression', args: ['2+3'], expected: 5 },
  )
  assert.deepEqual(
    taskBehaviorPointForVerification("Fix flags.mjs so isEnabled('dark', true) returns false."),
    { modulePath: 'flags.mjs', symbol: 'isEnabled', args: ['dark', true], expected: false },
  )
  assert.deepEqual(
    taskBehaviorPointForVerification('Fix pick.mjs so pick(null) returns 0.'),
    { modulePath: 'pick.mjs', symbol: 'pick', args: [null], expected: 0 },
  )
  assert.deepEqual(
    taskBehaviorPointForVerification("Fix fmt.mjs so format('a, b') returns 'a, b'."),
    { modulePath: 'fmt.mjs', symbol: 'format', args: ['a, b'], expected: 'a, b' },
  )
  // A comma inside a quoted argument is data, not an argument separator.
  assert.equal(
    taskBehaviorPointForVerification("Fix fmt.mjs so join('a, b', 2) returns 'a, b'.")?.args.length,
    2,
  )
})

test('a located additive export binds an assertion witness only when a named case exercises it', t => {
  const root = createFixture(t, {
    'package.json': VALUE_PACKAGE,
    'src/value.mjs': 'export const value = 1\n',
    'test/value.test.mjs': [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { value, doubled } from '../src/value.mjs'",
      "test('value and doubled', () => { assert.equal(value, 1); assert.equal(doubled, 2) })",
      '',
    ].join('\n'),
  })
  const contract = resolveLiveSessionAuthority({
    mode: 'chat',
    projectRoot: root,
    task: 'Add a doubled export to src/value.mjs. Keep existing exports backward compatible. Requirements:\n- `npm test` must pass.',
    projectTestCommands: ['npm test'],
  }).taskContract
  const goal = contract.acceptance.find(item => item.description.startsWith('Add a doubled export'))
  assert.ok(goal && goal.verification.target?.startsWith(ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX))
  assert.deepEqual(assertionWitnessCaseNames({
    projectRoot: root, command: 'npm test', criterion: goal, fs: {},
  }), ['value and doubled'])
  // A wrong initializer fails the covering assertion, so no witness settles.
  assert.equal(assertionWitnessExecuted({
    projectRoot: root, command: 'npm test', criterion: goal, stdout: 'aggregate green footer only', fs: {},
  }), null)
})
