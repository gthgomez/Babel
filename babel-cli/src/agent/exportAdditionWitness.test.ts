import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  exportAdditionBehaviorObserved,
  exportAdditionFreezeRef,
  freezeExportAdditionWitness,
  frozenExportAdditionWitness,
  namedExportRelation,
  requestedExportAdditions,
} from './exportAdditionWitness.js'

function fixture(t: { after: (fn: () => void) => void }, content = 'export const value = 1\n'): string {
  const root = mkdtempSync(join(tmpdir(), 'babel-export-addition-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', 'value.mjs'), content)
  return root
}

test('a requested doubled export freezes against the single numeric literal', () => {
  assert.deepEqual(requestedExportAdditions('Add a doubled export to src/value.mjs.'), [
    { name: 'doubled', file: 'src/value.mjs' },
  ])
  assert.equal(namedExportRelation('doubled')?.kind, 'multiply')
  assert.equal(namedExportRelation('summary'), null)
})

test('freeze, record round-trip, and candidate observation agree', (t) => {
  const root = fixture(t)
  const witness = freezeExportAdditionWitness({ projectRoot: root, task: 'Add a doubled export to src/value.mjs.' })
  assert.ok(witness)
  assert.deepEqual(witness.additions, [
    { name: 'doubled', file: 'src/value.mjs', sourceName: 'value', sourceValue: 1, expected: 2 },
  ])
  const restored = frozenExportAdditionWitness([{ kind: 'derived_acceptance', ref: exportAdditionFreezeRef(witness) }])
  assert.deepEqual(restored, witness)
  // The export does not exist yet, so observation must refuse.
  assert.equal(exportAdditionBehaviorObserved({ witness, projectRoot: root }), false)
  writeFileSync(join(root, 'src', 'value.mjs'), 'export const value = 1\nexport const doubled = value * 2\n')
  assert.equal(exportAdditionBehaviorObserved({ witness, projectRoot: root }), true)
})

test('a wrong derived value or a moved source literal never observes', (t) => {
  const root = fixture(t)
  const witness = freezeExportAdditionWitness({ projectRoot: root, task: 'Add a doubled export to src/value.mjs.' })
  assert.ok(witness)
  writeFileSync(join(root, 'src', 'value.mjs'), 'export const value = 1\nexport const doubled = 999\n')
  assert.equal(exportAdditionBehaviorObserved({ witness, projectRoot: root }), false)
  writeFileSync(join(root, 'src', 'value.mjs'), 'export const value = 5\nexport const doubled = 2\n')
  assert.equal(exportAdditionBehaviorObserved({ witness, projectRoot: root }), false)
})

test('ambiguous sources and unknown relations stay unbound', (t) => {
  const two = fixture(t, 'export const value = 1\nexport const other = 3\n')
  assert.equal(freezeExportAdditionWitness({ projectRoot: two, task: 'Add a doubled export to src/value.mjs.' }), null)
  const one = fixture(t)
  assert.equal(freezeExportAdditionWitness({ projectRoot: one, task: 'Add a summary export to src/value.mjs.' }), null)
  assert.equal(freezeExportAdditionWitness({ projectRoot: one, task: 'Add a doubled export somewhere.' }), null)
})

test('a tampered freeze record does not decode', (t) => {
  const root = fixture(t)
  const witness = freezeExportAdditionWitness({ projectRoot: root, task: 'Add a doubled export to src/value.mjs.' })
  assert.ok(witness)
  const tampered = { ...witness, additions: witness.additions.map(item => ({ ...item, expected: 999 })) }
  assert.equal(frozenExportAdditionWitness([{ kind: 'derived_acceptance', ref: exportAdditionFreezeRef(tampered) }]), null)
})
