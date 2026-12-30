import { deliveryRecovery } from './chatDeliveryEvidence.js'
import { settleResponseCorrection, type ResponseEvidenceCorrection } from './chatResponseEvidenceSettlement.js'
import { SpanStatusCode, type Span } from "@opentelemetry/api";
import { endSpan } from "../telemetry/tracing.js";
import { isBabelHeadlessEnv } from "../utils/envFlags.js";
import type {
  ChatEngineStreamingLoopHost,
  ChatEvent,
  TaskIntent,
} from "./chatEngine.js";
import type { ChatTurn } from "./chatToolDefinitions.js";
import {
  buildCompletionEvidenceBlockedReport,
  MAX_COMPLETION_RECOVERY_RETRIES,
  TEST_COUNT_ACTION,
  TEST_COUNT_OBSERVATION,
  planCompletionGateReject,
  resolveCompletionVerificationContext,
  hasInspectedNoChangeEvidence,
  syncEffectiveGatePolicyAtCompletion,
} from "./completionGatePolicy.js";
import { recordProgressRecovery } from "./sessionEvents.js";
import { recordChatHarnessFeedback } from "./chatHarnessFeedback.js";
import { captureGateRejectedCompletionAttempt, formatPreservedUnverifiedTerminalAnswer } from "./preservedUnverifiedTerminal.js";
import { PROJECT_REQUIRED_MESSAGE, conversationScopeRequiredReport } from './chatToolScopeAdmission.js';
import type { TurnRuntimeSnapshot } from './turnRuntime.js'
import { describeUnverifiedVerifierStatus, FILE_CHECK_FEEDBACK, fileRecoveryPostImages, unverifiedFileDeliveryPaths } from './unverifiedFileDelivery.js';
import { shellBlockedByIsolation } from './capabilityRecoveryScope.js';
import { requiredLocalExecutionBlock } from './requestedLocalExecution.js';

/** Submission-local recovery, reset by any intervening tool turn. */
export interface CompletionRecovery {
  countGapTurn?: number
  fileGapTurn?: number
  criterionCommands?: Set<string>
}

