import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  computePublicApiSurface,
  exportAdditionObserved,
  publicApiFreezeRef,
  publicApiPreservationMode,
  publicApiPreservationViolation,
  requestedExportAdditions,
  requestedExportNames,
  splitPublicApiPreservationStatement,
} from './publicApiPreservation.js'
import type { TaskContractProvenanceRecord } from './taskContract.js'
import { resolveLiveSessionAuthority } from './liveSessionBridge.js'

function surfaceFixture(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(join(tmpdir(), 'babel-api-preservation-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', 'value.mjs'), 'export const value = 1\n')
  return root
}

function freezeRecords(root: string, mode: 'exact' | 'compatible'): TaskContractProvenanceRecord[] {
  const surface = computePublicApiSurface(root)
  assert.ok(surface)
  return [{ kind: 'derived_acceptance', ref: publicApiFreezeRef(surface, { mode }) }]
}

test('preservation wording distinguishes exact from compatible', () => {
  assert.equal(publicApiPreservationMode('Fix src/value.mjs. Do not change public APIs.'), 'exact')
  assert.equal(publicApiPreservationMode('Keep the public API unchanged.'), 'exact')
  assert.equal(publicApiPreservationMode('Keep existing exports backward compatible. Do not break public APIs.'), 'compatible')
  assert.equal(publicApiPreservationMode('Add value 2 without breaking the public API.'), 'compatible')
  assert.equal(publicApiPreservationMode('Fix src/value.mjs so value is 2.'), 'exact', 'unclassified text fails closed')
})

test('located export additions are extracted with their target file', () => {
  assert.deepEqual(
    requestedExportAdditions('Add a doubled export to src/value.mjs.'),
    [{ name: 'doubled', file: 'src/value.mjs' }],
  )
  assert.deepEqual(
    requestedExportAdditions('Add an export named sum to src/math.js.'),
    [{ name: 'sum', file: 'src/math.js' }],
  )
  assert.deepEqual(requestedExportAdditions('Add doubled export to src/value.mjs.'), [{ name: 'doubled', file: 'src/value.mjs' }])
  assert.deepEqual(requestedExportAdditions('Export `sum` from src/math.js.'), [{ name: 'sum', file: 'src/math.js' }])
  assert.deepEqual(requestedExportAdditions('Add a doubled export.'), [], 'unlocated additions cannot be observed')
  assert.deepEqual(requestedExportAdditions('Fix ../outside.mjs so value is 2.'), [])
})

test('located export observation requires the named destination, addition, and intact preservation', (t) => {
  const root = surfaceFixture(t)
  const records = freezeRecords(root, 'compatible')
  const additions = [{ name: 'doubled', file: 'src/value.mjs' }]
  const observed = () => exportAdditionObserved({ records, projectRoot: root, additions })
  assert.equal(observed(), false, 'missing addition is not observed')

  writeFileSync(join(root, 'src', 'value.mjs'), 'export const value = 1\nexport const doubled = 999\n')
  assert.equal(observed(), true, 'presence in the destination is observed; behavior needs an executed assertion')

  writeFileSync(join(root, 'src', 'value.mjs'), 'export const value = 1\n')
  writeFileSync(join(root, 'src', 'other.mjs'), 'export const doubled = 2\n')
  assert.equal(observed(), false, 'an export in an unintended file does not satisfy the located addition')

  writeFileSync(join(root, 'src', 'value.mjs'), 'export const value = 1\nexport const doubled = value * 2\n')
  assert.equal(observed(), true, 'the named addition in the named file is observed')

  writeFileSync(join(root, 'src', 'value.mjs'), 'export const doubled = value * 2\n')
  assert.equal(observed(), false, 'removing a frozen export breaks preservation')

  rmSync(join(root, 'src', 'other.mjs'), { force: true })
  writeFileSync(join(root, 'src', 'value.mjs'), 'export const value = 1\n')
  const exactRecords = freezeRecords(root, 'exact')
  writeFileSync(join(root, 'src', 'other.mjs'), 'export const doubled = 2\n')
  assert.equal(exportAdditionObserved({
    records: exactRecords,
    projectRoot: root,
    additions,
  }), false, 'located additions do not authorize the same name in another file')
  writeFileSync(join(root, 'src', 'value.mjs'), 'export const value = 1\nexport const doubled = 2\n')
  assert.equal(exportAdditionObserved({
    records: exactRecords,
    projectRoot: root,
    additions,
  }), true, 'exact mode permits the located requested addition')
})

test('explicitly requested additive exports are extracted', () => {
  assert.deepEqual(requestedExportNames('Add a `doubled` export to src/value.mjs.'), ['doubled'])
  assert.deepEqual(requestedExportNames('Add an export named sum to src/math.js.'), ['sum'])
  assert.deepEqual(requestedExportNames('Add the `doubled` export to src/value.mjs.'), ['doubled'])
  assert.deepEqual(requestedExportNames('Add an export for records to src/math.js.'), [])
  assert.deepEqual(requestedExportNames('Do not change public APIs.'), [])
})

