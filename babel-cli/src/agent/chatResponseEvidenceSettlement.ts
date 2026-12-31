import type { TurnRuntimeSnapshot } from './turnRuntime.js'
import { PUBLICATION_HOLD } from './chatPublicationApproval.js'
import { autoArtifactContext, autoGuidance, conditionalGuidance, deliveryDiscrepancy, deliveryRecovery, type BranchEvidence } from './chatDeliveryEvidence.js'
import { satisfiesVerifierRequirement } from '../services/verifierIdentity.js'
import { priorEditReport, unsupportedObservation } from './chatReportEvidence.js'
import type { ChatEngineStreamingLoopHost, ChatEvent } from './chatEngineContracts.js'
import { ResponseEvidenceRetry, responseVerifierFacts } from './chatResponseEvidence.js'
import { resolveCompletionVerificationContext } from './completionGatePolicy.js'
import { describeUnverifiedVerifierStatus, unverifiedFileDeliveryPaths } from './unverifiedFileDelivery.js'
import { formatPreservedUnverifiedTerminalAnswer } from './preservedUnverifiedTerminal.js'
import { shellBlockedByIsolation } from './capabilityRecoveryScope.js'
import { refreshChatVerifierReceiptStalenessSync } from '../evidence/chatRevisionBinding.js'
import { recordChatHarnessFeedback } from './chatHarnessFeedback.js'
import { fileAnswerDiscrepancy } from './codingLoop/fileAnswerEvidence.js'

export type ResponseEvidenceCorrection =
  | { kind: 'retry'; feedback: string; thought: string }
  | { kind: 'fail'; message: string }
  | null

/** Refresh and summarize the verifier facts that bound a new submission. */
export function beginResponseEvidenceSession(host: ChatEngineStreamingLoopHost, replyOnly: boolean, runtime: TurnRuntimeSnapshot): ResponseEvidenceRetry {
  // A fresh social reply has no engineering checks to describe. Final
  // response inspection still runs against any claims the model makes.
  if (replyOnly && !host.lastVerifierReceipt) return new ResponseEvidenceRetry()
  if (host.options.projectRoot) {
    refreshChatVerifierReceiptStalenessSync(host.options.projectRoot, host.lastVerifierReceipt)
  }
  // Startup guidance belongs to the single initial evidence record. A
  // separate harness feedback event represents an actual intervention.
  const initial = [`Verification evidence at submission start: ${responseVerifierFacts(host.lastVerifierReceipt)} Never infer test execution from reading source. Preserve the requested answer format.`]
  if (runtime.modelLedAuto && !replyOnly) initial.push(autoGuidance(runtime.taskText, runtime.effectiveOperation !== 'READ_ONLY'))
  const stage = runtime.outputStage
  if (stage && !runtime.presentationOnly) {
    initial.push(stage.released
      ? 'The user approved the remaining outputs: ' + (stage.approved ?? stage.pending).join(', ') +
        '. Finish the outstanding work within the original limits and read back each result.'
      : 'Creating a workspace file delivers it. Before sign-off restrict edits to ' + [stage.repair, stage.first].filter(Boolean).join(', ') + '.' +
        (stage.pending.length ? ' ' + stage.pending.join(', ') + ' remain held until the user approves.' : '') +
        ' After reading it back, call request_user_decision. Do not stage other files.')
  }
  recordChatHarnessFeedback(host, initial.join(' '))
  return new ResponseEvidenceRetry()
}

