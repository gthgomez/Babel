import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runDeepCheck } from '../testinfra/deep-verifier.js'
import { assessPipelineVerification, decidePipelineFinalCompletion } from './finalCompletion.js'
import { resolveProjectSuiteRequest } from './planVerifierInjection.js'
import type { ToolCallLog } from '../schemas/agentContracts.js'

const hash = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

function fixture(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'babel-final-completion-'))
  writeFileSync(join(root, 'app.ts'), 'v1\n')
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node --test check.test.cjs' } }))
  writeFileSync(join(root, 'check.test.cjs'), "require('node:test')('control', () => {})")
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

test('Deep late write after a green verifier fails verification', () => {
  const { root, cleanup } = fixture()
  try {
    const result = decidePipelineFinalCompletion({
      mode: 'deep',
      status: 'COMPLETE',
      projectRoot: root,
      requiredVerifierCommands: ['npm test'],
      toolCallLog: <ToolCallLog[]>[
        { step: 1, tool: 'file_write', target: 'app.ts', exit_code: 0, stdout: '', stderr: '', verified: true },
        { step: 2, tool: 'test_run', target: 'npm test', exit_code: 0, stdout: 'ok', stderr: '', verified: true },
        { step: 3, tool: 'file_write', target: 'app.ts', exit_code: 0, stdout: '', stderr: '', verified: true },
      ],
    })
    assert.equal(result.status, 'REQUIRED_VERIFIER_MISSING')
    assert.equal(result.decision?.finalOutcome, 'UNVERIFIED_PATCH')
    assert.equal(result.finalRevision.status, 'stale')
    assert.deepEqual(result.finalRevision.stale_paths, ['app.ts'])
    assert.match(result.condition ?? '', /retained/)
  } finally {
    cleanup()
  }
})

test('matching no-late-write Deep control preserves verified completion', async () => {
  const { root, cleanup } = fixture()
  try {
    const result = decidePipelineFinalCompletion({
      mode: 'deep',
      task: 'Run npm test without modifying any files.',
      status: 'COMPLETE',
      projectRoot: root,
      requiredVerifierCommands: ['npm test'],
      toolCallLog: <ToolCallLog[]>[
        { step: 1, tool: 'file_write', target: 'app.ts', exit_code: 0, stdout: '', stderr: '', verified: true },
        await runDeepCheck(root, 'npm test', 2),
      ],
    })
    assert.equal(result.status, 'COMPLETE')
    assert.equal(result.decision?.finalOutcome, 'VERIFIED_COMPLETE')
    assert.equal(result.finalRevision.status, 'verified')
    assert.equal(result.condition, null)
  } finally {
    cleanup()
  }
})

test('Deep requires a current test for a project suite request without explicit argv', async () => {
  const { root, cleanup } = fixture()
  const task = 'Fix app.ts without changing its existing interface, and verify it with tests.'
  try {
    const projectSuite = resolveProjectSuiteRequest(task, root)
    assert.deepEqual(projectSuite, { command: 'npm test' })
    const run = { task, runDir: root, mode: 'deep' as const, status: 'COMPLETE' as const, projectRoot: root, projectSuite }
    const write: ToolCallLog = { step: 2, tool: 'file_write', target: 'app.ts', exit_code: 0, stdout: '', stderr: '', verified: true }
    const early = await runDeepCheck(root, 'npm test', 1)
    const missing = assessPipelineVerification({ ...run, toolCallLog: [early, write] })
    assert.equal(missing.finalCompletion.status, 'REQUIRED_VERIFIER_MISSING')
    assert.equal(missing.verifierContract.summary.verifierCompletionSatisfied, false)
    assert.deepEqual(missing.verifierContract.summary.missingRequiredVerifiers, ['npm test'])
    const current = assessPipelineVerification({ ...run, toolCallLog: [early, write, await runDeepCheck(root, 'npm test', 3)] })
    assert.equal(current.finalCompletion.status, 'COMPLETE')
    assert.equal(current.verifierContract.summary.verifierCompletionSatisfied, true)
    assert.equal(current.finalCompletion.decision?.finalOutcome, 'UNVERIFIED_PATCH')
  } finally {
    cleanup()
  }
})

