import { autoArtifactContext } from './chatDeliveryEvidence.js'
import type {
  ChatEvent,
  ChatEngineStreamingLoopHost,
  TaskIntent,
} from "./chatEngine.js";
import { formatBudgetKillAnswer } from "./chatEngineCriticBudget.js";
import { syncEffectiveGatePolicyAtCompletion } from "./completionGatePolicy.js";
import {
  formatPreservedUnverifiedTerminalAnswer,
  resolvePreservedUnverifiedAtTurnLimit,
} from "./preservedUnverifiedTerminal.js";

/** Emit the terminal outcome when a submission exhausts its turn allowance. */
export async function* finalizeStreamingTurnLimit(input: {
  host: ChatEngineStreamingLoopHost;
  submissionGeneration: number;
  allToolObservations: string;
  effectiveExecutePolicy: boolean;
  effectiveIntent: TaskIntent;
  maxTurns: number;
  currentRequest?: string;
}): AsyncGenerator<ChatEvent, void, undefined> {
  const {
    host,
    submissionGeneration,
    effectiveExecutePolicy,
    effectiveIntent,
    maxTurns,
  } = input;
  if (host.p11ObservationCaptureIssues?.length) {
    yield host.streamFailed(
      "Could not prepare context: observation recovery is incomplete. Inspect the run evidence before retrying.",
      { code: 'context_preparation_failed', cause_class: 'harness', detail: 'observation_recovery_unavailable' },
    );
    return;
  }
  // maxTurns exceeded
  host.terminatingLimiter = host.terminatingLimiter ?? "turns";
  host.terminalLimiterReason =
    host.terminalLimiterReason ??
    `Turn limit reached (${host.taskAllowance?.consumed.turns ?? maxTurns} of ` +
      `${host.taskAllowance?.grant.turnCap ?? maxTurns}).`;
  if (effectiveExecutePolicy) {
    host.gatePolicy = syncEffectiveGatePolicyAtCompletion({
      taskClass: host.taskClass,
      task: host.options.task,
      requiredVerifierCommands: host.getResolvedRequiredVerifiers(),
      toolCallLog: host.toolCallLog,
      ...autoArtifactContext(host.options, host.getTurnRuntimeSnapshot?.()),
    });
    const gateResult = host.evaluateCompletionGate(
      { type: "completion", answer: "" },
      effectiveIntent,
    );
    if (gateResult === "reject" && host.hasAnyWrites()) {
      const authorityReason = `Turn limit exceeded. ${host.buildRejectionMessage()}`;
      const preserved = resolvePreservedUnverifiedAtTurnLimit(
        host,
        submissionGeneration,
      );
      if (preserved.kind === "retain" && preserved.candidate.trim().length > 0) {
        const presentationError = formatPreservedUnverifiedTerminalAnswer({
          authorityReason,
          retainedCandidate: preserved.candidate,
          artifactRefs: preserved.artifactRefs,
        });
        if (!host.isSubmissionCurrent(submissionGeneration)) return;
        yield host.streamFailed(
          authorityReason,
          { code: 'budget_exhausted', cause_class: 'harness' },
          presentationError,
        );
        return;
      }
    }
  }

  // The admitted turn allowance is already exhausted. Format the retained
  // ledger locally; another synthesis or critic request would spend authority
  // that this submission does not have, especially on repeated Continue.
  const maxTurnAnswer = formatBudgetKillAnswer(
    host.terminalLimiterReason,
    host.toolCallLog,
    host.lastCriticReceipt?.verdict,
  );
  if (!host.isSubmissionCurrent(submissionGeneration)) return;
  host.conversation.push({ role: "assistant", content: maxTurnAnswer });

  if (effectiveExecutePolicy) {
    host.gatePolicy = syncEffectiveGatePolicyAtCompletion({
      taskClass: host.taskClass,
      task: host.options.task,
      requiredVerifierCommands: host.getResolvedRequiredVerifiers(),
      toolCallLog: host.toolCallLog,
      ...autoArtifactContext(host.options, host.getTurnRuntimeSnapshot?.()),
    });
    const gateResult = host.evaluateCompletionGate(
      { type: "completion", answer: "" },
      effectiveIntent,
    );
    if (gateResult === "reject") {
      if (!host.isSubmissionCurrent(submissionGeneration)) return;
      yield host.streamFailed(
        `Turn limit exceeded. ${host.buildRejectionMessage()}`,
      );
      return;
    }
  }
  if (!host.isSubmissionCurrent(submissionGeneration)) return;
  // The last allowed step may have been consumed on a previous submission.
  // In that case the loop body never gets a chance to mark exhaustion.
  if (host.terminatingLimiter === 'turns') host.budgetExceeded = true
  yield host.streamDone(maxTurnAnswer, {
    ...(host.lastCriticReceipt
      ? { criticReceipt: host.lastCriticReceipt }
      : {}),
  });
}