/** Reconcile final, clarification, and BLOCKED responses with host-owned evidence. */
export function inspectResponseEvidence(input: {
  host: ChatEngineStreamingLoopHost
  retry: ResponseEvidenceRetry
  answer: string
  request: string
  branch?: BranchEvidence
  deferDeliveryGap?: (gap: string) => void
  translationDiscrepancy?: string
  turn: number
  maxTurns: number
}): ResponseEvidenceCorrection {
  const { host, retry, request, answer, turn, maxTurns } = input
  const hasWrites = host.hasAnyWrites()
  const history = hasWrites ? {} : priorEditReport(host, answer, request)
  const gap = deliveryDiscrepancy(host, request, answer, input.branch)
  if (gap) input.deferDeliveryGap?.(gap)
  const privateProposal = host.getTurnRuntimeSnapshot?.()?.modelLedAuto &&
    (answer.includes(PUBLICATION_HOLD) || answer.includes('[CONDITION {'))
  const guidance = /\b(?:if|unless|otherwise|when)\b/i.test(request) ? conditionalGuidance : deliveryRecovery
  const fileDiscrepancy = (privateProposal ? 'Omit private instructions and give only the user-facing result.' : undefined) ??
    (gap && !input.deferDeliveryGap ? gap + ' ' + guidance : undefined) ?? history.discrepancy ??
    unsupportedObservation(request, answer, host.toolCallLog.some(row =>
      row.processCompleted && !row.simulated && !row.preDispatchNoEffect && !row.error &&
      request.includes(row.target) && row.target.length > 0)) ??
    (host.options.projectRoot ? fileAnswerDiscrepancy({
      request, answer, projectRoot: host.options.projectRoot, reads: host.toolCallLog,
    }) : undefined)
  if (host.options.projectRoot) {
    refreshChatVerifierReceiptStalenessSync(host.options.projectRoot, host.lastVerifierReceipt)
    for (const receipt of host.executedVerifierLedger) {
      refreshChatVerifierReceiptStalenessSync(host.options.projectRoot, receipt)
    }
  }
  // A successful preliminary check does not satisfy a different required
  // command. Surface the gap once, without treating a limitation as a lie.
  const required = host.options.requiredVerifierCommands
  if (required?.length && !fileDiscrepancy && host.toolCallLog.some(row => row.processCompleted && row.exit_code === 0 && !row.simulated)) {
    const receipts = [...host.executedVerifierLedger, host.lastVerifierReceipt]
    const missing = host.getResolvedRequiredVerifiers().filter(command => required.includes(command) &&
      !host.toolCallLog.some(row => row.processCompleted && !row.simulated && !row.preDispatchNoEffect &&
        (row.tool === 'run_command' || row.tool === 'test_run') && satisfiesVerifierRequirement(command, row.target)) &&
      !receipts.some(receipt => receipt?.authority && receipt.stale === false && satisfiesVerifierRequirement(command, receipt.command)))
    if (missing.length) {
      const guidance = retry.missingVerification(missing, turn, maxTurns)
      if (guidance) return guidance
    }
  }
  return retry.inspect({
    answer,
    receipt: host.lastVerifierReceipt,
    ledger: host.executedVerifierLedger,
    hasConfirmedMutation: hasWrites,
    ...(history.supportedPath ? { supportedHistoryPath: history.supportedPath } : {}),
    ...(fileDiscrepancy === undefined ? {} : { fileDiscrepancy }),
    ...(input.translationDiscrepancy === undefined ? {} : { translationDiscrepancy: input.translationDiscrepancy }),
    turn,
    maxTurns,
  })
}

/** Record a retry instruction after the streaming loop has closed its turn span. */
export function responseEvidenceRetryThought(
  host: ChatEngineStreamingLoopHost,
  correction: Extract<ResponseEvidenceCorrection, { kind: 'retry' }>,
): ChatEvent {
  recordChatHarnessFeedback(host, correction.feedback)
  return { type: 'thought', text: correction.thought }
}

/** Materialize a failed response after the caller has closed its turn span. */
export function* settleFailedResponseEvidence(
  host: ChatEngineStreamingLoopHost,
  correction: Extract<ResponseEvidenceCorrection, { kind: 'fail' }>,
  submissionGeneration: number,
): Generator<ChatEvent, void, undefined> {
  if (host._cancelled || host.abortController.signal.aborted) {
    yield host.streamCancelled()
    return
  }
  const stop = host.runControl?.owner.generation === submissionGeneration
    ? host.runControl.stop()
    : null
  if (stop) {
    yield host.streamStopped(stop)
    return
  }

  const verification = resolveCompletionVerificationContext({
    taskClass: host.taskClass,
    task: host.options.task,
    requiredVerifierCommands: host.getResolvedRequiredVerifiers(),
    ...autoArtifactContext(host.options, host.getTurnRuntimeSnapshot?.()),
    toolCallLog: host.toolCallLog,
  })
  const artifactRefs = host.options.projectRoot ? unverifiedFileDeliveryPaths({
    projectRoot: host.options.projectRoot,
    taskClass: host.taskClass,
    verification,
    shellUnavailable: shellBlockedByIsolation(host.isolationBrokerFlags()),
    allowAfterExhaustion: true,
    verifierEvidencePresent: Boolean(host.lastVerifierReceipt || host.executedVerifierLedger.length),
    verifierTampered: host.verifierTampered,
    toolCallLog: host.toolCallLog,
  }) : null
  if (!artifactRefs?.length) {
    yield host.streamFailed(correction.message)
    return
  }

  const delivery = formatPreservedUnverifiedTerminalAnswer({
    authorityReason: `UNVERIFIED: The response could not be corrected to match recorded evidence. ${describeUnverifiedVerifierStatus(host.toolCallLog)} Confirmed file changes were read back; task fulfillment is not certified.`,
    retainedCandidate: 'The host recorded confirmed changes to: ' + artifactRefs.join(', ') + '.',
    artifactRefs,
  })
  host.conversation.push({ role: 'assistant', content: delivery })
  if (host.isSubmissionCurrent(submissionGeneration)) {
    yield host.streamFailed(correction.message, undefined, delivery)
  }
}

/** Apply a bounded correction without placing the rejected text in history. */
export function* settleResponseCorrection(
  host: ChatEngineStreamingLoopHost,
  correction: NonNullable<ResponseEvidenceCorrection>,
  generation: number,
): Generator<ChatEvent, 'continue' | 'done', undefined> {
  if (correction.kind === 'fail') {
    yield* settleFailedResponseEvidence(host, correction, generation)
    return 'done'
  }
  yield responseEvidenceRetryThought(host, correction)
  return 'continue'
}
