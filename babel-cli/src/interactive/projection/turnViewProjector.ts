/**
 * Canonical Turn View Projector.
 *
 * Pure functional reducer that projects UI view models from a sequence
 * of canonical turn events without side effects or hidden mutations.
 */

import {
  mapSessionEventsToCanonicalTurnEvents,
  type CanonicalTurnEvent,
} from './canonicalEvents.js';
import type { TerminalOutcome, TerminalReasonCode } from '../../schemas/agentContracts.js';
import type { SessionEvent } from '../../agent/sessionEvents.js';
import { renderStatusBar, type StatusBarState } from '../../ui/statusBar.js';
import { presentChatReview, type ReviewCard, type ReviewCardInput } from '../../ui/reviewCard.js';
import { isHistoricalVerifierCheck } from './verifierCheckProjection.js';
import { projectChatTerminal } from '../../agent/chatFailureClassification.js';

export interface StatusBarProjection {
  model: string;
  modelId: string;
  activeContextTokens: number | null;
  cumulativeSessionTokens: number;
  totalCostUsd: number;
  turnCount: number;
  statusLabel: string;
}

export interface ReviewCardProjection {
  title: string;
  terminalOutcome?: TerminalOutcome | undefined;
  status: 'completed' | 'cancelled' | 'blocked' | 'budget_exhausted' | 'failed' | 'in_progress';
  verifiedBadge: 'verified' | 'unverified' | 'failed' | 'not_applicable';
  verifierCommand?: string | undefined;
  verifierExitCode?: number | undefined;
  verifierPassed?: boolean | undefined;
  verifierHistorical?: boolean | undefined;
  changedFiles: readonly string[];
  hasMutations: boolean;
  showPatchActions: boolean;
  /** D03: structured reason carried to the review card. */
  reasonCode?: TerminalReasonCode | undefined;
  reasonDetail?: string | undefined;
  causeClass?: 'model' | 'provider' | 'environment' | 'harness' | 'verification' | null | undefined;
}

export interface TranscriptCellProjection {
  turnId: string;
  userInput: string;
  assistantAnswer: string;
  terminalOutcome: TerminalOutcome | null;
  toolCalls: ReadonlyArray<{
    toolName: string;
    target: string;
    exitCode: number;
    durationMs: number;
  }>;
  policyInterventions: readonly string[];
}

export interface TurnViewState {
  turnId: string;
  taskClass: string;
  statusBar: StatusBarProjection;
  reviewCard: ReviewCardProjection;
  transcriptCell: TranscriptCellProjection;
  isTerminal: boolean;
}

