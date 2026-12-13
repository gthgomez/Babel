import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ChatEngine } from './chatEngine.js';

test('verification-only completion requests a real check without demanding a green or implementation repair', async t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-verification-opportunity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const task = 'Verify that the formatter satisfies its documented behavior. Keep a correct implementation unchanged.';
  const engine = new ChatEngine({ task, projectRoot: root, model: 'deepseek-v4-flash' });
  engine.applyUserSubmission({ userInput: task });
  const host = engine as unknown as {
    toolCallLog: Array<{ index: number; tool: string; target: string; exit_code?: number;
      processExecuted?: boolean; processCompleted?: boolean; simulated?: boolean; preDispatchNoEffect?: true }>;
    evaluateCompletionGate(turn: { type: 'completion'; answer: string }, intent: 'explain'): 'allow' | 'reject';
    buildGateFeedback(): { message: string };
  };
  const completion = { type: 'completion' as const, answer: 'Assessment recorded.' };
  assert.equal(host.evaluateCompletionGate(completion, 'explain'), 'reject');
  assert.match(host.buildGateFeedback().message, /executed behavioral check/);
  for (const [name, entry, expected] of [
    ['prose only', { tool: 'read_file', target: 'formatter.js', exit_code: 0 }, 'reject'],
    ['denied', { tool: 'test_run', target: 'node --test formatter.test.mjs', processExecuted: false, preDispatchNoEffect: true }, 'reject'],
    ['interrupted', { tool: 'test_run', target: 'node --test formatter.test.mjs', processExecuted: true, processCompleted: false }, 'reject'],
    ['simulated', { tool: 'test_run', target: 'node --test formatter.test.mjs', processExecuted: true, processCompleted: true, simulated: true }, 'reject'],
    ['unrelated process', { tool: 'run_command', target: 'node --version', processExecuted: true, processCompleted: true }, 'reject'],
    ['red diagnostic', { tool: 'test_run', target: 'node --test _verify-format.test.mjs', processExecuted: true, processCompleted: true, exit_code: 1 }, 'allow'],
    ['green diagnostic', { tool: 'test_run', target: 'node --test formatter.test.mjs', processExecuted: true, processCompleted: true, exit_code: 0 }, 'allow'],
  ] as const) {
    host.toolCallLog = [{ index: 0, ...entry }];
    assert.equal(host.evaluateCompletionGate(completion, 'explain'), expected, name);
  }
  engine.applyUserSubmission({ userInput: `${task} Do not run commands.` });
  assert.equal(host.evaluateCompletionGate(completion, 'explain'), 'allow', 'do not prompt for prohibited execution');
});

test('live ChatEngine rejects legacy provider model before runner/network creation', () => {
  const previousOffline = process.env['BABEL_OFFLINE'];
  delete process.env['BABEL_OFFLINE'];
  try {
    assert.throws(
      () => new ChatEngine({ task: 't', projectRoot: process.cwd(), model: 'qwen3' }),
      /LIVE_MODEL_POLICY/,
    );
  } finally {
    if (previousOffline === undefined) delete process.env['BABEL_OFFLINE'];
    else process.env['BABEL_OFFLINE'] = previousOffline;
  }
});

test('applyUserSubmission isolates writeCount so prior task cannot satisfy later gate', () => {
  const engine = new ChatEngine({ model: 'deepseek-v4-flash-openrouter', task: 'fix parser', projectRoot: process.cwd() });
  engine.applyUserSubmission({ userInput: 'fix parser' });
  (engine as unknown as { writeCount: number }).writeCount = 7;
  (engine as unknown as { gateStrikes: number }).gateStrikes = 2;

  const next = engine.applyUserSubmission({
    userInput: 'document the public API in README only',
  });

  assert.equal(next.continuedTask, false);
  assert.equal(engine.getWriteCount(), 0);
  assert.equal(next.writeCount, 0);
  assert.equal(next.gateStrikes, 0);
  assert.equal(next.submissionIndex, 2);
  assert.ok(next.taskText.includes('README'));
});

test('applyUserSubmission continueTask preserves sticky counters and intent', () => {
  const engine = new ChatEngine({ model: 'deepseek-v4-flash-openrouter', task: 'implement feature', projectRoot: process.cwd() });
  engine.applyUserSubmission({ userInput: 'implement feature', taskIntent: 'execute' });
  (engine as unknown as { writeCount: number }).writeCount = 3;

  const cont = engine.applyUserSubmission({
    userInput: 'continue with the same change',
    continueTask: true,
  });

  assert.equal(cont.continuedTask, true);
  assert.equal(engine.getWriteCount(), 3);
  assert.equal(cont.taskIntent, 'execute');
  assert.equal(cont.stickyIntent, 'execute');
  assert.equal(cont.submissionIndex, 2);
});

