import type { SessionEvent } from '../../agent/sessionEvents.js'
import { hasSettledVerifierResult } from '../../agent/sessionEventCausality.js'
import type { BoundChatVerifierReceipt } from '../../evidence/chatRevisionBinding.js'

/** Display facts for a settled command. These facts do not confer completion authority. */
export interface ProjectedVerifierCheck {
  command: string
  exit_code: number
  historical: boolean
  receiptId?: string | undefined
}

/** A durable attempt describes the workspace when it ran. Later edits leave the receipt intact. */
export function isHistoricalVerifierCheck(
  receipt: Pick<BoundChatVerifierReceipt, 'stale'> | undefined,
  hasLaterMutation: boolean,
): boolean {
  return receipt?.stale === true || hasLaterMutation
}

/** Recognize durable workspace changes without relying on a tool name or exit code alone. */
export function isRecordedWorkspaceChange(event: SessionEvent): boolean {
  return event.kind === 'mutation_batch' && event.paths.length > 0 &&
    event.changed_bytes !== 0 && event.status !== 'rolled_back'
}

/** Read settled invocations in journal order, folding duplicate receipts from a single check. */
export function projectRecordedVerifierChecks(
  events: readonly SessionEvent[],
  liveReceipt?: BoundChatVerifierReceipt | null,
): ProjectedVerifierCheck[] {
  const checks = new Map<string, ProjectedVerifierCheck & { seq: number }>()
  let latestMutationSeq = -1
  for (const event of events) {
    if (isRecordedWorkspaceChange(event)) latestMutationSeq = event.seq
    if (event.kind !== 'verifier_attempt' || !event.tool_call_id ||
        event.exit_code === undefined || (!event.receipt && !event.failed_execution) ||
        !hasSettledVerifierResult(events, event)) continue
    const matchesLiveReceipt = liveReceipt?.receiptId !== undefined &&
      event.receipt?.receiptId === liveReceipt.receiptId
    checks.set(event.tool_call_id, {
      command: event.command_preview,
      exit_code: event.exit_code,
      historical: isHistoricalVerifierCheck(
        matchesLiveReceipt && liveReceipt.stale ? liveReceipt : event.receipt,
        false,
      ),
      receiptId: event.receipt?.receiptId,
      seq: event.seq,
    })
  }
  return [...checks.values()].map(({ seq, ...check }) => ({
    ...check,
    historical: check.historical || latestMutationSeq > seq,
  }))
}
