/**
 * Live-path bridge for P1–P3 harness parity contracts.
 * Used by ChatEngine (not tests-only): loop reduce, progress, policy arbitration,
 * thread event log, approvals, provider budget/failover.
 */

import { FailureDomainSchema, TerminalReasonCodeSchema, type TerminalOutcome } from '../schemas/agentContracts.js';
import { classifyPolicySource, type TerminalReason } from './chatTerminalReason.js';
import { projectChatTerminal, type ChatStatus } from './chatFailureClassification.js';
import { classifyToolEffect } from '../executor/contracts.js';
import { acknowledgeBackgroundStart, settleBackgroundStarts } from './chatBackgroundSettlement.js';
import type { ChatTurn } from './chatToolDefinitions.js';
import { discoveryObservationKey, hashDiscoveryContent, isDiscoveryTool } from './discoveryProgress.js';
import type { ProviderMessage, ProviderToolCall } from '../runners/base.js';
import type { ProviderId } from '../runners/providerRegistry.js';
import {
  initialAgentLoopState,
  reduceAgentLoop,
  type AgentLoopEvent,
  type AgentLoopState,
} from './agentLoopReducer.js';
import {
  createProgressLedger,
  recordProgressCycle,
  scoreProgressIntervention,
  type ProgressLedger,
  type ProgressIntervention,
  type ProgressReceipt,
} from './progressReceipt.js';
import {
  arbitratePolicy,
  type PolicyCandidate,
} from './policyPrecedence.js';
import {
  createThreadEventLog,
  startTurn,
  endTurn,
  amendLatestTurnEndedForTurn as amendThreadTurnEndedForTurn,
  recordAssistantToolCalls,
  recordToolResult,
  rebuildProviderMessagesFromEvents,
  THREAD_EVENT_LOG_FILENAME,
  serializeThreadEventLog,
  persistThreadEventLog,
  type ThreadEvent,
  type ThreadEventLog,
  type ThreadTerminalResponse,
} from './threadEventLog.js';
import {
  createSessionEventLog,
  recordUserSubmitted,
  recordModelStarted,
  operationFingerprint,
  recordProviderRetryScheduled,
  recordProviderRetrySettled,
  recordToolProposed,
  recordToolStarted,
  assertRecoveredOutcomeReconciliationAuthorization,
  recordRecoveredOutcomeReconciled,
  recordToolTerminal,
  recordTurnEnded,
  recordPolicyIntervened,
  recordCompletionDecision,
  stripCompletionDecisionsForTurn,
  stripPreDurableFinalizeStaging,
  amendLatestTurnEndedForTurn as amendSessionTurnEndedForTurn,
  flushSessionEventLogStrict,
  SESSION_EVENTS_FILENAME,
  serializeSessionEventLog,
  completedToolIdempotencyKeys,
  markInterruptedToolsOnResume,
  type SessionEventLog,
} from './sessionEvents.js';
import {
  createEpisodeEventLog,
  syncAndFlushEpisodeFromSession,
  type EpisodeEventLog,
} from '../evidence/episodeStream.js';
import { bindBdnsAfterCanonicalFlush } from '../diagnostics/bdns/sessionAttach.js';
import {
  createApprovalSession,
  type ApprovalSessionState,
} from './approvalRequests.js';
import {
  shouldCompactByTokens,
  decideProToFlashFailover,
  buildCompactionCapsule,
  formatCompactionCapsule,
  contextBudgetForModel,
  type FailoverDecision,
} from './providerCapabilities.js';
import type { PolicyEvent } from './policyEventLog.js';
import type { ContextCheckpoint } from '../runtime/contextCheckpoints.js';
import type { AdmissionStore } from '../runtime/admission.js';
import {
  dualWriteBudgetSnapshot,
  persistLiveSessionAuthority,
  persistLiveSessionSnapshot,
  projectFromDurableSession,
  loadLiveSessionAuthority,
  CHECKPOINT_JOURNAL_FILENAME,
  recoverCheckpointArtifacts,
  writeCheckpointJournal,
  INSTRUCTION_MANIFEST_FILENAME,
  TASK_CONTRACT_FILENAME,
  TASK_MODE_HISTORY_FILENAME,
  assertAuthorityModeHistory,
  LIVE_SESSION_SNAPSHOT_FILENAME,
} from './liveSessionBridge.js';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync, copyFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {assertObjectiveLifecycle,TASK_OBJECTIVE_LIFECYCLE_FILENAME,type TaskAttemptBinding} from './taskObjectiveLifecycle.js';
import { renameCheckpointSync, type AtomicCheckpointRenameOptions } from '../utils/atomicCheckpointFile.js';


export interface ParityRuntime {
  loop: AgentLoopState;
  progress: ProgressLedger;
  eventLog: ThreadEventLog;
  /** W2 PR-E: SessionEventV1 dual-write log (JSONL next to thread_events). */
  sessionEvents: SessionEventLog;
  /**
   * Slice A: canonical episode stream dual-write (episode-events.jsonl).
   * Projected from session events at flush choke points — not a separate
   * instrumentation surface for tools yet.
   */
  episodeStream: EpisodeEventLog;
  approvalSession: ApprovalSessionState;
  turnId: string | null;
  recoveryTried: boolean;
  lastFailover: FailoverDecision | null;
  /** H2: policy-bound instruction + frozen task authority (in-memory + disk). */
  liveAuthority?: import('./liveSessionBridge.js').LiveSessionAuthority;
  /** Immutable session-start lease + governance baseline. */
  authoritySession?: import('../authority/sessionContext.js').AuthoritySessionContext;
  /** Task-intent gate; cannot mint or widen lease authority. */
  taskAuthorityGate?: import('../authority/taskClarity.js').HumanEscalationResult;
  pendingTaskClarification?: { capability: import('../authority/capabilities.js').CapabilityId; options?: string[] };
  /** H2: last projected LiveSession (rebuilt on resume). */
  liveSession?: import('./liveSession.js').LiveSessionV1;
  /** P11: the last fully prepared context generation installed atomically. */
  contextCheckpoint?: ContextCheckpoint;
  /** Independent durable session membership for model-readable observations. */
  authorizedObservationIds?: Set<string>;
  /** P05 durable owner record; injected by the authorized host, never created here. */
  admissionStore?: AdmissionStore;
  /** Set when a required session-events flush failed at an effect boundary. */
  sessionPersistenceBoundaryFailed?: boolean;
  /** Turn whose terminal session evidence was durably flushed (idempotent finalize). */
  terminalPersistCommittedTurnId?: string | null;
}

export type ParityCompletionDecisionPayload = {
  requestedOutcome: string;
  finalOutcome: string;
  allowed: boolean;
  reason: string;
  evidenceRefs: string[];
  policyVersion: string;
  delivery?: import('../executor/deliveryStatus.js').DeliveryStatus;
  acceptanceEvidence?: import('../evidence/evidenceGraph.js').CriterionEvidenceResultV1[];
  acceptanceEvidenceOmitted?: number;
  reasonCode?: import('../schemas/agentContracts.js').TerminalReasonCode;
  causeClass?:
    | 'model'
    | 'provider'
    | 'environment'
    | 'harness'
    | 'verification'
    | null;
};

export type FinalizeParityTurnExtras = {
  completionDecision?: ParityCompletionDecisionPayload;
};

/** Primary session flush is the commit point; secondary projection may fail afterward. */
export type FinalizeParityTurnResult = {
  committed: boolean;
  secondaryArtifactFailure?: boolean;
};

const PARITY_FINALIZE_COMMITTED: FinalizeParityTurnResult = { committed: true };
const PARITY_FINALIZE_PRIMARY_FAILED: FinalizeParityTurnResult = { committed: false };

function parityFinalizeSecondaryArtifactWarning(): FinalizeParityTurnResult {
  return { committed: true, secondaryArtifactFailure: true };
}

const TERMINAL_PERSISTENCE_FAILURE_REASON: TerminalReason = {
  code: 'unknown',
  cause_class: 'harness',
};

export interface PersistenceReceipt {
  status: 'committed' | 'blocked'
  operation: 'checkpoint' | 'finalize'
  runDir: string
  artifacts: Array<{ kind: string; path?: string; status: 'committed' | 'blocked'; error?: string }>
  error?: string
}

export const CONTEXT_CHECKPOINT_FILENAME = 'context-checkpoint.json';

export function createParityRuntime(threadId: string): ParityRuntime {
  return {
    loop: initialAgentLoopState(),
    progress: createProgressLedger(),
    eventLog: createThreadEventLog(threadId),
    sessionEvents: createSessionEventLog(threadId),
    episodeStream: createEpisodeEventLog(threadId),
    approvalSession: createApprovalSession(threadId),
    turnId: null,
    recoveryTried: false,
    lastFailover: null,
    authorizedObservationIds: new Set<string>(),
  };
}