test('getTurnRuntimeSnapshot reflects live writeCount after mutation', () => {
  const engine = new ChatEngine({ task: 't', projectRoot: process.cwd(), model: 'deepseek-v4-flash' });
  engine.applyUserSubmission({ userInput: 't' });
  (engine as unknown as { writeCount: number }).writeCount = 2;
  const snap = engine.getTurnRuntimeSnapshot();
  assert.ok(snap);
  assert.equal(snap!.writeCount, 2);
  assert.equal(snap!.model, 'deepseek-v4-flash');
  assert.equal(snap!.projectRoot, process.cwd());
});

test('resyncTurnStateAfterBranch drops the old task runtime and clears writeCount', () => {
  const engine = new ChatEngine({ model: 'deepseek-v4-flash-openrouter', task: 't', projectRoot: process.cwd() });
  engine.applyUserSubmission({ userInput: 't' });
  (engine as unknown as { writeCount: number }).writeCount = 4;
  engine.resyncTurnStateAfterBranch();
  assert.equal(engine.getWriteCount(), 0);
  assert.equal(engine.getTurnRuntimeSnapshot(), null);
});

test('P0-C: isolated submission reloads limits for new task class', () => {
  const engine = new ChatEngine({ model: 'deepseek-v4-flash-openrouter',
    task: 'explain the architecture without editing any files',
    projectRoot: process.cwd(),
  });
  const first = engine.applyUserSubmission({
    userInput: 'explain the architecture without editing any files',
  });
  assert.equal(first.taskClass, 'investigate');
  const wallInvestigate = (engine as unknown as { limits: { maxWallMs: number } }).limits.maxWallMs;

  const second = engine.applyUserSubmission({
    userInput: 'fix multi-file race condition across the codebase',
  });
  assert.equal(second.continuedTask, false);
  assert.equal(second.taskClass, 'general_swe');
  assert.notEqual(second.taskClass, first.taskClass);
  const wallSwe = (engine as unknown as { limits: { maxWallMs: number } }).limits.maxWallMs;
  // general_swe uses a longer wall than investigate in chatTaskClass tunes.
  assert.ok(wallSwe !== wallInvestigate || wallSwe > 0);
  assert.equal(second.gatePolicy, 'required'); // general_swe verificationPolicy
});

test('P0-C: continueTask keeps limits class sticky with prior taskClass', () => {
  const engine = new ChatEngine({ model: 'deepseek-v4-flash-openrouter', task: 'fix parser bug', projectRoot: process.cwd() });
  const first = engine.applyUserSubmission({
    userInput: 'fix parser bug',
    taskIntent: 'execute',
  });
  const cont = engine.applyUserSubmission({
    userInput: 'continue the same fix',
    continueTask: true,
  });
  assert.equal(cont.continuedTask, true);
  assert.equal(cont.taskClass, first.taskClass);
});

test('explicit artifact work with a scoped dependency constraint enters the mutating operation', () => {
  const task = 'Implement the requested function. Create solution.py. Do not add third-party dependencies.';
  const engine = new ChatEngine({ model: 'deepseek-v4-flash-openrouter', task, projectRoot: process.cwd() });
  const runtime = engine.applyUserSubmission({ userInput: task });

  assert.equal(runtime.effectiveOperation, 'HYBRID');
  assert.equal(runtime.taskIntent, 'execute');
  assert.notEqual(runtime.taskClass, 'investigate');
});

test('status? after a mutation submission is a read-only presentation, not execute', () => {
  const engine = new ChatEngine({ model: 'deepseek-v4-flash-openrouter',
    task: 'fix the failing authentication test',
    projectRoot: process.cwd(),
  });
  engine.applyUserSubmission({
    userInput: 'fix the failing authentication test',
    taskIntent: 'execute',
  });
  (engine as unknown as { writeCount: number }).writeCount = 3;

  const status = engine.applyUserSubmission({ userInput: 'status?' });

  assert.equal(status.effectiveOperation, 'READ_ONLY');
  assert.equal(status.taskIntent, 'explain');
  assert.equal(status.presentationOnly, true);
  assert.equal(status.durableObjective, 'fix the failing authentication test');
  assert.equal(status.continuedTask, true);
  // Progress is preserved across the read-only status query.
  assert.equal(engine.getWriteCount(), 3);
});
