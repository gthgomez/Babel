// ─── Config / Display Command Handlers ───────────────────────────────────────
// Extracted from interactive.ts handleCommand switch.
// Each function receives ctx: ReplContext as first parameter.

import * as fs from 'node:fs';
import * as path from 'node:path';

import type { ReplContext } from '../context.js';
import { connectionStatus, selectedConnectionModel } from '../../services/connectionSettings.js';
import {
  resolveModelAlias,
  describeVisibleMode,
  MODE_DESCRIPTIONS,
  MODE_ALIAS_TO_RUNTIME,
  MODEL_ALIASES,
} from '../types.js';
import {
  resolveModelByKey,
  getAvailableModels,
  resolveOpenRouterDeepSeekBackendKey,
} from '../../modelPolicy.js';
import { isOfflineChatMode } from '../../agent/chatModelPolicy.js';
import { normalizeReasoningEffort, REASONING_EFFORT_LEVELS } from '../../runners/reasoningEffort.js';
import { globalCostTracker } from '../../services/costTracker.js';
import { formatUsageCost } from '../../cli/usageCost.js';
import { VALID_MODES } from '../../cli/constants.js';
import { getRecentRuns } from '../utils.js';
import {
  renderModelDetail,
  renderModelHealth,
  renderModelWhy,
  resolveModelSnapshot,
  resetModelSnapshotCache,
  renderAvailableModelsTable,
} from './modelDetail.js';
import { formatModelPricing } from './modelCatalog.js';
import { wrapPrefixedBlock } from '../../ui/textLayout.js';
import { loadInspectBundle, buildInspectRunView } from '../../inspect/loaders.js';
import { renderInspectRun } from '../../ui/inspection.js';
import {
  accentBright,
  muted,
  primary,
  warning,
  padRight,
  truncate,
  hyperlinkFile,
  getTerminalWidth,
} from '../../ui/theme.js';
import { enableNotifications, disableNotifications } from '../../ui/notifications.js';
import {
  normalizeChatOperatorMode,
  OPERATOR_MODE_HELP,
  operatorModeImpliesDryRun,
} from '../../agent/planExecuteMode.js';

// ── Session control ──────────────────────────────────────────────────────────

export function handleClear(ctx: ReplContext, _args: string[]): void {
  if (ctx.shellHost && ctx.clearHostedShell) {
    ctx.clearHostedShell();
    return;
  }
  process.stdout.write('\x1bc');
}

export function handleHeader(ctx: ReplContext, _args: string[]): void {
  ctx.printIdleHeader();
}

export function handleVerbose(ctx: ReplContext, _args: string[]): void {
  ctx.verboseMode = !ctx.verboseMode;
  ctx.saveSessionState();
  console.log(
    primary(`\n  Verbose log mode: ${ctx.verboseMode ? accentBright('ON') : muted('off')}`),
  );
}

export function handleCompact(ctx: ReplContext, args: string[]): void {
  if (args[0] === 'on') {
    ctx.state.compactMode = 'on';
    console.log(primary('\n  Compact mode: ON — conversational renderer for all modes'));
  } else if (args[0] === 'off') {
    ctx.state.compactMode = 'off';
    console.log(primary('\n  Compact mode: OFF — waterfall HUD for all modes'));
  } else {
    // Toggle: unset -> on, on -> off, off -> unset (auto)
    if (ctx.state.compactMode === 'on') {
      ctx.state.compactMode = 'off';
      console.log(
        primary(`\n  Compact mode: ${accentBright('OFF')}  ${muted('waterfall for all modes')}`),
      );
    } else if (ctx.state.compactMode === 'off') {
      delete ctx.state.compactMode;
      console.log(
        primary(
          `\n  Compact mode: ${accentBright('auto')}  ${muted('chat=conversational, plan/deep=waterfall')}`,
        ),
      );
    } else {
      ctx.state.compactMode = 'on';
      console.log(
        primary(
          `\n  Compact mode: ${accentBright('ON')}  ${muted('conversational for all modes')}`,
        ),
      );
    }
  }
  ctx.saveSessionState();
}

export function handleNotifications(_ctx: ReplContext, args: string[]): void {
  if (args[0] === 'off') {
    disableNotifications();
    console.log(primary('\n  Desktop notifications: OFF'));
  } else if (args[0] === 'on') {
    enableNotifications();
    console.log(primary('\n  Desktop notifications: ON'));
  } else {
    // Toggle default behavior: currently enabled, toggle off
    disableNotifications();
    console.log(primary('\n  Desktop notifications: OFF  Use /notifications on to enable'));
  }
}

