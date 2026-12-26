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
