/**
 * Mutating / hybrid inspection-only terminal authority. Extracted from ChatEngine
 * to keep chatEngine.ts under the architecture line budget.
 */
import {
  evaluateCriterionCompletionV1,
  type CriterionCompletionServiceV1,
  type CriterionPrivateEvidenceRefreshV1,
} from '../authority/criterionCompletion.js'
import { hasInspectedNoChangeEvidence, type GateToolLogEntry } from './completionGatePolicy.js'
import type { TaskOperation } from '../config/chatTaskClass.js'
import { hasRequestedLocalExecution, REQUESTED_LOCAL_EXECUTION_KIND } from './requestedLocalExecution.js'

export type MutatingNoChangeRefreshInput = Omit<CriterionPrivateEvidenceRefreshV1, 'proof' | 'allowPartialEvidence'> & {
  criterionChatReceipts: CriterionPrivateEvidenceRefreshV1['receipts']
  candidate_sha: string | null
}

/** A candidate for no-change publication must still pass the kernel's current evidence checks. */
export function resolveAcceptedReadOnlyTerminal(input: {
  effectiveOperation: TaskOperation | undefined
  ambientReadOnly: boolean
  hasAnyWrites: boolean
  toolCallLog: GateToolLogEntry[]
  criterionCompletion: CriterionCompletionServiceV1 | undefined
  buildCriterionRefresh: () => MutatingNoChangeRefreshInput | null
}): boolean {
  if (input.effectiveOperation === 'READ_ONLY' || input.ambientReadOnly) {
    const contract = input.criterionCompletion?.currentRequest()?.contract
    if (contract?.provenance && hasRequestedLocalExecution(contract.provenance.records)) return false
    return !contract?.acceptance.some(item =>
      item.required && item.verification.kind === REQUESTED_LOCAL_EXECUTION_KIND,
    )
  }
  if (
    !input.hasAnyWrites
    && (input.effectiveOperation === 'HYBRID' || input.effectiveOperation === 'MUTATING')
  ) {
    return !mutatingInspectionLeavesRequiredCriteriaUnmet({
      criterionCompletion: input.criterionCompletion,
      toolCallLog: input.toolCallLog,
      buildCriterionRefresh: input.buildCriterionRefresh,
    })
  }
  return false
}

/** True when frozen acceptance still blocks an inspection-only mutating terminal. */
export function mutatingInspectionLeavesRequiredCriteriaUnmet(input: {
  criterionCompletion: CriterionCompletionServiceV1 | undefined
  toolCallLog: GateToolLogEntry[]
  buildCriterionRefresh: () => MutatingNoChangeRefreshInput | null
}): boolean {
  if (!input.criterionCompletion || !hasInspectedNoChangeEvidence(input.toolCallLog)) return true
  try {
    const request = input.criterionCompletion.currentRequest()
    if (!request) return true
    const refresh = input.buildCriterionRefresh()
    if (!refresh || refresh.has_mutation) return true
    input.criterionCompletion.refreshPrivateEvidence({
      proof: { compliant: false },
      allowPartialEvidence: true,
      ...(refresh.criterionChatReceipts !== undefined
        ? { receipts: refresh.criterionChatReceipts }
        : {}),
      candidate_sha: refresh.candidate_sha,
      has_mutation: false,
    })
    // Raw tool rows and advisory diagnostics carry no authority. Only the
    // current graph can prove that every required check and behavior holds.
    return !evaluateCriterionCompletionV1(request).verified
  } catch {
    return true
  }
}
