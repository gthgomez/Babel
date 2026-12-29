import { matchesRequestedLiteral } from './codingLoop/inspectionLiteral.js'
import { deliveryForOutcome } from '../executor/deliveryStatus.js'
/** Terminal projection, result assembly, and durable evidence settlement. */
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { inferFreshTaskAcceptance } from './taskAcceptanceMeaning.js'
import { formatArgvAsCommand, parseForegroundCommandClause } from '../utils/commandArgv.js'
import { splitProse } from '../utils/commandDenialProse.js'
import { classifyVerifierScope, satisfiesVerifierRequirement, verifierExecutionFingerprint } from '../services/verifierIdentity.js'
import {
  TerminalReasonCodeSchema,
  type BlockedReport,
  type TerminalOutcome,
  type TerminalReasonCode,
} from '../schemas/agentContracts.js'
import { globalCostTracker } from '../services/costTracker.js'
import { proposeProjectMemoryWriteback } from '../services/projectMemory.js'
import {
  getChatTaskTune,
  stripQuotedTaskEvidence,
  scopedEditProhibitions,
  type ChatTaskClass,
  type VerificationPolicy,
} from '../config/chatTaskClass.js'
import {
  classifyTerminalLimiter,
  createRunAllowanceReport,
  type ChatEngineLimits,
  type ChatEngineRunAllowanceReport,
  type ChatRunLimiter,
} from '../config/chatEngineLimits.js'
import type { RunControl, StopRequest } from '../runtime/run-control.js'
import type {
  ChatCallbacks,
  ChatEngineOptions,
  ChatEvent,
  ChatResult,
} from './chatEngineContracts.js'
import {
  classifyFailureText,
  projectChatTerminal,
} from './chatFailureClassification.js'
import {
  applyHonestTaskOutcomeToCompletion,
  type TaskContractV1,
} from './taskContract.js'
import type { FinalRevisionWitnessV1 } from '../authority/finalRevision.js'
import {
  delegatedInspectionReads,
  evaluateFinalRevisionWitness,
  hashFinalRevisionFile,
  unavailableFinalRevisionWitness,
  untestedPathsAfterLastGreenVerifier,
} from '../authority/finalRevision.js'
import {
  UNBOUND_VERIFICATION_ACTION,
  terminalReasonFromClassification,
  terminalReasonFromFailureText,
  terminalReasonFromOutcome,
  terminalReasonFromVerifierFailure,
  type TerminalReason,
} from './chatTerminalReason.js'
import {
  buildPromptFingerprint,
  buildStreamDone,
  buildStreamFailed,
  computeTerminalOutcome,
  observabilityResultFields,
  outcomeFromReasonCode,
  persistPolicyEventsJsonl,
  persistChatTranscript,
  stashEngineFingerprint,
  type ObservabilityHandles,
} from './chatEngineObservability.js'
import { recordPolicyShadowSessionOutcome } from './policyShadow.js'
import { isCodingTaskSuccess } from '../services/codingTaskSuccess.js'
import {
  recordCompletionDecision,
  type SessionEventLog,
} from './sessionEvents.js'
import type { PolicyEventLog } from './policyEventLog.js'
import type {
  ChatTurnTelemetryCollector,
  ChatTurnTelemetryRecord,
} from './chatTurnTelemetry.js'
import type { ChatExecutionProfile } from './chatEngineServices.js'
import type { ExecutorKernel } from '../executor/kernel.js'
import type { CompletionDecision } from '../executor/contracts.js'
import type { BoundChatVerifierReceipt } from '../evidence/chatRevisionBinding.js'
import type { CriterionEvidenceResultV1 } from '../evidence/evidenceGraph.js'
import {
  CHILD_READ_DEFAULT_ROUNDS,
  CHILD_MUTATION_DEFAULT_ROUNDS,
} from './childSpec.js'
import { confirmedMutationPaths, isDirectMutationTool } from './mutationTools.js'
import { detectAndBuildBlockedReport } from './chatEngineSupport.js'
import type { ThreadDecisionContext, ThreadTerminalResponse } from './threadEventLog.js'
import { checkFollowUp } from './check-follow-up.js'
import { redactSecrets } from '../utils/redaction.js'
import type {
  FinalizeParityTurnExtras,
  FinalizeParityTurnResult,
} from './chatEngineParityBridge.js'
import {
  isConversationalTurnText,
} from './chatEngineTaskIntent.js'
import {
  isReadOnlyTaskFrame,
  withholdsTaskEffects,
  requestsImplementation,
  stripScopedEditProhibitions,
  stripTaskRequestPrefix,
} from '../config/chatTaskClass.js'
import { isSessionEventPersistenceFailure } from './sessionEventDiagnostics.js'
import { mandatoryVerifierProse, requestsBehaviorVerification, requestsProjectTests, startsWithCommand } from '../config/verifierIntent.js'
import { classifyCommandSegment } from './commandSemantics.js'
import { hasInspectedNoChangeEvidence, isAuthoritativeVerifierCommand } from './completionGatePolicy.js'
import { refreshChatVerifierReceiptStalenessSync } from '../evidence/chatRevisionBinding.js'
import {
  collectConfirmedMutationArtifactPaths,
  formatPreservedUnverifiedTerminalAnswer,
} from './preservedUnverifiedTerminal.js'
import { requestedChatJsonKind } from './chatResponseContract.js'
import { describeUnverifiedVerifierStatus } from './unverifiedFileDelivery.js'
import { matchesForegroundCommandLimit } from './chatForegroundCommitment.js'
import { isReadOnlyForegroundQuery, requiredLocalExecutionBlock } from './requestedLocalExecution.js'

export const SESSION_EVENT_PERSISTENCE_FINALIZE_MESSAGE =
  'session event persistence failed before terminal evidence could be durably recorded'

const UNVERIFIED_COMPLETION_MARKER = 'Completion status: UNVERIFIED_PATCH.'

/** Publication-time no-change proof; absent roots stay absent, never inferred. */
function publicationRevisionWitness(
  snapshot: ChatTerminalSnapshot,
  requested: TerminalOutcome | 'PLAN_COMPLETE',
): FinalRevisionWitnessV1 | undefined {
  if (requested !== 'NO_CHANGE_REQUIRED' || !snapshot.context.options.projectRoot) return undefined
  try {
    return evaluateFinalRevisionWitness({
      projectRoot: snapshot.context.options.projectRoot,
      toolCallLog: snapshot.evidence.observability.toolCallLog,
      requiredVerifierCommands: [],
    })
  } catch {
    return unavailableFinalRevisionWitness('final_revision_unavailable')
  }
}

function singleLineEvidence(value: string, maxLength = 240): string {
  return value.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLength)
}

/** A recovery controller instruction is not a user-facing completion answer. */
function isRecoveryOnlyPlaceholder(answer: string): boolean {
  return /^\s*(?:Recovery:\s*[a-z][a-z0-9_-]{0,40}[.!]?\s*(?:Summarize(?:\s+evidence)?(?:\s+and\s+change\s+approach)?[.!]?)?|Repeated no-progress after recovery\s*\(\d+\s+cycles?\))\s*$/i.test(answer)
}

/** Preserve an explicit machine-readable answer; clients must use the structured outcome, not JSON model claims. */
function satisfiesRequestedBareJsonAnswer(answer: string, task: string): boolean {
  const kind = requestedChatJsonKind(task)
  if (!kind) return false
  try {
    const parsed: unknown = JSON.parse(answer)
    return parsed !== null && typeof parsed === 'object' && Array.isArray(parsed) === (kind === 'array')
  } catch {
    return false
  }
}

function proofPlanLabel(plan: CriterionEvidenceResultV1['proof_plan']): string {
  switch (plan) {
    case 'none': return 'no additional proof step'
    case 'run_frozen_verifier': return 'run the verifier frozen in the task contract'
    case 'unsupported_witness': return 'this verifier cannot produce the required assertion witness; use a focused diagnostic check or explicitly amend the criterion'
    case 'propose_focused_check': return 'propose a focused check; keep it diagnostic until the contract is explicitly amended'
    case 'repair_failing_verifier': return 'investigate the failing verifier and rerun it after repair'
    case 'resolve_evidence_integrity': return 'resolve the current evidence integrity or freshness issue'
  }
}

function frozenEvidenceCommand(
  requirement: TaskContractV1['acceptance'][number] | undefined,
): string | null {
  const verification = requirement?.verification
  if (!verification?.executable_id || !verification.argv?.length) return null
  try {
    return formatArgvAsCommand([verification.executable_id, ...verification.argv])
  } catch {
    return null
  }
}

function missingEvidenceHint(
  plan: CriterionEvidenceResultV1['proof_plan'],
  requirement: TaskContractV1['acceptance'][number] | undefined,
): string {
  if (plan === 'run_frozen_verifier') {
    const command = frozenEvidenceCommand(requirement)
    return command ? `; required evidence: run the frozen verifier \`${singleLineEvidence(command, 160)}\`` : ''
  }
  if (plan === 'propose_focused_check') {
    return '; required evidence: no executable witness is bound yet; restate this behavior as a concretely checkable requirement (an exact test command, or a named file/path with the expected content)'
  }
  return ''
}

function needsBehavioralCheck(item: CriterionEvidenceResultV1): boolean {
  return item.required && item.status === 'missing' && item.proof_plan === 'propose_focused_check'
}

function appendCriterionEvidenceSummary(
  answer: string,
  evidence?: readonly CriterionEvidenceResultV1[],
  omitted = 0,
  contract?: TaskContractV1,
  focusedVerificationNeeded = false,
): string {
  if (!evidence?.length) return answer
  const statusText: Record<CriterionEvidenceResultV1['status'], string> = {
    satisfied: 'current host-accepted evidence matches the frozen verifier',
    missing: 'no current criterion-bound evidence is available',
    unknown: 'evidence could not be validated',
    failed: 'the criterion verifier failed',
    not_required: 'optional criterion; not required for completion',
  }
  const lines = [
    'Host criterion evidence (per-criterion report; overall completion status is unchanged):',
    ...evidence.map((item) => {
      const missingBindingAfterCheck = focusedVerificationNeeded && needsBehavioralCheck(item)
      const label = `- ${singleLineEvidence(item.description, missingBindingAfterCheck ? 320 : 180)} [${singleLineEvidence(item.requirement_id, 80)}]`
      if (missingBindingAfterCheck) {
        return `${label}: No accepted check is bound to this requirement. ${UNBOUND_VERIFICATION_ACTION}`
      }
      const requirement = contract?.acceptance.find(candidate => candidate.id === item.requirement_id)
      if (requirement?.verification.target?.startsWith('foreground-line:v1:') && item.status === 'missing') {
        return `${label}: The captured output did not establish the requested line. Compare the file with the exact text and check for extra spaces or lines before repeating any operation.`
      }
      const proof = missingEvidenceHint(item.proof_plan, requirement)
      return `${label}: ${statusText[item.status]}; next: ${proofPlanLabel(item.proof_plan)}${proof}.`
    }),
  ]
  if (omitted > 0) lines.push(`- ${omitted} additional criterion result(s) omitted.`)
  return `${answer}\n\n${lines.join('\n')}`
}

/** Make the terminal answer agree with the host completion decision without changing that decision. */
function knownRedVerifierReceipt(
  receipt: BoundChatVerifierReceipt | null | undefined,
): receipt is BoundChatVerifierReceipt {
  return (
    receipt != null &&
    receipt.stale !== true &&
    Number.isInteger(receipt.exit_code) &&
    receipt.exit_code !== 0 &&
    typeof receipt.command === 'string' &&
    receipt.command.trim().length > 0
  )
}

/**
 * A later provider/network failure must not erase a known red check from the
 * terminal explanation. The terminal cause remains the later failure; this is
 * retained evidence, not a new success claim (TF-14).
 */
export function failureExplanationWithKnownVerifierState(
  answer: string,
  receipt: BoundChatVerifierReceipt | null | undefined,
): string {
  if (!knownRedVerifierReceipt(receipt)) return answer
  const command = singleLineEvidence(receipt.command, 160)
  if (answer.includes(command)) return answer
  const summary =
    typeof receipt.summary === 'string' && receipt.summary.trim().length > 0
      ? `: ${singleLineEvidence(receipt.summary, 240)}`
      : ''
  return [
    answer,
    '',
    `Known verification state at failure: "${command}" exited ${receipt.exit_code}${summary}.`,
    'This earlier red check remains part of the run evidence; the later failure does not turn it green.',
  ].join('\n')
}

