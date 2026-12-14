import assert from 'node:assert/strict'
import test from 'node:test'
import { exportToolCallsWithTurns } from './chatEngineObservability.js'
import { enrichToolCallLog, exportEnrichedToolCallLog } from './toolCallExport.js'
import { extractToolEnvBlockedSignal } from './implementorPolicy.js'

test('tool exports preserve exact process origin without manufacturing missing evidence', () => {
  const base = { tool: 'test_run', target: 'pytest', error: 'spawn pytest ENOENT', exit_code: 1, index: 0 }
  for (const exportLog of [exportToolCallsWithTurns, enrichToolCallLog, exportEnrichedToolCallLog]) {
    for (const [flags, blocked] of [
      [{ processExecuted: false, processCompleted: false }, true],
      [{ processExecuted: true, processCompleted: true }, false],
      [{ processExecuted: false, processUnsettled: true as const }, false],
      [{}, false],
    ] as const) {
      const result = exportLog([{ ...base, ...flags }], new Map([[0, 2]]))[0]!
      for (const field of ['processExecuted', 'processCompleted', 'processUnsettled'] as const) {
        assert.equal(Object.hasOwn(result, field), Object.hasOwn(flags, field))
        if (field in flags) assert.equal(result[field], flags[field as keyof typeof flags])
      }
      assert.equal(extractToolEnvBlockedSignal(result) !== null, blocked)
    }
  }
})