// ── Mode ─────────────────────────────────────────────────────────────────────

export function handleMode(ctx: ReplContext, args: string[]): void {
  if (args[0]) {
    const requested = args[0].toLowerCase();
    const review = args[1] === '--review' ? args[2] : requested === 'work' ? connectionStatus({}, ctx.resolveCurrentTarget().targetRoot).review.value : undefined;
    if (review && !['standard', 'thorough'].includes(review)) throw new Error('Review must be standard or thorough.');
    const workflow = requested === 'work' && review === 'thorough' ? 'deep' : MODE_ALIAS_TO_RUNTIME[requested];
    if (workflow && VALID_MODES.includes(workflow)) {
      ctx.state.mode = workflow;
      ctx.state.modeExplicit = true;
      ctx.chatEngine?.closeAdmissionStore?.();
      ctx.chatEngine = undefined;
      ctx.saveSessionState();
      console.log(primary(`\n  Workflow: ${workflow === 'chat' ? 'work' : workflow === 'deep' ? 'work (thorough review)' : workflow}`));
      return;
    }
    // Implementor operator modes (orthogonal to chat/plan/deep).
    const op = normalizeChatOperatorMode(requested);
    if (op) {
      ctx.state.operatorMode = op;
      if (operatorModeImpliesDryRun(op)) {
        process.env['BABEL_DRY_RUN'] = '1';
      // Switching workflow cannot clear an independently imposed read-only restriction.
      }
      // Force new engine so hard_plan / handoff options take effect.
      ctx.chatEngine?.closeAdmissionStore?.();
      ctx.chatEngine = undefined;
      ctx.saveSessionState();
      console.log(
        primary(
          `\n  Operator mode set to ${accentBright(op)} — ${muted(OPERATOR_MODE_HELP[op])}`,
        ),
      );
      console.log(
        muted(
          '  (Runtime surface remains chat unless you also /mode plan|deep. hard_plan blocks mutations; use a saved Plan and change the restriction explicitly before /apply.)',
        ),
      );
      return;
    }
    console.log(accentBright(`\n  Invalid workflow: "${args[0]}". Use /mode work, /mode plan, or /mode work --review thorough.`));
  } else {
    console.log(primary('\n  Available Modes:'));
    Object.entries(MODE_DESCRIPTIONS).forEach(([k, v]) =>
      console.log(`    - ${accentBright(padRight(k, 12))} ${muted(v)}`),
    );
    console.log(muted(`\n  Current: ${accentBright(describeVisibleMode(ctx.state.mode))}`));
    if (ctx.state.operatorMode) {
      console.log(muted(`  Operator: ${accentBright(ctx.state.operatorMode)}`));
    }
    console.log(muted(`  Use '/mode <name>' to switch.`));
  }
}

// ── Execute plan (implementor W1.3) ──────────────────────────────────────────

/** Legacy display text does not carry a source identity or approval. */
export function handleExecutePlan(_ctx: ReplContext, _args: string[]): never {
  throw new Error('UNSUPPORTED_OPERATION: Legacy Plan text is unsafe to execute; retain it for inspection, create a saved Plan, and use /apply <plan-id>.');
}

// ── Project ──────────────────────────────────────────────────────────────────

function refreshProjectDefaults(ctx: ReplContext): void {
  const root = ctx.resolveCurrentTarget().targetRoot;
  const status = connectionStatus({}, root);
  if (!ctx.state.modeExplicit) ctx.state.mode = status.workflow.value === 'plan' ? 'plan' : status.review.value === 'thorough' ? 'deep' : 'chat';
  if (ctx.state.modelSource === 'session' || ctx.state.modelSource === 'invocation' ||
    (!ctx.state.modelSource && ctx.state.model)) return;
  const model = selectedConnectionModel({}, root);
  delete ctx.state.model;
  delete ctx.state.connectionId;
  delete ctx.state.resolvedModelId;
  delete ctx.state.approximateCostPerRunUsd;
  if (model) ctx.state.model = model;
  if (status.connection) ctx.state.connectionId = status.connection;
  if (status.model) ctx.state.resolvedModelId = status.model;
  ctx.state.modelSource = status.modelSource;
  ctx.state.readinessState = status.state as NonNullable<typeof ctx.state.readinessState>;
  resetModelSnapshotCache();
}

