import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import { resolveLiveSessionAuthority } from './liveSessionBridge.js'
import {
  ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX,
  ACCEPTANCE_EXPORT_WITNESS_TARGET_PREFIX,
  acceptanceCriterionPoint,
  exportWitnessExecuted,
  exportWitnessTarget,
} from './taskAcceptanceExecutableBinding.js'
import { nodePointReport, pointVerifierWitness } from './pointVerifierWitness.js'
import { matchingExportAssertionTestNames } from './verifierBehaviorEvidence.js'
import { taskBehaviorPointForVerification } from './taskBehaviorPoint.js'
import { inferFreshTaskAcceptance } from './taskAcceptanceMeaning.js'

function fixture(t: TestContext, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'babel-structured-witness-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [relative, content] of Object.entries(files)) {
    const absolute = join(root, relative)
    mkdirSync(join(absolute, '..'), { recursive: true })
    writeFileSync(absolute, content)
  }
  return root
}

const pkg = (testScript: string) => JSON.stringify({
  name: 'structured-witness-fixture', private: true, type: 'module',
  scripts: { test: testScript },
}) + '\n'

test('nested spec reporter output reports leaf tests but never suite summaries', () => {
  const report = [
    '> test',
    '> node --test test/a.test.mjs',
    '',
    '▶ math',
    '  ✔ adds (0.8123ms)',
    '  ▶ nested',
    '    ✔ multiplies (0.2211ms)',
    '  ✔ nested (0.4312ms)',
    '✔ math (2.1234ms)',
    'ℹ tests 2',
    'ℹ suites 2',
    'ℹ pass 2',
    'ℹ fail 0',
    'ℹ cancelled 0',
    'ℹ skipped 0',
    'ℹ todo 0',
    'ℹ duration_ms 19.12',
    '',
  ].join('\n')
  assert.deepEqual(nodePointReport(report, 'node --test test/a.test.mjs'), ['adds', 'multiplies'])
  assert.equal(nodePointReport(report.replace('ℹ tests 2', 'ℹ tests 3'), 'node --test test/a.test.mjs'), undefined)
  assert.equal(nodePointReport(report.replace('ℹ skipped 0', 'ℹ skipped 1'), 'node --test test/a.test.mjs'), undefined)
})

test('a point criterion binds through describe registrations and executes leaf cases', (t) => {
  const root = fixture(t, {
    'package.json': pkg('node --test test/math.test.mjs'),
    'src/math.mjs': 'export function add(a, b) { return a - b }\n',
    'test/math.test.mjs': [
      "import test, { describe } from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { add } from '../src/math.mjs'",
      "describe('math', () => {",
      "  test('adds two numbers', () => {",
      '    assert.equal(add(2, 3), 5)',
      '  })',
      '})',
      '',
    ].join('\n'),
  })
  const authority = resolveLiveSessionAuthority({
    mode: 'chat', projectRoot: root, projectTestCommands: ['npm test'],
    task: 'Fix src/math.mjs so add(2, 3) returns 5.\nRequirements:\n- `npm test` must pass.',
  })
  const goal = authority.taskContract.acceptance.find(item => item.description.startsWith('Fix src/math.mjs'))
  assert.ok(goal)
  assert.ok(goal.verification.target?.startsWith('node-test-point:v2:'), JSON.stringify(goal.verification))
  const point = acceptanceCriterionPoint(goal)
  assert.ok(point)
  assert.ok(pointVerifierWitness(root, 'npm test', point, {}))
})

test('default node --test script discovers a describe assertion witness', (t) => {
  const root = fixture(t, {
    'package.json': pkg('node --test'),
    'src/api.mjs': "export const api = { format() { return 'a b' } }\n",
    'test/api.test.mjs': [
      "import test, { describe } from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { api } from '../src/api.mjs'",
      "describe('api', () => {",
      "  test('format', () => {",
      "    assert.equal(api.format(), 'a, b')",
      '  })',
      '})',
      '',
    ].join('\n'),
  })
  const authority = resolveLiveSessionAuthority({
    mode: 'chat', projectRoot: root, projectTestCommands: ['npm test'],
    task: "Fix src/api.mjs so api.format() returns 'a, b'.\nRequirements:\n- `npm test` must pass.",
  })
  const goal = authority.taskContract.acceptance.find(item => item.description.startsWith('Fix src/api.mjs'))
  assert.ok(goal)
  assert.ok(goal.verification.target?.startsWith(ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX), JSON.stringify(goal.verification))
  assert.ok(authority.taskContract.protected_paths.includes('test/api.test.mjs'))
})

