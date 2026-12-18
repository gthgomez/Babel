import assert from 'node:assert/strict';
import test from 'node:test';

import type { ReplContext } from '../context.js';
import {
  handleClear,
  handleMode,
  handleModel,
  handleProject,
  handleRetarget,
} from './config.js';
import { resolveSessionModel } from '../session.js';

function makeCtx(partial?: Partial<ReplContext>): ReplContext {
  const state: ReplContext['state'] = {
    mode: 'chat',
    router: 'v9',
    costTotals: {
      totalCostUSD: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalTokens: 0,
    },
    turnCount: 0,
    ...(partial?.state ?? {}),
  };
  return {
    chatEngine: { marker: true } as unknown as ReplContext['chatEngine'],
    state,
    saveSessionState: () => {},
    printIdleHeader: () => {},
    verboseMode: false,
    resolveCurrentTarget: () => ({
      targetRoot: process.cwd(),
      source: 'cwd',
      workspaceRoot: process.cwd(),
    }),
    ...partial,
  } as ReplContext;
}

test('handleClear preserves the live conversation engine', () => {
  const ctx = makeCtx();
  assert.ok(ctx.chatEngine);
  handleClear(ctx, []);
  assert.ok(ctx.chatEngine);
});

test('handleProject invalidates chatEngine for next-turn root/model truth', () => {
  const ctx = makeCtx();
  handleProject(ctx, ['some-project']);
  assert.equal(ctx.chatEngine, undefined);
  assert.equal(ctx.state.project, 'some-project');
});

test('handleRetarget invalidates chatEngine so tools use new root next turn', () => {
  const ctx = makeCtx();
  handleRetarget(ctx, [process.cwd()]);
  assert.equal(ctx.chatEngine, undefined);
});

test('folder selection preserves Plan and clearing a target refreshes the shell', () => {
  const ctx = makeCtx()
  ctx.state.mode = 'plan'
  ctx.state.modeExplicit = false
  const changes: Array<string | null> = []
  ctx.onTargetChanged = () => changes.push(ctx.targetOverrideRoot)
  handleRetarget(ctx, [process.cwd()], true)
  assert.equal(ctx.state.mode, 'plan')
  handleRetarget(ctx, [])
  handleProject(ctx, [])
  assert.deepEqual(changes, [process.cwd(), null, null])
})

test('project and target changes retain unqualified legacy Plan text', () => {
  for (const change of [(ctx: ReplContext) => handleProject(ctx, ['some-project']), (ctx: ReplContext) => handleRetarget(ctx, [process.cwd()])]) {
    const ctx = makeCtx(); ctx.state.pendingPlanBody = 'retained legacy Plan'; change(ctx)
    assert.equal(ctx.state.pendingPlanBody, 'retained legacy Plan')
  }
});

test('operator /mode hard-plan invalidates chatEngine for next turn', () => {
  const ctx = makeCtx();
  handleMode(ctx, ['hard-plan']);
  assert.equal(ctx.chatEngine, undefined);
  assert.equal(ctx.state.operatorMode, 'hard_plan');
});

test('/mode plan selects the read-only workflow before legacy operator aliases', () => {
  const ctx = makeCtx()
  handleMode(ctx, ['plan'])
  assert.equal(ctx.state.mode, 'plan')
  assert.equal(ctx.state.modeExplicit, true)
  assert.equal(ctx.chatEngine, undefined)
})

test('/mode work preserves the independent hard-plan restriction', () => {
  const ctx = makeCtx()
  ctx.state.operatorMode = 'hard_plan'
  handleMode(ctx, ['work'])
  assert.equal(ctx.state.mode, 'chat')
  assert.equal(ctx.state.operatorMode, 'hard_plan')
})

test('P0-C: /model invalidates chatEngine so next turn uses new provider', () => {
  const ctx = makeCtx();
  assert.ok(ctx.chatEngine);
  // clear path always invalidates even without a valid model key
  handleModel(ctx, ['clear']);
  assert.equal(ctx.chatEngine, undefined);
  assert.equal(ctx.state.model, undefined);
});

test('P0-C: /model clear leaves state ready for route-selected model', () => {
  const ctx = makeCtx({
    state: {
      mode: 'chat',
      router: 'v9',
      model: 'deepseek-v4-flash',
      costTotals: {
        totalCostUSD: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalTokens: 0,
      },
      turnCount: 0,
    },
  });
  ctx.chatEngine = { marker: true } as unknown as ReplContext['chatEngine'];
  handleModel(ctx, ['clear']);
  assert.equal(ctx.chatEngine, undefined);
  assert.equal(ctx.state.model, undefined);
});

test('live /model direct DeepSeek key retains its direct route', () => {
  const previousOffline = process.env['BABEL_OFFLINE'];
  delete process.env['BABEL_OFFLINE'];
  try {
    const ctx = makeCtx();
    handleModel(ctx, ['deepseek-v4-pro']);
    assert.equal(ctx.state.model, 'deepseek-v4-pro');
    assert.equal(ctx.state.resolvedModelId, 'deepseek-v4-pro');
  } finally {
    if (previousOffline === undefined) delete process.env['BABEL_OFFLINE'];
    else process.env['BABEL_OFFLINE'] = previousOffline;
  }
});

test('restored direct DeepSeek session state retains its provider route', () => {
  const previousOffline = process.env['BABEL_OFFLINE'];
  delete process.env['BABEL_OFFLINE'];
  try {
    const ctx = makeCtx({ state: { ...makeCtx().state, model: 'deepseek-v4-flash' } });
    resolveSessionModel(ctx);
    assert.equal(ctx.state.model, 'deepseek-v4-flash');
    assert.equal(ctx.state.resolvedModelId, 'deepseek-v4-flash');
  } finally {
    if (previousOffline === undefined) delete process.env['BABEL_OFFLINE'];
    else process.env['BABEL_OFFLINE'] = previousOffline;
  }
});
