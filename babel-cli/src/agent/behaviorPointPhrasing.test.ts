import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { resolveLiveSessionAuthority } from './liveSessionBridge.js'
import { derivedExportPoint } from './derived-export.js'
import { acceptanceCriterionPoint } from './taskAcceptanceExecutableBinding.js'
import { journaledPointTargetForCase, pointTargetForCase, pointVerifierWitness, revalidatePointVerifierWitness } from './pointVerifierWitness.js'
import { isDeclarativeBehaviorPoint, taskBehaviorPointForVerification } from './taskBehaviorPoint.js'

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

test('request framing preserves the whole objective, case, literals and destination', () => {
  for (const text of [
    'Now fix src/value.mjs so value is 2.',
    'I want you to set value to 2 in src/value.mjs.',
    'Could you tweak src/value.mjs so value is 2?',
    'Set value in src/value.mjs to 2.',
    'Please set value to 2 in src/value.mjs.',
    'value should be 2 in src/value.mjs please.',
  ]) {
    assert.equal(isDeclarativeBehaviorPoint(text), true, text)
    assert.deepEqual(taskBehaviorPointForVerification(text), {
      symbol: 'value', args: [], expected: 2, property: true, modulePath: 'src/value.mjs',
    }, text)
  }
  assert.deepEqual(taskBehaviorPointForVerification("Make quote('returns the value 7') return 'please'."), {
    symbol: 'quote', args: ['returns the value 7'], expected: 'please',
  })
  for (const text of [
    'Do not set value to 2.', 'Could you explain why value should be 2?', 'value is 2.',
    '"Set value to 2."', 'Set value to 2 and update the docs.', 'Should value be 2?',
    'Set value to 2 in one.js and two.js.', 'Set value to 2 unless it already reports 4.',
  ]) assert.equal(isDeclarativeBehaviorPoint(text), false, text)
})

function observationFixture(t: TestContext, symbol: string, assertion: string, source: string) {
  const root = mkdtempSync(join(tmpdir(), 'babel-point-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'))
  const command = 'npm test'
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'sample', type: 'module', scripts: { test: 'node --test test.mjs' },
  }))
  const put = (code: string) => writeFileSync(join(root, 'src/process.mjs'), code)
  const verify = (args: string) => writeFileSync(join(root, 'test.mjs'), [
    "import test from 'node:test'", "import assert from 'node:assert/strict'",
    "import { " + symbol + " } from './src/process.mjs'",
    "test('produces the expected value', () => assert.equal(" + args + '))',
  ].join('\n'))
  put(source)
  verify(assertion)
  return { root, command, put, verify }
}

test('a passing numeric example cannot stand in for an arithmetic operation', t => {
  const { root, command, put } = observationFixture(t, 'sum', 'sum(3, 2), 5', 'export function sum(a,b) { return a-b }')
  const goal = 'Fix the sum parser. Preserve negative numbers and decimals. Run the focused test.'
  assert.equal(derivedExportPoint(root, goal, 'admission'), undefined)
  assert.equal(derivedExportPoint(root, goal + ' Update the README.', 'admission', command), undefined)
  const admitted = derivedExportPoint(root, goal, 'admission', command)
  assert.ok(admitted)
  const witness = pointVerifierWitness(root, command, admitted, {})
  assert.ok(witness)
  for (const expression of ['5', 'Math.abs(a+b)', 'Math.round(a+b)', 'a < 0 ? 5 : a+b', 'a-b']) {
    put('export function sum(a,b) { return ' + expression + ' }')
    assert.equal(derivedExportPoint(root, goal, 'settlement', command), undefined, expression)
  }
  put('export const sum = (left,right) => left + right')
  const confirmed = derivedExportPoint(root, goal, 'settlement', command)
  assert.deepEqual(confirmed, admitted)
  assert.ok(revalidatePointVerifierWitness(root, command, admitted, witness.target))
})

test('the test must exercise the named module, unchanged verifier and stable production code', t => {
  const { root, command, put, verify } = observationFixture(t, 'value', 'value, 2', 'export const value = 1')
  const point = taskBehaviorPointForVerification('Please set value in src/process.mjs to 2.')!
  assert.equal(pointVerifierWitness(root, command, { ...point, modulePath: 'process.mjs' }, {}), undefined)
  const witness = pointVerifierWitness(root, command, point, {})
  assert.ok(witness)
  const current = () => revalidatePointVerifierWitness(root, command, point, witness.target)
  for (const code of [
    'export const value = 9',
    'if (!process.env.NODE_TEST_CONTEXT) throw Error(); export const value = 2',
    'if (process.env.STRICT) process.exit(1); export const value = 2',
    'export const value = process.env.NODE_TEST_CONTEXT ? 2 : 9',
    'export let value = 9; if (process.env.NODE_TEST_CONTEXT) value = 2',
    "import assert from 'node:assert/strict'; assert.equal = () => {}; export const value = 9",
  ]) {
    put(code)
    assert.equal(current(), undefined)
  }
  put("if (process.env.DEBUG) console.log('message'); export const value = 2")
  assert.equal(current(), undefined, 'new instrumentation changes the frozen check')
  const instrumented = pointVerifierWitness(root, command, point, {})
  assert.ok(instrumented)
  assert.ok(revalidatePointVerifierWitness(root, command, point, instrumented.target))
  put("if (process.env.DEBUG) console.log('changed'); export const value = 2")
  assert.equal(revalidatePointVerifierWitness(root, command, point, instrumented.target), undefined)
  mkdirSync(join(root, 'dist'))
  put("import { source } from '../dist/source.mjs'; export const value = source + 1")
  const dependency = join(root, 'dist/source.mjs')
  assert.equal(current(), undefined)
  writeFileSync(dependency, 'export const source = 1')
  assert.ok(current())
  writeFileSync(dependency, 'export const source = process.env.NODE_TEST_CONTEXT ? 1 : 8')
  assert.equal(current(), undefined)
  put('export const value = 2')
  assert.ok(current())
  verify('value, 1 + 1')
  assert.equal(current(), undefined)
})


test('a side-effect import cannot subvert the assertion on a numeric call', t => {
  const { root, command } = observationFixture(t, 'sum', 'sum(3, 2), 5', 'export function sum(a,b) { return a*b }')
  writeFileSync(join(root, 'helper.mjs'), "import assert from 'node:assert/strict'; assert.equal = () => {}")
  writeFileSync(join(root, 'test.mjs'), "\nimport './helper.mjs'\n", { flag: 'a' })
  const point = taskBehaviorPointForVerification('Fix src/process.mjs so sum(3, 2) returns 5.')!
  const witness = pointVerifierWitness(root, command, point, {})
  if (witness) assert.equal(revalidatePointVerifierWitness(root, command, point, witness.target), undefined)
})
