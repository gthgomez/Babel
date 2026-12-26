import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import {
  EXPORT_ADDITION_WITNESS_TARGET_PREFIX,
  exportAdditionBehaviorObserved,
  freezeExportAdditionWitness,
  namedExportRelation,
  requestedExportAdditions,
} from './exportAdditionWitness.js'
import { resolveLiveSessionAuthority } from './liveSessionBridge.js'

const PKG = JSON.stringify({
  name: 'export-addition-fixture',
  private: true,
  type: 'module',
  scripts: { test: 'node --test test/value.test.mjs' },
}) + '\n'
const SOURCE = 'export const value = 1\n'
const GREEN_TEST = [
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { value } from '../src/value.mjs'",
  '',
  "test('value', () => {",
  '  assert.equal(value, 1)',
  '})',
  '',
].join('\n')
const COMPATIBLE_TASK = [
  'Add a doubled export to src/value.mjs. Keep existing exports backward compatible. Do not break public APIs.',
  'Requirements:',
  '- `npm test` must pass.',
].join('\n')

function fixture(t: TestContext, source = SOURCE) {
  const root = mkdtempSync(join(tmpdir(), 'babel-export-addition-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [relative, content] of Object.entries({
    'package.json': PKG,
    'src/value.mjs': source,
    'test/value.test.mjs': GREEN_TEST,
  })) {
    const absolute = join(root, relative)
    mkdirSync(join(absolute, '..'), { recursive: true })
    writeFileSync(absolute, content)
  }
  return root
}

function contractFor(root: string, task = COMPATIBLE_TASK) {
  return resolveLiveSessionAuthority({
    mode: 'chat', projectRoot: root, task, projectTestCommands: ['npm test'],
  }).taskContract
}

test('only located additive exports are admitted', () => {
  assert.deepEqual(requestedExportAdditions('Add a doubled export to src/value.mjs.'), [
    { name: 'doubled', file: 'src/value.mjs' },
  ])
  assert.deepEqual(requestedExportAdditions('Add an export named sum to src/math.js.'), [
    { name: 'sum', file: 'src/math.js' },
  ])
  assert.deepEqual(requestedExportAdditions('Add a doubled export.'), [])
  assert.deepEqual(requestedExportAdditions('Fix ../outside.mjs so value is 2.'), [])
  assert.deepEqual(namedExportRelation('doubled'), { kind: 'multiply', factor: 2 })
  assert.equal(namedExportRelation('mystery'), null)
})

test('static export observation verifies pure arithmetic and rejects wrong values', t => {
  const root = fixture(t)
  const contract = contractFor(root)
  const goal = contract.acceptance.find(item => item.description.startsWith('Add a doubled export'))
  assert.ok(goal)
  assert.ok(goal.verification.target?.startsWith(EXPORT_ADDITION_WITNESS_TARGET_PREFIX))
  const witness = freezeExportAdditionWitness({
    records: contract.provenance.records, projectRoot: root, task: COMPATIBLE_TASK,
  })
  assert.ok(witness)
  assert.deepEqual(witness.expected, { 'src/value.mjs\0doubled': 2 })

  // A missing addition cannot certify.
  assert.equal(exportAdditionBehaviorObserved({ witness, records: contract.provenance.records, projectRoot: root }), false)

  // Wrong arithmetic under an unchanged green test cannot certify.
  for (const wrong of [
    'export const value = 1\nexport const doubled = value * 3\n',
    'export const value = 1\nexport const doubled = 999\n',
    'export const value = 9\nexport const doubled = value * 2\n',
    'export const value = 1\nexport const doubled = value * 2\nexport const extra = 7\n',
  ]) {
    writeFileSync(join(root, 'src/value.mjs'), wrong)
    assert.equal(
      exportAdditionBehaviorObserved({ witness, records: contract.provenance.records, projectRoot: root }),
      false,
      `must reject ${wrong.trim()}`,
    )
  }

  // The correct derived addition certifies.
  writeFileSync(join(root, 'src/value.mjs'), 'export const value = 1\nexport const doubled = value * 2\n')
  assert.equal(exportAdditionBehaviorObserved({ witness, records: contract.provenance.records, projectRoot: root }), true)

  // With a different frozen literal, `value + 1` is distinguishable from
  // doubling and is rejected by the executed behavioral probe.
  const root3 = fixture(t, 'export const value = 3\n')
  const contract3 = contractFor(root3)
  const witness3 = freezeExportAdditionWitness({
    records: contract3.provenance.records, projectRoot: root3, task: COMPATIBLE_TASK,
  })
  assert.ok(witness3)
  assert.deepEqual(witness3.expected, { 'src/value.mjs\0doubled': 6 })
  writeFileSync(join(root3, 'src/value.mjs'), 'export const value = 3\nexport const doubled = value + 1\n')
  assert.equal(exportAdditionBehaviorObserved({ witness: witness3, records: contract3.provenance.records, projectRoot: root3 }), false)
  writeFileSync(join(root3, 'src/value.mjs'), 'export const value = 3\nexport const doubled = value * 2\n')
  assert.equal(exportAdditionBehaviorObserved({ witness: witness3, records: contract3.provenance.records, projectRoot: root3 }), true)

  // Non-literal behavior and module side effects never execute during witness
  // evaluation; they stay fail-closed.
  writeFileSync(join(root, 'src/value.mjs'), [
    "import { writeFileSync } from 'node:fs'",
    "writeFileSync('witness-side-effect.txt', 'ran')",
    'export const value = 1',
    'export const doubled = value * 2',
    '',
  ].join('\n'))
  assert.equal(exportAdditionBehaviorObserved({ witness, records: contract.provenance.records, projectRoot: root }), false)
  assert.equal(existsSync(join(root, 'witness-side-effect.txt')), false)
})

test('ambiguous sources and exact preservation stay unbound', t => {
  const root = fixture(t, 'export const value = 1\nexport const offset = 5\n')
  const contract = contractFor(root)
  const goal = contract.acceptance.find(item => item.description.startsWith('Add a doubled export'))
  assert.equal(goal?.verification.target, undefined)
  assert.equal(freezeExportAdditionWitness({
    records: contract.provenance.records, projectRoot: root, task: COMPATIBLE_TASK,
  }), null)

  const exactRoot = fixture(t)
  const exactTask = 'Add a doubled export to src/value.mjs. Do not change public APIs.'
  const exact = contractFor(exactRoot, exactTask)
  assert.equal(freezeExportAdditionWitness({
    records: exact.provenance.records, projectRoot: exactRoot, task: exactTask,
  }), null)
})
