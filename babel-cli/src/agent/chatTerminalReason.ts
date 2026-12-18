/**
 * D03 — structured terminal reason taxonomy.
 *
 * The arbiter/engine already knows *why* a turn terminated, but every
 * downstream surface used to see only `TerminalOutcome` (and, worse, the card
 * text-matched prose). This module is the single, pure translation layer from
 * the concrete policy source / failure text / limiter classification into a
 * closed reason code plus a separately-classified cause domain.
 *
 * Rules:
 *  - Additive only: `TerminalOutcome`, `ChatStatus` and friends are unchanged.
 *  - The free-text `reason`/`message` stays diagnostic; UIs branch on
 *    {@link TerminalReason.code}, never on prose.
 *  - Unknown causes stay `unknown`/absent — never fabricated.
 */

import type { TerminalOutcome, TerminalReasonCode } from '../schemas/agentContracts.js';
import type { FailureDomain } from '../services/outcomeSemantics.js';
import type { ChatTerminalClassification } from '../config/chatEngineLimits.js';
import {
  isBudgetErrorText,
  isEnvironmentErrorText,
  isInfrastructureErrorText,
  isLocalEnvironmentErrorText,
  isPolicyErrorText,
  providerFailureDetail,
} from './chatFailureClassification.js';

export type { TerminalReasonCode };

/** Shared next step when current checks have left a behavior unproven. */
export const FOCUSED_VERIFICATION_ACTION = 'Review the executed cases against the missing requirement.'
export const UNBOUND_VERIFICATION_ACTION = 'Start a new task that names the expected result and an existing test that checks it. If coverage is missing, first ask to add a focused test for that result.'

/**
 * A structured terminal reason. `cause_class` is intentionally a separate axis
 * from `code` (e.g. a recovery exhaustion can be model- or harness-caused) and
 * may be `null` when the cause genuinely is not established.
 */
export interface TerminalReason {
  code: TerminalReasonCode;
  cause_class: FailureDomain;
  /** Short machine note (the precise policy source / limiter). Not UI authority. */
  detail?: string;
}

export interface TerminalReasonGuidance {
  message: string;
  nextActions: string[];
}

export type LengthStopEffects = 'no_change' | 'retained_change' | 'unsettled';

export const RESUMED_VERIFIER_CUSTODY_DETAIL = 'verifier_custody_unavailable';
const custodyMessage = 'Original verifier inputs could not be authenticated after resume.';
const custodyNext = 'Start a new task to accept the current test inputs before verifying.';
export const RESUMED_VERIFIER_CUSTODY_WARNING = `${custodyMessage} ${custodyNext}`;

const GUIDANCE: Record<TerminalReasonCode, TerminalReasonGuidance> = {
  recovery_exhausted: {
    message: 'No progress after recovery; inspect diagnostics / narrow scope',
    nextActions: ['Inspect diagnostics', 'Narrow scope', 'Continue with guidance'],
  },
  localization_exhausted: {
    message: 'The failure source could not be confirmed within the localization allowance',
    nextActions: ['Provide a failing test or source location', 'Rerun verification with detailed output'],
  },
  permission_denied: {
    message: 'Blocked by policy — an action was not permitted',
    nextActions: ['Check the project folder and its permissions. Choose an allowed source or provide the relevant text.'],
  },
  external_dependency: {
    message: 'Blocked by an external dependency / toolchain',
    nextActions: ['Provide dependency', 'Re-run when available'],
  },
  provider_failure: {
    message: 'Provider / infrastructure failure',
    nextActions: ['Retry'],
  },
  verification_failed: {
    message: 'Authoritative verification failed — a check did not pass',
    nextActions: ['Inspect verifier output', 'Fix the failing check', 'Re-run verification'],
  },
  unsupported_operation: {
    message: 'The requested mode or operation is not supported',
    nextActions: ['Use a supported mode/operation'],
  },
  cancelled: {
    message: 'Cancelled',
    nextActions: [],
  },
  budget_exhausted: {
    message: 'Budget limit reached',
    nextActions: ['Follow-up to continue'],
  },
  cost_accounting_incomplete: {
    message: 'Cost accounting is incomplete; spending stopped before the cap could be evaluated',
    nextActions: ['Inspect usage and pricing diagnostics', 'Reconcile unknown charges before continuing'],
  },
  native_tool_protocol_invalid: {
    message: 'A tool request could not be validated; no action was dispatched',
    nextActions: ['Inspect diagnostics', 'Retry the task with a valid tool request'],
  },
  response_evidence_invalid: {
    message: 'The answer repeatedly claimed test results without matching evidence',
    nextActions: ['Inspect response diagnostics', 'Retry with an evidence-grounded answer'],
  },
  context_preparation_failed: {
    // A context-preparation refusal is emitted only when dispatch was refused:
    // unavailable repository coverage alone installs V2 continuation and
    // dispatches, so it never reaches here. Do not promise a continuation that
    // was not admitted — name the operational failure and the repair instead.
    message: 'Could not prepare the required repository context: the operational authority or durable state required to dispatch is unavailable',
    nextActions: [
      'Inspect run evidence for the preparation/install failure before retrying repository-grounded work',
      'Restore the required operational state (or durable install) and retry',
    ],
  },
  physical_settlement_unknown: {
    message: 'A command may still be running; its effects are not settled',
    nextActions: ['Inspect the workspace and retained run evidence before continuing'],
  },
  unknown: {
    message: 'Cause was not established',
    nextActions: ['Inspect diagnostics — cause was not established'],
  },
};