type TerminalAnswerInput = {
  answer: string
  outcome: TerminalOutcome
  status: ChatResult['status']
  hasMutation: boolean
  checkReview?: ReturnType<typeof checkFollowUp>
  requiredExecutionBlocked?: boolean
  requiredVerifierFailure?: CompletionDecision['requiredVerifierFailure']
  task: string
  implementation: boolean
  toolCallLog: ChatTerminalSnapshot['evidence']['observability']['toolCallLog']
  verifierReceipt?: BoundChatVerifierReceipt | null | undefined
  currentCheckReceipts?: ChatTerminalSnapshot['outcome']['currentCheckReceipts'] | undefined
  selectedVerifierReceipts?: readonly BoundChatVerifierReceipt[]
  preservedUnverifiedCandidate?: {
    candidate: string
    artifactRefs: readonly string[]
  }
  acceptanceEvidence?: readonly CriterionEvidenceResultV1[]
  acceptanceEvidenceOmitted?: number
  contract?: TaskContractV1
  finalRevision?: FinalRevisionWitnessV1
}

function formatTerminalDelivery(input: TerminalAnswerInput): { answer: string; focusedVerificationNeeded?: true } {
  const guidance = input.status === 'completed' && input.outcome === 'UNVERIFIED_PATCH' &&
    (input.hasMutation || input.implementation || requestsBehaviorVerification(input.task)) &&
    input.finalRevision?.status !== 'stale' && input.answer.trim() &&
    !satisfiesRequestedBareJsonAnswer(input.answer, input.task)
    ? describeSelectedVerifierResults(input.selectedVerifierReceipts ?? [], input.acceptanceEvidence ?? [], input.hasMutation)
    : undefined
  return {
    answer: formatTerminalAnswerForOutcome(input, guidance),
    ...(guidance?.focusedVerificationNeeded ? { focusedVerificationNeeded: true } : {}),
  }
}

function describeSelectedVerifierResults(
  receipts: readonly BoundChatVerifierReceipt[],
  criteria: readonly CriterionEvidenceResultV1[],
  hasMutation: boolean,
): { status: string; focusedVerificationNeeded: boolean } | undefined {
  if (!criteria.some(needsBehavioralCheck)) return undefined

  const subject = hasMutation ? 'current changes' : 'current workspace'
  const completedChecks = new Map<string, string>()
  const noPassingTests = new Set<string>()
  const failedChecks = new Map<string, number>()
  const latest = new Map<string, BoundChatVerifierReceipt>()
  for (const receipt of receipts) {
    if (receipt.authority !== true || receipt.stale !== false) continue
    const key = JSON.stringify([verifierExecutionFingerprint(receipt.command), receipt.executionContext ?? null,
      receipt.working_directory ?? null, receipt.environment_policy ?? null])
    const previous = latest.get(key)
    if (previous?.order && receipt.order && previous.order.sessionId === receipt.order.sessionId &&
      previous.order.seq > receipt.order.seq) continue
    latest.set(key, receipt)
  }
  // A newer red or zero-pass attempt supersedes an earlier green before the
  // display filters outcomes. Current diagnostic history is not covering proof.
  for (const receipt of latest.values()) {
    const command = JSON.stringify(singleLineEvidence(redactSecrets(receipt.command), 160))
    if (receipt.exit_code !== 0) {
      failedChecks.set(command, receipt.exit_code)
      continue
    }
    const total = receipt.tests_total
    const skipped = receipt.tests_skipped
    const passed = receipt.tests_passed
    if (passed === 0 || total === 0 || (total !== undefined && total === skipped)) {
      noPassingTests.add(command)
      continue
    }
    if (total === undefined || skipped === undefined || total <= skipped) continue
    if (passed === undefined) {
      // A package-manager receipt can attest the process exit without an exact pass count.
      completedChecks.set(command, `${command} exited 0 on the ${subject}. Its receipt does not record a pass count.`)
    } else if (passed > 0 && passed <= total - skipped && receipt.tests_failed === 0) {
      completedChecks.set(command, `Passing tests were recorded for ${command} on the ${subject}. The receipt records ${passed} passed and ${skipped} skipped.`)
    }
  }

  const messages = [...completedChecks.values()]
  for (const command of noPassingTests) {
    messages.push(`${command} exited 0 and recorded no passing tests.`)
  }
  for (const [command, exitCode] of failedChecks) {
    messages.push(`${command} most recently returned exit status ${exitCode} on the ${subject}.`)
  }
  if (messages.length === 0) return undefined
  const focusedVerificationNeeded = completedChecks.size > 0 && noPassingTests.size === 0 && failedChecks.size === 0
  if (focusedVerificationNeeded) {
    messages.push('Babel could not establish that the checks prove the requested behavior.')
  }
  return { status: messages.join(' '), focusedVerificationNeeded }
}

const COUNT_KEYS = { passed: 'tests_passed', failed: 'tests_failed', skipped: 'tests_skipped', total: 'tests_total' } as const
type TestCount = keyof typeof COUNT_KEYS
const countTerms: Record<TestCount, RegExp> = {
  passed: /\bpass(?:es|ed|ing)?\b/i,
  failed: /\bfail(?:s|ed|ing|ures?)?\b/i,
  skipped: /\bskip(?:s|ped|ping)?\b/i,
  total: /\btotal\b/i,
}
const testCountFields = Object.keys(COUNT_KEYS) as TestCount[]

/** A count is an independent fact. Success alone cannot supply a number. */
function requestedTestCounts(task: string): readonly TestCount[] {
  const request = task.replace(/\btests?[_-]?(passed|failed|skipped|total)\b/gi, 'count $1')
  if (!/\b(?:tests?|checks?|passed|failed|skipped|suite)\b/i.test(request)) return []
  const requested = testCountFields.filter(name => countTerms[name].test(request))
  if (requested.length < 2 &&
      !/\b(?:how many|counts?|number of|totals|total (?:tests?|checks?)|tests? total|statistics|stats|breakdown)\b/i.test(request)) return []
  if (requested.length) return requested
  return /\b(?:counts|statistics|stats|breakdown)\b/i.test(request) ? testCountFields : ['total']
}

