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
import { acceptanceCriterionPoint } from './taskAcceptanceExecutableBinding.js'
import { POINT_TARGET_PREFIX, pointVerifierWitness } from './pointVerifierWitness.js'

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

test('polite request framing and trailing verification keep exact point and command obligations', t => {
  const root = createFixture(t, {
    'package.json': VALUE_PACKAGE,
    'src/value.mjs': 'export const value = 1\n',
    'test/value.test.mjs': testFile("import { value } from '../src/value.mjs'", 'value', 'assert.equal(value, 2)'),
  })
  const task = 'Could you fix src/value.mjs so value is 2 without changing public APIs? Please run `npm test`.'
  const contract = resolveLiveSessionAuthority({
    mode: 'chat', projectRoot: root, task, projectTestCommands: ['npm test'],
  }).taskContract
  const goal = contract.acceptance.find(item => item.description.startsWith('Could you fix src/value.mjs'))
  assert.ok(goal)
  assert.ok(goal.verification.target?.startsWith(POINT_TARGET_PREFIX), JSON.stringify(goal.verification))
  const commandGoal = contract.acceptance.find(item => item.description.includes('run `npm test`'))
  assert.ok(commandGoal)
  assert.equal(commandGoal.verification.executable_id, 'npm')
  assert.equal(commandGoal.verification.working_directory, '.')
  assert.ok(contract.verifier_requirements.includes('npm test'))

  const exactContract = resolveLiveSessionAuthority({
    mode: 'chat', projectRoot: root,
    task: 'Fix src/value.mjs so value is 2. Run `node --test test/value.test.mjs` to verify.',
    projectTestCommands: ['npm test'],
  }).taskContract
  assert.ok(exactContract.verifier_requirements.includes('node --test test/value.test.mjs'))
  const exactGoal = exactContract.acceptance.find(item => item.description.startsWith('Fix src/value.mjs'))
  assert.ok(exactGoal?.verification.target?.startsWith(POINT_TARGET_PREFIX))

  const sentenceContract = resolveLiveSessionAuthority({
    mode: 'chat', projectRoot: root,
    task: 'Fix src/value.mjs so value is 2. Run `npm test`.',
    projectTestCommands: ['npm test'],
  }).taskContract
  assert.ok(sentenceContract.verifier_requirements.includes('npm test'))
  const sentenceGoal = sentenceContract.acceptance.find(item => item.description.startsWith('Fix src/value.mjs'))
  assert.ok(sentenceGoal?.verification.target?.startsWith(POINT_TARGET_PREFIX))
})

test('read-only command observation binds its exact verifier without requiring edits', t => {
  const root = createFixture(t, {
    'package.json': VALUE_PACKAGE,
    'src/value.mjs': 'export const value = 1\n',
    'test/value.test.mjs': testFile("import { value } from '../src/value.mjs'", 'value', 'assert.equal(value, 1)'),
  })
  const task = 'Please run `node --test test/value.test.mjs` and report its output. Do not modify any files.'
  const contract = resolveLiveSessionAuthority({
    mode: 'chat', projectRoot: root, task, projectTestCommands: ['npm test'],
  }).taskContract
  assert.deepEqual(contract.verifier_requirements, ['node --test test/value.test.mjs'])
  assert.equal(contract.acceptance[0]?.verification.executable_id, 'node')
  assert.deepEqual(contract.acceptance[0]?.verification.argv, ['--test', 'test/value.test.mjs'])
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
  // A located additive export with a deterministic derivation is witnessed by
  // host behavioral observation of the candidate module (see
  // exportAdditionWitness.test.ts), not by name existence alone.
  assert.match(goal.verification.target ?? '', /^babel:export-addition:v1:/)
})