function exportFixture(t: TestContext, testBody: string, extra: Record<string, string> = {}): string {
  return fixture(t, {
    'package.json': pkg('node --test test/value.test.mjs'),
    'src/value.mjs': 'export const value = 1\n',
    'test/value.test.mjs': [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { value, doubled } from '../src/value.mjs'",
      '',
      "test('value and doubled', () => {",
      '  assert.equal(value, 1)',
      `  ${testBody}`,
      '})',
      '',
    ].join('\n'),
    ...extra,
  })
}

const exportTask = [
  'Add a doubled export to src/value.mjs. Keep existing exports backward compatible. Do not break public APIs.',
  'Requirements:',
  '- `npm test` must pass.',
].join('\n')

test('located export witness binds only a live behavioral assertion on the imported export', (t) => {
  const good = exportFixture(t, 'assert.equal(doubled, 2)')
  const authority = resolveLiveSessionAuthority({
    mode: 'chat', projectRoot: good, projectTestCommands: ['npm test'], task: exportTask,
  })
  const goal = authority.taskContract.acceptance.find(item => item.description.startsWith('Add a doubled export'))
  assert.ok(goal)
  assert.ok(goal.verification.target?.startsWith(ACCEPTANCE_EXPORT_WITNESS_TARGET_PREFIX), JSON.stringify(goal.verification))
  assert.ok(authority.taskContract.protected_paths.includes('test/value.test.mjs'))
  assert.deepEqual(exportWitnessTarget({
    projectRoot: good, command: 'npm test', criterion: goal,
  })?.testNames, ['value and doubled'])

  for (const [label, body] of [
    ['weak type check', "assert.equal(typeof doubled, 'number')"],
    ['derived expression', 'assert.equal(doubled * 2, 4)'],
    ['swallowed assertion', 'try { assert.equal(doubled, 2) } catch {}'],
    ['dead literal guard', 'if (false) assert.equal(doubled, 2)'],
  ] as const) {
    const root = exportFixture(t, body)
    const result = resolveLiveSessionAuthority({
      mode: 'chat', projectRoot: root, projectTestCommands: ['npm test'], task: exportTask,
    })
    const criterion = result.taskContract.acceptance.find(item => item.description.startsWith('Add a doubled export'))
    assert.equal(criterion?.verification.target, undefined, label)
  }
})

test('skipped export assertion and wrong import destination do not bind', (t) => {
  const skipped = fixture(t, {
    'package.json': pkg('node --test test/value.test.mjs'),
    'src/value.mjs': 'export const value = 1\n',
    'test/value.test.mjs': [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { value, doubled } from '../src/value.mjs'",
      "test.skip('value and doubled', () => {",
      '  assert.equal(value, 1)',
      '  assert.equal(doubled, 2)',
      '})',
      '',
    ].join('\n'),
  })
  const skippedAuthority = resolveLiveSessionAuthority({
    mode: 'chat', projectRoot: skipped, projectTestCommands: ['npm test'], task: exportTask,
  })
  assert.equal(skippedAuthority.taskContract.acceptance.find(item =>
    item.description.startsWith('Add a doubled export'))?.verification.target, undefined)

  const wrongDestination = fixture(t, {
    'package.json': pkg('node --test test/other.test.mjs'),
    'src/value.mjs': 'export const value = 1\n',
    'src/other.mjs': 'export const other = 3\nexport const doubled = 2\n',
    'test/other.test.mjs': [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { other, doubled } from '../src/other.mjs'",
      "test('value and doubled', () => {",
      '  assert.equal(other, 3)',
      '  assert.equal(doubled, 2)',
      '})',
      '',
    ].join('\n'),
  })
  const wrongAuthority = resolveLiveSessionAuthority({
    mode: 'chat', projectRoot: wrongDestination, projectTestCommands: ['npm test'], task: exportTask,
  })
  assert.equal(wrongAuthority.taskContract.acceptance.find(item =>
    item.description.startsWith('Add a doubled export'))?.verification.target, undefined)
})

test('namespace import observation and report reconciliation settle only after the case passes', (t) => {
  const root = fixture(t, {
    'package.json': pkg('node --test test/ns.test.mjs'),
    'src/value.mjs': 'export const value = 1\n',
    'test/ns.test.mjs': [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import * as api from '../src/value.mjs'",
      "test('namespace behavior', () => {",
      '  assert.equal(api.value, 1)',
      '  assert.equal(api.doubled, 2)',
      '})',
      '',
    ].join('\n'),
  })
  const authority = resolveLiveSessionAuthority({
    mode: 'chat', projectRoot: root, projectTestCommands: ['npm test'], task: exportTask,
  })
  const goal = authority.taskContract.acceptance.find(item => item.description.startsWith('Add a doubled export'))
  assert.ok(goal?.verification.target?.startsWith(ACCEPTANCE_EXPORT_WITNESS_TARGET_PREFIX))
  const report = [
    '> test',
    '> node --test test/ns.test.mjs',
    '',
    '✔ namespace behavior (0.5ms)',
    'ℹ tests 1',
    'ℹ suites 0',
    'ℹ pass 1',
    'ℹ fail 0',
    'ℹ cancelled 0',
    'ℹ skipped 0',
    'ℹ todo 0',
    'ℹ duration_ms 11.0',
    '',
  ].join('\n')
  assert.ok(exportWitnessExecuted({
    projectRoot: root, command: 'npm test', criterion: goal!, stdout: report, fs: {},
  }))
  assert.equal(exportWitnessExecuted({
    projectRoot: root, command: 'npm test', criterion: goal!,
    stdout: report.replace('✔ namespace behavior (0.5ms)\n', ''), fs: {},
  }), null)
})

