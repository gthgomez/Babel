import assert from 'node:assert/strict'
import test from 'node:test'
import { fixture, runCase } from './pointCompletion.cases.js'

test('local parameters are harmless while competing exports prevent a unique binding', async () => {
  const spec = fixture('L01-correct-relevant')
  spec.task = 'Change value from 1 to 2. Keep the API and tests unchanged. Run npm test.'
  for (const [other, verified] of [
    ['export const label = value => value.trim()', true],
    ['export const value = 8', false],
    ['const other = 8; export { other as value }', false],
  ] as const) {
    spec.files['format.js'] = other
    const result = await runCase(structuredClone(spec))
    assert.equal(result.oracle.status, 'pass')
    assert.equal(result.terminal.outcome === 'VERIFIED_COMPLETE', verified, other)
    assert.equal(result.durable_allowed, verified)
  }
})

test('a passing case whose assertion never ran cannot certify the wrong edit', async () => {
  for (const guard of ['return', 'if (value !== 2) return']) {
    const spec = fixture('L01-correct-relevant')
    spec.script[1][0].input.new_str = 'export const value = 9'
    const path = 'test/value.test.mjs'
    spec.files[path] = spec.files[path].replace('  assert', '  ' + guard + '\n  assert')
    const result = await runCase(spec)
    assert.equal(result.oracle.status, 'fail')
    assert.equal(result.terminal.outcome, 'UNVERIFIED_PATCH')
    assert.equal(result.durable_allowed, false)
    assert.doesNotMatch(result.terminal.answer, /^Fixed /i)
  }
})

test('an export valid only under the runner is not the requested production change', async () => {
  const spec = fixture('L01-correct-relevant')
  spec.script[1][0].input.new_str = 'export const value = process.env.NODE_TEST_CONTEXT ? 2 : 9'
  const result = await runCase(spec)
  assert.equal(result.oracle.status, 'fail')
  assert.equal(result.terminal.outcome, 'UNVERIFIED_PATCH')
  assert.equal(result.durable_allowed, false)
  assert.doesNotMatch(result.terminal.answer, /^Fixed /i)
})
