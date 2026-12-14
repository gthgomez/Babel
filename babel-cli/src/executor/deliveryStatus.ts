import type { FinalRevisionWitnessV1 } from '../authority/finalRevision.js'
import type { TerminalOutcome } from '../schemas/agentContracts.js'

/** Host-owned delivery facts. Review readiness never grants execution or merge authority. */
export interface DeliveryStatus {
  schema_version: 1
  ready_for_review: boolean
  behavior_verified: boolean
  revision: string | null
  review_reason: string
  verification_reason: string
}

/** Project the same current facts for live output, persisted events and clients. */
export function deriveDeliveryStatus(input: {
  outcome: TerminalOutcome | 'PLAN_COMPLETE'
  hasChanges: boolean
  finalRevision?: FinalRevisionWitnessV1 | null | undefined
  reason: string
  integrityErrors?: boolean
  unresolvedEffects?: boolean
  failedRequiredCheck?: boolean
}): DeliveryStatus {
  const revision = input.finalRevision?.candidate?.composite_tree_hash ?? null
  const current = revision !== null && input.finalRevision?.status !== 'stale' &&
    input.finalRevision?.status !== 'unavailable'
  const settled = input.outcome === 'VERIFIED_COMPLETE' || input.outcome === 'UNVERIFIED_PATCH'
  const blocked = input.integrityErrors || input.unresolvedEffects || input.failedRequiredCheck
  const ready = Boolean(input.hasChanges && settled && current && !blocked)
  const verified = input.outcome === 'VERIFIED_COMPLETE' && current && !blocked
  return {
    schema_version: 1,
    ready_for_review: ready,
    behavior_verified: verified,
    revision,
    review_reason: !input.hasChanges ? 'no_patch' : blocked ? 'unresolved_evidence_or_effect'
      : !current ? 'candidate_currency_unproven' : !settled ? 'execution_incomplete' : 'current_settled_patch',
    verification_reason: verified ? 'current_required_evidence_accepted' : input.reason,
  }
}

/** Historical delivery facts must not imply current proof when replayed without revalidation. */
export function historicalDeliveryStatus(value: DeliveryStatus): DeliveryStatus {
  return { ...value, ready_for_review: false, behavior_verified: false,
    review_reason: 'historical_candidate_requires_revalidation',
    verification_reason: 'historical_evidence_requires_revalidation' }
}

/** Cancellation and terminal overrides may revoke, but never create, positive facts. */
export function deliveryForOutcome(value: DeliveryStatus, outcome: string | undefined): DeliveryStatus
export function deliveryForOutcome(value: DeliveryStatus | undefined, outcome: string | undefined): DeliveryStatus | undefined
export function deliveryForOutcome(value: DeliveryStatus | undefined, outcome: string | undefined): DeliveryStatus | undefined {
  if (!value) return undefined
  const settled = outcome === 'VERIFIED_COMPLETE' || outcome === 'UNVERIFIED_PATCH'
  return { ...value,
    ready_for_review: value.ready_for_review && settled,
    behavior_verified: value.behavior_verified && outcome === 'VERIFIED_COMPLETE',
    ...(!settled ? { review_reason: 'execution_incomplete' } : {}),
    ...(value.behavior_verified && outcome !== 'VERIFIED_COMPLETE'
      ? { verification_reason: `terminal_outcome_${outcome ?? 'unknown'}` } : {}),
  }
}

/** Validate persisted additive metadata without trusting model prose or arbitrary objects. */
export function isDeliveryStatus(value: unknown): value is DeliveryStatus {
  if (!value || typeof value !== 'object') return false
  const item = value as Record<string, unknown>
  return item['schema_version'] === 1 && typeof item['ready_for_review'] === 'boolean' &&
    typeof item['behavior_verified'] === 'boolean' &&
    (item['revision'] === null || (typeof item['revision'] === 'string' && /^[a-f0-9]{64}$/.test(item['revision']))) &&
    typeof item['review_reason'] === 'string' && item['review_reason'].length <= 256 &&
    typeof item['verification_reason'] === 'string' && item['verification_reason'].length <= 1024
}
