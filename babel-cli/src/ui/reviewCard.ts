import { formatChatInspectionCoverage, type ChatInspectionCoverage } from '../agent/chatInspectionCoverage.js';
/**
 * Truthful operator-facing completion / review card for chat-mode TUI.
 * Never paints unverified or failed verification as verified success.
 */

import type {
  TerminalOutcome,
  TerminalReasonCauseClass,
  TerminalReasonCode,
} from '../schemas/agentContracts.js';
import { FOCUSED_VERIFICATION_ACTION, terminalReasonGuidance } from '../agent/chatTerminalReason.js';
import { dim, error, muted, success, warning } from './theme.js';
import type { DeliveryStatus } from '../executor/deliveryStatus.js';

export type ReviewCardKind =
  | 'VERIFIED_COMPLETE'
  | 'COMPLETE_UNVERIFIED'
  | 'VERIFICATION_FAILED'
  | 'BLOCKED'
  | 'CANCELLED'
  | 'BUDGET_EXHAUSTED'
  | 'INFRA_FAILURE'
  | 'AGENT_FAILURE'
  | 'UNKNOWN';

export interface ReviewVerification {
  ran: boolean;
  passed?: boolean | undefined;
  command?: string | undefined;
  exitCode?: number | undefined;
  historical?: boolean | undefined;
  status?: 'passed' | 'failed' | 'blocked' | 'not_applicable' | 'not_run' | undefined;
}

export interface ReviewCardInput {
  outcome?: TerminalOutcome | string | null | undefined;
  status?: string | null | undefined;
  changedFiles?: string[] | undefined;
  verification?: ReviewVerification | null | undefined;
  verificationReason?: string | undefined;
  foregroundExecutionObserved?: boolean | undefined;
  focusedVerificationNeeded?: true | undefined;
  delivery?: DeliveryStatus | undefined;
  verifierReportedNoPasses?: boolean | undefined;
  verificationPolicy?: 'none' | 'required' | 'strict' | 'not_applicable' | undefined;
  verificationApplicability?: 'applicable' | 'not_applicable' | 'optional' | undefined;
  summary?: string | undefined;
  /** Full assistant transcript; used to detect duplicated ReviewCard summaries. */
  transcriptAnswer?: string | undefined;
  costUsd?: number | undefined;
  unknownChargeCount?: number | undefined;
  costComplete?: boolean | undefined;
  reportedCostUsd?: number | undefined;
  usageComplete?: boolean | undefined;
  estimatedCostUsd?: number | undefined;
  usageScope?: 'turn' | 'task' | undefined;
  inspectionCoverage?: ChatInspectionCoverage | undefined;
  /** Billed tokens for the same declared usageScope as `costUsd`. */
  tokens?: number | undefined;
  /** Session-cumulative billed tokens. Shown only when larger than `tokens`. */
  sessionTokens?: number | undefined;
  mutated?: boolean | undefined;
  nextActions?: string[] | undefined;
  /**
   * D03: structured terminal reason. When present, next-action guidance is
   * reason-first; the free-text `summary` is never used as authority.
   */
  reasonCode?: TerminalReasonCode | undefined;
  /** D03: separate model-vs-harness cause axis. */
  causeClass?: TerminalReasonCauseClass | undefined;
  /** D03: precise machine note (e.g. `zero_write_hard_stop`). */
  reasonDetail?: string | undefined;
  /** Only for SESSION_EVENT_LIFECYCLE_CAUSALITY — not every AGENT_FAILURE. */
  sessionConsistencyFailure?: boolean | undefined;
}

export interface ReviewCard {
  kind: ReviewCardKind;
  title: string;
  body: string;
  looksLikeVerifiedSuccess: boolean;
}

const KIND_ORDER: ReviewCardKind[] = [
  'VERIFIED_COMPLETE',
  'COMPLETE_UNVERIFIED',
  'VERIFICATION_FAILED',
  'BLOCKED',
  'CANCELLED',
  'BUDGET_EXHAUSTED',
  'INFRA_FAILURE',
  'AGENT_FAILURE',
  'UNKNOWN',
];

function passingReviewCheck(v: ReviewCardInput['verification']): boolean {
  return v?.ran === true && v.passed === true && v.exitCode === 0 &&
    !v.historical && (v.status === undefined || v.status === 'passed');
}

