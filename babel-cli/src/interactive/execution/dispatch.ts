import { markTurn } from '../../utils/turnDiagnostics.js';
// ─── Task Execution Dispatch ───────────────────────────────────────────────
// Extracted from interactive.ts — routes a user input to the correct execution
// engine based on lane classification and session mode.

import type { ReplContext } from '../context.js';
import { isConversationalTurnText } from '../../agent/chatEngineTaskIntent.js';
import { assertGovernanceAncestors } from '../../authority/gitGovernance.js';
import { GOVERNANCE_PATHS } from '../../authority/integrity.js';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { assertInteractiveRunAvailable } from '../context.js';
import type { AgentTargetContext } from '../../services/targetResolver.js';
import { parseInteractiveDailyCommand } from '../parsers.js';
import * as Turn from '../turns.js';
import { updateConversationMemory } from '../turns.js';
import { loadSessionIdentity } from '../identity.js';
import {
  AMBIGUOUS_CONFIRMATION_PATTERN,
  EXPLICIT_FOLLOW_UP_FIX_PATTERN,
  APPROVAL_READY_STATUSES,
} from '../types.js';
import { globalCostTracker } from '../../services/costTracker.js';
import { formatRunResultHuman } from '../../cli/structuredOutput.js';
import { primary } from '../../ui/theme.js';
import type { executeChatTask as _executeChatTask } from './chat.js';
import type { executePlanTask as _executePlanTask } from './plan.js';
import type { executeGovernedTask as _executeGovernedTask } from './governed.js';

/** Injectable dependencies for routing tests. Mirrors the ExecuteChatTaskDeps pattern. */
export interface ExecuteTaskDeps {
  executeChatTask?: typeof _executeChatTask;
  executePlanTask?: typeof _executePlanTask;
  executeGovernedTask?: typeof _executeGovernedTask;
  loadSessionIdentity?: typeof loadSessionIdentity;
}

