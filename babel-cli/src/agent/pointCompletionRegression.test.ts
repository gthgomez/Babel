import assert from 'node:assert/strict'
import test from 'node:test'
import { fixture, runCase } from './pointCompletion.cases.js'

test('the same executed assertion supports ordinary, constrained and formal requests', async () => {
  const original = fixture('L01-correct-relevant')
  for (const task of [
    original.task,
    'Now fix src/value.mjs so value is 2 and run npm test.',
    'Value should be 2 in src/value.mjs please. Run npm test.',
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

test('a default npm suite can prove an unqualified change to the unique export', async () => {
  const spec = fixture('L01-correct-relevant')
  spec.task = 'Change value from 1 to 2. Keep the API and tests unchanged. Run npm test.'
  spec.files['package.json'] = JSON.stringify({ name: 'sample', type: 'module', scripts: { test: 'node --test' } })
  const result = await runCase(spec)
  assert.equal(result.oracle.status, 'pass')
  assert.deepEqual(result.changed_paths, ['src/value.mjs'])
  const checks = result.terminal.toolCalls.filter((row: { tool: string }) => row.tool === 'run_command')
  assert.equal(checks.length, 1)
  assert.equal(checks[0].exit_code, 0)
  assert.equal(checks[0].processCompleted, true)
  assert.equal(result.terminal.outcome, 'VERIFIED_COMPLETE')
  assert.match(result.terminal.answer, /npm test passed/i)
  assert.equal(result.durable_outcome, result.terminal.outcome)
  assert.equal(result.durable_allowed, true)
})