export function classifyReviewCard(input: ReviewCardInput): ReviewCardKind {
  const o = (input.outcome ?? '').toString().toUpperCase();
  const status = (input.status ?? '').toString().toLowerCase();
  const v = input.verification?.historical ? undefined : input.verification;

  if (o === 'CANCELLED' || status === 'cancelled') return 'CANCELLED';
  if (o === 'BUDGET_EXHAUSTED' || status === 'budget_exhausted') return 'BUDGET_EXHAUSTED';
  if (
    o === 'BLOCKED' ||
    o === 'BLOCKED_EXTERNAL' ||
    o === 'BLOCKED_POLICY' ||
    o === 'NEEDS_HUMAN_DECISION' ||
    status === 'blocked'
  ) {
    return 'BLOCKED';
  }
  if (o === 'INFRA_FAILURE') return 'INFRA_FAILURE';
  if (o === 'AGENT_FAILURE') return 'AGENT_FAILURE';
  if (o === 'UNKNOWN' || (status === 'failed' && !o)) return 'UNKNOWN';
  if (status === 'failed') return 'AGENT_FAILURE';

  if (v?.status === 'blocked') return 'BLOCKED';
  if (v?.status === 'failed' || (v?.ran && (v.passed === false || (v.exitCode != null && v.exitCode !== 0)))) {
    return 'VERIFICATION_FAILED';
  }
  if (o === 'VERIFIED_COMPLETE' && passingReviewCheck(v) && !input.verifierReportedNoPasses) {
    return 'VERIFIED_COMPLETE';
  }
  if (o === 'VERIFIED_COMPLETE' || o === 'UNVERIFIED_PATCH' || o === 'NO_CHANGE_REQUIRED' ||
      status === 'completed' || !o) return 'COMPLETE_UNVERIFIED';
  return 'AGENT_FAILURE';
}

export function looksLikeVerifiedSuccess(kind: ReviewCardKind): boolean {
  return kind === 'VERIFIED_COMPLETE';
}

export type ReviewTitleTone = 'success' | 'warning' | 'error' | 'muted';

/** Semantic paint for a review title. Color is not the only carrier — glyphs stay. */
export function reviewTitleTone(
  kind: ReviewCardKind,
  isNotApplicable = false,
): ReviewTitleTone {
  if (isNotApplicable && (kind === 'COMPLETE_UNVERIFIED' || kind === 'VERIFIED_COMPLETE')) {
    return 'success';
  }
  switch (kind) {
    case 'VERIFIED_COMPLETE':
      return 'success';
    case 'COMPLETE_UNVERIFIED':
    case 'BLOCKED':
    case 'BUDGET_EXHAUSTED':
      return 'warning';
    case 'CANCELLED':
      return 'muted';
    case 'VERIFICATION_FAILED':
    case 'INFRA_FAILURE':
    case 'AGENT_FAILURE':
      return 'error';
    case 'UNKNOWN':
      return 'warning';
  }
}

function paintByTone(tone: ReviewTitleTone, text: string): string {
  switch (tone) {
    case 'success':
      return success(text);
    case 'warning':
      return warning(text);
    case 'error':
      return error(text);
    case 'muted':
      return muted(text);
  }
}

function paintTitle(kind: ReviewCardKind, label: string, isNotApplicable = false): string {
  const tone = reviewTitleTone(kind, isNotApplicable);
  if (isNotApplicable && (kind === 'COMPLETE_UNVERIFIED' || kind === 'VERIFIED_COMPLETE')) {
    return paintByTone(tone, `✓ ${label}`);
  }
  switch (kind) {
    case 'VERIFIED_COMPLETE':
      return paintByTone(tone, `✓ ${label}`);
    case 'COMPLETE_UNVERIFIED':
      return paintByTone(tone, `○ ${label}`);
    case 'VERIFICATION_FAILED':
      return paintByTone(tone, `✗ ${label}`);
    case 'BLOCKED':
      return paintByTone(tone, `⊘ ${label}`);
    case 'CANCELLED':
      return paintByTone(tone, `■ ${label}`);
    case 'BUDGET_EXHAUSTED':
      return paintByTone(tone, `▣ ${label}`);
    case 'INFRA_FAILURE':
    case 'AGENT_FAILURE':
      return paintByTone(tone, `✖ ${label}`);
    case 'UNKNOWN':
      return paintByTone(tone, `? ${label}`);
  }
}