export function projectTurnViewState(
  events: readonly CanonicalTurnEvent[],
  initialSessionTokens = 0,
  initialSessionCost = 0,
  initialTurnCount = 0,
): TurnViewState {
  let turnId = 'turn-0';
  let taskClass = 'default';
  let userInput = '';
  let model = 'unknown';
  let modelId = 'unknown';
  let activeContextTokens: number | null = null;
  let sessionTokens = initialSessionTokens;
  let sessionCost = initialSessionCost;
  let answerBuffer = '';
  let terminalOutcome: TerminalOutcome | undefined = 'NO_CHANGE_REQUIRED';
  let terminalStatus: 'completed' | 'cancelled' | 'blocked' | 'budget_exhausted' | 'failed' | 'in_progress' =
    'in_progress';
  let terminalReasonCode: TerminalReasonCode | undefined;
  let terminalReasonDetail: string | undefined;
  let terminalCauseClass:
    | 'model'
    | 'provider'
    | 'environment'
    | 'harness'
    | 'verification'
    | null
    | undefined;
  let isTerminal = false;

  const toolCalls: Array<{
    toolName: string;
    target: string;
    exitCode: number;
    durationMs: number;
  }> = [];

  const changedFilesSet = new Set<string>();
  const policyInterventions: string[] = [];
  let latestVerifier: { command: string; exitCode: number; historical: boolean; passed: boolean } | null = null;

  for (const ev of events) {
    switch (ev.type) {
      case 'turn_started':
        turnId = ev.turnId;
        taskClass = ev.taskClass;
        userInput = ev.userInput;
        model = ev.model;
        modelId = ev.modelId;
        break;

      case 'model_switched':
        model = ev.newModel;
        modelId = ev.newModelId;
        break;

      case 'provider_usage_recorded':
        sessionTokens += ev.promptTokens + ev.completionTokens;
        sessionCost += ev.costUsd;
        // Non-helper model calls update the active conversation context meter
        if (!ev.isHelperModel) {
          activeContextTokens = ev.promptTokens;
        }
        break;

      case 'assistant_chunk_received':
        answerBuffer += ev.textChunk;
        break;

      case 'tool_completed':
        toolCalls.push({
          toolName: ev.toolName,
          target: ev.target,
          exitCode: ev.exitCode,
          durationMs: ev.durationMs,
        });
        if (ev.isMutating && ev.exitCode === 0) {
          if (ev.target) changedFilesSet.add(ev.target);
          if (latestVerifier) latestVerifier.historical = true;
        }
        break;

      case 'mutation_batch_recorded':
        if (latestVerifier && ev.paths.length > 0) latestVerifier.historical = true;
        for (const p of ev.paths) {
          changedFilesSet.add(p);
        }
        break;

      case 'policy_intervention_triggered':
        policyInterventions.push(`[${ev.policyKind}] ${ev.action}: ${ev.message}`);
        break;

      case 'verification_evaluated':
        latestVerifier = {
          command: ev.command,
          exitCode: ev.exitCode,
          historical: isHistoricalVerifierCheck(ev.receipt, false),
          passed: ev.passed,
        };
        break;

      case 'turn_terminal_resolved': {
        const projectedTerminal = projectChatTerminal({
          ...(ev.outcome !== undefined ? { outcome: ev.outcome } : {}),
          status: ev.status,
        });
        const isStronger =
          !isTerminal ||
          projectedTerminal.outcome === 'CANCELLED' ||
          projectedTerminal.outcome === 'VERIFIED_COMPLETE' ||
          projectedTerminal.outcome === 'BLOCKED_POLICY' ||
          projectedTerminal.outcome === 'BLOCKED_EXTERNAL' ||
          projectedTerminal.outcome === 'BUDGET_EXHAUSTED' ||
          projectedTerminal.outcome === 'INFRA_FAILURE' ||
          projectedTerminal.outcome === 'AGENT_FAILURE' ||
          (terminalOutcome === 'NO_CHANGE_REQUIRED' && projectedTerminal.outcome !== 'NO_CHANGE_REQUIRED');

        if (isStronger) {
          terminalOutcome = projectedTerminal.outcome;
          terminalStatus = projectedTerminal.status;
          isTerminal = true;
        }
        // D03: the latest terminal event that carries a reason wins (turn_ended
        // is authoritative and follows completion_decision in the durable log).
        if (isTerminal && ev.reason_code !== undefined) {
          terminalReasonCode = ev.reason_code;
          terminalReasonDetail = ev.reason_detail;
        }
        if (isTerminal && ev.cause_class !== undefined) {
          terminalCauseClass = ev.cause_class;
        }
        if (ev.finalAnswer) {
          answerBuffer = ev.finalAnswer;
        }
        break;
      }
    }
  }

  const changedFiles = Array.from(changedFilesSet);
  const hasMutations = changedFiles.length > 0;

  // Derive verified badge
  let verifiedBadge: 'verified' | 'unverified' | 'failed' | 'not_applicable' = 'not_applicable';
  if (hasMutations) {
    if (latestVerifier && !latestVerifier.historical) {
      verifiedBadge = latestVerifier.passed ? 'verified' : 'failed';
    } else {
      verifiedBadge = 'unverified';
    }
  }

  // Derive review card title
  let cardTitle = 'In Progress';
  if (isTerminal) {
    if (terminalReasonCode === 'context_preparation_failed') {
      cardTitle = 'Context preparation blocked';
    } else if (terminalReasonCode === 'cost_accounting_incomplete') {
      cardTitle = 'Cost accounting incomplete';
    } else if (terminalOutcome === 'CANCELLED') {
      cardTitle = 'Cancelled';
    } else if (terminalOutcome === 'VERIFIED_COMPLETE' && latestVerifier?.historical) {
      cardTitle = 'Complete — unverified';
    } else if (terminalOutcome === 'VERIFIED_COMPLETE') {
      cardTitle = 'Verified complete';
    } else if (terminalOutcome === 'UNVERIFIED_PATCH') {
      cardTitle = verifiedBadge === 'failed' ? 'Verification failed' : 'Complete — unverified';
    } else if (terminalOutcome === 'BLOCKED_POLICY') {
      cardTitle = 'Blocked by policy';
    } else if (terminalOutcome === 'BLOCKED_EXTERNAL') {
      cardTitle = terminalReasonDetail === 'credential_missing' ? 'Provider setup required' : 'Action required';
    } else if (terminalOutcome === 'BUDGET_EXHAUSTED') {
      cardTitle = 'Budget exhausted';
    } else if (terminalOutcome === 'INFRA_FAILURE') {
      cardTitle = 'Infrastructure failure';
    } else if (terminalOutcome === 'AGENT_FAILURE') {
      cardTitle = 'Agent failure';
    } else if (!terminalOutcome) {
      cardTitle = 'Unknown failure';
    } else {
      cardTitle = 'Complete';
    }
  }

  return {
    turnId,
    taskClass,
    isTerminal,
    statusBar: {
      model,
      modelId,
      activeContextTokens,
      cumulativeSessionTokens: sessionTokens,
      totalCostUsd: sessionCost,
      turnCount: initialTurnCount + 1,
      statusLabel: isTerminal ? terminalStatus : 'working',
    },
    reviewCard: {
      title: cardTitle,
      terminalOutcome,
      status: terminalStatus,
      verifiedBadge,
      verifierCommand: latestVerifier?.command,
      verifierExitCode: latestVerifier?.exitCode,
      verifierPassed: latestVerifier?.historical ? undefined : latestVerifier?.passed,
      verifierHistorical: latestVerifier?.historical,
      changedFiles,
      hasMutations,
      showPatchActions: hasMutations && terminalOutcome !== 'CANCELLED',
      ...(terminalReasonDetail !== undefined ? { reasonDetail: terminalReasonDetail } : {}),
      ...(terminalReasonCode !== undefined ? { reasonCode: terminalReasonCode } : {}),
      ...(terminalCauseClass !== undefined ? { causeClass: terminalCauseClass } : {}),
    },
    transcriptCell: {
      turnId,
      userInput,
      assistantAnswer: answerBuffer,
      terminalOutcome: isTerminal ? terminalOutcome ?? null : null,
      toolCalls,
      policyInterventions,
    },
  };
}