export function handleProject(ctx: ReplContext, args: string[]): void {
  delete ctx.state.savedPlanId;
  if (args[0]) {
    ctx.state.project = args[0];
    refreshProjectDefaults(ctx);
    ctx.saveSessionState();
    // Invalidate stale engine so the next turn picks up the new root
    ctx.chatEngine?.closeAdmissionStore?.();
    ctx.chatEngine = undefined;
    console.log(primary(`\n  Project set to ${accentBright(args[0])}`));
  } else {
    delete (ctx.state as any).project;
    refreshProjectDefaults(ctx);
    ctx.saveSessionState();
    // Invalidate stale engine so the next turn picks up the new root
    ctx.chatEngine?.closeAdmissionStore?.();
    ctx.chatEngine = undefined;
    console.log(primary('\n  Project cleared — auto-detect enabled'));
  }
}

export function handleRetarget(ctx: ReplContext, args: string[]): void {
  delete ctx.state.savedPlanId;
  const requested = args.join(' ').trim();
  ctx.targetOverrideRoot = requested ? path.resolve(requested) : null;
  const target = ctx.resolveCurrentTarget();
  refreshProjectDefaults(ctx);
  ctx.saveSessionState();
  // Invalidate stale engine so the next turn uses the new target root
  ctx.chatEngine?.closeAdmissionStore?.();
  ctx.chatEngine = undefined;
  console.log(primary(`\n  Target set to ${accentBright(target.targetRoot)}`));
  if (!requested) {
    console.log(muted('  Override cleared; using automatic cwd/project target resolution.'));
  }
}

// ── Model ────────────────────────────────────────────────────────────────────