test('a clean preservation sentence splits from a behavioral sentence', () => {
  assert.deepEqual(
    splitPublicApiPreservationStatement('Fix src/value.mjs so value is 2. Do not change public APIs.'),
    { behaviors: ['Fix src/value.mjs so value is 2.'], preservations: ['Do not change public APIs.'] },
  )
  assert.deepEqual(
    splitPublicApiPreservationStatement('Do not change public APIs.'),
    { behaviors: [], preservations: ['Do not change public APIs.'] },
  )
})

test('an embedded clause splits at the clause boundary without rewriting the goal', () => {
  assert.deepEqual(
    splitPublicApiPreservationStatement('Fix src/value.mjs so value is 2 and do not change public APIs.'),
    { behaviors: ['Fix src/value.mjs so value is 2'], preservations: ['do not change public APIs.'] },
  )
  assert.deepEqual(
    splitPublicApiPreservationStatement('Do not change public APIs; keep the CLI working.'),
    { behaviors: ['keep the CLI working.'], preservations: ['Do not change public APIs'] },
  )
  assert.deepEqual(
    splitPublicApiPreservationStatement('Please do not change public APIs.'),
    { behaviors: [], preservations: ['do not change public APIs.'] },
  )
})

test('punctuation inside the stated result survives the split', () => {
  assert.deepEqual(
    splitPublicApiPreservationStatement("Fix src/message.mjs so format() returns 'a, b'. Do not change public APIs."),
    {
      behaviors: ["Fix src/message.mjs so format() returns 'a, b'."],
      preservations: ['Do not change public APIs.'],
    },
  )
  assert.deepEqual(
    splitPublicApiPreservationStatement("Fix src/message.mjs so format() returns 'a, b' and do not change public APIs."),
    {
      behaviors: ["Fix src/message.mjs so format() returns 'a, b'"],
      preservations: ['do not change public APIs.'],
    },
  )
})

test('a requirement that starts with a state word is preserved', () => {
  assert.deepEqual(
    splitPublicApiPreservationStatement(
      'Fix src/value.mjs so value is 2. Do not change public APIs. Stable ordering of exported names is required.',
    ),
    {
      behaviors: ['Fix src/value.mjs so value is 2.', 'Stable ordering of exported names is required.'],
      preservations: ['Do not change public APIs.'],
    },
  )
})

test('each of two preservation clauses becomes a separate invariant', () => {
  assert.deepEqual(
    splitPublicApiPreservationStatement('Do not change public APIs. Never rename exported APIs.'),
    {
      behaviors: [],
      preservations: ['Do not change public APIs.', 'Never rename exported APIs.'],
    },
  )
  assert.deepEqual(
    splitPublicApiPreservationStatement(
      'Fix src/value.mjs so value is 2. Do not change public APIs. Never rename exported APIs.',
    ),
    {
      behaviors: ['Fix src/value.mjs so value is 2.'],
      preservations: ['Do not change public APIs.', 'Never rename exported APIs.'],
    },
  )
})

test('a clause that shares a sentence with the goal keeps the goal mandatory', () => {
  assert.deepEqual(
    splitPublicApiPreservationStatement(
      'Fix src/value.mjs so value is 2 and do not change public APIs. Also keep existing exports unchanged.',
    ),
    {
      behaviors: ['Fix src/value.mjs so value is 2'],
      preservations: ['do not change public APIs.', 'keep existing exports unchanged.'],
    },
  )
  assert.deepEqual(
    splitPublicApiPreservationStatement(
      'Fix src/value.mjs so value is 2; do not change public APIs; keep existing exports unchanged.',
    ),
    {
      behaviors: ['Fix src/value.mjs so value is 2'],
      preservations: ['do not change public APIs', 'keep existing exports unchanged.'],
    },
  )
})

test('compatible mode permits additions but refuses removals and renames', t => {
  const root = surfaceFixture(t)
  const records = freezeRecords(root, 'compatible')
  writeFileSync(join(root, 'src', 'value.mjs'), 'export const value = 1\nexport const doubled = 2\n')
  assert.equal(publicApiPreservationViolation({ records, projectRoot: root }), null)

  writeFileSync(join(root, 'src', 'value.mjs'), 'export const doubled = 1\nexport const extra = 2\n')
  assert.match(
    publicApiPreservationViolation({ records, projectRoot: root }) ?? '',
    /public API surface changed: export name:value was removed or renamed/,
  )
})

