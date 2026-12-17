import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { killAllBackgroundShells, getBackgroundShellJob } from './backgroundShell.js';
import { waitForBackgroundStart, parseCompiledObservation, allowance, setupContracts } from './testinfra/codingOutputContracts.js';

describe('Chat coding output contracts (freshness)', { concurrency: false }, () => {
  const { verifierFixture } = setupContracts()

  test('failed background verifier enters repair and phase-gated search executes', async () => {
    const f = verifierFixture('2');
    const previous = process.env['BABEL_PHASE_GATED_TOOLS'];
    try {
      f.host._lastPhase = 'verify';
      process.env['BABEL_PHASE_GATED_TOOLS'] = '1';
      const before = await f.run({ type: 'grep', pattern: '1', path: 'source.txt' });
      assert.match(before.observation, /phase-gated tools/);
      const taskId = await f.start();
      const failed = await f.run({ type: 'await_command', task_id: taskId });
      assert.equal(f.host.lastVerifierReceipt?.exit_code, 1, failed.observation);
      assert.equal(f.host.lastVerifierFailed, true);
      assert.ok(f.host.workingState.failureSurface);
      const afterFailure = await f.run({ type: 'grep', pattern: '1', path: 'source.txt' });
      assert.doesNotMatch(afterFailure.observation, /phase-gated tools/);
      assert.match(afterFailure.observation, /exit_code: 0/);
      assert.match(afterFailure.observation, /1/);
    } finally {
      if (previous === undefined) delete process.env['BABEL_PHASE_GATED_TOOLS'];
      else process.env['BABEL_PHASE_GATED_TOOLS'] = previous;
      f.close();
    }
  });

  test('background verification uses fresh proof beyond the small reusable-closure limit', async () => {
    const f = verifierFixture('1', 0, 45);
    try {
      const taskId = await f.start();
      const completed = await f.run({ type: 'await_command', task_id: taskId });
      assert.equal(f.host.executedVerifierLedger.length, 1, completed.observation);
      assert.equal(f.host.lastVerifierReceipt?.exit_code, 0);
      assert.equal(f.host.lastVerifierReceipt?.inputClosure?.mode, 'bound');
    } finally { f.close(); }
  });

  for (const changed of ['candidate', 'dependency', 'owner', 'generation', 'session', 'environment', 'cancelled'] as const) {
    test(`background result cannot certify after ${changed} changes`, async () => {
      const f = verifierFixture('1', 100);
      const priorNodeEnv = process.env['NODE_ENV'];
      try {
        const dependency = join(f.projectRoot, 'node_modules', 'input.js')
        if (changed === 'dependency') {
          mkdirSync(join(f.projectRoot, 'node_modules'), { recursive: true })
          writeFileSync(dependency, 'before')
        }
        const taskId = await f.start();
        await waitForBackgroundStart(taskId);
        if (changed === 'dependency') writeFileSync(dependency, 'after')
        if (changed === 'candidate') writeFileSync(join(f.projectRoot, 'added.txt'), 'new candidate');
        if (changed === 'owner') f.controls.taskAllowance = allowance('new-owner', 'new-task');
        if (changed === 'generation') f.controls.ownerGeneration = 2;
        if (changed === 'session') f.host.engineRunId = 'other-session';
        if (changed === 'environment') process.env['NODE_ENV'] = 'changed-fixture-environment';
        if (changed === 'cancelled') killAllBackgroundShells({ ownerId: f.host.engineRunId, includeDetached: true });
        const settled = await f.run({ type: 'await_command', task_id: taskId });
        if (changed === 'owner' || changed === 'generation' || changed === 'session') {
          assert.match(settled.observation, /stale await_command/);
          assert.doesNotMatch(settled.observation, /source value/);
          await getBackgroundShellJob(taskId)!.done;
        }
        assert.equal(f.host.executedVerifierLedger.length, 0);
        assert.equal(f.host.lastVerifierReceipt, null);
        assert.equal(f.host.verifierReceiptCache.size, 0);
      } finally {
        if (priorNodeEnv === undefined) delete process.env['NODE_ENV'];
        else process.env['NODE_ENV'] = priorNodeEnv;
        f.close();
      }
    });
  }

  test('timed-out await stays receipt-free until the process really finishes', async () => {
    const f = verifierFixture('1', 1500);
    try {
      const taskId = await f.start();
      const waiting = await f.run({ type: 'await_command', task_id: taskId, timeout_seconds: 1 });
      assert.match(waiting.observation, /exit_code: null/);
      assert.equal(f.host.executedVerifierLedger.length, 0);
      await f.run({ type: 'await_command', task_id: taskId });
      assert.equal(f.host.executedVerifierLedger.length, 1);
    } finally { f.close(); }
  });

  test('cancellation while awaiting a detached verifier permanently retires certification', async () => {
    const f = verifierFixture('1', 200);
    const controller = new AbortController();
    try {
      const taskId = await f.start(true, controller.signal);
      await waitForBackgroundStart(taskId);
      const waiting = f.run({ type: 'await_command', task_id: taskId }, controller.signal);
      controller.abort();
      const result = await waiting;
      assert.match(result.observation, /stale await_command/);
      assert.equal(getBackgroundShellJob(taskId)?.exitCode, 0, 'detached child may finish normally');
      assert.equal(f.host.executedVerifierLedger.length, 0);
      assert.equal(f.host.lastVerifierReceipt, null);
      assert.equal(f.host.verifierReceiptCache.size, 0);
      const later = await f.run({ type: 'await_command', task_id: taskId });
      assert.match(later.observation, /stale await_command/);
      assert.equal(f.host.executedVerifierLedger.length, 0);
    } finally { f.close(); }
  });

  test('unknown background job is a tool failure, never a running verifier', async () => {
    const f = verifierFixture();
    try {
      const missing = await f.run({ type: 'await_command', task_id: 'missing-background-job' });
      assert.match(missing.observation, /Unknown background task_id/);
      assert.doesNotMatch(missing.observation, /still running/);
      assert.equal(parseCompiledObservation(missing.observation).topExit, '1');
      assert.equal(f.host.executedVerifierLedger.length, 0);
    } finally { f.close(); }
  });
});
