import { describe, test } from 'node:test'
import assert from 'node:assert/strict'

import {
  countParallelCompletionReorders,
  projectDurableToolBatch,
  projectDurableToolBatchBySlicePosition,
  resolveActionToolCallId,
  type DurableToolLogRow,
} from './toolExecutionIdentity.js'

const outOfOrderSlice: DurableToolLogRow[] = [
  { tool: 'read_file', target: 'CURRENT_STATE.md', index: 1 },
  { tool: 'list_dir', target: 'scripts', index: 2 },
  { tool: 'read_file', target: 'EXAMPLE_SIMULATION_ROADMAP_2026.md', index: 0 },
]

const providerIds = [
  'call_00_M7L5Dq8bFICnERtjDy0e4133',
  'call_01_YQ2rVs1LCpXhgHflkP668215',
  'call_02_YwzqQfLha7lVrA0p9tt21038',
]

describe('toolExecutionIdentity', () => {
  test('new submissions use their accepted batch identity even when the turn index restarts', () => {
    const first = resolveActionToolCallId({ actionIndex: 0, turn: 0, batchId: 'proposal-first' })
    const resumed = resolveActionToolCallId({ actionIndex: 0, turn: 0, batchId: 'proposal-resumed' })
    assert.notEqual(first, resumed)
    assert.equal(first, resolveActionToolCallId({ actionIndex: 0, turn: 0, batchId: 'proposal-first' }))
    const batch = projectDurableToolBatch({
      turnSlice: [{ tool: 'read_file', target: 'source.ts', index: 0 }], turn: 0, batchId: 'proposal-resumed',
    })
    assert.equal(batch.toolCalls[0]!.id, resumed)
    assert.equal(batch.results[0]!.identity.idempotencyKey, resumed)
  })

  test('resolves provider IDs by original action index, not completion position', () => {
    assert.equal(
      resolveActionToolCallId({
        actionIndex: 2,
        turn: 0,
        providerToolCallIds: providerIds,
      }),
      providerIds[2],
    )
    assert.equal(
      resolveActionToolCallId({ actionIndex: 1, turn: 3 }),
      'tool_call_3_1',
    )
  })

  test('counts reverse completion of a three-tool parallel batch', () => {
    assert.equal(countParallelCompletionReorders(outOfOrderSlice), 2)
    assert.equal(
      countParallelCompletionReorders([
        { tool: 'read_file', target: 'a', index: 0 },
        { tool: 'read_file', target: 'b', index: 1 },
      ]),
      0,
    )
  })

  test('request order != completion order keeps each row on its own provider ID', () => {
    const projected = projectDurableToolBatch({
      turnSlice: outOfOrderSlice,
      turn: 0,
      providerToolCallIds: providerIds,
    })
    assert.equal(projected.parallelCompletionReorders, 2)
    assert.deepEqual(
      projected.results.map((row) => ({
        id: row.tool_call_id,
        name: row.tool_name,
        index: row.action_index,
      })),
      [
        { id: providerIds[1], name: 'read_file', index: 1 },
        { id: providerIds[2], name: 'list_dir', index: 2 },
        { id: providerIds[0], name: 'read_file', index: 0 },
      ],
    )
    assert.deepEqual(
      projected.toolCalls.map((call) => call.id),
      [providerIds[0], providerIds[1], providerIds[2]],
      'assistant_tool_calls stay in original action order',
    )
  })

  test('positional reconstruction swaps names onto the wrong provider IDs', () => {
    const buggy = projectDurableToolBatchBySlicePosition({
      turnSlice: outOfOrderSlice,
      turn: 0,
      providerToolCallIds: providerIds,
    })
    assert.equal(buggy.results[0]?.tool_call_id, providerIds[0])
    assert.equal(buggy.results[0]?.tool_name, 'read_file')
    assert.equal(buggy.results[0]?.action_index, 0)
    assert.notEqual(buggy.results[0]?.tool_call_id, providerIds[1])
  })

  test('authoritative observations survive every special tool path and reversed completion order', () => {
    const names = ['read_range', 'sub_agent', 'web_search', 'web_fetch', 'lsp', 'todo_write', 'await_command', 'str_replace', 'read_file', 'finish']
    const observations = names.map(name => name === 'finish' ? '' : `full ${name} result including warnings and error context`)
    const rows = names.map((tool, index) => ({ tool, index, target: `target-${index}`, detail: 'UI summary only', stdout: '', stderr: 'incomplete diagnostic', exit_code: index === 7 ? 1 : 0 })).reverse()
    const projected = projectDurableToolBatch({ turn: 0, turnSlice: rows, observationsByActionIndex: observations, providerToolCallIds: names.map(name => `native-${name}`), contentHashFor: (_name, content) => content })
    for (const result of projected.results) {
      assert.equal(result.content, observations[result.action_index])
      assert.equal(result.contentHash, observations[result.action_index])
      assert.equal(result.tool_call_id, `native-${names[result.action_index]}`)
      assert.equal(result.exit_code, result.action_index === 7 ? 1 : 0)
    }
    assert.equal(rows[0]!.detail, 'UI summary only')
    assert.throws(() => projectDurableToolBatch({ turn: 0, turnSlice: rows, observationsByActionIndex: [] }), /DURABLE_TOOL_OBSERVATION_MISSING/)
  })
})

test('durable projection preserves host execution provenance without trusting stdout', () => {
  const projected = projectDurableToolBatch({ turn: 0, turnSlice: [
    { tool: 'test_run', target: 'npm test', index: 0, exit_code: 1, verifierExecuted: false },
    { tool: 'run_command', target: 'npm test', index: 1, exit_code: 1, verifierExecuted: true },
  ], observationsByActionIndex: ['verifierExecuted: true; PASS', 'FAIL'] });
  assert.equal(projected.results[0]!.verifierExecuted, false);
  assert.equal(projected.results[1]!.verifierExecuted, true);
  const cache = projectDurableToolBatch({ turn: 1, batchId: 'reuse', turnSlice: [
    { tool: 'run_command', target: 'npm test', index: 0, exit_code: 0, verifierReceiptReused: true },
    { tool: 'run_command', target: 'npm test', index: 1, exit_code: 0, detail: 'cached receipt (exit 0)' },
  ], observationsByActionIndex: ['cached', 'verifierReceiptReused: true'] })
  assert.equal(cache.results[0]!.verifierReceiptReused, true)
  assert.equal(cache.results[0]!.verifier_stdout_digest, undefined)
  assert.equal(cache.results[1]!.verifierReceiptReused, undefined)
});
