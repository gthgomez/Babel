import { resolveRuntimeUserStateRoot } from '../config/runtimePaths.js';
// ─── Session Persistence ──────────────────────────────────────────────────────
// Extracted from interactive.ts — session state save/load, model resolution,
// and cost total tracking. All functions take ReplContext as first param.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { globalCostTracker } from '../services/costTracker.js';
import { MODE_ALIAS_TO_RUNTIME } from './types.js';
import { VALID_MODES } from '../cli/constants.js';
import {
  resolveModelByKey,
  resolveOpenRouterDeepSeekBackendKey,
} from '../modelPolicy.js';
import { resolveChatModelPolicy, isOfflineChatMode } from '../agent/chatModelPolicy.js';
import { accentBright } from '../ui/theme.js';
import { saveTokenHistory, loadTokenHistory } from '../ui/tokenHistory.js';
import type { ReplContext } from './context.js';
import type { SessionState } from './types.js';

export function updateCostTotals(ctx: ReplContext): void {
  const summary = globalCostTracker.getSessionSummary();
  ctx.state.costTotals = {
    totalCostUSD: summary.totalCostUSD,
    ...(summary.knownCostUSD !== undefined ? { knownCostUSD: summary.knownCostUSD } : {}),
    ...(summary.estimatedCostUSD !== undefined ? { estimatedCostUSD: summary.estimatedCostUSD } : {}),
    ...(summary.reportedCostUSD !== undefined ? { reportedCostUSD: summary.reportedCostUSD } : {}),
    ...(summary.costEstimates !== undefined ? { costEstimates: summary.costEstimates } : {}),
    ...(summary.usageComplete !== undefined ? { usageComplete: summary.usageComplete } : {}),
    ...(summary.costComplete !== undefined ? { costComplete: summary.costComplete } : {}),
    completeCostUSD: summary.completeCostUSD ?? null,
    unknownChargeCount: summary.unknownChargeCount ?? 0,
    totalInputTokens: summary.totalInputTokens,
    totalOutputTokens: summary.totalOutputTokens,
    totalTokens: summary.totalTokens,
    ...(summary.totalCacheHitTokens !== undefined ? { totalCacheHitTokens: summary.totalCacheHitTokens } : {}),
    ...(summary.totalCacheMissTokens !== undefined ? { totalCacheMissTokens: summary.totalCacheMissTokens } : {}),
    ...(summary.modelBreakdown !== undefined ? { modelBreakdown: summary.modelBreakdown } : {}),
    projectSessionId: globalCostTracker.getProjectSessionId(),
    ...(globalCostTracker.isSessionProjectionComplete()
      ? {
          accountedChargeIds: globalCostTracker.getSessionChargeIds(),
          chargeObservations: globalCostTracker.getSessionChargeObservations(),
        } : {}),
  };
}

export function saveSessionState(ctx: ReplContext): void {
  updateCostTotals(ctx);
  const sessionDir = resolveRuntimeUserStateRoot();
  const sessionFile = path.join(sessionDir, 'session.json');
  try {
    fs.mkdirSync(sessionDir, { recursive: true });
    const state = {
      ...ctx.state,
      lastTask: ctx.lastResolvedTask ?? undefined,
      lastAnswer: ctx.lastAssistantAnswer,
      lastRunDir: ctx.lastRunDir,
      turnCount: ctx.turnCounter,
      timestamp: new Date().toISOString(),
    };
    const tmpFile = sessionFile + '.tmp';
    fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), 'utf-8');
    fs.renameSync(tmpFile, sessionFile);
    saveTokenHistory(path.join(resolveRuntimeUserStateRoot(), 'token-history.json'));
  } catch {
    // Best-effort — silent if home dir is unwritable
  }
}

export function loadSessionState(): SessionState | null {
  const sessionFile = path.join(resolveRuntimeUserStateRoot(), 'session.json');
  try {
    if (!fs.existsSync(sessionFile)) return null;
    const raw = fs.readFileSync(sessionFile, 'utf-8');
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    if (typeof parsed.mode !== 'string') return null;
    const normalized = MODE_ALIAS_TO_RUNTIME[parsed.mode];
    if (normalized && VALID_MODES.includes(normalized)) {
      parsed.mode = normalized;
    } else if (!VALID_MODES.includes(parsed.mode)) {
      parsed.mode = 'chat';
    }
    loadTokenHistory(path.join(resolveRuntimeUserStateRoot(), 'token-history.json'));
    return parsed as SessionState;
  } catch {
    return null;
  }
}

export function restoreSessionState(ctx: ReplContext, saved: SessionState): void {
  ctx.state = {
    ...saved,
    lastRunUserStatus: 'ready',
  };
  ctx.lastAssistantAnswer = saved.lastAnswer ?? null;
  ctx.lastResolvedTask = saved.lastTask ?? null;
  ctx.lastRunDir = saved.lastRunDir ?? null;
  ctx.turnCounter = saved.turnCount ?? 0;
  if (saved.reasoningEffort && process.env['BABEL_REASONING_EFFORT'] === undefined) {
    process.env['BABEL_REASONING_EFFORT'] = saved.reasoningEffort;
  }
  if (saved.costTotals) {
    globalCostTracker.restoreSessionCost(saved.costTotals);
  }
  const summary = globalCostTracker.getSessionSummary();
  const costText = [
    `$${(summary.knownCostUSD ?? summary.totalCostUSD).toFixed(4)} known subtotal`,
    ...(summary.estimatedCostUSD ? [`$${summary.estimatedCostUSD.toFixed(4)} usage estimate`] : []),
    ...(summary.reportedCostUSD !== undefined
      ? [`$${summary.reportedCostUSD.toFixed(4)} provider-reported subtotal`] : []),
    ...(summary.unknownChargeCount ? [`${summary.unknownChargeCount} unpriced charge(s)`] : []),
    ...(summary.completeCostUSD === null ? ['cost incomplete'] : []),
  ].join('; ');
  console.log(`\n  Session restored — ${saved.turnCount ?? 0} turns, ${costText}.\n`);
}

export function resolveSessionModel(ctx: ReplContext): void {
  if (!ctx.state.model) return;
  try {
    const requestedKey = ctx.state.model;
    const resolved = resolveChatModelPolicy({ model: requestedKey }).policy;
    if (!isOfflineChatMode()) {
      ctx.state.model = resolved.resolvedBackendKey;
    }
    ctx.state.resolvedModelId = resolved.providerModelId;
    ctx.state = {
      ...ctx.state,
      ...(resolved.approximateCostPerRunUsd !== undefined
        ? { approximateCostPerRunUsd: resolved.approximateCostPerRunUsd }
        : {}),
    };
  } catch (error: any) {
    console.log(`${accentBright('\n  Policy Error:')} ${error.message}`);
    delete (ctx.state as any).model;
    delete (ctx.state as any).resolvedModelId;
    delete (ctx.state as any).approximateCostPerRunUsd;
  }
}