export function parityOnUserTurn(
  rt: ParityRuntime,
  input: {
    task: string;
    model: string;
    provider: string;
    projectRoot: string | null;
    executionScope?: import('./chatExecutionScope.js').ChatExecutionScope;
    policyPreset?: string;
    verifier?: string;
    taskClass?: string;
    gatePolicy?: string;
    submissionIndex?: number;
    continuedTask?: boolean;
    requestedOperation?: import('../config/chatTaskClass.js').RequestedTaskOperation;
    objectiveOperation?: import('../config/chatTaskClass.js').TaskOperation;
    objectiveDirectedArtifact?: string | string[] | null;
    scopeAppSelection?: true;
    objectiveVerificationFiles?: boolean
    requestedTaskIntent?: import('./turnRuntime.js').TurnTaskIntent;
    requestedContinueTask?: boolean;
    verificationDecisionReply?: import('./verificationDecisionApproval.js').VerificationDecisionReplyV1;
    taskAttempt?: TaskAttemptBinding;
  },
): void {
  rt.loop = reduceAgentLoop(rt.loop, { type: 'user_turn', task: input.task }).state;
  rt.progress = createProgressLedger();
  rt.recoveryTried = false;
  rt.turnId = startTurn(rt.eventLog, {
    task: input.task,
    model: input.model,
    provider: input.provider,
    projectRoot: input.projectRoot,
    ...(input.executionScope?{executionScope:input.executionScope}:{}),
    policyPreset: input.policyPreset ?? 'workspace_write',
    ...(input.verifier !== undefined ? { verifier: input.verifier } : {}),
    ...(input.taskClass !== undefined ? { taskClass: input.taskClass } : {}),
    ...(input.gatePolicy !== undefined ? { gatePolicy: input.gatePolicy } : {}),
    ...(input.submissionIndex !== undefined ? { submissionIndex: input.submissionIndex } : {}),
    ...(input.continuedTask !== undefined ? { continuedTask: input.continuedTask } : {}),
    ...(input.requestedOperation !== undefined ? { requestedOperation: input.requestedOperation } : {}),
    ...(input.objectiveOperation !== undefined ? { objectiveOperation: input.objectiveOperation } : {}),
    ...(input.objectiveDirectedArtifact !== undefined ? { objectiveDirectedArtifact: input.objectiveDirectedArtifact } : {}),
    ...(input.scopeAppSelection ? { scopeAppSelection: true as const } : {}),
    ...(input.objectiveVerificationFiles !== undefined ? { objectiveVerificationFiles: input.objectiveVerificationFiles } : {}),
    ...(input.requestedTaskIntent !== undefined ? { requestedTaskIntent: input.requestedTaskIntent } : {}),
    ...(input.requestedContinueTask !== undefined ? { requestedContinueTask: input.requestedContinueTask } : {}),
    ...(input.verificationDecisionReply ? { verificationDecisionReply: input.verificationDecisionReply } : {}),
    ...input.taskAttempt,
  });
  // W2 PR-E dual-write: session event mirrors user submission.
  recordUserSubmitted(rt.sessionEvents, {
    turn_id: rt.turnId,
    task: input.task,
    model: input.model,
    provider: input.provider,
    ...(input.projectRoot!==null?{projectRoot:input.projectRoot}:{}),
    ...(input.executionScope?{executionScope:input.executionScope}:{}),
    ...input.taskAttempt,
    ...(input.taskClass !== undefined ? { taskClass: input.taskClass } : {}),
    ...(input.continuedTask !== undefined ? { continuedTask: input.continuedTask } : {}),
  });
  recordModelStarted(rt.sessionEvents, {
    turn_id: rt.turnId,
    model: input.model,
    provider: input.provider,
  });
}

/** Dual-write provider retry lifecycle facts at the ChatEngine persistence boundary. */
export function parityRecordProviderRetry(
  rt: ParityRuntime,
  input: {
    provider: ProviderId;
    model: string;
    inferenceId?: string;
    requestId?: string;
    attemptId?: string;
    bodyDigest?: string;
    attempt: number;
    reason: 'transport' | 'timeout' | 'rate_limit' | 'server_error' | 'stream_idle';
    backoffMs: number;
  },
  runDir?: string,
): void {
  if (!rt.turnId) return;
  recordProviderRetryScheduled(rt.sessionEvents, {
    turn_id: rt.turnId,
    ...(input.inferenceId !== undefined ? { inference_id: input.inferenceId } : {}),
    ...(input.requestId !== undefined ? { request_id: input.requestId } : {}),
    ...(input.attemptId !== undefined ? { attempt_id: input.attemptId } : {}),
    ...(input.bodyDigest !== undefined ? { body_digest: input.bodyDigest } : {}),
    provider: input.provider,
    model: input.model,
    attempt: input.attempt,
    reason: input.reason,
    backoff_ms: input.backoffMs,
  });
  if (runDir) flushSessionEventsRequired(rt, runDir, 'provider-retry-scheduled');
}

/** Record a retry sequence settlement; historical events never trigger another call on resume. */
export function paritySettleProviderRetry(
  rt: ParityRuntime,
  input: {
    provider: ProviderId;
    model: string;
    inferenceId?: string;
    requestId?: string;
    attemptId?: string;
    bodyDigest?: string;
    attempt: number;
    outcome: 'succeeded' | 'failed' | 'cancelled';
  },
  runDir?: string,
): void {
  if (!rt.turnId) return;
  recordProviderRetrySettled(rt.sessionEvents, {
    turn_id: rt.turnId,
    ...(input.inferenceId !== undefined ? { inference_id: input.inferenceId } : {}),
    ...(input.requestId !== undefined ? { request_id: input.requestId } : {}),
    ...(input.attemptId !== undefined ? { attempt_id: input.attemptId } : {}),
    ...(input.bodyDigest !== undefined ? { body_digest: input.bodyDigest } : {}),
    provider: input.provider,
    model: input.model,
    attempt: input.attempt,
    outcome: input.outcome,
  });
  if (runDir) flushSessionEventsRequired(rt, runDir, 'provider-retry-settled');
}
export function parityReduce(rt: ParityRuntime, event: AgentLoopEvent): AgentLoopState {
  const result = reduceAgentLoop(rt.loop, event);
  rt.loop = result.state;
  return rt.loop;
}

export function parityOnCancel(rt: ParityRuntime, reason?: TerminalReason): void {
  parityReduce(rt, { type: 'cancel' });
  if (rt.turnId) {
    endTurn(
      rt.eventLog,
      rt.turnId,
      'CANCELLED',
      'cancelled',
      reason ?? { code: 'cancelled', cause_class: null },
    );
  }
}

export function parityOnBudgetExhausted(rt: ParityRuntime, reason: string): void {
  parityReduce(rt, { type: 'budget', exhausted: true, reason });
  if (rt.turnId) {
    endTurn(rt.eventLog, rt.turnId, 'BUDGET_EXHAUSTED', 'failed');
  }
}

/**
 * W2.2 settle step 1: persist tool_proposed before scheduling work. The
 * separate tool_started record is persisted at the concrete dispatch boundary.
 * Skips keys already terminal (resume no double-mutate).
 */
export function paritySettleProposeTools(
  rt: ParityRuntime,
  tools: Array<{
    id: string;
    name: string;
    argsDigest?: string;
    action_index?: number;
    batch_id?: string;
    target_summary?: string;
  }>,
  runDir?: string,
): { proposed: number; skipped: number } {
  if (!rt.turnId || tools.length === 0) return { proposed: 0, skipped: 0 };
  const done = completedToolIdempotencyKeys(rt.sessionEvents);
  let proposed = 0;
  let skipped = 0;
  for (const t of tools) {
    if (done.has(t.id)) {
      skipped += 1;
      continue;
    }
    // Avoid double-propose if propose already ran this turn.
    const alreadyProposed = rt.sessionEvents.events.some(
      (e) =>
        (e.kind === 'tool_proposed' || e.kind === 'tool_started') &&
        e.idempotency_key === t.id,
    );
    if (!alreadyProposed) {
      recordToolProposed(rt.sessionEvents, {
        turn_id: rt.turnId,
        tool_call_id: t.id,
        tool_name: t.name,
        idempotency_key: t.id,
        effect_class: classifyToolEffect(t.name),
        ...(t.argsDigest !== undefined ? { args_digest: t.argsDigest } : {}),
        ...(t.action_index !== undefined ? { action_index: t.action_index } : {}),
        ...(t.batch_id !== undefined ? { batch_id: t.batch_id } : {}),
        ...(t.target_summary !== undefined ? { target_summary: t.target_summary } : {}),
      });
    }
    proposed += 1;
  }
  if (runDir) {
    try {
      flushSessionEventsRequired(rt, runDir, 'settle-propose');
    } catch {
      rt.sessionPersistenceBoundaryFailed = true;
    }
  }
  return { proposed, skipped };
}

