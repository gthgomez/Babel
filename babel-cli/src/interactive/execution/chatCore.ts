import { markTurn } from '../../utils/turnDiagnostics.js';
import { isIndependentReplyRequest } from '../../agent/chatEngineTaskIntent.js'
import { isReadOnlyChat } from '../../agent/chatReadOnly.js';
import { currentInvocationSettings } from '../../config/invocationSettings.js';
import { getActiveExecutionPolicyChoice, getScopedExecutionProfile, resolveExecutionPolicyChoice, withExecutionPolicyChoice, type ExecutionPolicyChoice } from '../../config/executionPolicySelection.js';
import { constrainNewSessionPolicy, recordNewSessionPolicy } from '../../config/sessionExecutionPolicy.js';
import { resolveEffectiveExecutionBoundary } from '../../config/effectiveExecutionBoundary.js';
import { acquireSessionPolicyLease, type SessionPolicyLease } from '../../config/sessionPolicyLease.js';
import { checkFollowUp, focusedCheckAction } from '../../agent/check-follow-up.js'
import { hasSettledVerifierResult } from '../../agent/sessionEventCausality.js';
import { missingVerifierDiagnostic } from '../projection/missingVerifier.js'
import { isHistoricalVerifierCheck, isRecordedWorkspaceChange, projectRecordedVerifierChecks } from '../projection/verifierCheckProjection.js';
import { chatInspectionCoverage } from '../../agent/chatInspectionCoverage.js';
import { FOCUSED_VERIFICATION_ACTION, terminalReasonGuidance, type LengthStopEffects } from '../../agent/chatTerminalReason.js';
import { classifyToolEffect } from '../../executor/contracts.js';
import { isAmendmentPrompt, isContinuationPrompt, isStatusPrompt } from '../../agent/turnRuntime.js';
// ─── Chat Core ──────────────────────────────────────────────────────────────
// Shared chat execution primitives used by REPL (executeChatTask) and CLI
// one-shot paths. Dependency-injectable for integration tests.

import * as fs from 'node:fs';
import * as path from 'node:path';

import type { AgentTargetContext } from '../../services/targetResolver.js';
import { resolveAgentTarget } from '../../services/targetResolver.js';
import {
  ChatEngine,
  type ChatCallbacks,
  type ChatEngineOptions,
  type ChatEngineTurnPreparation,
  type ChatEvent,
  type ChatResult,
  type TaskIntent,
} from '../../agent/chatEngine.js';
import type { ChatExecutionProfile } from '../../agent/chatEngineServices.js';
import type { ChatRuntimeMode } from '../../agent/chatToolDefinitions.js';
import type { SessionUsageSummary } from '../../services/costTracker.js';
import type { BlockedReport } from '../../schemas/agentContracts.js';
import { ConversationalRenderer } from '../../ui/waterfall.js';
import { globalCostTracker } from '../../services/costTracker.js';
import { isOperatorAbortError } from '../../agent/operatorAbort.js';
import {
  isInfrastructureErrorText,
  isLocalEnvironmentErrorText,
} from '../../agent/chatFailureClassification.js';
import { detectAndBuildBlockedReport } from '../../agent/chatEngineSupport.js';
import { BABEL_RUNS_DIR } from '../../cli/constants.js';
import { desktopApprovalEnabled, setDesktopCancelHandler, startDesktopIpc, stopDesktopIpc } from '../../agent/desktopApproval.js';
import {
  classifyFailureText,
  dispatchChatEvent,
  statusForOutcome,
  terminalResultFromDoneEvent,
  type ChatStreamEvent,
} from './chatEventDispatch.js';
import type { TerminalOutcome } from '../../schemas/agentContracts.js';
import {
  attachSessionAdmissionStore,
  cancelChatEngineTurn,
  finalizeProtocolTurn,
  getEngineThreadId,
  prepareHeadlessTurn,
  prepareRendererTurn,
  type ProtocolTurnSession,
} from './chatTransport.js'
import type { BabelMode, ExecutionSessionDescriptor } from '../../executor/contracts.js'
import {normalizeChatExecutionScope,type ChatExecutionScope} from '../../agent/chatExecutionScope.js'
import { buildPreparedTurn } from '../../executor/modeAdapters.js'
import {
  createRuntimeCoordinator,
  isRuntimeCoordinatorEnabled,
} from '../../runtime/coordinator.js'
import type { RuntimeCoordinator, RuntimeExecution } from '../../runtime/contracts.js';
import { TurnPersistence } from './turnPersistence.js';
import { buildAskResultPayload } from '../../cli/structuredOutput.js';
import { exitCodeFromOutcome } from '../../cli/userFacingStatus.js';
import { runGitCommandAsync } from '../../utils/gitExec.js';
import { loadProjectSessionIdentity } from '../identity.js';
import { isChatStreamingEnabled, resolveChatEngineLimits } from '../../config/chatEngineLimits.js';
import {
  detectWorkspaceDepPlan,
} from '../../services/workspaceDepPreflight.js';
import {
  analyzeTaskShape,
  resolveTaskShape,
  resolveChatTaskClass,
  type ChatTaskClass,
  type TaskOperation,
  type RequestedTaskOperation,
} from '../../config/chatTaskClass.js';
import { confirmedMutationPaths, isConfirmedMutation } from '../../agent/mutationTools.js';
import { isAuthoritativeVerifierCommand, TEST_COUNT_ACTION, TEST_COUNT_OBSERVATION } from '../../agent/completionGatePolicy.js';
import { commandsMatchForExecutableBinding, frozenVerificationMatchesTrustedCommand } from '../../agent/taskAcceptanceExecutableBinding.js';
import type { TaskContractV1 } from '../../agent/taskContract.js';
import { evaluateChatVerifierReceiptCurrencySync } from '../../evidence/chatRevisionBinding.js';
import { computeToolCallAggregates } from '../../agent/toolCallExport.js';
import {
  buildInteractiveFirstMoveHint,
  computeToolsBeforeFirstWrite,
} from '../../agent/firstMoveCard.js';
import {
  countPhaseGateWriteBlocks,
  resolveImplementorHarnessFields,
} from '../../agent/implementorPolicy.js';
import {
  buildPreLoopPlanningInstruction,
  compileIntentPlan,
  formatIntentPlanUserMessage,
} from '../../agent/intentCompiler.js';
import { outcomeFromReasonCode, persistIntentPlan } from '../../agent/chatEngineObservability.js';
import { openResumedChatEngine } from './chatResumeHeadless.js';
import {
  compileChatStack,
  resolveStackBudgetForClass,
  type ChatCompiledStack,
} from '../../agent/chatStackCompile.js';
import { buildChatCausalEvidence } from '../../agent/chatCausalEvidence.js';
import {
  flushSessionEventLogStrict,
  hasRecoveredOutcomeReconciliationAuthorization,
  inspectSessionEventLogFromDir,
  interruptedToolRecoveries,
  type SessionEventLog,
} from '../../agent/sessionEvents.js';
import {
  isAcceptanceRecordingEnabled,
  prepareAcceptanceRecording,
  recordAcceptanceArtifacts,
  type AcceptanceRecordingBundleV0,
} from '../../acceptance/index.js';

export type { ChatStreamEvent };
export type ChatEngineFactory = (opts: ChatEngineOptions) => ChatEngine;

/** Last compiled chat stack (for tests / telemetry). */
let _lastChatCompiledStack: ChatCompiledStack | null = null;

export function getLastChatCompiledStack(): ChatCompiledStack | null {
  return _lastChatCompiledStack;
}

/** Compile and attach the smallest chat instruction stack. */
export function compileChatStackForRun(input: {
  projectRoot: string | null;
  executionScope?: ChatExecutionScope;
  task: string;
  model?: string;
  babelRoot?: string;
  /** Pre-resolved task class so preparation shares one contract. */
  taskClass?: ChatTaskClass;
}): ChatCompiledStack {
  // U1.4: Slim interactive stack — non-general_swe tasks get a lower budget.
  const taskClass =
    input.taskClass ?? resolveChatTaskClass({ taskText: input.task, autoClassify: true });
  const budget = resolveStackBudgetForClass(taskClass);
  const stack = compileChatStack({
    projectRoot: input.projectRoot,
    ...(input.executionScope ? {executionScope:input.executionScope} : {}),
    task: input.task,
    promptBudgetChars: budget,
    ...(input.model !== undefined ? { modelId: input.model } : {}),
    ...(input.babelRoot !== undefined ? { babelRoot: input.babelRoot } : {}),
  });
  if (stack.context_error) {
    throw new Error(`[chat] ${stack.context_error}`);
  }
  _lastChatCompiledStack = stack;
  return stack;
}

/**
 * Explicit label for harness-generated planning guidance. It is injected as a
 * user-role message (the provider protocol has no harness role), so the text
 * must identify itself as guidance for the model and for any log reader. It is
 * not user authorization and must never create mutation authority.
 */
export const HARNESS_GUIDANCE_LABEL =
  '> Harness-generated planning guidance (not user authorization).';

/**
 * The pre-tool intent plan is off unless the operator turns it back on.
 * Accepted on-values: 1, true, on, yes. Unset and every other value stay off.
 */
export function isChatPreLoopPlanEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env['BABEL_CHAT_PRELOOP_PLAN'];
  if (raw === undefined) return false;
  const value = raw.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'on' || value === 'yes';
}

/**
 * Compile the intent-plan user message for execute tasks (heuristic, no LLM).
 * Matches the factory-path injection so reused TUI engines see the same text.
 *
 * Default chat does not inject this message. Set BABEL_CHAT_PRELOOP_PLAN=1
 * to restore it. S01/#211 still applies when it is on: READ_ONLY submissions
 * get no generated edit/repair mandate; only execute-like operations receive
 * the plan and the pre-loop repair template.
 */
export function compileIntentPlanUserMessage(
  task: string,
  taskClass: ChatTaskClass,
  operation?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!isChatPreLoopPlanEnabled(env)) return undefined;
  const intentPlan = compileIntentPlan(task, {
    taskClass,
    ...(operation !== undefined ? { operation } : {}),
    env,
  });
  if (!intentPlan) return undefined;
  let msg = formatIntentPlanUserMessage(intentPlan);
  if (intentPlan.test_command) {
    msg += '\n\n' + buildInteractiveFirstMoveHint(intentPlan.test_command);
  }
  if (taskClass !== 'investigate') {
    msg +=
      '\n\n' +
      buildPreLoopPlanningInstruction({
        enforceMutateFirst: taskClass === 'general_swe',
      });
  }
  return `${HARNESS_GUIDANCE_LABEL}\n\n${msg}`;
}

export function applyEngineTurnPreparation(
  engine: ChatEngine,
  preparation: ChatEngineTurnPreparation,
): void {
  if (typeof engine.applyTurnPreparation === 'function') {
    engine.applyTurnPreparation(preparation);
  }
}

const defaultEngineFactory: ChatEngineFactory = (options) => new ChatEngine(options);

/**
 * Gather lightweight pre-flight context (git branch, dirty files).
 * Returns undefined when not in a git repo or when collection fails.
 */
