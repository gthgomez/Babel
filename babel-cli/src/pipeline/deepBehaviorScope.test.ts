import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runDeepCheck } from '../testinfra/deep-verifier.js'
import { assessPipelineVerification, taskOnlyRequiresCommands } from './finalCompletion.js'
import { executeExecutorTool, buildExecutorToolCallEntry } from './executorToolDispatch.js'
import { parseProcessObservationRequest } from '../utils/processObservationRequest.js'

test('Deep retains broad behavioral goals when explicit test requirements follow', () => {
  assert.equal(taskOnlyRequiresCommands('Requirements:\n- npm test must pass.', ['npm test']), true)
  for (const task of [
    'Fix addition for all numbers.\nRequirements:\n- npm test must pass.',
    'Add team exports.\nRequirements:\n- npm test must pass.',
    'Fix the bug and run npm test.',
    'Run npm test. Then implement missing permissions.',
  ]) assert.equal(taskOnlyRequiresCommands(task, ['npm test']), false, task)
})

test('whole process observation requests retain exact argv and every independent goal', () => {
  for (const request of ['Run npm test.', 'Run `npm test` and report whether it passes.',
    'Execute npm test then show its output.', 'Run npm test without modifying any files.',
    'Run npm test. Do not modify files.',
    'Run npm test in this folder. Report the result. Keep all project files unchanged.']) {
    assert.equal(taskOnlyRequiresCommands(request, ['npm test']), true, request)
    assert.equal(taskOnlyRequiresCommands(request, ['npm run other']), false, request)
  }
  for (const request of ['Run npm test if approved.', 'Run `npm test` and report whether it passes or change the implementation.',
    'Run npm test. Verify all documented behavior. Do not modify files.',
    'Run npm test and prove the API is correct.', 'Run npm test and save its output to report.txt.',
    'Explain how to run npm test.', 'Do not run npm test.',
    'Run npm test.\nRequirements:\n- The parser must reject malformed input.'])
    assert.equal(taskOnlyRequiresCommands(request, ['npm test']), false, request)
  assert.deepEqual(parseProcessObservationRequest('Run `node --test "a and report.test.mjs"` and report its status'),
    ['node', '--test', 'a and report.test.mjs'])
  assert.equal(parseProcessObservationRequest('Run `npm test` and report its status to results.txt'), null)
})

test('a green zero-only Deep suite does not verify a constant-zero addition', async t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-deep-behavior-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'math.cjs'), 'exports.add = () => 0\n')
  writeFileSync(join(root, 'math.test.cjs'), `const test = require('node:test')
const assert = require('node:assert/strict')
const { add } = require('./math.cjs')
test('zero', () => assert.equal(add(0, 0), 0))
`)
  const receipt = await runDeepCheck(root, 'node --test')
  const compare = (task: string) => assessPipelineVerification({ task, mode: 'deep', status: 'COMPLETE',
    runDir: root, projectRoot: root, toolCallLog: [receipt] }).finalCompletion
  const wrong = compare('Fix addition so it adds any two numbers.\nRequirements:\n- node --test must pass.')
  assert.equal(wrong.finalRevision.status, 'verified', 'the actual check result remains a current fact')
  assert.equal(wrong.decision?.finalOutcome, 'UNVERIFIED_PATCH')
  assert.equal(wrong.decision?.delivery?.behavior_verified, false)
  const commandOnly = compare('Requirements:\n- node --test must pass.')
  assert.equal(commandOnly.decision?.finalOutcome, 'VERIFIED_COMPLETE', 'a real passing check can fulfill its exact request')
  assert.equal(commandOnly.decision?.delivery?.behavior_verified, true)
})

test('Deep review readiness uses real committed changes and rejects no-op or unproven write results', async t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-deep-review-'))
  const previous = { ...process.env }
  t.after(() => { process.env = previous; rmSync(root, { recursive: true, force: true }) })
  process.env['BABEL_EXECUTION_PROFILE'] = 'host_native'
  process.env['BABEL_PROJECT_ROOT'] = root
  process.env['BABEL_DRY_RUN'] = 'false'
  writeFileSync(join(root, 'math.cjs'), 'exports.add = () => 0\n')
  const request = { tool: 'file_write' as const, path: 'math.cjs', content: 'exports.add = (a, b) => a + b\n' }
  const context = { agentId: 'fixture', runId: 'deep-review', babelRoot: root, projectRoot: root }
  const changed = buildExecutorToolCallEntry({ step: 1, req: request,
    toolResult: await executeExecutorTool(request, context) })
  assert.equal(changed.exit_code, 0, changed.stderr)
  assert.equal(changed.effect_status, 'confirmed_change')
  const assess = (row: typeof changed) => assessPipelineVerification({ task: 'Fix addition for all numbers.',
    runDir: root, mode: 'deep', status: 'COMPLETE', projectRoot: root, toolCallLog: [row] }).finalCompletion
  const result = assess(changed)
  assert.equal(result.decision?.finalOutcome, 'UNVERIFIED_PATCH')
  assert.equal(result.decision?.delivery?.ready_for_review, true)
  assert.equal(result.decision?.delivery?.behavior_verified, false)
  const noChange = buildExecutorToolCallEntry({ step: 2, req: request,
    toolResult: await executeExecutorTool(request, context) })
  assert.equal(noChange.effect_status, 'confirmed_no_change')
  assert.equal(assess(noChange).decision?.delivery?.ready_for_review, false)
  const unproven = buildExecutorToolCallEntry({ step: 3, req: request,
    toolResult: { exit_code: 0, stdout: 'wrote it', stderr: '' } })
  assert.equal(unproven.effect_status, undefined)
  assert.equal(assess(unproven).decision?.delivery?.ready_for_review, false)
})

test('a settled red check permits repair and green proof; an unsettled operation prevents completion', async t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-deep-red-green-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const code = "const test=require('node:test'); const assert=require('node:assert/strict'); test('value',()=>assert.equal(require('./value.cjs'),7))\n"
  writeFileSync(join(root, 'value.test.cjs'), code)
  writeFileSync(join(root, 'value.cjs'), 'module.exports=0\n')
  const red = await runDeepCheck(root, 'node --test', 1, 1)
  assert.equal(red.processCompleted, true)
  assert.equal(red.effect_status, 'confirmed_no_change')
  writeFileSync(join(root, 'value.cjs'), 'module.exports=7\n')
  const green = await runDeepCheck(root, 'node --test', 2)
  const input = { task: 'Requirements:\n- node --test must pass.', mode: 'deep', status: 'COMPLETE',
    runDir: root, projectRoot: root, toolCallLog: [red, green] } as const
  const repaired = assessPipelineVerification({ ...input, toolCallLog: [...input.toolCallLog] }).finalCompletion
  assert.equal(repaired.decision?.finalOutcome, 'VERIFIED_COMPLETE')
  assert.equal(repaired.decision?.delivery?.behavior_verified, true)
  const unsettled = { ...red, effect_status: 'indeterminate' as const, processCompleted: false, retry_forbidden: true }
  const unknown = assessPipelineVerification({ ...input, toolCallLog: [unsettled, green] }).finalCompletion
  assert.equal(unknown.decision?.finalOutcome, 'UNVERIFIED_PATCH')
  assert.equal(unknown.decision?.delivery?.behavior_verified, false)
  assert.equal(unknown.decision?.delivery?.ready_for_review, false)
})