/** Persist the irreversible dispatch boundary immediately before tool execution. */
export function paritySettleToolStarted(
  rt: ParityRuntime,
  tool: { id: string; name: string; action_index?: number; batch_id?: string; target_summary?: string;
    command_digest?: string; foreground_criterion_id?: string },
  runDir?: string,
): boolean {
  if (!rt.turnId || completedToolIdempotencyKeys(rt.sessionEvents).has(tool.id)) return false;
  const alreadyStarted = rt.sessionEvents.events.some(
    (event) => event.kind === 'tool_started' && event.idempotency_key === tool.id,
  );
  if (alreadyStarted) return false;
  recordToolStarted(rt.sessionEvents, {
    turn_id: rt.turnId,
    tool_call_id: tool.id,
    tool_name: tool.name,
    idempotency_key: tool.id,
    effect_class: classifyToolEffect(tool.name),
    ...(tool.command_digest ? { command_digest: tool.command_digest } : {}),
    ...(tool.foreground_criterion_id ? { foreground_criterion_id: tool.foreground_criterion_id } : {}),
    ...(tool.action_index !== undefined ? { action_index: tool.action_index } : {}),
    ...(tool.batch_id !== undefined ? { batch_id: tool.batch_id } : {}),
    ...(tool.target_summary !== undefined ? { target_summary: tool.target_summary } : {}),
  });
  if (runDir) {
    try {
      flushSessionEventsRequired(rt, runDir, 'settle-start');
    } catch {
      rt.sessionPersistenceBoundaryFailed = true;
      return false;
    }
  }
  return true;
}

/** Close a proposal, or settle a matching host-confirmed prevented executor entry. */
export function paritySettleToolNotStarted(
  rt: ParityRuntime,
  tool: {
    id: string;
    name: string;
    action_index?: number;
    batch_id?: string;
    target_summary?: string;
  },
  runDir?: string,
  reason = 'inherited_budget_exhausted_before_dispatch',
  prevented?: import('../runtime/run-control.js').DispatchRequest,
): boolean {
  if (!rt.turnId || completedToolIdempotencyKeys(rt.sessionEvents).has(tool.id)) return false;
  const alreadyProposed = rt.sessionEvents.events.some(
    (event) =>
      (event.kind === 'tool_proposed' || event.kind === 'tool_started') &&
      event.idempotency_key === tool.id,
  );
  if (!alreadyProposed) {
    recordToolProposed(rt.sessionEvents, {
      turn_id: rt.turnId,
      tool_call_id: tool.id,
      tool_name: tool.name,
      idempotency_key: tool.id,
      effect_class: classifyToolEffect(tool.name),
      ...(tool.action_index !== undefined ? { action_index: tool.action_index } : {}),
      ...(tool.batch_id !== undefined ? { batch_id: tool.batch_id } : {}),
      ...(tool.target_summary !== undefined ? { target_summary: tool.target_summary } : {}),
    });
  }
  const alreadyStarted = rt.sessionEvents.events.some(
    (event) => event.kind === 'tool_started' && event.idempotency_key === tool.id,
  );
  // Keep durable start history intact. Only the trusted dispatcher may cancel
  // an admitted intent whose matching physical callback was never entered.
  const confirmedPrevention = prevented?.kind === 'tool' && prevented.operationId === tool.id &&
    prevented.owner.runId === rt.eventLog.thread_id && prevented.owner.turnId === rt.turnId;
  if (alreadyStarted && !confirmedPrevention) return false;
  recordToolTerminal(rt.sessionEvents, {
    turn_id: rt.turnId,
    tool_call_id: tool.id,
    tool_name: tool.name,
    idempotency_key: tool.id,
    cancelled: true,
    reason,
    ...(confirmedPrevention ? { preDispatchNoEffect: true as const } : {}),
    ...(!alreadyStarted ? { recovery_state: 'TOOL_NOT_STARTED' as const } : {}),
    effect_class: classifyToolEffect(tool.name),
    ...(tool.action_index !== undefined ? { action_index: tool.action_index } : {}),
    ...(tool.batch_id !== undefined ? { batch_id: tool.batch_id } : {}),
    ...(tool.target_summary !== undefined ? { target_summary: tool.target_summary } : {}),
  });
  if (runDir) flushSessionEventsRequired(rt, runDir, 'settle-not-started');
  return true;
}

/** Persist an explicit, operator-auditable authorization for one recovered unknown effect. */
export function parityAuthorizeRecoveredOutcomeRetry(
  rt: ParityRuntime,
  input: {
    recoveredIdempotencyKey: string;
    operationFingerprint: string;
    reconciliationRef: string;
  },
  runDir?: string,
): void {
  const authorization = {
    recovered_idempotency_key: input.recoveredIdempotencyKey,
    operation_fingerprint: input.operationFingerprint,
    reconciliation_ref: input.reconciliationRef,
  };
  assertRecoveredOutcomeReconciliationAuthorization(rt.sessionEvents, authorization);
  recordRecoveredOutcomeReconciled(rt.sessionEvents, {
    turn_id: rt.turnId,
    ...authorization,
  });
  if (runDir) flushSessionEventsRequired(rt, runDir, 'recovery-reconciled');
}
/**
 * W2.2 resume: mark in-flight tools cancelled and flush (no silent success).
 */
export function paritySettleInterruptedOnResume(
  rt: ParityRuntime,
  runDir?: string,
  reason = 'interrupted_mid_tool',
  only?: { turnId: string; toolCallId: string; toolName: string },
): number {
  const marked = markInterruptedToolsOnResume(rt.sessionEvents, reason, only);
  if (runDir && marked.length > 0) {
    flushSessionEventsRequired(rt, runDir, 'settle-resume-interrupted');
  }
  return marked.length;
}

/**
 * Close proposals that were skipped after the executor stopped a tool batch
 * early (for example after a circuit breaker or abort). These calls never
 * crossed the dispatch boundary, so they are explicitly TOOL_NOT_STARTED.
 */
export function paritySettleUnexecutedTools(
  rt: ParityRuntime,
  runDir?: string,
  reason = 'interrupted_before_dispatch',
): number {
  return paritySettleInterruptedOnResume(rt, runDir, reason);
}

/**
 * A late executor result belongs to a lifecycle only when tool_call_id and
 * tool_name match. Idempotency keys can name a different call, so matching
 * the key alone both republishes closed calls and drops live ones.
 * TOOL_NOT_STARTED still accepts its first durable observation.
 */
function lateExecutorResultClosed(
  rt: ParityRuntime,
  result: { tool_call_id: string; tool_name: string },
  earlierAccepted: ReadonlyArray<{ tool_call_id: string; tool_name: string }>,
): boolean {
  const sameCall = (toolCallId: string, toolName: string): boolean =>
    toolCallId === result.tool_call_id && toolName === result.tool_name;
  const priorTerminals = rt.sessionEvents.events.filter((event) =>
    (event.kind === 'tool_completed' || event.kind === 'tool_failed' || event.kind === 'tool_cancelled') &&
    sameCall(event.tool_call_id, event.tool_name));
  if (priorTerminals.length === 0) return false;
  const hasDurableResult = earlierAccepted.some((earlier) => sameCall(earlier.tool_call_id, earlier.tool_name))
    || rt.eventLog.events.some((event) =>
      event.kind === 'tool_result' && sameCall(event.tool_call_id, event.tool_name));
  const notStartedObservation = !hasDurableResult && priorTerminals.every((event) =>
    event.kind === 'tool_cancelled' && event.recovery_state === 'TOOL_NOT_STARTED');
  return !notStartedObservation;
}

function resultIdentityKey(toolCallId: string, toolName: string): string {
  return `${toolCallId}\0${toolName}`;
}