const TITLES: Record<ReviewCardKind, string> = {
  VERIFIED_COMPLETE: 'Verified complete',
  COMPLETE_UNVERIFIED: 'Complete — unverified',
  VERIFICATION_FAILED: 'Verification failed',
  BLOCKED: 'Blocked',
  CANCELLED: 'Cancelled',
  BUDGET_EXHAUSTED: 'Budget exhausted',
  INFRA_FAILURE: 'Infrastructure failure',
  AGENT_FAILURE: 'Agent failure',
  UNKNOWN: 'Unknown failure',
};

export function getContextualNextActions(
  kind: ReviewCardKind,
  input: ReviewCardInput,
): string[] {
  if (input.nextActions) return input.nextActions;
  // D03: reason code is authoritative over the coarse kind. `cancelled` keeps
  // the existing changed-files-aware behavior (empty guidance falls through).
  if (input.reasonCode) {
    const reasoned = terminalReasonGuidance(input.reasonCode, input.reasonDetail);
    if (reasoned.nextActions.length > 0) return reasoned.nextActions;
  }
  const hasFiles = (input.changedFiles ?? []).length > 0 || input.mutated === true;
  const hasVerifier = Boolean(
    input.verification?.command ||
      input.verification?.ran ||
      input.verificationPolicy === 'required' ||
      input.verificationPolicy === 'strict' ||
      input.verification != null,
  );

  switch (kind) {
    case 'VERIFIED_COMPLETE':
      return hasFiles ? ['[D] Diff'] : [];
    case 'COMPLETE_UNVERIFIED':
      if (hasFiles && input.focusedVerificationNeeded) {
        return ['[D] Diff', FOCUSED_VERIFICATION_ACTION];
      }
      if (hasFiles && hasVerifier) {
        return ['[D] Diff', '[R] Run verification'];
      }
      if (hasFiles) {
        return ['[D] Diff'];
      }
      return [];
    case 'VERIFICATION_FAILED':
      return hasFiles
        ? ['[F] Fix', '[R] Rerun verification', '[D] Diff']
        : ['[F] Fix', '[R] Rerun verification'];
    case 'BLOCKED':
      return ['Review the blocked capability'];
    case 'CANCELLED':
      return hasFiles ? ['[D] Diff (if workspace changed)'] : [];
    case 'BUDGET_EXHAUSTED':
      return ['Follow-up to continue'];
    case 'INFRA_FAILURE':
      return ['Retry'];
    case 'AGENT_FAILURE':
      return input.sessionConsistencyFailure
        ? ['Inspect diagnostics', 'Do not resume this session blindly']
        : ['Inspect diagnostics'];
    case 'UNKNOWN':
      return ['Inspect diagnostics — cause was not established'];
  }
}