test('Deep reports a requested suite as missing when discovery finds no project suite', () => {
  const { root, cleanup } = fixture()
  const task = 'Fix app.ts. Verify it with tests.'
  try {
    writeFileSync(join(root, 'package.json'), '{"scripts":{"test:unit":"node --test check.test.cjs"}}')
    const projectSuite = resolveProjectSuiteRequest(task, root)
    assert.deepEqual(projectSuite, { command: null })
    const result = assessPipelineVerification({ task, runDir: root, mode: 'deep', status: 'COMPLETE',
      projectRoot: root, projectSuite, toolCallLog: [] })
    assert.equal(result.finalCompletion.status, 'REQUIRED_VERIFIER_MISSING')
    assert.match(result.finalCompletion.condition ?? '', /project test suite/i)
    assert.equal(result.verifierContract.summary.verifierCompletionSatisfied, false)
    assert.equal(result.verifierContract.plan.verifiers.length, 0)
    assert.equal(resolveProjectSuiteRequest('Fix app.ts. Verify it with tests if available.', root), null)
    assert.equal(resolveProjectSuiteRequest('Fix app.ts. Run npm test.', root), null)
  } finally {
    cleanup()
  }
})

test('Deep reports a current inspection answer without claiming a verified behavior or a patch', () => {
  const { root, cleanup } = fixture()
  try {
    const read: ToolCallLog = { step: 1, tool: 'file_read', target: 'app.ts',
      exit_code: 0, stdout: 'v1\n', stderr: '', verified: true, read_revision_hash: hash('v1\n') }
    const inspection = {
      mode: 'deep' as const, status: 'READ_ONLY_NO_MODIFICATION' as const, projectRoot: root,
      task: 'Inspect app.ts and explain its contents. Do not modify any files or run mutating commands.',
      inspectionAnswer: 'The file contains v1.', requiredVerifierCommands: [], toolCallLog: [read],
    }
    const result = decidePipelineFinalCompletion(inspection)
    assert.equal(result.decision?.finalOutcome, 'NO_CHANGE_REQUIRED')
    assert.equal(result.decision?.allowed, true)
    assert.equal(result.decision?.delivery?.behavior_verified, false)
    assert.equal(result.decision?.delivery?.ready_for_review, false)
    assert.equal(result.finalRevision.verified_against, 'inspection_reads')
    for (const task of [
      'Fix app.ts.', 'Inspect app.ts and fix its parser.', 'Fix app.ts without editing files.',
      'Run tests for app.ts.', 'Verify the behavior of app.ts.', 'Explain the contents of package.json.',
      'Compare app.ts and index.ts.', 'Explain app.ts and app.test.ts.', 'Describe the entire project.',
    ]) {
      assert.notEqual(decidePipelineFinalCompletion({ ...inspection, task }).decision?.finalOutcome,
        'NO_CHANGE_REQUIRED', task)
    }
    for (const row of [
      { ...read, simulated: true }, { ...read, exit_code: 1 }, { ...read, verified: false },
      { ...read, processExecuted: true }, { ...read, tool: 'file_write' as const },
    ]) assert.notEqual(decidePipelineFinalCompletion({ ...inspection, toolCallLog: [read, row] })
      .decision?.finalOutcome, 'NO_CHANGE_REQUIRED', JSON.stringify(row))
    assert.notEqual(decidePipelineFinalCompletion({ ...inspection, inspectionAnswer: '  ' })
      .decision?.finalOutcome, 'NO_CHANGE_REQUIRED')
    assert.notEqual(decidePipelineFinalCompletion({ ...inspection, requiredVerifierCommands: ['npm test'] })
      .decision?.finalOutcome, 'NO_CHANGE_REQUIRED')
    writeFileSync(join(root, 'app.ts'), 'v2\n')
    const stale = decidePipelineFinalCompletion(inspection)
    assert.equal(stale.status, 'EXECUTOR_HALTED')
    assert.equal(stale.finalRevision.status, 'stale')
    assert.notEqual(stale.decision?.finalOutcome, 'NO_CHANGE_REQUIRED')
  } finally {
    cleanup()
  }
})