export function handleModel(ctx: ReplContext, args: string[]): void {
  const sub = args[0]?.toLowerCase();
  if (sub === 'show') {
    const snapshot = resolveModelSnapshot(ctx.state.model);
    if (!snapshot) {
      console.log(muted('\n  Model policy could not be resolved — run /doctor for details.'));
    } else {
      console.log(renderModelDetail(snapshot));
    }
    return;
  }
  if (sub === 'why') {
    console.log(
      renderModelWhy({
        sessionModel: ctx.state.model,
        lastRoutingLabel: ctx.lastRoutingLabel,
        lastRunDir: ctx.lastRunDir,
      }),
    );
    return;
  }
  if (sub === 'health') {
    console.log(renderModelHealth(ctx.state.model, process.env, ctx.lastRunDir));
    return;
  }
  if (sub && sub !== 'clear') {
    const requested = sub;
    try {
      // Check alias shorthand before resolving by key
      const aliasResolution = resolveModelAlias(requested);
      const targetKey = aliasResolution?.resolvedKey ?? requested;
      const explicitDirectDeepSeek = getAvailableModels().some(model => model.key === targetKey && model.entry.provider === 'deepseek' && model.entry.model_id === targetKey);
      const liveTargetKey = !isOfflineChatMode() && !explicitDirectDeepSeek
        ? resolveOpenRouterDeepSeekBackendKey(targetKey) ?? targetKey
        : targetKey;

      const resolved = resolveModelByKey({ key: liveTargetKey });
      ctx.state.model = resolved.resolvedBackendKey;
      ctx.state.resolvedModelId = resolved.providerModelId;
      ctx.state = {
        ...ctx.state,
        ...(resolved.approximateCostPerRunUsd !== undefined
          ? { approximateCostPerRunUsd: resolved.approximateCostPerRunUsd }
          : {}),
      };
      ctx.saveSessionState();
      resetModelSnapshotCache();

      // Invalidate stale engine so the next turn uses the new model/provider
      ctx.chatEngine?.closeAdmissionStore?.();
      ctx.chatEngine = undefined;

      // Warn if the required API key is missing
      const keyWarnings: string[] = [];
      if (resolved.provider === 'deepseek' && !process.env['DEEPSEEK_API_KEY']) {
        keyWarnings.push('DEEPSEEK_API_KEY is not set — add it to babel-cli/.env');
      }
      if (
        resolved.provider === 'deepinfra' &&
        !process.env['DEEPINFRA_API_KEY'] &&
        !process.env['DEEPINFRA_TOKEN']
      ) {
        keyWarnings.push('DEEPINFRA_API_KEY is not set — add it to babel-cli/.env');
      }

      const aliasSuffix = aliasResolution
        ? ` ${muted(`(alias: ${aliasResolution.aliasName})`)}`
        : '';
      console.log(
        primary(
          `\n  Model set to ${accentBright(resolved.resolvedBackendKey)}${aliasSuffix} (active · ${resolved.provider})`,
        ),
      );
      const selected = getAvailableModels().find((m) => m.key === resolved.resolvedBackendKey);
      if (selected) console.log(`  ${formatModelPricing(selected.entry)}`);
      if (keyWarnings.length > 0) {
        console.log(warning(`  ⚠ ${keyWarnings.join('. ')}.`));
      }
    } catch {
      const available = renderAvailableModelsTable(getAvailableModels(), ctx.state.model);
      console.log(accentBright(`\n  Invalid model: "${requested}". Available backends:`));
      console.log(available);
    }
  } else if (args[0]?.toLowerCase() === 'clear') {
    delete (ctx.state as any).model;
    delete (ctx.state as any).resolvedModelId;
    delete (ctx.state as any).approximateCostPerRunUsd;
    ctx.saveSessionState();
    resetModelSnapshotCache();
    // Invalidate stale engine so the next turn uses route-selected model
    ctx.chatEngine?.closeAdmissionStore?.();
    ctx.chatEngine = undefined;
    console.log(primary('\n  Model cleared — route-selected enabled'));
  } else {
    // Show current model first, then available backends
    if (ctx.state.model) {
      const detail = ctx.state.resolvedModelId ? ` (${ctx.state.resolvedModelId})` : '';
      console.log(
        primary(
          `\n  Current model: ${accentBright(ctx.state.model)}${muted(detail)} (active)`,
        ),
      );
    } else {
      const snapshot = resolveModelSnapshot(undefined);
      if (snapshot) {
        console.log(
          primary(
            `\n  Current model: ${accentBright(snapshot.policy.resolvedBackendKey)} ${muted(`(auto · ${snapshot.policy.provider} → ${snapshot.policy.providerModelId})`)}`,
          ),
        );
      } else {
        console.log(muted('\n  No model set — using auto (route-selected default)'));
      }
    }
    const activeKey = ctx.state.model ?? resolveModelSnapshot(undefined)?.policy.resolvedBackendKey;
    const available = renderAvailableModelsTable(getAvailableModels(), activeKey);
    const aliases = Object.keys(MODEL_ALIASES)
      .sort()
      .map((a) => {
        const target = resolveModelAlias(a)?.resolvedKey;
        const direct = target && getAvailableModels().some(model => model.key === target && model.entry.provider === 'deepseek' && model.entry.model_id === target);
        const effective = target && !isOfflineChatMode() && !direct ? resolveOpenRouterDeepSeekBackendKey(target) ?? target : target;
        return wrapPrefixedBlock(`${a} → ${effective ?? 'unavailable'}`, { firstPrefix: '    ', continuationPrefix: '      ', width: Math.max(12, getTerminalWidth() - 1) }).join('\n');
      })
      .join('\n');
    console.log(available);
    console.log(primary('\n  Model Aliases:'));
    console.log(aliases);
    console.log(
      muted(`\n  Use '/model show|why|health' for detail, '/model <key>' or '<alias>' to select, '/model clear' to reset.`),
    );
  }
}

// ── Thinking ─────────────────────────────────────────────────────────────────

export function handleEffort(ctx: ReplContext, args: string[]): void {
  const requested = args[0]?.toLowerCase();
  if (!requested || requested === 'show' || requested === 'status') {
    const current = ctx.state.reasoningEffort ?? process.env['BABEL_REASONING_EFFORT'] ?? 'default';
    console.log(primary(`\n  Reasoning effort: ${current}`));
    console.log(muted(`  Use '/effort ${REASONING_EFFORT_LEVELS.join('|')}'.`));
    console.log(muted('  The next provider request records requested, normalized and sent values.'));
    console.log(muted('  A provider/model without verified support omits the wire field rather than guessing.'));
    return;
  }
  const normalized = normalizeReasoningEffort(requested);
  if (normalized === null) {
    console.log(muted(`\n  Invalid effort "${requested}". Use ${REASONING_EFFORT_LEVELS.join(', ')}.`));
    return;
  }
  if (normalized === 'default') {
    delete process.env['BABEL_REASONING_EFFORT'];
    delete ctx.state.reasoningEffort;
    console.log(primary('\n  Reasoning effort: provider default (wire field omitted)'));
  } else {
    process.env['BABEL_REASONING_EFFORT'] = normalized;
    ctx.state.reasoningEffort = normalized;
    console.log(primary(`\n  Reasoning effort requested: ${normalized}`));
    console.log(muted('  Transmission is capability-gated; the turn receipt records what was sent.'));
  }
  ctx.saveSessionState();
}

