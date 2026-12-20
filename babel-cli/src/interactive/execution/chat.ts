import { markTurn } from '../../utils/turnDiagnostics.js';
import { isIndependentReplyRequest } from '../../agent/chatEngineTaskIntent.js'
import { chatInspectionCoverage } from '../../agent/chatInspectionCoverage.js';
// ─── Chat Task Execution ────────────────────────────────────────────────────
// Extracted from interactive.ts — direct chat execution via ChatEngine.
// No waterfall, no pipeline, no Zod. Streams the model's response and tool
// calls conversationally, exactly like Claude Code or Codex.

import * as fs from 'node:fs';
import type { ReplContext } from '../context.js';
import { assertInteractiveRunAvailable } from '../context.js';
import type { AgentTargetContext } from '../../services/targetResolver.js';
import { ChatEngine, type ChatEngineOptions } from '../../agent/chatEngine.js';
import { ConversationalRenderer } from '../../ui/waterfall.js';
import { globalCostTracker, usageDelta } from '../../services/costTracker.js';

import { error, muted, warning } from '../../ui/theme.js';
import { updateConversationMemory } from '../turns.js';
import { alert } from '../../ui/dialog.js';
import { resolveChatEngineLimits } from '../../config/chatEngineLimits.js';
import { resolveExecutionPolicyChoice } from '../../config/executionPolicySelection.js';
import { constrainNewSessionPolicy } from '../../config/sessionExecutionPolicy.js';
import { resolveEffectiveExecutionBoundary } from '../../config/effectiveExecutionBoundary.js';
import {
  analyzeTaskShape,
  describeInteractiveCodingProfile,
  resolveChatTaskClass,
  getChatTaskTune,
} from '../../config/chatTaskClass.js';
import { confirmedMutationPaths, isConfirmedMutation } from '../../agent/mutationTools.js';
import { hydrateResumedThreadToScreen } from '../../services/threadStore/index.js';
import {
  buildChatRunPayload,
  chatLengthStopActions,
  compileIntentPlanUserMessage,
  gatherChatPreflightContext,
  runChatEngineOnce,
  scanSessionCheckpoints,
} from './chatCore.js';
import { createChatEngineForSession } from './chatTransport.js';
import {
  normalizeChatOperatorMode,
  operatorModeImpliesDryRun,
} from '../../agent/planExecuteMode.js';
import {
  classifyImplementorTerminal,
  detectEnvBlockedFromText,
} from '../../agent/implementorPolicy.js';
import { formatRoutingStatusLabel } from '../../agent/turnRoutingReceipt.js';
import { notifyRunEnded, notifyRunStarted, takeStreamingDraft } from '../../ui/interruptHost.js';
import { presentChatReview } from '../../ui/reviewCard.js';
import { projectTurnViewState, renderProjectedReviewCard } from '../projection/turnViewProjector.js';
import { missingVerifierDiagnostic } from '../projection/missingVerifier.js';
import { rememberReviewDiff } from '../../ui/diffReview.js';
import { isOperatorAbortError } from '../../agent/operatorAbort.js';
import { isSessionConsistencyFailureMessage } from '../../agent/sessionEventDiagnostics.js';
import { projectChatTerminal, classifyFailureText } from '../../agent/chatFailureClassification.js';
import { terminalReasonFromFailureText } from '../../agent/chatTerminalReason.js';
import { isConversationalTurnText } from '../../agent/chatEngineTaskIntent.js';

/**
 * Extract changed file paths from a ChatResult's tool-call log.
 * Only includes files touched by successful mutation tools.
 */