test('Deep read-only no-change is revoked by an external save', () => {
  const { root, cleanup } = fixture()
  try {
    const log: ToolCallLog[] = [{ step: 1, tool: 'file_read', target: 'app.ts', exit_code: 0, stdout: 'v1\n', stderr: '', verified: true, read_revision_hash: hash('v1\n') }]
    writeFileSync(join(root, 'app.ts'), 'v2\n')
    const result = decidePipelineFinalCompletion({
      mode: 'deep',
      status: 'COMPLETE_NO_MODIFICATION',
      projectRoot: root,
      requiredVerifierCommands: [],
      toolCallLog: log,
    })
    assert.equal(result.status, 'EXECUTOR_HALTED')
    assert.equal(result.finalRevision.status, 'stale')
    assert.deepEqual(result.finalRevision.stale_paths, ['app.ts'])
  } finally {
    cleanup()
  }
})

test('unrelated inspection does not disturb a verified Deep completion', async () => {
  const { root, cleanup } = fixture()
  try {
    const result = decidePipelineFinalCompletion({
      mode: 'deep',
      status: 'COMPLETE',
      projectRoot: root,
      requiredVerifierCommands: ['npm test'],
      toolCallLog: <ToolCallLog[]>[
        { step: 1, tool: 'file_write', target: 'app.ts', exit_code: 0, stdout: '', stderr: '', verified: true },
        await runDeepCheck(root, 'npm test', 2),
        { step: 3, tool: 'read_file', target: 'app.ts', exit_code: 0, stdout: '', stderr: '', verified: true, read_revision_hash: hash('v1\n') },
      ],
    })
    assert.equal(result.status, 'COMPLETE')
    assert.equal(result.finalRevision.status, 'verified')
  } finally {
    cleanup()
  }
})

test('pipeline final verifier contract downgrades a post-test write and keeps the positive control', async () => {
  const { buildVerifierContractArtifacts } = await import('../services/requiredVerifierContract.js')
  const { buildPipelineFinalTerminalState } = await import('./finalization.js')
  const task = 'Repair src/math.cjs. Run node --test math.test.cjs before completing.'
  const base = (late: boolean) => [
    { step: 1, tool: 'test_run' as const, target: 'node --test math.test.cjs', exit_code: 1, stdout: 'red', stderr: '', verified: false },
    { step: 2, tool: 'file_write' as const, target: 'src/math.cjs', exit_code: 0, stdout: '', stderr: '', verified: true },
    { step: 3, tool: 'test_run' as const, target: 'node --test math.test.cjs', exit_code: 0, stdout: 'green', stderr: '', verified: true },
    ...(late ? [{ step: 4, tool: 'file_write' as const, target: 'src/math.cjs', exit_code: 0, stdout: '', stderr: '', verified: true }] : []),
  ]
  const lateArtifacts = buildVerifierContractArtifacts({ task, toolCallLog: base(true), runDir: '/tmp', requirePostMutationVerification: true })
  assert.equal(lateArtifacts.summary.verifierCompletionSatisfied, false)
  assert.equal(lateArtifacts.summary.completionBlockingStatus, 'REQUIRED_VERIFIER_MISSING')
  const lateState = buildPipelineFinalTerminalState({
    resultStatus: 'COMPLETE',
    verifierContractSummary: lateArtifacts.summary,
    terminalContext: {
      toolCallLog: base(true), condition: null, failureCapsulePath: null, repairAttemptTimelinePath: null,
      attemptSafetySummaryPath: null, attemptSafetySummary: null, rollbackSummaryPath: null,
      rollbackSummary: null, worktreeSafetySummaryPath: null, worktreeSafetySummary: null,
    },
  })
  assert.equal(lateState.status, 'REQUIRED_VERIFIER_MISSING')

  const control = buildVerifierContractArtifacts({ task, toolCallLog: base(false), runDir: '/tmp', requirePostMutationVerification: true })
  assert.equal(control.summary.verifierCompletionSatisfied, true)
  const controlState = buildPipelineFinalTerminalState({
    resultStatus: 'COMPLETE',
    verifierContractSummary: control.summary,
    terminalContext: {
      toolCallLog: base(false), condition: null, failureCapsulePath: null, repairAttemptTimelinePath: null,
      attemptSafetySummaryPath: null, attemptSafetySummary: null, rollbackSummaryPath: null,
      rollbackSummary: null, worktreeSafetySummaryPath: null, worktreeSafetySummary: null,
    },
  })
  assert.equal(controlState.status, 'COMPLETE')
})