export function handleThinking(ctx: ReplContext, args: string[]): void {
  const sub = args[0]?.toLowerCase();
  if (sub === 'on') {
    ctx.state.thinkingCollapsed = false;
    ctx.saveSessionState();
    console.log(primary('\n  Thinking display: expanded'));
  } else if (sub === 'off') {
    ctx.state.thinkingCollapsed = true;
    ctx.saveSessionState();
    console.log(primary('\n  Thinking display: collapsed (press [T] to expand during a run)'));
  } else if (sub === 'toggle') {
    ctx.state.thinkingCollapsed = !ctx.state.thinkingCollapsed;
    ctx.saveSessionState();
    const state = ctx.state.thinkingCollapsed ? 'collapsed' : 'expanded';
    console.log(primary(`\n  Thinking display: ${state}`));
  } else {
    const state = ctx.state.thinkingCollapsed ? 'collapsed' : 'expanded';
    console.log(primary(`\n  Thinking display: ${state}`));
    console.log(muted(`  Use '/thinking on', '/thinking off', or '/thinking toggle' to change.`));
    console.log(muted(`  Press [T] during a run to toggle thinking visibility inline.`));
  }
}

// ── Runs / Inspect ───────────────────────────────────────────────────────────

export function handleRuns(_ctx: ReplContext, _args: string[]): void {
  const recent = getRecentRuns(5);
  if (recent.length === 0) {
    console.log(muted('\n  No runs found.'));
  } else {
    console.log(primary('\n  Recent Runs:'));
    recent.forEach((r, i) =>
      console.log(
        `    ${muted(String(i + 1) + '.')} ${hyperlinkFile(r, truncate(r, getTerminalWidth() - 8))}`,
      ),
    );
    console.log(muted('\n  Use /inspect to open the latest run.'));
  }
}

export function handleInspect(ctx: ReplContext, _args: string[]): void {
  const target = ctx.lastRunDir ?? getRecentRuns(1)[0];
  if (!target) {
    console.log(muted('\n  No runs to inspect.'));
  } else if (!fs.existsSync(target)) {
    console.log(muted(`\n  Run bundle not found: ${target}`));
  } else {
    const bundle = loadInspectBundle(target);
    console.log(`\n${renderInspectRun(buildInspectRunView(bundle))}\n`);
  }
}

// ── Policy / Financials ──────────────────────────────────────────────────────

export function handlePolicy(_ctx: ReplContext, _args: string[]): void {
  const models = getAvailableModels();
  console.log(primary('\n  Active Model Policy:'));
  models.forEach((m) => {
    console.log(
      `    ${accentBright(padRight(m.key, 12))} ${muted(`$${padRight((m.entry.estimated_cost_per_1m_output ?? 0).toString(), 6)}/M`)}  ${m.entry.selection_reason ? muted(m.entry.selection_reason) : ''}`,
    );
  });
}

export function handleCost(_ctx: ReplContext, _args: string[]): void {
  const summary = globalCostTracker.getSessionSummary();
  const costIncomplete = summary.costComplete === false || summary.completeCostUSD === null ||
    (summary.unknownChargeCount ?? 0) > 0;
  console.log(primary('\n  Interactive session cost (all conversations tracked in this session):'));
  console.log(
    `    ${accentBright(formatUsageCost(summary))}${costIncomplete ? '; final cost unknown' : ''}`,
  );
  console.log(primary('\n  Breakdown by Model:'));
  Object.entries(summary.modelBreakdown).forEach(([model, usage]) => {
    const shortName = model.split('/').pop() ?? model;
    const modelCost = formatUsageCost({
      totalCostUSD: usage.costUSD,
      unknownChargeCount: usage.unknownChargeCount ?? 0,
      ...(usage.completeCostUSD !== undefined ? { completeCostUSD: usage.completeCostUSD } : {}),
      ...(usage.estimatedCostUSD !== undefined ? { estimatedCostUSD: usage.estimatedCostUSD } : {}),
    });
    console.log(
      `    ${accentBright(padRight(shortName, 24))} ${muted(`In: ${usage.inputTokens.toString().padStart(8)}`)} ${muted(`Out: ${usage.outputTokens.toString().padStart(8)}`)} ${accentBright(modelCost)}`,
    );
  });
  console.log(muted('\n  Use /stats for run evidence and session stats.'));
}
