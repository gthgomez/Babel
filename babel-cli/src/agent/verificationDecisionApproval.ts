import { sha256Canonical } from '../acceptance/canonical.js'
import { permitsVerificationAssets, withoutVerificationApprovalCondition } from '../config/chatTaskClass.js'
import { foregroundTaskClauses } from '../utils/commandArgv.js'
import { decisionHasExecutionLimits, matchesDecisionChoice } from './decisionChoice.js'
import { inferFreshTaskAcceptance } from './taskAcceptanceMeaning.js'
import type { ThreadEvent } from './threadEventLog.js'
import type { TurnRuntimeSnapshot } from './turnRuntime.js'

/** Accepted input binding in the existing attempt journal, never a model grant. */
export interface VerificationDecisionReplyV1 {
  schema_version: 1
  request_event_id: string
  context_digest: string
  source_digest: string
  projection_digest: string
}

/** Derived from canonical sources; these indices cannot authorize another task. */
export interface VerificationApprovalProjection {
  sources: ReadonlyArray<{ index: number; digest: string }>
  allowNewFiles: boolean
}

type Started = Extract<ThreadEvent, { kind: 'turn_started' }>
type Binding = Pick<Started, 'task_id' | 'contract_id' | 'contract_hash' | 'projectRoot'>

export function isVerificationDecisionReply(value: unknown): value is VerificationDecisionReplyV1 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return record['schema_version'] === 1 && Object.keys(record).length === 5 &&
    typeof record['request_event_id'] === 'string' && record['request_event_id'].length > 0 && record['request_event_id'].length <= 512 &&
    ['context_digest', 'source_digest', 'projection_digest'].every(key => typeof record[key] === 'string' && /^[0-9a-f]{64}$/.test(record[key] as string))
}

/** A whole selected option, not a word found inside prose, code, or a quote. */
export function explicitlyApprovesVerificationChecks(choice: string): boolean {
  return /^(?:please\s+)?(?:approve|authorize|permit|allow)\s+(?:(?:running|executing)\s+)?(?:(?:the|these|requested|local|verification|behavioral|project|existing)\s+)*(?:checks?|tests?|verification)(?:\s+(?:now|to\s+proceed))?[.!]?$/i.test(choice.trim()) &&
    !decisionHasExecutionLimits(choice, 'choice')
}

type RestrictionRuntime = Pick<TurnRuntimeSnapshot, 'taskText' | 'durableObjective' | 'amendments' | 'verificationApproval'>

function taskSources(runtime: RestrictionRuntime): string[] {
  return runtime.durableObjective === undefined ? [runtime.taskText] : [runtime.durableObjective, ...(runtime.amendments ?? [])]
}

/** Keep every original byte except a complete, active approval condition. */
export function projectVerificationApprovalSource(source: string): string | null {
  const clauses = foregroundTaskClauses(inferFreshTaskAcceptance(source).activeProse, true, 'keep-prefix')
  const replacements: Array<{ start: number; end: number; text: string }> = []
  for (const [index, clause] of clauses.entries()) {
    const text = withoutVerificationApprovalCondition(clause, clauses[index - 1])
    if (text === undefined) continue
    const start = source.indexOf(clause)
    // An ambiguous occurrence must not remove an unrelated or quoted limit.
    if (start < 0 || source.indexOf(clause, start + clause.length) !== -1) return null
    replacements.push({ start, end: start + clause.length, text })
  }
  if (!replacements.length) return null
  let projected = source
  for (const replacement of replacements.sort((a, b) => b.start - a.start))
    projected = projected.slice(0, replacement.start) + replacement.text + projected.slice(replacement.end)
  return projected
}

export function verificationRestrictionSources(runtime: RestrictionRuntime): string[] {
  return taskSources(runtime).map((source, index) =>
    runtime.verificationApproval?.sources.some(entry => entry.index === index && entry.digest === sha256Canonical(source))
      ? projectVerificationApprovalSource(source) ?? source : source)
}

function projectionDigest(previous: TurnRuntimeSnapshot, projection: VerificationApprovalProjection): string {
  // A future recognizer change cannot silently give an old approval broader
  // meaning. Reopening must reproduce the exact originally accepted projection.
  return sha256Canonical({ sources: verificationRestrictionSources({ ...previous, verificationApproval: projection }),
    allowNewFiles: projection.allowNewFiles })
}

