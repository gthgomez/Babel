/**
 * dispatch.test.ts — Routing switch tests for executeTask()
 *
 * Asserts every branch in dispatch.ts:79–99 routes to the correct execution
 * engine. The CLAUDE.md routing invariants require:
 *   - chat mode → executeChatTask (never v9 orchestrator)
 *   - chat mode + "babel deep" → executeGovernedTask
 *   - plan mode → executePlanTask
 *   - deep mode → executeGovernedTask
 *   - ambiguous_confirmation lane → handleAmbiguousConfirmation
 *   - empty task → blocked (no execution engine called)
 *   - non-chat/non-plan/non-deep → legacy executeGovernedTask (fallthrough)
 *
 * These tests mock at the execute*Task boundary via dependency injection
 * (ExecuteTaskDeps), mirroring the pattern from ExecuteChatTaskDeps.
 * The real dispatch.ts routing logic is driven through executeTask().
 *
 * Mutation check: deliberately inverting any routing branch MUST cause a
 * test failure.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { ReplContext } from '../context.js';
import type { AgentTargetContext } from '../../services/targetResolver.js';

// ─── Test doubles ─────────────────────────────────────────────────────────────

interface CallRecord {
  name: 'chat' | 'plan' | 'governed';
  task: string;
  mode: string;
  variant?: string | undefined;
}

const calls: CallRecord[] = [];
const shellEvents: Array<{ type: 'begin' | 'settle'; turnId?: number }> = [];

function resetCalls() {
  calls.length = 0;
  shellEvents.length = 0;
}

function makeExecuteChatTask() {
  return async (
    _ctx: ReplContext,
    _input: string,
    task: string,
    _target: AgentTargetContext,
  ) => {
    calls.push({ name: 'chat', task, mode: String(_ctx.state.mode) });
  };
}

function makeExecutePlanTask() {
  return async (
    _ctx: ReplContext,
    _input: string,
    task: string,
    _target: AgentTargetContext,
  ) => {
    calls.push({ name: 'plan', task, mode: String(_ctx.state.mode) });
  };
}

function makeExecuteGovernedTask(): typeof import('./governed.js').executeGovernedTask {
  return async (
    _ctx: ReplContext,
    _input: string,
    task: string,
    _target: AgentTargetContext,
    variant?: string,
  ) => {
    calls.push({ name: 'governed', task, variant, mode: String(_ctx.state.mode) });
    return undefined;
  };
}

function makeLoadSessionIdentity() {
  return async () => '# Babel — test session identity';
}

// ─── ReplContext factory ──────────────────────────────────────────────────────

function makeTarget(root = process.cwd()): AgentTargetContext {
  return {
    targetRoot: root,
    workspaceRoot: null,
    project: null,
    source: 'cwd' as const,
    cwd: root,
  };
}

interface MakeContextOptions {
  mode?: string;
  lastAssistantAnswer?: string | null;
  lastAssistantStatus?: string | null;
  lastResolvedTask?: string | null;
  lastTargetRoot?: string | null;
  lastWorkspaceRoot?: string | null;
  targetOverrideRoot?: string | null;
  project?: string;
}

function makeContext(opts: MakeContextOptions = {}): ReplContext {
  const ctx = Object.create(null) as ReplContext;

  ctx.state = {
    mode: (opts.mode as 'chat' | 'chat-headless' | 'plan' | 'deep') ?? 'chat',
    router: 'v9' as const,
    project: (opts.project ?? undefined) as unknown as string,
    costTotals: {
      totalCostUSD: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalTokens: 0,
    },
    turnCount: 0,
  };

  ctx.isRunning = false;
  ctx.verboseMode = false;
  ctx.projectSettingsApplied = false;
  ctx.lastRunDir = null;
  ctx.lastRunTranscript = null;
  ctx.currentStageIdx = 0;

  ctx.interactiveSessionId = 'test-session-1';
  ctx.interactiveSessionDir = '/tmp/babel-test-sessions/session-1';
  ctx.interactiveTranscriptPath = '/tmp/babel-test-sessions/session-1/transcript.json';

  ctx.turnCounter = 0;
  ctx.turns = [];
  ctx.lastAssistantAnswer = opts.lastAssistantAnswer ?? null;
  ctx.lastAssistantNext = null;
  ctx.lastAssistantStatus = opts.lastAssistantStatus ?? null;
  ctx.lastResolvedTask = opts.lastResolvedTask ?? null;
  ctx.lastSessionRunDir = null;

  ctx.lastTargetRoot = opts.lastTargetRoot ?? null;
  ctx.lastWorkspaceRoot = opts.lastWorkspaceRoot ?? null;
  ctx.targetOverrideRoot = opts.targetOverrideRoot ?? null;

  ctx.sessionIdentity = null;
  ctx.sessionIdentityRoot = null;

  ctx.logBuffer = [];
  ctx.pasteBuffer = [];
  ctx.inPaste = false;

  ctx.chatEngine = undefined;
  ctx.screenManager = undefined;

  ctx.rl = {
    pause: () => undefined,
    resume: () => undefined,
    prompt: () => undefined,
    on: () => undefined,
    once: () => undefined,
    off: () => undefined,
    removeAllListeners: () => undefined,
    listeners: () => [],
    listenerCount: () => 0,
    eventNames: () => [],
    rawListeners: () => [],
    getMaxListeners: () => 10,
    setMaxListeners: () => undefined,
    prependListener: () => undefined,
    prependOnceListener: () => undefined,
  } as unknown as ReplContext['rl'];

  ctx.printIdleHeader = () => {};
  ctx.renderTurnStatusBar = () => {};
  ctx.saveSessionState = () => {};
  ctx.resolveSessionModel = () => {};
  ctx.appendTurn = (_turn) => {
    ctx.turnCounter++;
    ctx.turns.push({
      schema_version: 1,
      turn_id: ctx.turnCounter,
      ts: new Date().toISOString(),
      role: _turn.role,
      ...(_turn.input !== undefined ? { input: _turn.input } : {}),
      answer: _turn.answer ?? '',
      run_dir: _turn.run_dir ?? null,
      target_root: _turn.target_root ?? null,
      workspace_root: _turn.workspace_root ?? null,
    });
    return ctx.turns[ctx.turns.length - 1]!;
  };
  ctx.beginShellTurn = (turnId) => {
    shellEvents.push({ type: 'begin', turnId });
  };
  (ctx as ReplContext & { settleShellTurn?: () => void }).settleShellTurn = () => {
    shellEvents.push({ type: 'settle' });
  };
  ctx.resolveCurrentTarget = () => makeTarget();
  ctx.exit = () => {};

  return ctx;
}

// ─── Test deps ────────────────────────────────────────────────────────────────

const testDeps = {
  executeChatTask: makeExecuteChatTask(),
  executePlanTask: makeExecutePlanTask(),
  executeGovernedTask: makeExecuteGovernedTask(),
  loadSessionIdentity: makeLoadSessionIdentity(),
};

// ─── Module under test ────────────────────────────────────────────────────────

let executeTask!: typeof import('./dispatch.js').executeTask;
let handleAmbiguousConfirmation!: typeof import('./dispatch.js').handleAmbiguousConfirmation;

async function loadDispatch() {
  const mod = await import('./dispatch.js');
  executeTask = mod.executeTask;
  handleAmbiguousConfirmation = mod.handleAmbiguousConfirmation;
}

test('a first unscoped PR review keeps the draft without starting work outside a repository', async t => {
  await loadDispatch()
  const ctx = makeContext()
  const notices: string[] = []
  let draft = ''
  ctx.shellRuntime = { store: { epoch: 1 }, appendNotice: (text: string) => notices.push(text) } as unknown as ReplContext['shellRuntime']
  ctx.showUnsentDraft = () => {}
  Object.assign(ctx.rl, { setInputText: (text: string) => { draft = text } })
  const root = mkdtempSync(join(tmpdir(), 'babel-unscoped-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  ctx.resolveCurrentTarget = () => makeTarget(root)
  calls.length = 0
  for (const input of ['Can you review my current open PRs?', 'Could you  review my open PRs?',
    'List\nopen pull requests', 'Review the PR', 'Check a pull request']) {
    notices.length = 0
    await executeTask(ctx, input, testDeps)
    assert.equal(draft, input)
    assert.equal(calls.length, 0)
    assert.equal(ctx.turns.length, 0)
    assert.match(notices.join(' '), /F2.*repository name/)
  }
  await executeTask(ctx, 'Review open PRs in org/example', testDeps)
  assert.equal(calls.length, 1)
  calls.length = 0
})

test('linked governance parent stops before identity or inference and keeps a recoverable draft', async t => {
  await loadDispatch()
  const base = mkdtempSync(join(tmpdir(), 'babel-parent-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const folder = join(base, 'browse')
  const project = join(folder, 'project')
  mkdirSync(project, { recursive: true })
  mkdirSync(join(project, '.agents'))
  symlinkSync(join(project, '.agents'), join(folder, '.agents'), process.platform === 'win32' ? 'junction' : 'dir')
  const ctx = makeContext()
  const notices: string[] = []
  let draft = ''
  ctx.shellRuntime = { store: { epoch: 1 }, appendNotice: (text: string) => notices.push(text) } as unknown as ReplContext['shellRuntime']
  ctx.showUnsentDraft = (_, action) => assert.equal(action, 'project')
  Object.assign(ctx.rl, { setInputText: (text: string) => { draft = text } })
  ctx.resolveCurrentTarget = () => makeTarget(folder)
  const task = 'what is this folder about?'
  await executeTask(ctx, task, { ...testDeps, loadSessionIdentity: async () => assert.fail('no identity') })
  assert.equal(draft, task)
  assert.equal(ctx.turns.length, 0)
  assert.match(notices.join(' '), /agents.*not sent.*F2/)
  let greeting = ''
  await executeTask(ctx, 'hello?', { ...testDeps, executeChatTask: async (_, input) => { greeting = input } })
  assert.equal(greeting, 'hello?')
  await executeTask(ctx, task, { ...testDeps, loadSessionIdentity: async () => assert.fail('still blocked') })
  ctx.resolveCurrentTarget = () => makeTarget(project)
  let sent = ''
  await executeTask(ctx, task, { ...testDeps, executeChatTask: async (_, input) => { sent = input } })
  assert.equal(sent, task)
})

test('PR requests inside nested packages keep the selected execution root', async t => {
  await loadDispatch()
  for (const linked of [false, true]) {
    const root = mkdtempSync(join(tmpdir(), 'babel-subproject-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const folder = join(root, 'packages', 'cli')
    mkdirSync(folder, { recursive: true })
    if (linked) writeFileSync(join(root, '.git'), 'gitdir: synthetic')
    else mkdirSync(join(root, '.git'))
    const ctx = makeContext()
    ctx.resolveCurrentTarget = () => makeTarget(folder)
    ctx.shellRuntime = { store: { epoch: 1 }, appendNotice: () => {} } as unknown as ReplContext['shellRuntime']
    ctx.showUnsentDraft = () => assert.fail('already in a repository')
    let target = ''
    await executeTask(ctx, 'review open PRs', {
      ...testDeps, executeChatTask: async (_ctx, _input, _task, selected) => { target = selected.targetRoot },
    })
    assert.equal(target, folder)
  }
})

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('executeTask dispatch routing', { concurrency: 1 }, () => {
  test.beforeEach(async () => {
    resetCalls();
    await loadDispatch();
  });

  test('a submitted line correlates acceptance and chat loading before settlement', async t => {
    const { channel } = await import('node:diagnostics_channel');
    const { executeTaskAndDrainQueue } = await import('../repl/replLoop.js');
    const bus = channel('babel.interactive.turn');
    const stages: string[] = [];
    const observe = (value: unknown) => { stages.push((value as { stage: string }).stage); };
    bus.subscribe(observe);
    t.after(() => { bus.unsubscribe(observe); });
    const ctx = makeContext({ mode: 'chat' });
    await executeTaskAndDrainQueue(ctx, { executeTask: input => executeTask(ctx, input, testDeps) }, 'hello?');
    assert.equal(calls.length, 1);
    assert.deepEqual(stages, ['line', 'dispatch', 'target', 'identity', 'accepted', 'chatLoaded', 'settled']);
  });

  // ── Chat mode ─────────────────────────────────────────────────────────────

  test('a successor cannot enter while the first task is preparing', async () => {
    const ctx = makeContext({ mode: 'chat' }); let release!: () => void; let started!: () => void
    const entered = new Promise<void>(resolve => { started = resolve })
    const pending = new Promise<void>(resolve => { release = resolve })
    const deps = { ...testDeps, loadSessionIdentity: async () => { started(); await pending; return 'fixture identity' } }
    const first = executeTask(ctx, 'first task', deps)
    await entered
    const second = executeTask(ctx, 'second task', deps).then(() => null, error => error)
    release(); await first
    const error = await second
    assert.match(String(error?.message), /active.*settle/i)
    assert.equal(calls.length, 1)
  });

  test('stopping preparation prevents execution and releases its own owner', async () => {
    const { handleCancelTurn } = await import('../commands/review.js')
    const ctx = makeContext({ mode: 'chat' }); let release!: () => void; let started!: () => void
    const entered = new Promise<void>(resolve => { started = resolve })
    const pending = new Promise<void>(resolve => { release = resolve })
    const deps = { ...testDeps, loadSessionIdentity: async () => { started(); await pending; return 'fixture identity' } }
    const first = executeTask(ctx, 'first task', deps).then(() => null, error => error)
    await entered; assert.equal(typeof ctx.cancelActiveRun, 'function'); handleCancelTurn(ctx); release()
    const failure = await first
    assert.match(String(failure?.message), /preparation was cancelled/i)
    assert.equal(ctx.turns.length, 0)
    assert.equal(calls.length, 0); assert.equal(ctx.preparingRun, false); assert.equal(ctx.cancelActiveRun, undefined)
    await executeTask(ctx, 'next task', testDeps); assert.equal(calls.length, 1)
  });

  test('shows the turn before engine selection and honors cancellation during loading', async t => {
    const ctx = makeContext({ mode: 'chat' });
    const events: string[] = [];
    ctx.beginShellTurn = () => { events.push('begin'); };
    ctx.shellHost = { renderNow: () => events.push('paint') } as unknown as ReplContext['shellHost'];
    ctx.settleShellTurn = outcome => { events.push(String(outcome)); };
    await assert.rejects(executeTask(ctx, 'first task', {
      ...testDeps,
      get executeChatTask() {
        events.push('load');
        ctx.cancelActiveRun?.();
        return testDeps.executeChatTask;
      },
    }), /preparation was cancelled/i);
    assert.deepEqual(events, ['begin', 'paint', 'load', 'cancelled']);
    assert.equal(calls.length, 0);
    assert.equal(ctx.preparingRun, false);
    assert.equal(ctx.cancelActiveRun, undefined);
    const root = mkdtempSync(join(tmpdir(), 'babel-cancel-scope-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    ctx.resolveCurrentTarget = () => makeTarget(root)
    let draft = ''
    const notices: string[] = []
    ctx.shellRuntime = { store: { epoch: 1 }, appendNotice: (text: string) => notices.push(text) } as unknown as ReplContext['shellRuntime']
    ctx.showUnsentDraft = text => { draft = text }
    await executeTask(ctx, 'Review open PRs', testDeps)
    assert.equal(draft, 'Review open PRs')
    assert.match(notices.join(' '), /Which repository/)
    assert.equal(calls.length, 0)
    await executeTask(ctx, 'next task', testDeps);
    assert.equal(calls.length, 1);
  });

  test('chat mode routes plain input to executeChatTask', async () => {
    const ctx = makeContext({ mode: 'chat' });
    await executeTask(ctx, 'what is git status?', testDeps);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.name, 'chat');
    assert.equal(calls[0]?.task, 'what is git status?');
    assert.equal(calls[0]?.mode, 'chat');
    assert.deepEqual(shellEvents.map((event) => event.type), ['begin', 'settle']);
  });

  test('chat mode routes follow-up input to executeChatTask', async () => {
    const ctx = makeContext({
      mode: 'chat',
      lastAssistantAnswer: 'The sky is blue.',
      lastAssistantStatus: 'ANSWER_READY',
    });
    await executeTask(ctx, 'explain further', testDeps);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.name, 'chat');
  });

  test('chat mode + "babel deep" routes to executeGovernedTask with variant=deep', async () => {
    const ctx = makeContext({ mode: 'chat' });
    await executeTask(ctx, 'babel deep refactor the auth module', testDeps);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.name, 'governed');
    assert.equal(calls[0]?.variant, 'deep');
  });

  // ── Chat-headless mode ─────────────────────────────────────────────────────

  test('chat-headless mode routes plain input to executeChatTask', async () => {
    const ctx = makeContext({ mode: 'chat-headless' });
    await executeTask(ctx, 'run benchmark', testDeps);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.name, 'chat');
    assert.equal(calls[0]?.task, 'run benchmark');
    assert.equal(calls[0]?.mode, 'chat-headless');
  });

  test('chat-headless mode + "babel deep" routes to executeGovernedTask with variant=deep', async () => {
    const ctx = makeContext({ mode: 'chat-headless' });
    await executeTask(ctx, 'babel deep refactor the auth module', testDeps);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.name, 'governed');
    assert.equal(calls[0]?.variant, 'deep');
  });

  // ── Plan mode ─────────────────────────────────────────────────────────────

  test('plan mode routes to executePlanTask', async () => {
    const ctx = makeContext({ mode: 'plan' });
    await executeTask(ctx, 'add a logout button', testDeps);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.name, 'plan');
    assert.equal(calls[0]?.task, 'add a logout button');
    assert.deepEqual(shellEvents.map((event) => event.type), ['begin', 'settle']);
  });

  test('plan mode + "babel deep" routes to executeGovernedTask (lane check precedes mode check)', async () => {
    // The lane check at dispatch.ts:79 ('deep') precedes the mode check at :84 ('plan').
    // An explicit daily command "babel deep ..." sets lane='deep', which routes to
    // executeGovernedTask before the plan-mode guard is reached. This is correct:
    // the user explicitly asked for the deep pipeline.
    const ctx = makeContext({ mode: 'plan' });
    await executeTask(ctx, 'babel deep restructure the database', testDeps);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.name, 'governed');
    assert.equal(calls[0]?.variant, 'deep');
  });

  // ── Deep mode ─────────────────────────────────────────────────────────────

  test('deep mode routes to executeGovernedTask', async () => {
    const ctx = makeContext({ mode: 'deep' });
    await executeTask(ctx, 'build the authentication system', testDeps);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.name, 'governed');
    assert.deepEqual(shellEvents.map((event) => event.type), ['begin', 'settle']);
  });

  test('deep mode + "babel deep" routes to executeGovernedTask with variant=deep', async () => {
    const ctx = makeContext({ mode: 'deep' });
    await executeTask(ctx, 'babel deep optimize the query', testDeps);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.name, 'governed');
    assert.equal(calls[0]?.variant, 'deep');
  });

  // ── Ambiguous confirmation ────────────────────────────────────────────────

  test('ambiguous_confirmation lane blocks with no execution engine called', async () => {
    const ctx = makeContext({
      mode: 'chat',
      lastAssistantAnswer: 'I can help with that.',
      lastAssistantStatus: 'ANSWER_READY',
    });
    // "yes" with prior answer + ANSWER_READY status (not in APPROVAL_READY_STATUSES)
    // → classifyInteractiveLane returns 'ambiguous_confirmation'
    await executeTask(ctx, 'yes', testDeps);

    assert.equal(calls.length, 0, 'no execution engine should be called');
    assert.equal(ctx.state.lastRunUserStatus, 'blocked');
    assert.deepEqual(shellEvents, [], 'ambiguous confirmation must not activate a shell turn');
  });

  // ── Empty task guard ──────────────────────────────────────────────────────

  test('empty task prints help and sets blocked status', async () => {
    const ctx = makeContext({ mode: 'chat' });
    const writes: string[] = [];
    const origLog = console.log;
    console.log = ((line?: unknown) => {
      writes.push(String(line ?? ''));
    }) as typeof console.log;
    try {
      await executeTask(ctx, '', testDeps);
      assert.equal(ctx.state.lastRunUserStatus, 'blocked');
      assert.ok(
        writes.some((l) => l.includes('babel') && l.includes('task text')),
        'should print help message referencing babel task text',
      );
      assert.equal(calls.length, 0);
    } finally {
      console.log = origLog;
    }
  });

  test('empty explicit task does not activate or settle a shell turn', async () => {
    const ctx = makeContext({ mode: 'chat' });
    await executeTask(ctx, 'babel   ', testDeps);
    assert.deepEqual(shellEvents, []);
  });

  test('pre-execution preparation failure does not activate a shell turn', async () => {
    const ctx = makeContext({ mode: 'chat' });
    await assert.rejects(
      executeTask(ctx, 'prepare this task', {
        ...testDeps,
        loadSessionIdentity: async () => {
          throw new Error('identity preparation failed');
        },
      }),
      /identity preparation failed/,
    );
    assert.equal(ctx.turns.length, 0)
    assert.deepEqual(shellEvents, []);
  });

  test('accepted executor exception settles the shell turn exactly once', async () => {
    const ctx = makeContext({ mode: 'chat' });
    await assert.rejects(
      executeTask(ctx, 'throw during execution', {
        ...testDeps,
        executeChatTask: async () => {
          throw new Error('execution failed');
        },
      }),
      /execution failed/,
    );
    assert.deepEqual(shellEvents.map((event) => event.type), ['begin', 'settle']);
  });

  test('queued follow-up executions drain byte-for-byte into dispatch with their own accepted lifecycle', async (t) => {
    const { clearComposerQueue, enqueueComposerMessage } = await import('../../ui/composerQueue.js');
    const { drainQueuedTasks } = await import('../repl/replLoop.js');
    const ctx = makeContext({ mode: 'chat', lastAssistantAnswer: 'Previous answer', lastAssistantStatus: 'ANSWER_READY' });
    const queued = ['  continue  ', '  also inspect src/検索.ts  \n  [Pasted Content 1200 chars]  '];
    clearComposerQueue();
    t.after(clearComposerQueue);
    for (const input of queued) assert.equal(enqueueComposerMessage(input), true);
    await drainQueuedTasks(ctx, { executeTask: input => executeTask(ctx, input, testDeps) });
    assert.deepEqual(calls.map(call => call.task), queued);
    assert.deepEqual(ctx.turns.map(turn => turn.input), queued);
    assert.deepEqual(shellEvents.map((event) => event.type), [
      'begin', 'settle', 'begin', 'settle',
    ]);
  });

  // ── Fallthrough legacy governed ───────────────────────────────────────────

  test('unknown mode fallthrough to executeGovernedTask', async () => {
    const ctx = makeContext();
    (ctx.state as unknown as Record<string, unknown>).mode = 'unknown';
    await executeTask(ctx, 'some task', testDeps);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.name, 'governed');
    assert.equal(calls[0]?.variant, undefined);
  });

  // ── Turn tracking ─────────────────────────────────────────────────────────

  test('appends user turn before routing', async () => {
    const ctx = makeContext({ mode: 'chat' });
    assert.equal(ctx.turns.length, 0);
    await executeTask(ctx, 'hello world', testDeps);
    assert.equal(ctx.turns.length, 1);
    assert.equal(ctx.turns[0]?.role, 'user');
    assert.equal(ctx.turns[0]?.input, 'hello world');
  });

  test('appends turn with task and target_root fields', async () => {
    const ctx = makeContext({ mode: 'chat' });
    await executeTask(ctx, 'explain this code', testDeps);
    assert.equal(ctx.turns.length, 1);
    assert.equal(ctx.turns[0]?.target_root, process.cwd());
  });

  // ── saveSessionState in finally ───────────────────────────────────────────

  test('calls saveSessionState in finally (success path)', async () => {
    let saved = false;
    const ctx = makeContext({ mode: 'chat' });
    ctx.saveSessionState = () => { saved = true; };
    await executeTask(ctx, 'test', testDeps);
    assert.equal(saved, true);
  });

  test('calls saveSessionState in finally (error path)', async () => {
    let saved = false;
    const ctx = makeContext({ mode: 'chat' });
    ctx.saveSessionState = () => { saved = true; };
    ctx.resolveCurrentTarget = () => {
      throw new Error('target resolution failure');
    };
    try {
      await executeTask(ctx, 'test', testDeps);
    } catch {
      // expected — target resolution throws
    }
    assert.equal(saved, true);
  });
});

// ─── handleAmbiguousConfirmation ──────────────────────────────────────────────

describe('handleAmbiguousConfirmation', () => {
  test('sets lastRunUserStatus to blocked', async () => {
    await loadDispatch();
    const ctx = makeContext({ mode: 'chat' });
    const target = makeTarget();
    const writes: string[] = [];
    const origLog = console.log;
    console.log = ((line?: unknown) => { writes.push(String(line ?? '')); }) as typeof console.log;
    try {
      handleAmbiguousConfirmation(ctx, 'yes', target);
      assert.equal(ctx.state.lastRunUserStatus, 'blocked');
      assert.ok(
        writes.some((l) => l.includes('babel')),
        'should output message referencing babel',
      );
    } finally {
      console.log = origLog;
    }
  });

  test('appends assistant turn with blocked message', async () => {
    await loadDispatch();
    const ctx = makeContext({ mode: 'chat' });
    const target = makeTarget();
    handleAmbiguousConfirmation(ctx, 'ok', target);
    const assistantTurn = ctx.turns.find((t) => t.role === 'assistant');
    assert.ok(assistantTurn, 'should append an assistant turn');
    assert.ok(
      assistantTurn?.answer?.includes('babel'),
      'answer should include babel reference',
    );
  });
});