// A nested package can be a project in its own right. Check only marker
// presence for this prompt, never expand the execution root or follow gitdir.
function hasRepositoryContext(folder: string): boolean {
  let current = resolve(folder);
  while (!existsSync(join(current, '.git'))) {
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
  return true;
}

export async function executeTask(
  ctx: ReplContext,
  input: string,
  deps?: ExecuteTaskDeps,
): Promise<void> {
  assertInteractiveRunAvailable(ctx);
  markTurn('dispatch');
  ctx.preparingRun = true;
  let preparationCancelled = false;
  const cancelPreparation = () => { preparationCancelled = true; };
  ctx.cancelActiveRun = cancelPreparation;
  const resolveIdentity = deps?.loadSessionIdentity ?? loadSessionIdentity;
  try {
    ctx.connectionReadiness?.refresh();
    if (ctx.connectionReadiness && !ctx.connectionReadiness.canSend) {
      (ctx.rl as { setInputText?: (text: string) => void }).setInputText?.(input);
      const message = `This send attempt was blocked. ${ctx.connectionReadiness.message}`;
      if (ctx.shellRuntime && ctx.showUnsentDraft) ctx.showUnsentDraft(input);
      else if (ctx.shellRuntime) ctx.shellRuntime.appendNotice(message);
      else console.log(message);
      return;
    }
    if (!ctx.connectionReadiness && (ctx.state.readinessState === 'setup_required' || ctx.state.readinessState === 'action_required')) {
      console.log('Action required: run /setup to choose a provider, enter a key if needed, and pick a default model. Use /provider status for details.');
      return;
    }
    const explicitDailyCommand = parseInteractiveDailyCommand(input);
    const emptyExplicitTask = /^(?:bl|babel)\s*$/i.test(input.trim());
    // Phase 4A: Deprecation warning for `bl` prefix in REPL (CLI already blocks it)
    if (explicitDailyCommand?.prefix === 'bl') {
      console.warn(
        '[DEPRECATED] `bl` prefix is deprecated. Use `babel` instead. Continuing with babel prefix.',
      );
    }
    const lane = explicitDailyCommand?.verb ?? Turn.classifyInteractiveLane(ctx, input);
    const chatOwnsConversation = lane !== 'deep' &&
      (ctx.state.mode === 'chat' || ctx.state.mode === 'chat-headless');
    const resolvedTask = explicitDailyCommand
      ? explicitDailyCommand.task
      : Turn.resolveInteractiveTask(ctx, input, chatOwnsConversation);
    const currentTarget = ctx.resolveCurrentTarget();
    markTurn('target');
    const target =
      Turn.isFollowUpInput(ctx, input) && !ctx.targetOverrideRoot && ctx.lastTargetRoot
        ? {
            ...currentTarget,
            targetRoot: ctx.lastTargetRoot,
            workspaceRoot: ctx.lastWorkspaceRoot,
            source: 'current_repo' as const,
          }
        : currentTarget;
    // Mirror only the non-following parent check. Never read governance files,
    // capture a replacement baseline, or authorize anything from this hint.
    if (ctx.shellRuntime && ctx.showUnsentDraft && !(chatOwnsConversation && isConversationalTurnText(input))) {
      for (const parent of new Set(GOVERNANCE_PATHS.map(dirname))) {
        if (parent === '.' || parent === '.git' || parent.startsWith('.git/')) continue;
        try {
          assertGovernanceAncestors(join(target.targetRoot, parent, 'entry'));
        } catch {
          (ctx.rl as { setInputText?: (text: string) => void }).setInputText?.(input);
          ctx.showUnsentDraft(input, 'project');
          const problem = parent === '.agents'
            ? 'I can’t safely check this folder’s .agents rules. The parent may be linked or inaccessible.'
            : 'I can’t safely check this folder’s project rules.';
          ctx.shellRuntime.appendNotice(problem + ' Your request was not sent. Press F2 to choose a project folder.');
          return;
        }
      }
    }
    // An interrupted user turn alone supplies no repository context. An explicit
    // repository, URL, identifier or prior conversation can supply context.
    if (ctx.shellRuntime && ctx.showUnsentDraft && !ctx.chatEngine && !ctx.turns.some(turn => turn.role === 'assistant') &&
        /^(?:(?:can|could|would) you )?(?:please )?(?:review|list|check|show|inspect)(?: me)? (?:(?:a|my|the|all|our|current|open|pending) )*(?:pr(?:['’]?s)?|pull requests?)[?!.]*$/i.test(input.trim().replace(/\s+/g, ' ')) &&
        !hasRepositoryContext(target.targetRoot)) {
      (ctx.rl as { setInputText?: (text: string) => void }).setInputText?.(input);
      ctx.showUnsentDraft(input, 'project');
      ctx.shellRuntime.appendNotice('Which repository should I check? Press F2 and choose a project folder, or add the repository name or pull request link to your request.');
      return;
    }
    // Session identity no longer pastes instruction files. The chat stack
    // delivers AGENTS.md, ENGINEERING.md, and the user-wide context.md.
    const systemContext = await resolveIdentity(ctx, target.targetRoot);
    markTurn('identity');
    if (preparationCancelled) throw new Error('Task preparation was cancelled before execution.');

    // An interrupted preparation must not count as prior conversation for scope checks.
    const userTurn = ctx.appendTurn({
      role: 'user',
      input,
      resolved_task: resolvedTask,
      target_root: target.targetRoot,
      workspace_root: target.workspaceRoot,
    });
    const approvalFollowUp =
      !chatOwnsConversation &&
      !explicitDailyCommand &&
      ctx.lastAssistantStatus !== null &&
      APPROVAL_READY_STATUSES.has(ctx.lastAssistantStatus) &&
      (AMBIGUOUS_CONFIRMATION_PATTERN.test(input.trim()) ||
        EXPLICIT_FOLLOW_UP_FIX_PATTERN.test(input.trim()));
    const effectiveTask = approvalFollowUp
      ? Turn.resolveApprovalFollowUpTask(ctx, input)
      : resolvedTask;
    if (lane === 'ambiguous_confirmation') {
      handleAmbiguousConfirmation(ctx, input, target);
      return;
    }
    if (!resolvedTask.trim() || emptyExplicitTask) {
      console.log(
        primary('\n  Please include task text after `babel`. Try: babel "describe the task"\n'),
      );
      ctx.state.lastRunUserStatus = 'blocked';
      return;
    }
    ctx.beginShellTurn?.(userTurn.turn_id, input);
    const shellTurnEpoch = ctx.shellRuntime?.store.epoch;
    let executionFailed = false;
    try {
      // Show the accepted turn while the selected engine loads. Cancellation
      // still belongs to preparation until control passes to that engine.
      ctx.shellHost?.renderNow();
      markTurn('accepted');
      const finishPreparation = () => {
        if (preparationCancelled) throw new Error('Task preparation was cancelled before execution.');
        ctx.preparingRun = false;
        if (ctx.cancelActiveRun === cancelPreparation) delete ctx.cancelActiveRun;
      };
      if (lane === 'deep' || (ctx.state.mode !== 'plan' && !chatOwnsConversation)) {
        const execute = deps?.executeGovernedTask ?? (await import('./governed.js')).executeGovernedTask;
        finishPreparation();
        if (lane === 'deep') await execute(ctx, input, resolvedTask, target, 'deep');
        else await execute(ctx, input, effectiveTask, target);
      } else if (ctx.state.mode === 'plan') {
        const execute = deps?.executePlanTask ?? (await import('./plan.js')).executePlanTask;
        finishPreparation();
        await execute(ctx, input, effectiveTask, target);
      } else {
        const execute = deps?.executeChatTask ?? (await import('./chat.js')).executeChatTask;
        markTurn('chatLoaded');
        finishPreparation();
        if (ctx.state.mode === 'chat-headless') process.env['BABEL_HEADLESS'] = '1';
        await Turn.trackInteractiveChatTurn(ctx, () => execute(ctx, input, effectiveTask, target, systemContext));
      }
    } catch (error) {
      executionFailed = true;
      throw error;
    } finally {
      ctx.settleShellTurn?.(preparationCancelled ? 'cancelled' : executionFailed ? 'failed' : undefined, shellTurnEpoch);
    }
  } finally {
    ctx.preparingRun = false;
    if (ctx.cancelActiveRun === cancelPreparation) delete ctx.cancelActiveRun;
    ctx.saveSessionState();
  }
}

export function handleAmbiguousConfirmation(
  ctx: ReplContext,
  input: string,
  target: AgentTargetContext,
): void {
  const message =
    'Please say `babel "make the change"` or `go ahead` if you want Babel to apply work. A bare confirmation will not start a run.';
  const payload: Record<string, unknown> = {
    status: 'NEEDS_MORE_CONTEXT',
    user_status: 'blocked',
    command: 'plan',
    task: input,
    project: ctx.state.project ?? null,
    run_dir: null,
    scope: {
      project_root: target.targetRoot,
      allowed_write_paths: [],
      refused_paths: [],
    },
    changed_files: [],
    verification: {
      status: 'not_required',
      commands: [],
      skipped_reason: 'ambiguous confirmation',
    },
    checkpoint: {
      required: false,
      available: false,
      restore_command: null,
      inspect_command: null,
    },
    evidence: {
      run_dir: null,
      support_path: null,
      artifacts: [],
    },
    checks: [],
    usage: globalCostTracker.getSessionSummary(),
    answer: {
      summary: message,
      answer: message,
      facts: [],
      assumptions: [],
      evidence: [],
    },
    next: ['Use `babel "make the change"` when you want work applied.'],
    support_path: null,
  };
  const human = formatRunResultHuman(payload);
  ctx.state.lastRunUserStatus = 'blocked';
  updateConversationMemory(ctx, payload, input);
  ctx.appendTurn({
    role: 'assistant',
    answer: message,
    summary: message,
    run_dir: null,
    target_root: target.targetRoot,
    workspace_root: target.workspaceRoot,
    changed_files: [],
    verification: 'not required - ambiguous confirmation',
    next: ctx.lastAssistantNext,
  });
  console.log(`\n${human}\n`);
}