function collectChangedFiles(result: {
  toolCalls?: Array<{
    tool: string;
    target: string;
    detail?: string;
    error?: string;
    exit_code?: number;
    effect_status?: import('../../agent/mutationTools.js').MutationEffectStatus;
    effect_scope?: import('../../agent/mutationTools.js').MutationEffectScope;
    mutation_paths?: string[];
  }>;
}): string[] {
  if (!result.toolCalls || result.toolCalls.length === 0) return [];
  const seen = new Set<string>();
  for (const tc of result.toolCalls) {
    for (const changedPath of confirmedMutationPaths({
      tool: tc.tool,
      target: tc.target,
      error: tc.error,
      effectStatus: tc.effect_status,
      effectScope: tc.effect_scope,
      mutationPaths: tc.mutation_paths,
    })) {
      seen.add(changedPath);
    }
  }
  return [...seen].sort();
}

export interface ExecuteChatTaskDeps {
  /** Injectable factory for integration tests (avoids mock.module). */
  engineFactory?: (options: ChatEngineOptions) => ChatEngine;
  gatherPreflight?: typeof gatherChatPreflightContext;
}

/**
 * Direct chat execution via ChatEngine — no waterfall, no pipeline, no Zod.
 * Streams the model's response and tool calls conversationally, exactly like
 * Claude Code or Codex. The governed pipeline is only invoked via explicit
 * `babel deep` or `/mode deep`.
 */