export function parityRecordToolBatch(
  rt: ParityRuntime,
  input: {
    at_turn: number;
    /** Owner turn of a live response still eligible to advance progress. */
    currentResponseTurnId?: string | null;
    /** Host checks use controller feedback, never fabricated provider calls or orphan results. */
    controllerOwned?: boolean;
    thinking?: string;
    toolCalls: ProviderToolCall[];
    results: Array<{
      tool_call_id: string;
      tool_name: string;
      content: string;
      exit_code?: number;
      target?: string;
      contentHash?: string;
      verifier_stdout_digest?: string;
      verifier_command_digest?: string;
      verifier_passed_case_digests?: string[];
      command_digest?: string;
      foreground_effect?: import('./foregroundEffectReceipt.js').ForegroundEffectReceipt;
      preDispatchNoEffect?: true;
      verifierReceiptReused?: true
      discoverySuppressed?: boolean;
      action_index?: number;
      batch_id?: string;
    }>;
    patchAttempted?: boolean;
    patchFailed?: boolean;
    verifierChanged?: boolean;
    localizedPaths?: string[];
    /** Stable payload hash when this cycle contains one child delegation. */
    delegationFingerprint?: string;
    /** Read-injection context epoch; advancing it invalidates retained reads. */
    contextEpoch?: number;
    /** When true, skip propose (already done via paritySettleProposeTools). */
    settleAlreadyProposed?: boolean;
  },
): ProgressReceipt {
  const acceptedResults: typeof input.results = [];
  const rejectedResultKeys = new Set<string>();
  for (const result of input.results) {
    if (lateExecutorResultClosed(rt, result, acceptedResults)) {
      rejectedResultKeys.add(resultIdentityKey(result.tool_call_id, result.tool_name));
      continue;
    }
    acceptedResults.push(result);
  }
  const acceptedToolCalls = input.toolCalls.filter((call) =>
    !rejectedResultKeys.has(resultIdentityKey(call.id, call.function.name)));
  const droppedClosedResult = rejectedResultKeys.size > 0;

  if (rt.turnId && input.toolCalls.length > 0) {
    if (!input.controllerOwned && acceptedToolCalls.length > 0) {
      recordAssistantToolCalls(
        rt.eventLog,
        rt.turnId,
        input.thinking ?? 'Using tools…',
        acceptedToolCalls,
      );
    }
    // W2.2: if settle propose did not run, still propose+start here (compat).
    if (!input.settleAlreadyProposed) {
      for (const tc of acceptedToolCalls) {
        const already = rt.sessionEvents.events.some(
          (e) =>
            (e.kind === 'tool_proposed' || e.kind === 'tool_started') &&
            e.tool_call_id === tc.id &&
            e.tool_name === tc.function.name,
        );
        if (!already) {
          recordToolProposed(rt.sessionEvents, {
            turn_id: rt.turnId,
            tool_call_id: tc.id,
            tool_name: tc.function.name,
            idempotency_key: tc.id,
            effect_class: classifyToolEffect(tc.function.name),
          });
        }
      }
    }
    for (const r of acceptedResults) {
      if (!input.controllerOwned) recordToolResult(rt.eventLog, rt.turnId, {
        tool_call_id: r.tool_call_id,
        tool_name: r.tool_name,
        content: r.content,
        ...(r.exit_code !== undefined ? { exit_code: r.exit_code } : {}),
      });
      // Compatibility callers may supply a completed result without using the
      // live dispatch hook. Materialize the same proposal → start evidence before
      // terminal settlement so resume never consumes a malformed lifecycle.
      const hasProposal = rt.sessionEvents.events.some(
        (event) => event.kind === 'tool_proposed' &&
          event.tool_call_id === r.tool_call_id &&
          event.tool_name === r.tool_name,
      );
      if (!hasProposal) {
        recordToolProposed(rt.sessionEvents, {
          turn_id: rt.turnId,
          tool_call_id: r.tool_call_id,
          tool_name: r.tool_name,
          idempotency_key: r.tool_call_id,
          effect_class: classifyToolEffect(r.tool_name),
          ...(r.action_index !== undefined ? { action_index: r.action_index } : {}),
          ...(r.batch_id !== undefined ? { batch_id: r.batch_id } : {}),
          ...(r.target !== undefined ? { target_summary: r.target } : {}),
        });
      }
      const hasStart = rt.sessionEvents.events.some(
        (event) => event.kind === 'tool_started' &&
          event.tool_call_id === r.tool_call_id &&
          event.tool_name === r.tool_name,
      );
      // Only the legacy compatibility lane may materialize a start after receiving
      // an already-executed result. The live lane has already proposed the action:
      // a missing marker is proof it never crossed the dispatch boundary.
      const materializeCompatibilityStart = !input.settleAlreadyProposed;
      if (!hasStart && materializeCompatibilityStart) {
        recordToolStarted(rt.sessionEvents, {
          turn_id: rt.turnId,
          tool_call_id: r.tool_call_id,
          tool_name: r.tool_name,
          idempotency_key: r.tool_call_id,
          effect_class: classifyToolEffect(r.tool_name),
          ...(r.action_index !== undefined ? { action_index: r.action_index } : {}),
          ...(r.batch_id !== undefined ? { batch_id: r.batch_id } : {}),
          ...(r.target !== undefined ? { target_summary: r.target } : {}),
        });
      }
      // Terminal settle — skip this call, not a different call that reused its key.
      const alreadyTerminal = rt.sessionEvents.events.some((event) =>
        (event.kind === 'tool_completed' || event.kind === 'tool_failed' || event.kind === 'tool_cancelled') &&
        event.tool_call_id === r.tool_call_id &&
        event.tool_name === r.tool_name);
      if (!alreadyTerminal) {
        const dispatched = hasStart || materializeCompatibilityStart;
        // The model receives an acknowledgement. Only the observed physical
        // result can close the durable start used by restart recovery.
        if (dispatched && r.tool_name === 'run_command' &&
            acknowledgeBackgroundStart(rt.sessionEvents, rt.turnId, r.tool_call_id)) continue;
        recordToolTerminal(rt.sessionEvents, {
          turn_id: rt.turnId,
          tool_call_id: r.tool_call_id,
          tool_name: r.tool_name,
          ...(r.preDispatchNoEffect === true ? { preDispatchNoEffect: true as const } : {}),
          idempotency_key: r.tool_call_id,
          ...(r.action_index !== undefined ? { action_index: r.action_index } : {}),
          ...(r.batch_id !== undefined ? { batch_id: r.batch_id } : {}),
          ...(r.target !== undefined ? { target_summary: r.target } : {}),
          ...(dispatched
            ? {
                content: r.content,
                ...(r.exit_code !== undefined ? { exit_code: r.exit_code } : {}),
                ...(hasStart && r.verifier_stdout_digest ? { verifier_stdout_digest: r.verifier_stdout_digest } : {}),
                ...(hasStart && r.verifier_command_digest ? { verifier_command_digest: r.verifier_command_digest } : {}),
                ...(hasStart && r.verifier_passed_case_digests ? { verifier_passed_case_digests: r.verifier_passed_case_digests } : {}),
                ...(hasStart && r.command_digest && r.foreground_effect
                  ? { command_digest: r.command_digest, foreground_effect: r.foreground_effect } : {}),
              }
            : {
                cancelled: true,
                reason: r.verifierReceiptReused && (r.tool_name === 'test_run' || r.tool_name === 'run_command')
                  ? 'verifier_receipt_reused' : 'pre_dispatch_denied_or_invalid',
                recovery_state: 'TOOL_NOT_STARTED' as const,
                effect_class: classifyToolEffect(r.tool_name),
              }),
        });
      }
    }
  }

  const callsForLoop = droppedClosedResult ? acceptedToolCalls : input.toolCalls;
  const resultsForLoop = droppedClosedResult ? acceptedResults : input.results;
  if (!droppedClosedResult || callsForLoop.length > 0) {
    parityReduce(rt, {
      type: 'tool_calls',
      tools: callsForLoop.map((tc) => ({
        id: tc.id,
        name: tc.function.name,
        mutating: isMutatingToolName(tc.function.name),
      })),
    });
  }
  if (!droppedClosedResult || resultsForLoop.length > 0) {
    parityReduce(rt, {
      type: 'tool_results',
      results: resultsForLoop.map((r) => ({
        id: r.tool_call_id,
        name: r.tool_name,
        exitCode: r.exit_code ?? 0,
        // Stop authority belongs to RunControl, never repository or process text.
        terminal: false,
      })),
    });
  }

  if (droppedClosedResult && acceptedResults.length === 0 && acceptedToolCalls.length === 0) {
    // Dropping a closed result leaves custody unchanged. A new live response
    // that produced only closed results still used a cycle without progress.
    if (rt.turnId !== null && input.currentResponseTurnId === rt.turnId && !rt.loop.terminal &&
      !rt.eventLog.events.some((event) => event.kind === 'turn_ended' && event.turn_id === rt.turnId)) {
      const previous = rt.progress.receipts.find((receipt) => receipt.at_turn === input.at_turn);
      if (previous) return previous;
      const receipt = recordProgressCycle(rt.progress, { at_turn: input.at_turn });
      parityReduce(rt, { type: 'progress', hasDelta: receipt.hasDelta });
      return receipt;
    }
    return {
      cycle: rt.progress.receipts.length,
      at_turn: input.at_turn,
      deltas: ['no_progress'],
      evidence: [],
      targetsRead: [],
      hypothesisKey: rt.progress.lastHypothesisKey,
      hasDelta: false,
      noProgressReason: 'no_semantic_delta',
    };
  }

  const receipt = recordProgressCycle(rt.progress, {
    at_turn: input.at_turn,
    ...(input.localizedPaths ? { localizedPaths: input.localizedPaths } : {}),
    ...(input.patchAttempted ? { patchAttempted: true } : {}),
    ...(input.patchFailed ? { patchFailed: true } : {}),
    ...(input.verifierChanged ? { verifierChanged: true } : {}),
    ...(input.contextEpoch !== undefined ? { contextEpoch: input.contextEpoch } : {}),
    ...(input.delegationFingerprint !== undefined && acceptedToolCalls.length === 1 &&
        acceptedToolCalls[0]?.function.name === 'sub_agent'
      ? { delegationFingerprint: input.delegationFingerprint }
      : {}),
    reads: acceptedResults
      .filter(
        (r) =>
          isDiscoveryTool(r.tool_name) && r.discoverySuppressed !== true &&
          r.exit_code === 0 && r.content.trim().length > 0,
      )
      .map((r) => ({
        path: r.target ?? r.tool_name,
        observationKey: discoveryObservationKey(r.tool_name, r.target ?? r.tool_name,
          acceptedToolCalls.find(call => call.id === r.tool_call_id)?.function.arguments),
        contentHash: r.contentHash ?? hashDiscoveryContent(r.tool_name, r.content)!,
      })),
  });
  parityReduce(rt, { type: 'progress', hasDelta: receipt.hasDelta });
  return receipt;
}