/** Reason-first operator guidance. Returns fresh arrays (callers may mutate). */
export function terminalReasonGuidance(
  code: TerminalReasonCode,
  detail?: string,
  lengthStopEffects?: LengthStopEffects,
): TerminalReasonGuidance {
  if (code === 'context_preparation_failed' && detail === RESUMED_VERIFIER_CUSTODY_DETAIL) {
    return { message: custodyMessage, nextActions: [custodyNext] };
  }
  const providerGuidance: Record<string, TerminalReasonGuidance> = {
    credential_missing: { message: 'Provider setup is incomplete', nextActions: ['Run /setup or babel-harness setup', 'Use /provider status to inspect the selected connection'] },
    authentication: {
      message: 'Provider authentication was rejected',
      nextActions: ['Run /provider status, then update the selected credential. Restart Babel if you changed its environment.'],
    },
    authorization: { message: 'Provider access was forbidden', nextActions: ['Check the selected account and its access to this model. The service did not confirm the cause.'] },
    session_id_required: { message: 'Command Code requires a conversation ID', nextActions: ['Check for a Babel compatibility update before trying again.'] },
    model_region_unavailable: { message: 'This model is unavailable in your region', nextActions: ['Choose another model available in your region.'] },
    upgrade_required: { message: 'Your current plan does not include this request', nextActions: ['Choose a model included in your plan.'] },
    content_policy_refused: { message: 'The service declined this request under its content policy', nextActions: ['Review the request and the service’s policy before continuing.'] },
    quota: { message: 'Provider quota or credit was exhausted', nextActions: ['Review quota with the selected provider', 'Choose another configured connection explicitly if needed'] },
    rate_limit: { message: 'Provider rate limit reached', nextActions: ['Wait for the provider retry window', 'Retry the same selected connection'] },
    model_unavailable: { message: 'Selected model is unavailable', nextActions: ['Use /model list or /model use <exact-id> on this connection'] },
    output_truncated: {
      message: 'Provider reported an output length stop before completing the response',
      nextActions: [
        lengthStopEffects === 'no_change'
          ? 'This turn made no file changes.'
          : lengthStopEffects === 'retained_change'
            ? 'Review the retained changes and check which verification is still needed.'
            : 'Inspect the workspace and reconcile any uncertain or in-flight effects before continuing.',
        'When ready, enter Continue on its own to request continuation under the existing task limits. Reopen a closed conversation with babel-harness conversation resume <session-id>.',
        lengthStopEffects === 'retained_change'
          ? 'If unresolved charges block continuation, you can review and verify retained changes locally while you reconcile the provider charges.'
          : 'If unresolved charges block continuation, reconcile the provider charges first.',
      ],
    },
  };
  if (detail && providerGuidance[detail]) return { ...providerGuidance[detail]!, nextActions: [...providerGuidance[detail]!.nextActions] };
  const base = GUIDANCE[code];
  const message =
    code === 'recovery_exhausted' && detail === 'zero_write_hard_stop'
      ? 'No successful write before the turn ceiling; inspect diagnostics / narrow scope'
      : base.message;
  return { message, nextActions: [...base.nextActions] };
}