function checkReportFields(task: string, answer: string) {
  const kind = requestedChatJsonKind(task)
  const array = kind === 'array' || /\bjson\s+array\b/i.test(task)
  const code = /\bexit[_ -]?(?:code|status)\b/i.test(task)
  const pass = /\b(?:passed|pass|failed|fail|success|successful)\b/i.test(task)
  const status = /\bstatus\b/i.test(task.replace(/\bexit status\b/gi, ''))
  const command = /\bcommand\b/i.test(task)
  const counts = requestedTestCounts(task)
  const json = Boolean(kind || /(?<![.\w])json\b/i.test(task) || /^\s*(?:\[|\{)/.test(answer))
  const generic = !code && !pass && !status && !counts.length
  return { array, json, code: code || generic, pass: pass || generic, command, status,
    counts, snake: /\b(?:exit_code|tests_(?:total|passed|failed|skipped))\b/i.test(task) }
}

type CheckResult =
  | { command: string, exitCode: number, receipt?: BoundChatVerifierReceipt }
  | { command: null, exitCode: null, receipt?: never, status: 'unverified' | 'blocked' | 'cancelled' }

/** Rebuild check reports from known fields. No model-supplied result is copied. */
function renderCheckReport(fields: ReturnType<typeof checkReportFields>, results: CheckResult[]) {
  const rows = results.map(result => {
    const { command, exitCode, receipt } = result
    const passed = exitCode === null ? null : exitCode === 0
    const row: Record<string, string | boolean | number | null> = {}
    if (fields.command || results.length > 1) row.command = command === null ? null : redactSecrets(command)
    if (result.exitCode === null) row.status = result.status
    else if (fields.status) row.status = passed ? 'passed' : 'failed'
    if (fields.pass) row.passed = passed
    if (fields.code) row[fields.snake ? 'exit_code' : 'exitCode'] = exitCode
    for (const count of fields.counts) {
      const name = fields.snake ? 'tests_' + count : 'tests' + count[0]!.toUpperCase() + count.slice(1)
      row[name] = receipt?.[COUNT_KEYS[count]] ?? null
    }
    return row
  })
  return JSON.stringify(fields.array || rows.length > 1 ? rows : rows[0])
}

// Model prose is not a receipt. When reporting a check result, answer
// from the same current host evidence used to settle the turn.
function observedCheckAnswer(input: TerminalAnswerInput): string | undefined {
  const fields = checkReportFields(input.task, input.answer)
  if (fields.json && input.outcome === 'AGENT_FAILURE' && input.requiredVerifierFailure) {
    const result = input.requiredVerifierFailure
    const receipt = input.verifierReceipt
    const current = receipt?.command === result.command && receipt.exit_code === result.exitCode &&
      receipt.authority === true && receipt.stale === false
    return renderCheckReport(fields, [{ ...result, ...(current ? { receipt } : {}) }])
  }
  if (input.outcome !== 'VERIFIED_COMPLETE' && input.outcome !== 'NO_CHANGE_REQUIRED') return
  const check = requestedCheckReport(input.task)
  const selected = check?.commands.length && input.currentCheckReceipts
    ? selectRequestedChecks(check.commands, input.currentCheckReceipts())
    : input.selectedVerifierReceipts?.length ? input.selectedVerifierReceipts :
      input.verifierReceipt ? [input.verifierReceipt] : []
  if (!selected.length || selected.some(receipt => receipt.authority !== true || receipt.stale !== false ||
      !receipt.boundRevision || receipt.exit_code !== 0 || receipt.tests_failed || receipt.tests_passed === 0 ||
      receipt.tests_total === 0 || (receipt.tests_total !== undefined && receipt.tests_total === receipt.tests_skipped))) return
  if (fields.json && (!input.hasMutation || requestedCheckReport(input.task))) {
    return renderCheckReport(fields, selected.map(receipt => ({ command: receipt.command, exitCode: receipt.exit_code, receipt })))
  }
  if (satisfiesRequestedBareJsonAnswer(input.answer, input.task)) return
  const contradictsCheck = /\b(?:tests?|suite|checks?|verification|npm test) (?:have )?(?:failed|did(?: not|n['’]t) (?:run|pass))\b|\bexit(?:ed)?(?: with)?(?: code| status)?\s*[:=]?\s*-?[1-9]\d*\b|\b(?:could(?: not|n['’]t)|did(?: not|n['’]t)|unable to) (?:run|verify|test|execute)\b/i.test(input.answer)
  const contradictsEdit = input.hasMutation &&
    /\b(?:no (?:edits?|changes?|files?) (?:were |was )?(?:made|modified|changed)|(?:did not|didn['’]t|could not) (?:edit|change|modify|update|fix))\b/i.test(input.answer)
  // Plain execution requests are also host reports. Preserve a separate
  // explanation or review when one was requested.
  const resultOnly = !input.hasMutation && requestedCheckReport(input.task) &&
    !/\b(?:why|diagnose|explain|review|describe|investigate|analyze|inspect|compare|recommend|suggest|which|where|cause)\b/i.test(input.task)
  if (!resultOnly && !contradictsCheck && !contradictsEdit) return
  const facts = selected.map(receipt => {
    const summary = JSON.stringify(singleLineEvidence(redactSecrets(receipt.command), 160)) + ' passed with exit code 0.'
    const counts = fields.counts.map(count => count + ': ' + (receipt[COUNT_KEYS[count]] ?? 'unavailable'))
    return counts.length ? summary + ' Test counts — ' + counts.join(', ') + '.' : summary
  })
  if (input.hasMutation) {
    const paths = [...new Set(input.toolCallLog.flatMap(confirmedMutationPaths))]
    const labels = paths.slice(0, 20).map(path => JSON.stringify(singleLineEvidence(redactSecrets(path))))
    facts.unshift(labels.length ? 'Recorded changes to ' + labels.join(', ') + '.' : 'Babel recorded a workspace change.')
  }
  return facts.join('\n')
}

function formatTerminalAnswerForOutcome(
  input: TerminalAnswerInput,
  guidance?: ReturnType<typeof describeSelectedVerifierResults>,
): string {
  const unverifiedTerminal = input.status === 'completed' && input.outcome === 'UNVERIFIED_PATCH'
  const blockedRecovery = input.status === 'blocked' && input.outcome === 'BLOCKED_POLICY'
  const decisionDeferral = input.outcome === 'NEEDS_HUMAN_DECISION'
  const observed = observedCheckAnswer(input)
  if (observed) return observed
  // A client may display the bare JSON without our envelope. No claimed
  // success may leak through that path when the verifier never ran.
  const report = checkReportFields(input.task, input.answer)
  if (report.json && requestedCheckReport(input.task)) {
    return renderCheckReport(report, [{
      command: null, exitCode: null,
      status: input.outcome === 'CANCELLED' ? 'cancelled' : input.status === 'blocked' ? 'blocked' : 'unverified',
    }])
  }
  if (input.outcome === 'BLOCKED_POLICY' && !input.hasMutation && onlyDeniedCommands(input.toolCallLog)) {
    return 'The requested operation was denied before execution. Babel recorded no workspace changes.'
  }
  if (!input.answer.trim() || satisfiesRequestedBareJsonAnswer(input.answer, input.task)) {
    return input.answer
  }
  if (input.outcome === 'AGENT_FAILURE' && input.requiredVerifierFailure) {
    const { command, exitCode } = input.requiredVerifierFailure
    const display = JSON.stringify(singleLineEvidence(redactSecrets(command), 160))
    return [
      `Required verification failed. ${display} exited ${exitCode}. Babel recorded no workspace edits.`,
      '',
      'Unverified model response:',
      '---',
      input.answer,
    ].join('\n')
  }
  const denied = blockedRecovery && hasDeniedEdit(input.toolCallLog)
  if (!input.hasMutation && (input.implementation || denied) &&
      (denied || input.outcome === 'AGENT_FAILURE' || (unverifiedTerminal && input.finalRevision?.status !== 'stale'))) {
    const explanation = denied
      ? 'The requested edit was denied. The repair remains incomplete.'
      : 'Babel could not confirm that the current workspace already satisfies the requested change.'
    const facts = [
      `Completion status: ${input.outcome}.`,
      'Babel recorded no workspace edits.',
      explanation,
      guidance?.status,
    ].filter(Boolean).join('\n')
    const report = appendCriterionEvidenceSummary(
      facts, input.acceptanceEvidence, input.acceptanceEvidenceOmitted, input.contract, guidance?.focusedVerificationNeeded,
    )
    return [report, '', 'Unverified model response:', '---', input.answer].join('\n')
  }
  if (input.status === 'failed') {
    return failureExplanationWithKnownVerifierState(input.answer, input.verifierReceipt)
  }
  if (input.finalRevision?.status === 'stale') {
    return [
      UNVERIFIED_COMPLETION_MARKER,
      'The accepted proof is stale: inspected files changed after the check and before publication, so task completion is not certified.',
      input.finalRevision.stale_paths.length > 0
        ? `Changed after the accepted proof: ${input.finalRevision.stale_paths.slice(0, 20).join(', ')}.`
        : 'Changed after the accepted proof: workspace bytes could not be attributed to a specific path.',
      'These are user-owned worktree bytes; inspect them and rerun the required verifier before treating the result as current.',
      '',
      'Model response (retained as an unverified report):',
      '---',
      input.answer,
    ].join('\n')

  }
  if (decisionDeferral) {
    return input.acceptanceEvidence?.length
      ? appendCriterionEvidenceSummary(
          input.answer,
          input.acceptanceEvidence,
          input.acceptanceEvidenceOmitted,
          input.contract,
        )
      : input.answer
  }
  if (unverifiedTerminal && !input.hasMutation && requestedCheckReport(input.task) &&
      !input.answer.startsWith(UNVERIFIED_COMPLETION_MARKER)) {
    const facts = [
      UNVERIFIED_COMPLETION_MARKER,
      'Requested verification remains unconfirmed. Review the observed checks and their coverage; obtain any missing evidence within the task\'s permissions.',
      guidance?.status ?? describeUnverifiedVerifierStatus(input.toolCallLog),
    ].join('\n')
    return [
      appendCriterionEvidenceSummary(facts, input.acceptanceEvidence, input.acceptanceEvidenceOmitted,
        input.contract, guidance?.focusedVerificationNeeded),
      '',
      'Unverified model response:',
      '---',
      input.answer,
    ].join('\n')
  }
  if (unverifiedTerminal && !input.hasMutation && !input.answer.startsWith(UNVERIFIED_COMPLETION_MARKER)) {
    return [UNVERIFIED_COMPLETION_MARKER,
      'Babel could not verify the requested answer against current workspace evidence.',
      '', 'Unverified model response:', '---', input.answer].join('\n')
  }
  if ((!unverifiedTerminal && !blockedRecovery) || !input.hasMutation) return input.answer

  const focusedVerificationNeeded = guidance?.focusedVerificationNeeded ?? false
  const verificationStatus = [
    guidance?.status ?? describeUnverifiedVerifierStatus(input.toolCallLog),
    input.checkReview?.snapshot ? 'Babel ran this check on a private copy of the current local test inputs.' : '',
    input.checkReview?.failure, input.checkReview?.unavailable,
  ].filter(Boolean).join(' ')
  const artifactRefs = collectConfirmedMutationArtifactPaths(input.toolCallLog)
  const blockedAnswerLabel = input.requiredExecutionBlocked
    ? 'Babel execution status:'
    : 'Model response (task remains blocked):'
  if (blockedRecovery && input.preservedUnverifiedCandidate) {
    const confirmedRefs = new Set(artifactRefs)
    const retainedRefs = input.preservedUnverifiedCandidate.artifactRefs
      .filter(ref => confirmedRefs.has(ref))
    if (retainedRefs.length > 0 && input.preservedUnverifiedCandidate.candidate.trim()) {
      return formatPreservedUnverifiedTerminalAnswer({
        authorityReason: [
          'Completion status: BLOCKED_POLICY.',
          `A policy or recovery boundary stopped this attempt: ${singleLineEvidence(input.answer)}`,
          verificationStatus,
        ].join('\n'),
        retainedCandidate: input.preservedUnverifiedCandidate.candidate,
        artifactRefs: retainedRefs,
      })
    }
  }
  if (blockedRecovery && artifactRefs.length === 0) {
    return [
      'Completion status: BLOCKED_POLICY.',
      'A policy or recovery boundary stopped this attempt; task completion is not certified.',
      'The host recorded a mutation but could not provide an enumerated artifact path.',
      '',
      blockedAnswerLabel,
      '---',
      input.answer,
      '',
      'Verification status:',
      verificationStatus,
    ].join('\n')
  }
  const recoveryOnly = artifactRefs.length > 0 && isRecoveryOnlyPlaceholder(input.answer)
  const lines = [
    unverifiedTerminal ? UNVERIFIED_COMPLETION_MARKER : 'Completion status: BLOCKED_POLICY.',
    unverifiedTerminal
      ? 'The required task-acceptance evidence was not established; task completion is not certified.'
      : 'A policy or recovery boundary stopped this attempt; task completion is not certified.',
  ]
  if (artifactRefs.length > 0) {
    const shown = artifactRefs.slice(0, 20)
    lines.push('', `Paths with recorded confirmed mutations (final workspace state not re-checked): ${shown.map(path => JSON.stringify(singleLineEvidence(path))).join(', ')}${artifactRefs.length > shown.length ? `, and ${artifactRefs.length - shown.length} more` : ''}`)
  }
  const untested = untestedPathsAfterLastGreenVerifier(input.toolCallLog)
  if (unverifiedTerminal && artifactRefs.length > 0 && untested.length > 0) {
    lines.push('', `Modified after the last passing verifier (not covered by that result): ${untested.slice(0, 20).map(path => JSON.stringify(singleLineEvidence(path))).join(', ')}. These worktree changes are retained, not deleted; rerun the verifier to cover them.`)
  }
  if (unverifiedTerminal && !recoveryOnly) {
    lines.push('', 'Verification status:', verificationStatus)
    const hostReport = appendCriterionEvidenceSummary(
      lines.join('\n'), input.acceptanceEvidence, input.acceptanceEvidenceOmitted, input.contract, focusedVerificationNeeded,
    )
    return [hostReport, '', 'Unverified model response:', '---', input.answer].join('\n')
  }
  if (recoveryOnly) {
    lines.push('', 'Host-grounded delivery summary:',
      `The host recorded confirmed file changes to: ${artifactRefs.map(path => JSON.stringify(singleLineEvidence(path))).join(', ')}.`,
      verificationStatus)
  } else {
    lines.push('', blockedAnswerLabel, '---', input.answer)
    lines.push('', 'Verification status:', verificationStatus)
  }
  return appendCriterionEvidenceSummary(lines.join('\n'), input.acceptanceEvidence, input.acceptanceEvidenceOmitted, input.contract, focusedVerificationNeeded)
}

function replaceLastMatchingAssistantAnswer(
  conversation: ChatTerminalSnapshot['presentation']['conversation'],
  original: string,
  replacement: string,
): void {
  if (original === replacement) return
  const message = conversation.at(-1)
  if (message?.role === 'assistant' && message.content === original) message.content = replacement
}

/** Immutable terminal inputs plus the mutable evidence objects used by existing finalizers. */
export interface ChatTerminalSnapshot {
  context: {
    options: Pick<ChatEngineOptions, 'projectRoot' | 'task' | 'model'>
    executionProfile: ChatExecutionProfile
    taskClass: ChatTaskClass
    engineRunId: string
    engineRunDir: string
    turnIndex: number
    turnId: string | null
    taskContract: TaskContractV1 | undefined
    acceptedOperation?: import('../config/chatTaskClass.js').TaskOperation | undefined
    directedArtifact?: boolean
    modelLedAuto?: boolean
    presentationOnly?: boolean
    conditionalRepairCommand?: string | null | undefined
  }
  outcome: {
    hasMutation: boolean
    readOnly: boolean
    budgetExceeded: boolean
    terminatingLimiter: ChatRunLimiter | null
    terminalLimiterReason: string | null
    currentCheckReceipts?: () => readonly BoundChatVerifierReceipt[]
    lastVerifierReceipt: BoundChatVerifierReceipt | null
    gatePolicy: VerificationPolicy | null
    lastCriticReceipt: import('./diffCritic.js').DiffCriticVerdict | null
    verifierTampered: boolean
    writeCount: number
  }
  presentation: {
    accountingWarnings?: string[]
    conversation: import('./chatToolDefinitions.js').ChatMessage[]
    cachedSystemPromptNative: string | null
    playbookId: string | null
    dedupeHitCount: number
    lastRequestPromptTokens: number | null
    lastRequestCompletionTokens: number | null
    lastRequestModelId: string | null
    currentTurnTelemetry: ChatTurnTelemetryCollector | null
    lastTurnTelemetry: ChatTurnTelemetryRecord | null
  }
  evidence: {
    sessionEvents: SessionEventLog
    policyEventLog: PolicyEventLog
    observability: ObservabilityHandles
  }
  allowance: {
    limits: ChatEngineLimits
    postWriteRepairWallCapMs: number | null
    criticRepairCostCapUsd: number | null
    taskCostBaselineUsd: number
  }
}
/** Terminal mutations stay behind explicit effects owned by the engine. */
export interface ChatTerminalEffects {
  decideCompletion: (
    requested: TerminalOutcome | 'PLAN_COMPLETE',
    hasMutation: boolean,
    /** Publication-time final-revision witness for no-change/read-only claims. */
    finalRevision?: FinalRevisionWitnessV1,
    requireNoChangeAcceptance?: boolean,
  ) => ReturnType<ExecutorKernel['completion']['decide']> & {
    /** Presentation-only receipts selected as current proof of the required commands. */
    selectedVerifierReceipts?: readonly BoundChatVerifierReceipt[]
  }
  settleActiveExecution: () => void
  finalizeTurn: (
    outcome: TerminalOutcome | undefined,
    status: ChatResult['status'],
    reason: TerminalReason | undefined,
    response?: ThreadTerminalResponse,
    extras?: FinalizeParityTurnExtras,
  ) => FinalizeParityTurnResult
  storeTelemetry: (record: ChatTurnTelemetryRecord | null) => void
  setLimiter: (limiter: ChatRunLimiter, reason: string) => void
  setBudgetExceeded: () => void
  isSubmissionCurrent: (generation: number) => boolean
  currentTaskCostUsd: () => number
  persistTaskCostBaseline: () => void
}
export type ChatTerminalInput = {
  snapshot: ChatTerminalSnapshot
  effects: ChatTerminalEffects
}
export type ChatStreamDoneExtra = {
  /** Host-owned winning continuation decision; does not certify fulfillment. */
  stopRequest?: import('../runtime/run-control.js').StopRequest
  /** Controller-only deferral; never accepted as a model tool argument. */
  needsHumanDecision?: boolean
  decisionContext?: ThreadDecisionContext
  blockedReport?: BlockedReport | null
  verifierTampered?: boolean
  criticReceipt?: import('./diffCritic.js').DiffCriticVerdict | null
  reason?: TerminalReason
  /** Host-captured, revision-bound answer preserved only for an honest blocked terminal. */
  preservedUnverifiedCandidate?: {
    candidate: string
    artifactRefs: readonly string[]
  }
}

/** A recorded, successful source read (detail text is not required here). */
function inspectionSupported(
  log: ChatTerminalSnapshot['evidence']['observability']['toolCallLog'],
  targets: readonly string[] | undefined,
  projectRoot: string,
  task: string,
  answer?: string,
): boolean {
  const wantsEnd = /\b(?:last|final|tail|end of|most recent)\b/i.test(task)
  const wantsWhole = /\b(?:entire|whole|every line|all lines|from start to finish)\b/i.test(task)
  const physicalName = (target: string) => {
    const normalized = resolve(projectRoot, target.replace(/\\/g, '/'))
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized
  }
  const selected = new Set(targets?.map(physicalName))
  const reads: string[] = []
  const currentReads: Array<(typeof log)[number]> = []
  for (const entry of log) {
    if ((entry.tool !== 'read_file' && entry.tool !== 'read_range') || entry.error ||
        (entry.exit_code !== undefined && entry.exit_code !== 0) || entry.detail === 'read_limit' ||
        entry.detail === 'cached' || (selected.size && !selected.has(physicalName(entry.target))) ||
        entry.simulated || entry.preDispatchNoEffect) continue
    if (entry.readCoverage && ((wantsEnd && !entry.readCoverage.reachesEnd) ||
        (wantsWhole && !entry.readCoverage.completeFile))) continue
    if (entry.read_revision_hash) {
      if (hashFinalRevisionFile(projectRoot, entry.target) !== entry.read_revision_hash) continue
      currentReads.push(entry)
    } else if (entry.readCoverage) continue
    reads.push(entry.target)
  }
  if (answer !== undefined && !matchesRequestedLiteral(task, answer, currentReads)) return false
  if (!targets) return true
  for (const read of log.flatMap(delegatedInspectionReads)) {
    if (hashFinalRevisionFile(projectRoot, read.path) === read.digest) reads.push(read.path)
  }
  if (!targets.length) return reads.length > 0
  return targets.every(target => reads.some(path => physicalName(path) === physicalName(target)))
}

const REPOSITORY_EXPLANATION = /\b(explain|describe|summari[sz]e|review|audit|analy[sz]e|overview|what|how|why|tell\s+me\s+about)\b/i
const REPOSITORY_SUBJECT = /\b(repo(?:sitory)?|codebase|project|source|files?|modules?|packages?|readme|architecture|implementation|functions?|classes?|tests?|workspace)\b/i
const CHECK_REPORT = /\b(?:(?:(?:project|current|latest|full)\s+)*tests?(?:\s+suite)?\s+(?:results?|outputs?|outcomes?|passed|failed)|(?:results?|outputs?|outcomes?)\s+of\s+(?:the\s+)?tests?)\b/gi
const NAMED_INSPECTION_PATH = /(?:^|[\s`"'(])((?:\.{0,2}\/)?(?:[\w.-]+\/)*[\w-][\w.-]*\.[A-Za-z][A-Za-z0-9]{0,11})(?=[\s`"'),:;!?]|$)/g
const PRIOR_DEVELOPER_EDIT = /^(?:i|we)\s+(?:(?:just|already|have)\s+){0,2}(?:edited|changed|updated|added|removed|fixed|modified|wrote)\s+([`"']?)[\w./-]+\1$/i

/** Named targets require their own reads. A general explanation needs an
 * explanatory verb and a repository subject in the same clause. */
function repositoryInspectionTargets(task: string, hasCheckedResults: boolean): string[] | undefined {
  if (isConversationalTurnText(task)) return undefined
  const { activeProse } = inferFreshTaskAcceptance(task)
  const clauses = activeProse.flatMap(line => splitProse(line, /[.!;](?=\s|$)/)).flatMap(clause => {
    if (PRIOR_DEVELOPER_EDIT.test(clause)) return []
    const parts = verificationRequestParts(clause)
    if (!parts) return [clause]
    const inspected = parts.map(part => ({ part, verifier: verifierCommandInPart(part) }))
    if (!inspected.some(item => item.verifier)) return [clause]
    return inspected.flatMap(({ part, verifier }) => verifier ? (verifier.followUp ? [verifier.followUp] : []) : [part])
  }).map(clause => stripScopedEditProhibitions(clause).replace(/https?:\/\/\S+/gi, ''))
  const paths = [...new Set(clauses.flatMap(clause => [...clause.matchAll(NAMED_INSPECTION_PATH)].map(match => match[1]!)))]
  // A quoted passage can mention a repository subject without asking us
  // to inspect it. Keep named paths and separate follow-up instructions.
  const subjects = clauses.flatMap(clause => clause.split(/(?<=[.!?]["”])\s+/u))
    .map(clause => /[:：]\s*["“]/u.test(clause) ? stripQuotedTaskEvidence(clause) : clause)
  return paths.length || subjects.some(clause => REPOSITORY_EXPLANATION.test(clause) &&
    REPOSITORY_SUBJECT.test(hasCheckedResults ? clause.replace(CHECK_REPORT, '') : clause))
    ? paths : undefined
}

/** Shared wording projection for completion evidence. Execution uses its own admission path. */
function verificationRequestParts(clause: string): string[] | undefined {
  const directive = stripTaskRequestPrefix(clause.trim().replace(/^(?:[-*+•]|\d+[.)])\s+/, ''))
  const list = /^(?:(?:then|also|finally)\s+)?(?:run|execute|verify(?:\s+.{1,120}?)?\s+(?:by running|with|via|using|that))\s+(.+)$/i.exec(directive)?.[1]
  return list ? splitProse(list, /,\s+|\s+(?:and|then|followed by|&&)\s+/i) : undefined
}

function verifierCommandInPart(part: string): { command?: string; followUp?: string } | undefined {
  const text = part.replace(/^(?:(?:and|also|then|finally)\s+)*(?:(?:run|execute|running|executing)\s+)?/i, '')
  const [head, ...tail] = splitProse(text, /\s+(?=(?:before|after|to verify|pass(?:es)?)\b)/i)
  if (!head) return undefined
  const command = head.replace(/^`([^`]+)`$/, '$1')
  // Retain explicit commands such as a package build as obligations even
  // if they are inadmissible or cannot prove a code change.
  const commandShape = head !== command || startsWithCommand(command) ||
    /^(?:echo|printf|pwd|cd|type)\b|^(?:\.{1,2})?\/|\s--?\w/i.test(command) ||
    classifyCommandSegment(command) !== 'unrecognized'
  const exact = isAuthoritativeVerifierCommand(command) ||
    (commandShape && parseForegroundCommandClause('run ' + head) !== null)
  if (!exact && !requestsProjectTests(`Run ${command}`)) return undefined
  const followUp = /^(?:before|after)\s+(.+)$/i.exec(tail.join(' '))?.[1]
  return { ...(exact ? { command } : {}), ...(followUp ? { followUp } : {}) }
}

/**
 * A request to perform a check is different from a question about that check.
 * This projection can only withhold success. It never authorizes execution.
 */
function requestedCheckReport(task: string): { commands: string[], fullSuite: boolean } | undefined {
  const prose = mandatoryVerifierProse(task, 'active_commands')
  const commands: string[] = []
  for (const clause of splitProse(prose, /\n|[;.!?](?=\s|$)/i)) {
    // Ellipsis in a coordinated list inherits the directive, including
    // across "then" and "followed by". A reporting clause is not a command.
    const parts = verificationRequestParts(clause) ??
      (/^(?:then|also|finally)\s+/i.test(clause) && commands.length ? [clause] : [])
    for (const part of parts) {
      const verifier = verifierCommandInPart(part)
      if (verifier?.command) commands.push(verifier.command)
      if (verifier?.followUp) {
        const next = verifierCommandInPart(verifier.followUp)
        if (next?.command) commands.push(next.command)
      }
    }
  }
  const fullSuite = requestsProjectTests(mandatoryVerifierProse(task, 'intent'))
  // The standalone native query is settled by its foreground criterion.
  // A query in a list must not erase the remaining command obligations.
  if (!fullSuite && commands.length === 1 &&
      isReadOnlyForegroundQuery(parseForegroundCommandClause('run ' + commands[0]) ?? [])) return undefined
  return commands.length || fullSuite || requestsBehaviorVerification(task) ? { commands, fullSuite } : undefined
}

/** Use the same directional command identity for settlement and reporting.
 * Select the latest matching evidence in request order, excluding incidental probes. */
function selectRequestedChecks(commands: string[], receipts: readonly BoundChatVerifierReceipt[]) {
  if (!commands.length) return receipts
  const selected = new Set<BoundChatVerifierReceipt>()
  const newestFirst = [...receipts].reverse()
  for (const command of commands) {
    const receipt = newestFirst.find(row => satisfiesVerifierRequirement(command, row.command))
    if (!receipt) return []
    selected.add(receipt)
  }
  return [...selected]
}

function observedAlternative(snapshot: ChatTerminalSnapshot): boolean {
  if (!snapshot.context.directedArtifact || snapshot.outcome.hasMutation) return false
  // An inspection alone cannot discharge an unconditional delivery. Only
  // an explicit branch allows the model to choose a no-edit result.
  const named = new Set<string>()
  const alternative = inferFreshTaskAcceptance(snapshot.context.options.task).activeProse
    .flatMap(line => splitProse(stripQuotedTaskEvidence(line), /[.!;](?=\s|$)/))
    .some(clause => {
      if (/\b(?:if|unless|otherwise)\b/i.test(clause)) {
        for (const part of splitProse(clause, /\s+and\s+/i)) {
          for (const { object } of scopedEditProhibitions(part)) {
            if (named.has(object)) return true
          }
        }
      }
      for (const match of clause.matchAll(NAMED_INSPECTION_PATH)) named.add(match[1]!)
      return false
    })
  if (!alternative) return false
  const log = snapshot.evidence.observability.toolCallLog
  const root = snapshot.context.options.projectRoot
  return !!root && hasInspectedNoChangeEvidence(log) && log.some(row =>
    !row.simulated && !row.error && !row.preDispatchNoEffect && row.read_revision_hash &&
    hashFinalRevisionFile(root, row.target) === row.read_revision_hash)
}

function implementationRequested(snapshot: ChatTerminalSnapshot): boolean {
  const { acceptedOperation, options, executionProfile, modelLedAuto, presentationOnly } = snapshot.context
  if (presentationOnly || executionProfile === 'plan' || observedAlternative(snapshot)) return false
  // Effective permissions may narrow execution, but they cannot replace an
  // implementation request with a successful informational answer.
  return (acceptedOperation !== undefined && acceptedOperation !== 'READ_ONLY' &&
    (!modelLedAuto || repositoryInspectionTargets(options.task, false) !== undefined)) ||
    requestsImplementation(options.task)
}

function onlyDeniedCommands(log: TerminalAnswerInput['toolCallLog']): boolean {
  const commands = log.filter(row => row.tool === 'run_command' || row.tool === 'test_run')
  return commands.length > 0 && commands.every(row => row.error === 'blocked')
}

function hasDeniedEdit(log: TerminalAnswerInput['toolCallLog']): boolean {
  return log.some(entry => entry.error === 'blocked' && isDirectMutationTool(entry.tool))
}

function hasRequestedCheckEvidence(
  snapshot: ChatTerminalSnapshot,
  requestedCheck: ReturnType<typeof requestedCheckReport>,
  counts: readonly TestCount[],
  condition?: ChatTerminalSnapshot['context']['conditionalRepairCommand'],
): boolean {
  const { projectRoot } = snapshot.context.options
  const verifier = snapshot.outcome.lastVerifierReceipt
  if (projectRoot) refreshChatVerifierReceiptStalenessSync(projectRoot, verifier)
  const greenCurrentVerifier = verifier?.authority === true && verifier.exit_code === 0 && verifier.stale === false
  // A command counts only for its owner and the current revision. A last
  // receipt is a compatibility fallback for hosts without ledger selection.
  if (!projectRoot || !greenCurrentVerifier || snapshot.outcome.verifierTampered) return false
  const receipts = snapshot.outcome.currentCheckReceipts?.() ?? [verifier]
  const passed = receipts.filter(receipt => {
    if (receipt !== verifier) refreshChatVerifierReceiptStalenessSync(projectRoot, receipt)
    return receipt.authority === true && receipt.exit_code === 0 && receipt.stale === false &&
      receipt.boundRevision && receipt.tests_total !== 0 && receipt.tests_passed !== 0 &&
      !receipt.tests_failed && (receipt.tests_total === undefined || receipt.tests_total !== receipt.tests_skipped)
  })
  if (condition !== undefined && (!condition || !passed.some(receipt =>
    matchesForegroundCommandLimit(condition, receipt.command, projectRoot, receipt.working_directory)))) {
    return false
  }
  const selected = selectRequestedChecks(requestedCheck?.commands ?? [], passed)
  if (!selected.length || selected.some(row => counts.some(count => !Number.isSafeInteger(row[COUNT_KEYS[count]]))) ||
      (requestedCheck?.fullSuite && !passed.some(row => classifyVerifierScope(row.command) === 'full'))) {
    return false
  }
  return true
}

/** No-edit work still needs positive evidence for its requested deliverable. */
export function normalizeInspectedNoChange(
  snapshot: ChatTerminalSnapshot,
  outcome: TerminalOutcome,
  answer?: string,
): TerminalOutcome {
  const { projectRoot, task } = snapshot.context.options
  if (snapshot.context.presentationOnly || snapshot.context.executionProfile === 'plan') return outcome
  const condition = snapshot.context.conditionalRepairCommand
  if (outcome !== 'VERIFIED_COMPLETE' && outcome !== 'UNVERIFIED_PATCH' && outcome !== 'NO_CHANGE_REQUIRED') return outcome
  const request = requestedCheckReport(task)
  const counts = requestedTestCounts(task)
  // The kernel already checks implementation proof. A separate request for
  // multiple runs or counts also needs evidence for each displayed result.
  const extraReport = request && (request.commands.length > 1 || counts.length > 0)
  if (snapshot.outcome.hasMutation) {
    if (outcome === 'VERIFIED_COMPLETE' && extraReport &&
        !hasRequestedCheckEvidence(snapshot, request, counts)) return 'UNVERIFIED_PATCH'
    return outcome
  }
  const conditional = condition !== undefined
  const log = snapshot.evidence.observability.toolCallLog
  const implementation = implementationRequested(snapshot)
  // A denied operation is not an inspection proving that no work is needed.
  // Keep a subsequent successful recovery eligible for ordinary settlement.
  if (onlyDeniedCommands(log)) {
    return 'BLOCKED_POLICY'
  }
  // A misclassified instruction must not become a successful inspection
  // solely because the model read the target before attempting a change.
  let failedEdit = -1
  for (const [index, entry] of log.entries()) {
    if (isDirectMutationTool(entry.tool) && (entry.error || entry.preDispatchNoEffect ||
        (entry.exit_code !== undefined && entry.exit_code !== 0))) failedEdit = index
  }
  if (failedEdit >= 0) {
    if (implementation || !isReadOnlyTaskFrame(task)) {
      return hasDeniedEdit(log) ? 'BLOCKED_POLICY' : 'UNVERIFIED_PATCH'
    }
    if (!answer || reportsOnlyAttempt(answer)) return 'UNVERIFIED_PATCH'
    // A refused, unsolicited write cannot invalidate an otherwise current
    // source observation for an explicit review. Require the host digest
    // for earlier reads. Never use them to settle a requested edit or hold.
    const evidence = log[failedEdit]?.error === 'blocked' && !withholdsTaskEffects(task)
      ? log.filter((entry, index) => index > failedEdit || Boolean(entry.read_revision_hash))
      : log.slice(failedEdit + 1)
    if (!projectRoot || !inspectionSupported(evidence,
        repositoryInspectionTargets(task, false) ?? [], projectRoot, task, answer)) {
      return 'UNVERIFIED_PATCH'
    }
  }
  const requestedCheck = conditional || !implementation || extraReport ? request : undefined
  // AUTO's capability envelope is not a claim that the user requested a
  // patch. A checked answer can settle with no change even though writing
  // was available. Grounding and the kernel still check observed effects.
  if (snapshot.context.modelLedAuto && !implementation && !conditional && !requestedCheck &&
      answer?.trim() && !isRecoveryOnlyPlaceholder(answer) && !reportsMissingResult(answer) &&
      (observedAlternative(snapshot) || !projectRoot || inspectionSupported(log, repositoryInspectionTargets(task, false), projectRoot, task, answer))) {
    return 'NO_CHANGE_REQUIRED'
  }
  if (outcome !== 'NO_CHANGE_REQUIRED' && !conditional && !requestedCheck) return outcome

  if (requestedCheck || conditional) {
    if (!hasRequestedCheckEvidence(snapshot, requestedCheck, counts, condition)) return 'UNVERIFIED_PATCH'
    if (conditional) return 'NO_CHANGE_REQUIRED'
  }
  if (implementation) {
    const verifier = snapshot.outcome.lastVerifierReceipt
    if (projectRoot && !requestedCheck) refreshChatVerifierReceiptStalenessSync(projectRoot, verifier)
    const greenCurrentVerifier = verifier?.authority === true && verifier.exit_code === 0 && verifier.stale === false
    if (!hasInspectedNoChangeEvidence(log) && !greenCurrentVerifier) return 'AGENT_FAILURE'
    // Only the kernel can confirm a frozen contract against the current
    // criterion graph. Neither an inspection nor a bare green is that proof.
    if (!snapshot.context.taskContract?.frozen || snapshot.outcome.verifierTampered) return 'UNVERIFIED_PATCH'
    return outcome
  }
  if (projectRoot && !inspectionSupported(log, repositoryInspectionTargets(task, requestedCheck !== undefined),
      projectRoot, task, answer))
    return 'UNVERIFIED_PATCH'
  if (answer !== undefined && !isConversationalTurnText(task) &&
      (!answer.trim() || isRecoveryOnlyPlaceholder(answer) || reportsMissingResult(answer))) return 'UNVERIFIED_PATCH'
  return outcome
}

// After an unsolicited edit is denied, a description of the attempt is
// not an answer to the inspection. Keep substantive diagnostic sentences
// even if the answer also acknowledges the refusal.
function reportsOnlyAttempt(answer: string): boolean {
  const statements = answer.trim().split(/[.!?;](?:\s+|$)|\n+/).filter(Boolean)
  return statements.every(statement => {
    const text = statement.trim().replace(/^(?:(?:sorry|unfortunately)[, ]+|(?:i|we|babel) (?:have |had )?)/i, '')
    return /^(?:attempted|tried|could(?:n['’]t| not)|can(?:not|['’]t)|unable to|was unable to|did(?:n['’]t| not)|not (?:allowed to|edited|modified|changed)|made no (?:changes|edits))\b/i.test(text) ||
      /^(?:(?:the |my |your )?(?:(?:requested|attempted|proposed|file|workspace) )?(?:permission|access|approval|edits?|write|changes?|modification|request|operation|action|tool)(?: (?:was|were|is|has been))? )?(?:denied|blocked|refused|rejected|not (?:allowed|permitted|granted|authorized))\b/i.test(text) ||
      /^(?:no (?:files?|changes?|edits?|modifications?|writes?)\b|(?:the )?(?:files?|workspace) (?:remain|remains|is|are) unchanged\b|left (?:the )?(?:files?|workspace) unchanged\b|done$)/i.test(text)
  })
}

// Only veto explicit admissions that the requested result is missing. Words
// such as "failed" in a diagnostic answer are not failure evidence here.
function reportsMissingResult(answer: string): boolean {
  if (/^(?:done|complete[d]?|all done|(?:i|we) (?:have )?(?:tried|attempted)(?: the requested (?:edit|change|task|operation))?)[.!]?$/i.test(answer.trim())) return true
  return /^(?:sorry[,!.]?\s*)?(?:(?:i|we|babel)\s+)?(?:could(?:n['’]t| not)|can(?:not|['’]t)|(?:was |am |were )?unable to|did(?:n['’]t| not))\s+(?:actually |fully )?(?:access|see|read|inspect|determine|identify|retrieve|find out|answer|complete|perform|make the requested)\b/i.test(answer.trim())
}

/** Finalize a completed stream through the kernel decision and durable parity owner. */
export function completeChatStream(
  input: ChatTerminalInput,
  answer: string,
  extra?: ChatStreamDoneExtra,
): ChatEvent {
  const { snapshot, effects } = input
  effects.settleActiveExecution()
  const hasMutation = snapshot.outcome.hasMutation
  const requiredExecution = !extra?.stopRequest && !extra?.reason && !extra?.needsHumanDecision &&
    !snapshot.outcome.budgetExceeded && !snapshot.outcome.verifierTampered && !extra?.verifierTampered &&
    (!snapshot.outcome.terminatingLimiter || snapshot.outcome.terminatingLimiter === 'stall') &&
    (!extra?.blockedReport || extra.blockedReport.reason_code === 'recovery_exhausted' ||
      extra.blockedReport.reason.startsWith('DENY_MISSING_AUTHORITY:'))
    ? requiredLocalExecutionBlock(snapshot.evidence.observability.toolCallLog, { final: true })
    : null
  const originalAnswer = answer
  if (requiredExecution) {
    answer = requiredExecution.answer
    extra = { ...extra, blockedReport: requiredExecution.blockedReport }
  }
  const needsHumanDecision = extra?.needsHumanDecision === true &&
    !snapshot.outcome.budgetExceeded && !snapshot.outcome.verifierTampered && !extra?.blockedReport && !extra?.verifierTampered
  const {
    needsHumanDecision: _privateDecision,
    decisionContext,
    stopRequest: stop,
    preservedUnverifiedCandidate,
    ...publicExtra
  } = extra ?? {}
  const stoppedOutcome: TerminalOutcome | undefined = stop?.kind === 'blocked' ? stop.reasonCode === 'permission_denied' ? 'BLOCKED_POLICY' : 'BLOCKED_EXTERNAL'
    : stop?.kind === 'budget_exhausted' ? 'BUDGET_EXHAUSTED' : stop?.kind === 'failed' ? 'AGENT_FAILURE'
    : stop?.kind === 'cancelled' || stop?.kind === 'superseded' ? 'CANCELLED' : undefined
  let requestedOutcome = stoppedOutcome ?? computeTerminalOutcome({
    readOnly: snapshot.outcome.readOnly,
    finalStatus: extra?.blockedReport
      ? 'blocked'
      : snapshot.outcome.budgetExceeded
        ? 'budget_exhausted'
        : 'completed',
    budgetExceeded: snapshot.outcome.budgetExceeded,
    lastVerifierReceipt: snapshot.outcome.lastVerifierReceipt,
    blockedReport: extra?.blockedReport,
    hasAnyWrites: hasMutation,
  })
  requestedOutcome = applyHonestTaskOutcomeToCompletion({
    contract: snapshot.context.taskContract,
    requestedOutcome,
    hasMutation,
    planMode: snapshot.context.executionProfile === 'plan',
  })
  if (needsHumanDecision && !stoppedOutcome) requestedOutcome = 'NEEDS_HUMAN_DECISION'
  requestedOutcome = normalizeInspectedNoChange(snapshot, requestedOutcome, answer)
  const planCompletion =
    snapshot.context.executionProfile === 'plan' &&
    !stoppedOutcome &&
    !needsHumanDecision &&
    !extra?.blockedReport &&
    !snapshot.outcome.budgetExceeded
  const implementation = implementationRequested(snapshot)
  const decision = effects.decideCompletion(
    planCompletion ? 'PLAN_COMPLETE' : requestedOutcome,
    hasMutation,
    publicationRevisionWitness(snapshot, planCompletion ? 'PLAN_COMPLETE' : requestedOutcome),
    (implementation || requestsBehaviorVerification(snapshot.context.options.task)) && snapshot.context.conditionalRepairCommand === undefined,
  )
  const decisionOutcome =
    decision.finalOutcome === 'PLAN_COMPLETE'
      ? 'UNVERIFIED_PATCH'
      : decision.finalOutcome
  if (decision.finalRevision) {
    try {
      writeFileSync(
        join(snapshot.context.engineRunDir, 'final_revision.json'),
        `${JSON.stringify(decision.finalRevision, null, 2)}\n`,
      )
    } catch {
      /* terminal evidence remains available in the completion decision */
    }
  }
  const terminalReason = resolveChatTerminalReason(
    input,
    decisionOutcome,
    extra?.blockedReport,
    extra?.reason ?? (stoppedOutcome && stop ? {
      code: stop.kind === 'budget_exhausted' ? 'budget_exhausted' : stop.kind === 'cancelled' || stop.kind === 'superseded' ? 'cancelled'
        : TerminalReasonCodeSchema.safeParse(stop.reasonCode).success ? stop.reasonCode as TerminalReasonCode : 'unknown',
      cause_class: null, detail: stop.reasonCode,
    } : requiredVerifierFailureReason(decision.requiredVerifierFailure)),
  )
  // R0-9: keep the tuple coherent. A read-only hard-cap that resolves a
  // `budget_exhausted` reason must not project `NO_CHANGE_REQUIRED` alongside
  // it. Exception: `verification_failed` legitimately pairs with
  // `UNVERIFIED_PATCH` on the completed path (the patch is recorded but not
  // verified); `outcomeFromReasonCode` carries the failed-path mapping
  // (AGENT_FAILURE), so the gate decision stays authoritative there.
  const reasonOutcome =
    terminalReason?.code && terminalReason.code !== 'verification_failed'
      ? outcomeFromReasonCode(terminalReason.code)
      : undefined
  const outcome = reasonOutcome ?? decisionOutcome
  const deliveryStatus = deliveryForOutcome(decision.delivery, outcome)
  const completionDecisionPayload = {
    requestedOutcome: decision.requestedOutcome,
    finalOutcome: outcome,
    allowed: decision.allowed,
    reason: decision.reason,
    evidenceRefs: decision.evidenceRefs,
    policyVersion: decision.policyVersion,
    ...(deliveryStatus ? { delivery: deliveryStatus } : {}),
    ...(decision.finalRevision ? { finalRevision: decision.finalRevision } : {}),
    ...(decision.stalePaths?.length ? { stalePaths: [...decision.stalePaths] } : {}),
    ...(decision.acceptanceEvidence ? { acceptanceEvidence: decision.acceptanceEvidence } : {}),
    ...(decision.acceptanceEvidenceOmitted !== undefined
      ? { acceptanceEvidenceOmitted: decision.acceptanceEvidenceOmitted }
      : {}),
    ...(terminalReason !== undefined
      ? {
          reasonCode: terminalReason.code,
          causeClass: terminalReason.cause_class,
        }
      : {}),
  }
  // P0-E: attach shadow later-succeeded summary before export (idempotent with buildResult).
  // P0-F: wire the derived OutcomeDimensions — the real receipt (its `stale`
  // flag was just refreshed against the live workspace by decideCompletion)
  // and the completion-gate result (the final outcome IS the gate decision).
  recordPolicyShadowSessionOutcome(snapshot.evidence.policyEventLog, {
    atTurn: snapshot.context.turnIndex,
    hasSuccessfulMutation: hasMutation,
    codingTaskPassed: isCodingTaskSuccess({
      terminalOutcome: outcome,
      hasSuccessfulMutation: hasMutation,
      verifierOk: snapshot.outcome.lastVerifierReceipt?.exit_code === 0,
      requireVerifier: false,
      declaredBlocked: Boolean(extra?.blockedReport),
      verifierReceipt: snapshot.outcome.lastVerifierReceipt ?? null,
      contractChecksPass: outcome === 'VERIFIED_COMPLETE' ? true : null,
    }),
    terminalOutcome: outcome,
  })
  // Sync flush before process exit — required for campaign shadow scoreboard.
  persistPolicyEventsJsonl(
    snapshot.context.engineRunDir,
    snapshot.evidence.policyEventLog,
  )
  const terminal = projectChatTerminal({
    outcome,
    status: extra?.blockedReport
      ? 'blocked'
      : snapshot.outcome.budgetExceeded
        ? 'budget_exhausted'
        : 'completed',
  })
  const delivery = formatTerminalDelivery({
    answer,
    outcome: terminal.outcome!,
    status: terminal.status,
    hasMutation,
    task: snapshot.context.options.task,
    implementation,
    toolCallLog: snapshot.evidence.observability.toolCallLog,
    checkReview: checkFollowUp(snapshot.evidence.sessionEvents.events.filter(event => event.turn_id === snapshot.context.turnId)),
    ...(requiredExecution ? { requiredExecutionBlocked: true } : {}),
    requiredVerifierFailure: decision.requiredVerifierFailure,
    verifierReceipt: snapshot.outcome.lastVerifierReceipt,
    currentCheckReceipts: snapshot.outcome.currentCheckReceipts,
    ...(preservedUnverifiedCandidate !== undefined && !requiredExecution
      ? { preservedUnverifiedCandidate }
      : {}),
    ...(decision.acceptanceEvidence ? { acceptanceEvidence: decision.acceptanceEvidence } : {}),
    ...(decision.acceptanceEvidenceOmitted !== undefined
      ? { acceptanceEvidenceOmitted: decision.acceptanceEvidenceOmitted }
      : {}),
    ...(decision.selectedVerifierReceipts ? { selectedVerifierReceipts: decision.selectedVerifierReceipts } : {}),
    ...(snapshot.context.taskContract ? { contract: snapshot.context.taskContract } : {}),
    ...(decision.finalRevision ? { finalRevision: decision.finalRevision } : {}),
  })
  const deliveredAnswer = delivery.answer
  replaceLastMatchingAssistantAnswer(
    snapshot.presentation.conversation,
    originalAnswer,
    deliveredAnswer,
  )
  const finalizeResult = effects.finalizeTurn(
    terminal.outcome,
    terminal.status,
    terminalReason,
    {
      kind: 'answer',
      content: deliveredAnswer,
      ...(terminal.outcome === 'NEEDS_HUMAN_DECISION' && decisionContext &&
          [decisionContext.question, ...decisionContext.options, decisionContext.impact].every(text => redactSecrets(text) === text)
        ? { decision_context: { ...decisionContext, options: [...decisionContext.options] } } : {}),
    },
    { completionDecision: completionDecisionPayload },
  )
  if (!finalizeResult.committed) {
    return failChatStream(input, SESSION_EVENT_PERSISTENCE_FINALIZE_MESSAGE)
  }
  persistChatTranscript(snapshot.context.engineRunDir, snapshot.presentation.conversation)
  const finalizedTelemetry =
    snapshot.presentation.currentTurnTelemetry?.finalize({
      turnId: String(snapshot.context.turnId ?? snapshot.context.turnIndex),
      taskClass: snapshot.context.taskClass,
      promptTokens: snapshot.presentation.lastRequestPromptTokens,
      completionTokens: snapshot.presentation.lastRequestCompletionTokens,
      cumulativeSessionTokens:
        globalCostTracker.getSessionSummary().totalTokens,
      verifiedOutcome: terminal.outcome === 'VERIFIED_COMPLETE',
    })
  effects.storeTelemetry(finalizedTelemetry ?? null)
  const runAllowance = assembleChatRunAllowance(input, terminal.status)
  const foregroundExecutionObserved = snapshot.evidence.sessionEvents.events.some(event =>
    event.kind === 'tool_completed' && event.turn_id === snapshot.context.turnId &&
    event.session_id === snapshot.evidence.sessionEvents.session_id && event.tool_name === 'run_command' &&
    event.exit_code === 0 && !event.preDispatchNoEffect && event.foreground_effect !== undefined &&
    event.command_digest === event.foreground_effect.command_digest)
  const event = buildStreamDone(snapshot.evidence.observability, deliveredAnswer, {
    outcome: terminal.outcome!,
    dedupeHitCount: snapshot.presentation.dedupeHitCount,
    status: terminal.status,
    ...(foregroundExecutionObserved ? { foregroundExecutionObserved: true } : {}),
    ...(decision.finalOutcome === 'PLAN_COMPLETE'
      ? { planOutcome: 'PLAN_COMPLETE' as const }
      : {}),
    ...(snapshot.outcome.budgetExceeded
      ? { budgetExceeded: true as const }
      : {}),
    ...publicExtra,
    ...(snapshot.allowance.limits.costBudget
      ? { costBudget: snapshot.allowance.limits.costBudget }
      : {}),
    ...(snapshot.presentation.accountingWarnings?.length ? { accountingWarnings: snapshot.presentation.accountingWarnings } : {}),
    runAllowance,
    ...(finalizedTelemetry ? { turnTelemetry: finalizedTelemetry } : {}),
    ...(terminalReason !== undefined ? { reason: terminalReason } : {}),
    ...(snapshot.outcome.gatePolicy != null
      ? { gatePolicy: snapshot.outcome.gatePolicy }
      : {}),
  })
  return { ...event, ...(deliveryStatus ? { delivery: deliveryStatus } : {}),
    ...(delivery.focusedVerificationNeeded ? { focusedVerificationNeeded: true } : {}) }
}

/** Project failed streams without inventing unknown terminal causes. */
export function failChatStream(
  input: ChatTerminalInput,
  error: string,
  explicitReason?: import('./chatTerminalReason.js').TerminalReason,
  presentationError?: string,
): ChatEvent {
  const { snapshot, effects } = input
  const displayError = failureExplanationWithKnownVerifierState(
    presentationError ?? error,
    snapshot.outcome.lastVerifierReceipt,
  )
  effects.settleActiveExecution()
  const limiterOutcome: TerminalOutcome | undefined =
    snapshot.outcome.terminatingLimiter === 'turns' ||
    snapshot.outcome.terminatingLimiter === 'wall' ||
    snapshot.outcome.terminatingLimiter === 'cost' ||
    snapshot.outcome.terminatingLimiter === 'tokens' ||
    snapshot.outcome.terminatingLimiter === 'child_exhaustion'
      ? 'BUDGET_EXHAUSTED'
      : snapshot.outcome.terminatingLimiter === 'stall'
        ? 'BLOCKED_POLICY'
        : undefined
  // Preserve an unknown terminal cause when no classifier or limiter proves
  // one. Durable validation accepts this explicit absence; guessing would
  // make the model-visible outcome less truthful.
  const classifiedOutcome = explicitReason
    ? (outcomeFromReasonCode(explicitReason.code) ?? limiterOutcome)
    : (classifyFailureText(error) ?? limiterOutcome)
  const terminalReason =
    explicitReason ?? terminalReasonFromFailureText(error) ??
    resolveChatTerminalReason(input, classifiedOutcome)
  // R0-9: status/outcome/reason_code/cause_class must form one coherent tuple.
  // The typed reason is the single authority; when it maps to an outcome, that
  // outcome wins over an independent text classifier that may disagree (e.g.
  // an unsupported-operation message that also matches an infra pattern).
  const outcome =
    (terminalReason?.code
      ? outcomeFromReasonCode(terminalReason.code)
      : undefined) ?? classifiedOutcome
  if (outcome === 'BUDGET_EXHAUSTED') {
    snapshot.outcome.budgetExceeded = true
    effects.setBudgetExceeded()
  }
  const terminal = projectChatTerminal({
    ...(outcome !== undefined ? { outcome } : {}),
    status: 'failed',
  })
  const runAllowance = assembleChatRunAllowance(input, terminal.status)
  try {
    effects.finalizeTurn(terminal.outcome, terminal.status, terminalReason, {
      kind: 'error',
      content: displayError,
    })
  } catch (failure) {
    // A broken primary log cannot certify completion. Still deliver its
    // explicit failed event; never suppress an unrelated finalization error.
    if (!isSessionEventPersistenceFailure(error) || !isSessionEventPersistenceFailure(failure)) throw failure
  }
  persistChatTranscript(snapshot.context.engineRunDir, snapshot.presentation.conversation)
  const finalizedTelemetry =
    snapshot.presentation.currentTurnTelemetry?.finalize({
      turnId: String(snapshot.context.turnId ?? snapshot.context.turnIndex),
      taskClass: snapshot.context.taskClass,
      promptTokens: snapshot.presentation.lastRequestPromptTokens,
      completionTokens: snapshot.presentation.lastRequestCompletionTokens,
      cumulativeSessionTokens:
        globalCostTracker.getSessionSummary().totalTokens,
    })
  effects.storeTelemetry(finalizedTelemetry ?? null)
  return buildStreamFailed(snapshot.evidence.observability, displayError, {
    ...(outcome !== undefined ? { outcome } : {}),
    status: terminal.status,
    ...(snapshot.allowance.limits.costBudget
      ? { costBudget: snapshot.allowance.limits.costBudget }
      : {}),
    ...(snapshot.presentation.accountingWarnings?.length ? { accountingWarnings: snapshot.presentation.accountingWarnings } : {}),
    runAllowance,
    ...(finalizedTelemetry ? { turnTelemetry: finalizedTelemetry } : {}),
    ...(terminalReason !== undefined ? { reason: terminalReason } : {}),
  })
}

/** Finalize cancellation telemetry for the current turn. */
export function cancelChatStream(input: ChatTerminalInput): ChatEvent {
  const { snapshot, effects } = input
  effects.settleActiveExecution()
  persistChatTranscript(snapshot.context.engineRunDir, snapshot.presentation.conversation)
  const finalizedTelemetry =
    snapshot.presentation.currentTurnTelemetry?.finalize({
      turnId: String(snapshot.context.turnId ?? snapshot.context.turnIndex),
      taskClass: snapshot.context.taskClass,
      promptTokens: snapshot.presentation.lastRequestPromptTokens,
      completionTokens: snapshot.presentation.lastRequestCompletionTokens,
      cumulativeSessionTokens:
        globalCostTracker.getSessionSummary().totalTokens,
    })
  effects.storeTelemetry(finalizedTelemetry ?? null)
  return {
    type: 'cancelled',
    status: 'cancelled',
    outcome: 'CANCELLED',
    reason_code: 'cancelled',
    cause_class: null,
    ...(finalizedTelemetry ? { turnTelemetry: finalizedTelemetry } : {}),
  }
}

/** Render the recorded winner through the existing single finalizer, without inference. */
export function stoppedChatStream(
  inputForTerminal: () => ChatTerminalInput,
  stop: StopRequest,
): ChatEvent {
  if (stop.reasonCode === 'physical_settlement_unknown') {
    return completeChatStream(inputForTerminal(),
      'The command may still be running. Inspect the workspace and run evidence before continuing.',
      { stopRequest: stop });
  }
  if (stop.kind === 'cancelled' || stop.kind === 'superseded') {
    return cancelChatStream(inputForTerminal())
  }
  if (stop.kind === 'failed') {
    return failChatStream(inputForTerminal(), `Execution stopped: ${stop.reasonCode}.`)
  }
  return completeChatStream(inputForTerminal(), `Execution stopped: ${stop.reasonCode}.`, {
    stopRequest: stop,
  })
}

export function cancelledChatStream(
  inputForTerminal: () => ChatTerminalInput,
  runControl: RunControl | null,
): ChatEvent {
  const prior = runControl?.stop()
  if (prior && prior.kind !== 'cancelled' && prior.kind !== 'superseded') {
    return stoppedChatStream(inputForTerminal, prior)
  }
  runControl?.requestStop({
    owner: runControl.owner,
    kind: 'cancelled',
    reasonCode: 'cancelled',
    source: 'user',
  })
  return cancelChatStream(inputForTerminal())
}

/** Resolve explicit, evidence-backed, and limiter terminal reasons in their existing order. */
export function resolveChatTerminalReason(
  input: ChatTerminalInput,
  outcome: TerminalOutcome | undefined,
  blockedReport?: BlockedReport | null,
  explicit?: TerminalReason,
): TerminalReason | undefined {
  const { snapshot, effects } = input
  if (explicit) return explicit
  if (snapshot.outcome.terminalLimiterReason?.startsWith('COST_ACCOUNTING_INCOMPLETE:')) {
    return { code: 'cost_accounting_incomplete', cause_class: 'harness' }
  }
  if (blockedReport?.reason_code !== undefined) {
    return {
      code: blockedReport.reason_code,
      cause_class: blockedReport.cause_class ?? null,
    }
  }
  const verificationFailure = resolveChatVerificationFailureReason(
    input,
    outcome,
  )
  if (verificationFailure) return verificationFailure
  return (
    terminalReasonFromClassification(
      snapshot.outcome.terminatingLimiter
        ? classifyTerminalLimiter(
            snapshot.outcome.terminatingLimiter,
            snapshot.outcome.terminalLimiterReason ?? undefined,
          )
        : null,
    ) ?? terminalReasonFromOutcome(outcome)
  )
}

/** Recognize only current authoritative verifier failures. */
function requiredVerifierFailureReason(
  failure: CompletionDecision['requiredVerifierFailure'],
): TerminalReason | undefined {
  return failure ? {
    code: 'verification_failed',
    cause_class: 'verification',
    detail: singleLineEvidence(redactSecrets(failure.command), 160),
  } : undefined
}

export function resolveChatVerificationFailureReason(
  input: ChatTerminalInput,
  outcome: TerminalOutcome | undefined,
): TerminalReason | undefined {
  const { snapshot, effects } = input
  return terminalReasonFromVerifierFailure({
    hasMutation: snapshot.outcome.hasMutation,
    outcome,
    receipt: snapshot.outcome.lastVerifierReceipt,
  })
}

/** Persist one authoritative completion decision per turn. */
export function recordChatCompletionDecisionOnce(
  input: ChatTerminalInput,
  decision: {
    requestedOutcome: string
    finalOutcome: string
    allowed: boolean
    reason: string
    evidenceRefs: string[]
    policyVersion: string
    reasonCode?: TerminalReasonCode
    causeClass?:
      | 'model'
      | 'provider'
      | 'environment'
      | 'harness'
      | 'verification'
      | null
  },
): void {
  const { snapshot, effects } = input
  const turnId = String(snapshot.context.turnId ?? snapshot.context.turnIndex)
  if (
    snapshot.evidence.sessionEvents.events.some(
      (event) =>
        event.kind === 'completion_decision' && event.turn_id === turnId,
    )
  )
    return
  recordCompletionDecision(snapshot.evidence.sessionEvents, turnId, decision)
}

/** Report effective allowance and persist only when this submission owns the task. */
export function assembleChatRunAllowance(
  input: ChatTerminalInput,
  finalStatus: ChatResult['status'],
  persist = true,
): ChatEngineRunAllowanceReport {
  const { snapshot, effects } = input
  const runAllowance = createRunAllowanceReport(snapshot.allowance.limits, {
    postWriteRepairWallCapMs: snapshot.allowance.postWriteRepairWallCapMs,
    criticRepairCostCapUsd: snapshot.allowance.criticRepairCostCapUsd,
    terminatingLimiter: snapshot.outcome.terminatingLimiter,
    terminalClassification: snapshot.outcome.terminatingLimiter
      ? classifyTerminalLimiter(
          snapshot.outcome.terminatingLimiter,
          snapshot.outcome.terminalLimiterReason ?? undefined,
        )
      : finalStatus === 'cancelled'
        ? 'cancelled'
        : null,
    terminalReason: snapshot.outcome.terminalLimiterReason,
    // I3: coarse run-level child defaults; effective rounds are resolved at
    // dispatch (read 4 / mutation 8, clamped 1-20).
    childLimits: {
      maxRounds: CHILD_READ_DEFAULT_ROUNDS,
      readMaxRounds: CHILD_READ_DEFAULT_ROUNDS,
      mutationMaxRounds: CHILD_MUTATION_DEFAULT_ROUNDS,
    },
    taskCostBaselineUsd: snapshot.allowance.taskCostBaselineUsd,
    taskCostSpentUsd: effects.currentTaskCostUsd(),
  })
  if (
    runAllowance.terminatingLimiter === 'none' ||
    runAllowance.terminatingLimiter == null
  ) {
    if (runAllowance.terminalClassification === 'success') {
      runAllowance.terminalClassification = 'no_limit_triggered'
    }
  }
  if (!persist) {
    // R0-8: a superseded caller computes its own (obsolete) report but must
    // not overwrite the live task's run-allowance artifact or cost baseline.
    return runAllowance
  }
  snapshot.allowance.limits.runAllowance = runAllowance
  snapshot.evidence.policyEventLog.record({
    at_turn: snapshot.context.turnIndex,
    kind: 'progress_policy',
    detail: `run_allowance ${JSON.stringify(runAllowance)}`,
  })
  try {
    writeFileSync(
      join(snapshot.context.engineRunDir, 'run-allowance.json'),
      JSON.stringify(runAllowance),
    )
  } catch {
    /* evidence write must not fail the turn */
  }
  effects.persistTaskCostBaseline()
  return runAllowance
}

/** Assemble the callback result while preserving superseded-submission settlement guards. */
export function assembleChatResult(
  input: ChatTerminalInput,
  status: ChatResult['status'],
  callbacks: ChatCallbacks,
  answer?: string,
  blockedReport?: BlockedReport | null,
  knownOutcome?: TerminalOutcome,
  knownReason?: TerminalReason,
  ownerGeneration?: number,
  answerAlreadyFormattedByStream = false,
): ChatResult {
  const { snapshot, effects } = input
  // R0-8: a superseded caller must not finalize the task that now owns the
  // engine. It still receives a truthful result for its own (obsolete)
  // submission, but no completion decision, wall settlement or durable turn
  // finalization is applied to the live task.
  const superseded =
    ownerGeneration !== undefined &&
    !effects.isSubmissionCurrent(ownerGeneration)
  // R1: If the answer explicitly declares BLOCKED but no blockedReport was
  // provided (e.g., the detection ran in a code path that didn't provide it),
  // promote the status to 'blocked' and generate the report here.
  // F4: only a protocol-shaped declaration (`BLOCKED` at the start of a line)
  // is even considered, and promotion to a blocked terminal requires an actual
  // evidence-backed report (harness-provided, or synthesized only when real
  // investigate tool calls exist). Model prose alone cannot create a block —
  // this keeps the callback surface consistent with the streaming surface.
  const declaredBlocked = !!(answer && /(?:^|\n)\s*BLOCKED\b/.test(answer))
  const synthesizedReport =
    declaredBlocked && !blockedReport
      ? detectAndBuildBlockedReport(
          answer ?? '',
          snapshot.evidence.observability.toolCallLog,
        )
      : null
  const finalBlockedReport = blockedReport ?? synthesizedReport
  const finalStatus =
    (status === 'completed' || status === 'failed') && finalBlockedReport
      ? ('blocked' as const)
      : status

  if (snapshot.presentation.cachedSystemPromptNative)
    stashEngineFingerprint(
      snapshot.context.engineRunId,
      buildPromptFingerprint({
        systemPrompt: snapshot.presentation.cachedSystemPromptNative,
        taskClass: snapshot.context.taskClass,
        tune: getChatTaskTune(snapshot.context.taskClass),
        playbookId: snapshot.presentation.playbookId,
      }),
    )

  // Compute truthful TerminalOutcome from status and runtime state.
  const hasMutation = snapshot.outcome.hasMutation
  const failedCause =
    finalStatus === 'failed'
      ? (knownOutcome ?? classifyFailureText(answer ?? ''))
      : undefined
  let outcome: TerminalOutcome | undefined =
    finalStatus === 'failed'
      ? failedCause
      : (knownOutcome ??
        computeTerminalOutcome({
          readOnly: snapshot.outcome.readOnly,
          finalStatus,
          budgetExceeded: snapshot.outcome.budgetExceeded,
          lastVerifierReceipt: snapshot.outcome.lastVerifierReceipt,
          blockedReport: finalBlockedReport,
          hasAnyWrites: hasMutation,
        }))
  if (outcome !== undefined && finalStatus !== 'failed') {
    outcome = applyHonestTaskOutcomeToCompletion({
      contract: snapshot.context.taskContract,
      requestedOutcome: outcome,
      hasMutation,
      planMode: snapshot.context.executionProfile === 'plan',
    })
    // The stream owner already normalized a supplied canonical terminal.
    // Only infer evidence here when callback assembly computes the outcome.
    if (knownOutcome === undefined) outcome = normalizeInspectedNoChange(snapshot, outcome, answer)
  }
  const planCompletion =
    snapshot.context.executionProfile === 'plan' && finalStatus === 'completed'
  const implementation = implementationRequested(snapshot)
  const kernelDecision =
    outcome !== undefined && finalStatus !== 'failed'
      ? effects.decideCompletion(
          planCompletion ? 'PLAN_COMPLETE' : outcome,
          hasMutation,
          publicationRevisionWitness(snapshot, planCompletion ? 'PLAN_COMPLETE' : outcome),
          (implementation || requestsBehaviorVerification(snapshot.context.options.task)) && snapshot.context.conditionalRepairCommand === undefined,
        )
      : null
  const authoritativeOutcome: TerminalOutcome | undefined =
    kernelDecision && kernelDecision.finalOutcome !== 'PLAN_COMPLETE'
      ? kernelDecision.finalOutcome
      : planCompletion
        ? 'UNVERIFIED_PATCH'
        : outcome
  if (kernelDecision?.finalRevision) {
    try {
      writeFileSync(
        join(snapshot.context.engineRunDir, 'final_revision.json'),
        `${JSON.stringify(kernelDecision.finalRevision, null, 2)}\n`,
      )
    } catch {
      /* terminal evidence remains available in the completion decision */
    }
  }
  const terminalReason =
    finalStatus === 'cancelled'
      ? ({
          code: 'cancelled' as const,
          cause_class: null,
        } satisfies TerminalReason)
      : resolveChatTerminalReason(
          input,
          authoritativeOutcome ?? outcome,
          finalBlockedReport,
          knownReason ?? requiredVerifierFailureReason(kernelDecision?.requiredVerifierFailure),
        )
  // R0-9: keep the tuple coherent on the callback/non-stream path. As on the
  // streaming path, `verification_failed` pairs with `UNVERIFIED_PATCH` when
  // the gate recorded a patch, so it is not remapped to AGENT_FAILURE.
  const projectedOutcome =
    (terminalReason?.code && terminalReason.code !== 'verification_failed'
      ? outcomeFromReasonCode(terminalReason.code)
      : undefined) ?? authoritativeOutcome
  const deliveryStatus = deliveryForOutcome(kernelDecision?.delivery, projectedOutcome)
  const completionDecisionPayload =
    kernelDecision && !superseded
      ? {
          requestedOutcome: kernelDecision.requestedOutcome,
          finalOutcome: projectedOutcome ?? kernelDecision.finalOutcome,
          allowed: kernelDecision.allowed,
          reason: kernelDecision.reason,
          evidenceRefs: kernelDecision.evidenceRefs,
          policyVersion: kernelDecision.policyVersion,
          ...(deliveryStatus ? { delivery: deliveryStatus } : {}),
          ...(kernelDecision.finalRevision ? { finalRevision: kernelDecision.finalRevision } : {}),
          ...(kernelDecision.stalePaths?.length ? { stalePaths: [...kernelDecision.stalePaths] } : {}),
          ...(kernelDecision.acceptanceEvidence
            ? { acceptanceEvidence: kernelDecision.acceptanceEvidence }
            : {}),
          ...(kernelDecision.acceptanceEvidenceOmitted !== undefined
            ? { acceptanceEvidenceOmitted: kernelDecision.acceptanceEvidenceOmitted }
            : {}),
          ...(terminalReason !== undefined
            ? {
                reasonCode: terminalReason.code,
                causeClass: terminalReason.cause_class,
              }
            : {}),
        }
      : undefined

  // P0-E: if any kill-switch ran in shadow mode, record whether the task
  // later succeeded (mutation / coding-task gate) for precision/recall.
  // P0-F: wire the derived OutcomeDimensions — the real receipt (its `stale`
  // flag was just refreshed against the live workspace by decideCompletion)
  // and the completion-gate result (authoritativeOutcome IS the gate decision).
  const codingPassed = isCodingTaskSuccess({
    terminalOutcome: authoritativeOutcome ?? null,
    hasSuccessfulMutation: hasMutation,
    verifierOk: snapshot.outcome.lastVerifierReceipt?.exit_code === 0,
    requireVerifier: false,
    declaredBlocked: Boolean(finalBlockedReport),
    verifierReceipt: snapshot.outcome.lastVerifierReceipt ?? null,
    contractChecksPass:
      authoritativeOutcome === 'VERIFIED_COMPLETE' ? true : null,
  })
  recordPolicyShadowSessionOutcome(snapshot.evidence.policyEventLog, {
    atTurn: snapshot.context.turnIndex,
    hasSuccessfulMutation: hasMutation,
    codingTaskPassed: codingPassed,
    terminalOutcome: authoritativeOutcome ?? 'unknown',
  })

  const terminal = projectChatTerminal({
    ...(projectedOutcome !== undefined ? { outcome: projectedOutcome } : {}),
    status: finalStatus,
  })
  const delivery = answer !== undefined && !answerAlreadyFormattedByStream && !superseded
    ? formatTerminalDelivery({
        answer,
        outcome: terminal.outcome ?? outcome ?? 'AGENT_FAILURE',
        status: terminal.status,
        hasMutation,
        task: snapshot.context.options.task,
        implementation,
        toolCallLog: snapshot.evidence.observability.toolCallLog,
        verifierReceipt: snapshot.outcome.lastVerifierReceipt,
        currentCheckReceipts: snapshot.outcome.currentCheckReceipts,
        checkReview: checkFollowUp(snapshot.evidence.sessionEvents.events.filter(event => event.turn_id === snapshot.context.turnId)),
        ...(snapshot.context.taskContract ? { contract: snapshot.context.taskContract } : {}),
        requiredVerifierFailure: kernelDecision?.requiredVerifierFailure,
        ...(kernelDecision?.acceptanceEvidence
          ? { acceptanceEvidence: kernelDecision.acceptanceEvidence }
          : {}),
        ...(kernelDecision?.acceptanceEvidenceOmitted !== undefined
          ? { acceptanceEvidenceOmitted: kernelDecision.acceptanceEvidenceOmitted }
          : {}),
        ...(kernelDecision?.selectedVerifierReceipts ? { selectedVerifierReceipts: kernelDecision.selectedVerifierReceipts } : {}),
        ...(kernelDecision?.finalRevision ? { finalRevision: kernelDecision.finalRevision } : {}),
      })
    : undefined
  const deliveredAnswer = delivery?.answer ?? answer
  if (!superseded && answer !== undefined && deliveredAnswer !== undefined) {
    replaceLastMatchingAssistantAnswer(
      snapshot.presentation.conversation,
      answer,
      deliveredAnswer,
    )
  }

  let finalizeResult: FinalizeParityTurnResult = { committed: true }
  if (!superseded) {
    effects.settleActiveExecution()
    // AC3 choke point: memory + disk (idempotent if streamDone already finalized)
    finalizeResult = effects.finalizeTurn(
      terminal.outcome,
      terminal.status,
      terminalReason,
      deliveredAnswer === undefined
        ? undefined
        : {
            kind: finalStatus === 'failed' ? 'error' : 'answer',
            content: deliveredAnswer,
          },
      completionDecisionPayload
        ? { completionDecision: completionDecisionPayload }
        : undefined,
    )
  }

  const runAllowance = assembleChatRunAllowance(
    input,
    terminal.status,
    !superseded,
  )

  const result: ChatResult = {
    status: finalizeResult.committed ? terminal.status : 'failed',
    ...(finalizeResult.committed
      ? terminal.outcome !== undefined
        ? { outcome: terminal.outcome }
        : {}
      : { outcome: 'INFRA_FAILURE' as const }),
    ...(kernelDecision?.finalOutcome === 'PLAN_COMPLETE'
      ? { planOutcome: 'PLAN_COMPLETE' as const }
      : {}),
    ...(finalizeResult.committed && delivery?.focusedVerificationNeeded ? { focusedVerificationNeeded: true } : {}),
    ...(finalizeResult.committed && deliveryStatus ? { delivery: deliveryStatus } : {}),
    answer: deliveredAnswer ?? '',
    usage: globalCostTracker.getSessionSummary(),
    lastRequestPromptTokens: snapshot.presentation.lastRequestPromptTokens,
    lastRequestCompletionTokens:
      snapshot.presentation.lastRequestCompletionTokens,
    activeContext:
      snapshot.presentation.lastRequestPromptTokens !== null &&
      snapshot.presentation.lastRequestPromptTokens !== undefined
        ? {
            tokens: snapshot.presentation.lastRequestPromptTokens,
            modelId:
              snapshot.presentation.lastRequestModelId ??
              snapshot.context.options.model ??
              'default',
            source: 'provider_prompt_tokens' as const,
          }
        : null,
    conversation: snapshot.presentation.conversation,
    runDir: snapshot.context.engineRunDir,
    verifierReceipt: snapshot.outcome.lastVerifierReceipt,
    dedupeHitCount: snapshot.presentation.dedupeHitCount,
    ...(snapshot.outcome.verifierTampered
      ? { verifierTampered: true as const }
      : {}),
    ...(finalBlockedReport ? { blockedReport: finalBlockedReport } : {}),
    ...(snapshot.outcome.lastCriticReceipt
      ? { criticReceipt: snapshot.outcome.lastCriticReceipt }
      : {}),
    ...(snapshot.outcome.budgetExceeded
      ? { budgetExceeded: true as const }
      : {}),
    ...(snapshot.outcome.gatePolicy != null
      ? { gatePolicy: snapshot.outcome.gatePolicy }
      : {}),
    ...(snapshot.presentation.lastTurnTelemetry
      ? { turnTelemetry: snapshot.presentation.lastTurnTelemetry }
      : {}),
    ...(snapshot.allowance.limits.costBudget
      ? { costBudget: snapshot.allowance.limits.costBudget }
      : {}),
    ...(snapshot.presentation.accountingWarnings?.length ? { accountingWarnings: snapshot.presentation.accountingWarnings } : {}),
    runAllowance,
    ...(terminalReason !== undefined
      ? {
          reason_code: terminalReason.code,
          cause_class: terminalReason.cause_class,
        }
      : {}),
    ...observabilityResultFields(snapshot.evidence.observability),
  }

  // Settle the compatibility projection synchronously before returning.
  persistChatTranscript(
    snapshot.context.engineRunDir,
    result.conversation,
  )

  // Tier A2: Persist policy event log alongside transcript (sync — no exit race)
  persistPolicyEventsJsonl(
    snapshot.context.engineRunDir,
    snapshot.evidence.policyEventLog,
  )
  // Event log disk flush is owned solely by finalizeParityTurn / checkpointParityEventLog

  // Propose BABEL.md learnings after successful runs with writes only.
  if (terminal.status === 'completed' && snapshot.outcome.writeCount > 0 && snapshot.context.options.projectRoot) {
    try {
      const changed = snapshot.evidence.observability.toolCallLog
        .flatMap((t) =>
          confirmedMutationPaths({
            tool: t.tool,
            target: t.target,
            error: t.error,
            effectStatus: t.effect_status,
            effectScope: t.effect_scope,
            mutationPaths: t.mutation_paths,
          }),
        )
        .filter((p, i, arr) => p && arr.indexOf(p) === i)
        .slice(0, 20)
      proposeProjectMemoryWriteback({
        projectRoot: snapshot.context.options.projectRoot,
        taskSummary: snapshot.context.options.task,
        changedFiles: changed,
        verifierSummary: snapshot.outcome.lastVerifierReceipt
          ? `${snapshot.outcome.lastVerifierReceipt.command} → exit ${snapshot.outcome.lastVerifierReceipt.exit_code}`
          : null,
      })
    } catch {
      /* write-back must never fail the turn */
    }
  }

  return result
}
