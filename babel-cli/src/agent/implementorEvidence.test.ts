import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { classifyImplementorTerminal, extractToolEnvBlockedSignal, resolveImplementorHarnessFields } from './implementorPolicy.js'
import { sampleFromToolLog, sampleFromHarnessPayload } from './implementorMetricGate.js'

test('failed program output is diagnostic data and cannot assert a host blocker', () => {
  for (const stdout of ['AssertionError: expected env_blocked to be false',
    'environment is not available', 'ModuleNotFoundError: No module named local_package',
    'npm: command not found']) {
    assert.equal(extractToolEnvBlockedSignal({ tool: 'test_run', exit_code: 1, error: 'failed',
      stdout, stderr: stdout, processExecuted: true, processCompleted: true }), null)
  }
  assert.equal(extractToolEnvBlockedSignal({ tool: 'test_run', exit_code: 1, error: 'failed',
    stderr: "ModuleNotFoundError: No module named 'project_module'" }), null)
})

test('completed project stderr copied to the error field cannot masquerade as a launch failure', () => {
  for (const diagnostic of ['pytest: command not found', 'spawn npm ENOENT', 'env_blocked']) {
    const result = spawnSync(process.execPath, ['-e', 'process.stderr.write(process.argv[1]);process.exitCode=1', diagnostic], { encoding: 'utf8' })
    assert.equal(result.status, 1)
    assert.equal(extractToolEnvBlockedSignal({ tool: 'test_run', exit_code: result.status,
      stdout: result.stdout, stderr: result.stderr, error: result.stderr,
      processExecuted: true, processCompleted: true }), null)
    assert.equal(extractToolEnvBlockedSignal({ tool: 'test_run', exit_code: 1, error: diagnostic }), null,
      'an absent process origin is unknown, not host authority')
    assert.equal(extractToolEnvBlockedSignal({ tool: 'test_run', exit_code: 1, error: diagnostic,
      processExecuted: false, processUnsettled: true }), null, 'an unsettled process is not a no-spawn blocker')
  }
  assert.equal(classifyImplementorTerminal({ status: 'failed', hasAnyWrites: true,
    answer: 'pytest: command not found; env_blocked' }), 'NEEDS_MORE_CONTEXT')
  assert.equal(sampleFromToolLog({ id: 'prose-only', source: 'manual', toolCalls: [],
    answer: 'pytest: command not found; env_blocked' }).env_blocked, false)
  assert.equal(sampleFromHarnessPayload({ toolCalls: [], answer: 'pytest: command not found; env_blocked' },
    { id: 'saved-prose-only', source: 'harness_import' }).env_blocked, false)
})

test('an observed host launch error remains a blocker without trusting model prose', () => {
  assert.match(extractToolEnvBlockedSignal({ tool: 'run_command', error: 'spawn npm ENOENT',
    processExecuted: false }) ?? '', /ENOENT/)
  assert.equal(resolveImplementorHarnessFields({ answer: 'env_blocked: pytest: command not found',
    toolCalls: [], hasAnyWrites: false, emptyPatch: true, legacyAnswerStatus: 'UNVERIFIED_PATCH',
  }).env_blocked, false)
  assert.equal(resolveImplementorHarnessFields({ answer: 'A dependency needs investigation.',
    toolCalls: [{ tool: 'run_command', error: 'spawn npm ENOENT', processExecuted: false }],
    hasAnyWrites: false, emptyPatch: true, legacyAnswerStatus: 'UNVERIFIED_PATCH',
  }).env_blocked, true)
})