/**
 * Map an arbiter policy winner source to its terminal reason.
 * Returns `undefined` for nudge-only sources (no terminal was selected).
 */
export function classifyPolicySource(
  source: string | null | undefined,
  opts: {
    noProgressReason?: string;
  } = {},
): TerminalReason | undefined {
  if (!source) return undefined;
  switch (source) {
    case 'progress_terminal':
      return {
        code: 'recovery_exhausted',
        cause_class:
          opts.noProgressReason === 'repeated_unchanged_reads' ? 'model' : null,
        detail: opts.noProgressReason ?? 'progress_terminal',
      };
    case 'zero_write':
      return { code: 'recovery_exhausted', cause_class: 'harness', detail: 'zero_write_hard_stop' };
    case 'hard_ceiling':
      return { code: 'budget_exhausted', cause_class: 'harness', detail: 'hard_ceiling' };
    case 'investigate_hard_cap':
      return { code: 'budget_exhausted', cause_class: 'harness', detail: 'investigate_tool_cap' };
    case 'read_only_hard_cap':
      return { code: 'budget_exhausted', cause_class: 'harness', detail: 'inspection_tool_cap' };
    case 'env_blocked':
      return { code: 'external_dependency', cause_class: 'environment', detail: 'env_blocked' };
    case 'external_blocker':
      return { code: 'external_dependency', cause_class: 'environment' };
    case 'explicit_deny':
      return { code: 'permission_denied', cause_class: 'harness', detail: 'explicit_deny' };
    case 'circuit_breaker':
      return { code: 'permission_denied', cause_class: 'harness', detail: 'circuit_breaker' };
    default:
      return undefined;
  }
}

/** Map free-text failure error into a reason, mirroring `classifyFailureText` order. */
export function terminalReasonFromFailureText(
  error: string | null | undefined,
): TerminalReason | undefined {
  if (!error) return undefined;
  if (/^OBJECTIVE_BUDGET_UNAVAILABLE:/.test(error)) {
    return { code: 'context_preparation_failed', cause_class: 'harness', detail: 'retained_task_allowance_unavailable' };
  }
  const providerDetail = providerFailureDetail(error);
  if (providerDetail) return { code: providerDetail === 'credential_missing' ? 'external_dependency' : 'provider_failure', cause_class: providerDetail === 'credential_missing' ? 'environment' : 'provider', detail: providerDetail };
  // Compatibility for durable failures recorded before the typed producer.
  if (/^P11 context installation was blocked;|^Could not prepare context:|^An uninstalled compaction capsule cannot authorize provider dispatch\./.test(error)) {
    return { code: 'context_preparation_failed', cause_class: 'harness' };
  }
  if (/RESPONSE_EVIDENCE_INVALID/.test(error)) {
    return { code: 'response_evidence_invalid', cause_class: 'model' };
  }
  if (/NATIVE_TOOL_PROTOCOL_INVALID/.test(error)) {
    return { code: 'native_tool_protocol_invalid', cause_class: null };
  }
  if (isBudgetErrorText(error)) {
    return { code: 'budget_exhausted', cause_class: 'harness' };
  }
  // The kernel/adapters produce these themselves for a genuinely unsupported
  // mode/operation — a harness-origin fact, not model prose.
  if (
    /cannot execute unsupported|unsupported (?:operation|tool request|tool|mode|action)|operation (?:is )?not supported|mode .*not supported/i.test(
      error,
    )
  ) {
    return { code: 'unsupported_operation', cause_class: 'harness' };
  }
  // Only an explicit denial establishes a permission cause. A generic policy
  // block may be zero-write / tamper / gate / stall / auto-continue and must
  // not fabricate a missing permission.
  if (/permission denied by policy|explicit_deny|circuit_breaker/i.test(error)) {
    return { code: 'permission_denied', cause_class: 'harness' };
  }
  if (isPolicyErrorText(error)) {
    return { code: 'unknown', cause_class: null, detail: 'policy_block' };
  }
  if (/^COST_ACCOUNTING_INCOMPLETE:/.test(error)) {
    return { code: 'cost_accounting_incomplete', cause_class: 'harness' };
  }
  if (/^Provider retry blocked by task allowance:/.test(error)) {
    const nested = error.replace(/^Provider retry blocked by task allowance:\s*/, '');
    if (nested.startsWith('COST_ACCOUNTING_INCOMPLETE:')) {
      return {
        code: 'cost_accounting_incomplete',
        cause_class: 'harness',
        detail: 'provider_retry_blocked',
      };
    }
  }
  if (isLocalEnvironmentErrorText(error)) {
    return { code: 'external_dependency', cause_class: 'environment', detail: 'local_environment' };
  }
  if (isEnvironmentErrorText(error)) {
    return { code: 'external_dependency', cause_class: 'environment' };
  }
  if (isInfrastructureErrorText(error)) {
    return { code: 'provider_failure', cause_class: 'provider' };
  }
  return undefined;
}