/**
 * Projects TurnViewState directly from durable SessionEventLog events.
 */
export function projectTurnViewStateFromSessionEvents(
  events: readonly SessionEvent[],
  initialSessionTokens = 0,
  initialSessionCost = 0,
  initialTurnCount = 0,
): TurnViewState {
  const canonicalEvents = mapSessionEventsToCanonicalTurnEvents(events);
  return projectTurnViewState(canonicalEvents, initialSessionTokens, initialSessionCost, initialTurnCount);
}

/**
 * Renders the terminal status bar string directly from a projected TurnViewState.
 */
export function renderProjectedStatusBar(
  state: TurnViewState,
  overrides?: Partial<StatusBarState>,
): string {
  const proj = state.statusBar;
  return renderStatusBar({
    model: proj.model,
    modelId: proj.modelId,
    mode: overrides?.mode ?? 'chat',
    project: overrides?.project ?? 'global',
    activeContextTokens: proj.activeContextTokens ?? undefined,
    totalTokens: proj.cumulativeSessionTokens,
    totalCost: proj.totalCostUsd,
    turnCount: proj.turnCount,
    status: proj.statusLabel,
    ...overrides,
  });
}

/**
 * Renders the review card model directly from a projected TurnViewState.
 */
export function renderProjectedReviewCard(
  state: TurnViewState,
  overrides?: Partial<ReviewCardInput>,
): ReviewCard {
  const proj = state.reviewCard;
  return presentChatReview({
    outcome: proj.terminalOutcome,
    status: proj.status,
    changedFiles: [...proj.changedFiles],
    mutated: proj.hasMutations,
    ...(proj.reasonDetail !== undefined ? { reasonDetail: proj.reasonDetail } : {}),
    ...(proj.reasonCode !== undefined ? { reasonCode: proj.reasonCode } : {}),
    ...(proj.causeClass !== undefined ? { causeClass: proj.causeClass } : {}),
    verification: proj.verifierCommand
      ? {
          ran: true,
          passed: proj.verifierPassed,
          historical: proj.verifierHistorical,
          command: proj.verifierCommand,
          exitCode: proj.verifierExitCode,
        }
      : proj.hasMutations
        ? { ran: false }
        : null,
    transcriptAnswer: state.transcriptCell.assistantAnswer,
    costUsd: state.statusBar.totalCostUsd,
    tokens: state.statusBar.cumulativeSessionTokens,
    ...overrides,
  });
}