export function buildReviewCard(input: ReviewCardInput): ReviewCard {
  const kind = classifyReviewCard(input);
  const files = [...new Set(input.changedFiles ?? [])];
  const v = input.verification;
  const hasDeliveryMutations = files.length > 0 || input.mutated === true;
  const authenticationRejected = input.reasonCode === 'provider_failure' && input.reasonDetail === 'authentication';
  const hasEngineeringEvidence = hasDeliveryMutations || v?.ran || v?.status === 'blocked' || input.foregroundExecutionObserved;
  const isVerificationNotApplicable =
    input.outcome !== 'UNVERIFIED_PATCH' && input.outcome !== 'VERIFIED_COMPLETE' &&
    !v?.ran &&
    v?.status !== 'blocked' &&
    !hasDeliveryMutations &&
    (input.verificationApplicability === 'not_applicable' ||
      input.verificationPolicy === 'none' ||
      input.verificationPolicy === 'not_applicable' ||
      v?.status === 'not_applicable' ||
      (input.verificationApplicability === undefined &&
        input.verificationPolicy === undefined &&
        files.length === 0 &&
        !input.mutated));

  const title = authenticationRejected
    ? terminalReasonGuidance('provider_failure', 'authentication').message
    : input.reasonCode === 'context_preparation_failed'
    ? 'Context preparation blocked'
    : input.reasonCode === 'cost_accounting_incomplete'
      ? 'Cost accounting incomplete'
      : isVerificationNotApplicable &&
    (kind === 'COMPLETE_UNVERIFIED' || kind === 'VERIFIED_COMPLETE')
      ? 'Response complete'
      : TITLES[kind];

  const lines: string[] = [];
  lines.push(paintTitle(kind, title, isVerificationNotApplicable));
  if (input.delivery) {
    lines.push(`Ready for review: ${input.delivery.ready_for_review ? 'Yes' : 'Not established'}`);
    lines.push(`Behavior verified: ${input.delivery.behavior_verified ? 'Yes' : 'Not established'}`);
  }

  if (files.length > 0) {
    lines.push(dim(`Changed files (${files.length})`));
    for (const f of files.slice(0, 12)) {
      lines.push(`  ${dim('±')} ${f}`);
    }
    if (files.length > 12) {
      lines.push(dim(`  … and ${files.length - 12} more`));
    }
  } else if (input.mutated) {
    lines.push(dim('Changed'));
    lines.push(muted('  (workspace may have partial mutations)'));
  } else if (kind === 'CANCELLED') {
    lines.push(muted('  No file list — workspace unchanged or not recorded.'));
  }

  if (input.foregroundExecutionObserved) {
    lines.push(dim('Execution'));
    lines.push('  Requested foreground command ran successfully (exit 0).');
  }

  if (!isVerificationNotApplicable && (!authenticationRejected || hasEngineeringEvidence)) {
    lines.push(dim('Checks'));
    if (v?.historical) {
      lines.push(`  ${muted('○')} Previous check: ${v.command ?? 'verifier'} (exit ${v.exitCode ?? '?'}) — stale for current files`);
    } else if (v && passingReviewCheck(v) && input.verifierReportedNoPasses) {
      lines.push(`  ${warning('○')} ${v.command ?? 'verifier'} (exit ${v.exitCode ?? 0}; no passing tests recorded)`);
    } else if (v && passingReviewCheck(v)) {
      lines.push(`  ${success('✓')} ${v.command ?? 'verifier'} (exit ${v.exitCode ?? 0})`);
    } else if (v?.ran && (v.passed === false || v.status === 'failed' || (v.exitCode != null && v.exitCode !== 0))) {
      if (v.status === 'blocked' || v.exitCode === 126 || v.exitCode === 127) {
        lines.push(`  ${warning('⊘')} ${v.command ?? 'verifier'} (blocked - exit ${v.exitCode ?? '?'})`);
      } else {
        lines.push(`  ${error('✗')} ${v.command ?? 'verifier'} (exit ${v.exitCode ?? '?'})`);
      }
    } else if (v?.status === 'blocked') {
      lines.push(`  ${warning('⊘')} Verification blocked`);
    } else {
      lines.push(`  ${warning('○')} ${input.verificationReason ?? 'No verifier result recorded'}`);
    }
  }

  if (input.inspectionCoverage) {
    const reads = input.inspectionCoverage.source_reads;
    if (!authenticationRejected) {
      lines.push(formatChatInspectionCoverage(input.inspectionCoverage));
    } else if (reads > 0) {
      lines.push(`Source reads: ${reads} successful ${reads === 1 ? 'operation' : 'operations'} this turn.`);
    }
  }

  const summaryText = authenticationRejected ? undefined : resolveReviewSummary(input);
  if (summaryText) {
    lines.push(dim('Summary'));
    lines.push(`  ${summaryText}`);
  }

  // D03: surface the structured reason so a no-progress terminal never reads as
  // a missing capability. Cancelled is already self-evident from the title.
  if (!authenticationRejected && input.reasonCode && input.reasonCode !== 'cancelled') {
    const reasonText = terminalReasonGuidance(input.reasonCode, input.reasonDetail).message;
    lines.push(dim('Reason'));
    lines.push(`  ${reasonText}`);
  }

  const costAvailable = input.costUsd !== undefined && Number.isFinite(input.costUsd) && input.costUsd >= 0;
  const hasRealCost = costAvailable && input.costUsd! > 0;
  const hasRealTokens = input.tokens !== undefined && input.tokens > 0;
  const unknownCharges = input.unknownChargeCount ?? 0;
  const usageScope = input.usageScope ?? 'turn';
  const hasEstimate = Number.isFinite(input.estimatedCostUsd) && (input.estimatedCostUsd ?? 0) > 0;
  const hasReported = Number.isFinite(input.reportedCostUsd);
  const usageUnconfirmed = input.usageComplete === false;
  const fullyReportedBill = hasReported && input.costComplete === true && unknownCharges === 0;
  const costIncomplete = !fullyReportedBill &&
    (unknownCharges > 0 || input.costComplete === false);
  const hasUsageUncertainty = usageUnconfirmed || unknownCharges > 0;
  const showCostSection = hasRealCost || hasRealTokens || costIncomplete || hasEstimate || hasReported ||
    hasUsageUncertainty;
  if (authenticationRejected && showCostSection && !hasRealCost && !hasRealTokens && !hasEstimate && !hasReported) {
    lines.push(muted('Provider usage and spend are unconfirmed.'));
  } else if (showCostSection) {
    const bits: string[] = [];
    const showKnownSubtotal = costAvailable && (hasRealCost || (!authenticationRejected && costIncomplete) ||
      (hasReported && input.reportedCostUsd === 0));
    if (showKnownSubtotal) {
      bits.push(`$${input.costUsd!.toFixed(4)}${costIncomplete ? ` known subtotal this ${usageScope}` : ` this ${usageScope}`}`);
    } else if (costIncomplete) bits.push('cost unavailable');
    if (hasEstimate) bits.push(`$${input.estimatedCostUsd!.toFixed(4)} usage estimate this ${usageScope}`);
    if (hasReported) bits.push(`$${input.reportedCostUsd!.toFixed(4)} provider-reported this ${usageScope}`);
    if (authenticationRejected && unknownCharges > 0) {
      bits.push(`${unknownCharges} request${unknownCharges === 1 ? '' : 's'} with unconfirmed cost`);
    } else if (unknownCharges > 0) bits.push(`${unknownCharges} unresolved charge${unknownCharges === 1 ? '' : 's'}`);
    else if (costIncomplete) bits.push('cost incomplete');
    if (usageUnconfirmed) bits.push('usage unconfirmed');
    if (hasRealTokens) bits.push(`${input.tokens!.toLocaleString('en-US')} cumulative tokens this ${usageScope}`);
    const sessionTokens = input.sessionTokens;
    if (
      hasRealTokens &&
      sessionTokens !== undefined &&
      sessionTokens > (input.tokens ?? 0)
    ) {
      bits.push(`(session ${sessionTokens.toLocaleString('en-US')})`);
    }
    lines.push(`${muted('Cost / cumulative usage')}  ${bits.join('  ')}`);
  }

  const actions = getContextualNextActions(kind, input).filter((action) => {
    const normalized = action.trim();
    return normalized !== '' && normalized !== '[Enter] Continue';
  });
  if (actions.length > 0) {
    lines.push(dim('Next'));
    lines.push(`  ${actions.join('   ')}`);
  }

  return {
    kind,
    title,
    body: lines.join('\n'),
    looksLikeVerifiedSuccess: looksLikeVerifiedSuccess(kind),
  };
}

/** Distinct kind tokens so tests and telemetry can assert visual/semantic separation. */
export function reviewCardKindToken(kind: ReviewCardKind): string {
  return `REVIEW_KIND:${kind}`;
}

export function presentChatReview(input: ReviewCardInput): ReviewCard {
  return buildReviewCard(input);
}

/**
 * Keep a ReviewCard summary only when it is a distinct engineering note.
 * Do not echo the streamed assistant transcript (including the historical
 * 200-character prefix).
 */
export function resolveReviewSummary(input: ReviewCardInput): string | undefined {
  const summary = input.summary?.trim();
  if (!summary) return undefined;
  const transcript = input.transcriptAnswer?.trim();
  if (!transcript) return summary;
  if (transcript === summary) return undefined;
  if (transcript.startsWith(summary) && summary.length <= 200) return undefined;
  if (summary === transcript.slice(0, 200)) return undefined;
  return summary;
}

export const ALL_REVIEW_KINDS = KIND_ORDER;