function pendingDecision(events: readonly ThreadEvent[], binding: Binding, reply: string, beforeSeq = Infinity) {
  if (!binding.task_id || !binding.contract_id || !binding.contract_hash || !binding.projectRoot) return null
  const prior = events.filter(event => !event.context_copy && event.seq < beforeSeq)
  const newestFirst = [...prior].reverse()
  const latest = newestFirst.find(event => event.kind === 'turn_started' || event.kind === 'turn_ended' ||
    (event.kind === 'policy_decision' && event.source === 'thread_rewind' && event.action === 'reset_task_continuity'))
  if (latest?.kind !== 'turn_ended' || latest.outcome !== 'NEEDS_HUMAN_DECISION' || latest.response?.kind !== 'answer') return null
  const decision = latest.response.decision_context
  const start = newestFirst.find(event => event.kind === 'turn_started' && event.turn_id === latest.turn_id)
  if (!decision || start?.kind !== 'turn_started' || start.seq >= latest.seq ||
      start.task_id !== binding.task_id || start.contract_id !== binding.contract_id || start.contract_hash !== binding.contract_hash ||
      start.projectRoot !== binding.projectRoot || !matchesDecisionChoice(decision.options, reply) ||
      !explicitlyApprovesVerificationChecks(reply) ||
      [decision.question, decision.impact].some(text => decisionHasExecutionLimits(text, 'context'))) return null
  return { event: latest, decision }
}

function approvalProjection(previous: TurnRuntimeSnapshot, events: readonly ThreadEvent[], binding: Binding, beforeSeq = Infinity): VerificationApprovalProjection | null {
  // Implementation and exact-command tasks keep their existing admission. The
  // new facet can only discharge a condition on the same generic checking task.
  if (!previous.taskShape?.verification || previous.taskShape.verificationOnly || previous.taskShape.operation !== 'READ_ONLY' ||
      previous.projectRoot !== binding.projectRoot) return null
  const sources = taskSources(previous)
  const retained = previous.verificationApproval?.sources ?? []
  const added = sources.flatMap((source, index) =>
    retained.some(entry => entry.index === index && entry.digest === sha256Canonical(source)) || projectVerificationApprovalSource(source) === null
      ? [] : [{ index, digest: sha256Canonical(source) }])
  if (!added.length) return null
  const all = [...retained, ...added]
  const projected = verificationRestrictionSources({ ...previous, verificationApproval: { sources: all, allowNewFiles: false } }).join('\n')
  const hostReadOnly = events.some(event => event.kind === 'turn_started' && !event.context_copy && event.seq < beforeSeq &&
    event.task_id === binding.task_id && (event.requestedOperation === 'READ_ONLY' || event.requestedOperation === undefined))
  return { sources: all, allowNewFiles: !hostReadOnly && permitsVerificationAssets(projected) }
}

export function prepareVerificationDecisionApproval(input: {
  events: readonly ThreadEvent[]; binding: Binding; reply: string; previous: TurnRuntimeSnapshot
}): { reply: VerificationDecisionReplyV1; projection: VerificationApprovalProjection } | null {
  const pending = pendingDecision(input.events, input.binding, input.reply)
  const projection = pending && approvalProjection(input.previous, input.events, input.binding)
  if (!pending || !projection) return null
  return { reply: { schema_version: 1, request_event_id: pending.event.event_id,
    context_digest: sha256Canonical(pending.decision), source_digest: sha256Canonical(taskSources(input.previous)),
    projection_digest: projectionDigest(input.previous, projection) }, projection }
}

/** Validate the historical record against the exact pending request and selected user input. */
export function assertVerificationDecisionReply(events: readonly ThreadEvent[], started: Started): void {
  const reply = started.verificationDecisionReply
  if (reply === undefined) return
  const pending = isVerificationDecisionReply(reply) && pendingDecision(events, started, started.task, started.seq)
  if (!pending || started.requestedContinueTask !== true || pending.event.event_id !== reply.request_event_id ||
      sha256Canonical(pending.decision) !== reply.context_digest)
    throw new Error('VERIFICATION_DECISION_REPLY_INVALID: The current task-bound approval is unavailable')
}

export function restoreVerificationDecisionApproval(events: readonly ThreadEvent[], started: Started, previous: TurnRuntimeSnapshot | null): VerificationApprovalProjection | undefined {
  if (started.verificationDecisionReply === undefined) return
  assertVerificationDecisionReply(events, started)
  if (!previous || sha256Canonical(taskSources(previous)) !== started.verificationDecisionReply.source_digest)
    throw new Error('VERIFICATION_DECISION_REPLY_INVALID: The original verification scope changed')
  const projection = approvalProjection(previous, events, started, started.seq)
  if (!projection || projectionDigest(previous, projection) !== started.verificationDecisionReply.projection_digest)
    throw new Error('VERIFICATION_DECISION_REPLY_INVALID: No matching pending verification condition')
  return projection
}