test('assertion matcher requires a direct export operand and literal expectation', () => {
  const references = [{ local: 'api', member: 'doubled' }]
  const source = (assertion: string) => [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "test('behavior', () => {",
    `  ${assertion}`,
    '})',
  ].join('\n')
  assert.deepEqual(matchingExportAssertionTestNames(source('assert.equal(api.doubled, 2)'), references), ['behavior'])
  assert.deepEqual(matchingExportAssertionTestNames(source('assert.deepEqual(api.doubled(), [2])'), references), [])
  assert.deepEqual(matchingExportAssertionTestNames(source('assert.ok(api.doubled)'), references), [])
})

test('contextual point phrasing keeps the module and rejects preservation prose', () => {
  assert.deepEqual(
    taskBehaviorPointForVerification('In src/calc.mjs the add helper is wrong — make add(2, 3) equal 5 and ensure `npm test` passes.'),
    { modulePath: 'src/calc.mjs', symbol: 'add', args: [2, 3], expected: 5 },
  )
  assert.equal(
    taskBehaviorPointForVerification('In src/calc.mjs do not change public APIs — make add(2, 3) equal 5.'),
    undefined,
  )
})

test('meta edit constraints and verifier sentences split into enforced obligations, not unexplained criteria', (t) => {
  const root = fixture(t, {
    'package.json': pkg('node --test test/value.test.mjs'),
    'src/value.mjs': 'export const value = 1\n',
    'test/value.test.mjs': [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { value } from '../src/value.mjs'",
      "test('value', () => assert.equal(value, 2))",
      '',
    ].join('\n'),
  })
  const task = 'Fix src/value.mjs so value is 2. Only edit src/value.mjs. Do not edit test files. Run npm test before completing.'
  const authority = resolveLiveSessionAuthority({
    mode: 'chat', task, projectRoot: root, projectTestCommands: ['npm test'],
  })
  const acceptance = authority.taskContract.acceptance
  assert.equal(acceptance.some(item => /Only edit|Do not edit/.test(item.description)), false)
  const behavior = acceptance.find(item => item.description.startsWith('Fix src/value.mjs'))
  const verifier = acceptance.find(item => item.description.startsWith('Run npm test'))
  assert.ok(behavior?.verification.target?.startsWith('node-test-point:v2:'))
  assert.equal(verifier?.verification.verifier_id, 'verifier:npm')
  assert.equal(verifier?.type, 'unit_test')
})

test('ordinary imperative point phrasings parse without dropping preservation clauses', () => {
  assert.deepEqual(taskBehaviorPointForVerification('Make add(2, 3) return 5.'), {
    symbol: 'add', args: [2, 3], expected: 5,
  })
  assert.deepEqual(taskBehaviorPointForVerification('Fix src/calc.mjs: add(2, 3) should equal 5.'), {
    modulePath: 'src/calc.mjs', symbol: 'add', args: [2, 3], expected: 5,
  })
  assert.deepEqual(taskBehaviorPointForVerification('Fix src/value.mjs so value should be 2.'), {
    modulePath: 'src/value.mjs', symbol: 'value', args: [], expected: 2, property: true,
  })
  assert.deepEqual(taskBehaviorPointForVerification('In src/calc.mjs, make add(2, 3) return 5.'), {
    modulePath: 'src/calc.mjs', symbol: 'add', args: [2, 3], expected: 5,
  })
})

test('file constraints are filtered without dropping behavioral prohibitions', () => {
  const behavioral = inferFreshTaskAcceptance('Fix src/value.mjs so value is 2.\nDo not change the output format.')
  assert.ok(behavioral.criteria.some(criterion => /output format/.test(criterion.description)))
  const fileConstraint = inferFreshTaskAcceptance(
    'Fix src/value.mjs so value is 2.\nDo not create, modify, or delete any project files.',
  )
  assert.equal(fileConstraint.criteria.some(criterion => /project files/.test(criterion.description)), false)
})