/** Keep progress attribution outside the streaming loop's architecture budget. */
export function progressCycleContext(
  contextEpoch: number,
  turnResult: ChatTurn,
): { contextEpoch: number; delegationFingerprint?: string } {
  const action = turnResult.type === 'tool_calls' && turnResult.actions.length === 1
    ? turnResult.actions[0]
    : undefined
  if (action?.type !== 'sub_agent') return { contextEpoch }
  return { contextEpoch, delegationFingerprint: operationFingerprint('sub_agent', action) }
}

function isMutatingToolName(name: string): boolean {
  return (
    name === 'write_file' ||
    name === 'file_write' ||
    name === 'str_replace' ||
    name === 'apply_patch' ||
    name === 'run_command' ||
    name === 'test_run'
  );
}

/**
 * Arbitrate fuse + progress candidates → at most one intervention message.
 *
 * Zero-write:
 * - default/shadow: nudge only (never sole terminal under soft coding path)
 * - enforce ablation: terminal when `zeroWriteTerminalMessage` is set
 */
export function parityArbitrateCycle(input: {
  rt: ParityRuntime;
  fuseLabels: string[];
  forceMutateMessage?: string | null;
  readThrashMessage?: string | null;
  /** Cumulative exploration fuse message (deferred from applyExploreFuses). */
  explorationFuseMessage?: string | null;
  /** Implementor: shell soft-budget nudge. */
  shellSoftMessage?: string | null;
  /** Implementor: investigate tool-budget nudge. */
  investigateBudgetMessage?: string | null;
  /**
   * Hard cap: too many tools without a mutation → terminal thrash stop.
   * Outranks soft investigate_budget / force_mutate nudges.
   */
  investigateHardCapTerminal?: string | null;
  /**
   * Hard cap for read-only inspection queries → terminal answer synthesis.
   * Concludes inspection and prompts model for best-supported informational answer.
   */
  readOnlyHardCapTerminal?: string | null;
  stallMessage?: string | null;
  /** Non-shadow stall kill — terminal via progress_terminal precedence. */
  stallKillMessage?: string | null;
  /** Soft zero-write nudge (shadow / legacy HS classes). */
  zeroWriteCandidate?: string | null;
  /**
   * P0-E enforce ablation: zero-write hard-stop as a real terminal.
   * When set, takes precedence over zeroWriteCandidate.
   */
  zeroWriteTerminalMessage?: string | null;
  hardCeiling?: boolean;
  hardCeilingReason?: string;
  /** Read-only inspection query (bypasses mutation-based progress thrash/stall policies). */
  isReadOnlyInspection?: boolean;
  /**
   * Host/toolchain env block (missing pytest, pre-write host ImportError, …).
   * Caller should suppress post-write import failures (patch-induced).
   * When set, terminals as **env_blocked** — do not burn progress_terminal cycles.
   */
  envBlockedSignal?: string | null;
}): {
  intervention: ProgressIntervention;
  policyMessage: string | null;
  policySource: string | null;
  terminalAnswer: string | null;
  /** D03: structured reason for the selected terminal (undefined for nudges). */
  terminalReason?: TerminalReason;
} {
  const candidates: PolicyCandidate[] = [];
  if (input.hardCeiling) {
    candidates.push({
      source: 'hard_ceiling',
      action: 'terminal',
      message: input.hardCeilingReason ?? 'Hard resource ceiling',
    });
  }
  // Env blocks outrank progress thrash: host cannot verify — stop the spiral.
  if (input.envBlockedSignal?.trim()) {
    candidates.push({
      source: 'env_blocked',
      action: 'terminal',
      message:
        `ENV_BLOCKED: verification cannot run in this environment. ` +
        `${input.envBlockedSignal.trim()} ` +
        `Fix the host toolchain/deps (or re-run where the project installs cleanly); ` +
        `do not treat this as policy thrash or missing semantic progress.`,
    });
  }
  if (input.readOnlyHardCapTerminal?.trim()) {
    candidates.push({
      source: 'read_only_hard_cap',
      action: 'terminal',
      message: input.readOnlyHardCapTerminal.trim(),
    });
  } else if (input.investigateHardCapTerminal?.trim()) {
    candidates.push({
      source: 'investigate_hard_cap',
      action: 'terminal',
      message: input.investigateHardCapTerminal.trim(),
    });
  }
  if (input.stallKillMessage && !input.isReadOnlyInspection) {
    candidates.push({
      source: 'progress_terminal',
      action: 'terminal',
      message: input.stallKillMessage,
    });
  }
  const progressIx = scoreProgressIntervention(input.rt.progress, {
    recoveryAlreadyTried: input.rt.recoveryTried,
    // Prefer env terminal over "repeated no-progress after recovery"
    ...(input.envBlockedSignal?.trim()
      ? { verifiedExternalBlocker: `ENV_BLOCKED: ${input.envBlockedSignal.trim()}` }
      : {}),
    ...(input.hardCeiling === true
      ? {
          hardCeiling: true as const,
          ...(input.hardCeilingReason
            ? { hardCeilingReason: input.hardCeilingReason }
            : {}),
        }
      : {}),
  });
  // Evidence-based progress terminals/recovery still apply to read-only
  // inspection: the receipt ledger is the task-appropriate evidence set, so
  // genuine no-progress after recovery remains bounded. Only env blockers and
  // an active read-only hard cap take precedence over this candidate.
  if (!input.envBlockedSignal?.trim() && !input.readOnlyHardCapTerminal?.trim()) {
    if (progressIx.action === 'terminal') {
      candidates.push({
        source: 'progress_terminal',
        action: 'terminal',
        message: progressIx.reason,
      });
    } else if (progressIx.action === 'recover') {
      candidates.push({
        source: 'progress_recover',
        action: 'nudge',
        message: `Recovery: ${progressIx.strategy}. Summarize evidence and change approach.`,
      });
    } else if (progressIx.action === 'nudge') {
      candidates.push({
        source: 'progress_nudge',
        action: 'nudge',
        message: progressIx.message,
      });
    }
  }
  if (input.forceMutateMessage) {
    candidates.push({
      source: 'force_mutate',
      action: 'nudge',
      message: input.forceMutateMessage,
    });
  }
  if (input.investigateBudgetMessage) {
    candidates.push({
      source: 'investigate_budget',
      action: 'nudge',
      message: input.investigateBudgetMessage,
    });
  }
  if (input.shellSoftMessage) {
    candidates.push({
      source: 'shell_soft_budget',
      action: 'nudge',
      message: input.shellSoftMessage,
    });
  }
  if (input.readThrashMessage) {
    candidates.push({
      source: 'read_thrash',
      action: 'nudge',
      message: input.readThrashMessage,
    });
  }
  if (input.explorationFuseMessage) {
    candidates.push({
      source: 'exploration_fuse',
      action: 'nudge',
      message: input.explorationFuseMessage,
    });
  }
  // fuseLabels: only when no dedicated force/read/explore messages (thought-only labels).
  if (
    input.fuseLabels.length > 0 &&
    !input.forceMutateMessage &&
    !input.readThrashMessage &&
    !input.explorationFuseMessage
  ) {
    candidates.push({
      source: 'exploration_fuse',
      action: 'nudge',
      message: input.fuseLabels.join(' '),
    });
  }
  if (input.stallMessage) {
    candidates.push({
      source: 'stall',
      action: 'nudge',
      message: input.stallMessage,
    });
  }
  // Zero-write: enforce ablation → terminal; otherwise nudge-only (P0-E / P1-B).
  if (input.zeroWriteTerminalMessage) {
    candidates.push({
      source: 'zero_write',
      action: 'terminal',
      message: input.zeroWriteTerminalMessage,
    });
  } else if (input.zeroWriteCandidate) {
    candidates.push({
      source: 'zero_write',
      action: 'nudge',
      message: input.zeroWriteCandidate,
    });
  }

  const winner = arbitratePolicy(candidates);
  if (winner) {
    parityReduce(input.rt, {
      type: 'policy_decision',
      intervention: winner.source,
    });
  }

  if (winner?.action === 'terminal') {
    const lastReceipt = input.rt.progress.receipts.at(-1);
    const terminalReason = classifyPolicySource(winner.source, {
      ...(lastReceipt?.noProgressReason !== undefined
        ? { noProgressReason: lastReceipt.noProgressReason }
        : {}),
    });
    return {
      intervention: progressIx,
      policyMessage: null,
      policySource: winner.source,
      terminalAnswer: winner.message,
      ...(terminalReason !== undefined ? { terminalReason } : {}),
    };
  }
  if (progressIx.action === 'recover') {
    input.rt.recoveryTried = true;
  }
  return {
    intervention: progressIx,
    policyMessage: winner?.action === 'nudge' || winner?.action === 'restrict'
      ? winner.message
      : null,
    policySource: winner?.source ?? null,
    terminalAnswer: null,
  };
}

function recordSessionTerminalOnce(
  rt: ParityRuntime,
  outcome: TerminalOutcome | undefined,
  status: string,
  reason?: TerminalReason,
): void {
  if (!rt.turnId || rt.sessionEvents.events.some(
    (event) => event.kind === 'turn_ended' && event.turn_id === rt.turnId,
  )) return;
  recordTurnEnded(rt.sessionEvents, {
    turn_id: rt.turnId,
    ...(outcome !== undefined ? { outcome } : {}),
    status,
    ...(reason !== undefined ? { reason } : {}),
  });
}

