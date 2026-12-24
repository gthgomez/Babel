import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'

import {
  ACCEPTANCE_EXPORT_ADDITION_TARGET_PREFIX,
  computePublicApiSurface,
  exportAdditionWitnessSatisfied,
  exportAdditionWitnessTarget,
  publicApiFreezeRef,
  requestedExportNames,
} from './publicApiPreservation.js'
import {
  ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX,
  assertionWitnessCaseNames,
  assertionWitnessExecuted,
} from './taskAcceptanceExecutableBinding.js'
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

test('assertion witness binds only to a frozen assertion in a passing named case', (t) => {
  const root = fixture(t)
  const { taskContract } = resolveLiveSessionAuthority({
    mode: 'chat',
    task: 'Fix src/value.mjs so value is 2. Do not change public APIs.\nRequirements:\n- `npm test` must pass.',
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

test('additive export witness requires compatible mode, requested name and intact surface', (t) => {
  const root = fixture(t)
  const surface = computePublicApiSurface(root)
  assert.ok(surface)
  const records = [{ kind: 'derived_acceptance' as const, ref: publicApiFreezeRef(surface, { mode: 'compatible' }) }]
  const exact = [{ kind: 'derived_acceptance' as const, ref: publicApiFreezeRef(surface, { mode: 'exact' }) }]
  const target = exportAdditionWitnessTarget({ records, requestedExports: ['doubled'] })
  assert.ok(target?.startsWith(ACCEPTANCE_EXPORT_ADDITION_TARGET_PREFIX))
  assert.equal(exportAdditionWitnessTarget({ records: exact, requestedExports: ['doubled'] }), null)
  assert.equal(exportAdditionWitnessTarget({ records, requestedExports: [] }), null)
  assert.deepEqual(requestedExportNames('Add a `doubled` export to src/value.mjs.'), ['doubled'])

  writeFileSync(join(root, 'src/value.mjs'), 'export const value = 1\nexport const doubled = value * 2\n')
  const witnessed = exportAdditionWitnessSatisfied({ records, projectRoot: root, requestedExports: ['doubled'] })
  assert.equal(witnessed?.target, target)
  assert.deepEqual(witnessed?.added, ['doubled'])
  assert.equal(exportAdditionWitnessSatisfied({ records, projectRoot: root, requestedExports: ['tripled'] }), null)

  // Unrequested additional exports are still a preservation violation.
  writeFileSync(join(root, 'src/value.mjs'), 'export const value = 1\nexport const doubled = 2\nexport const extra = 3\n')
  assert.equal(exportAdditionWitnessSatisfied({ records, projectRoot: root, requestedExports: ['doubled'] }), null)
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
