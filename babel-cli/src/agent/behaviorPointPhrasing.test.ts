import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { resolveLiveSessionAuthority } from './liveSessionBridge.js'
import { acceptanceCriterionPoint } from './taskAcceptanceExecutableBinding.js'
import { journaledPointTargetForCase, pointTargetForCase, pointVerifierWitness } from './pointVerifierWitness.js'
import { taskBehaviorPointForVerification } from './taskBehaviorPoint.js'

test('ordinary point phrasings parse with context, "so that", and literal arguments', () => {
  assert.deepEqual(
    taskBehaviorPointForVerification('Fix src/math.js so that add(2, 3) returns 5.'),
    { symbol: 'add', args: [2, 3], expected: 5, modulePath: 'src/math.js' },
  )
  assert.deepEqual(
    taskBehaviorPointForVerification('Make add(2, 3) return 5.'),
    { symbol: 'add', args: [2, 3], expected: 5 },
  )
  assert.deepEqual(
    taskBehaviorPointForVerification('add(2, 3) should equal 5.'),
    { symbol: 'add', args: [2, 3], expected: 5 },
  )
  assert.deepEqual(
    taskBehaviorPointForVerification("Fix src/echo.mjs so echo('A, B') returns 'A, B'."),
    { symbol: 'echo', args: ['A, B'], expected: 'A, B', modulePath: 'src/echo.mjs' },
  )
  assert.deepEqual(
    taskBehaviorPointForVerification('Fix src/flag.mjs so isReady() returns true.'),
    { symbol: 'isReady', args: [], expected: true, modulePath: 'src/flag.mjs' },
  )
  assert.deepEqual(
    taskBehaviorPointForVerification('In src/calc.mjs the helper is wrong — make add(2, 3) equal 5.'),
    { symbol: 'add', args: [2, 3], expected: 5, modulePath: 'src/calc.mjs' },
  )
  assert.deepEqual(
    taskBehaviorPointForVerification('Fix src/math.js to make add(2, 3) return 5.'),
    { symbol: 'add', args: [2, 3], expected: 5, modulePath: 'src/math.js' },
  )
  assert.deepEqual(
    taskBehaviorPointForVerification("Fix src/value.mjs so it exports value as '2'."),
    { symbol: 'value', args: [], expected: '2', property: true, modulePath: 'src/value.mjs' },
  )
  assert.equal(
    taskBehaviorPointForVerification('Do not change public APIs — fix add(2, 3) returns 5.'),
    undefined,
    'a leading preservation clause must not be discarded to admit a point',
  )
  assert.equal(taskBehaviorPointForVerification("Fix src/echo.mjs so echo('A\\q') returns 'A\\q'."), undefined)
})

test('a string-argument point binds only its exact literal call and survives target round-trip', t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-string-point-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, 'test'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'string-point-fixture', private: true, type: 'module',
    scripts: { test: 'node --test test/echo.test.mjs' },
  }))
  writeFileSync(join(root, 'src/echo.mjs'), "export function echo(s) { return s.replace(' ', '') }\n")
  writeFileSync(join(root, 'test/echo.test.mjs'), [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { echo } from '../src/echo.mjs'",
    "",
    "test('echo', () => {",
    "  assert.equal(echo('A, B'), 'A, B')",
    "})",
    "",
  ].join('\n'))
  const contract = resolveLiveSessionAuthority({
    mode: 'chat',
    projectRoot: root,
    task: "Fix src/echo.mjs so echo('A, B') returns 'A, B'.\nRequirements:\n- `npm test` must pass.",
    projectTestCommands: ['npm test'],
  }).taskContract
  const goal = contract.acceptance.find(item => item.description.startsWith('Fix src/echo.mjs'))
  assert.ok(goal)
  const point = acceptanceCriterionPoint(goal)
  assert.ok(point)
  assert.ok(goal.verification.target)
  const witness = pointVerifierWitness(root, 'npm test', point, {})
  assert.ok(witness)
  assert.equal(goal.verification.target, witness.target)
  assert.equal(
    journaledPointTargetForCase(witness.case, witness.modulePath, witness.point),
    pointTargetForCase(witness.case, witness.modulePath, point),
  )

  const wrong = mkdtempSync(join(tmpdir(), 'babel-string-point-wrong-'))
  t.after(() => rmSync(wrong, { recursive: true, force: true }))
  mkdirSync(join(wrong, 'src'), { recursive: true })
  mkdirSync(join(wrong, 'test'), { recursive: true })
  writeFileSync(join(wrong, 'package.json'), JSON.stringify({
    name: 'string-point-fixture', private: true, type: 'module',
    scripts: { test: 'node --test test/echo.test.mjs' },
  }))
  writeFileSync(join(wrong, 'src/echo.mjs'), 'export function echo(s) { return s }\n')
  writeFileSync(join(wrong, 'test/echo.test.mjs'), [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { echo } from '../src/echo.mjs'",
    "",
    "test('echo', () => {",
    "  assert.equal(echo('A B'), 'A B')",
    "})",
    "",
  ].join('\n'))
  const wrongContract = resolveLiveSessionAuthority({
    mode: 'chat',
    projectRoot: wrong,
    task: "Fix src/echo.mjs so echo('A, B') returns 'A, B'.\nRequirements:\n- `npm test` must pass.",
    projectTestCommands: ['npm test'],
  }).taskContract
  const wrongGoal = wrongContract.acceptance.find(item => item.description.startsWith('Fix src/echo.mjs'))
  assert.equal(wrongGoal?.verification.target, undefined, 'a different literal argument must not bind')
})

test('negative zero and the string "-0" keep distinct point targets', () => {
  const testCase = { entry: 'node --test test/value.test.mjs', testPath: 'test/value.test.mjs', test: 'value', checkDigest: 'a'.repeat(64) }
  const negativeZero = { symbol: 'value', args: [], expected: -0 }
  const stringNegativeZero = { symbol: 'value', args: [], expected: '-0' }
  assert.notEqual(
    pointTargetForCase(testCase, 'src/value.mjs', negativeZero),
    pointTargetForCase(testCase, 'src/value.mjs', stringNegativeZero),
  )
})