test('Chat pipeline read-only no-change is revoked by an external save', () => {
  const { root, cleanup } = fixture()
  try {
    const log = [{ step: 1, tool: 'file_read' as const, target: 'app.ts', exit_code: 0, stdout: 'v1\n', stderr: '', verified: true, read_revision_hash: hash('v1\n') }]
    writeFileSync(join(root, 'app.ts'), 'v2\n')
    const result = decidePipelineFinalCompletion({
      mode: 'chat',
      status: 'COMPLETE_NO_MODIFICATION',
      projectRoot: root,
      requiredVerifierCommands: [],
      toolCallLog: log,
    })
    assert.equal(result.status, 'EXECUTOR_HALTED')
    assert.equal(result.finalRevision.status, 'stale')
    assert.deepEqual(result.finalRevision.stale_paths, ['app.ts'])
  } finally {
    cleanup()
  }
})

test('READ_ONLY_NO_MODIFICATION cannot preserve a stale witness', () => {
  const { root, cleanup } = fixture()
  try {
    const log = [{ step: 1, tool: 'file_read' as const, target: 'app.ts', exit_code: 0, stdout: 'v1\n', stderr: '', verified: true, read_revision_hash: hash('v1\n') }]
    writeFileSync(join(root, 'app.ts'), 'v2\n')
    const result = decidePipelineFinalCompletion({
      mode: 'deep',
      status: 'READ_ONLY_NO_MODIFICATION',
      projectRoot: root,
      requiredVerifierCommands: [],
      toolCallLog: log,
    })
    assert.equal(result.status, 'EXECUTOR_HALTED')
    assert.equal(result.finalRevision.status, 'stale')
  } finally {
    cleanup()
  }
})

test('a Gradle build banner without an executed-test receipt cannot prove a test obligation', () => {
  const { root, cleanup } = fixture()
  try {
    const result = decidePipelineFinalCompletion({
      mode: 'deep',
      status: 'COMPLETE',
      projectRoot: root,
      requiredVerifierCommands: ['gradle test'],
      toolCallLog: [
        { step: 1, tool: 'file_write' as const, target: 'app.ts', exit_code: 0, stdout: '', stderr: '', verified: true },
        { step: 2, tool: 'shell_exec' as const, target: 'gradle test', exit_code: 0, stdout: 'BUILD SUCCESSFUL', stderr: '', verified: true, processExecuted: true, processCompleted: true },
      ],
    })
    assert.equal(result.status, 'REQUIRED_VERIFIER_MISSING')
    assert.equal(result.finalRevision.status, 'unverified')
    assert.equal(result.decision?.finalOutcome, 'UNVERIFIED_PATCH')
  } finally {
    cleanup()
  }
})

test('Deep writes without a required verifier stay explicitly unverified, not verified', () => {
  const { root, cleanup } = fixture()
  try {
    const result = decidePipelineFinalCompletion({
      mode: 'deep',
      status: 'COMPLETE',
      projectRoot: root,
      requiredVerifierCommands: [],
      toolCallLog: [
        { step: 1, tool: 'file_write' as const, target: 'app.ts', exit_code: 0, stdout: '', stderr: '', verified: true },
      ],
    })
    assert.equal(result.status, 'COMPLETE')
    assert.equal(result.finalRevision.status, 'unverified')
    assert.equal(result.decision?.finalOutcome, 'UNVERIFIED_PATCH')
    assert.equal(result.decision?.allowed, true)
  } finally {
    cleanup()
  }
})