test('exact mode refuses an unrequested addition and permits a requested one', t => {
  const root = surfaceFixture(t)
  const records = freezeRecords(root, 'exact')
  writeFileSync(join(root, 'src', 'value.mjs'), 'export const value = 1\nexport const doubled = 2\n')
  assert.match(
    publicApiPreservationViolation({ records, projectRoot: root }) ?? '',
    /added under an exact preservation constraint/,
  )
  assert.equal(
    publicApiPreservationViolation({ records, projectRoot: root, requestedExports: ['doubled'] }),
    null,
  )
})

test('legacy v1 records replay with exact semantics', t => {
  const root = surfaceFixture(t)
  const surface = computePublicApiSurface(root)
  assert.ok(surface)
  const ref = `babel:public-api-freeze:v1:${surface.digest}:${Buffer.from(JSON.stringify(Object.keys(surface.files)), 'utf8').toString('base64url')}`
  writeFileSync(join(root, 'src', 'value.mjs'), 'export const value = 1\nexport const doubled = 2\n')
  assert.match(
    publicApiPreservationViolation({ records: [{ kind: 'derived_acceptance', ref }], projectRoot: root }) ?? '',
    /public API surface changed/,
  )
})

test('an unreadable freeze record fails closed', t => {
  const root = surfaceFixture(t)
  for (const ref of [
    'babel:public-api-freeze:v2:not-a-payload',
    'babel:public-api-freeze:v2:',
    'babel:public-api-freeze:v1:broken',
  ]) {
    assert.equal(
      publicApiPreservationViolation({ records: [{ kind: 'derived_acceptance', ref }], projectRoot: root }),
      'public API preservation record is unreadable',
      ref,
    )
  }
})

test('unqualified and public API protections preserve the same behavioral remainder', () => {
  for (const clause of [
    'without changing the API.', 'without modifying the existing API.',
    'without changing the public API.', 'without changing the contract.',
    'without altering the API surface.', 'without any API changes.',
    'without breaking the API.', 'without breaking the public contract.',
  ]) {
    const task = 'Fix the parser ' + clause
    assert.deepEqual(splitPublicApiPreservationStatement(task), {
      behaviors: ['Fix the parser'], preservations: [clause],
    }, task)
    assert.equal(publicApiPreservationMode(task), clause.includes('breaking') ? 'compatible' : 'exact', task)
  }
  for (const clause of [
    'Preserve the API.', 'Preserve the public API.', 'Preserve its contract.',
    'Keep the existing API unchanged.', 'No changes to the API.',
    'Do not change the API.', 'The API must remain stable.',
  ]) {
    const task = 'Fix the parser. ' + clause
    assert.deepEqual(splitPublicApiPreservationStatement(task), {
      behaviors: ['Fix the parser.'], preservations: [clause],
    }, task)
    assert.equal(publicApiPreservationMode(task), 'exact', task)
  }
})

test('a change to API implementation details is not a request to freeze exports', () => {
  for (const task of [
    'Preserve the API key.', 'Preserve the API response format.', 'Update the API.',
    'Preserve the API documentation.', 'Preserve the order of contract terms.',
    'Do not change API tokens.', 'Without changing the API request body.',
  ]) assert.equal(splitPublicApiPreservationStatement(task), null, task)
})

test('frozen acceptance enforces a surface constraint even when it shares an object list with tests', t => {
  for (const task of [
    'Fix the rounding bug without changing the API.',
    'Fix the rounding bug. Preserve its public API.',
    'Fix the rounding bug without modifying any tests or the API.',
    'Fix the rounding bug without modifying the API or any tests.',
    'Fix the rounding bug. Do not change tests, package scripts, or public APIs.',
  ]) {
    const root = surfaceFixture(t)
    const contract = resolveLiveSessionAuthority({ mode: 'chat', task, projectRoot: root }).taskContract
    assert.ok(contract.acceptance.some(row => row.required && row.description.includes('Fix the rounding bug')), task)
    const input = { records: contract.provenance.records, projectRoot: root }
    writeFileSync(join(root, 'src', 'value.mjs'), 'export const value = 2\n')
    assert.equal(publicApiPreservationViolation(input), null, task)
    writeFileSync(join(root, 'src', 'value.mjs'), 'export const replacement = 2\n')
    assert.match(publicApiPreservationViolation(input) ?? '', /removed or renamed/, task)
  }
})

test('keep unsplit restrictions mandatory and only split owner prose at its original offset', () => {
  for (const clause of ['Do not edit the API or the tests.', 'Do not change tests or the API.']) {
    assert.equal(splitPublicApiPreservationStatement(clause), null, clause)
    assert.equal(publicApiPreservationMode('Keep public APIs compatible. ' + clause), 'exact', clause)
  }
  assert.deepEqual(
    splitPublicApiPreservationStatement('Replace “Preserve the API.” in the docs without modifying the public API.'),
    { behaviors: ['Replace “Preserve the API.” in the docs'], preservations: ['without modifying the public API.'] },
  )
})
