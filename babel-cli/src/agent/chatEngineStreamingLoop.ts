import { autoGuidance, splitBranchProposal } from './chatDeliveryEvidence.js'
import { publicationApprovalDecision, PUBLICATION_HOLD } from './chatPublicationApproval.js'
import { markTurn } from '../utils/turnDiagnostics.js';
import { prepareMissingLocalCheck } from './missing-local-check.js'
import { withHostCheck } from '../sandboxHostCheck.js'
import { streamReadOnlyTerminal } from './chatReadOnlyTerminal.js';
import type {
  ChatEvent,
  SubmitMessageOptions,
  TaskIntent,
} from "./chatEngineContracts.js";
import {
  retainNativeToolCall, attachNativeToolMetadata,
  isNativeControllerCompletion, NATIVE_CONTROLLER_PROTOCOL_CORRECTION,
} from "./chatEngineStreamingProtocol.js";
import {
  ensureRepositoryContext,
  prepareStreamingSubmission,
} from "./chatEngineStreamingPreparation.js";
import { finalizeStreamingTurnLimit } from "./chatEngineStreamingFinalizer.js";
import { recoverStreamingRequestAdmission } from './chatEngineRequestRecovery.js';
import { ProviderHttpError } from '../runners/providerHttpError.js';
import { settleStreamingCompletion, type CompletionRecovery } from "./chatEngineStreamingCompletion.js";
import { requiredLocalExecutionBlock } from './requestedLocalExecution.js';
import { normalizeChatAnswer } from './chatResponseContract.js';
import { recordChatHarnessFeedback } from "./chatHarnessFeedback.js";
import { withSessionRecoveryGuidance } from "./chatRecoveryGuidance.js";
import { retainInterruptedModelOutput } from "./chatInterruptedOutput.js";
import { writeFileSync } from "node:fs";
import { join } from 'node:path';
import { describeNativeToolRejection, nativeSchemaRepairFeedback } from './nativeToolRejection.js';
import { buildProgressTerminalStreamDoneExtra } from './chatEngineProgressTerminal.js'
import { isSocialTurn } from './chatEngineTaskIntent.js'
import {
  beginResponseEvidenceSession,
  inspectResponseEvidence,
  settleResponseCorrection,
} from './chatResponseEvidenceSettlement.js';
import type { ChatUsageScope } from './chatEngineProviderAccounting.js';

import { trace, SpanStatusCode, type Span } from "@opentelemetry/api";
import { endSpan } from "../telemetry/tracing.js";
import { globalCostTracker } from "../services/costTracker.js";
import { allowanceCostCapUsd } from "./chatEngineTaskAllowance.js";

import {
  extractToolEnvBlockedSignal,
} from "./implementorPolicy.js";

import { isRejectedProviderResponse, nativeStreamFailure, nativeTurnFromStream } from "./chatNativeTurn.js";
import { buildDecisionRequestDeferral, findDecisionRequest, streamDecisionRequestOutcomes } from './chatDecisionRequest.js';
import { handleMalformedDecisionProtocol } from './chatMalformedDecisionProtocol.js';

import {
  applyWorkingStateEvent,
  formatWorkingStateBlock,
  resetOneShotSnapshot,
  upsertWorkingStateMessage,
} from "./codingLoop/index.js";
import {
  parseTextToolTurn,
  isUnresolvedTextToolAttempt,
} from "./textToolParser.js";
import {
  chatActionToolName,
  chatActionTarget,
  type ChatToolAction,
  type ChatTurn,
} from "./chatToolDefinitions.js";
import {
  conversationHasUncommittedCompactionCandidate,
  stripUncommittedCompactionCandidates,
} from "./compactionCandidateGuard.js";
import {
  parityRecordToolBatch,
  paritySettleProposeTools,
  parityArbitrateCycle,
  finalizeParityCancel,
  checkpointParityEventLog,
  progressCycleContext,
} from "./chatEngineParityBridge.js";

import {
  recordPolicyIntervened,
  recordProgressRecovery,
  operationFingerprint,
} from "./sessionEvents.js";
import { projectDurableToolBatch } from "./toolExecutionIdentity.js";
import { captureSessionEventAppendFailure } from "./sessionEventDiagnostics.js";
import { createHash, randomUUID } from "node:crypto";
import {
  updateStallState,
} from "./stallDetector.js";
import type { ProgressSignal } from "./progressController.js";
import {
  hasAdmissibleVerifierProgress,
  progressSignalsFromReceipt,
  type ProgressReceipt,
} from "./progressReceipt.js";
import {
  classifyPhase,
} from "./chatPhaseNudge.js";
import { isConfirmedMutation, isConfirmedParentChildMutation } from "./mutationTools.js";

import { settleStreamingTokenExplosion } from "./chatEngineStreamingTokenLimit.js";
import {
  attachTerminalReason,
  resolveInvestigateHardCapObserveOnly,
} from "./chatZeroWritePolicy.js";
import { evaluateZeroWriteWithShadow } from "./policyShadow.js";
import {
  persistPolicyEventsJsonl,
  recordPolicyEvent,
  recordTurnToolObservability,
} from "./chatEngineObservability.js";
import { nativeToolUseToChatAction } from "./chatEngineSupport.js";
import { isReadOnlyChat } from "./chatReadOnly.js";
import { availableChatTools } from "./chatToolAvailability.js";
import {PROJECT_REQUIRED_MESSAGE,conversationProjectRequiredReport} from './chatToolScopeAdmission.js';

import type { ChatEngineStreamingLoopHost } from "./chatEngineContracts.js";
export type { ChatEngineStreamingLoopHost } from "./chatEngineContracts.js";

/** Default Chat publishes progress without forwarding provider thinking to transcript consumers. */
function displayProviderThought(profile: ChatEngineStreamingLoopHost['executionProfile'], text: string): string {
  return profile === 'chat' ? `Thinking… (${text.length} chars)` : text;
}

/** One same-route retry is allowed only for an empty transport reset. */
function isEmptyStreamTransportReset(message: string): boolean {
  return /connection reset|econnreset|socket hang up|network error/i.test(message);
}

class RetryableBlankStopError extends Error {
}

export class ChatEngineStreamingLoop {
  constructor(private readonly host: ChatEngineStreamingLoopHost) {}