export async function gatherChatPreflightContext(
  targetRoot: string,
): Promise<string | undefined> {
  try {
    const parts: string[] = [];
    const [branchResult, statusResult] = await Promise.all([
      runGitCommandAsync(['rev-parse', '--abbrev-ref', 'HEAD'], targetRoot, {
        timeoutMs: 2000,
      }),
      runGitCommandAsync(['status', '--short'], targetRoot, { timeoutMs: 2000 }),
    ]);
    if (branchResult.status === 0 && branchResult.stdout.trim()) {
      const raw = branchResult.stdout.trim();
      const safe = raw
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '')
        .replace(/\n/g, ' ')
        .slice(0, 120);
      parts.push(`- Current branch: ${safe}`);
    }
    if (statusResult.status === 0 && statusResult.stdout.trim()) {
      const lines = statusResult.stdout.trim().split('\n').filter(Boolean);
      parts.push(`- Modified files: ${lines.length}`);
      const diffResult = await runGitCommandAsync(['diff', '--stat'], targetRoot, {
        timeoutMs: 2000,
      });
      if (diffResult.status === 0 && diffResult.stdout.trim()) {
        const statLines = diffResult.stdout.trim().split('\n').filter(Boolean).slice(0, 8);
        parts.push(`- Changes:\n${statLines.join('\n')}`);
      }
    }
    markTurn(branchResult.status === 0 && statusResult.status === 0 ? 'gitReady' : 'gitFailed');
    // Append build/test commands from package.json
    const pkgCmds = collectPackageJsonCommands(targetRoot);
    if (pkgCmds) {
      parts.push(pkgCmds);
    }
    // C2 product honesty: probe-only (no auto-install). Nudge mutate→one verify→ENV_BLOCKED.
    const depNote = collectWorkspaceDepReadinessNote(targetRoot);
    markTurn('dependencies');
    if (depNote) {
      parts.push(depNote);
    }
    if (parts.length > 0) {
      return '## Pre-flight Context\n' + parts.join('\n');
    }
  } catch (err) {
    markTurn('preflightFailed');
    console.error(
      '  [chat] Pre-flight git info collection failed:',
      err instanceof Error ? err.message : String(err),
    );
  }
  return undefined;
}

/**
 * Collect build/test commands from package.json if present.
 * Appended to preflight context to help the model orient.
 */
function collectPackageJsonCommands(targetRoot: string): string | undefined {
  try {
    const pkgPath = path.join(targetRoot, 'package.json');
    if (!fs.existsSync(pkgPath)) return undefined;
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as Record<string, unknown>;
    const parts: string[] = [];
    const scripts = pkg['scripts'] as Record<string, string> | undefined;
    if (scripts) {
      if (scripts['test']) parts.push(`- Test command: npm test`);
      if (scripts['build']) parts.push(`- Build command: npm run build`);
      if (scripts['typecheck']) parts.push(`- TypeCheck: npm run typecheck`);
      if (scripts['lint']) parts.push(`- Lint: npm run lint`);
    }
    if (parts.length > 0) {
      return parts.join('\n');
    }
  } catch {
    // Best-effort — never throw
  }
  return undefined;
}

/**
 * Static workspace dependency note. Preparation must not import project code:
 * a Python probe executes `__init__` and arbitrary package code on the host
 * before admission. File-manifest detection is data-only, so the note reports
 * the detected kind and defers readiness to the project's own check.
 */
export function collectWorkspaceDepReadinessNote(targetRoot: string): string | undefined {
  try {
    const plan = detectWorkspaceDepPlan(targetRoot);
    if (plan.kind === 'none' || plan.kind === 'node_npm') return undefined;
    if (!plan.packageHint) return undefined;
    return `Python workspace detected (${plan.kind}). Dependency probing is disabled during preparation so project code is not executed; verify readiness with the project's own test command.`;
  } catch {
    return undefined;
  }
}

/**
 * Classify stream exceptions to honest terminal outcomes.
 * Unknown causes stay inconclusive (no outcome) rather than AGENT_FAILURE or CANCELLED.
 */
export function classifyChatStreamError(err: unknown): {
  status: ChatResult['status'];
  outcome?: TerminalOutcome;
} {
  if (isOperatorAbortError(err)) {
    return { status: 'cancelled', outcome: 'CANCELLED' };
  }
  const explicitOutcome =
    err && typeof err === 'object' && 'outcome' in err
      ? (err as { outcome?: TerminalOutcome }).outcome
      : undefined;
  const msg = err instanceof Error ? err.message : String(err);
  const fromText = classifyFailureText(msg);
  if (fromText) {
    return { status: statusForOutcome(fromText), outcome: fromText };
  }
  if (explicitOutcome && explicitOutcome !== 'AGENT_FAILURE') {
    return { status: statusForOutcome(explicitOutcome), outcome: explicitOutcome };
  }
  const code =
    err && typeof err === 'object' && 'code' in err
      ? String((err as { code?: unknown }).code)
      : '';
  const name =
    err && typeof err === 'object' && 'name' in err
      ? String((err as { name?: unknown }).name)
      : '';
  // Local machine/environment errnos are external environment failures, not
  // provider infrastructure. Use the shared classifier so this fallback cannot
  // drift from `classifyFailureText`'s message-based mapping.
  if (isLocalEnvironmentErrorText(code)) {
    return { status: 'blocked', outcome: 'BLOCKED_EXTERNAL' };
  }
  if (isInfrastructureErrorText(code) || name === 'RuntimeInvariantViolationError') {
    return { status: 'failed', outcome: 'INFRA_FAILURE' };
  }
  return { status: 'failed' };
}

function evidenceFields(input: {
  toolCalls?: ChatResult['toolCalls'] | undefined;
  runDir?: string | undefined;
  turnRouting?: ChatResult['turnRouting'] | undefined;
  turnTelemetry?: ChatResult['turnTelemetry'] | undefined;
  verifierReceipt?: ChatResult['verifierReceipt'] | undefined;
  toolCallAggregates?: ChatResult['toolCallAggregates'] | undefined;
  blockedReport?: ChatResult['blockedReport'] | undefined;
  criticReceipt?: ChatResult['criticReceipt'] | undefined;
}): Partial<ChatResult> {
  const out: Partial<ChatResult> = {};
  if (input.toolCalls && input.toolCalls.length > 0) out.toolCalls = [...input.toolCalls];
  if (input.runDir !== undefined) out.runDir = input.runDir;
  if (input.turnRouting !== undefined) out.turnRouting = input.turnRouting;
  if (input.turnTelemetry !== undefined) out.turnTelemetry = input.turnTelemetry;
  if (input.verifierReceipt !== undefined) out.verifierReceipt = input.verifierReceipt;
  if (input.toolCallAggregates !== undefined) out.toolCallAggregates = input.toolCallAggregates;
  if (input.blockedReport !== undefined) out.blockedReport = input.blockedReport;
  if (input.criticReceipt !== undefined) out.criticReceipt = input.criticReceipt;
  return out;
}

/**
 * Consume the streaming ChatEvent generator and dispatch each event to sinks.
 */
export async function consumeChatStream(
  stream: AsyncIterable<ChatEvent>,
  convRenderer: ConversationalRenderer | null,
  onStreamEvent?: (event: ChatStreamEvent) => void,
  onChatEvent?: (event: ChatEvent) => void,
  protocolSession?: ProtocolTurnSession | null,
): Promise<ChatResult> {
  let answer = '';
  let usage: SessionUsageSummary = globalCostTracker.getSessionSummary();
  let toolCalls: ChatResult['toolCalls'] | undefined;
  const accumulatedToolCalls: NonNullable<ChatResult['toolCalls']> = [];
  let runDir: string | undefined;
  let verifierReceipt: ChatResult['verifierReceipt'];
  let blockedReport: BlockedReport | null | undefined;
  let criticReceipt: ChatResult['criticReceipt'];
  let verifierTampered: boolean | undefined;
  let turnRouting: ChatResult['turnRouting'];
  let doneOutcome: ChatResult['outcome'];
  let foregroundExecutionObserved: true | undefined;
  let focusedVerificationNeeded: true | undefined;
  let delivery: ChatResult['delivery'];
  let doneBudgetExceeded = false;
  let doneTurnTelemetry: import('../../agent/chatTurnTelemetry.js').ChatTurnTelemetryRecord | undefined;
  let doneAccountingWarnings: string[] | undefined;
  let doneCostBudget: ChatResult['costBudget'];
  let doneRunAllowance: ChatResult['runAllowance'];
  let donePolicyEvents: ChatResult['policyEvents'];
  let doneReasonCode: ChatResult['reason_code'];
  let doneReasonDetail: string | undefined;
  let doneCauseClass: ChatResult['cause_class'];
  let doneGatePolicy: ChatResult['gatePolicy'];
  let doneToolCallAggregates: ChatResult['toolCallAggregates'];
  const toolIdQueue: number[] = [];
  const toolIdsByCallId = new Map<string, number>();
  let doneStatus: ChatResult['status'] | undefined;
  let receivedTerminalEvent = false;

  const snapshotEvidence = () =>
    evidenceFields({
      ...(toolCalls && toolCalls.length > 0
        ? { toolCalls }
        : accumulatedToolCalls.length > 0
          ? { toolCalls: accumulatedToolCalls }
          : {}),
      ...(runDir !== undefined ? { runDir } : {}),
      ...(turnRouting !== undefined ? { turnRouting } : {}),
      ...(doneTurnTelemetry !== undefined ? { turnTelemetry: doneTurnTelemetry } : {}),
      ...(verifierReceipt !== undefined ? { verifierReceipt } : {}),
      ...(blockedReport !== undefined ? { blockedReport } : {}),
      ...(criticReceipt !== undefined ? { criticReceipt } : {}),
    });

  try {
    for await (const event of stream) {
      if (event.type === 'tool_complete' || event.type === 'tool_failed') {
        accumulatedToolCalls.push({
          ...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
          tool: event.tool,
          target: event.target,
          ...(event.detail !== undefined ? { detail: event.detail } : {}),
          ...(event.error !== undefined ? { error: event.error } : {}),
          ...(event.exitCode !== undefined ? { exit_code: event.exitCode } : {}),
          ...(event.effect_scope !== undefined ? { effect_scope: event.effect_scope } : {}),
          ...(event.effect_status !== undefined ? { effect_status: event.effect_status } : {}),
          ...(event.mutation_paths !== undefined ? { mutation_paths: [...event.mutation_paths] } : {}),
        });
      }

      const terminalFromDispatch = dispatchChatEvent(event, {
        convRenderer,
        ...(onStreamEvent ? { onStreamEvent } : {}),
        ...(onChatEvent ? { onChatEvent } : {}),
        ...(protocolSession ? { protocolSession } : {}),
        toolIdQueue,
        toolIdsByCallId,
      });

      if (terminalFromDispatch) {
        receivedTerminalEvent = true;
        const mergedRunDir = terminalFromDispatch.runDir ?? runDir;
        const mergedRouting = terminalFromDispatch.turnRouting ?? turnRouting;
        const mergedTelemetry = terminalFromDispatch.turnTelemetry ?? doneTurnTelemetry;
        const mergedVerifier = terminalFromDispatch.verifierReceipt ?? verifierReceipt;
        const mergedBlocked = terminalFromDispatch.blockedReport ?? blockedReport;
        const mergedCritic = terminalFromDispatch.criticReceipt ?? criticReceipt;
        return {
          ...terminalFromDispatch,
          ...evidenceFields({
            toolCalls: terminalFromDispatch.toolCalls ?? accumulatedToolCalls,
            ...(mergedRunDir !== undefined ? { runDir: mergedRunDir } : {}),
            ...(mergedRouting !== undefined ? { turnRouting: mergedRouting } : {}),
            ...(mergedTelemetry !== undefined ? { turnTelemetry: mergedTelemetry } : {}),
            ...(mergedVerifier !== undefined ? { verifierReceipt: mergedVerifier } : {}),
            ...(mergedBlocked !== undefined ? { blockedReport: mergedBlocked } : {}),
            ...(mergedCritic !== undefined ? { criticReceipt: mergedCritic } : {}),
            ...(terminalFromDispatch.toolCallAggregates !== undefined ? { toolCallAggregates: terminalFromDispatch.toolCallAggregates } : {}),
          }),
        };
      }

      if (event.type === 'done') {
        answer = event.answer;
        usage = event.usage;
        toolCalls = event.toolCalls ?? (accumulatedToolCalls.length > 0 ? [...accumulatedToolCalls] : undefined);
        runDir = event.runDir ?? runDir;
        verifierReceipt = event.verifierReceipt ?? verifierReceipt;
        blockedReport = event.blockedReport ?? blockedReport;
        criticReceipt = event.criticReceipt ?? criticReceipt;
        verifierTampered = event.verifierTampered ?? verifierTampered;
        turnRouting = event.turnRouting ?? turnRouting;
        doneOutcome = event.outcome;
        foregroundExecutionObserved = event.foregroundExecutionObserved;
        focusedVerificationNeeded = event.focusedVerificationNeeded;
        delivery = event.delivery;
        doneStatus = event.status;
        doneBudgetExceeded = event.budgetExceeded === true;
        doneTurnTelemetry = event.turnTelemetry ?? doneTurnTelemetry;
        doneAccountingWarnings = event.accountingWarnings ?? doneAccountingWarnings;
        doneCostBudget = event.costBudget ?? doneCostBudget;
        doneRunAllowance = event.runAllowance ?? doneRunAllowance;
        donePolicyEvents = event.policyEvents ?? donePolicyEvents;
        doneReasonCode = event.reason_code ?? doneReasonCode;
        doneReasonDetail = event.reason_detail ?? doneReasonDetail;
        doneCauseClass = event.cause_class ?? doneCauseClass;
        doneGatePolicy = event.gatePolicy ?? doneGatePolicy;
        doneToolCallAggregates = event.toolCallAggregates ?? doneToolCallAggregates;
        receivedTerminalEvent = true;
      }

      if (event.type === 'cancelled') {
        receivedTerminalEvent = true;
        return {
          status: 'cancelled',
          outcome: 'CANCELLED',
          answer: 'Cancelled',
          usage: globalCostTracker.getSessionSummary(),
          conversation: [],
          reason_code: event.reason_code ?? 'cancelled',
          ...(event.reason_detail !== undefined ? { reason_detail: event.reason_detail } : {}),
          cause_class: event.cause_class ?? null,
          ...snapshotEvidence(),
          ...(event.turnTelemetry !== undefined ? { turnTelemetry: event.turnTelemetry } : {}),
        };
      }
    }
  } catch (err: unknown) {
    const classification = classifyChatStreamError(err);
    return {
      status: classification.status,
      ...(classification.outcome !== undefined ? { outcome: classification.outcome } : {}),
      answer: classification.status === 'cancelled'
        ? 'Cancelled'
        : err instanceof Error ? err.message : String(err),
      usage: globalCostTracker.getSessionSummary(),
      conversation: [],
      ...snapshotEvidence(),
    };
  }

  if (!receivedTerminalEvent) {
    return {
      status: 'failed',
      answer: 'Stream ended without a terminal event — possible internal error',
      usage: globalCostTracker.getSessionSummary(),
      conversation: [],
      ...snapshotEvidence(),
    };
  }

  return terminalResultFromDoneEvent(answer, usage, toolCalls, runDir, verifierReceipt, blockedReport, {
    ...(doneOutcome ? { outcome: doneOutcome } : {}),
    ...(doneBudgetExceeded ? { budgetExceeded: true } : {}),
    ...(criticReceipt ? { criticReceipt } : {}),
    ...(verifierTampered ? { verifierTampered: true } : {}),
    ...(turnRouting ? { turnRouting } : {}),
    ...(doneTurnTelemetry !== undefined ? { turnTelemetry: doneTurnTelemetry } : {}),
    ...(doneAccountingWarnings?.length ? { accountingWarnings: doneAccountingWarnings } : {}),
    ...(doneCostBudget ? { costBudget: doneCostBudget } : {}),
    ...(doneRunAllowance ? { runAllowance: doneRunAllowance } : {}),
    ...(donePolicyEvents ? { policyEvents: donePolicyEvents } : {}),
    ...(doneStatus !== undefined ? { status: doneStatus } : {}),
    ...(doneReasonDetail !== undefined ? { reason_detail: doneReasonDetail } : {}),
    ...(doneReasonCode !== undefined ? { reason_code: doneReasonCode } : {}),
    ...(doneCauseClass !== undefined ? { cause_class: doneCauseClass } : {}),
    ...(doneGatePolicy != null ? { gatePolicy: doneGatePolicy } : {}),
    ...(foregroundExecutionObserved ? { foregroundExecutionObserved } : {}),
    ...(focusedVerificationNeeded ? { focusedVerificationNeeded } : {}),
    ...(delivery ? { delivery } : {}),
    ...(doneToolCallAggregates !== undefined ? { toolCallAggregates: doneToolCallAggregates } : {}),
  });
}

