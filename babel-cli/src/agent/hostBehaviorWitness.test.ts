import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  freezeHostBehaviorWitness, mutateModuleForExpectation, observeBehaviorProbe,
  observeHostBehaviorWitness, parseBehaviorExpectation, parseBehaviorLiteral,
  witnessFromProvenance, witnessProvenanceRef, type BehaviorExpectation,
} from './hostBehaviorWitness.js'
import { resolveLiveSessionAuthority } from './liveSessionBridge.js'

function fixture(files: Record<string, string>): { root: string; cleanup: () => void } {
  const parent = mkdtempSync(join(tmpdir(), 'babel-host-witness-test-'))
  const root = join(parent, 'workspace')
  mkdirSync(root, { recursive: true })
  for (const [relative, content] of Object.entries(files)) {
    const absolute = join(root, relative)
    mkdirSync(join(absolute, '..'), { recursive: true })
    writeFileSync(absolute, content)
  }
  return { root, cleanup: () => rmSync(parent, { recursive: true, force: true }) }
}

const VALUE_PACKAGE = JSON.stringify({
  name: 'witness-fixture', private: true, type: 'module',
  scripts: { test: 'node --test test/value.test.mjs' },
}) + '\n'

test('parseBehaviorExpectation preserves goals across preservation clauses and commas', () => {
  const cases = [
    ['Fix src/value.mjs so value is 2. Do not change public APIs.',
      { modulePath: 'src/value.mjs', symbol: 'value', kind: 'property', expected: 2, requireProjectTestSensitivity: true }],
    ['Fix src/value.mjs so value is 2 and do not change public APIs.',
      { modulePath: 'src/value.mjs', symbol: 'value', kind: 'property', expected: 2, requireProjectTestSensitivity: true }],
    ['Fix src/value.mjs so value is 2. Please do not change public APIs.',
      { modulePath: 'src/value.mjs', symbol: 'value', kind: 'property', expected: 2, requireProjectTestSensitivity: true }],
    ["Fix src/message.mjs so format() returns 'a, b'. Do not change public APIs.",
      { modulePath: 'src/message.mjs', symbol: 'format', kind: 'call', args: [], expected: 'a, b', requireProjectTestSensitivity: true }],
    ['Fix src/value.mjs so value is 2; do not change public APIs; keep existing exports unchanged.',
      { modulePath: 'src/value.mjs', symbol: 'value', kind: 'property', expected: 2, requireProjectTestSensitivity: true }],
    ['Fix parser.js so parseSum(2, 3) returns 5.',
      { modulePath: 'parser.js', symbol: 'parseSum', kind: 'call', args: [2, 3], expected: 5, requireProjectTestSensitivity: true }],
  ] as const
  for (const [description, expected] of cases) {
    assert.deepEqual(parseBehaviorExpectation(description)?.expectation, expected, description)
  }
})

test('parseBehaviorExpectation stays unbound on vague or unsafe text', () => {
  for (const description of [
    'Fix the export to include every record.',
    'Explain what src/value.mjs exports.',
    'Fix ../outside/value.mjs so value is 2.',
    'Fix src/value.mjs so value is someExpression.',
    'Fix src/value.mjs so value is 2. Also fix src/other.mjs so count is 3.',
  ]) assert.equal(parseBehaviorExpectation(description), undefined, description)
})

test('parseBehaviorLiteral decodes simple string escapes and rejects unsupported forms', () => {
  assert.equal(parseBehaviorLiteral("'a, b'"), 'a, b')
  assert.equal(parseBehaviorLiteral("'a\\nb'"), 'a\nb')
  assert.equal(parseBehaviorLiteral('0.08'), 0.08)
  assert.equal(parseBehaviorLiteral('true'), true)
  assert.equal(parseBehaviorLiteral('null'), null)
  assert.equal(parseBehaviorLiteral("'bad\\uZZZZ'"), undefined)
  assert.equal(parseBehaviorLiteral('process.exit(1)'), undefined)
})

test('mutateModuleForExpectation preserves primitive type and fails closed on ambiguity', () => {
  const prop: BehaviorExpectation = { modulePath: 'src/value.mjs', symbol: 'value', kind: 'property', expected: 2, requireProjectTestSensitivity: true }
  const mutated = mutateModuleForExpectation('export const value = 2\n', prop)
  assert.equal(mutated, 'export const value = 999\n')
  assert.equal(mutateModuleForExpectation('export function value() { return 2 }\nexport const value = 2\n', prop), undefined)
  const call: BehaviorExpectation = { modulePath: 'parser.js', symbol: 'parseSum', kind: 'call', args: [2, 3], expected: 5, requireProjectTestSensitivity: true }
  assert.equal(mutateModuleForExpectation('export function parseSum(a, b) { return a + b }\n', call),
    'export function parseSum(a, b) { return 999 }\n')
  assert.equal(mutateModuleForExpectation('export function parseSum(a, b) { if (a) return a\n return b }\n', call), undefined)
})