/** Resolve completion gates and settle one completed streaming turn. */
export async function* settleStreamingCompletion(input: {
  host: ChatEngineStreamingLoopHost;
  recovery: CompletionRecovery;
  recheckEvidence: () => ResponseEvidenceCorrection;
  deliveryGap?: string
  runtime: TurnRuntimeSnapshot;
  answer: string;
  turnResult: ChatTurn;
  effectiveExecutePolicy: boolean;
  effectiveIntent: TaskIntent;
  submissionGeneration: number;
  turn: number;
  turnSpan: Span;
}): AsyncGenerator<ChatEvent, "continue" | "done", undefined> {
  const {
    host,
    answer,
    turnResult,
    effectiveExecutePolicy,
    effectiveIntent,
    submissionGeneration,
    turn,
  } = input;
  let turnSpan: Span | null = input.turnSpan;
  // Project completion recovery cannot acquire authority or evidence for a
  // conversation. Settle the real admission boundary without further inference.
  if (host.options.executionScope?.kind === 'conversation') {
    endSpan(turnSpan, SpanStatusCode.OK);
    if (!host.isSubmissionCurrent(submissionGeneration)) return 'done';
    if (host.options.operation === 'CHANGE') {
      host.conversation.push({ role: 'assistant', content: PROJECT_REQUIRED_MESSAGE });
      yield host.streamDone(PROJECT_REQUIRED_MESSAGE, { blockedReport: conversationScopeRequiredReport() });
    } else {
      host.conversation.push({ role: 'assistant', content: answer });
      yield host.streamDone(answer);
    }
    return 'done';
  }
  const requiredOperation = requiredLocalExecutionBlock(host.toolCallLog, { final: true });
  if (requiredOperation) {
    endSpan(turnSpan, SpanStatusCode.OK);
    if (!host.isSubmissionCurrent(submissionGeneration)) return 'done';
    host.conversation.push({ role: 'assistant', content: requiredOperation.answer });
    yield host.streamDone(requiredOperation.answer, { blockedReport: requiredOperation.blockedReport });
    return 'done';
  }
  if (effectiveExecutePolicy) {
    const attempted = input.recovery.criterionCommands ??= new Set<string>();
    const missing = (host.missingCriterionVerifierCommands?.() ?? []).filter(command => !attempted.has(command));
    if (missing.length) {
      for (const command of missing) attempted.add(command);
      recordChatHarnessFeedback(host,
        'The completion check lacks current evidence for these exact accepted commands: ' +
        missing.map(command => JSON.stringify(command)).join(', ') +
        '. If execution is permitted, request the matching tool call. Preserve all restrictions; if it cannot run, report the specific blocker and leave the result unverified.');
      host.gateStrikes = Math.max(1, host.gateStrikes);
      endSpan(turnSpan, SpanStatusCode.OK);
      return 'continue';
    }
  }
  // Execution gate: buffer streaming answer until gate check passes
  host.gatePolicy = syncEffectiveGatePolicyAtCompletion({
    taskClass: host.taskClass,
    task: host.options.task,
    requiredVerifierCommands: host.getResolvedRequiredVerifiers(),
    toolCallLog: host.toolCallLog,
    ...(host.options.executionPolicy?.profile === 'host_native' ? { hostNativeVerification: true } : {}),
  });
  const gateResult = host.evaluateCompletionGate(
    turnResult,
    effectiveIntent,
  );
  const hardGate = isBabelHeadlessEnv() || !process.stdout.isTTY;

  const resolveVerification = () => resolveCompletionVerificationContext({
    taskClass: host.taskClass,
    task: host.options.task,
    requiredVerifierCommands: host.getResolvedRequiredVerifiers(),
    ...(host.options.executionPolicy?.profile === 'host_native' ? { hostNativeVerification: true } : {}),
    toolCallLog: host.toolCallLog,
  });
  const verification = resolveVerification()
  const deliveryPaths = (context: typeof verification, retryPostImages: ReadonlyMap<string, string> | null) => host.options.projectRoot ? unverifiedFileDeliveryPaths({
    projectRoot: host.options.projectRoot,
    taskClass: host.taskClass,
    verification: context,
    retryPostImages,
    shellUnavailable: shellBlockedByIsolation(host.isolationBrokerFlags()),
    allowAfterExhaustion: host.gateStrikes >= MAX_COMPLETION_RECOVERY_RETRIES,
    verifierEvidencePresent: Boolean(host.lastVerifierReceipt || host.executedVerifierLedger.length),
    verifierTampered: host.verifierTampered,
    toolCallLog: host.toolCallLog,
  }) : null;
  const fileOnly = () => effectiveExecutePolicy && !host._hadToolCallsThisTurn ? fileRecoveryPostImages(host, input.runtime) : null
  // The first rejection leaves a turn for a check. Any tool turn breaks
  // adjacency, and ordinary exhaustion keeps its existing delivery rules.
  const retryFeedback = gateResult === 'reject' && input.recovery.fileGapTurn === turn - 1 &&
    host.gateStrikes < MAX_COMPLETION_RECOVERY_RETRIES ? host.buildGateFeedback() : undefined
  const readbackRetry = retryFeedback?.noVerifierReceipts ? fileOnly() : null
  const retainedPaths = gateResult === 'reject' ? deliveryPaths(verification, readbackRetry) : null
  if (gateResult === "reject" && !retainedPaths) {
    host.gatePolicy = verification.effectiveGatePolicy;
    const plan = planCompletionGateReject({
      hasWrites: host.hasTaskMutationForCompletion(),
      hasInspectedNoChange: hasInspectedNoChangeEvidence(host.toolCallLog),
      policy: verification.effectiveGatePolicy,
      hardGate,
      hadToolCallsThisTurn: host._hadToolCallsThisTurn,
      gateStrikes: host.gateStrikes,
      maxGateStrikes: MAX_COMPLETION_RECOVERY_RETRIES,
      mandatoryVerifierContract: verification.mandatoryVerifierContract,
    });
    const feedback = (plan.kind === 'reject_continue' && plan.useGreenMessage) ||
      (plan.kind === 'blocked' && !plan.missingInspection) ? retryFeedback ?? host.buildGateFeedback() : undefined
    if (feedback?.testCountUnproven && !host.verifierTampered && !host.verifierInputsUnfrozen) {
      // Give the provider the actual gap once. Another final answer on the
      // immediately following turn cannot supply a new test result. Any tool
      // turn breaks the sequence and keeps normal recovery available.
      if (plan.kind === 'blocked' || input.recovery.countGapTurn === turn - 1) {
        turnSpan.setAttribute('babel.chat.gate_blocked', 'true')
        endSpan(turnSpan, SpanStatusCode.OK)
        if (!host.isSubmissionCurrent(submissionGeneration)) return 'done'
        const observation = [TEST_COUNT_OBSERVATION, feedback.separateResult].filter(Boolean).join(' ')
        const reason = observation + ' The patch remains unverified.'
        yield host.streamDone(reason + ' ' + TEST_COUNT_ACTION, { blockedReport: {
          schema_version: 1, status: 'BLOCKED', reason_code: 'recovery_exhausted', cause_class: 'harness',
          reason, missing: TEST_COUNT_ACTION,
          checked: [{ action: 'completion_gate', target: 'test_results', finding: observation }],
        } })
        return 'done'
      }
      input.recovery.countGapTurn = turn
    }
    if (plan.kind === "blocked") {
      turnSpan.setAttribute("babel.chat.gate_blocked", "true");
      endSpan(turnSpan, SpanStatusCode.OK);
      turnSpan = null;
      if (!host.isSubmissionCurrent(submissionGeneration)) return "done";
      yield host.streamDone(`BLOCKED: ${plan.reason}`, {
        blockedReport: plan.missingInspection
          ? buildCompletionEvidenceBlockedReport(plan.reason)
          : host.buildVerifierBlockedReport(plan.reason),
        ...(host.verifierTampered
          ? { verifierTampered: true as const }
          : {}),
      });
      return "done";
    }
    if (plan.kind === "reject_continue") {
      const fileGap = feedback?.noVerifierReceipts && fileOnly()
      if (fileGap) input.recovery.fileGapTurn = turn
      host.gateStrikes = plan.gateStrikesAfter;
      // Ordinary Chat can report the settled effects at exhaustion. Never
      // resurrect a rejected proposal as that report.
      if (turnResult.type === "completion" && !input.runtime.modelLedAuto) {
        captureGateRejectedCompletionAttempt(host, answer, submissionGeneration);
      }

      // W3 Phase 3 Progress and Recovery Controller
      const pcResult = host.progressController.scoreTurn(
        [],
        true,
        host.gateStrikes,
      );
      recordProgressRecovery(
        host.parity.sessionEvents,
        String(host.parity.turnId ?? host._turnIndex),
        {
          intervention: pcResult.intervention,
          score: pcResult.score,
          signals: ["text_only_turn", "gate_rejection"],
          reason: "completion_gate_rejection",
        },
      );
      if (pcResult.transitioned) {
        yield {
          type: "progress_recovery",
          intervention: pcResult.intervention,
          source: "progress_controller",
          score: pcResult.score,
          message: `Gate strike threshold escalated to ${pcResult.intervention}`,
        };
        if (!host.isSubmissionCurrent(submissionGeneration)) return "done";
      }

      recordChatHarnessFeedback(
        host,
        [fileGap ? FILE_CHECK_FEEDBACK : feedback?.message ?? host.buildRejectionMessage(),
          input.deliveryGap, input.deliveryGap && deliveryRecovery].filter(Boolean).join(' '),
      );
      turnSpan.setAttribute(
        "babel.chat.gate_strike",
        host.gateStrikes,
      );
      endSpan(turnSpan, SpanStatusCode.OK);
      turnSpan = null;
      return "continue";
    }
    host.gateStrikes = plan.gateStrikesAfter;
  }

  // Idea 14: asymmetric diff critic before complete (streaming path)
  const streamCritic = await host.runAsymmetricDiffCritic(
    answer,
    {
      onThought: (_t) => {
        /* thought emitted via yield below when we can */
      },
    },
    effectiveIntent,
  );
  // R0-8: the diff critic is a suspension point; a superseded generator
  // must not install critic receipts, strikes or repair budgets on the
  // task that now owns the engine.
  if (!host.isSubmissionCurrent(submissionGeneration)) return "done";
  if (host.lastCriticReceipt && host.lastCriticReceipt.skippedReason !== 'non_execute') {
    yield {
      type: "thought",
      text: `[Diff critic: ${host.lastCriticReceipt.verdict}]`,
    };
    if (!host.isSubmissionCurrent(submissionGeneration)) return "done";
  }
  if (streamCritic === "reject") {
    turnSpan.setAttribute(
      "babel.chat.critic_strike",
      host.criticStrikes,
    );
    // Shrink remaining cost to a repair window (do not burn full session max).
    host.applyCriticRepairCostBudget();
    // Inject critic feedback so the model knows WHY and can fix it.
    const receipt = host.lastCriticReceipt;
    if (receipt?.reasons?.length) {
      const reasons = receipt.reasons
        .map((r, i) => `${i + 1}. ${r}`)
        .join("\n");
      recordChatHarnessFeedback(
        host,
        [
          "## Diff critic rejected your patch",
          "",
          reasons,
          "",
          "Fix these issues before trying to complete again.",
          "If the critic says you modified the wrong method or API,",
          "re-read the issue to identify the CORRECT symbol to fix.",
          host.criticRepairCostCapUsd != null
            ? `\nCost repair window active — finish the fix soon (cap $${host.criticRepairCostCapUsd.toFixed(2)}).`
            : "",
        ]
          .filter(Boolean)
          .join("\n"),
      );
    }
    endSpan(turnSpan, SpanStatusCode.OK);
    turnSpan = null;
    return "continue";
  }
  if (streamCritic === "block") {
    const report = host.buildCriticBlockedReport(
      host.lastCriticReceipt ?? {
        verdict: "reject",
        reasons: ["critic hard-block"],
        confidence: 1,
      },
    );
    const blockedAnswer = host.buildCriticBlockedAnswer(report);
    host.conversation.push({
      role: "assistant",
      content: blockedAnswer,
    });
    turnSpan.setAttribute(
      "babel.chat.critic_strike",
      host.criticStrikes,
    );
    turnSpan.setAttribute("babel.chat.critic_hard_block", "true");
    endSpan(turnSpan, SpanStatusCode.OK);
    turnSpan = null;
    if (!host.isSubmissionCurrent(submissionGeneration)) return "done";
    yield host.streamDone(blockedAnswer, {
      blockedReport: report,
      ...(host.lastCriticReceipt
        ? { criticReceipt: host.lastCriticReceipt }
        : {}),
      ...(host.verifierTampered
        ? { verifierTampered: true as const }
        : {}),
    });
    return "done";
  }

  // A critic or its progress event can suspend the owner after the first
  // assessment. Revalidate mutable observations without another model call.
  const stop = host.runControl?.stop()
  if (stop || host._cancelled || host.abortController.signal.aborted) {
    endSpan(turnSpan, SpanStatusCode.OK)
    yield stop ? host.streamStopped(stop) : host.streamCancelled()
    return 'done'
  }
  // At recovery exhaustion retain only host facts for an unresolved gap.
  // No provider claim about a stale or different output can survive.
  const partial = retainedPaths && input.deliveryGap
  const correction = partial ? null : input.recheckEvidence()
  if (correction) {
    endSpan(turnSpan, SpanStatusCode.ERROR)
    return yield* settleResponseCorrection(host, correction, submissionGeneration)
  }
  if (retainedPaths) {
    // The critic is a suspension point. Do not retain stale mutation/readback metadata.
    const current = resolveVerification()
    const currentImages = readbackRetry && host.buildGateFeedback().noVerifierReceipts ? fileOnly() : null
    const currentPaths = readbackRetry && !currentImages ? null : deliveryPaths(current, currentImages)
    if (!currentPaths) { endSpan(turnSpan, SpanStatusCode.OK); return 'continue'; }
    const delivery = formatPreservedUnverifiedTerminalAnswer({
      authorityReason: shellBlockedByIsolation(host.isolationBrokerFlags())
        ? 'UNVERIFIED: A file change was confirmed and the path was read afterward, but shell isolation is unavailable. Required authoritative verification was not performed; task fulfillment is not certified.'
        : `UNVERIFIED: ${describeUnverifiedVerifierStatus(host.toolCallLog)} The host confirmed the file change and read it back, but task fulfillment is not certified.`,
      retainedCandidate: partial ? 'The requested delivery is incomplete. ' + partial : answer,
      artifactRefs: currentPaths,
    });
    endSpan(turnSpan, SpanStatusCode.OK);
    if (!host.isSubmissionCurrent(submissionGeneration)) return 'done';
    host.conversation.push({ role: 'assistant', content: delivery });
    yield host.streamDone(delivery, { ...(host.lastCriticReceipt ? { criticReceipt: host.lastCriticReceipt } : {}) });
    return 'done';
  }

  // A critic can yield control while the workspace changes. Publish observed
  // delivery and its answer together after checking the same receipt again.
  const observedForeground = gateResult === 'allow_observed_foreground';
  if (observedForeground && host.evaluateCompletionGate(turnResult, effectiveIntent) === 'reject') {
    const reason = 'The requested foreground output no longer matches the settled process receipt. Inspect the current output before continuing.';
    endSpan(turnSpan, SpanStatusCode.OK);
    host.conversation.push({ role: 'assistant', content: reason });
    yield host.streamDone(reason, { blockedReport: host.buildVerifierBlockedReport(reason) });
    return 'done';
  }

  host.conversation.push({ role: "assistant", content: answer });
  turnSpan.setAttribute("babel.chat.turn", `${turn + 1}:completion`);
  if (host.lastCriticReceipt) {
    turnSpan.setAttribute(
      "babel.chat.critic_verdict",
      host.lastCriticReceipt.verdict,
    );
  }
  endSpan(turnSpan, SpanStatusCode.OK);
  turnSpan = null;
  if (!host.isSubmissionCurrent(submissionGeneration)) return "done";
  yield host.streamDone(answer, {
    ...(host.lastCriticReceipt
      ? { criticReceipt: host.lastCriticReceipt }
      : {}),
  });
  return "done";

}