export async function executeChatTask(
  ctx: ReplContext,
  input: string,
  task: string,
  target: AgentTargetContext,
  systemContext?: string,
  deps?: ExecuteChatTaskDeps,
): Promise<void> {
  assertInteractiveRunAvailable(ctx);
  const recordRejection = ctx.connectionReadiness?.captureRejection();
  ctx.isRunning = true;
  notifyRunStarted();
  // Hosted North Star keeps the composer mounted for queueing, but the
  // renderer must not install a second stdin owner. Legacy Chat continues to
  // use the renderer-owned raw input path below.
  // Per-turn usage scope: capture the full session summary before the run so
  // turn-scoped cost AND tokens are both derived as deltas of the same source.
  const preRunUsage = globalCostTracker.getSessionSummary();
  ctx.lastTargetRoot = target.targetRoot;
  ctx.lastWorkspaceRoot = target.workspaceRoot;
  ctx.state.lastRunTargetRoot = target.targetRoot;
  ctx.activeContext = null;
  ctx.lastTurnActiveContextTokens = null;

  const useConversational =
    process.stdout.isTTY && !process.env['CI'] && !process.env['NO_COLOR'];
  // A hosted North Star shell is the sole presentation owner. Constructing the
  // legacy renderer here would paint the same turn twice (it writes directly to
  // stdout even with ownsInput:false). Legacy Chat keeps its own renderer.
  const convRenderer = useConversational && !ctx.shellHost
    ? new ConversationalRenderer({
        verboseMode: Boolean(ctx.verboseMode),
        ownsInput: true,
      })
    : null;

  // U1.2: surface active coding profile when non-default/specialized or in verbose mode
  const activeProfile = resolveChatTaskClass({ taskText: task });
  const isExplicitOrSpecialized =
    ctx.verboseMode ||
    process.env['BABEL_VERBOSE'] ||
    process.env['BABEL_CHAT_TASK_CLASS'] ||
    process.env['BABEL_CHAT_SWE_PROFILE'] ||
    activeProfile === 'governance' ||
    activeProfile === 'general_swe' ||
    activeProfile === 'ordinary_delivery';

  if (isExplicitOrSpecialized) {
    console.log(muted(`  coding profile: ${describeInteractiveCodingProfile(activeProfile)}`));
  }

  try {
    const appendFragments: string[] = [];
    const appendSystemPrompt = appendFragments.length > 0
      ? appendFragments.join('\n\n')
      : undefined;

    const gatherPreflight = deps?.gatherPreflight ?? gatherChatPreflightContext;
    if (!fs.existsSync(target.targetRoot)) {
      throw new Error(`Resolved target root does not exist: ${target.targetRoot}`);
    }
    const skipPreflight = isIndependentReplyRequest(task);
    markTurn(skipPreflight ? 'preflightSkipped' : 'preflightStart');
    const gathered = skipPreflight ? undefined : await gatherPreflight(target.targetRoot);
    if (!skipPreflight) markTurn(gathered ? 'preflightDone' : 'preflightEmpty');
    const preflightContext = gathered ?? '';
    const engineFactory = deps?.engineFactory ?? ((options) => new ChatEngine(options));

    const limits = resolveChatEngineLimits({}, ctx.state.model, {
      taskClass: activeProfile,
      taskText: task,
      projectRoot: target.targetRoot,
    });
    // S01/#211: share the one resolved contract (activeProfile above was
    // resolved with autoClassify:true); TaskShape operation gates the plan.
    const intentPlanUserMessage = compileIntentPlanUserMessage(
      task,
      activeProfile,
      analyzeTaskShape(task).operation,
    );

    if (!ctx.chatEngine) {
      const operatorMode = normalizeChatOperatorMode(ctx.state.operatorMode) ?? 'default';
      if (operatorModeImpliesDryRun(operatorMode)) {
        process.env['BABEL_DRY_RUN'] = '1';
      }
      const executionPolicy = constrainNewSessionPolicy(resolveExecutionPolicyChoice({
        ...(process.env['BABEL_EXECUTION_PROFILE'] !== undefined ? { environmentProfile: process.env['BABEL_EXECUTION_PROFILE'] } : {}),
        defaultProfile: 'host_native',
      }));
      // Disclose the OS-enforced boundary, not just the profile name, before
      // the first command can run. Escalation is never silent.
      const boundary = resolveEffectiveExecutionBoundary({ profile: executionPolicy.profile });
      const disclosure = boundary.escalation ? warning(`  ! ${boundary.disclosure}`) : muted(`  ${boundary.disclosure}`);
      if (ctx.shellRuntime && ctx.shellHost) {
        ctx.shellRuntime.appendNotice(disclosure);
        ctx.shellHost.renderNow();
      } else console.log(disclosure);
      const engineOptions: ChatEngineOptions = {
        task,
        executionPolicy,
        projectRoot: target.targetRoot,
        ...(systemContext ? { systemContext } : {}),
        ...(appendSystemPrompt ? { appendSystemPrompt } : {}),
        preflightContext,
        ...(ctx.state.model !== undefined ? { model: ctx.state.model } : {}),
        maxTurns: limits.maxTurns,
        maxConversationMessages: limits.maxConversationMessages,
        maxEstimatedTokens: limits.maxEstimatedTokens,
        workspaceRoot: target.workspaceRoot ?? null,
        operatorMode,
        ...(operatorMode === 'hard_plan' ? { hardPlanMode: true } : {}),
        ...(intentPlanUserMessage ? { intentPlanUserMessage } : {}),
        runtimeMode: useConversational ? 'tui' : 'headless',
      };
      markTurn('engineStart');
      ctx.chatEngine = await createChatEngineForSession(engineOptions, engineFactory);
      markTurn('engineReady');
    }

    const shellEpoch = ctx.shellRuntime?.store.epoch;
    // Terminal tool logs can span submissions. Keep the current receipts for this card.
    const currentSuccessfulTools: Array<{ tool: string; exit_code: number }> = [];
    const recordReply = ctx.connectionReadiness?.captureReply();
    let receivedText = false;
    const result = await runChatEngineOnce({
      task,
      target,
      taskIntent: ChatEngine.classifyChatTaskIntent(task),
      ...(systemContext ? { systemContext } : {}),
      ...(appendSystemPrompt ? { appendSystemPrompt } : {}),
      ...(ctx.state.model !== undefined ? { model: ctx.state.model } : {}),
      engine: ctx.chatEngine,
      engineFactory,
      convRenderer,
      runtimeMode: useConversational ? 'tui' : 'headless',

      preflightContext,
      onCancel: () => ctx.chatEngine!.abortTurn(),
      onChatEvent: (event) => {
        if (event.type === 'answer_chunk' && event.text.trim()) receivedText = true;
        if (event.type === 'tool_complete' && event.exitCode === 0 && event.error === undefined) {
          currentSuccessfulTools.push({ tool: event.tool, exit_code: event.exitCode });
        }
        ctx.shellRuntime?.onChatEvent(event, shellEpoch);
        if (receivedText) markTurn('answerDelivered');
      },
    });

    markTurn('engineReturned');
    // U1.3: Surface last routing receipt label on status bar (model tier + phase)
    if (result.turnRouting && result.turnRouting.length > 0) {
      const lastReceipt = result.turnRouting[result.turnRouting.length - 1];
      if (lastReceipt) {
        ctx.lastRoutingLabel = formatRoutingStatusLabel(lastReceipt) || null;
      }
    }

    // Record active context tokens strictly from latest model request prompt_tokens (never cumulative session tokens)
    if (result.activeContext) {
      ctx.activeContext = result.activeContext;
      ctx.lastTurnActiveContextTokens = result.activeContext.tokens;
    } else if (result.lastRequestPromptTokens != null && result.lastRequestPromptTokens > 0) {
      ctx.activeContext = {
        tokens: result.lastRequestPromptTokens,
        modelId: ctx.state.resolvedModelId ?? ctx.state.model ?? 'default',
        source: 'provider_prompt_tokens',
      };
      ctx.lastTurnActiveContextTokens = result.lastRequestPromptTokens;
    } else {
      ctx.activeContext = null;
      ctx.lastTurnActiveContextTokens = null;
    }

    // Collect changed files from the tool log for the summary display.
    const changedFiles = collectChangedFiles(result);

    const postRunUsage = globalCostTracker.getSessionSummary();
    const turnUsage = usageDelta(preRunUsage, postRunUsage);
    const perRunCost = turnUsage.costUsd;
    const perRunTokens = turnUsage.tokens;
    const terminal = projectChatTerminal({
      ...(result.outcome !== undefined ? { outcome: result.outcome } : {}),
      status: result.status,
    });
    const ordinaryConversation = isConversationalTurnText(task) &&
      terminal.outcome === 'NO_CHANGE_REQUIRED' && terminal.status === 'completed' &&
      !result.toolCalls?.length && !result.verifierReceipt && !result.foregroundExecutionObserved;

    const projectedState = projectTurnViewState([
      {
        type: 'turn_started',
        turnId: String(ctx.turnCounter + 1),
        timestamp: Date.now(),
        userInput: task,
        taskClass: activeProfile ?? 'default',
        model: ctx.state.model ?? 'unknown',
        modelId: ctx.state.resolvedModelId ?? ctx.state.model ?? 'unknown',
      },
      ...(result.activeContext
        ? [
            {
              type: 'provider_usage_recorded' as const,
              requestId: `req-${ctx.turnCounter + 1}`,
              timestamp: Date.now(),
              modelId: result.activeContext.modelId,
              promptTokens: result.activeContext.tokens,
              completionTokens: result.lastRequestCompletionTokens ?? 0,
              costUsd: perRunCost,
            },
          ]
        : []),
      ...changedFiles.map((p) => ({
        type: 'mutation_batch_recorded' as const,
        timestamp: Date.now(),
        paths: [p],
      })),
      ...(result.verifierReceipt
        ? [
            {
              type: 'verification_evaluated' as const,
              timestamp: Date.now(),
              command: result.verifierReceipt.command,
              exitCode: result.verifierReceipt.exit_code,
              receipt: result.verifierReceipt,
              passed: result.verifierReceipt.exit_code === 0,
            },
          ]
        : []),
      {
        type: 'turn_terminal_resolved',
        timestamp: Date.now(),
        ...(terminal.outcome !== undefined ? { outcome: terminal.outcome } : {}),
        status: terminal.status,
        finalAnswer: result.answer ?? '',
        // D03: the TUI card is rendered from this synthetic event, so the
        // structured terminal reason must be carried onto it (otherwise the
        // card falls back to the legacy "Review the blocked capability").
        ...(result.reason_detail !== undefined ? { reason_detail: result.reason_detail } : {}),
        ...(result.reason_code !== undefined ? { reason_code: result.reason_code } : {}),
        ...(result.cause_class !== undefined ? { cause_class: result.cause_class } : {}),
      },
    ]);

    const costOwnerId = ctx.chatEngine?.getTaskAllowanceSnapshot()?.taskOwnerId;
    const taskUsage = costOwnerId ? globalCostTracker.getTaskSummary(costOwnerId) : null;
    const authenticationRejected = result.reason_code === 'provider_failure' && result.reason_detail === 'authentication';
    if (authenticationRejected && recordRejection) recordRejection(ctx.chatEngine.getProviderSelectionStatus());
    if (recordReply && receivedText && terminal.status === 'completed' && result.answer?.trim()) {
      recordReply(ctx.chatEngine.getProviderSelectionStatus());
    }
    const inspectionCoverage = authenticationRejected
      ? chatInspectionCoverage(currentSuccessfulTools)
      : activeProfile === 'investigate' || activeProfile === 'quick_inspect'
        ? chatInspectionCoverage(result.toolCalls)
        : undefined;
    const review = renderProjectedReviewCard(projectedState, {
      nextActions: chatLengthStopActions(result),
      foregroundExecutionObserved: result.foregroundExecutionObserved,
      verificationReason: result.verifierReceipt ? undefined : missingVerifierDiagnostic(result, task, undefined, [])?.reason,
      focusedVerificationNeeded: result.focusedVerificationNeeded,
      delivery: result.delivery,
      verifierReportedNoPasses: result.verifierReceipt?.tests_passed === 0 ||
        result.verifierReceipt?.tests_total === 0 ||
        (result.verifierReceipt?.tests_total !== undefined &&
          result.verifierReceipt.tests_total === result.verifierReceipt.tests_skipped),
      verificationPolicy:
        result.gatePolicy ??
        (activeProfile ? getChatTaskTune(activeProfile).verificationPolicy : undefined),
      verificationApplicability:
        changedFiles.length === 0 &&
        !result.verifierReceipt &&
        (activeProfile === 'quick_inspect' || activeProfile === 'investigate')
          ? 'not_applicable'
          : undefined,
      costUsd: taskUsage?.knownCostUSD ?? taskUsage?.totalCostUSD ?? perRunCost,
      estimatedCostUsd: taskUsage?.estimatedCostUSD,
      reportedCostUsd: taskUsage?.reportedCostUSD,
      usageComplete: taskUsage?.usageComplete,
      unknownChargeCount: taskUsage?.unknownChargeCount,
      costComplete: taskUsage?.costComplete,
      usageScope: taskUsage ? 'task' : 'turn',
      inspectionCoverage,
      tokens: taskUsage?.totalTokens ?? perRunTokens,
      sessionTokens: postRunUsage.totalTokens,
      summary: result.reason_code === 'context_preparation_failed' ? result.answer : undefined,
      transcriptAnswer: result.reason_code === 'context_preparation_failed' ? '' : result.answer ?? '',
      sessionConsistencyFailure: isSessionConsistencyFailureMessage(result.answer),
    });

    if (convRenderer) {
      scanSessionCheckpoints(convRenderer);

      if (ordinaryConversation) {
        convRenderer.stop();
      } else if (review.kind === 'VERIFIED_COMPLETE') {
        convRenderer.onSummary({
          status: 'pass',
          costUSD: postRunUsage.totalCostUSD,
          perRunCost,
          changedFiles,
        });
        convRenderer.stop();
      } else if (review.kind === 'CANCELLED') {
        convRenderer.cancelRun();
      } else if (review.kind === 'COMPLETE_UNVERIFIED') {
        convRenderer.onSummary({
          status: 'unverified',
          costUSD: postRunUsage.totalCostUSD,
          perRunCost,
          changedFiles,
        });
        convRenderer.stop();
      } else if (result.reason_code === 'context_preparation_failed') {
        convRenderer.stop();
      } else {
        convRenderer.fail(new Error(result.answer || review.title), { render: false });
      }
      const threadId = ctx.chatEngine?.getEngineRunId();
      if (threadId && review.kind === 'VERIFIED_COMPLETE') {
        hydrateResumedThreadToScreen(ctx, threadId);
      }
    } else if (result.outcome === 'AGENT_FAILURE' || (!result.outcome && result.status === 'failed')) {
      if (ctx.shellRuntime) ctx.shellRuntime.appendNote(`✖ ${result.answer ?? 'Agent failure'}`);
      else console.error(`\n  ${error('✖')} ${result.answer}\n`);
    } else if (result.answer && !ctx.shellRuntime) {
      // A hosted shell already renders the streamed assistant answer in its
      // transcript; writing it again would duplicate the turn.
      console.log(`\n${result.answer}\n`);
    }

    if (!ordinaryConversation) {
      const readOnly = inspectionCoverage && !changedFiles.length && !result.verifierReceipt &&
        !result.foregroundExecutionObserved && result.toolCalls?.length &&
        result.toolCalls.every(call => call.tool === 'read_file' || call.tool === 'read_range')
      if (ctx.shellRuntime && ctx.shellHost && readOnly && !ctx.verboseMode &&
          (result.reason_code === 'permission_denied' ||
           (terminal.outcome === 'NO_CHANGE_REQUIRED' && terminal.status === 'completed' &&
            result.toolCalls?.every(call => call.exit_code === 0 && !call.error)))) {
        ctx.shellRuntime.store.rememberInspection(review.body, shellEpoch)
        const count = inspectionCoverage.source_reads
        const summary = result.reason_code === 'permission_denied'
          ? 'Access blocked. Choose an allowed project folder with F2 or share the relevant text. '
          : ''
        ctx.shellRuntime.appendNote(summary + count + ' successful file ' + (count === 1 ? 'read' : 'reads') + '  ·  F2 Task details')
      } else if (ctx.shellRuntime) ctx.shellRuntime.appendNote(review.body);
      else console.log(`\n${review.body}\n`);
    }
    rememberReviewDiff({ files: changedFiles, draft: '', cwd: target.targetRoot });

    ctx.lastResolvedTask = null;
    ctx.lastAssistantAnswer = result.answer;
    // Preserve truthful terminal outcomes from TerminalOutcome
    const lo = result.outcome;
    const hasAnyWrites = (result.toolCalls ?? []).some((t) =>
      isConfirmedMutation({
        tool: t.tool,
        error: t.error,
        effectStatus: t.effect_status,
        effectScope: t.effect_scope,
        mutationPaths: t.mutation_paths,
      }),
    );
    // W0.4: env-red from answer or tool observations (pytest/npm missing, etc.).
    // After writes, import-class failures are not scored as host ENV_BLOCKED.
    const envDetectOpts = { hasAnyWrites };
    const envBlocked =
      detectEnvBlockedFromText(result.answer ?? '', envDetectOpts) ||
      (result.toolCalls ?? []).some((t) =>
        detectEnvBlockedFromText(
          `${t.detail ?? ''} ${t.error ?? ''}`,
          envDetectOpts,
        ),
      );
    if (envBlocked) {
      ctx.lastAssistantStatus = 'ENV_BLOCKED';
    } else if (lo === 'VERIFIED_COMPLETE' || lo === 'UNVERIFIED_PATCH') {
      ctx.lastAssistantStatus = 'ANSWER_READY';
    } else if (lo === 'BLOCKED_EXTERNAL' || lo === 'BLOCKED_POLICY') {
      ctx.lastAssistantStatus = 'BLOCKED';
    } else if (lo === 'CANCELLED') {
      ctx.lastAssistantStatus = 'CANCELLED';
    } else if (lo === 'BUDGET_EXHAUSTED') {
      ctx.lastAssistantStatus = 'BUDGET_EXCEEDED';
    } else if (lo === 'INFRA_FAILURE') {
      ctx.lastAssistantStatus = 'NEEDS_MORE_CONTEXT';
    } else {
      // Fallback when outcome is absent (legacy test fixtures)
      const term = classifyImplementorTerminal({
        status:
          result.status === 'completed'
            ? 'completed'
            : result.status === 'cancelled'
              ? 'cancelled'
              : result.status === 'blocked'
                ? 'blocked'
                : 'failed',
        hasAnyWrites,
        envBlocked: false,
        budgetExceeded: result.budgetExceeded === true,
        answer: result.answer,
      });
      ctx.lastAssistantStatus =
        result.status === 'completed' && term !== 'ENV_BLOCKED'
          ? 'ANSWER_READY'
          : term;
    }
    ctx.lastRunDir = null;
    // Preserve truthful outcome — blocked/budget-exhausted/cancelled are not plain "failed"
    // W0.4: env_blocked is operator-visible and distinct from clean complete
    if (envBlocked) {
      ctx.state.lastRunUserStatus = 'blocked';
    } else if (lo === 'VERIFIED_COMPLETE') {
      ctx.state.lastRunUserStatus = 'complete';
    } else if (lo === 'UNVERIFIED_PATCH') {
      // Terminal truth is not_verified; the TUI banner must not say complete.
      ctx.state.lastRunUserStatus = 'not_verified';
    } else if (lo === 'BLOCKED_EXTERNAL' || lo === 'BLOCKED_POLICY') {
      ctx.state.lastRunUserStatus = 'blocked';
    } else if (lo === 'CANCELLED') {
      ctx.state.lastRunUserStatus = 'cancelled';
    } else if (lo === 'BUDGET_EXHAUSTED') {
      ctx.state.lastRunUserStatus = 'budget_exhausted';
    } else {
      ctx.state.lastRunUserStatus = result.status === 'completed' ? 'complete' : 'failed';
    }

    const verificationData = result.verifierReceipt
      ? {
          status: 'completed' as const,
          commands: [result.verifierReceipt.command],
          exit_code: result.verifierReceipt.exit_code,
        }
      : {
          status: 'not_run' as const,
          commands: [],
          skipped_reason: 'chat mode',
        };

    updateConversationMemory(
      ctx,
      {
        ...buildChatRunPayload(result, {
          task,
          projectRoot: target.targetRoot,
          ...(ctx.state.project !== undefined && ctx.state.project !== null
            ? { project: ctx.state.project }
            : {}),
        }),
        command: 'chat',
        user_status: ctx.state.lastRunUserStatus,
      },
      task,
    );

    ctx.appendTurn({
      role: 'assistant',
      answer: result.answer,
      summary: result.answer.slice(0, 200),
      run_dir: null,
      target_root: target.targetRoot,
      workspace_root: target.workspaceRoot,
      changed_files: [],
      verification: verificationData.status === 'completed'
        ? `${projectedState.reviewCard.verifierHistorical ? 'Historical check — stale for current files, ' : ''}exit ${verificationData.exit_code}: ${verificationData.commands.join(', ')}`
        : 'not_run',
      next: ctx.lastAssistantNext,
      ...(result.turnTelemetry !== undefined ? { turn_telemetry: result.turnTelemetry } : {}),
    }, result.outcome ?? result.status);
    markTurn('memoryUpdated');
    // updateConversationMemory remaps TerminalOutcome onto legacy AskAnswer
    // statuses (CANCELLED → NEEDS_MORE_CONTEXT). Restore the operator-facing
    // status so cancel cannot masquerade as a generic failure.
    if (lo === 'CANCELLED') ctx.lastAssistantStatus = 'CANCELLED';
    else if (review.kind === 'COMPLETE_UNVERIFIED') ctx.lastAssistantStatus = 'ANSWER_READY';
    else if (review.kind === 'VERIFICATION_FAILED') ctx.lastAssistantStatus = 'ANSWER_READY';
  } catch (err: any) {
    if (isOperatorAbortError(err)) {
      const projectedState = projectTurnViewState([
        {
          type: 'turn_started',
          turnId: String(ctx.turnCounter + 1),
          timestamp: Date.now(),
          userInput: task,
          taskClass: activeProfile ?? 'default',
          model: ctx.state.model ?? 'unknown',
          modelId: ctx.state.resolvedModelId ?? ctx.state.model ?? 'unknown',
        },
        {
          type: 'turn_terminal_resolved',
          timestamp: Date.now(),
          outcome: 'CANCELLED',
          status: 'cancelled',
          finalAnswer: 'Cancelled',
          // D03: cancellation is a structured terminal reason (self-evident, but
          // kept explicit so clients never have to infer it from prose).
          reason_code: 'cancelled',
          cause_class: null,
        },
      ]);
      const review = renderProjectedReviewCard(projectedState);
      if (convRenderer) {
        convRenderer.cancelRun();
      }
      if (ctx.shellRuntime) ctx.shellRuntime.appendNote(review.body);
      else console.log(`\n${review.body}\n`);
      ctx.state.lastRunUserStatus = 'cancelled';
      ctx.lastAssistantStatus = 'CANCELLED';
      updateConversationMemory(
        ctx,
        {
          status: 'CHAT_CANCELLED',
          summary: 'Cancelled',
          answer: 'Cancelled',
          facts: [],
          assumptions: [],
          evidence: [],
          next: [],
          changed_files: [],
          checks: [],
          verification: { status: 'not_run', commands: [], skipped_reason: 'cancelled' },
        },
        task,
      );
      ctx.appendTurn({
        role: 'assistant',
        answer: 'Cancelled',
        summary: 'Cancelled',
        run_dir: null,
        target_root: target.targetRoot,
        workspace_root: target.workspaceRoot,
        changed_files: [],
        verification: 'not_run',
        next: null,
      }, 'cancelled');
      return;
    }
    const message = err?.message ?? String(err);
    const reason = terminalReasonFromFailureText(message);
    if (reason?.code === 'provider_failure' && reason.detail === 'authentication' && recordRejection && ctx.chatEngine) {
      recordRejection(ctx.chatEngine.getProviderSelectionStatus());
    }
    const outcome = classifyFailureText(message);
    ctx.state.lastRunUserStatus = outcome === 'BLOCKED_EXTERNAL' ? 'blocked' : 'failed';
    convRenderer?.fail(err, { render: false });
    const failure = presentChatReview({ status: ctx.state.lastRunUserStatus, ...(outcome ? { outcome } : {}), summary: message, ...(reason ? { reasonCode: reason.code, reasonDetail: reason.detail, causeClass: reason.cause_class } : {}) });
    console.log(`\n${failure.body}\n`);
    // Record the failure in turn history so the session transcript is continuous
    updateConversationMemory(
      ctx,
      {
        status: 'CHAT_FAILED',
        summary: message.slice(0, 200),
        answer: message,
        facts: [],
        assumptions: [],
        evidence: [],
        next: [],
        changed_files: [],
        checks: [],
        verification: { status: 'failed', commands: [], skipped_reason: message },
      },
      task,
    );
    ctx.appendTurn({
      role: 'assistant',
      answer: message,
      summary: message.slice(0, 200),
      run_dir: null,
      target_root: target.targetRoot,
      workspace_root: target.workspaceRoot,
      changed_files: [],
      verification: 'failed',
      next: null,
    }, 'failed');

  } finally {
    ctx.isRunning = false;
    notifyRunEnded();
    const typedDuringRun = takeStreamingDraft();
    if (typedDuringRun && !ctx.shellHost) {
      const adapter = ctx.rl as unknown as {
        getInputText?: () => string;
        setInputText?: (text: string) => void;
      };
      const existing = adapter.getInputText?.() ?? '';
      adapter.setInputText?.(existing + typedDuringRun);
    }
  }
}