test('a red verifier after green blocks completion with the failed-verifier status', () => {
  const { root, cleanup } = fixture()
  try {
    const result = decidePipelineFinalCompletion({
      mode: 'deep',
      status: 'COMPLETE',
      projectRoot: root,
      requiredVerifierCommands: ['npm test'],
      toolCallLog: [
        { step: 1, tool: 'file_write' as const, target: 'app.ts', exit_code: 0, stdout: '', stderr: '', verified: true },
        { step: 2, tool: 'test_run' as const, target: 'npm test', exit_code: 0, stdout: 'ok', stderr: '', verified: true },
        { step: 3, tool: 'test_run' as const, target: 'npm test', exit_code: 1, stdout: 'fail', stderr: '', verified: false },
      ],
    })
    assert.equal(result.status, 'REQUIRED_VERIFIER_FAILED')
    assert.equal(result.decision?.finalOutcome, 'UNVERIFIED_PATCH')
    assert.match(result.condition ?? '', /not current/)
  } finally {
    cleanup()
  }
})

test('read-only pipeline statuses do not publish success without a byte witness', () => {
  const { root, cleanup } = fixture()
  try {
    for (const status of ['READ_ONLY_NO_MODIFICATION', 'COMPLETE_NO_MODIFICATION'] as const) {
      const result = decidePipelineFinalCompletion({
        mode: 'chat',
        status,
        projectRoot: root,
        requiredVerifierCommands: [],
        toolCallLog: [
          { step: 1, tool: 'grep' as const, target: 'TODO', exit_code: 0, stdout: 'match', stderr: '', verified: true },
        ],
      })
      assert.equal(result.status, 'EXECUTOR_HALTED', status)
      assert.equal(result.finalRevision.status, 'unverified')
      assert.match(result.condition ?? '', /unproven|stale/)
    }
  } finally {
    cleanup()
  }
})

test('read-only pipeline statuses with a current byte witness still succeed', () => {
  const { root, cleanup } = fixture()
  try {
    const log = [{ step: 1, tool: 'file_read' as const, target: 'app.ts', exit_code: 0, stdout: 'v1\n', stderr: '', verified: true, read_revision_hash: hash('v1\n') }]
    for (const status of ['READ_ONLY_NO_MODIFICATION', 'COMPLETE_NO_MODIFICATION'] as const) {
      const result = decidePipelineFinalCompletion({
        mode: 'chat',
        status,
        projectRoot: root,
        requiredVerifierCommands: [],
        toolCallLog: log,
      })
      assert.equal(result.status, status)
      assert.equal(result.finalRevision.status, 'verified')
    }
  } finally {
    cleanup()
  }
})

test('range-diff cannot harden: flag-bearing and plain forms are both soft', async () => {
  const { root, cleanup } = fixture()
  try {
    const base = [
      { step: 1, tool: 'file_write' as const, target: 'app.ts', exit_code: 0, stdout: '', stderr: '', verified: true },
      await runDeepCheck(root, 'npm test', 2),
    ]
    const hardened = decidePipelineFinalCompletion({
      mode: 'deep', status: 'COMPLETE', projectRoot: root, requiredVerifierCommands: ['npm test'],
      toolCallLog: [
        ...base,
        { step: 3, tool: 'shell_exec' as const, target: 'git -c core.fsmonitor=false --no-pager range-diff --no-ext-diff --no-textconv A...B A...C', exit_code: 0, stdout: '', stderr: '', verified: true },
      ],
    })
    assert.equal(hardened.status, 'COMPLETE')
    assert.equal(hardened.decision?.finalOutcome, 'UNVERIFIED_PATCH')
    assert.match(hardened.condition ?? '', /effect-unproven/)
    const plain = decidePipelineFinalCompletion({
      mode: 'deep', status: 'COMPLETE', projectRoot: root, requiredVerifierCommands: ['npm test'],
      toolCallLog: [
        ...base,
        { step: 3, tool: 'shell_exec' as const, target: 'git range-diff A...B A...C', exit_code: 0, stdout: '', stderr: '', verified: true },
      ],
    })
    assert.equal(plain.status, 'COMPLETE')
    assert.equal(plain.decision?.finalOutcome, 'UNVERIFIED_PATCH')
    assert.match(plain.condition ?? '', /effect-unproven/)
  } finally {
    cleanup()
  }
})