  async *submitMessageStreamLoop(
    userInput: string,
    taskIntent?: TaskIntent,
    submitOpts?: SubmitMessageOptions,
    objective?: import('./chatEngineObjectiveAdmission.js').PreparedObjectiveSubmission,
  ): AsyncGenerator<ChatEvent, void, undefined> {
    const prepared = await prepareStreamingSubmission(
      this.host,
      userInput,
      taskIntent,
      submitOpts,
      objective,
    );
    if (prepared.halted) {
      if (prepared.haltEvent) yield prepared.haltEvent;
      return;
    }
    const {
      submissionGeneration,
      runtime,
      effectiveOperation,
      isReadOnlyInspection,
      resolvedIntent,
      effectiveExecutePolicy,
      effectiveIntent,
      modelName,
      providerName,
      maxTurns,
    } = prepared;
    const recovery: CompletionRecovery = {}
    if (runtime.modelLedAuto && !isSocialTurn(runtime)) recordChatHarnessFeedback(this.host,
      autoGuidance(runtime.taskText, effectiveOperation !== 'READ_ONLY'))
    if (runtime.outputStage && !runtime.presentationOnly) {
      const stage = runtime.outputStage
      recordChatHarnessFeedback(this.host, stage.released
        ? 'The user approved the remaining outputs. Finish the outstanding work within the original limits.'
        : 'Creating a workspace file delivers it. Only ' + stage.first +
          ' is in scope before sign-off. After reading it back, call request_user_decision. Do not stage other files.')
    }
    const missingCheck = prepareMissingLocalCheck(this.host, runtime, submissionGeneration)
    let allToolObservations = "";
    let _turnSpan: Span | null = null;
    let sameRouteTransportRetryUsed = false;
    // Bounded once-per-submission repair for an unrecognized text tool call.
    let textToolProtocolRepairUsed = false;
    const responseEvidenceRetry = beginResponseEvidenceSession(this.host, isSocialTurn(runtime));
    let nativeProtocolRepairUsed = false;
    try {
    for (let turn = 0; turn < maxTurns; turn++) {
      // R0-8: a superseded generator must stop before it executes another
      // turn, settles execution, or emits a terminal for the new owner.
      if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
      // Tier A: Track turn index for per-turn observability metadata
      this.host.observedAlternative = false
      this.host._turnIndex = turn;
      // Never leak native tool-call IDs from a prior turn/batch into a new cycle.
      this.host._streamNativeToolCallIds = [];
      this.host._activeToolBatchId = null;
      // R9: Reset per-turn tamper flag
      this.host.tamperedThisTurn = false;

      // R11: Snapshot API token count at turn start for per-round ceiling check
      this.host.apiTokenCountAtTurnStart = this.host.apiTokenCount;
      // R11: Reset per-turn tool-call flag for auto-continue refusal
      this.host._hadToolCallsThisTurn = false;

      // An edit invalidates the map mid-submission. Refresh before this turn's
      // provider request so a prompt rebuilt after the edit is not map-less.
      // A failed attempt stays best-effort until the next invalidation or submission.
      if (this.host.repoMapInvalidated) {
        await ensureRepositoryContext(this.host, submissionGeneration, runtime);
      }
      // R0-8: the repo-map await is a suspension point; re-check ownership.
      if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
      const winningStop = this.host.runControl?.owner.generation === submissionGeneration ? this.host.runControl.stop() : null;
      if (winningStop) { yield this.host.streamStopped(winningStop); return; }
      if (this.host._cancelled || this.host.abortController.signal.aborted) {
        // AC3: stream cancel path flushes disk (idempotent if cancel() already did)
        finalizeParityCancel(this.host.parity, this.host.engineRunDir);
        if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
        yield this.host.streamCancelled();
        return;
      }

      // Neither compaction nor the last-chance critic may consume a provider
      // call when the observation authority required by this turn is incomplete.
      if (this.host.p11ObservationCaptureIssues?.length) {
        yield this.host.streamFailed(
          "Could not prepare context: observation recovery is incomplete. Inspect the run evidence before retrying.",
          { code: 'context_preparation_failed', cause_class: 'harness', detail: 'observation_recovery_unavailable' },
        );
        return;
      }

      // Budget checks (P1): cost, wall-clock — honest receipts + last-chance critic
      if (this.host.terminatingLimiter === "child_exhaustion") {
        if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
        const kill = await this.host.handleBudgetKill(
          this.host.terminalLimiterReason ??
            "Inherited child allowance exhausted.",
          { onThought: () => {} },
          effectiveIntent,
          submissionGeneration,
        );
        if (!kill || !this.host.isSubmissionCurrent(submissionGeneration))
          return;
        yield this.host.streamDone(kill.answer, {
          ...(kill.blockedReport ? { blockedReport: kill.blockedReport } : {}),
          ...(kill.criticReceipt ? { criticReceipt: kill.criticReceipt } : {}),
          ...(kill.verifierTampered ? { verifierTampered: true as const } : {}),
        });
        return;
      }
      const budget = this.host.checkBudgets();
      if (!budget.ok) {
        if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
        const kill = await this.host.handleBudgetKill(
          budget.reason ?? "Budget limit exceeded.",
          { onThought: () => {} },
          effectiveIntent,
          submissionGeneration,
        );
        // AC3: every stream terminal goes through streamDone (buildResult already
        // finalized; streamDone finalize is idempotent on turn_ended).
        if (!kill || !this.host.isSubmissionCurrent(submissionGeneration))
          return;
        yield this.host.streamDone(kill.answer, {
          ...(kill.blockedReport ? { blockedReport: kill.blockedReport } : {}),
          ...(kill.criticReceipt ? { criticReceipt: kill.criticReceipt } : {}),
          ...(kill.verifierTampered ? { verifierTampered: true as const } : {}),
        });
        return;
      }
      this.host.consumeTaskTurn();

      resetOneShotSnapshot(this.host.logicalTurnToolPolicy);

      // ── OTel chat turn span ──
      const _tracer = trace.getTracer("babel-cli", "1.0.0");
      _turnSpan = _tracer.startSpan("babel.chat.turn");

      // Compact if needed; user-visible notice via stream event
      const compactionSpan =
        this.host.currentTurnTelemetry?.startCompactionSpan();
      const compactInfo = await this.host.compactIfNeeded(
        undefined,
        false,
        submissionGeneration,
      );
      compactionSpan?.end();
      // R0-8: compaction is a suspension point; a superseded generator must not
      // rewrite the new task's working state or conversation.
      if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
      if (compactInfo) {
        yield { type: "context_compacted", ...compactInfo };
        if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
      }

      // C1: Inject current todo list into conversation before LLM call
      this.host.updateTodoSystemMessage();
      if (!this.host.workingState.goal) {
        this.host.workingState = applyWorkingStateEvent(
          this.host.workingState,
          {
            type: "set_goal",
            goal: this.host.options.task.slice(0, 240),
          },
        );
      }
      const acceptanceContract = this.host.getTaskContract?.() ?? null;
      this.host.conversation = upsertWorkingStateMessage(
        this.host.conversation,
        this.host.workingState,
        acceptanceContract,
      );

      if (
        conversationHasUncommittedCompactionCandidate(this.host.conversation)
      ) {
        stripUncommittedCompactionCandidates(this.host.conversation);
        yield this.host.streamFailed(
          "An uncommitted compaction candidate cannot authorize provider dispatch.",
        );
        return;
      }

      const runner = this.host.resolveRoutedRunner();
      const useNativeTools = this.host.shouldUseNativeTools(runner);
      const requireNativeTools = useNativeTools && process.env['BABEL_TOOL_PROFILE'] === 'native';
      const useTextTools = !useNativeTools && this.host.shouldUseTextTools();
      const activeSystemPrompt = this.host.getOrBuildSystemPrompt(
        useNativeTools ? "native" : useTextTools ? "text" : "legacy",
      );
      const installed = this.host.conversation[0];
      if (installed?.role === "system" && installed.name !== "compaction_capsule") {
        installed.content = activeSystemPrompt;
      }
      const prompt = this.host.services.conversation.buildTurnPrompt({
        conversation: this.host.conversation,
        task: this.host.options.task,
        nativeTools: useNativeTools,
        textTools: useTextTools,
      });
      // WorkingState is mixed controller/model advisory context. Record the
      // exact revision before projecting provider messages so native warm and
      // cold requests share one durable source of model-visible truth.
      if (this.host.parity.turnId) {
        this.host.services.conversation.recordAssistantMessage(
          this.host.parity.eventLog,
          this.host.parity.turnId,
          formatWorkingStateBlock(this.host.workingState, acceptanceContract),
          {
            name: "working_state",
            provenance: "mixed",
            authoritative: false,
          },
        );
      }
      const hadInstalledP11Context =
        this.host.parity.contextCheckpoint !== undefined;
      const usageScope: ChatUsageScope = this.host.captureProviderUsageScope(submissionGeneration);
      const settleRetiredUsage = (usedRunner: typeof runner): void => {
        if (!("usageMetadata" in usageScope))
          Object.assign(usageScope, { usageMetadata: null });
        this.host.trackRunnerUsage(usedRunner, usageScope);
      };
      const requestMode = useNativeTools
        ? "native"
        : useTextTools
          ? "text"
          : "legacy";
      const toolProfile = useNativeTools
        ? "native-tools"
        : useTextTools
          ? "text-tools"
          : "legacy-tools";
      const modelRoute = `${providerName}:${modelName}`;
      // R1/T5 ordering invariant (task-5 brief): candidate compaction → durable
      // capsule commit (compactIfNeeded above) → validate/install the CURRENT
      // checkpoint → rebuild provider messages FROM THE INSTALLED AUTHORITY →
      // provider invocation. A durable capsule that the in-memory root does not
      // name (committed this turn, or by an earlier admission-recovery
      // iteration) makes the previous generation stale — rebuilding from it
      // would dispatch a superseded sequence (the routed Task-4 trace). The
      // candidate below is a side-effect-free prepare: it never installs and
      // never authorizes a dispatch by itself — it only roots the rebuild that
      // computes this turn's route identity. `installP11ContextCheckpoint`
      // remains the single authority swap, and the dispatched messages are
      // re-projected from the INSTALLED checkpoint below. If the install cannot
      // happen while authority is pending/promoted, dispatch is refused — a
      // stale root never authorizes a request.
      const pendingCapsuleAuthority = this.host.hasPendingCompactionAuthority();
      const turnCheckpointCandidate =
        useNativeTools && (pendingCapsuleAuthority || hadInstalledP11Context)
          ? this.host.prepareP11ContextCheckpointCandidate({
              tool_profile: toolProfile,
              model_route: modelRoute,
            })
          : null;
      const rebuildRoot =
        turnCheckpointCandidate?.status === "prepared"
          ? turnCheckpointCandidate.checkpoint
          : this.host.parity.contextCheckpoint;
      let providerMessages = useNativeTools
        ? withSessionRecoveryGuidance(this.host.services.conversation.rebuildProviderMessages(
            this.host.parity.eventLog,
            {
              systemPrompt: activeSystemPrompt,
               ...(rebuildRoot || this.host.parity.admissionStore
                 ? { installedContextCheckpoint: rebuildRoot ?? null }
                : {}),
            },
          ), this.host.parity.sessionEvents)
        : [];
      const preparedRoute = {
        compiled_request_identity: createHash("sha256")
          .update(
            JSON.stringify({
              mode: requestMode,
              prompt,
              systemPrompt: activeSystemPrompt,
              providerMessages,
            }),
          )
          .digest("hex"),
        tool_profile: toolProfile,
        model_route: modelRoute,
      } as const;
      const p11ContextInstalled =
        await this.host.installP11ContextCheckpoint(preparedRoute);
      // R0-8/R1: a superseded submission must not finalize the live turn as
      // failed nor dispatch a provider request for the new owner.
      if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
      if (
        !p11ContextInstalled &&
        (hadInstalledP11Context || pendingCapsuleAuthority || this.host.parity.admissionStore)
      ) {
        // Structured refusal diagnostic: surface WHY the install was blocked
        // (reason code + bounded details from the rejecting boundary) so a
        // captured run can be triaged without reproducing it live. Codes only
        // — never credentials or provider payloads.
        const block = this.host.p11InstallBlock;
        const blockSuffix = block
          ? ` (install block: ${block.code}${block.details.length > 0 ? `: ${block.details.join('; ')}` : ''})`
          : '';
        yield this.host.streamFailed(
          `Could not prepare context: admitted context authority or durable operational state is unavailable. Inspect the run evidence before retrying.${blockSuffix}`,
          { code: 'context_preparation_failed', cause_class: 'harness', ...(block ? { detail: block.code } : {}) },
        );
        return;
      }
      // Single authority: project the dispatched messages from the checkpoint
      // that is NOW installed (equal to the candidate-rooted array above by
      // construction — the reconstruction tripwire below verifies it).
      if (
        useNativeTools &&
        p11ContextInstalled &&
        this.host.parity.contextCheckpoint
      ) {
        providerMessages =
          withSessionRecoveryGuidance(this.host.services.conversation.rebuildProviderMessages(
            this.host.parity.eventLog,
            {
              systemPrompt: activeSystemPrompt,
              installedContextCheckpoint: this.host.parity.contextCheckpoint,
            },
          ), this.host.parity.sessionEvents);
      }
      if (
        useNativeTools &&
        providerMessages.some(
          (message) => message.name === "compaction_capsule",
        ) &&
        !this.host.parity.contextCheckpoint
      ) {
        yield this.host.streamFailed(
          "An uninstalled compaction capsule cannot authorize provider dispatch.",
        );
        return;
      }
      yield { type: "thinking" };
      if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
      // Compaction can itself consume a paid request after the turn-start
      // allowance check. Recheck cost and wall limits at the final dispatch
      // boundary without charging this already-admitted turn twice.
      const dispatchBudget = this.host.checkBudgets(true);
      if (!dispatchBudget.ok) {
        const kill = await this.host.handleBudgetKill(
          dispatchBudget.reason ?? "Budget limit exceeded.",
          { onThought: () => {} },
          effectiveIntent,
          submissionGeneration,
        );
        if (!kill || !this.host.isSubmissionCurrent(submissionGeneration))
          return;
        endSpan(_turnSpan, SpanStatusCode.OK);
        _turnSpan = null;
        yield this.host.streamDone(kill.answer, {
          ...(kill.blockedReport ? { blockedReport: kill.blockedReport } : {}),
          ...(kill.criticReceipt ? { criticReceipt: kill.criticReceipt } : {}),
          ...(kill.verifierTampered ? { verifierTampered: true as const } : {}),
        });
        return;
      }

      const providerToolMetadata = new Map<string, import('../runners/base.js').ProviderToolCall['providerMetadata']>();
      let turnResult: ChatTurn;
      let toolsAnnouncedInStream = false;

      // A host snapshot uses the same governed test_run action on either route.
      // Only native providers receive these schemas. Keep the text protocol unchanged.
      const needsToolPolicy = useNativeTools || (useTextTools && missingCheck !== undefined && this.host.gateStrikes === 1)
      const nextTools = needsToolPolicy ? this.host.nextTurnToolPolicy() : null
      const restrictTools = this.host.options.executionScope?.kind !== 'conversation' &&
        nextTools?.restrict && !isReadOnlyChat() && !isReadOnlyInspection
      const toolDefs = needsToolPolicy ? availableChatTools(
        restrictTools
          ? this.host.services.tools.buildRestrictedDefinitions(nextTools.mode === 'full' ? 'act_or_verify' : nextTools.mode)
          : this.host.services.tools.buildDefinitions(),
        {
          executionScope: this.host.options.executionScope,
          operation: effectiveOperation,
          requiredVerifiers: isReadOnlyInspection ? this.host.getResolvedRequiredVerifiers() : [],
          ...this.host.getForegroundToolPolicy(),
          hostFallbackAllowed: this.host.isolationBrokerFlags().hostFallbackAllowed,
        },
      ) : []
      const hostCheck = toolDefs.some(def => def.function.name === 'test_run') ? missingCheck?.() : undefined
      if (hostCheck) {
        this.host._streamNativeToolCallIds = [hostCheck.id]
        turnResult = { type: 'tool_calls', actions: [nativeToolUseToChatAction('test_run', {
          command: hostCheck.command, timeout_seconds: 30,
        })] }
      } else if (useTextTools) {
        // ── Text-tools path — simplified format for small local models ──────
        // Buffered: rawText may contain [TOOL:…] markers that parseTextToolTurn
        // strips, so the final answer is not guaranteed append-compatible with
        // the stream. The reconciled final answer is emitted at the terminal.
        const systemPrompt = this.host.getOrBuildSystemPrompt("text");
        let rawText = "";
        const providerStart = performance.now();
        try {
          for await (const chunk of runner.executeRawStream(
            prompt,
            systemPrompt,
            this.host.abortController.signal,
            this.host.providerRetryCallbacks({
              deliveryMode: "text",
              conversationState: prompt,
              systemPolicyPrompt: systemPrompt,
              executionStage: "chat",
              usageScope,
              isOwnerCurrent: () =>
                this.host.isSubmissionCurrent(submissionGeneration),
            }),
          )) {
            if (!this.host.isSubmissionCurrent(submissionGeneration)) {
              settleRetiredUsage(runner);
              return;
            }
            rawText += chunk;
            this.host.currentTurnTelemetry?.markFirstToken();
          }
          const providerEnd = performance.now();
          if (!this.host.isSubmissionCurrent(submissionGeneration)) {
            settleRetiredUsage(runner);
            return;
          }
          this.host.currentTurnTelemetry?.recordProviderSpan(
            Math.max(0, providerEnd - providerStart),
            providerStart,
            providerEnd,
          );
          this.host.trackRunnerUsage(runner, usageScope);
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
          turnResult = parseTextToolTurn(rawText);
        } catch (err: any) {
          if (!this.host.isSubmissionCurrent(submissionGeneration)) {
            settleRetiredUsage(runner);
            return;
          }
          retainInterruptedModelOutput(this.host, rawText);
          const providerEnd = performance.now();
          this.host.currentTurnTelemetry?.recordProviderSpan(
            Math.max(0, providerEnd - providerStart),
            providerStart,
            providerEnd,
          );
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
          if (err instanceof ProviderHttpError && err.rejectionDetail) {
            this.host.trackRunnerUsage(runner, usageScope);
            endSpan(_turnSpan, SpanStatusCode.ERROR); _turnSpan = null;
            yield this.host.streamFailed(err.message, { code: 'provider_failure', cause_class: 'provider', detail: err.rejectionDetail });
            return;
          }
          const admissionRecovery = yield* recoverStreamingRequestAdmission(
            this.host, err, submissionGeneration, () => {
              endSpan(_turnSpan, SpanStatusCode.ERROR);
              _turnSpan = null;
            });
          if (admissionRecovery === 'recovered') continue;
          if (admissionRecovery === 'stopped') return;
          endSpan(_turnSpan, SpanStatusCode.ERROR);
          _turnSpan = null;
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
          const cancelled = this.host.emitCancelledIfOperatorAbort(err);
          if (cancelled) {
            yield cancelled;
            return;
          }
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
          yield this.host.streamFailed(err?.message ?? String(err));
          return;
        }
      } else if (useNativeTools) {
        const nativeActions: ChatToolAction[] = [];
        const nativeToolCallIds: string[] = [];
        // Provider IDs are scoped to a response, while execution IDs survive
        // submissions and resume. Reuse wire IDs only when they are unused in
        // this session; canonicalization keeps assistant/results paired.
        const seenToolCallIds = new Set(this.host.parity.sessionEvents.events.flatMap(event =>
          'tool_call_id' in event && typeof event.tool_call_id === 'string' ? [event.tool_call_id] : []));
        const receivedToolCallIds = new Set<string>();
        let nativeProtocolInvalid = false;
        let nativeRejectionCode = 'unknown';
        const nativeRejectionState: {current: Record<string, unknown> | null} = {current:null};
        let nativeStreamExhausted = false;
        let nativeIdentityNormalized = false;
        const decodeNativeCall = (event: { id: string; name: string; input: Record<string, unknown> }): ChatToolAction | null => {
          try {
            if (typeof event.id !== "string" || event.id.trim().length === 0 || receivedToolCallIds.has(event.id)) {
              throw new Error("NATIVE_TOOL_CALL_ID_INVALID");
            }
            receivedToolCallIds.add(event.id);
            if (nativeProtocolInvalid) return null;
            const action = nativeToolUseToChatAction(event.name, event.input)
            if (runtime.modelLedAuto && action.type === 'request_user_decision') {
              // Native providers announce the target before batch settlement.
              action.question = splitBranchProposal(action.question).answer
            }
            return action
          } catch (error) {
            nativeProtocolInvalid = true;
            const issues = error && typeof error === 'object' && 'issues' in error
              ? (error as { issues: Array<{ code: string; path: PropertyKey[] }> }).issues
                .map(issue => ({ code: issue.code, path: issue.path.map(String) })) : [];
            nativeRejectionCode = issues.length ? 'arguments_schema_invalid' : 'call_identity_invalid';
            nativeRejectionState.current = describeNativeToolRejection({ turn: this.host._turnIndex,
                id: event.id, name: event.name, input: event.input,
                issues, reason: nativeRejectionCode });
            writeFileSync(join(this.host.engineRunDir, 'native-tool-rejection.json'), JSON.stringify(nativeRejectionState.current, null, 2));
            // Exhaust the same generator: its final usage and identity checks
            // may occur after tool_use/done. No rejected-batch action executes.
            return null;
          }
        };
        const settleUnexecutedNativeCalls = (): ChatEvent[] => nativeActions.map((action, index) => {
          const toolCallId = nativeToolCallIds[index]!;
          const tool = chatActionToolName(action);
          const target = chatActionTarget(action);
          const error = nativeProtocolInvalid ? "native_tool_protocol_invalid" : "provider_stream_failed";
          this.host.toolCallLog.push({ toolCallId, tool, target, index,
            error, exit_code: 1, effect_status: "not_applicable",
            detail: "Native batch rejected before executor dispatch; action was not executed." });
          return { type: "tool_failed", toolCallId, tool, target,
            error, exitCode: 1, effect_status: "not_applicable" };
        });
        let answerText = "";
        let nativeFinishReason: string | undefined;
        const canRepairNativeProtocol = (finishReason: string): boolean => {
          const owner = this.host.taskAllowance?.taskOwnerId;
          if (!owner) return false;
          const grantCap = this.host.taskAllowance
            ? allowanceCostCapUsd(this.host.taskAllowance.grant.costCap)
            : Infinity;
          if (Number.isFinite(grantCap)) {
            const metadata = usageScope.usageMetadata;
            if (metadata?.prompt_tokens == null || metadata.completion_tokens == null) return false;
            const costSummary = globalCostTracker.getTaskSummary(owner);
            if ((costSummary.estimateComplete ?? costSummary.costComplete) !== true) return false;
          }
          return nativeStreamExhausted && !nativeIdentityNormalized && !nativeProtocolRepairUsed &&
            nativeFinishReason === finishReason && !this.host.abortController.signal.aborted &&
            this.host.checkBudgets(true).ok;
        };
        const systemPrompt = this.host.getOrBuildSystemPrompt("native");

        this.host.assertNativeRequestMatchesDurable(
          providerMessages,
          systemPrompt,
          systemPrompt,
        );
        // R0-8/pr242: a consumer may resume an abandoned or cancelled iterator
        // after a yield; never dispatch a provider call for a generation that
        // was cancelled/superseded while the generator was suspended.
        if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
        if (this.host._cancelled || this.host.abortController.signal.aborted) {
          finalizeParityCancel(this.host.parity, this.host.engineRunDir);
          yield this.host.streamCancelled();
          return;
        }
        const providerStart = performance.now();
        this.host.markProviderDispatchStarted?.();
        try {
          for await (const event of runner.executeWithToolsStream(
            providerMessages,
            toolDefs,
            systemPrompt,
            this.host.abortController.signal,
            restrictTools ? "required" : "auto",
            this.host.providerRetryCallbacks({
              deliveryMode: "native",
              conversationState: providerMessages,
              systemPolicyPrompt: systemPrompt,
              userTaskPrompt: prompt,
              toolSchema: toolDefs,
              executionStage: "chat",
              usageScope,
              isOwnerCurrent: () =>
                this.host.isSubmissionCurrent(submissionGeneration),
            }),
          )) {
            if (!this.host.isSubmissionCurrent(submissionGeneration)) {
              settleRetiredUsage(runner);
              return;
            }
            switch (event.type) {
              case "text_delta":
                if (event.text.trim()) markTurn('firstTextDelta');
                this.host.currentTurnTelemetry?.markFirstToken();
                answerText += event.text;
                break;
              case "thought_delta":
                if (event.text.trim()) markTurn('firstReasoning');
                this.host.currentTurnTelemetry?.markFirstToken();
                yield { type: "thought", text: displayProviderThought(this.host.executionProfile, event.text) };
                break;
              case "tool_use": {
                if (event.idWasNormalized) nativeIdentityNormalized = true;
                const action = decodeNativeCall(event);
                if (!action) break;
                nativeActions.push(action);
                const toolCallId = retainNativeToolCall(event, {
                  turn, actionIndex: nativeActions.length - 1, seen: seenToolCallIds,
                  ids: nativeToolCallIds, metadata: providerToolMetadata,
                });
                toolsAnnouncedInStream = true;
                yield {
                  type: "tool_start",
                  toolCallId,
                  tool: event.name,
                  target: chatActionTarget(action),
                };
                break;
              }
              case "error":
                if (event.failure instanceof ProviderHttpError && event.failure.rejectionDetail) throw event.failure;
                if (event.retryableBlankStop) throw new RetryableBlankStopError(event.message);
                if (event.malformedToolArguments) {
                  const malformed = event.malformedToolArguments;
                  nativeProtocolInvalid = true;
                  nativeRejectionCode = 'arguments_schema_invalid';
                  nativeIdentityNormalized ||= malformed.idWasNormalized;
                  nativeFinishReason = malformed.finishReason;
                  nativeRejectionState.current = describeNativeToolRejection({
                    turn: this.host._turnIndex, id: malformed.callId, name: malformed.name,
                    input: {}, reason: nativeRejectionCode,
                    issues: [{code:'invalid_json', path:['arguments']}],
                  });
                  writeFileSync(join(this.host.engineRunDir, 'native-tool-rejection.json'), JSON.stringify(nativeRejectionState.current, null, 2));
                  break;
                }
                throw nativeStreamFailure(event);
              case "done":
                nativeFinishReason = event.finishReason;
                break;
            }
          }
          const providerEnd = performance.now();
          if (!this.host.isSubmissionCurrent(submissionGeneration)) {
            settleRetiredUsage(runner);
            return;
          }
          this.host.currentTurnTelemetry?.recordProviderSpan(
            Math.max(0, providerEnd - providerStart),
            providerStart,
            providerEnd,
          );
          this.host.trackRunnerUsage(runner, usageScope);
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
          nativeStreamExhausted = true;
          if (nativeRejectionState.current && nativeIdentityNormalized) {
            nativeRejectionState.current.provider_call_id_normalized = true;
            writeFileSync(join(this.host.engineRunDir, 'native-tool-rejection.json'), JSON.stringify(nativeRejectionState.current, null, 2));
          }
          if (nativeProtocolInvalid) throw new Error("NATIVE_TOOL_PROTOCOL_INVALID");
          if (nativeActions.length === 0 && isNativeControllerCompletion(answerText)) {
            writeFileSync(join(this.host.engineRunDir,'native-completion-rejection.json'),JSON.stringify({reason:'controller_state_in_answer',turn:this.host._turnIndex,finishReason:nativeFinishReason,sha256:createHash('sha256').update(answerText).digest('hex'),bytes:Buffer.byteLength(answerText)}));
            endSpan(_turnSpan, SpanStatusCode.ERROR); _turnSpan = null;
            const cancelled = this.host.emitCancelledIfOperatorAbort(new Error('NATIVE_TOOL_PROTOCOL_INVALID'));
            if (cancelled) { yield cancelled; return; }
            if (yield* settleStreamingTokenExplosion(this.host, effectiveIntent, submissionGeneration, _turnSpan, false)) return;
            if (receivedToolCallIds.size === 0 && canRepairNativeProtocol('stop')) {
              nativeProtocolRepairUsed = true;
              recordChatHarnessFeedback(this.host,NATIVE_CONTROLLER_PROTOCOL_CORRECTION);
              continue;
            }
            yield this.host.streamFailed(`NATIVE_TOOL_PROTOCOL_INVALID: internal controller completion; finish_reason=${nativeFinishReason ?? 'unknown'}.`);
            return;
          }
          this.host._streamNativeToolCallIds = nativeToolCallIds;
          turnResult = nativeTurnFromStream({
            answerText,
            actions: nativeActions,
            finishReason: nativeFinishReason,
          });
        } catch (err: any) {
          if (!this.host.isSubmissionCurrent(submissionGeneration)) {
            settleRetiredUsage(runner);
            return;
          }
          if (!isNativeControllerCompletion(answerText)) retainInterruptedModelOutput(this.host, answerText);
          const providerEnd = performance.now();
          this.host.currentTurnTelemetry?.recordProviderSpan(
            Math.max(0, providerEnd - providerStart),
            providerStart,
            providerEnd,
          );
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
          if (err instanceof ProviderHttpError && err.rejectionDetail) {
            if (nativeToolCallIds.length > 0) yield* settleUnexecutedNativeCalls();
            this.host.trackRunnerUsage(runner, usageScope);
            endSpan(_turnSpan, SpanStatusCode.ERROR); _turnSpan = null;
            yield this.host.streamFailed(err.message, { code: 'provider_failure', cause_class: 'provider', detail: err.rejectionDetail });
            return;
          }
          if (!nativeStreamExhausted && isRejectedProviderResponse(err)) this.host.trackRunnerUsage(runner, usageScope);
          if (nativeProtocolInvalid || nativeToolCallIds.length > 0) {
            yield* settleUnexecutedNativeCalls();
            endSpan(_turnSpan, SpanStatusCode.ERROR);
            _turnSpan = null;
            const cancelled = this.host.emitCancelledIfOperatorAbort(err);
            if (cancelled) { yield cancelled; return; }
            if (yield* settleStreamingTokenExplosion(this.host, effectiveIntent, submissionGeneration, _turnSpan, false)) return;
            if (nativeRejectionCode === 'arguments_schema_invalid' && nativeRejectionState.current && canRepairNativeProtocol('tool_calls')) {
              nativeProtocolRepairUsed = true;
              recordChatHarnessFeedback(this.host, nativeSchemaRepairFeedback(nativeRejectionState.current));
              continue;
            }
            yield this.host.streamFailed(nativeProtocolInvalid
              ? `NATIVE_TOOL_PROTOCOL_INVALID: ${nativeRejectionCode}; no action was dispatched. See native-tool-rejection.json.`
              : "Native stream failed after announcing tools; no action was dispatched.");
            return;
          }
          if (nativeProtocolRepairUsed || isNativeControllerCompletion(answerText)) {
            endSpan(_turnSpan, SpanStatusCode.ERROR); _turnSpan = null;
            const cancelled = this.host.emitCancelledIfOperatorAbort(err);
            yield cancelled ?? this.host.streamFailed(isNativeControllerCompletion(answerText) ? 'NATIVE_TOOL_PROTOCOL_INVALID: interrupted internal controller completion.' : err?.message ?? String(err));
            return;
          }
          const admissionRecovery = yield* recoverStreamingRequestAdmission(
            this.host, err, submissionGeneration, () => {
              endSpan(_turnSpan, SpanStatusCode.ERROR);
              _turnSpan = null;
            });
          if (admissionRecovery === 'recovered') continue;
          if (admissionRecovery === 'stopped') return;
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
          if (err instanceof RetryableBlankStopError) {
            this.host.trackRunnerUsage(runner, usageScope);
            endSpan(_turnSpan, SpanStatusCode.ERROR);
            _turnSpan = null;
            const cancelled = this.host.emitCancelledIfOperatorAbort(err);
            if (cancelled) { yield cancelled; return; }
            if (
              !sameRouteTransportRetryUsed &&
              answerText.trim().length === 0 &&
              nativeActions.length === 0 &&
              receivedToolCallIds.size === 0 &&
              !toolsAnnouncedInStream &&
              !this.host.abortController.signal.aborted &&
              this.host.checkBudgets(true).ok
            ) {
              sameRouteTransportRetryUsed = true;
              answerText = "";
              nativeFinishReason = undefined;
              nativeStreamExhausted = false;
              nativeIdentityNormalized = false;
              continue;
            }
            yield this.host.streamFailed(err.message);
            return;
          }
          // Retry the same runner once when the attempt produced no text and
          // no tool call. A different provider is not a substitute, and an
          // operator abort must not match this path.
          if (
            !sameRouteTransportRetryUsed &&
            answerText.length === 0 &&
            nativeActions.length === 0 &&
            !toolsAnnouncedInStream &&
            isEmptyStreamTransportReset(err?.message ?? String(err))
          ) {
            sameRouteTransportRetryUsed = true;
            endSpan(_turnSpan, SpanStatusCode.ERROR);
            _turnSpan = null;
            continue;
          }
          const fb = yield* this.host.resolveFallbackOrFail(
            err,
            turn,
            submissionGeneration,
          );
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
          if (!fb) {
            endSpan(_turnSpan, SpanStatusCode.ERROR);
            _turnSpan = null;
            return;
          }
          if (typeof fb.executeWithToolsStream !== "function") {
            endSpan(_turnSpan, SpanStatusCode.ERROR);
            _turnSpan = null;
            if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
            yield this.host.streamFailed(err.message);
            return;
          }
          nativeActions.length = 0;
          nativeToolCallIds.length = 0;
          seenToolCallIds.clear();
          receivedToolCallIds.clear();
          nativeIdentityNormalized = false;
          answerText = "";
          nativeFinishReason = undefined;
          this.host.assertNativeRequestMatchesDurable(
            providerMessages,
            systemPrompt,
            undefined,
          );
          const fbStart = performance.now();
          let fallbackUsageSettled = false;
          this.host.markProviderDispatchStarted?.();
          try {
            for await (const event of fb.executeWithToolsStream(
              providerMessages,
              toolDefs,
              undefined,
              this.host.abortController.signal,
              undefined,
              this.host.providerRetryCallbacks({
                deliveryMode: "native",
                conversationState: providerMessages,
                userTaskPrompt: prompt,
                toolSchema: toolDefs,
                executionStage: "chat",
                substitutionOrFallback: true,
                usageScope,
                isOwnerCurrent: () =>
                  this.host.isSubmissionCurrent(submissionGeneration),
              }),
            )) {
              if (!this.host.isSubmissionCurrent(submissionGeneration)) {
                settleRetiredUsage(fb);
                return;
              }
              switch (event.type) {
                case "text_delta":
                  if (event.text.trim()) markTurn('firstTextDelta');
                  this.host.currentTurnTelemetry?.markFirstToken();
                  answerText += event.text;
                  break;
                case "thought_delta":
                  if (event.text.trim()) markTurn('firstReasoning');
                  this.host.currentTurnTelemetry?.markFirstToken();
                  yield { type: "thought", text: displayProviderThought(this.host.executionProfile, event.text) };
                  break;
                case "tool_use": {
                    if (event.idWasNormalized) nativeIdentityNormalized = true;
                  const action = decodeNativeCall(event);
                  if (!action) break;
                  nativeActions.push(action);
                  const toolCallId = retainNativeToolCall(event, {
                  turn, actionIndex: nativeActions.length - 1, seen: seenToolCallIds,
                  ids: nativeToolCallIds, metadata: providerToolMetadata,
                });
                  toolsAnnouncedInStream = true;
                  yield {
                    type: "tool_start",
                    toolCallId,
                    tool: event.name,
                    target: chatActionTarget(action),
                  };
                  break;
                }
                case "error":
                  throw nativeStreamFailure(event);
                case "done":
                  nativeFinishReason = event.finishReason;
                  break;
              }
            }
            const fbEnd = performance.now();
            if (!this.host.isSubmissionCurrent(submissionGeneration)) {
              settleRetiredUsage(fb);
              return;
            }
            this.host.currentTurnTelemetry?.recordProviderSpan(
              Math.max(0, fbEnd - fbStart),
              fbStart,
              fbEnd,
            );
            this.host.trackRunnerUsage(fb, usageScope);
            fallbackUsageSettled = true;
            if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
            if (nativeProtocolInvalid) throw new Error("NATIVE_TOOL_PROTOCOL_INVALID");
            if (nativeActions.length === 0 && isNativeControllerCompletion(answerText)) throw new Error('NATIVE_TOOL_PROTOCOL_INVALID: internal controller completion from fallback.');
            this.host._streamNativeToolCallIds = nativeToolCallIds;
            turnResult = nativeTurnFromStream({
              answerText,
              actions: nativeActions,
              finishReason: nativeFinishReason,
            });
          } catch (fbErr: any) {
            if (!this.host.isSubmissionCurrent(submissionGeneration)) {
              settleRetiredUsage(fb);
              return;
            }
            if (!isNativeControllerCompletion(answerText)) retainInterruptedModelOutput(this.host, answerText);
            const fbEnd = performance.now();
            this.host.currentTurnTelemetry?.recordProviderSpan(
              Math.max(0, fbEnd - fbStart),
              fbStart,
              fbEnd,
            );
            const cancelled = this.host.emitCancelledIfOperatorAbort(fbErr);
            if (cancelled) {
              yield* settleUnexecutedNativeCalls();
              endSpan(_turnSpan, SpanStatusCode.ERROR); _turnSpan = null;
              yield cancelled; return;
            }
            if (fbErr instanceof ProviderHttpError && fbErr.rejectionDetail) {
              this.host.trackRunnerUsage(fb, usageScope);
              endSpan(_turnSpan, SpanStatusCode.ERROR); _turnSpan = null;
              yield this.host.streamFailed(fbErr.message, { code: 'provider_failure', cause_class: 'provider', detail: fbErr.rejectionDetail });
              return;
            }
            if (isRejectedProviderResponse(fbErr)) {
              if (!fallbackUsageSettled) this.host.trackRunnerUsage(fb, usageScope);
              if (nativeToolCallIds.length > 0) yield* settleUnexecutedNativeCalls();
              endSpan(_turnSpan, SpanStatusCode.ERROR); _turnSpan = null;
              yield this.host.streamFailed(fbErr.message);
              return;
            }
            if (nativeProtocolInvalid || nativeToolCallIds.length > 0) {
              yield* settleUnexecutedNativeCalls();
              endSpan(_turnSpan, SpanStatusCode.ERROR);
              _turnSpan = null;
              yield this.host.streamFailed(nativeProtocolInvalid
                ? "NATIVE_TOOL_PROTOCOL_INVALID: fallback contained invalid arguments or call identities; no action was dispatched."
                : "Native stream failed after announcing tools on fallback; no action was dispatched.");
              return;
            }
            if (isNativeControllerCompletion(answerText)) {
              endSpan(_turnSpan, SpanStatusCode.ERROR); _turnSpan = null;
              if (yield* settleStreamingTokenExplosion(this.host, effectiveIntent, submissionGeneration, _turnSpan, false)) return;
              yield this.host.streamFailed('NATIVE_TOOL_PROTOCOL_INVALID: internal controller completion from fallback.');
              return;
            }
            if (requireNativeTools) {
              this.host.trackRunnerUsage(fb, usageScope);
              endSpan(_turnSpan, SpanStatusCode.ERROR); _turnSpan = null;
              yield this.host.streamFailed('Native tool streaming failed on both routes. No tools were dispatched.', {
                code: 'provider_failure', cause_class: 'provider',
              });
              return;
            }
            // If tools still fail, degrade to raw-text (buffered — the lenient
            // parser may transform the final answer; not append-compatible).
            yield { type: "thought", text: "Retrying without tools…" };
            if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
            let rawText = "";
            const legacySystemPrompt = this.host.getOrBuildSystemPrompt("legacy");
            const legacyPrompt = this.host.services.conversation.buildTurnPrompt({
              conversation: this.host.conversation,
              task: this.host.options.task,
              nativeTools: false,
              textTools: false,
            });
            const rawFbStart = performance.now();
            try {
              for await (const chunk of fb.executeRawStream(
                legacyPrompt,
                legacySystemPrompt,
                this.host.abortController.signal,
                this.host.providerRetryCallbacks({
                  deliveryMode: "text",
                  conversationState: legacyPrompt,
                  systemPolicyPrompt: legacySystemPrompt,
                  executionStage: "chat",
                  substitutionOrFallback: true,
                  usageScope,
                  isOwnerCurrent: () =>
                    this.host.isSubmissionCurrent(submissionGeneration),
                }),
              )) {
                if (!this.host.isSubmissionCurrent(submissionGeneration)) {
                  settleRetiredUsage(fb);
                  return;
                }
                rawText += chunk;
                this.host.currentTurnTelemetry?.markFirstToken();
              }
              const rawFbEnd = performance.now();
              if (!this.host.isSubmissionCurrent(submissionGeneration)) {
                settleRetiredUsage(fb);
                return;
              }
              this.host.currentTurnTelemetry?.recordProviderSpan(
                Math.max(0, rawFbEnd - rawFbStart),
                rawFbStart,
                rawFbEnd,
              );
              this.host.trackRunnerUsage(fb, usageScope);
              if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
              turnResult = this.host.parseChatTurnLenient(rawText);
            } catch (rawErr: any) {
              if (!this.host.isSubmissionCurrent(submissionGeneration)) {
                settleRetiredUsage(fb);
                return;
              }
              retainInterruptedModelOutput(this.host, rawText);
              const rawFbEnd = performance.now();
              this.host.currentTurnTelemetry?.recordProviderSpan(
                Math.max(0, rawFbEnd - rawFbStart),
                rawFbStart,
                rawFbEnd,
              );
              endSpan(_turnSpan, SpanStatusCode.ERROR);
              _turnSpan = null;
              if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
              const cancelled = this.host.emitCancelledIfOperatorAbort(rawErr);
              if (cancelled) {
                yield cancelled;
                return;
              }
              if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
              yield this.host.streamFailed(rawErr?.message ?? String(rawErr));
              return;
            }
          }
        }
      } else {
        // ── Legacy prompt-based JSON path ─────────────────────────────────
        // Buffered: raw output is re-parsed (lenient JSON extraction), so the
        // parsed final answer is not append-compatible with the raw stream.
        let rawText = "";
        const legacyStart = performance.now();
        try {
          for await (const chunk of runner.executeRawStream(
            prompt,
            activeSystemPrompt,
            this.host.abortController.signal,
            this.host.providerRetryCallbacks({
              deliveryMode: "text",
              conversationState: prompt,
              executionStage: "chat",
              usageScope,
              isOwnerCurrent: () =>
                this.host.isSubmissionCurrent(submissionGeneration),
            }),
          )) {
            if (!this.host.isSubmissionCurrent(submissionGeneration)) {
              settleRetiredUsage(runner);
              return;
            }
            rawText += chunk;
            this.host.currentTurnTelemetry?.markFirstToken();
          }
          const legacyEnd = performance.now();
          if (!this.host.isSubmissionCurrent(submissionGeneration)) {
            settleRetiredUsage(runner);
            return;
          }
          this.host.currentTurnTelemetry?.recordProviderSpan(
            Math.max(0, legacyEnd - legacyStart),
            legacyStart,
            legacyEnd,
          );
          this.host.trackRunnerUsage(runner, usageScope);
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
        } catch (err: any) {
          if (!this.host.isSubmissionCurrent(submissionGeneration)) {
            settleRetiredUsage(runner);
            return;
          }
          retainInterruptedModelOutput(this.host, rawText);
          const legacyEnd = performance.now();
          this.host.currentTurnTelemetry?.recordProviderSpan(
            Math.max(0, legacyEnd - legacyStart),
            legacyStart,
            legacyEnd,
          );
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
          if (err instanceof ProviderHttpError && err.rejectionDetail) {
            this.host.trackRunnerUsage(runner, usageScope);
            endSpan(_turnSpan, SpanStatusCode.ERROR); _turnSpan = null;
            yield this.host.streamFailed(err.message, { code: 'provider_failure', cause_class: 'provider', detail: err.rejectionDetail });
            return;
          }
          const admissionRecovery = yield* recoverStreamingRequestAdmission(
            this.host, err, submissionGeneration, () => {
              endSpan(_turnSpan, SpanStatusCode.ERROR);
              _turnSpan = null;
            });
          if (admissionRecovery === 'recovered') continue;
          if (admissionRecovery === 'stopped') return;
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
          const fb = yield* this.host.resolveFallbackOrFail(
            err,
            turn,
            submissionGeneration,
          );
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
          if (!fb) {
            endSpan(_turnSpan, SpanStatusCode.ERROR);
            _turnSpan = null;
            return;
          }
          rawText = "";
          try {
            for await (const chunk of fb.executeRawStream(
              prompt,
              activeSystemPrompt,
              this.host.abortController.signal,
              this.host.providerRetryCallbacks({
                deliveryMode: "text",
                conversationState: prompt,
                systemPolicyPrompt: activeSystemPrompt,
                executionStage: "chat",
                substitutionOrFallback: true,
                usageScope,
                isOwnerCurrent: () =>
                  this.host.isSubmissionCurrent(submissionGeneration),
              }),
            )) {
              if (!this.host.isSubmissionCurrent(submissionGeneration)) {
                settleRetiredUsage(fb);
                return;
              }
              rawText += chunk;
              this.host.currentTurnTelemetry?.markFirstToken();
            }
            this.host.trackRunnerUsage(fb, usageScope);
            if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
          } catch (fbErr: any) {
            if (!this.host.isSubmissionCurrent(submissionGeneration)) {
              settleRetiredUsage(fb);
              return;
            }
            retainInterruptedModelOutput(this.host, rawText);
            endSpan(_turnSpan, SpanStatusCode.ERROR);
            _turnSpan = null;
            if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
            const cancelled = this.host.emitCancelledIfOperatorAbort(fbErr);
            if (cancelled) {
              yield cancelled;
              return;
            }
            if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
            yield this.host.streamFailed(fbErr?.message ?? String(fbErr));
            return;
          }
        }

        turnResult = this.host.parseChatTurnLenient(rawText);
      }

      if (yield* settleStreamingTokenExplosion(this.host, effectiveIntent, submissionGeneration, _turnSpan)) return;

      if (runtime.modelLedAuto && turnResult.type === 'completion' && turnResult.answer.trimStart().startsWith(PUBLICATION_HOLD)) {
        endSpan(_turnSpan, SpanStatusCode.OK)
        _turnSpan = null
        const { answer, context } = publicationApprovalDecision()
        this.host.conversation.push({ role: 'assistant', content: answer })
        yield this.host.streamDone(answer, { needsHumanDecision: true, decisionContext: context })
        return
      }

      if (turnResult.type === "tool_calls" && turnResult.actions.length > 0) {
        const decisionRequest = findDecisionRequest(turnResult.actions);
        if (decisionRequest) {
          // A decision request is a control signal, never an executable tool.
          // Reject the whole co-emitted batch before any sibling action can
          // run; prior-turn edits remain visible but cannot be certified here.
          if (runtime.modelLedAuto) {
            // Strip private proposals before recording the action target,
            // durable decision, conversation or public event.
            const visible = (text: string) => splitBranchProposal(text).answer
            decisionRequest.question = visible(decisionRequest.question)
            decisionRequest.options = decisionRequest.options.map(visible)
            decisionRequest.impact = visible(decisionRequest.impact)
          }
          const stage = runtime.outputStage
          if (stage && !stage.released && stage.pending.length && this.host.hasAnyWrites()) {
            // Expose an exact user-selectable release, never infer it from a
            // model-supplied choice. Keep other decisions and their impact.
            const approve = 'I approve the remaining files.'
            if (decisionRequest.options.length < 6 && !decisionRequest.options.includes(approve)) {
              decisionRequest.options.push(approve)
              decisionRequest.impact += ' This approval covers only ' + stage.pending.join(', ') + '.'
            }
          }
          const deferral = buildDecisionRequestDeferral({
            request: decisionRequest,
            actions: turnResult.actions,
            callIds: this.host._streamNativeToolCallIds,
            turn,
          });
          endSpan(_turnSpan, SpanStatusCode.OK); _turnSpan = null;
          yield* streamDecisionRequestOutcomes({
            outcomes: deferral.outcomes,
            isSubmissionCurrent: () => this.host.isSubmissionCurrent(submissionGeneration),
            recordCall: entry => this.host.toolCallLog.push(entry),
          });
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
          this.host.conversation.push({ role: 'assistant', content: deferral.answer });
          yield this.host.streamDone(deferral.answer, { needsHumanDecision: true, decisionContext: {
            question: decisionRequest.question, options: decisionRequest.options, impact: decisionRequest.impact,
          } });
          return;
        }
        if (turnResult.thinking) {
          yield { type: "thought", text: turnResult.thinking };
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
        }

        // R7: After force_status intervention (level ≥ 3), check if the model
        // declared BLOCKED in its thinking text while still issuing tool calls.
        if (
          turnResult.thinking &&
          this.host.stallState.interventionLevel >= 3
        ) {
          const thinkingBlocked = this.host.detectAndBuildBlockedReport(
            turnResult.thinking,
          );
          if (thinkingBlocked) {
            this.host.conversation.push({
              role: "assistant",
              content: turnResult.thinking,
            });
            _turnSpan?.setAttribute("babel.chat.blocked", "true");
            endSpan(_turnSpan, SpanStatusCode.OK);
            _turnSpan = null;
            if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
            yield this.host.streamDone(turnResult.thinking, {
              blockedReport: thinkingBlocked,
            });
            return;
          }
        }

        // R0-8: a superseded generator must not reserve the new task's
        // tool-call identity or propose its tools.
        if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
        const currentResponseTurnId = this.host.parity.turnId;
        // Capture toolCallLog start index BEFORE execution so the
        // per-turn slice is correct even as the log grows across turns.
        this.host._turnToolCallLogStart = this.host.toolCallLog.length;
        this.host._activeToolBatchId = `batch_${randomUUID()}`;

        // W2.2 settle: assign stable call ids, persist tool_proposed+tool_started
        // to session-events.jsonl BEFORE any side effects (kill/resume safety).
        const settleCallIds = turnResult.actions.map((_, idx) => {
          if (this.host._streamNativeToolCallIds[idx])
            return this.host._streamNativeToolCallIds[idx]!;
          return `tool_call_${this.host._activeToolBatchId}_${idx}`;
        });
        if (
          this.host._streamNativeToolCallIds.length === 0 &&
          turnResult.actions.length > 0
        ) {
          this.host._streamNativeToolCallIds = settleCallIds;
        }
        if (!toolsAnnouncedInStream) {
          for (const [idx, action] of turnResult.actions.entries()) {
            yield {
              type: "tool_start",
              toolCallId: settleCallIds[idx]!,
              tool: chatActionToolName(action),
              target: chatActionTarget(action),
            };
            if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
          }
        }
        if (turnResult.actions.length > 0) {
          if (hostCheck && currentResponseTurnId) {
            recordPolicyIntervened(this.host.parity.sessionEvents, currentResponseTurnId, {
              source: 'completion_gate', action: 'host_check_snapshot', detail: hostCheck.id,
            })
          }
          paritySettleProposeTools(
            this.host.parity,
            turnResult.actions.map((action, idx) => ({
              id: settleCallIds[idx]!,
              name: chatActionToolName(action),
              argsDigest: operationFingerprint(
                chatActionToolName(action),
                action,
              ),
              action_index: idx,
              batch_id: this.host._activeToolBatchId!,
              target_summary: chatActionTarget(action),
            })),
            this.host.engineRunDir,
          );
        }

        if (this.host.parity.sessionPersistenceBoundaryFailed) {
          endSpan(_turnSpan, SpanStatusCode.ERROR);
          _turnSpan = null;
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
          yield this.host.streamFailed(
            "session event persistence failed before tool dispatch could be durably recorded",
          );
          return;
        }

        const subAgentEvents: ChatEvent[] = [];

        let observations = "";
        let observationList: string[] = [];
        let executedStop: import('../runtime/run-control.js').StopRequest | undefined;
        try {
          const actions = turnResult.actions
          const executed = await withHostCheck(hostCheck, () => this.host.executeActions(
            actions,
            {
              onToolStart: (_tool, _target) => {
                this.host._hadToolCallsThisTurn = true;
                return 0;
              },
              onToolComplete: (id, detail) => {
                // handled below via toolCallLog
              },
              onSubAgentStart: (info) => {
                subAgentEvents.push({
                  type: "sub_agent_start",
                  id: info.id,
                  label: info.label,
                });
              },
              onSubAgentComplete: (info) => {
                subAgentEvents.push({
                  type: "sub_agent_complete",
                  id: info.id,
                  summary: info.summary,
                });
              },
              onSubAgentFailed: (info) => {
                subAgentEvents.push({
                  type: "sub_agent_failed",
                  id: info.id,
                  error: info.error,
                });
              },
              onFileChanged: (path, additions, deletions, content) => {
                subAgentEvents.push({
                  type: "file_changed",
                  path,
                  additions,
                  deletions,
                  ...(content ? { content } : {}),
                });
              },
            },
            submissionGeneration,
          ));
          observations = executed.observations;
          observationList = executed.observationList;
          executedStop = executed.stopRequest;
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          if (
            message === "SESSION_EVENT_PERSISTENCE_BOUNDARY_FAILED" ||
            this.host.parity.sessionPersistenceBoundaryFailed
          ) {
            endSpan(_turnSpan, SpanStatusCode.ERROR);
            _turnSpan = null;
            if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
            yield this.host.streamFailed(
              "session event persistence failed before tool dispatch could be durably recorded",
            );
            return;
          }
          throw err;
        }

        // R0-8: tools are a suspension point. If the submission was superseded
        // while they ran, stop before mutating the new owner's state or
        // emitting a terminal on its behalf.
        if (!this.host.isSubmissionCurrent(submissionGeneration)) return;

        // Repetition loop detection: record each executed action and check for loops
        for (const action of turnResult.actions) {
          const tool = chatActionToolName(action);
          const target = chatActionTarget(action);
          this.host.repetitionDetector.record({
            type: tool,
            fingerprint: `${tool}:${target}`,
          });
        }
        const streamLoopResult = this.host.repetitionDetector.detect();
        if (streamLoopResult.loop) {
          // Target repetition is diagnostic, not proof that new evidence stopped.
          // The receipt-backed arbiter below owns model-visible recovery advice.
          recordPolicyEvent(this.host.policyEventLog, this.host._turnIndex,
            "progress_policy", `repetition_observed: ${streamLoopResult.message ?? "Repeated tool targets"}`);
          this.host.repetitionDetector.reset();
        }

        recordTurnToolObservability(this.host.obsHandles());

        allToolObservations += observations;
        if (hostCheck) {
          recordChatHarnessFeedback(this.host, `Host check on a private snapshot of current inputs (${hostCheck.command}):\n${observations}`)
        } else {
          this.host.conversation.push({
            role: "assistant",
            content: turnResult.thinking ?? "Using tools…",
            name: "tool_calls",
          });
          // Text-tools models need plain text [OK]/[RESULT] results instead of role:tool
          if (useTextTools) {
            this.host.conversation.push({
              role: "user",
              content: this.host.buildTextToolResults(
                this.host._turnToolCallLogStart,
                observationList,
              ),
            });
          } else {
            this.host.conversation.push({ role: "tool", content: observations });
          }
        }

        let providerToolCallIds: string[] | undefined;
        if (useNativeTools && turnResult.type === "tool_calls") {
          providerToolCallIds = turnResult.actions.map((_, idx) => {
            if (
              this.host._streamNativeToolCallIds.length ===
              turnResult.actions.length
            ) {
              return this.host._streamNativeToolCallIds[idx]!;
            }
            return settleCallIds[idx]!;
          });
        }

        const settledEvents: ChatEvent[] = [];
        // Yield tool complete events (slice from this turn's start, sorted by
        // original action index so tool_complete order matches tool_start order
        // even when read tools complete concurrently in a different order).
        for (const tc of this.host.toolCallLog
          .slice(this.host._turnToolCallLogStart)
          .sort((a, b) => a.index - b.index)) {
          const toolCallId = settleCallIds[tc.index];
          if (!toolCallId) {
            endSpan(_turnSpan, SpanStatusCode.ERROR);
            _turnSpan = null;
            yield this.host.streamFailed("Settled tool has no matching action identity.");
            return;
          }
          tc.toolCallId = toolCallId;
          settledEvents.push({
            type:
              tc.error || (tc.exit_code !== undefined && tc.exit_code !== 0)
                ? "tool_failed"
                : "tool_complete",
            toolCallId: tc.toolCallId,
            tool: tc.tool,
            target: tc.target,
            ...(tc.detail ? { detail: tc.detail } : {}),
            ...(tc.error ? { error: tc.error } : {}),
            ...(tc.exit_code !== undefined ? { exitCode: tc.exit_code } : {}),
            ...(tc.effect_scope !== undefined ? { effect_scope: tc.effect_scope } : {}),
            ...(tc.effect_status !== undefined
              ? { effect_status: tc.effect_status }
              : {}),
            ...(tc.mutation_paths !== undefined
              ? { mutation_paths: [...tc.mutation_paths] }
              : {}),
          });
        }

        // Record progress + durable tool results (contentHash for re-read fidelity).
        // Identity is the original action index, never completion-order slice position.
        const turnSlice = this.host.toolCallLog.slice(
          this.host._turnToolCallLogStart,
        );
        const projected = projectDurableToolBatch({
          turnSlice,
          observationsByActionIndex: observationList,
          ...(turnResult.type === "tool_calls"
            ? { actions: turnResult.actions as Array<Record<string, unknown>> }
            : {}),
          turn,
          batchId:
            this.host._activeToolBatchId ??
            `batch_${turn}_${this.host._turnToolCallLogStart}`,
          ...(providerToolCallIds ? { providerToolCallIds } : {}),
          streamNativeToolCallIds: this.host._streamNativeToolCallIds,
        });
        let cycleReceipt: ProgressReceipt | null = null;
        try {
          cycleReceipt = parityRecordToolBatch(this.host.parity, {
            at_turn: turn,
            controllerOwned: !!hostCheck,
            currentResponseTurnId: executedStop || this.host.abortController.signal.aborted
              ? null
              : currentResponseTurnId,
            ...(turnResult.type === "tool_calls" && turnResult.thinking
              ? { thinking: turnResult.thinking }
              : {}),
            toolCalls: attachNativeToolMetadata(projected.toolCalls, providerToolMetadata),
            results: projected.results,
            patchAttempted: turnSlice.some((t) =>
              isConfirmedMutation({
                tool: t.tool,
                error: t.error,
                effectStatus: t.effect_status,
                effectScope: t.effect_scope,
                mutationPaths: t.mutation_paths,
              }),
            ),
            patchFailed: turnSlice.some(
              (t) =>
                t.tool === "str_replace" && t.error != null && t.error !== "",
            ),
            verifierChanged: this.host.computeVerifierChanged(
              projected.results,
            ),
            ...progressCycleContext(this.host.readContextEpoch, turnResult),
            // W2.2: propose+start already flushed before executeActions.
            settleAlreadyProposed: turnResult.actions.length > 0,
            // Do NOT pass every read as localizedPaths — re-reads use contentHash only.
          });
          // Operator cancellation can already have committed the terminal.
          // Persist admitted work's late settlement before the early stop return.
          if (executedStop || turnSlice.some(row => row.effect_status === 'confirmed_change')) checkpointParityEventLog(this.host.parity, this.host.engineRunDir);
        } catch (err) {
          const captured = captureSessionEventAppendFailure(
            err,
            this.host.engineRunDir,
          );
          this.host._streamNativeToolCallIds = [];
          this.host._activeToolBatchId = null;
          if (captured) {
            if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
            yield this.host.streamFailed(captured.operatorMessage);
            return;
          }
          throw err;
        }
        this.host._streamNativeToolCallIds = [];
        this.host._activeToolBatchId = null;

        // Expose settled effects only after recording the matching tool cycle.
        for (const event of [...subAgentEvents, ...settledEvents]) {
          yield event;
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
        }

        if (executedStop) {
          endSpan(_turnSpan, SpanStatusCode.OK);
          _turnSpan = null;
          yield this.host.streamStopped(executedStop);
          return;
        }

        const requiredOperation = requiredLocalExecutionBlock(this.host.toolCallLog, { final: false });
        if (requiredOperation) {
          endSpan(_turnSpan, SpanStatusCode.OK);
          _turnSpan = null;
          this.host.conversation.push({ role: "assistant", content: requiredOperation.answer });
          yield this.host.streamDone(requiredOperation.answer, { blockedReport: requiredOperation.blockedReport });
          return;
        }

        await new Promise((resolve) => setImmediate(resolve));
        // R0-8: the setImmediate yield is a real suspension point — a second
        // submission can start here. A superseded generator must not update the
        // new task's progress counters, phase, or durable session events.
        if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
        // Only reset gate strikes when this turn includes a mutation —
        // read-only turns don't reset the counter.
        if (this.host.currentTurnHasMutation()) {
          // A later malformed proposal concerns a new candidate. A read,
          // denial or no-op cannot buy another correction on the same one.
          textToolProtocolRepairUsed = false;
          this.host.gateStrikes = 0;
          this.host.criticStrikes = 0;
          this.host.turnsWithoutWrite = 0;
          this.host.consecutiveReadOnlyTools = 0;
          this.host.consecutiveNonMutatingShells = 0;
          this.host.toolsWithoutWrite = 0;
          this.host.investigateSoftNudgeDone = false;
          this.host.applyPostWriteRepairBudget();
        } else {
          // A new host-admitted verifier result is meaningful recovery even
          // when it is red. It gives the next completion attempt fresh evidence
          // to act on. Unchanged reads and model claims do not clear strikes.
          if (hasAdmissibleVerifierProgress(cycleReceipt)) {
            this.host.gateStrikes = 0;
          }
          this.host.turnsWithoutWrite++;
        }

        const exploreFuses = this.host.applyExploreFuses(
          effectiveExecutePolicy,
          isReadOnlyInspection,
        );
        for (const label of exploreFuses.labels) {
          yield { type: "thought", text: label };
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
        }

        // Record tool progress and the compatibility routing phase. Instructional
        // phase nudges are redundant with completion/progress recovery and can
        // wrongly pressure productive investigation toward an unnecessary edit.
        const turnCallsStr = this.host.toolCallLog.slice(
          this.host._turnToolCallLogStart,
        );
        this.host.stallState = updateStallState(
          this.host.stallState,
          turnCallsStr,
          turn,
        );

        const streamPhase = classifyPhase(
          this.host.stallState,
          this.host.hasAnyWrites(),
          this.host.stallState.lastVerifierTurn >= 0,
        );
        // Tier A2: Record phase change event
        if (streamPhase !== this.host._lastPhase && streamPhase !== null) {
          recordPolicyEvent(
            this.host.policyEventLog,
            this.host._turnIndex,
            "phase_change",
            `${this.host._lastPhase ?? "start"}→${streamPhase}`,
          );
        }
        this.host._lastPhase = streamPhase;
        // R9: Tamper-aware escalation — if verifier files were modified this
        // turn, accelerate intervention regardless of write-stall count.
        const tamperEscalation = this.host.applyTamperEscalation();
        if (tamperEscalation === "__TAMPER_AUTO_BLOCKED__") {
          _turnSpan?.setAttribute("babel.chat.tamper_blocked", "true");
          endSpan(_turnSpan, SpanStatusCode.OK);
          _turnSpan = null;
          const tamperAnswer = await this.host
            .synthesizeAnswer(allToolObservations, {
              onAnswerChunk: (_chunk: string) => {},
            }, userInput)
            .catch(() => "");
          // R0-8: synthesis is a suspension point; a superseded generator must
          // not append to the new task's conversation.
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
          // R0/W7: the tamper violation is established by the harness
          // (applyTamperEscalation at tamperCount >= 3), so the blocked report
          // is harness-origin and typed. Model prose may supply the answer text
          // but can no longer determine whether a block exists — a prose-only
          // path could emit a false `completed` terminal.
          const tamperBlocked = this.host.buildTamperBlockedReport();
          const finalTamperAnswer =
            tamperAnswer && /(?:^|\n)\s*BLOCKED\b/.test(tamperAnswer)
              ? tamperAnswer
              : `BLOCKED: Verifier integrity compromised — ${this.host.tamperCount} verifier dependency files were modified. The task cannot be completed honestly.`;
          this.host.conversation.push({
            role: "assistant",
            content: finalTamperAnswer,
          });
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
          yield this.host.streamDone(finalTamperAnswer, {
            blockedReport: tamperBlocked,
            verifierTampered: true,
          });
          return;
        }
        if (tamperEscalation) {
          this.host.conversation.push({
            role: "user",
            content: tamperEscalation,
          });
          yield {
            type: "thought",
            text: `[Tamper escalation: ${this.host.tamperCount} violations]`,
          };
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
        }

        if(this.host.options.executionScope?.kind==='conversation'){
          endSpan(_turnSpan,SpanStatusCode.OK);
          _turnSpan=null;
          yield this.host.streamDone(PROJECT_REQUIRED_MESSAGE,{
            blockedReport:conversationProjectRequiredReport(this.host.toolCallLog.slice(this.host._turnToolCallLogStart)),
          });
          return;
        }
        // A repeated path can still yield new ranges or changed content. Only
        // consider legacy stall escalation after the durable receipt sees no delta.
        const stallIntervention = cycleReceipt?.hasDelta
          ? null
          : this.host.checkStallIntervention(isReadOnlyInspection);
        if (stallIntervention) {
          recordPolicyEvent(this.host.policyEventLog, this.host._turnIndex,
            "stall_intervention", `level=${stallIntervention.level}`);
          if (stallIntervention.level === "restrict_tools" && !isReadOnlyInspection) {
            this.host.restrictToolsNextTurn = true;
          }
        }

        // D02: score the W3 progress/recovery controller from the same evidence
        // set as the durable receipt (confirmed mutation + receipt read-novelty)
        // instead of an empty mutation-only list. A read-only investigation with
        // distinct reads therefore stays at "none" rather than emitting false
        // restricted_tools / terminal_blocked labels.
        const progressSignals: ProgressSignal[] = [];
        if (
          turnCallsStr.some(
            (tc) =>
              isConfirmedMutation({
                tool: tc.tool,
                error: tc.error,
                effectStatus: tc.effect_status,
                effectScope: tc.effect_scope,
                mutationPaths: tc.mutation_paths,
              }) ||
              isConfirmedParentChildMutation(tc),
          )
        ) {
          progressSignals.push("production_mutation");
        }
        for (const signal of progressSignalsFromReceipt(cycleReceipt)) {
          if (!progressSignals.includes(signal)) progressSignals.push(signal);
        }
        const isTextOnly = turnCallsStr.length === 0;
        const pcResult = this.host.progressController.scoreTurn(
          progressSignals,
          isTextOnly,
          this.host.gateStrikes,
        );
        recordProgressRecovery(
          this.host.parity.sessionEvents,
          String(this.host.parity.turnId ?? this.host._turnIndex),
          {
            intervention: pcResult.intervention,
            score: pcResult.score,
            signals: progressSignals,
            reason: "turn_scored_advisory",
          },
        );
        if (pcResult.transitioned) {
          this.host.currentTurnTelemetry?.recordPolicyIntervention();
          yield {
            type: "progress_recovery",
            intervention: pcResult.intervention,
            source: "progress_controller",
            score: pcResult.score,
            message: `Progress assessment: ${pcResult.intervention}; dispatch remains governed by the active task and execution policy`,
          };
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
        }

        // P0-E: zero-write shadow by default for coding classes (one-shot log);
        // enforce ablation is a real terminal via zeroWriteTerminalMessage.
        const alreadyHasZeroWriteShadow = this.host.policyEventLog
          .all()
          .some((e) => e.kind === "zero_write_shadow");
        const zeroWriteDecision = evaluateZeroWriteWithShadow({
          evidenceBasedProgress: true,
          executeIntent: effectiveExecutePolicy,
          completedTurns: turn + 1,
          hasAnyWrites: this.host.hasAnyWrites(),
          taskClass: this.host.taskClass,
          atTurn: turn,
          alreadyHasZeroWriteShadow,
        });
        for (const ev of zeroWriteDecision.events) {
          this.host.policyEventLog.record(ev);
        }
        // Host/toolchain env block (missing pytest, host deps before patch) →
        // terminal ENV_BLOCKED instead of progress_terminal thrash.
        // After writes, import failures are treated as patch-induced (not host env).
        const sessionHasWrites = this.host.hasAnyWrites();
        const envBlockedSignal = (() => {
          for (const t of turnSlice) {
            const signal = extractToolEnvBlockedSignal(t, {
              hasAnyWrites: sessionHasWrites,
            });
            if (signal) return signal;
          }
          return null;
        })();
        // I01 observation mode: the identical counter and terminal candidate
        // were computed above; withhold only this candidate from the arbiter
        // and record durable would-fire evidence instead. All other terminals,
        // nudges, budgets, and permissions are untouched.
        const executeHardCapTerminal = !isReadOnlyInspection
          ? exploreFuses.investigateHardCapTerminal
          : null;
        const i01ObserveOnly =
          executeHardCapTerminal !== null &&
          resolveInvestigateHardCapObserveOnly();
        if (i01ObserveOnly) {
          recordPolicyIntervened(
            this.host.parity.sessionEvents,
            this.host.parity.turnId ?? "policy",
            {
              source: "investigate_hard_cap",
              action: "would_fire_observe_only",
              detail: `i01: tools_without_write=${this.host.toolsWithoutWrite} terminal_withheld_from_arbiter=1`,
            },
          );
        }
        const arb = parityArbitrateCycle({
          rt: this.host.parity,
          isReadOnlyInspection,
          fuseLabels: exploreFuses.labels,
          forceMutateMessage: exploreFuses.forceMutateMessage,
          readThrashMessage: exploreFuses.readThrashMessage,
          explorationFuseMessage: exploreFuses.explorationFuseMessage,
          shellSoftMessage: exploreFuses.shellSoftMessage,
          investigateBudgetMessage: exploreFuses.investigateBudgetMessage,
          readOnlyHardCapTerminal: isReadOnlyInspection
            ? exploreFuses.investigateHardCapTerminal
            : null,
          investigateHardCapTerminal: i01ObserveOnly
            ? null
            : executeHardCapTerminal,
          stallMessage:
            stallIntervention && stallIntervention.level !== "kill"
              ? stallIntervention.message
              : null,
          stallKillMessage:
            stallIntervention?.level === "kill"
              ? stallIntervention.message
              : null,
          zeroWriteCandidate: zeroWriteDecision.arbiterMessage,
          zeroWriteTerminalMessage: zeroWriteDecision.terminalMessage,
          envBlockedSignal,
        });
        if (arb.policySource) {
          this.host.policyEventLog.record({
            at_turn: turn,
            kind:
              arb.policySource === "env_blocked"
                ? "progress_policy"
                : arb.terminalAnswer
                  ? "progress_terminal"
                  : "progress_policy",
            detail: `${arb.policySource}: ${arb.policyMessage ?? arb.terminalAnswer ?? ""}`,
          });
        }
        if (arb.terminalAnswer) {
          endSpan(_turnSpan, SpanStatusCode.OK);
          _turnSpan = null;

          // Read-only inspection terminal: synthesize gathered evidence into a
          // bounded final informational answer instead of a generic capability
          // block. Covers the read-only hard cap and the evidence-based
          // no-progress terminal (never press a research task to mutate).
          if (
            (arb.policySource === "investigate_hard_cap" ||
              arb.policySource === "read_only_hard_cap" ||
              arb.policySource === "progress_terminal") &&
            isReadOnlyInspection
          ) {
            yield* streamReadOnlyTerminal({
              host: this.host,
              submissionGeneration,
              allToolObservations,
              userInput,
              arb,
            });
            return;
          }

          // Prefer BLOCKED synthesis when stall kill and agent already diagnosed
          if (stallIntervention?.level === "kill") {
            const killAnswer = await this.host
              .synthesizeAnswer(allToolObservations, {
                onAnswerChunk: (_chunk: string) => {},
              }, userInput)
              .catch(() => "");
            // R0-8: synthesis is a suspension point; a superseded generator must
            // not append to the new task's conversation.
            if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
            const killBlocked = killAnswer
              ? this.host.detectAndBuildBlockedReport(killAnswer)
              : null;
            if (killBlocked) {
              this.host.conversation.push({
                role: "assistant",
                content: killAnswer,
              });
              if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
              yield this.host.streamDone(killAnswer, {
                blockedReport: killBlocked,
                // D03: this branch runs inside the arbiter-terminal block, so the
                // structured reason is known — do not let the reason degrade to
                // the outcome fallback.
                ...(arb.terminalReason !== undefined
                  ? { reason: arb.terminalReason }
                  : {}),
              });
              return;
            }
          }
          this.host.conversation.push({
            role: "assistant",
            content: arb.terminalAnswer,
          });
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
          yield this.host.streamDone(arb.terminalAnswer, buildProgressTerminalStreamDoneExtra({
            host: this.host,
            submissionGeneration,
            policySource: arb.policySource,
            terminalAnswer: arb.terminalAnswer,
            ...(arb.terminalReason !== undefined
              ? { terminalReason: arb.terminalReason }
              : {}),
            effectiveExecutePolicy,
          }));
          return;
        }
        if (arb.policyMessage) {
          recordChatHarnessFeedback(this.host, arb.policyMessage);
          yield { type: "thought", text: `[Policy: ${arb.policySource}]` };
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
        }
        // Mid-loop checkpoint only (turn continues) — terminal paths use finalizeParityTurn.
        // Also flush policy events so hard harness kills still leave scoreboard data.
        checkpointParityEventLog(this.host.parity, this.host.engineRunDir);
        persistPolicyEventsJsonl(
          this.host.engineRunDir,
          this.host.policyEventLog,
        );

        _turnSpan?.setAttribute("babel.chat.turn", `${turn + 1}:tool_calls`);
        endSpan(_turnSpan, SpanStatusCode.OK);
        _turnSpan = null;
        continue;
      }

      if (turnResult.type === "completion") {
        const malformedText = useTextTools && (turnResult.protocolError === 'malformed_decision_request' ||
          isUnresolvedTextToolAttempt(turnResult.answer))
        const proposal = runtime.modelLedAuto ? splitBranchProposal(turnResult.answer.trim()) : { answer: turnResult.answer }
        const answer = normalizeChatAnswer(proposal.answer, userInput);

        // R11: Per-round token ceiling — must run BEFORE any continuation
        // mechanism (text-only guard, prefers-patch refusal). Both of those
        // `continue` the loop and would otherwise starve this cost terminal:
        // a single text round that burned > maxTokensPerRound must hard-stop
        // immediately instead of being re-queried.
        const tokenCeilingBlocked = this.host.checkPerRoundTokenCeiling(false);
        if (tokenCeilingBlocked) {
          _turnSpan?.setAttribute("babel.chat.token_ceiling_blocked", "true");
          endSpan(_turnSpan, SpanStatusCode.OK);
          _turnSpan = null;
          this.host.conversation.push({
            role: "assistant",
            content: tokenCeilingBlocked,
          });
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
          yield this.host.streamDone(tokenCeilingBlocked, {
            blockedReport: {
              schema_version: 1 as const,
              status: "BLOCKED" as const,
              // R0/W7: harness-origin budget condition. Typed so
              // computeTerminalOutcome cannot fall through to the legacy prose
              // regex and fabricate external blame.
              reason_code: "budget_exhausted" as const,
              cause_class: "harness" as const,
              reason: `Per-round token ceiling exceeded: ${this.host.apiTokenCount - this.host.apiTokenCountAtTurnStart} tokens with zero tool calls`,
              missing: "Agent produced only text — no tool calls were made",
              checked: [
                {
                  action: "token_ceiling",
                  target: "per_round_limit",
                  finding: `${(this.host.apiTokenCount - this.host.apiTokenCountAtTurnStart).toLocaleString()} tokens this turn (limit: ${this.host.limits.maxTokensPerRound.toLocaleString()})`,
                },
              ],
            },
            ...(this.host.verifierTampered
              ? { verifierTampered: true as const }
              : {}),
          });
          return;
        }

        if (malformedText) {
          const disposition = yield* handleMalformedDecisionProtocol({
            decision: turnResult.protocolError === 'malformed_decision_request',
            suppliedRepairPlan: /^repair_plan:/im.test(turnResult.answer),
            host: this.host, generation: submissionGeneration, turnSpan: _turnSpan,
            alreadyRetried: textToolProtocolRepairUsed, operation: effectiveOperation, isReadOnlyInspection,
          })
          _turnSpan = null
          if (disposition === 'retry') { textToolProtocolRepairUsed = true; continue }
          return
        }

        const activeRequest = runtime.presentationOnly ? userInput : runtime.taskText
        const review = this.host.reviewTranslationAnswer?.(activeRequest, answer)
        const translationDiscrepancy = review ? await review : undefined
        if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
        const reviewStop = this.host.runControl?.owner.generation === submissionGeneration ? this.host.runControl.stop() : null;
        if (reviewStop || this.host._cancelled || this.host.abortController.signal.aborted) {
          endSpan(_turnSpan, SpanStatusCode.OK)
          _turnSpan = null
          if (reviewStop) yield this.host.streamStopped(reviewStop)
          else yield this.host.streamCancelled()
          return
        }
        const blockedReport = this.host.detectAndBuildBlockedReport(answer)
        let deliveryGap: string | undefined
        const recheckEvidence = (defer = false) => inspectResponseEvidence({
          ...(defer ? { deferDeliveryGap: (gap: string) => { deliveryGap = gap } } : {}),
          host: this.host, retry: responseEvidenceRetry, request: activeRequest, answer, turn, maxTurns,
          ...(proposal.branch ? { branch: proposal.branch } : {}),
          ...(translationDiscrepancy === undefined ? {} : { translationDiscrepancy }),
        })
        // An existing verifier recovery can address a delivery gap in the
        // same turn. A final answer must still pass the publication check.
        const correction = recheckEvidence(!blockedReport && runtime.modelLedAuto === true &&
          !runtime.directedArtifact && this.host.hasAnyWrites())
        if (correction) {
          endSpan(_turnSpan, SpanStatusCode.ERROR)
          _turnSpan = null
          if ((yield* settleResponseCorrection(this.host, correction, submissionGeneration)) === 'done') return
          continue
        }

        // R1: Check BLOCKED before the gate even when no writes were made.
        if (blockedReport) {
          this.host.conversation.push({ role: "assistant", content: answer });
          _turnSpan?.setAttribute("babel.chat.blocked", "true");
          endSpan(_turnSpan, SpanStatusCode.OK);
          _turnSpan = null;
          if (!this.host.isSubmissionCurrent(submissionGeneration)) return;
          yield this.host.streamDone(answer, { blockedReport });
          return;
        }

        // Unsupported final answers use the same bounded completion recovery
        // as missing verifier evidence. Successful inspection may finish with
        // no change; a parallel write-count/text-only escalation is unnecessary.
        const disposition = yield* settleStreamingCompletion({
          recheckEvidence,
          ...(deliveryGap ? { deliveryGap } : {}),
          recovery,
          runtime,
          host: this.host,
          answer,
          turnResult: { ...turnResult, answer },
          effectiveExecutePolicy,
          effectiveIntent,
          submissionGeneration,
          turn,
          turnSpan: _turnSpan!,
        });
        if (disposition === "continue") continue;
        return;
      }
    }

    yield* finalizeStreamingTurnLimit({
      host: this.host,
      currentRequest: userInput,
      submissionGeneration,
      allToolObservations,
      effectiveExecutePolicy,
      effectiveIntent,
      maxTurns,
    });
    } finally {
      // Generator return, cancellation and a thrown provider/consumer error
      // all retire the same owned span. Normal settlement already ended it.
      endSpan(_turnSpan, SpanStatusCode.UNSET);
    }
  }
}
