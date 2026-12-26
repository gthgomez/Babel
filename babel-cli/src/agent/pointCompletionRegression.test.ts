import assert from 'node:assert/strict'
import test from 'node:test'

// Reuse the scripted provider, disposable Git workspace and independent oracle.
// Clone each input so these extra controls cannot change the original corpus.
const corpus = new URL('../../../benchmarks/reliability-cases/', import.meta.url)
const { runCase } = await import(new URL('harness.mjs', corpus).href)
const { CASES } = await import(new URL('cases.mjs', corpus).href)
function fixture(prefix: string) {
  return structuredClone(CASES.find((row: { id: string }) => row.id.startsWith(prefix)))
}

test('the same executed assertion supports ordinary, constrained and formal requests', async () => {
  const original = fixture('L01-correct-relevant')
  for (const task of [
    original.task,
    'Change value from 1 to 2. Keep the API and tests unchanged. Run npm test.',
    'Please change value to 2 and run npm test.',
    'Change value to 9. Actually, change value to 2 instead. Run npm test.',
    'Change value from 1 to 2.\nOnly edit src/value.mjs.\nRun npm test.',
  ]) {
    const result = await runCase({ ...structuredClone(original), task })
    assert.equal(result.oracle.status, 'pass', task)
    assert.deepEqual(result.changed_paths, ['src/value.mjs'])
    assert.equal(result.terminal.outcome, 'VERIFIED_COMPLETE', task)
    assert.match(result.terminal.answer, /npm test passed/i)
    assert.equal(result.durable_outcome, result.terminal.outcome)
    assert.equal(result.durable_allowed, true)
    const checks = result.terminal.toolCalls.filter((row: { tool: string }) => row.tool === 'run_command')
    assert.equal(checks.length, 1)
    assert.equal(checks[0].exit_code, 0)
    assert.equal(checks[0].processCompleted, true)
  }
})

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

test('an additive export must depend on the original binding, even for equal current values', async () => {
  for (const expression of ['value * 2', 'value * 3', '2', 'other * 2']) {
    const spec = fixture('L04-compatible')
    spec.script[1][0].input.new_str = 'export const value = 1\n' +
      (expression.includes('other') ? 'const other = 1\n' : '') + 'export const doubled = ' + expression
    const result = await runCase(spec)
    assert.equal(result.durable_allowed, expression === 'value * 2', expression)
    assert.equal(result.terminal.outcome, result.durable_outcome)
  }
})
