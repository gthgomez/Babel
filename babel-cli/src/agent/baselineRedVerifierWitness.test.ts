import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import {
  BASELINE_RED_VERIFIER_TARGET_PREFIX,
  observeBaselineRedVerifier,
} from './baselineRedVerifierWitness.js'
import { resolveLiveSessionAuthority } from './liveSessionBridge.js'

function fixture(t: TestContext, testBody: string) {
  const root = mkdtempSync(join(tmpdir(), 'babel-baseline-red-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'baseline-red-fixture', private: true, type: 'module',
    scripts: { test: 'node --test test/value.test.mjs' },
  }) + '\n')
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, 'test'), { recursive: true })
  writeFileSync(join(root, 'src/value.mjs'), 'export const value = 1\n')
  writeFileSync(join(root, 'test/value.test.mjs'), testBody)
  return root
}

const RED_TEST = [
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { value } from '../src/value.mjs'",
  "test('value', () => assert.equal(value, 2))",
  '',
].join('\n')
const GREEN_TEST = RED_TEST.replace('assert.equal(value, 2)', 'assert.equal(typeof value, "number")')

test('baseline probe discriminates a red demanded verifier from an already-green weak check', t => {
  const red = fixture(t, RED_TEST)
  const witness = observeBaselineRedVerifier(red, 'npm test')
  assert.ok(witness?.target.startsWith(BASELINE_RED_VERIFIER_TARGET_PREFIX))

  const green = fixture(t, GREEN_TEST)
  assert.equal(observeBaselineRedVerifier(green, 'npm test'), null)
})

test('baseline probe runs in an isolated snapshot with no workspace side effects', t => {
  const root = fixture(t, [
    "import test from 'node:test'",
    "import { writeFileSync } from 'node:fs'",
    "writeFileSync('marker.txt', 'touched')",
    "test('red', () => { throw new Error('baseline red') })",
    '',
  ].join('\n'))
  const witness = observeBaselineRedVerifier(root, 'npm test')
  assert.ok(witness)
  let marker: string | null = null
  try { marker = readFileSync(join(root, 'marker.txt'), 'utf8') } catch { marker = null }
  assert.equal(marker, null, 'live workspace must not be touched by the baseline probe')
})

test('bare fix with a demanded baseline-red verifier binds, prohibited verifier does not', t => {
  const root = fixture(t, RED_TEST)
  const task = 'Fix src/value.mjs. Only edit src/value.mjs. Run npm test before completing.'
  const contract = resolveLiveSessionAuthority({
    mode: 'chat', task, projectRoot: root, projectTestCommands: ['npm test'],
  }).taskContract
  const goal = contract.acceptance.find(item => item.description.startsWith('Fix src/value.mjs'))
  assert.ok(goal?.verification.target?.startsWith(BASELINE_RED_VERIFIER_TARGET_PREFIX))

  const prohibited = resolveLiveSessionAuthority({
    mode: 'chat', task: 'Fix src/value.mjs. Do not run npm.', projectRoot: root,
    projectTestCommands: ['npm test'],
  }).taskContract
  assert.equal(prohibited.acceptance[0]?.verification.target, undefined)
  assert.deepEqual(prohibited.verifier_requirements, [])
})
