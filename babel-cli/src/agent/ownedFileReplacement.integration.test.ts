import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { withExecutionPolicyChoice } from '../config/executionPolicySelection.js'
import { runWithLiveExecution } from '../localTools.js'
import { __testOnlySetOwnedFileReplacementFault, getOwnedFileReplacementCapturePaths,
  withOwnedFileReplacement, type OwnedFileReplacementBinding } from '../ownedFileReplacement.js'
import { SafeExecutor } from '../sandbox.js'
import { WorkspaceTransactionManager, type MutationBatchTransaction } from '../services/workspaceTransactions.js'
import { createToolExecutor, executeActionWithPolicy } from './toolExecutor.js'

const original = 'task-created check with an error\n'
const corrected = 'task-created corrected check\n'
const external = 'user changed these bytes\n'

function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'babel-governed-owned-replace-'))
  const root = join(base, 'project')
  const runDir = join(base, 'run')
  mkdirSync(root)
  mkdirSync(runDir)
  const target = join(root, 'check.mjs')
  writeFileSync(target, original)
  const stat = lstatSync(target, { bigint: true })
  const session = randomUUID()
  const binding: OwnedFileReplacementBinding = {
    projectRoot: root, targetPath: target, runDir, intendedContent: corrected,
    ownership: { device: String(stat.dev), inode: String(stat.ino), expectedContent: original }, isCurrent: () => true,
  }
  const executor = createToolExecutor({ executeTool: async req => {
    assert.equal(req.tool, 'file_write')
    if (req.tool !== 'file_write') throw new Error('unexpected tool')
    return new SafeExecutor(root).fileWrite(req.path, req.content, req.createOnly ? { createOnly: true } : undefined)
  } })
  t.after(() => {
    __testOnlySetOwnedFileReplacementFault(null)
    rmSync(base, { recursive: true, force: true })
  })
  return { base, root, runDir, target, session, binding, executor }
}

async function governed(f: ReturnType<typeof fixture>, beforeExecutor?: () => void) {
  return withExecutionPolicyChoice({ profile: 'host_native', source: 'explicit', expectedBoundary: 'host' },
    () => runWithLiveExecution(() => withOwnedFileReplacement(f.binding, async () => {
      const result = await executeActionWithPolicy({ type: 'write_file', path: 'check.mjs', content: corrected, createOnly: true },
        'workspace_write', { runId: f.session, sessionId: f.session, runDir: f.runDir,
          projectRoot: f.root, babelRoot: f.root, agentId: 'owned-replacement-test' },
        { executor: f.executor, mode: 'chat', lease: null,
          ...(beforeExecutor ? { onBeforeExecutorExecute: beforeExecutor } : {}) })
      return { result, captures: getOwnedFileReplacementCapturePaths() }
    })))
}

test('a real governed owned correction commits, while later explicit Undo preserves external bytes and retained evidence', async t => {
  const f = fixture(t)
  const { result, captures } = await governed(f)
  assert.equal(result.results[0]?.exit_code, 0, result.results[0]?.stderr)
  assert.equal(result.mutationReceipt?.status, 'committed')
  assert.equal(result.effectTransaction?.status, 'commit')
  assert.equal(readFileSync(f.target, 'utf8'), corrected)
  assert.equal(readFileSync(captures[0]!, 'utf8'), original)
  writeFileSync(f.target, external)
  for (let attempt = 0; attempt < 2; attempt++) {
    const undo = await WorkspaceTransactionManager.undoLastMutationBatch(f.session)
    assert.equal(undo.verification, false)
    assert.deepEqual(undo.restoredPaths, [])
    assert.match(undo.conflicts.join('\n'), /retained-evidence reconciliation/)
    assert.equal(readFileSync(f.target, 'utf8'), external)
    assert.equal(readFileSync(captures[0]!, 'utf8'), original)
  }
})

test('a governed failure before capture never truncates the external replacement during automatic or later Undo', async t => {
  const f = fixture(t)
  const held = join(f.root, 'held-original.mjs')
  const { result, captures } = await governed(f, () => {
    renameSync(f.target, held)
    writeFileSync(f.target, external)
  })
  assert.notEqual(result.results[0]?.exit_code, 0)
  assert.match(result.results[0]?.stderr ?? '', /ROLLBACK_CONFLICT/)
  assert.deepEqual(captures, [])
  assert.equal(readFileSync(f.target, 'utf8'), external)
  assert.equal(readFileSync(held, 'utf8'), original)
  const undo = await WorkspaceTransactionManager.undoLastMutationBatch(f.session)
  assert.equal(undo.verification, false)
  assert.match(undo.conflicts.join('\n'), /retained-evidence reconciliation/)
  assert.equal(readFileSync(f.target, 'utf8'), external)
})

test('a governed failure after capture preserves both the new external entry and captured original across Undo', async t => {
  const f = fixture(t)
  __testOnlySetOwnedFileReplacementFault(phase => {
    if (phase === 'after_capture') writeFileSync(f.target, external)
  })
  const { result, captures } = await governed(f)
  assert.notEqual(result.results[0]?.exit_code, 0)
  assert.match(result.results[0]?.stderr ?? '', /ROLLBACK_CONFLICT/)
  assert.notEqual(result.preDispatchNoEffect, true)
  assert.equal(captures.length, 1)
  assert.equal(readFileSync(f.target, 'utf8'), external)
  assert.equal(readFileSync(captures[0]!, 'utf8'), original)
  const undo = await WorkspaceTransactionManager.undoLastMutationBatch(f.session)
  assert.equal(undo.verification, false)
  assert.equal(readFileSync(f.target, 'utf8'), external)
  assert.equal(readFileSync(captures[0]!, 'utf8'), original)
})

test('a governed partial write remains unresolved and retains private partial output plus original capture', async t => {
  const f = fixture(t)
  __testOnlySetOwnedFileReplacementFault((phase, context) => {
    if (phase !== 'before_write') return
    writeSync(context.fd!, Buffer.from('partial'), 0, 7, 0)
    throw new Error('injected partial write failure')
  })
  const { result, captures } = await governed(f)
  assert.notEqual(result.results[0]?.exit_code, 0)
  assert.match(result.results[0]?.stderr ?? '', /ROLLBACK_CONFLICT/)
  assert.notEqual(result.effectTransaction?.status, 'commit')
  assert.notEqual(result.effectTransaction?.rollback_result, 'success')
  assert.equal(readFileSync(f.target, 'utf8'), original)
  assert.equal(readFileSync(captures[0]!, 'utf8'), original)
  assert.equal(readFileSync(join(dirname(captures[0]!), 'replacement'), 'utf8'), 'partial')
  const undo = await WorkspaceTransactionManager.undoLastMutationBatch(f.session)
  assert.equal(undo.verification, false)
  assert.equal(readFileSync(f.target, 'utf8'), original)
})

test('serialized batch retention remains a rollback ceiling after the live replacement scope ends', async t => {
  const f = fixture(t)
  const tx = await withOwnedFileReplacement(f.binding, async () => WorkspaceTransactionManager.beginBatch([f.target]))
  assert.deepEqual(tx.retainedEvidenceReconciliationPaths, [f.target])
  const restored: MutationBatchTransaction = JSON.parse(JSON.stringify(tx))
  writeFileSync(f.target, external)
  const undo = await WorkspaceTransactionManager.undoLastMutationBatch(restored)
  assert.equal(undo.verification, false)
  assert.deepEqual(undo.restoredPaths, [])
  assert.equal(readFileSync(f.target, 'utf8'), external)
})