export function parityEndTurn(
  rt: ParityRuntime,
  outcome: TerminalOutcome | undefined,
  status: string,
  reason?: TerminalReason,
  response?: ThreadTerminalResponse,
): void {
  const terminal = projectChatTerminal({
    ...(outcome !== undefined ? { outcome } : {}),
    ...(status === 'completed' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'blocked' ||
    status === 'budget_exhausted'
      ? { status: status as ChatStatus }
      : {}),
  });
  // Idempotent only after durable terminal settlement (streamDone + buildResult).
  if (rt.turnId && rt.terminalPersistCommittedTurnId === rt.turnId) {
    return;
  }
  // Thread and session terminals settle independently; cancellation can seal
  // the thread before this finalization choke point records the session event.
  const existingTerminal = rt.turnId ? rt.eventLog.events.find(
    (event): event is Extract<ThreadEvent, { kind: 'turn_ended' }> =>
      event.kind === 'turn_ended' && event.turn_id === rt.turnId,
  ) : undefined;
  if (existingTerminal) {
    const code = TerminalReasonCodeSchema.safeParse(existingTerminal.reason_code);
    const cause = FailureDomainSchema.nullable().safeParse(existingTerminal.cause_class ?? null);
    recordSessionTerminalOnce(rt, existingTerminal.outcome, existingTerminal.status,
      code.success && cause.success ? { code: code.data, cause_class: cause.data, ...(existingTerminal.reason_detail !== undefined ? { detail: existingTerminal.reason_detail } : {}) } : undefined);
    return;
  }
  if (terminal.outcome !== undefined) {
    let event: AgentLoopEvent;
    switch (terminal.outcome) {
      case 'CANCELLED':
        event = { type: 'cancel' };
        break;
      case 'BUDGET_EXHAUSTED':
        event = { type: 'budget', exhausted: true, reason: terminal.status };
        break;
      case 'VERIFIED_COMPLETE':
        event = { type: 'complete', verified: true };
        break;
      case 'UNVERIFIED_PATCH':
        event = { type: 'complete', verified: false };
        break;
      case 'BLOCKED_POLICY':
        event = { type: 'blocked', kind: 'policy', reason: terminal.status };
        break;
      case 'BLOCKED_EXTERNAL':
        event = { type: 'blocked', kind: 'external', reason: terminal.status };
        break;
      case 'INFRA_FAILURE':
        event = { type: 'infra_failure', reason: terminal.status };
        break;
      default:
        event = { type: 'agent_failure', reason: terminal.status };
    }
    parityReduce(rt, event);
  }
  if (rt.turnId) {
    endTurn(rt.eventLog, rt.turnId, terminal.outcome, terminal.status, reason, response);
    recordSessionTerminalOnce(rt, terminal.outcome, terminal.status, reason);
  }
}

/**
 * AC3 choke point: every turn terminal MUST go through this.
 * Always: parityEndTurn (memory) then persistThreadEventLog (disk) + session-events.jsonl.
 * Idempotent on turn_ended — safe if streamDone + buildResult both fire.
 */
export async function finalizeParityTurn(
  rt: ParityRuntime,
  runDir: string,
  outcome: TerminalOutcome | undefined,
  status: string,
  reason?: TerminalReason,
  response?: ThreadTerminalResponse,
  extras?: FinalizeParityTurnExtras,
): Promise<void> {
  const finalizeResult = finalizeParityTurnSync(
    rt,
    runDir,
    outcome,
    status,
    reason,
    response,
    extras,
  );
  if (!finalizeResult.committed) {
    throw new Error('SESSION_EVENT_PERSISTENCE_BOUNDARY_FAILED');
  }
}

function reportEventLogPersistFailure(context: string, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  try {
    console.error(`[babel] thread_events.json persist failed (${context}): ${msg}`);
  } catch {
    /* ignore console failures */
  }
}

/** Flush primary session evidence before crossing an effect/terminal boundary. */
function flushSessionEventsRequired(
  rt: ParityRuntime,
  runDir: string,
  context: string,
): void {
  settleBackgroundStarts(rt.sessionEvents);
  flushSessionEventLogStrict(runDir, rt.sessionEvents);
  flushEpisodeStreamBestEffort(rt, runDir, context);
  void bindBdnsAfterCanonicalFlush({
    sessionId: rt.sessionEvents.session_id,
    runDir,
    workspaceRoot: process.env['BABEL_PROJECT_ROOT'] ?? process.cwd(),
  }).catch(() => undefined);
}

/**
 * Dual-write episode stream from already-recorded session events.
 * Never throws — failures log like session-events.
 */