/**
 * Fallback mapping when only a canonical `TerminalOutcome` is known (e.g. a
 * resumed session or a surface that predates the reason code). Success-family
 * outcomes carry no reason.
 */
export function terminalReasonFromOutcome(
  outcome: TerminalOutcome | null | undefined,
): TerminalReason | undefined {
  switch (outcome) {
    case 'CANCELLED':
      return { code: 'cancelled', cause_class: null };
    case 'BUDGET_EXHAUSTED':
      return { code: 'budget_exhausted', cause_class: 'harness' };
    case 'BLOCKED_EXTERNAL':
      return { code: 'external_dependency', cause_class: 'environment' };
    case 'BLOCKED_POLICY':
      // BLOCKED_POLICY is the broad bucket for zero_write / tamper / critic /
      // gate / auto-continue / stall etc. Without an explicit source we cannot
      // assert a permission cause — do not fabricate one.
      return { code: 'unknown', cause_class: null };
    case 'INFRA_FAILURE':
      return { code: 'provider_failure', cause_class: 'provider' };
    case 'AGENT_FAILURE':
      // Crash / unrecoverable — the specific cause is not established.
      return { code: 'unknown', cause_class: null };
    default:
      return undefined;
  }
}

/**
 * D03/S07: a mutation that ended without success while a *current*
 * authoritative verifier receipt is red is a verification failure — distinct
 * from "no verifier was run" (which stays unknown). Stale receipts and green
 * receipts cannot establish this cause. Pure so every guard branch is testable.
 */
export function terminalReasonFromVerifierFailure(input: {
  hasMutation: boolean;
  outcome: TerminalOutcome | null | undefined;
  receipt: { exit_code: number; stale?: boolean; command?: string } | null | undefined;
}): TerminalReason | undefined {
  if (!input.hasMutation) return undefined;
  if (input.outcome !== 'UNVERIFIED_PATCH' && input.outcome !== 'BLOCKED_POLICY') return undefined;
  const receipt = input.receipt;
  if (!receipt || receipt.exit_code === 0 || receipt.stale === true) return undefined;
  return {
    code: 'verification_failed',
    cause_class: 'verification',
    ...(receipt.command !== undefined ? { detail: receipt.command } : {}),
  };
}

/** Map a limiter classification (turns/wall/cost/tokens/child/stall) into a reason. */
export function terminalReasonFromClassification(
  classification: ChatTerminalClassification | null | undefined,
): TerminalReason | undefined {
  switch (classification) {
    case 'cancelled':
      return { code: 'cancelled', cause_class: null, detail: 'cancelled' };
    case 'limit_stall':
      return { code: 'recovery_exhausted', cause_class: null, detail: 'limit_stall' };
    case 'limit_wall':
    case 'limit_cost':
    case 'limit_wall_repair':
    case 'limit_cost_repair':
    case 'limit_turns':
    case 'limit_tokens':
    case 'limit_child':
      return { code: 'budget_exhausted', cause_class: 'harness', detail: classification };
    case 'model_failure':
      return { code: 'provider_failure', cause_class: 'provider', detail: 'model_failure' };
    case 'policy_block':
      // Broad policy bucket; the specific source is not established here, so
      // do not assert a permission cause.
      return { code: 'unknown', cause_class: null, detail: 'policy_block' };
    default:
      return undefined;
  }
}
