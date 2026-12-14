import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createParityRuntime, parityOnUserTurn, parityRecordToolBatch } from './chatEngineParityBridge.js'
import { executeActionWithPolicy } from './toolExecutor.js'
import { createRunControl } from '../runtime/run-control.js'
import { assertEffectAllowed } from '../executor/modeController.js'
import { classifyToolEffect } from '../executor/contracts.js'
import { verifyExactOutputSchemaArtifacts as primary } from '../pipeline/exactOutputArtifacts.js'
import { verifyExactOutputSchemaArtifacts as compatibility } from '../pipeline/contractEnforcement.js'
import { classifyDoTask } from '../commands/workflowCommands.js'
import { classifyInteractiveTaskIntent } from '../interactive/parsers.js'
import { shouldAutoApplyPlan } from '../services/savedPlan.js'

test('repository and process words cannot stop the controller', () => {
  for (const content of ['ordinary observation', 'Documentation quotes CIRCUIT_BREAKER as an enum label.']) {
    const rt = createParityRuntime('observation-control')
    parityOnUserTurn(rt, { task: 'Inspect the document.', provider: 'mock', model: 'mock', projectRoot: tmpdir() })
    parityRecordToolBatch(rt, { at_turn: 1, currentResponseTurnId: rt.turnId,
      toolCalls: [{ id: 'read-1', type: 'function', function: { name: 'read_file', arguments: '{"path":"fixture.txt"}' } }],
      results: [{ tool_call_id: 'read-1', tool_name: 'read_file', exit_code: 0, content }] })
    assert.equal(rt.loop.terminal, false)
  }
})

test('repeated capability denials reach the same typed breaker without dispatch', async t => {
  const previous = process.env['BABEL_CIRCUIT_BREAKER_LIMIT']
  process.env['BABEL_CIRCUIT_BREAKER_LIMIT'] = '3'
  t.after(() => previous === undefined ? delete process.env['BABEL_CIRCUIT_BREAKER_LIMIT'] : process.env['BABEL_CIRCUIT_BREAKER_LIMIT'] = previous)
  const runControl = createRunControl({ runId: 'capability-repeat-control', turnId: 't1', generation: 1 })
  let physicalStarts = 0
  const context = { runControl, runId: runControl.owner.runId, agentId: 'fixture', projectRoot: tmpdir(), cwd: tmpdir(), babelRoot: tmpdir() }
  const deps = { mode: 'chat' as const, dirtyTree: true, executor: { mapAction: () => [], async execute(): Promise<never> { physicalStarts++; throw Error('Unexpected execution') } } }
  const action = { type: 'write_file' as const, path: 'fixture.txt', content: 'x' }
  for (let i = 0; i < 3; i++) assert.equal((await executeActionWithPolicy(action, 'workspace_write', context, deps)).policyBlocked, true)
  const stopped = await executeActionWithPolicy(action, 'workspace_write', context, deps)
  assert.equal(stopped.terminal, true)
  assert.equal(stopped.stopRequest?.kind, 'blocked')
  assert.equal(runControl.stop()?.reasonCode, 'permission_denied')
  assert.equal(physicalStarts, 0)
})

test('Plan accepts both directory read names and still refuses writes', () => {
  for (const name of ['list_dir', 'directory_list', 'file_read']) {
    assert.equal(classifyToolEffect(name), 'read_only')
    assert.doesNotThrow(() => assertEffectAllowed('plan', name))
  }
  assert.throws(() => assertEffectAllowed('plan', 'file_write'))
  assert.equal(classifyToolEffect('unknown_external'), 'external_side_effect')
})

test('artifact validation cannot lose known postconditions through indentation or an unsupported period', t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-artifact-control-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'logs'))
  writeFileSync(join(root, 'logs/2025-08-12_app.log'), '[ERROR] one\n')
  const task = 'Log files stored in logs. Files use YYYY-MM-DD_<source>.log.\nWrite summary.csv with exact header and counts.\nperiod,severity,count\n  today,ERROR,<count>\nThe current date is 2025-08-12.'
  assert.equal(primary, compatibility)
  writeFileSync(join(root, 'summary.csv'), 'incorrect_header')
  assert.match(primary(task, root)!, /header/)
  writeFileSync(join(root, 'summary.csv'), 'period,severity,count\ntoday,ERROR,1')
  assert.equal(primary(task, root), null)
  const mixed = task + '\nyesterday,ERROR,<count>'
  writeFileSync(join(root, 'summary.csv'), 'period,severity,count\ntoday,ERROR,9\nyesterday,ERROR,0')
  assert.match(primary(mixed, root)!, /incorrect log-derived counts/)
})

test('UI routing and automatic plan application preserve explanatory and no-edit intent', () => {
  for (const task of ['Explain the parser.', 'Explain the parser. Do not edit.', 'Do not modify the file. Explain the parser.']) {
    assert.equal(classifyDoTask(task), 'ask', task)
    assert.equal(classifyInteractiveTaskIntent(task), 'ask', task)
    assert.equal(shouldAutoApplyPlan(task, true), false, task)
  }
  assert.equal(classifyDoTask('Fix the parser.'), 'fix')
  assert.equal(shouldAutoApplyPlan('Fix the parser.', true), true)
})