function flushEpisodeStreamBestEffort(
  rt: ParityRuntime,
  runDir: string,
  context: string,
): void {
  try {
    const result = syncAndFlushEpisodeFromSession(
      runDir,
      rt.episodeStream,
      rt.sessionEvents,
    );
    if (result.error) {
      try {
        console.error(
          `[babel] episode-events.jsonl persist failed (${context}): ${result.error}`,
        );
      } catch {
        /* ignore console failures */
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    try {
      console.error(
        `[babel] episode-events.jsonl persist failed (${context}): ${msg}`,
      );
    } catch {
      /* ignore console failures */
    }
  }
}

/** Append terminal budget evidence to the in-memory session log (caller must flush). */
function appendParityBudgetSnapshot(rt: ParityRuntime): void {
  if (rt.sessionEvents.events.length === 0) return;
  const turnsUsed = rt.sessionEvents.events.filter(
    (e) => e.kind === 'user_submitted',
  ).length;
  dualWriteBudgetSnapshot(rt.sessionEvents, rt.turnId, {
    turns_used: turnsUsed,
    turns_remaining: null,
  });
}

/** Project live session in memory and persist authority + snapshot to disk. */
function persistParityLiveSessionArtifacts(rt: ParityRuntime, runDir: string): void {
  if (rt.sessionEvents.events.length === 0) return;
  if (rt.liveAuthority) {
    persistLiveSessionAuthority(runDir, rt.liveAuthority);
  }
  const live = projectFromDurableSession({
    sessionLog: rt.sessionEvents,
    threadLog: rt.eventLog,
    ...(rt.liveAuthority ? { authority: rt.liveAuthority } : {}),
    authorizedObservationIds: [...(rt.authorizedObservationIds ?? [])],
  });
  rt.liveSession = live;
  if (rt.authorizedObservationIds !== undefined) persistLiveSessionSnapshot(runDir, live);
}

function tryPersistParityLiveSessionArtifacts(rt: ParityRuntime, runDir: string): boolean {
  try {
    persistParityLiveSessionArtifacts(rt, runDir);
    return true;
  } catch {
    return false;
  }
}

/** Record secondary projection failure without mutating committed terminal session evidence. */
function recordSecondaryTerminalArtifactFailure(
  rt: ParityRuntime,
  runDir: string,
  turnId: string,
  context: string,
): void {
  recordPolicyIntervened(rt.sessionEvents, turnId, {
    source: 'persistence',
    action: 'terminal_projection_failed',
    detail: context.slice(0, 500),
  });
  try {
    flushSessionEventsRequired(rt, runDir, `secondary-artifact:${context}`);
  } catch {
    /* primary terminal evidence remains authoritative */
  }
}

/** H2: dual-write budget + project LiveSession + persist authority/snapshot. */
function parityPersistLiveSession(rt: ParityRuntime, runDir: string): void {
  appendParityBudgetSnapshot(rt);
  persistParityLiveSessionArtifacts(rt, runDir);
}

function correctParityTerminalPersistenceFailure(
  rt: ParityRuntime,
  runDir: string,
  context: string,
): void {
  const turnId = rt.turnId;
  if (!turnId) return;
  if (rt.terminalPersistCommittedTurnId === turnId) return;
  stripPreDurableFinalizeStaging(rt.sessionEvents, turnId);
  recordPolicyIntervened(rt.sessionEvents, turnId, {
    source: 'persistence',
    action: 'terminal_settlement_failed',
    detail: context.slice(0, 500),
  });
  const corrected = {
    outcome: 'INFRA_FAILURE' as TerminalOutcome,
    status: 'failed',
    reason: TERMINAL_PERSISTENCE_FAILURE_REASON,
  };
  amendSessionTurnEndedForTurn(rt.sessionEvents, turnId, corrected);
  amendThreadTurnEndedForTurn(rt.eventLog, turnId, corrected);
  parityReduce(rt, { type: 'infra_failure', reason: corrected.status });
  try {
    flushSessionEventsRequired(rt, runDir, `corrective:${context}`);
  } catch {
    /* best-effort corrective flush */
  }
}

/**
 * Fire-and-forget finalize for sync call sites (streamDone/cancel/buildResult).
 * Primary failure: session evidence could not be flushed. Secondary failure:
 * terminal session is committed but live-session projection artifacts failed.
 */
export function finalizeParityTurnSync(
  rt: ParityRuntime,
  runDir: string,
  outcome: TerminalOutcome | undefined,
  status: string,
  reason?: TerminalReason,
  response?: ThreadTerminalResponse,
  extras?: FinalizeParityTurnExtras,
): FinalizeParityTurnResult {
  const turnId = rt.turnId;
  if (turnId && rt.terminalPersistCommittedTurnId === turnId) {
    if (!tryPersistParityLiveSessionArtifacts(rt, runDir)) {
      persistThreadEventLog(runDir, rt.eventLog).catch((err) => {
        reportEventLogPersistFailure(`finalize-repair:${outcome}`, err);
      });
      return parityFinalizeSecondaryArtifactWarning();
    }
    persistThreadEventLog(runDir, rt.eventLog).catch((err) => {
      reportEventLogPersistFailure(`finalize-repair:${outcome}`, err);
    });
    return PARITY_FINALIZE_COMMITTED;
  }
  if (rt.sessionPersistenceBoundaryFailed) {
    return PARITY_FINALIZE_PRIMARY_FAILED;
  }
  parityEndTurn(rt, outcome, status, reason, response);
  if (extras?.completionDecision && turnId) {
    const already = rt.sessionEvents.events.some(
      (event) => event.kind === 'completion_decision' && event.turn_id === turnId,
    );
    if (!already) {
      recordCompletionDecision(rt.sessionEvents, turnId, extras.completionDecision);
    }
  }
  appendParityBudgetSnapshot(rt);
  try {
    flushSessionEventsRequired(rt, runDir, `finalize-sync:${outcome}`);
  } catch {
    correctParityTerminalPersistenceFailure(rt, runDir, `finalize-sync:${outcome}`);
    rt.sessionPersistenceBoundaryFailed = true;
    return PARITY_FINALIZE_PRIMARY_FAILED;
  }
  if (turnId) {
    rt.terminalPersistCommittedTurnId = turnId;
  }
  if (!tryPersistParityLiveSessionArtifacts(rt, runDir)) {
    if (turnId) {
      recordSecondaryTerminalArtifactFailure(
        rt,
        runDir,
        turnId,
        `finalize-sync:${outcome}`,
      );
    }
    persistThreadEventLog(runDir, rt.eventLog).catch((err) => {
      reportEventLogPersistFailure(`finalize:${outcome}`, err);
    });
    return parityFinalizeSecondaryArtifactWarning();
  }
  persistThreadEventLog(runDir, rt.eventLog).catch((err) => {
    reportEventLogPersistFailure(`finalize:${outcome}`, err);
  });
  return PARITY_FINALIZE_COMMITTED;
}

/**
 * Non-terminal mid-loop checkpoint only — does NOT end the turn.
 * Use after tool batches that continue the loop.
 */
export function checkpointParityEventLog(rt: ParityRuntime, runDir: string, source?: 'provider'): void {
  appendParityBudgetSnapshot(rt);
  flushSessionEventsRequired(rt, runDir, 'checkpoint');
  persistParityLiveSessionArtifacts(rt, runDir);
  persistThreadEventLog(runDir, rt.eventLog, source).catch((err) => {
    reportEventLogPersistFailure('checkpoint', err);
  });
}

/**
 * Await every authority-bearing checkpoint artifact. Compaction and other
 * state-replacing operations must use this path instead of fire-and-forget.
 *
 * Multi-artifact atomicity (all-or-nothing across five mandatory primaries,
 * plus optional context checkpoint, task-mode history, objective lifecycle,
 * and budget artifacts when present):
 * 1. Memory-only prepare (budget dual-write for payload; cursors not advanced)
 * 2. Stage sibling `.tmp` files for the full batch
 * 3. Backup existing primaries to `.bak`
 * 4. Fixed-order rename; on failure restore from `.bak` or unlink newly created primaries
 * 5. Advance `flushedThroughSeq` / `liveSession` only after all renames succeed
 *
 * Failure contract:
 * - Disk primaries restored to pre-checkpoint state (byte-equal or absent)
 * - Session event list + `nextSeq` + `flushedThroughSeq` restored
 * - Batch sidecars removed after rollback, retained with journal if rollback is blocked
 * - Receipt is `blocked` with no child artifacts marked `committed`
 */
export interface StrictCheckpointOptions {
  /** A prospective allowance belongs to this same accepted task generation. */
  taskAllowance?: import('./chatEngineContracts.js').ChatTaskAllowanceSnapshot;
  injectCommitFailureAfter?: number;
  renameOptions?: AtomicCheckpointRenameOptions;
  unlinkCheckpoint?: typeof unlinkSync;
  /** P05 owner fence checked at the authority-bearing rename boundary. */
  assertOwnerCurrent?: () => void;
}

/** Awaitable compatibility facade over the same synchronous journal transaction. */
export async function checkpointParityEventLogStrict(
  rt:ParityRuntime,runDir:string,options?:StrictCheckpointOptions,
):Promise<PersistenceReceipt>{return checkpointParityEventLogStrictSync(rt,runDir,options);}

/** Synchronous callers receive a receipt only after the full strict batch commits. */
export function checkpointParityEventLogStrictSync(
  rt: ParityRuntime,
  runDir: string,
  options?: StrictCheckpointOptions,
): PersistenceReceipt {
  settleBackgroundStarts(rt.sessionEvents);
  const initialEventsCount = rt.sessionEvents.events.length;
  const initialNextSeq = rt.sessionEvents.nextSeq;
  const initialFlushedThroughSeq = rt.sessionEvents.flushedThroughSeq;
  const batchId = randomUUID();
  const tmpPaths: string[] = [];
  const bakPaths: Array<string | null> = [];
  let preserveRecoveryArtifacts = false;

  const unlinkQuiet = (path: string | null | undefined): void => {
    if (!path) return;
    try {
      if (existsSync(path)) (options?.unlinkCheckpoint ?? unlinkSync)(path);
    } catch {
      /* best-effort sidecar cleanup */
    }
  };

  /** Remove every staged/backup sidecar for this batch (all failure + success paths). */
  const cleanupBatchSidecars = (): void => {
    for (const p of tmpPaths) unlinkQuiet(p);
    for (const p of bakPaths) unlinkQuiet(p);
  };

  /** Roll back dual-write budget events and seq cursor; never leave half-advanced memory. */
  const restoreMemoryCursors = (): void => {
    if (rt.sessionEvents.events.length > initialEventsCount) {
      rt.sessionEvents.events.length = initialEventsCount;
    }
    rt.sessionEvents.nextSeq = initialNextSeq;
    rt.sessionEvents.flushedThroughSeq = initialFlushedThroughSeq;
  };

  try {
    preserveRecoveryArtifacts = existsSync(join(runDir, CHECKPOINT_JOURNAL_FILENAME));
    recoverCheckpointArtifacts(runDir, options?.renameOptions);
    preserveRecoveryArtifacts = false;
    const turnsUsed = rt.sessionEvents.events.filter((event) => event.kind === 'user_submitted').length;
    dualWriteBudgetSnapshot(rt.sessionEvents, rt.turnId, {
      turns_used: turnsUsed,
      turns_remaining: null,
    });

    if (!rt.liveAuthority) throw new Error('live authority is missing');
    if (rt.authorizedObservationIds === undefined) throw new Error('observation membership is unavailable');
    assertAuthorityModeHistory(rt.liveAuthority);
    assertObjectiveLifecycle(rt.liveAuthority,rt.liveAuthority.taskObjectiveLifecycle,{thread:rt.eventLog,session:rt.sessionEvents});

    const projectedLive = projectFromDurableSession({
      sessionLog: rt.sessionEvents,
      threadLog: rt.eventLog,
      authority: rt.liveAuthority,
      authorizedObservationIds: [...(rt.authorizedObservationIds ?? [])],
    });

    const targets: Array<{
      kind: 'authority' | 'live_session' | 'thread_events' | 'session_events' | 'context_checkpoint';
      filename: string;
      content: string;
    }> = [
      {
        kind: 'authority',
        filename: INSTRUCTION_MANIFEST_FILENAME,
        content: JSON.stringify(rt.liveAuthority.instructionManifest, null, 2),
      },
      {
        kind: 'authority',
        filename: TASK_CONTRACT_FILENAME,
        content: JSON.stringify(rt.liveAuthority.taskContract, null, 2),
      },
      {
        kind: 'live_session',
        filename: LIVE_SESSION_SNAPSHOT_FILENAME,
        content: JSON.stringify(projectedLive, null, 2),
      },
      {
        kind: 'thread_events',
        filename: THREAD_EVENT_LOG_FILENAME,
        content: serializeThreadEventLog(rt.eventLog),
      },
      {
        kind: 'session_events',
        filename: SESSION_EVENTS_FILENAME,
        content: serializeSessionEventLog(rt.sessionEvents),
      },
      ...(rt.contextCheckpoint
        ? [{
            kind: 'context_checkpoint' as const,
            filename: CONTEXT_CHECKPOINT_FILENAME,
            content: JSON.stringify(rt.contextCheckpoint, null, 2),
          }]
        : []),
      ...(rt.liveAuthority.taskModeHistory
        ? [{kind:'authority' as const,filename:TASK_MODE_HISTORY_FILENAME,content:JSON.stringify(rt.liveAuthority.taskModeHistory,null,2)}]
        : []),
      ...(rt.liveAuthority.taskObjectiveLifecycle
        ? [{kind:'authority' as const,filename:TASK_OBJECTIVE_LIFECYCLE_FILENAME,content:JSON.stringify(rt.liveAuthority.taskObjectiveLifecycle,null,2)}]
        : []),
      ...(options?.taskAllowance
        ? [{kind:'authority' as const,filename:'task-budget.json',content:JSON.stringify(options.taskAllowance)}]
        : []),
    ];

    mkdirSync(runDir, { recursive: true });
    writeCheckpointJournal(runDir, {
      schema_version: 1,
      batch_id: batchId,
      status: 'prepared',
      backups_ready: false,
      targets: targets.map((target) => target.filename),
    });

    // Step 2: Sibling .tmp file staging phase
    for (const t of targets) {
      const targetPath = join(runDir, t.filename);
      const tmpPath = `${targetPath}.${batchId}.tmp`;
      tmpPaths.push(tmpPath);
      writeFileSync(tmpPath, t.content, 'utf-8');
    }

    // Step 3: Primary target backup phase
    for (const t of targets) {
      const targetPath = join(runDir, t.filename);
      if (existsSync(targetPath)) {
        const bakPath = `${targetPath}.${batchId}.bak`;
        copyFileSync(targetPath, bakPath);
        bakPaths.push(bakPath);
      } else {
        bakPaths.push(null);
      }
    }
    writeCheckpointJournal(runDir, {
      schema_version: 1,
      batch_id: batchId,
      status: 'prepared',
      backups_ready: true,
      targets: targets.map((target) => target.filename),
    });
    preserveRecoveryArtifacts = true;

    // Step 4: Fixed-order rename. injectCommitFailureAfter === i throws BEFORE rename of index i.
    // Do not mark receipt artifacts committed until the full batch succeeds (honest blocked receipts).
    const committedIndices: number[] = [];
    try {
      options?.assertOwnerCurrent?.();
      for (let i = 0; i < targets.length; i++) {
        options?.assertOwnerCurrent?.();
        if (options?.injectCommitFailureAfter === i) {
          throw new Error('simulated_commit_failure');
        }
        const targetPath = join(runDir, targets[i]!.filename);
        const tmpPath = tmpPaths[i]!;
        renameCheckpointSync(tmpPath, targetPath, options?.renameOptions);
        committedIndices.push(i);
        // Recheck after every authority-bearing rename. A rotation that lands
        // between two renames must roll the entire batch back.
        options?.assertOwnerCurrent?.();
        if (targets[i]!.kind === 'context_checkpoint') {
          // The context primary is the installed-generation linearization
          // boundary; fence immediately before and after publishing it.
          options?.assertOwnerCurrent?.();
        }
      }
    } catch (commitErr) {
      // Uncommitted primaries remain intact; do not reopen the locked target.
      // Keep backups until every rollback succeeds, so another sharing lock
      // cannot destroy the last coherent generation during error cleanup.
      preserveRecoveryArtifacts = true;
      for (const i of committedIndices) {
        const targetPath = join(runDir, targets[i]!.filename);
        const bakPath = bakPaths[i];
        if (bakPath && existsSync(bakPath)) {
          copyFileSync(bakPath, tmpPaths[i]!);
          renameCheckpointSync(tmpPaths[i]!, targetPath, options?.renameOptions);
        } else if (existsSync(targetPath)) {
          unlinkSync(targetPath);
        }
      }
      // A failed journal unlink after sidecar cleanup must never leave a
      // prepared marker that could mistake restored primaries for new files.
      writeCheckpointJournal(runDir, {
        schema_version: 1, batch_id: batchId, status: 'committed',
        backups_ready: true, targets: targets.map((target) => target.filename),
      });
      preserveRecoveryArtifacts = false;
      throw commitErr;
    }

    // Step 5: Post-commit state advance (success only) — then drop sidecars
    options?.assertOwnerCurrent?.();
    writeCheckpointJournal(runDir, {
      schema_version: 1,
      batch_id: batchId,
      status: 'committed',
      backups_ready: true,
      targets: targets.map((target) => target.filename),
    });
    preserveRecoveryArtifacts = false;
    cleanupBatchSidecars();
    unlinkQuiet(join(runDir, CHECKPOINT_JOURNAL_FILENAME));
    const maxSeq =
      rt.sessionEvents.events.length > 0
        ? Math.max(...rt.sessionEvents.events.map((e) => e.seq))
        : -1;
    rt.sessionEvents.flushedThroughSeq = maxSeq;
    rt.liveSession = projectedLive;

    const artifacts: PersistenceReceipt['artifacts'] = targets.map((t) => ({
      kind: t.kind,
      path: join(runDir, t.filename),
      status: 'committed' as const,
    }));

    flushEpisodeStreamBestEffort(rt, runDir, 'checkpoint-strict');
    return { status: 'committed', operation: 'checkpoint', runDir, artifacts };
  } catch (error) {
    if (!preserveRecoveryArtifacts) {
      cleanupBatchSidecars();
      unlinkQuiet(join(runDir, CHECKPOINT_JOURNAL_FILENAME));
    }
    restoreMemoryCursors();
    const message = error instanceof Error ? error.message : String(error);
    // Honest blocked receipt: never report partial committed child artifacts after rollback.
    return {
      status: 'blocked',
      operation: 'checkpoint',
      runDir,
      artifacts: [{ kind: 'checkpoint', status: 'blocked', error: message }],
      error: message,
    };
  }
}


/**
 * Cancel terminal: memory cancel + disk flush via finalize choke point.
 */
export function finalizeParityCancel(rt: ParityRuntime, runDir: string): void {
  // parityOnCancel ends turn as CANCELLED in memory; still need disk flush.
  if (
    rt.turnId &&
    !rt.eventLog.events.some(
      (e) => e.kind === 'turn_ended' && e.turn_id === rt.turnId,
    )
  ) {
    parityOnCancel(rt);
  }
  finalizeParityTurnSync(rt, runDir, 'CANCELLED', 'cancelled', {
    code: 'cancelled',
    cause_class: null,
  });
}

export function parityProviderMessages(
  rt: ParityRuntime,
  systemPrompt?: string,
): ProviderMessage[] {
  return rebuildProviderMessagesFromEvents(rt.eventLog, {
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    ...(rt.contextCheckpoint ? { installedContextCheckpoint: rt.contextCheckpoint } : {}),
  });
}

export function parityShouldCompact(
  estimatedRequestTokens: number,
  modelId: string,
): boolean {
  return shouldCompactByTokens(estimatedRequestTokens, modelId);
}

export function parityBuildCapsule(input: {
  task: string;
  progress: ProgressLedger;
  patchSummary?: string;
  verifierSummary?: string;
  recentToolResults?: string[];
  taskAcceptanceId?: string;
  planStep?: string;
  changedPaths?: string[];
  unresolvedFailures?: string[];
  verifierFreshness?: string;
  approvalsSummary?: string;
  budgetsSummary?: string;
  workspaceRevision?: string;
  evidenceRefs?: string[];
  rawObservationRefs?: string[];
}): string {
  const last = input.progress.receipts[input.progress.receipts.length - 1];
  return formatCompactionCapsule(
    buildCompactionCapsule({
      task: input.task,
      progressSummary: last
        ? `deltas=${last.deltas.join(',')} streak=${input.progress.consecutiveNoProgress}`
        : 'none',
      ...(input.patchSummary ? { patchSummary: input.patchSummary } : {}),
      ...(input.verifierSummary ? { verifierSummary: input.verifierSummary } : {}),
      ...(input.recentToolResults
        ? { recentToolResults: input.recentToolResults }
        : {}),
      ...(input.taskAcceptanceId ? { taskAcceptanceId: input.taskAcceptanceId } : {}),
      ...(input.planStep ? { planStep: input.planStep } : {}),
      ...(input.changedPaths ? { changedPaths: input.changedPaths } : {}),
      ...(input.unresolvedFailures
        ? { unresolvedFailures: input.unresolvedFailures }
        : {}),
      ...(input.verifierFreshness
        ? { verifierFreshness: input.verifierFreshness }
        : {}),
      ...(input.approvalsSummary
        ? { approvalsSummary: input.approvalsSummary }
        : {}),
      ...(input.budgetsSummary ? { budgetsSummary: input.budgetsSummary } : {}),
      ...(input.workspaceRevision
        ? { workspaceRevision: input.workspaceRevision }
        : {}),
      ...(input.evidenceRefs ? { evidenceRefs: input.evidenceRefs } : {}),
      ...(input.rawObservationRefs
        ? { rawObservationRefs: input.rawObservationRefs }
        : {}),
    }),
  );
}

export function parityTryFailover(
  rt: ParityRuntime,
  modelId: string,
  error: unknown,
): FailoverDecision | null {
  const d = decideProToFlashFailover(modelId, error);
  if (d) rt.lastFailover = d;
  return d;
}

export function parityContextBudget(modelId: string) {
  return contextBudgetForModel(modelId);
}

export function parityPolicyEvent(
  source: string,
  detail: string,
  at_turn: number,
): PolicyEvent {
  return {
    at_turn,
    kind: 'progress_policy',
    detail: `${source}: ${detail}`,
  };
}
