import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { captureAndRecordVerifierReceipt, restorePersistedVerifierEvidence } from './chatEngineVerifierAdapter.js'
import { resolveLiveSessionAuthority } from './liveSessionBridge.js'
import {
  ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX,
  ACCEPTANCE_EXPORT_WITNESS_TARGET_PREFIX,
} from './taskAcceptanceExecutableBinding.js'
import {
  createSessionEventLog,
  recordToolProposed,
  recordToolStarted,
  recordToolTerminal,
} from './sessionEvents.js'
import { parseSessionEventLog, serializeSessionEventLog } from './sessionEventCodec.js'
import { sha256Canonical } from '../acceptance/canonical.js'

function git(root: string, args: string[]): void {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
}

test('an assertion-witness target survives restart only with its physical proof and passed case', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'babel-witness-durable-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, 'test'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'durable-witness', private: true, type: 'module',
    scripts: { test: 'node --test test/api.test.mjs' },
  }) + '\n')
  writeFileSync(join(root, 'src/api.mjs'), "export const api = { format() { return 'a b' } }\n")
  writeFileSync(join(root, 'test/api.test.mjs'), [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { api } from '../src/api.mjs'",
    "test('format', () => {",
    "  assert.equal(api.format(), 'a, b')",
    '})',
    '',
  ].join('\n'))
  git(root, ['init', '-q'])
  git(root, ['config', 'user.name', 'fixture'])
  git(root, ['config', 'user.email', 'fixture@example.invalid'])
  git(root, ['add', '-A'])
  git(root, ['commit', '-qm', 'baseline'])

  const task = "Fix src/api.mjs so api.format() returns 'a, b'.\nRequirements:\n- `npm test` must pass."
  const authority = resolveLiveSessionAuthority({
    mode: 'chat', task, projectRoot: root, projectTestCommands: ['npm test'],
  })
  const criterion = authority.taskContract.acceptance.find(item => item.description.startsWith('Fix src/api.mjs'))
  assert.ok(criterion)
  assert.ok(criterion.verification.target?.startsWith(ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX))

  writeFileSync(join(root, 'src/api.mjs'), "export const api = { format() { return 'a, b' } }\n")
  const env = { ...process.env }
  delete env['NODE_TEST_CONTEXT']
  const result = spawnSync('npm', ['test'], { cwd: root, encoding: 'utf8', env, timeout: 30_000 })
  assert.equal(result.status, 0, result.stderr)
  const stdout = result.stdout ?? ''

  const sessionEvents = createSessionEventLog('durable-assertion-session')
  const owner = {
    workspaceRoot: root, taskId: authority.taskContract.task_id,
    contractHash: authority.taskContract.contract_hash, sessionId: sessionEvents.session_id,
  }
  const tool = {
    turn_id: 'turn-1', tool_call_id: 'tool-assertion', tool_name: 'test_run',
    target_summary: 'npm test', effect_class: 'idempotent' as const,
  }
  recordToolProposed(sessionEvents, tool)
  recordToolStarted(sessionEvents, tool)
  const receipt = await captureAndRecordVerifierReceipt({
    projectRoot: root, command: 'npm test', exitCode: 0,
    summary: '1/1 tests passed', stdout, stderr: result.stderr ?? '',
    mutationPaths: ['src/api.mjs'], sessionEvents, turnId: 'turn-1',
    ledger: [], cache: new Map(), writeCount: 1, toolCallId: tool.tool_call_id,
    verifierOwner: owner, executionBackend: 'host-process',
    assertionWitnesses: [{ target: criterion.verification.target!, criterion, command: 'npm test' }],
  })
  assert.ok(receipt)
  assert.equal(receipt.target, criterion.verification.target)
  assert.equal(receipt.tests_total, 1)
  // Before the physical tool completion settles, restore grants nothing.
  assert.equal(restorePersistedVerifierEvidence(sessionEvents, [], owner)?.target, undefined)
  recordToolTerminal(sessionEvents, {
    ...tool, exit_code: 0, content: stdout,
    verifier_stdout_digest: createHash('sha256').update(stdout).digest('hex'),
    verifier_command_digest: createHash('sha256').update('npm test').digest('hex'),
    verifier_passed_case_digests: [sha256Canonical('format')],
  })
  const persisted = parseSessionEventLog(serializeSessionEventLog(sessionEvents))
  const restored = restorePersistedVerifierEvidence(persisted, [], owner)
  assert.equal(restored?.target, criterion.verification.target)

  const event = persisted.events.find(row => row.kind === 'verifier_attempt')
  assert.ok(event?.kind === 'verifier_attempt' && event.assertion_execution)
  const completed = persisted.events.find(row => row.kind === 'tool_completed')
  assert.ok(completed?.kind === 'tool_completed')
  const proof = event.assertion_execution

  completed.verifier_passed_case_digests = [sha256Canonical('neighbor')]
  assert.equal(restorePersistedVerifierEvidence(persisted, [], owner)?.target, undefined)
  completed.verifier_passed_case_digests = [sha256Canonical('format')]
  completed.verifier_stdout_digest = '0'.repeat(64)
  assert.equal(restorePersistedVerifierEvidence(persisted, [], owner)?.target, undefined)
  completed.verifier_stdout_digest = proof.stdout_digest
  delete event.assertion_execution
  assert.equal(restorePersistedVerifierEvidence(persisted, [], owner)?.target, undefined)
  event.assertion_execution = { ...proof, targets: [{ ...proof.targets[0]!, target: ACCEPTANCE_EXPORT_WITNESS_TARGET_PREFIX + '0'.repeat(64) }] }
  assert.equal(restorePersistedVerifierEvidence(persisted, [], owner)?.target, undefined)
})
