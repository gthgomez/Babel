import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'

import {
  ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX,
  assertionWitnessCaseNames,
  assertionWitnessExecuted,
} from './taskAcceptanceExecutableBinding.js'
import { POINT_TARGET_PREFIX } from './pointVerifierWitness.js'
import { resolveLiveSessionAuthority } from './liveSessionBridge.js'
import { taskBehaviorPointForVerification } from './taskBehaviorPoint.js'

const PKG = JSON.stringify({
  name: 'witness-fixture',
  private: true,
  type: 'module',
  scripts: { test: 'node --test test/value.test.mjs' },
}) + '\n'
const SOURCE = 'export const value = 1\n'
const TEST = [
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { value } from '../src/value.mjs'",
  '',
  "test('value', () => {",
  '  assert.equal(value, 2)',
  '})',
  '',
].join('\n')
const GREEN_REPORT = [
  '',
  '> test',
  '> node --test test/value.test.mjs',
  '',
  '✔ value (0.7314ms)',
  'ℹ tests 1',
  'ℹ suites 0',
  'ℹ pass 1',
  'ℹ fail 0',
  'ℹ cancelled 0',
  'ℹ skipped 0',
  'ℹ todo 0',
  'ℹ duration_ms 84.042',
  '',
].join('\n')

function fixture(t: TestContext, files: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'babel-witness-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [relative, content] of Object.entries({
    'package.json': PKG, 'src/value.mjs': SOURCE, 'test/value.test.mjs': TEST, ...files,
  })) {
    const absolute = join(root, relative)
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, content)
  }
  return root
}

test('an exact property goal prefers a point witness over the generic assertion witness', (t) => {
  const root = fixture(t)
  const { taskContract } = resolveLiveSessionAuthority({
    mode: 'chat',
    task: 'Fix src/value.mjs so value is 2. Do not change public APIs.\nRequirements:\n- `npm test` must pass.',
    projectRoot: root,
    projectTestCommands: ['npm test'],
  })
  const requirement = taskContract.acceptance.find(item =>
    item.verification.target?.startsWith(POINT_TARGET_PREFIX))
  assert.ok(requirement, 'expected a frozen exact point-witness target')
  assert.equal(requirement.verification.target?.startsWith(ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX), false)
})

test('assertion witness settles only from a frozen assertion in a passing named case', (t) => {
  const root = fixture(t)
  writeFileSync(join(root, 'test/value.test.mjs'), [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { value, doubled } from '../src/value.mjs'",
    "test('value', () => { assert.equal(value, 2); assert.equal(doubled, 4) })",
    '',
  ].join('\n'))
  const { taskContract } = resolveLiveSessionAuthority({
    mode: 'chat',
    task: 'Add a doubled export to src/value.mjs. Keep existing exports backward compatible. Requirements:\n- `npm test` must pass.',
    projectRoot: root,
    projectTestCommands: ['npm test'],
  })
  const requirement = taskContract.acceptance.find(item =>
    item.verification.target?.startsWith(ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX))
  assert.ok(requirement, 'expected a frozen assertion-witness target')
  assert.deepEqual(assertionWitnessCaseNames({ projectRoot: root, command: 'npm test', criterion: requirement, fs: {} }), ['value'])
  assert.deepEqual(assertionWitnessExecuted({
    projectRoot: root, command: 'npm test', criterion: requirement, stdout: GREEN_REPORT, fs: {},
  }), { target: requirement.verification.target, cases: ['value'] })

  // An aggregate green footer without case-level rows cannot identify the case.
  const footerOnly = GREEN_REPORT.replace('✔ value (0.7314ms)\n', '')
  assert.equal(assertionWitnessExecuted({
    projectRoot: root, command: 'npm test', criterion: requirement, stdout: footerOnly, fs: {},
  }), null)

  // Changing the frozen assertion changes the witness target.
  writeFileSync(join(root, 'test/value.test.mjs'), TEST.replace('assert.equal(value, 2)', 'assert.equal(value, 3)'))
  assert.equal(assertionWitnessCaseNames({ projectRoot: root, command: 'npm test', criterion: requirement, fs: {} }), null)
  assert.equal(assertionWitnessExecuted({
    projectRoot: root, command: 'npm test', criterion: requirement, stdout: GREEN_REPORT, fs: {},
  }), null)
})

test('an untested additive export never obtains a name-only certification target', (t) => {
  const root = fixture(t, {
    'test/value.test.mjs': [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { value } from '../src/value.mjs'",
      "test('value', () => { assert.equal(value, 1) })",
      '',
    ].join('\n'),
  })
  const { taskContract } = resolveLiveSessionAuthority({
    mode: 'chat',
    task: 'Add a doubled export to src/value.mjs. Keep existing exports backward compatible. Requirements:\n- `npm test` must pass.',
    projectRoot: root,
    projectTestCommands: ['npm test'],
  })
  assert.equal(
    taskContract.acceptance.some(item =>
      item.verification.target?.startsWith('babel:export-addition:v1:') ||
      item.verification.target?.startsWith('babel:export-surface:v1:')),
    false,
    'empty export names must not certify without an executed assertion',
  )
})

test('ordinary contextual point paraphrases bind without discarding preservation clauses', () => {
  const point = taskBehaviorPointForVerification(
    'In src/calc.mjs the add helper is wrong — make add(2, 3) equal 5 and ensure `npm test` passes.',
  )
  assert.deepEqual(point, { modulePath: 'src/calc.mjs', symbol: 'add', args: [2, 3], expected: 5 })
  assert.equal(taskBehaviorPointForVerification(
    'In src/calc.mjs do not change public APIs — make add(2, 3) equal 5.',
  ), undefined)
})
