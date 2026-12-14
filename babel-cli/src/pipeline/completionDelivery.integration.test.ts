import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PipelineResult } from '../pipeline.js'
import { runDeepCheck } from '../testinfra/deep-verifier.js'
import { assessPipelineVerification } from './finalCompletion.js'
import { applyCompletionVerification, evaluateCompletionVerification } from '../services/completionVerification.js'
import { analyzeProjectRoot } from '../services/projectOnboarding.js'
import { buildRunResultPayload, formatRunResultHuman } from '../cli/structuredOutput.js'
import { exitCodeForPipelineResult } from '../cli/userFacingStatus.js'
import { initializeV9LiveSession, finalizeV9LiveSessionForPipeline } from './liveSessionParity.js'
import { resumeEquivalenceFromDisk } from '../agent/liveSessionBridge.js'

test('a failing completion check revokes returned, displayed and durable success together', async t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-completion-delivery-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const command = 'node --test check.test.cjs'
  const task = `Requirements:\n- ${command} must pass.`
  const writeCheck = (expected: number) => writeFileSync(join(root, 'check.test.cjs'),
    `const test = require('node:test'); const assert = require('node:assert/strict'); test('actual behavior', () => assert.equal(5, ${expected}));`)
  writeCheck(5)
  const green = await runDeepCheck(root, command)
  const accepted = assessPipelineVerification({ task, runDir: root, mode: 'deep', status: 'COMPLETE',
    projectRoot: root, toolCallLog: [green] }).finalCompletion
  assert.equal(accepted.decision?.finalOutcome, 'VERIFIED_COMPLETE')
  const candidate: PipelineResult = {
    status: 'COMPLETE', terminalOutcome: 'VERIFIED_COMPLETE', runDir: root, plan: null,
    manifest: { target_project: 'synthetic', target_project_path: root } as PipelineResult['manifest'],
    completionDecision: accepted.decision!, finalRevision: accepted.finalRevision,
  }
  writeCheck(6)
  const red = await runDeepCheck(root, command, 2, 1)
  assert.equal(red.processExecuted, true)
  assert.equal(red.processCompleted, true)
  const gate = evaluateCompletionVerification({ pipelineStatus: 'COMPLETE', executionProfile: 'workspace_manager',
    projectRoot: root, verification: {
      status: 'fail', project_root: root, execution_profile: 'workspace_manager', onboarding: analyzeProjectRoot(root),
      selected_commands: [command], command_results: [{ command, exit_code: red.exit_code, stdout: red.stdout,
        stderr: red.stderr, duration_ms: 0 }], approved_roots: [root],
    } })
  const failed = applyCompletionVerification(candidate, gate)
  assert.equal(failed.status, 'VERIFIER_FAILED')
  assert.equal(failed.terminalOutcome, 'AGENT_FAILURE')
  assert.equal(failed.completionDecision?.allowed, false)
  assert.equal(failed.completionDecision?.delivery?.behavior_verified, false)
  assert.equal(failed.completionDecision?.delivery?.ready_for_review, false)
  assert.equal(exitCodeForPipelineResult(failed), 1)
  const payload = buildRunResultPayload(failed, { task, mode: 'deep' })
  assert.equal(payload['terminal_outcome'], 'AGENT_FAILURE')
  assert.equal(payload['user_status'], 'failed')
  assert.match(formatRunResultHuman(payload), /Behavior verified: Not established/)
  const prompt = join(root, 'resolved-prompt.md')
  writeFileSync(prompt, '# Synthetic host prompt\n')
  const runtime = initializeV9LiveSession({ runDir: root, sessionId: 'completion-delivery', mode: 'deep',
    task, projectRoot: root, promptManifestPaths: [prompt] })
  finalizeV9LiveSessionForPipeline(runtime, failed, true)
  const replay = resumeEquivalenceFromDisk(root)
  assert.equal(replay.ok, true)
  assert.equal(replay.live?.terminal?.outcome, 'AGENT_FAILURE')
})

test('a passing auxiliary completion gate cannot promote unverified feature behavior', () => {
  const candidate: PipelineResult = { runDir: '', manifest: {} as PipelineResult['manifest'], plan: null,
    status: 'COMPLETE', terminalOutcome: 'UNVERIFIED_PATCH' }
  const result = applyCompletionVerification(candidate, { schema_version: 1, required: true, status: 'pass',
    verification: null, reason: 'Auxiliary check passed; feature coverage still absent.' })
  assert.equal(result.terminalOutcome, 'UNVERIFIED_PATCH')
  assert.equal(exitCodeForPipelineResult(result), 6)
})