function buildChatCallbacks(
  convRenderer: ConversationalRenderer | null,
  onStreamEvent?: (event: ChatStreamEvent) => void,
  onChatEvent?: (event: ChatEvent) => void,
  protocolSession?: ProtocolTurnSession | null,
): ChatCallbacks {
  const sinks = {
    convRenderer,
    ...(onStreamEvent ? { onStreamEvent } : {}),
    ...(onChatEvent ? { onChatEvent } : {}),
    ...(protocolSession ? { protocolSession } : {}),
  };

  /** Track tool metadata so onToolComplete can emit the real tool name and target. */
  const toolMetadata = new Map<number, { tool: string; target: string; toolCallId: string }>();
  let toolIdCounter = 0;
  let toolCallCounter = 0;

  return {
    onAnswerChunk: (chunk: string) => {
      dispatchChatEvent({ type: 'answer_chunk', text: chunk }, sinks);
    },
    onToolStart: (tool: string, label: string) => {
      const toolCallId = `tool-${++toolCallCounter}`;
      onChatEvent?.({ type: 'tool_start', toolCallId, tool, target: label });
      const id = convRenderer?.onToolCallStart(tool, label) ?? ++toolIdCounter;
      toolMetadata.set(id, { tool, target: label, toolCallId });
      protocolSession?.emitChatEvent({ type: 'tool_start', toolCallId, tool, target: label });
      return id;
    },
    onToolComplete: (id: number, detail?: string, error?: string, exitCode?: number) => {
      const meta = toolMetadata.get(id);
      onChatEvent?.({
        type: error !== undefined || (exitCode !== undefined && exitCode !== 0)
          ? 'tool_failed'
          : 'tool_complete',
        ...(meta?.toolCallId ? { toolCallId: meta.toolCallId } : {}),
        tool: meta?.tool ?? 'tool',
        target: meta?.target ?? String(id),
        ...(detail !== undefined ? { detail } : {}),
        ...(error !== undefined ? { error } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      });
      protocolSession?.emitChatEvent({
        type: error !== undefined || (exitCode !== undefined && exitCode !== 0)
          ? 'tool_failed'
          : 'tool_complete',
        ...(meta?.toolCallId ? { toolCallId: meta.toolCallId } : {}),
        tool: meta?.tool ?? 'tool',
        target: meta?.target ?? String(id),
        ...(detail !== undefined ? { detail } : {}),
        ...(error !== undefined ? { error } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      });
      if (meta) toolMetadata.delete(id);
      convRenderer?.onToolCallComplete(id, detail, error, exitCode);
    },
    onFileChanged: (filePath: string, adds: number, dels: number, content?: string) => {
      dispatchChatEvent(
        {
          type: 'file_changed',
          path: filePath,
          additions: adds,
          deletions: dels,
          ...(content !== undefined ? { content } : {}),
        },
        sinks,
      );
    },
    onThought: (thought: string) => {
      dispatchChatEvent({ type: 'thought', text: thought }, sinks);
    },
    onGenerationBoundary: () => {
      // Same renderer boundary the streaming dispatcher invokes on 'thinking'.
      convRenderer?.onAnswerGenerationBoundary();
    },
    onContextCompacted: (info) => {
      dispatchChatEvent(
        {
          type: 'context_compacted',
          mode: info.mode,
          beforeMessages: info.beforeMessages,
          afterMessages: info.afterMessages,
          message: info.message,
        },
        sinks,
      );
    },
    onSubAgentStart: (info) =>
      convRenderer?.onSubAgentStart(info.id, info.label, info.model),
    onSubAgentComplete: (info) =>
      convRenderer?.onSubAgentComplete(info.id, info.summary, info.tokens),
    onSubAgentFailed: (info) =>
      convRenderer?.onSubAgentFailed(info.id, info.error),
  };
}

function persistTurnAssistantCells(
  turnPersistence: TurnPersistence | null,
  convRenderer: ConversationalRenderer | null,
): void {
  if (!turnPersistence || !convRenderer) return;
  turnPersistence.persistAssistantAndToolCells(convRenderer.getCommittedHistoryCells());
}

/**
 * Run one chat turn via ChatEngine (streaming or callback path).
 */
export interface RunChatEngineOnceInput {
  task: string;
  /** Trusted host intent; runtime admission independently governs all effects. */
  operation?: RequestedTaskOperation;
  /** Trusted instructions may come from outside the reviewed source snapshot. */
  instructionRoot?: string;
  trustedGitCommonDir?: string;
  target: AgentTargetContext | null;
  executionScope?: ChatExecutionScope;
  systemContext?: string;
  model?: string;
  modelTier?: string;
  allowExpensive?: boolean;
  appendSystemPrompt?: string;
  /** Operator-declared paths the engine must never write. */
  lockedFiles?: readonly string[];
  preflightContext?: string;
  engine?: ChatEngine;
  engineFactory?: ChatEngineFactory;
  convRenderer?: ConversationalRenderer | null;
  useStreaming?: boolean;
  onStreamEvent?: (event: ChatStreamEvent) => void;
  onChatEvent?: (event: ChatEvent) => void;
  onCancel?: () => void;
  taskIntent?: TaskIntent;
  executionProfile?: ChatExecutionProfile;
  executionPolicy?: ExecutionPolicyChoice;
  runtimeMode?: ChatRuntimeMode;
  /** P03: product mode for runtime-coordinator dispatch. Defaults to chat. */
  mode?: BabelMode;
  /** P03: inject the shared runtime coordinator (surfaces / deterministic tests). */
  coordinator?: RuntimeCoordinator;
  /** A protocol host already owns the turn id and its approval transport. */
  externalProtocolTurn?: { threadId: string; turnId: number; isCancelled: () => boolean };
}

type ChatRunResult = ChatResult & {
  /** The already accepted contract, for display when the completion gate was interrupted. */
  interruptionContract?: Pick<TaskContractV1, 'task_id' | 'contract_hash' | 'verifier_requirements' | 'acceptance'>;
};

export function runChatEngineOnce(input: RunChatEngineOnceInput): Promise<ChatRunResult> {
  const policy=(input.engine && typeof input.engine.getExecutionPolicy==='function' ? input.engine.getExecutionPolicy() : undefined) ?? input.executionPolicy;
  return policy ? withExecutionPolicyChoice(policy,()=>runChatEngineOnceScoped(input)) : runChatEngineOnceScoped(input);
}

async function runChatEngineOnceScoped(input: RunChatEngineOnceInput): Promise<ChatRunResult> {
  const assertExternalTurnActive = () => {
    if (input.externalProtocolTurn?.isCancelled()) throw new Error('PROTOCOL_TURN_CANCELLED_BEFORE_DISPATCH');
  };
  assertExternalTurnActive();
  const retainedPolicy = input.engine && typeof input.engine.getExecutionPolicy === 'function'
    ? input.engine.getExecutionPolicy() : undefined;
  if (input.engine && input.executionPolicy && (!retainedPolicy ||
      retainedPolicy.profile !== input.executionPolicy.profile ||
      retainedPolicy.source !== input.executionPolicy.source ||
      retainedPolicy.expectedBoundary !== input.executionPolicy.expectedBoundary)) {
    throw new Error('The active engine execution policy does not match this turn.');
  }
  const scope=normalizeChatExecutionScope({projectRoot:input.target?.targetRoot??null,executionScope:input.executionScope});
  const projectRoot=scope.kind==='project'?scope.projectRoot:null;
  if(scope.kind==='conversation'&&(input.instructionRoot||input.systemContext||input.preflightContext))throw new Error('Conflicting project context in conversation scope');
  const factory = input.engineFactory ?? defaultEngineFactory;
  const preflightContext =
    projectRoot && !isIndependentReplyRequest(input.task)
      ? input.preflightContext ?? (await gatherChatPreflightContext(projectRoot)) ?? ''
      : '';
  assertExternalTurnActive();

  // S01/#211: resolve the effective contract ONCE from the existing TaskShape
  // machinery. Preparation, prompt compilation and limits all consume this
  // resolution; there is no second (autoClassify:false) classifier.
  const requestedOperation = isReadOnlyChat() ? 'READ_ONLY' : input.operation;
  const taskShape = resolveTaskShape(input.task, requestedOperation);
  const effectiveOperation: TaskOperation = taskShape.operation;
  const resolvedTaskClass = resolveChatTaskClass({ taskText: input.task, autoClassify: true, taskShape });
  const limits = resolveChatEngineLimits(
    {},
    input.model,
    { taskClass: resolvedTaskClass, taskText: input.task, ...(projectRoot ? { projectRoot } : {}) },
  );

  // Smallest compiled chat stack (identity / project / safety / provider / verifier)
  markTurn('compileStart');
  const chatStack = compileChatStackForRun({
    projectRoot: scope.kind === 'project' ? (input.instructionRoot ?? scope.projectRoot) : null,
    executionScope: scope,
    task: input.task,
    taskClass: resolvedTaskClass,
    ...(input.model !== undefined ? { model: input.model } : {}),
  });
  markTurn('compileDone');
  // The heuristic plan is still recorded at intent_plan.json. It is not a
  // user-channel message unless BABEL_CHAT_PRELOOP_PLAN is explicitly on.
  // READ_ONLY operations never receive that message.
  const intentPlan = compileIntentPlan(input.task, {
    taskClass: resolvedTaskClass,
    operation: effectiveOperation,
  });
  const intentPlanUserMessage = compileIntentPlanUserMessage(
    input.task,
    resolvedTaskClass,
    effectiveOperation,
  );

  const engine =
    input.engine ??
    factory({
      task: input.task,
      ...(requestedOperation ? { operation: requestedOperation } : {}),
      compiledChatStack: chatStack,
      ...(input.instructionRoot ? { instructionRoot: input.instructionRoot } : {}),
      projectRoot,
      ...(input.trustedGitCommonDir ? { trustedGitCommonDir: input.trustedGitCommonDir } : {}),
      executionScope:scope,
      ...(input.systemContext ? { systemContext: input.systemContext } : {}),
      ...(input.appendSystemPrompt ? { appendSystemPrompt: input.appendSystemPrompt } : {}),
      preflightContext,
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.modelTier !== undefined ? { modelTier: input.modelTier } : {}),
      ...(input.allowExpensive === true ? { allowExpensive: true } : {}),
      ...(input.lockedFiles && input.lockedFiles.length > 0 ? { lockedFiles: input.lockedFiles } : {}),
      maxTurns: limits.maxTurns,
      maxConversationMessages: limits.maxConversationMessages,
      maxEstimatedTokens: limits.maxEstimatedTokens,
      workspaceRoot: input.target?.workspaceRoot ?? null,
      ...(intentPlanUserMessage ? { intentPlanUserMessage } : {}),
      ...(input.executionProfile ? { executionProfile: input.executionProfile } : {}),
      ...(input.executionPolicy ? { executionPolicy: input.executionPolicy } : {}),
      ...(input.runtimeMode ? { runtimeMode: input.runtimeMode } : {}),
    });

  try {
  if (!input.engine && input.executionPolicy) {
    const id = typeof engine.getEngineRunId === 'function' ? engine.getEngineRunId() : null;
    const lease = id && typeof engine.attachSessionPolicyLease === 'function' ? acquireSessionPolicyLease(id) : null;
    try {
      recordNewSessionPolicy(engine);
      if (lease) engine.attachSessionPolicyLease(lease);
    } catch (error) {
      lease?.release();
      throw error;
    }
  }
  if (input.engine) {
    applyEngineTurnPreparation(input.engine, {
      task: input.task,
      ...(requestedOperation ? { operation: requestedOperation } : {}),
      compiledChatStack: chatStack,
      projectRoot,
      executionScope:scope,
      instructionRoot: input.instructionRoot,
      ...(input.systemContext ? { systemContext: input.systemContext } : {}),
      ...(input.appendSystemPrompt ? { appendSystemPrompt: input.appendSystemPrompt } : {}),
      preflightContext,
      ...(input.model !== undefined ? { model: input.model } : {}),
      limits,
      ...(intentPlanUserMessage ? { intentPlanUserMessage } : {}),
      ...(input.executionProfile ? { executionProfile: input.executionProfile } : {}),
      ...(input.runtimeMode ? { runtimeMode: input.runtimeMode } : {}),
    });
  }
  markTurn('turnPrepared');
  // Acceptance V0 is an opt-in recording lane. Build the patch-blind snapshot
  // before the first model turn; the kernel and TerminalOutcome stay untouched.
  let acceptanceBundle: AcceptanceRecordingBundleV0 | null = null;
  if (isAcceptanceRecordingEnabled()) {
    try {
      const taskContract = engine.getTaskContract();
      if (taskContract) {
        const revision = projectRoot ? await runGitCommandAsync(['rev-parse', 'HEAD'], projectRoot, { timeoutMs: 2_000 }) : null;
        acceptanceBundle = prepareAcceptanceRecording({
          taskContract,
          ...(revision?.status === 0 && revision.stdout.trim() ? { baselineGitHead: revision.stdout.trim() } : {}),
        });
      }
    } catch {
      // Acceptance recording is experimental and must fail soft for Chat.
      acceptanceBundle = null;
    }
  }

  const convRenderer = input.convRenderer ?? null;
  let protocolSession: ProtocolTurnSession | null = null;
  let turnPersistence: TurnPersistence | null = null;

  if (input.externalProtocolTurn) {
    if (convRenderer || getEngineThreadId(engine) !== input.externalProtocolTurn.threadId ||
        !Number.isSafeInteger(input.externalProtocolTurn.turnId) || input.externalProtocolTurn.turnId < 1) {
      throw new Error('Invalid externally owned chat turn');
    }
    turnPersistence = new TurnPersistence(input.externalProtocolTurn.threadId, input.externalProtocolTurn.turnId);
    turnPersistence.persistUserMessage(input.task);
  } else if (convRenderer) {
    const turnCtx = await prepareRendererTurn(convRenderer, engine, input.task);
    protocolSession = turnCtx.protocolSession;
    turnPersistence = turnCtx.turnPersistence;
  } else {
    const turnCtx = await prepareHeadlessTurn(engine, input.task);
    protocolSession = turnCtx.protocolSession;
    turnPersistence = turnCtx.turnPersistence;
  }

  markTurn('protocolReady');
  const threadId = getEngineThreadId(engine);
  const cancelViaProtocol = () => {
    void cancelChatEngineTurn(engine, protocolSession);
  };

  if (input.onCancel) {
    convRenderer?.setCancelTarget(input.onCancel);
  } else {
    convRenderer?.setCancelTarget(cancelViaProtocol);
  }

  const useStreaming =
    input.useStreaming ??
    (convRenderer !== null ? isChatStreamingEnabled() : true);
  assertExternalTurnActive();
  // The retained objective, not the literal "continue" or "also …", owns
  // the operation. Ask the same admission classifier without committing it.
  const retainedSubmission = input.engine && typeof engine.prepareUserSubmission === 'function' &&
    (isContinuationPrompt(input.task) || isStatusPrompt(input.task) || isAmendmentPrompt(input.task) ||
      (typeof engine.isPendingDecisionReply === 'function' && engine.isPendingDecisionReply(input.task)))
    ? engine.prepareUserSubmission({ userInput: input.task }).runtime
    : null;
  const resolvedIntent = retainedSubmission?.objectiveContinuation
    ? retainedSubmission.effectiveOperation === 'READ_ONLY' ? 'explain' : 'execute'
    : effectiveOperation === 'READ_ONLY' ? 'explain'
    : input.operation === 'CHANGE' ? 'execute'
    : input.taskIntent ?? ChatEngine.classifyChatTaskIntent(input.task);

  // P03: dispatch the controller through the shared runtime facade. For chat the
  // adapter is a pure delegation; the coordinator contributes controller
  // ownership while keeping UI/renderer state out of the runtime boundary.
  const coordinator = input.coordinator ?? createRuntimeCoordinator();
  let execution: RuntimeExecution | null = null;
  if (isRuntimeCoordinatorEnabled()) {
    const descriptor: ExecutionSessionDescriptor = {
      schemaVersion: 1,
      threadId: threadId ?? '',
      ...(scope.kind==='conversation'?{projectRoot:null,executionScope:scope}:{projectRoot:scope.projectRoot}),
      mode: input.mode ?? 'chat',
      provider: 'default',
      model: input.model ?? 'default',
      policyProfile: (typeof engine.getExecutionPolicy === 'function' ? engine.getExecutionPolicy()?.profile : undefined) ?? input.executionPolicy?.profile ?? getScopedExecutionProfile(process.env['BABEL_EXECUTION_PROFILE']),
      createdAt: new Date().toISOString(),
      kernelVersion: 'executor-kernel-v1',
      contractVersion: 'executor-contract-v1',
    };
    execution = coordinator.beginTurn({
      prepared: buildPreparedTurn(descriptor),
      threadId: threadId ?? '',
      turnId: input.externalProtocolTurn ? String(input.externalProtocolTurn.turnId)
        : protocolSession?.turnId !== undefined ? String(protocolSession.turnId) : '0',
      task: input.task,
      intent: resolvedIntent,
      subject: engine,
    });
  }

  let result: ChatResult;
  try {
    if (!input.externalProtocolTurn && desktopApprovalEnabled()) {
      startDesktopIpc();
      setDesktopCancelHandler(cancelViaProtocol);
    }
    if (!input.engine) {
      // P05/P11 headless companion: attach INSIDE the guarded region so any
      // throw before or during the stream releases the refcounted handle in
      // the `finally` below — a caller-supplied engine (REPL) keeps its own
      // reference, and a throw before this point never opened a handle.
      attachSessionAdmissionStore(engine);
    }
    markTurn('coordinatorReady');
    if (useStreaming) {
      const stream =
        execution !== null
          ? coordinator.submit(execution)
          : engine.submitMessageStream(input.task, resolvedIntent);
      result = await consumeChatStream(
        stream,
        convRenderer,
        input.onStreamEvent,
        input.onChatEvent,
        protocolSession,
      );
    } else {
      result = await engine.submitMessage(
        input.task,
        buildChatCallbacks(convRenderer, input.onStreamEvent, input.onChatEvent, protocolSession),
        resolvedIntent,
      );
      if (result.status === 'completed') {
        input.onChatEvent?.({
          type: 'done',
          answer: result.answer,
          usage: result.usage,
          status: result.status,
          ...(result.outcome !== undefined ? { outcome: result.outcome } : {}),
        });
        protocolSession?.emitChatEvent({
          type: 'done',
          answer: result.answer,
          usage: result.usage,
          status: result.status,
          ...(result.outcome !== undefined ? { outcome: result.outcome } : {}),
        });
      } else if (result.status === 'failed') {
        input.onChatEvent?.({
          type: 'failed',
          error: result.answer,
          status: result.status,
          ...(result.outcome !== undefined ? { outcome: result.outcome } : {}),
        });
        protocolSession?.emitChatEvent({
          type: 'failed',
          error: result.answer,
          status: result.status,
          ...(result.outcome !== undefined ? { outcome: result.outcome } : {}),
        });
      } else if (result.status === 'cancelled') {
        input.onChatEvent?.({
          type: 'cancelled',
          status: result.status,
          outcome: 'CANCELLED',
        });
        protocolSession?.emitChatEvent({
          type: 'cancelled',
          status: result.status,
          outcome: 'CANCELLED',
        });
      } else {
        input.onChatEvent?.({
          type: 'done',
          answer: result.answer,
          usage: result.usage,
          status: result.status,
          ...(result.outcome !== undefined ? { outcome: result.outcome } : {}),
        });
        protocolSession?.emitChatEvent({
          type: 'done',
          answer: result.answer,
          usage: result.usage,
          status: result.status,
          ...(result.outcome !== undefined ? { outcome: result.outcome } : {}),
        });
      }
    }

    persistTurnAssistantCells(turnPersistence, convRenderer);
    finalizeProtocolTurn(protocolSession);
  } finally {
    if (!input.externalProtocolTurn && desktopApprovalEnabled()) stopDesktopIpc();
    if (execution !== null) coordinator.settle(execution);
  }

  // C1: Persist intent plan to run_dir/intent_plan.json after the run
  if (intentPlan && result.runDir) {
    await persistIntentPlan(result.runDir, intentPlan);
  }

  // Persist chat stack manifest hash next to the run when possible
  if (result.runDir && chatStack.manifest_hash) {
    try {
      const manifestPath = path.join(result.runDir, 'chat_stack_manifest.json');
      fs.writeFileSync(
        manifestPath,
        JSON.stringify(
          {
            manifest_hash: chatStack.manifest_hash,
            selected_entries: chatStack.selected_entries.map((e) => ({
              id: e.id,
              layer: e.layer,
              path: e.path,
              ...(e.content_digest ? { content_digest: e.content_digest } : {}),
            })),
            deep_stages_excluded: true,
            estimated_tokens: chatStack.estimated_tokens,
            delivered_content_digest: chatStack.delivered_content_digest,
            content_disposition: chatStack.content_disposition,
            // S06/#5, M2: the engine manifest may have been refreshed from a
            // different instructionRoot than the run-level chatStack. Record
            // the engine manifest's own hash so the two halves are
            // attributable, and keep the disposition keyed to that manifest.
            engine_manifest_hash: engine.getInstructionManifest()?.manifest_hash ?? null,
            instruction_disposition:
              engine
                .getInstructionManifest()
                ?.fragments.filter((fragment) => fragment.rule_id.startsWith('session:')) ?? [],
          },
          null,
          2,
        ),
        'utf-8',
      );
    } catch {
      // best-effort telemetry
    }
  }

  if (result.runDir) {
    try {
      const runtime = engine.getParityRuntime();
      // The in-memory event list is not durable evidence.  Flush the required
      // boundary, re-read the persisted log, and bind the projection to the
      // verified prefix before publishing the additive sidecar.
      flushSessionEventLogStrict(result.runDir, runtime.sessionEvents);
      const inspected = inspectSessionEventLogFromDir(
        result.runDir,
        runtime.sessionEvents.session_id,
      );
      if (inspected.kind !== 'valid') {
        throw new Error(
          inspected.kind === 'missing'
            ? `durable session event log missing at ${inspected.path}`
            : `durable session event log invalid: ${inspected.error.message}`,
        );
      }
      const causalEvents = inspected.log.events;
      const lastEvent = causalEvents.at(-1);
      const causalEvidence = buildChatCausalEvidence(
        causalEvents,
        {
          expectedSessionId: inspected.log.session_id,
          expectedEventKinds: ['turn_ended'],
          durablePrefix: {
            sessionId: inspected.log.session_id,
            lastSeq: lastEvent?.seq ?? -1,
            ...(lastEvent?.event_id ? { lastEventId: lastEvent.event_id } : {}),
          },
        },
      );
      fs.writeFileSync(
        path.join(result.runDir, 'chat_causal_evidence.json'),
        JSON.stringify(causalEvidence, null, 2),
        'utf-8',
      );
    } catch (error) {
      // Evidence projection is additive; never replace durable truth with an
      // in-memory success claim. Keep the failure visible to operators and in
      // a diagnostic artifact when the run directory is writable.
      const message = error instanceof Error ? error.message : String(error);
      const diagnostic = {
        schema_version: 'chat-causal-evidence-error.v1',
        consistency: 'unknown',
        completeness: 'unknown',
        durability: 'unverified',
        error: message,
      };
      try {
        fs.writeFileSync(
          path.join(result.runDir, 'chat_causal_evidence_error.json'),
          JSON.stringify(diagnostic, null, 2),
          'utf-8',
        );
      } catch (diagnosticError) {
        const diagnosticMessage =
          diagnosticError instanceof Error ? diagnosticError.message : String(diagnosticError);
        console.error(`[chat] causal evidence diagnostic persistence failed: ${diagnosticMessage}`);
      }
      console.error(`[chat] causal evidence projection failed: ${message}`);
    }
  }

  if (acceptanceBundle && result.runDir) {
    recordAcceptanceArtifacts(result.runDir, acceptanceBundle);
  }

  if (input.runtimeMode === 'headless' && (result.reason_detail === 'output_truncated' || result.outcome === 'BUDGET_EXHAUSTED')) {
    const contract = engine.getTaskContract?.();
    if (contract) return { ...result, interruptionContract: contract };
  }
  return result;
  } finally {
    if (!input.engine && typeof engine.closeAdmissionStore === 'function') engine.closeAdmissionStore();
  }
}

/** Use retained tool evidence to present truthful recovery advice after a cutoff. */
export function chatLengthStopActions(result: ChatResult, retainedLog?: SessionEventLog): string[] | undefined {
  if (result.reason_code !== 'provider_failure' || result.reason_detail !== 'output_truncated') return undefined;
  const turnId = result.turnTelemetry?.turnId;
  const inspected = !retainedLog && result.runDir && turnId
    ? inspectSessionEventLogFromDir(result.runDir, path.basename(result.runDir))
    : null;
  const log = retainedLog ?? (inspected?.kind === 'valid' ? inspected.log : undefined);
  const events = log && turnId ? log.events.filter(event => event.turn_id === turnId) : [];
  const terminal = events.filter(event => event.kind === 'turn_ended').at(-1);
  let effects: LengthStopEffects = 'unsettled';
  if (log && terminal?.kind === 'turn_ended' && terminal.reason_detail === 'output_truncated' &&
      events.some(event => event.kind === 'user_submitted')) {
    const tools = result.toolCalls ?? [];
    const settledTools = new Set(tools
      .filter(tool => tool.effect_status === 'confirmed_change' || tool.effect_status === 'confirmed_no_change')
      .map(tool => tool.toolCallId));
    const preventedStarts = new Set(events.flatMap(event =>
      (event.kind === 'tool_completed' || event.kind === 'tool_failed' || event.kind === 'tool_cancelled') &&
        event.preDispatchNoEffect === true ? [event.idempotency_key] : []));
    const unknown = tools.some(tool => tool.effect_status === 'indeterminate') ||
      events.some(event => event.kind === 'mutation_batch' &&
        ['pending', 'reconcile_needed', 'rollback_failed'].includes(event.status ?? '')) ||
      interruptedToolRecoveries(log).some(tool => tool.state === 'TOOL_OUTCOME_UNKNOWN' && tool.effectClass !== 'read_only') ||
      log.events.some(event => event.kind === 'tool_cancelled' && event.recovery_state === 'TOOL_OUTCOME_UNKNOWN' &&
        (event.effect_class ?? classifyToolEffect(event.tool_name)) !== 'read_only' &&
        !(event.args_digest && hasRecoveredOutcomeReconciliationAuthorization(log, event.idempotency_key, event.args_digest))) ||
      events.some(event => event.kind === 'tool_started' &&
        (event.effect_class ?? classifyToolEffect(event.tool_name)) !== 'read_only' &&
        !settledTools.has(event.tool_call_id) && !preventedStarts.has(event.idempotency_key));
    if (!unknown) {
      effects = events.some(event => event.kind === 'mutation_batch' && isRecordedWorkspaceChange(event)) ||
        tools.some(tool => isConfirmedMutation({ tool: tool.tool, error: tool.error, effectStatus: tool.effect_status, effectScope: tool.effect_scope }))
        ? 'retained_change' : 'no_change';
    }
  }
  return terminalReasonGuidance(result.reason_code, result.reason_detail, effects).nextActions;
}

/** Map ChatResult to a `run --mode chat` payload (chat_engine orchestrator). */
export function buildChatRunPayload(
  result: ChatRunResult,
  context: {
    task: string;
    project?: string;
    projectRoot: string | null;
    executionScope?: ChatExecutionScope;
    workspaceRoot?: string | null;
    model?: string;
    modelTier?: string;
  },
  opts?: { taskIntent?: TaskIntent },
): Record<string, unknown> {
  const verifier = result.verifierReceipt;
  const gatePolicy = result.gatePolicy;
  const turnId = result.turnTelemetry?.turnId;
  const journal = result.runDir && turnId
    ? inspectSessionEventLogFromDir(result.runDir, path.basename(result.runDir))
    : null;
  const turnEvents = journal?.kind === 'valid'
    ? journal.log.events.filter(event => event.turn_id === turnId)
    : [];
  const recordedChecks = projectRecordedVerifierChecks(turnEvents, verifier);
  const displayedCheck = journal?.kind === 'valid' ? recordedChecks.at(-1)
    : journal?.kind === 'invalid' || !verifier ? undefined
      : { ...verifier, historical: isHistoricalVerifierCheck(verifier, false) };
  const isExecute = opts?.taskIntent === 'execute' || opts?.taskIntent === undefined;
  const budgetStop = result.reason_detail !== 'output_truncated' && (
    result.outcome === 'BUDGET_EXHAUSTED' ||
    (result.outcome === undefined && result.status === 'failed' && result.budgetExceeded === true)
  );
  const interrupted = budgetStop || result.reason_detail === 'output_truncated';
  const checkReceiptId = displayedCheck?.receiptId;
  const interruptedAttempt = interrupted && displayedCheck && checkReceiptId !== undefined ? turnEvents.find(event =>
    event.kind === 'verifier_attempt' && event.authoritative && event.tool_call_id !== undefined &&
    hasSettledVerifierResult(turnEvents, event) &&
    event.receipt?.receiptId === checkReceiptId && event.receipt.authority === true &&
    event.receipt.command === displayedCheck.command && event.receipt.exit_code === displayedCheck.exit_code
  ) : undefined;
  const interruptedReceipt = interruptedAttempt?.kind === 'verifier_attempt' ? interruptedAttempt.receipt : undefined;
  let interruptedCurrency;
  if (context.projectRoot && interruptedReceipt && !displayedCheck?.historical) {
    try {
      interruptedCurrency = evaluateChatVerifierReceiptCurrencySync(context.projectRoot, interruptedReceipt);
    } catch {
      // An unreadable revision is insufficient to associate the check with the current files.
    }
  }
  const historicalCheck = displayedCheck?.historical || interruptedCurrency?.stale === true;
  // Map truthful TerminalOutcome to legacy AskAnswer status.
  // Falls back to old heuristics when outcome is absent (test fixtures).
  const answerStatus = (() => {
    const o = result.outcome;
    if (o !== undefined) {
      switch (o) {
        case 'VERIFIED_COMPLETE': return 'ANSWER_READY' as const;
        case 'UNVERIFIED_PATCH': return 'ANSWER_READY' as const;
        case 'NO_CHANGE_REQUIRED': return 'ANSWER_READY' as const;
        case 'BLOCKED_EXTERNAL': return 'BLOCKED' as const;
        case 'BLOCKED_POLICY': return 'BLOCKED' as const;
        case 'INVALID_TASK': return 'BLOCKED' as const;
        case 'NEEDS_HUMAN_DECISION': return 'BLOCKED' as const;
        case 'BUDGET_EXHAUSTED': return 'BUDGET_EXCEEDED' as const;
        case 'CANCELLED': return 'NEEDS_MORE_CONTEXT' as const;
        case 'INFRA_FAILURE': return 'BLOCKED' as const;
        case 'AGENT_FAILURE': return 'BLOCKED' as const;
      }
    }
    // Legacy fallback for test fixtures without outcome
    if (result.status === 'completed') return 'ANSWER_READY' as const;
    if (result.status === 'blocked') return 'BLOCKED' as const;
    if (
      result.budgetExceeded ||
      /\bBUDGET_EXCEEDED\b/i.test(result.answer) ||
      /Time budget exceeded/i.test(result.answer) ||
      /Cost budget exceeded/i.test(result.answer) ||
      /Token explosion with zero mutations/i.test(result.answer)
    ) {
      return 'BUDGET_EXCEEDED' as const;
    }
    return 'NEEDS_MORE_CONTEXT' as const;
  })();

  const liteCommand = isExecute ? ('fix' as const) : ('ask' as const);

  const payload = buildAskResultPayload({
    answer: {
      schema_version: 1 as const,
      status: answerStatus,
      summary: result.answer.slice(0, 200),
      answer: result.answer,
      facts: [],
      assumptions: [],
      evidence: [],
      next: [],
    },
    task: context.task,
    ...(context.project !== undefined ? { project: context.project } : {}),
    ...(context.projectRoot!==null?{projectRoot:context.projectRoot}:{}),
    usageSummary: result.usage,
    sessionLoopSteps: [],
    lite: true,
    liteCommand,
    suppressImplementationNext: isExecute || budgetStop || result.outcome === 'UNVERIFIED_PATCH',
    ...(result.runDir !== undefined ? { runDir: result.runDir } : {}),
    ...(result.outcome !== undefined ? { outcome: result.outcome } : {}),
  }) as unknown as Record<string, unknown>;

  if (result.accountingWarnings?.length) payload['warnings'] = result.accountingWarnings;
  payload['command'] = 'run';
  payload['project_root'] = context.projectRoot;
  payload['execution_scope'] = normalizeChatExecutionScope(context);
  payload['mode'] = 'chat';
  payload['inspection_coverage'] = chatInspectionCoverage(result.toolCalls);
  // Chat has its own durable records; inherited Ask paths are not evidence.
  const evidence = payload['evidence'] as Record<string, unknown>;
  evidence['artifacts'] = result.runDir ? [
    'thread_events.json', 'chat_causal_evidence.json', 'context-checkpoint.json',
    'transcript.jsonl', 'policy-events.jsonl',
    'native-tool-rejection.json',
  ].map(name => path.join(result.runDir!, name)).filter(file => fs.existsSync(file)) : [];
  payload['checks'] = recordedChecks.length
    ? [...new Set(recordedChecks.map(check => check.command))]
    : displayedCheck ? [displayedCheck.command] : [];
  payload['verifier_receipt_settlement_count'] = turnEvents.length > 0 ? recordedChecks.length : null;
  // Ensure terminal_outcome is always visible on the run payload when known.
  if (result.delivery) payload['delivery'] = result.delivery;
  if (result.outcome !== undefined) {
    payload['terminal_outcome'] = result.outcome;
  }
  if (typeof result.runDir === 'string' && result.runDir.length > 0) {
    const sessionId = path.basename(result.runDir);
    if (/^[\w-]{1,80}$/.test(sessionId)) payload['session_id'] = sessionId;
  }
  // D03: carry the structured terminal reason alongside the outcome.
  if (result.reason_code !== undefined) {
    payload['reason_code'] = result.reason_code;
    if (result.reason_code === 'context_preparation_failed') {
      payload['next'] = terminalReasonGuidance(result.reason_code, result.reason_detail).nextActions;
    }
  }
  if (result.reason_detail !== undefined) {
    payload['reason_detail'] = result.reason_detail;
  }
  const review = checkFollowUp(turnEvents)
  const unboundCheckAction = result.focusedVerificationNeeded ? focusedCheckAction(turnEvents) : undefined;
  const cutoffActions = chatLengthStopActions(result, journal?.kind === 'valid' ? journal.log : undefined);
  if (cutoffActions) payload['next'] = cutoffActions;
  else if (isExecute && result.outcome === 'UNVERIFIED_PATCH' && result.focusedVerificationNeeded &&
      !result.reason_code && !result.verifierTampered && displayedCheck?.exit_code === 0 &&
      !displayedCheck.historical && Array.isArray(payload['next']) && payload['next'].length === 0) {
    payload['next'] = [unboundCheckAction ?? FOCUSED_VERIFICATION_ACTION]
  } else if (isExecute && !result.verifierTampered && review.failure && displayedCheck &&
      !displayedCheck.historical && displayedCheck.exit_code !== 0 && result.reason_code === 'verification_failed' &&
      Array.isArray(payload['next']) && payload['next'].length === 0) {
    payload['next'] = [review.failure]
  }
  if (result.cause_class !== undefined) {
    payload['cause_class'] = result.cause_class;
  }
  const checkResult = displayedCheck && {
    status: displayedCheck.exit_code === 0 ? 'passed' : 'failed',
    commands: [displayedCheck.command],
    exit_code: displayedCheck.exit_code,
    ...(review.snapshot ? { execution_source: 'host_input_snapshot' } : {}),
  };
  payload['verification'] = historicalCheck
    ? {
        status: 'skipped',
        commands: [],
        skipped_reason: 'Previous check is stale for the current files',
        historical_check: checkResult,
      }
    : checkResult ?? {
        status: !interrupted && (gatePolicy === 'none' || !isExecute) ? 'not_required' : 'skipped',
        commands: [],
        skipped_reason: 'No settled verifier receipt was recorded',
      };
  payload['routing'] = {
    orchestrator: 'chat_engine',
    requested_model: context.model ?? null,
    requested_model_tier: context.modelTier ?? null,
    target_project: context.project ?? null,
    task_category: 'Chat',
    pipeline_mode: 'chat',
    domain_id: null,
    model_adapter_id: null,
    selected_entry_ids: [],
    prompt_manifest_count: 0,
  };
  let status: 'pass' | 'fail' | 'not_required' | 'not_run' | 'incomplete' | 'stale' | 'unknown';
  let required: boolean | null;
  let reason: string;
  let verification: { command: string; exit_code: number; summary: string } | null;
  /** W1: only allowlisted project/dataset commands may green completion_verification. */
  let authority: boolean | null = null;

  const countGap = !interrupted && !historicalCheck && !result.verifierTampered &&
    result.outcome === 'BLOCKED_POLICY' && result.reason_code === 'recovery_exhausted' &&
    result.blockedReport?.checked?.some(entry => entry.action === 'completion_gate' && entry.target === 'test_results')
  if (countGap) {
    required = true
    status = 'incomplete'
    reason = TEST_COUNT_OBSERVATION
    verification = null
    payload['next'] = [TEST_COUNT_ACTION]
  } else if (interrupted) {
    const stop = budgetStop ? 'the task budget ran out' : 'the provider length stop';
    const contract = result.interruptionContract;
    const requiredCommands = contract?.verifier_requirements ?? [];
    const requiredCriteria = contract?.acceptance.filter(criterion => criterion.required &&
      ['unit_test', 'integration_test', 'e2e', 'build', 'lint', 'typecheck', 'security'].includes(criterion.type)) ?? [];
    required = requiredCommands.length > 0 || requiredCriteria.length > 0 ||
      gatePolicy === 'required' || gatePolicy === 'strict' ? true : gatePolicy === 'none' ? false : null;
    // The observed result is already in verification and the journal. Reserve completion
    // evidence for an actual completion decision, including for legacy report consumers.
    verification = null;
    if (displayedCheck && historicalCheck) {
      status = 'stale';
      reason = `Previous check "${displayedCheck.command}" is stale for the current files.`
      if (budgetStop) reason += ' The task budget ran out.'
    } else if (displayedCheck) {
      const owner = interruptedReceipt?.executionContext;
      const boundToTask = contract && owner?.taskId === contract.task_id && owner.contractHash === contract.contract_hash &&
        interruptedCurrency?.stale === false && (
          (owner.workingDirectory === owner.workspaceRoot &&
            requiredCommands.some(command => commandsMatchForExecutableBinding(command, displayedCheck.command))) ||
          requiredCriteria.some(({ verification: criterion }) =>
            frozenVerificationMatchesTrustedCommand(criterion, displayedCheck.command) &&
            owner.workingDirectory === path.resolve(owner.workspaceRoot, criterion.working_directory ?? '.') &&
            (!criterion.environment_policy || criterion.environment_policy === interruptedReceipt?.environment_policy) &&
            (!criterion.target || criterion.target === interruptedReceipt?.target))
        );
      status = boundToTask && displayedCheck.exit_code !== 0 ? 'fail' : 'incomplete';
      const observed = displayedCheck.exit_code === 0 ? 'passed' : `exited with code ${displayedCheck.exit_code}`;
      reason = `Check "${displayedCheck.command}" ${observed} before ${stop}.${boundToTask
        ? ' Task completion remains unverified.'
        : ' Current verification of the accepted task could not be established.'}`;
    } else if (required === true) {
      status = 'not_run';
      reason = `The accepted task requires verification, but no settled check was recorded before ${stop}.`;
    } else if (required === false) {
      status = 'not_required';
      reason = 'Verification policy is none — no verifier was required.';
    } else {
      status = 'unknown';
      reason = `No accepted verifier obligation could be established before ${stop}.`;
    }
    if (budgetStop) {
      // An absent receipt can still represent a started or timed-out process.
      // Preserve that evidence before the internal process state is serialized.
      const detail = displayedCheck || required !== false
        ? missingVerifierDiagnostic(result, context.task, displayedCheck, turnEvents, displayedCheck ? 'additional_attempt' : 'full')
        : undefined
      if (detail) reason += ' ' + detail.reason;
      if (!displayedCheck && !result.verifierTampered && review.unavailable) reason += ' ' + review.unavailable;
      if (Array.isArray(payload['next']) && payload['next'].length === 0) {
        payload['next'] = [detail?.next ?? (displayedCheck && !historicalCheck && !result.verifierTampered
          ? 'Review the recorded check and which requirements it covered. Inspect the remaining changes before continuing.'
          : 'Inspect the current files and tool log for partial effects before continuing. Keep existing command restrictions in place.')];
      }
    }
  } else if (verifier) {
    const isAuth = isAuthoritativeVerifierCommand(verifier.command);
    authority = isAuth;
    const historical = isHistoricalVerifierCheck(verifier, false) ||
      (displayedCheck?.historical === true && displayedCheck.receiptId !== undefined &&
        displayedCheck.receiptId === verifier.receiptId);
    if (historical) {
      status = 'not_run';
      required = gatePolicy === 'required' || gatePolicy === 'strict';
      reason = `Previous check "${verifier.command}" is stale for the current files.`;
      verification = verifier;
    } else if (!isAuth) {
      // Defense in depth: never report pass on install/ad-hoc/probe receipts
      // even if an older engine path leaked them into verifierReceipt.
      status = 'not_run';
      required = gatePolicy === 'required' || gatePolicy === 'strict';
      reason = `Verifier "${verifier.command}" is not an authoritative project/dataset test command (install, ad-hoc, or probe).`;
      verification = verifier;
    } else if (verifier.exit_code === 0 && result.outcome !== undefined &&
      result.outcome !== 'VERIFIED_COMPLETE' && result.outcome !== 'NO_CHANGE_REQUIRED') {
      status = 'not_run';
      required = gatePolicy === 'required' || gatePolicy === 'strict';
      reason = unboundCheckAction
        ? `Check "${verifier.command}" passed. A required behavior still has no bound check.`
        : `Check "${verifier.command}" passed. The run did not establish completion verification.`;
      verification = verifier;
    } else {
      status = verifier.exit_code === 0 ? 'pass' : 'fail';
      required = true;
      reason = `Verifier "${verifier.command}" exited with code ${verifier.exit_code}.`;
      verification = verifier;
    }
  } else if (!isExecute && result.outcome === 'UNVERIFIED_PATCH' && gatePolicy === 'none') {
    status = 'incomplete';
    required = false;
    reason = 'The answer could not be verified against current project evidence.';
    verification = null;
    if (Array.isArray(payload['next']) && !payload['next'].length) {
      payload['next'] = ['Check the requested facts against the current files before relying on this answer.'];
    }
  } else if (gatePolicy === 'none') {
    status = 'not_required';
    required = false;
    reason = 'Verification policy is none — no verifier was required.';
    verification = null;
  } else if (gatePolicy === 'required' || gatePolicy === 'strict') {
    status = 'not_run';
    required = true;
    reason = 'No completion verifier receipt was recorded.'
    verification = null;
  } else {
    status = 'not_required';
    required = false;
    reason = 'Completion verification is not required for chat engine runs.';
    verification = null;
  }

  if (!interrupted && required && status === 'not_run') {
    const diagnostic = missingVerifierDiagnostic(result, context.task, displayedCheck, turnEvents)
    if (diagnostic) {
      reason = review.unavailable && !displayedCheck && !result.verifierTampered &&
        (!result.reason_code || result.reason_code === 'recovery_exhausted' || result.reason_code === 'verification_failed')
        ? `${diagnostic.reason} ${review.unavailable}` : diagnostic.reason
      if (isExecute && Array.isArray(payload['next']) &&
          (!payload['next'].length || result.focusedVerificationNeeded)) {
        payload['next'] = [diagnostic.next, ...payload['next']]
      }
    }
  }

  payload['completion_verification'] = {
    schema_version: 1,
    status,
    reason,
    required,
    verification,
    authority,
  };

  // Surface toolCalls for evidence linking — always include even when empty
  payload['toolCalls'] = result.toolCalls ?? [];

  // Slice 2/7: per-turn effort/cost routing for campaign cell telemetry.
  // Always emit (even empty) so SWE-Pro can roll up effort without relying on
  // optional stream-done fields that may be dropped in headless JSON.
  const turnRouting = Array.isArray(result.turnRouting) ? result.turnRouting : [];
  payload['turnRouting'] = turnRouting;
  payload['turn_routing'] = turnRouting;
  if (result.turnTelemetry !== undefined) payload['turnTelemetry'] = result.turnTelemetry;

  // Policy events: dual keys for harness extractors (policy_events / policyEvents)
  const policyEventsOut = Array.isArray(result.policyEvents)
    ? result.policyEvents
    : Array.isArray((result as unknown as Record<string, unknown>)['policyEvents'])
      ? ((result as unknown as Record<string, unknown>)['policyEvents'] as unknown[])
      : [];
  payload['policyEvents'] = policyEventsOut;
  payload['policy_events'] = policyEventsOut;

  // A1: Aggregate tool call counts derived from toolCalls
  const toolCalls = result.toolCalls ?? [];
  const aggregates = result.toolCallAggregates ?? computeToolCallAggregates(toolCalls);
  payload['tool_call_count'] = aggregates.tool_call_count;
  // Keep the historical field for consumers; the explicit alias clarifies it is an invocation count.
  payload['verifier_attempt_count'] = aggregates.verifier_attempt_count;
  payload['verifier_tool_call_count'] = aggregates.verifier_attempt_count;
  payload['verifier_execution_count'] = result.toolCallAggregates?.verifier_execution_count ?? null;
  payload['tools_before_first_write'] = computeToolsBeforeFirstWrite(toolCalls);

  // A4: Patch reality snapshot (derived from toolCalls; harness fills git fields)
  const writeCountFromTools = toolCalls.filter(tc => isConfirmedMutation({
      tool: tc.tool,
      error: tc.error,
      effectStatus: tc.effect_status,
      effectScope: tc.effect_scope,
      mutationPaths: tc.mutation_paths,
    })).length;
  const changedFiles = [...new Set(toolCalls.flatMap(tc => confirmedMutationPaths({
    tool: tc.tool,
    target: tc.target,
    error: tc.error,
    effectStatus: tc.effect_status,
    effectScope: tc.effect_scope,
    mutationPaths: tc.mutation_paths,
  })))];
  payload['write_count'] = writeCountFromTools;
  payload['changed_files'] = changedFiles;
  payload['patch_reality'] = {
    patch_bytes: 0,  // harness fills this; CLI can't know git diff
    changed_files: changedFiles,
    empty_patch: writeCountFromTools === 0,
    capture_method: 'tool_log',
    tool_write_count: writeCountFromTools,
    git_write_signal: false,  // harness fills this
  };

  // A4: Transcript path — set by harness if available
  payload['transcript_path'] = null;

  // Surface verifier receipt
  // The interrupted turn can describe an earlier check, but it has no
  // settled completion receipt of its own.
  if (!interrupted && !countGap && result.verifierReceipt) {
    payload['verifier_receipt'] = result.verifierReceipt;
  }

  // Idea 14: Surface asymmetric diff critic receipt (model + tier for A/B)
  if (result.criticReceipt) {
    payload['critic_receipt'] = {
      verdict: result.criticReceipt.verdict,
      reasons: result.criticReceipt.reasons,
      confidence: result.criticReceipt.confidence,
      ...(result.criticReceipt.model ? { model: result.criticReceipt.model } : {}),
      ...(result.criticReceipt.tier ? { tier: result.criticReceipt.tier } : {}),
      ...(result.criticReceipt.skippedReason
        ? { skipped_reason: result.criticReceipt.skippedReason }
        : {}),
      ...(result.criticReceipt.latency_ms !== undefined
        ? { latency_ms: result.criticReceipt.latency_ms }
        : {}),
    };
  }

  if (result.activeContext && typeof result.activeContext.modelId === 'string') {
    const source = result.activeContext.source;
    if (source === 'provider_prompt_tokens' || source === 'estimated' || source === 'unknown') {
      payload['active_context'] = {
        tokens: result.activeContext.tokens,
        model_id: result.activeContext.modelId,
        source,
      };
    }
  }

  // Honest budget-kill classification for harness failure_class mapping.
  // user_status stays within UserFacingStatus via outcome (failed); keep
  // budget_exceeded as a dedicated machine flag, not a user_status string.
  if (
    result.budgetExceeded ||
    answerStatus === 'BUDGET_EXCEEDED' ||
    result.outcome === 'BUDGET_EXHAUSTED'
  ) {
    payload['budget_exceeded'] = true;
    payload['failure_class_hint'] = 'budget_exceeded';
    if (result.outcome === undefined) {
      payload['user_status'] = 'failed';
    }
  }

  // W0.4: env-red honesty — ENV_BLOCKED distinct from fail / empty success
  const implementorHarness = resolveImplementorHarnessFields({
    answer: result.answer,
    ...(result.toolCalls !== undefined ? { toolCalls: result.toolCalls } : {}),
    hasAnyWrites: writeCountFromTools > 0,
    emptyPatch: writeCountFromTools === 0,
    legacyAnswerStatus: answerStatus,
    readOnly: result.outcome === 'NO_CHANGE_REQUIRED',
  });
  payload['env_blocked'] = implementorHarness.env_blocked;
  payload['empty_patch_scoreable'] = implementorHarness.empty_patch_scoreable;
  payload['empty_patch_score_reason'] = implementorHarness.empty_patch_score_reason;

  // W1.2 / Wave 1 exit #3: phase-gate write blocks visible + counted in harness JSON
  const resultExtras = result as unknown as Record<string, unknown>;
  const policyEventsForGate = Array.isArray(result.policyEvents)
    ? result.policyEvents
    : Array.isArray(resultExtras['policyEvents'])
      ? (resultExtras['policyEvents'] as Array<{ kind: string; detail?: string; tool?: string }>)
      : [];
  const blockedAttemptsForGate = Array.isArray(resultExtras['blockedAttempts'])
    ? (resultExtras['blockedAttempts'] as Array<{ reason: string; tool: string }>)
    : [];
  const phaseGateMetrics = countPhaseGateWriteBlocks({
    policyEvents: policyEventsForGate,
    blockedAttempts: blockedAttemptsForGate,
  });
  payload['phase_gate_block_count'] = phaseGateMetrics.phase_gate_block_count;
  payload['phase_gate_write_block_count'] = phaseGateMetrics.phase_gate_write_block_count;
  if (phaseGateMetrics.visibility_line) {
    payload['phase_gate_write_block_visibility'] = phaseGateMetrics.visibility_line;
  }
  if (implementorHarness.env_blocked) {
    // Pri-3: never leave status=BLOCKED + terminal_outcome=BLOCKED_POLICY on env red.
    payload['status'] = implementorHarness.status; // ENV_BLOCKED when no writes
    payload['failure_class_hint'] = implementorHarness.failure_class_hint;
    payload['user_status'] =
      writeCountFromTools > 0 ? 'partial' : 'blocked';
    // Host env is external, not policy thrash — normalize outcome for scoreboard.
    if (writeCountFromTools === 0) {
      payload['terminal_outcome'] = 'BLOCKED_EXTERNAL';
      if (payload['status'] !== 'ENV_BLOCKED') {
        payload['status'] = 'ENV_BLOCKED';
      }
    } else if (
      payload['terminal_outcome'] === 'BLOCKED_POLICY' ||
      result.outcome === 'BLOCKED_POLICY'
    ) {
      // Patch present but verify blocked by env — still external, not policy.
      payload['terminal_outcome'] = 'BLOCKED_EXTERNAL';
    }
    if (implementorHarness.operator_card) {
      payload['env_blocked_card'] = implementorHarness.operator_card;
    }
    // Keep patch_reality.empty_patch truthful, but quarantine KPI scoring.
    const pr = payload['patch_reality'] as Record<string, unknown> | undefined;
    if (pr && typeof pr === 'object') {
      pr['env_blocked'] = true;
      pr['empty_patch_scoreable'] = implementorHarness.empty_patch_scoreable;
    }
  } else if (
    // Policy block must not be labeled ENV_BLOCKED; ensure outcome stays policy.
    result.outcome === 'BLOCKED_POLICY' &&
    payload['status'] === 'BLOCKED'
  ) {
    payload['terminal_outcome'] = 'BLOCKED_POLICY';
    payload['failure_class_hint'] = payload['failure_class_hint'] ?? 'blocked_policy';
  }

  // Surface run_dir
  payload['run_dir'] = result.runDir ?? null;

  // BLOCKED: Surface blocked report when present
  if (result.blockedReport) {
    payload['blocked_report'] = result.blockedReport;
  } else if (
    result.answer &&
    /(?:^|\n)\s*BLOCKED\b/.test(result.answer) &&
    Array.isArray(result.toolCalls)
  ) {
    // R1 fallback: detect a protocol-shaped BLOCKED declaration in the answer
    // text when the engine didn't produce a structured report (e.g., streaming
    // path edge cases). F4/R0-A: prose is a report, not authority — the
    // synthesized report may only exist when the tool log independently proves a
    // TYPED blocking origin via the same predicate the engine uses (R0-5). A
    // successful read/grep, a red test, a compile error or a failed search plus
    // a BLOCKED sentence keeps the real outcome and emits no report.
    const toolLog = (result.toolCalls as Array<Record<string, unknown>>).map(tc => ({
      tool: String(tc['tool'] ?? ''),
      target: String(tc['target'] ?? ''),
      ...(typeof tc['exit_code'] === 'number' ? { exit_code: tc['exit_code'] } : {}),
      ...(typeof tc['error'] === 'string' ? { error: tc['error'] } : {}),
      ...(typeof tc['stdout'] === 'string' ? { stdout: tc['stdout'] } : {}),
      ...(typeof tc['stderr'] === 'string' ? { stderr: tc['stderr'] } : {}),
    }));
    const report = detectAndBuildBlockedReport(result.answer, toolLog);
    if (report) {
      payload['blocked_report'] = report;
      // Also update the payload status so the benchmark recognizes the BLOCKED outcome
      payload['status'] = 'BLOCKED';
      // R0-9: keep the tuple coherent — the typed report reason drives the
      // terminal outcome and reason fields too, not just the nested report.
      if (report.reason_code !== undefined) {
        payload['reason_code'] = report.reason_code;
        const derived = outcomeFromReasonCode(report.reason_code);
        if (derived !== undefined) payload['terminal_outcome'] = derived;
      }
      if (report.cause_class !== undefined) {
        payload['cause_class'] = report.cause_class;
      }
    }
  }

  // R2: Surface read dedupe cache hit count for evidence (always include, even when 0)
  payload['dedupe_hit_count'] = result.dedupeHitCount ?? 0;

  // R9: Surface verifier tampering flag
  if (result.verifierTampered) {
    payload['verifier_tampered'] = true;
  }

  // B4: Prompt stack fingerprint for run provenance
  if (result.promptFingerprint) {
    payload['fingerprint'] = result.promptFingerprint;
  }

  // B3: Blocked attempt ledger
  const blockedAttempts = (result as unknown as Record<string, unknown>)['blockedAttempts'];
  if (Array.isArray(blockedAttempts) && blockedAttempts.length > 0) {
    payload['blocked_attempts'] = blockedAttempts;
    const blockedCounts = (result as unknown as Record<string, unknown>)['blockedAttemptCounts'];
    if (blockedCounts && typeof blockedCounts === 'object') {
      payload['blocked_attempt_counts'] = blockedCounts;
    }
  }

  // B2: Turn decision summaries
  const turnSummaries = (result as unknown as Record<string, unknown>)['turnSummaries'];
  if (Array.isArray(turnSummaries) && turnSummaries.length > 0) {
    payload['turn_summaries'] = turnSummaries;
  } else {
    payload['turn_summaries'] = [];
  }

  return payload;
}

function shouldUseConversationalRenderer(outputFormat: 'text' | 'json' | 'stream-json'): boolean {
  return (
    outputFormat === 'text' &&
    currentInvocationSettings()?.['presentation'] !== 'plain' &&
    process.stdout.isTTY &&
    !process.env['CI'] &&
    !process.env['NO_COLOR']
  );
}

function finishConversationalRenderer(
  convRenderer: ConversationalRenderer | null,
  result: ChatResult,
  preRunCost: number,
): void {
  if (!convRenderer) return;

  for (const message of result.accountingWarnings ?? []) console.warn(`Warning: ${message}`);
  const postRunCost = globalCostTracker.getSessionSummary().totalCostUSD;
  if (result.status === 'failed') {
    convRenderer.fail(new Error(result.answer || 'Chat task failed'), { render: false });
  } else {
    convRenderer.onSummary({
      status: 'pass',
      costUSD: postRunCost,
      perRunCost: Math.max(0, postRunCost - preRunCost),
      changedFiles: [],
    });
    convRenderer.stop();
  }
}

/**
 * Scan session checkpoints and surface availability to the renderer.
 */
export function scanSessionCheckpoints(convRenderer: ConversationalRenderer): void {
  try {
    const sessionCpDir = path.join(BABEL_RUNS_DIR, 'session-checkpoints');
    if (fs.existsSync(sessionCpDir)) {
      for (const sessionId of fs.readdirSync(sessionCpDir)) {
        const sessionDir = path.join(sessionCpDir, sessionId);
        if (fs.statSync(sessionDir).isDirectory()) {
          const files = fs.readdirSync(sessionDir);
          if (files.some((f) => f.endsWith('.json') && f !== 'latest.json')) {
            convRenderer.setCheckpointAvailable(true);
            break;
          }
        }
      }
    }
  } catch (err) {
    console.error(
      '  [chat] Checkpoint scan failed:',
      err instanceof Error ? err.message : String(err),
    );
  }
}

/**
 * Headless CLI wrapper: load identity, run engine once, handle TTY renderer vs
 * plain stdout, optional stream-json events.
 */
export async function runCliChatTask(input: {
  task: string;
  instructionRoot?: string;
  trustedGitCommonDir?: string;
  project?: string;
  projectRoot: string | null;
  executionScope?: ChatExecutionScope;
  workspaceRoot?: string | null;
  model?: string;
  modelTier?: string;
  allowExpensive?: boolean;
  showModelPolicy?: boolean;
  /** Operator-declared paths the engine must never write. */
  lockedFiles?: readonly string[];
  outputFormat?: 'text' | 'json' | 'stream-json';
  onStreamEvent?: (event: ChatStreamEvent) => void;
  engineFactory?: ChatEngineFactory;
  executionProfile?: ChatExecutionProfile;
  executionPolicy?: ExecutionPolicyChoice;
  /** Persisted chat session to restore before this turn. Chat mode only. */
  sessionId?: string;
  sessionLease?: SessionPolicyLease;
  onSessionLeaseAdopted?: () => void;
}): Promise<{ payload: Record<string, unknown>; exitCode: number; answerRendered: boolean }> {
  const outputFormat = input.outputFormat ?? 'text';
  const scope=normalizeChatExecutionScope(input);
  if(scope.kind==='conversation'&&(input.project||input.workspaceRoot||input.instructionRoot))throw new Error('Conflicting project context in conversation scope');
  const target = scope.kind==='project'?resolveAgentTarget({
    ...(input.project !== undefined ? { project: input.project } : {}),
    projectRoot: scope.projectRoot,
    ...(input.workspaceRoot ? { namedProjectRoot: input.workspaceRoot } : {}),
  }):null;

  const systemContext = scope.kind==='project'?await loadProjectSessionIdentity(
    input.instructionRoot ?? scope.projectRoot,
    input.instructionRoot ?? input.workspaceRoot ?? target?.workspaceRoot,
  ):undefined;

  const useConversational = shouldUseConversationalRenderer(outputFormat);
  const convRenderer = useConversational ? new ConversationalRenderer() : null;
  let answerRendered = false;

  const preRunCost = globalCostTracker.getSessionSummary().totalCostUSD;

  // Classify intent up front so the gate and payload status are consistent.
  const resolvedIntent = ChatEngine.classifyChatTaskIntent(input.task);
  const runtimeMode = useConversational ? 'tui' : 'headless';
  // A new session must carry a validated, durable execution policy so a later
  // resume can preserve its proven boundary instead of guessing one. The
  // admitted turn scope wins; otherwise resolve the ordinary implicit choice.
  const executionPolicy = input.executionPolicy ?? (input.sessionId ? undefined : (() => {
    const scoped = getActiveExecutionPolicyChoice();
    if (scoped) return scoped;
    try {
      return constrainNewSessionPolicy(resolveExecutionPolicyChoice({
        ...(process.env['BABEL_EXECUTION_PROFILE'] !== undefined
          ? { environmentProfile: process.env['BABEL_EXECUTION_PROFILE'] } : {}),
        defaultProfile: 'host_native',
      }));
    } catch {
      throw new Error('Invalid execution profile selection or environment. Select a valid execution profile.');
    }
  })());
  if (executionPolicy && input.outputFormat === 'text' && process.stderr.isTTY) {
    // Human-facing, before actions; structured stdout stays untouched.
    const boundary = resolveEffectiveExecutionBoundary({ profile: executionPolicy.profile });
    process.stderr.write(`${boundary.escalation ? '! ' : ''}${boundary.disclosure}\n`);
  }
  const resumedEngine = input.sessionId
    ? await openResumedChatEngine(input.sessionId, {
        task: input.task,
        projectRoot: input.projectRoot,
        ...(input.trustedGitCommonDir ? { trustedGitCommonDir: input.trustedGitCommonDir } : {}),
        executionScope:scope,
        ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        runtimeMode,
        ...(input.lockedFiles && input.lockedFiles.length > 0 ? { lockedFiles: input.lockedFiles } : {}),
        ...(executionPolicy ? { executionPolicy } : {}),
      }, {
        ...(input.sessionLease ? {lease:input.sessionLease} : {}),
        ...(input.onSessionLeaseAdopted ? {onAdopted:input.onSessionLeaseAdopted} : {}),
      })
    : undefined;

  const runOneShot = () => runChatEngineOnce({
    task: input.task,
    ...(input.instructionRoot ? { instructionRoot: input.instructionRoot } : {}),
    target,
    ...(input.trustedGitCommonDir ? { trustedGitCommonDir: input.trustedGitCommonDir } : {}),
    executionScope:scope,
    ...(systemContext?{systemContext}:{}),
    taskIntent: resolvedIntent,
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.modelTier !== undefined ? { modelTier: input.modelTier } : {}),
    ...(input.allowExpensive === true ? { allowExpensive: true } : {}),
    ...(input.lockedFiles && input.lockedFiles.length > 0 ? { lockedFiles: input.lockedFiles } : {}),
    convRenderer,
    onChatEvent: event => {
      if (convRenderer && event.type === 'answer_chunk' && event.text.length > 0) answerRendered = true;
    },
    ...(input.onStreamEvent ? { onStreamEvent: input.onStreamEvent } : {}),
    ...(resumedEngine ? { engine: resumedEngine } : {}),
    ...(input.engineFactory ? { engineFactory: input.engineFactory } : {}),
    ...(input.executionProfile ? { executionProfile: input.executionProfile } : {}),
    ...(executionPolicy ? { executionPolicy } : {}),
    runtimeMode,
  });

  // Keep the Windows console raw while renderer and approval handlers trade ownership.
  // The individual dialogs still acquire and release their own input handlers.
  const idleWindowsInput = process.platform === 'win32' && convRenderer !== null &&
    process.env['BABEL_ASK'] === 'true' && !desktopApprovalEnabled() && process.stdin.isTTY &&
    !process.stdin.isRaw && process.stdin.readableFlowing !== true ? process.stdin : undefined;
  let result: ChatRunResult;
  try {
    try {
      idleWindowsInput?.setRawMode(true);
      result = await runOneShot();
    } finally {
      resumedEngine?.closeAdmissionStore();
    }
    if (convRenderer) finishConversationalRenderer(convRenderer, result, preRunCost);
  } finally {
    if (idleWindowsInput) {
      idleWindowsInput.pause();
      if (idleWindowsInput.isRaw) idleWindowsInput.setRawMode(false);
    }
  }

  const payload = buildChatRunPayload(result, {
    task: input.task,
    ...(input.project !== undefined ? { project: input.project } : {}),
    projectRoot: input.projectRoot,
    executionScope:scope,
    workspaceRoot: input.workspaceRoot ?? target?.workspaceRoot ?? null,
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.modelTier !== undefined ? { modelTier: input.modelTier } : {}),
  }, { taskIntent: resolvedIntent });

  if (input.showModelPolicy === true) {
    payload['show_model_policy'] = true;
  }

  return {
    payload,
    exitCode: exitCodeForChatResult(result),
    answerRendered,
  };
}

/**
 * Shell exit code for a completed Chat turn. The terminal outcome is
 * authoritative when present; the legacy status is the fallback for fixtures
 * that predate outcomes. A completed `UNVERIFIED_PATCH` turn is not exit 0.
 */
export function exitCodeForChatResult(
  result: Pick<ChatResult, 'status' | 'outcome'>,
): number {
  if (result.outcome !== undefined) return exitCodeFromOutcome(result.outcome);
  return result.status === 'completed' ? 0 : 1;
}
