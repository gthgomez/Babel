import assert from 'node:assert/strict'
import test from 'node:test'
import { fixture, runCase } from './pointCompletion.cases.js'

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

test('a uniquely identified existing test and a proved relation support an implicit destination', async () => {
  const spec = fixture('L04-compatible')
  spec.task = 'Add a doubled export. Preserve value and run the current test.'
  const result = await runCase(spec)
  assert.equal(result.oracle.status, 'pass')
  assert.equal(result.terminal.outcome, 'VERIFIED_COMPLETE')
  assert.equal(result.durable_allowed, true)
  assert.equal(result.terminal.toolCalls.filter((row: { tool: string }) => row.tool === 'run_command').length, 1)
})
