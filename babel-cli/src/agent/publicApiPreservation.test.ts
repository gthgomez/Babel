import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  computePublicApiSurface,
  dependencyVersionObserved,
  exportAdditionExpectation,
  exportSurfaceAdditionObserved,
  requestedDependencyVersion,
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
  assert.deepEqual(requestedExportAdditions('Add a doubled export.'), [], 'unlocated additions cannot be observed')
  assert.deepEqual(requestedExportAdditions('Fix ../outside.mjs so value is 2.'), [])
})

test('stated export expectations parse only from explicit behavior text', () => {
  const addition = { name: 'doubled', file: 'src/value.mjs' }
  assert.deepEqual(
    exportAdditionExpectation('Add a doubled export to src/value.mjs so doubled is 2.', addition),
    { kind: 'literal', value: 2 },
  )
  assert.deepEqual(
    exportAdditionExpectation('Add a doubled export to src/value.mjs. doubled equals value * 2.', addition),
    { kind: 'expression', source: 'value * 2' },
  )
  assert.equal(
    exportAdditionExpectation('Add a doubled export to src/value.mjs.', addition),
    null,
    'naming the addition states no behavior',
  )
  assert.equal(
    exportAdditionExpectation('Add a doubled export to src/value.mjs so tripled is 2.', addition),
    null,
    'expectations for other exports do not transfer',
  )
})

test('export-surface observation evaluates the stated expectation and intact preservation', (t) => {
  const root = surfaceFixture(t)
  const records = freezeRecords(root, 'compatible')
  const additions = [{ name: 'doubled', file: 'src/value.mjs' }]
  const literalText = 'Add a doubled export to src/value.mjs so doubled is 2.'
  const expressionText = 'Add a doubled export to src/value.mjs. doubled equals value * 2.'
  const observed = (text: string) => exportSurfaceAdditionObserved({
    records, projectRoot: root, additions, requestedExports: ['doubled'], text,
  })
  assert.equal(observed(literalText), false, 'missing addition is not observed')
  assert.equal(
    observed('Add a doubled export to src/value.mjs.'),
    false,
    'existence without a stated expectation is not observed',
  )

  writeFileSync(join(root, 'src', 'value.mjs'), 'export const value = 1\nexport const doubled = 999\n')
  assert.equal(observed(literalText), false, 'a wrong literal does not meet the stated value')

  writeFileSync(join(root, 'src', 'value.mjs'), 'export const value = 1\nexport const doubled = value * 999\n')
  assert.equal(observed(literalText), false, 'derived but wrong arithmetic does not meet the stated value')
  assert.equal(observed(expressionText), false, 'derived but wrong arithmetic does not meet the stated derivation')

  writeFileSync(join(root, 'src', 'value.mjs'), 'export const value = 1\nexport const doubled = value * 2\n')
  assert.equal(observed(literalText), true, 'the stated literal value is met')
  assert.equal(observed(expressionText), true, 'the stated derivation is met under every probe')

  writeFileSync(join(root, 'src', 'value.mjs'), 'export const value = 1\nexport const doubled = 2\n')
  assert.equal(observed(literalText), true, 'the evaluated value is 2 regardless of how it was written')
  assert.equal(observed(expressionText), false, 'a coincidental constant does not meet a stated derivation')

  writeFileSync(join(root, 'src', 'other.mjs'), 'export const doubled = value * 2\n')
  writeFileSync(join(root, 'src', 'value.mjs'), 'export const value = 1\n')
  assert.equal(observed(literalText), false, 'an addition in another file is not the stated addition')

  writeFileSync(join(root, 'src', 'value.mjs'), 'export const doubled = value * 2\n')
  assert.equal(observed(literalText), false, 'removing a frozen export breaks preservation')
})

test('stated dependency versions parse only with one located manifest', () => {
  assert.deepEqual(
    requestedDependencyVersion('Update the chalk dependency to ^5.3.0 per README.md. Only edit package.json.'),
    { file: 'package.json', name: 'chalk', version: '^5.3.0' },
  )
  assert.equal(requestedDependencyVersion('Update the chalk dependency to ^5.3.0.'), null,
    'an unlocated manifest cannot be observed')
  assert.equal(requestedDependencyVersion('Fix src/value.mjs so value is 2.'), null)
})

test('dependency observation evaluates the candidate manifest exactly', (t) => {
  const root = surfaceFixture(t)
  const goal = { file: 'package.json', name: 'chalk', version: '^5.3.0' }
  const observed = () => dependencyVersionObserved({ projectRoot: root, goal })
  assert.equal(observed(), false, 'missing manifest is not observed')

  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { chalk: '^5.9.9' } }))
  assert.equal(observed(), false, 'a green-version-range neighbor is not the stated version')

  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { chalk: '^5.3.0' } }))
  assert.equal(observed(), true, 'the exact stated range in dependencies is observed')

  writeFileSync(join(root, 'package.json'), JSON.stringify({
    dependencies: { chalk: '^5.3.0' }, devDependencies: { chalk: '^4.0.0' },
  }))
  assert.equal(observed(), false, 'a contradicting devDependencies entry fails closed')

  writeFileSync(join(root, 'package.json'), JSON.stringify({ devDependencies: { chalk: '^5.3.0' } }))
  assert.equal(observed(), true, 'the exact stated range in devDependencies is observed')

  writeFileSync(join(root, 'package.json'), '{not json')
  assert.equal(observed(), false, 'an unparsable manifest is not observed')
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