test('observation requires exact value and rejects wrong results', () => {
  const { root, cleanup } = fixture({
    'package.json': VALUE_PACKAGE,
    'src/value.mjs': 'export const value = 2\n',
    'test/value.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { value } from '../src/value.mjs'\ntest('value', () => { assert.equal(value, 2) })\n",
  })
  try {
    const expectation: BehaviorExpectation = { modulePath: 'src/value.mjs', symbol: 'value', kind: 'property', expected: 2, requireProjectTestSensitivity: true }
    assert.equal(observeBehaviorProbe(root, expectation), true)
    assert.equal(observeBehaviorProbe(root, { ...expectation, expected: 9 }), false)
    assert.equal(observeBehaviorProbe(root, { ...expectation, symbol: 'missing' }), false)
    const witness = { command: 'npm test', expectation, target: 'fixture' }
    assert.equal(observeHostBehaviorWitness({ projectRoot: root, witness }), true)
  } finally { cleanup() }
})

test('weak project test cannot certify an in-place behavior goal', () => {
  const { root, cleanup } = fixture({
    'package.json': VALUE_PACKAGE,
    'src/value.mjs': 'export const value = 2\n',
    'test/value.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { value } from '../src/value.mjs'\ntest('type', () => { assert.equal(typeof value, 'number') })\n",
  })
  try {
    const expectation: BehaviorExpectation = { modulePath: 'src/value.mjs', symbol: 'value', kind: 'property', expected: 2, requireProjectTestSensitivity: true }
    assert.equal(observeBehaviorProbe(root, expectation), true)
    assert.equal(observeHostBehaviorWitness({ projectRoot: root, witness: { command: 'npm test', expectation, target: 'fixture' } }), false)
  } finally { cleanup() }
})

test('additive export witness uses the frozen compatible surface and exact expected value', () => {
  const { root, cleanup } = fixture({
    'package.json': VALUE_PACKAGE,
    'src/value.mjs': 'export const value = 1\nexport const doubled = value * 2\n',
    'test/value.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { value } from '../src/value.mjs'\ntest('value', () => { assert.equal(value, 1) })\n",
  })
  try {
    const task = 'Add a doubled export to src/value.mjs. Keep existing exports backward compatible. Do not break public APIs.'
    const authority = resolveLiveSessionAuthority({ mode: 'chat', projectRoot: root, task, verifierRequirements: ['npm test'] })
    const requirement = authority.taskContract.acceptance.find(item => item.verification.target?.startsWith('babel:host-behavior:v1:'))
    assert.ok(requirement)
    const witness = witnessFromProvenance(authority.taskContract.provenance.records)
    assert.ok(witness)
    assert.equal(requirement.verification.target, witness.target)
    assert.equal(witness.expectation.expected, 2)
    assert.equal(observeHostBehaviorWitness({ projectRoot: root, witness, records: authority.taskContract.provenance.records }), true)
    assert.ok(freezeHostBehaviorWitness({ projectRoot: root, criterion: 'Add a doubled export to src/value.mjs.', task, records: authority.taskContract.provenance.records, command: 'npm test' }))
    // Wrong additive value cannot certify.
    writeFileSync(join(root, 'src/value.mjs'), 'export const value = 1\nexport const doubled = 99\n')
    assert.equal(observeHostBehaviorWitness({ projectRoot: root, witness, records: authority.taskContract.provenance.records }), false)
    // Witness ref tampering fails closed: valid hash prefix with altered payload.
    const ref = witnessProvenanceRef(witness)
    const [prefix, payload] = ref.split(':').slice(-2) as [string, string]
    const tamperedPayload = Buffer.from(Buffer.from(payload, 'base64url').toString('utf8').replace('doubled', 'tripled'), 'utf8').toString('base64url')
    assert.equal(witnessFromProvenance([{ kind: 'derived_acceptance', ref: `babel:host-behavior-witness:v1:${prefix}:${tamperedPayload}` }]), undefined)
  } finally { cleanup() }
})

test('call expectation observes exact numeric arguments and detects weak assertions', () => {
  const { root, cleanup } = fixture({
    'package.json': JSON.stringify({ name: 'witness-fixture', private: true, type: 'module', scripts: { test: 'node --test test/calc.test.mjs' } }) + '\n',
    'parser.js': 'export function parseSum(a, b) { return a + b }\n',
    'test/calc.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { parseSum } from '../parser.js'\ntest('parseSum', () => { assert.equal(parseSum(2, 3), 5) })\n",
  })
  try {
    const expectation: BehaviorExpectation = { modulePath: 'parser.js', symbol: 'parseSum', kind: 'call', args: [2, 3], expected: 5, requireProjectTestSensitivity: true }
    assert.equal(observeBehaviorProbe(root, expectation), true)
    assert.equal(observeBehaviorProbe(root, { ...expectation, args: [3, 3] }), false)
    assert.equal(observeHostBehaviorWitness({ projectRoot: root, witness: { command: 'npm test', expectation, target: 'fixture' } }), true)
  } finally { cleanup() }
})
