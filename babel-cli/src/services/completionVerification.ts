import type { WorkspaceVerifyReport } from './workspaceManager.js';
import { normalizeExecutionProfile } from '../config/executionProfiles.js';
import type { PipelineResult } from '../pipeline.js';
import { deliveryForOutcome } from '../executor/deliveryStatus.js';

export type CompletionVerificationStatus = 'not_required' | 'pass' | 'fail';

export interface CompletionVerificationGate {
  schema_version: 1;
  status: CompletionVerificationStatus;
  reason: string;
  required: boolean;
  verification: WorkspaceVerifyReport | null;
}

/** Apply the gate before terminal publication so every consumer receives the same decision. */
export function applyCompletionVerification(
  result: PipelineResult,
  gate: CompletionVerificationGate,
): PipelineResult {
  if (gate.status !== 'fail') return { ...result, completionVerification: gate };
  return {
    ...result,
    status: 'VERIFIER_FAILED',
    terminalOutcome: 'AGENT_FAILURE',
    completionVerification: gate,
    ...(result.completionDecision ? {
      completionDecision: {
        ...result.completionDecision,
        finalOutcome: 'AGENT_FAILURE',
        allowed: false,
        reason: gate.reason,
        ...(result.completionDecision.delivery ? {
          delivery: deliveryForOutcome(result.completionDecision.delivery, 'AGENT_FAILURE'),
        } : {}),
      },
    } : {}),
  };
}

export function evaluateCompletionVerification(input: {
  pipelineStatus: string;
  executionProfile?: string | null;
  projectRoot?: string | null;
  verification?: WorkspaceVerifyReport | null;
}): CompletionVerificationGate {
  const required =
    input.pipelineStatus === 'COMPLETE' &&
    normalizeExecutionProfile(input.executionProfile) === 'workspace_manager' &&
    Boolean(input.projectRoot);

  if (!required) {
    return {
      schema_version: 1,
      status: 'not_required',
      reason:
        'Completion verification is only required for completed OpenClaw manager runs with an approved project root.',
      required: false,
      verification: input.verification ?? null,
    };
  }

  if (!input.verification) {
    return {
      schema_version: 1,
      status: 'fail',
      reason:
        'OpenClaw manager completion requires a local verification report before COMPLETE is accepted.',
      required: true,
      verification: null,
    };
  }

  if (input.verification.status !== 'pass') {
    return {
      schema_version: 1,
      status: 'fail',
      reason:
        input.verification.status === 'no_commands'
          ? 'OpenClaw manager completion requires at least one detected or explicit verification command.'
          : 'OpenClaw manager local verification command failed.',
      required: true,
      verification: input.verification,
    };
  }

  return {
    schema_version: 1,
    status: 'pass',
    reason: 'OpenClaw manager local verification passed.',
    required: true,
    verification: input.verification,
  };
}
