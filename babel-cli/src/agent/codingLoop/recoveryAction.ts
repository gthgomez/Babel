import { WorkspaceTransactionManager, type MutationBatchReceipt } from '../../services/workspaceTransactions.js'
import type { ChatEngineActionExecutorHost } from '../chatEngineContracts.js'
import { chatActionToolName, type ChatToolAction } from '../chatToolDefinitions.js'
import { operationFingerprint } from '../sessionEvents.js'
import { currentConditionalRepair, type ConditionalRepair } from './conditionalRepair.js'
import { attestedFailedVerifierExecution } from './failedVerifierExecution.js'
import { recoveryBindingUnavailableReason, recoveryTargetIdentity } from './recoveryIdentity.js'
import {
  captureRecoveryPatchSnapshot, recoveryPatchFileFact, recoveryPatchSnapshotMatches, type RecoveryPatchSnapshot,
} from './recoveryPatchSnapshot.js'
import {
  actualRecoveryEdit, admitObservedEdit, admitRecoveryPlan, formatRecoveryPlanRejection, type ActualRecoveryEdit,
} from './recoveryPlan.js'
import { applyWorkingStateEvent, sameRecoveryBinding, type RecoveryCandidateBinding } from './workingState.js'

interface RecoveryAction {
  admittedThisAction: boolean
  proposedEdit: ActualRecoveryEdit | null
  requiresRecovery: boolean
  driftedCandidate: boolean
  denied?: string
  recoveryDispatchAuthorization: () => { allowed: boolean; message?: string }
  confirmedCandidate: (receipts: readonly (MutationBatchReceipt | undefined)[]) => RecoveryCandidateBinding | undefined
}

/** Only the actual, successfully committed writes can replace pre-dispatch file facts. */
function confirmedPostimages(root: string, before: RecoveryPatchSnapshot, receipts: readonly (MutationBatchReceipt | undefined)[]): boolean {
  try {
    const completed: RecoveryPatchSnapshot['files'] = new Map()
    for (const receipt of receipts) {
      if (receipt?.status !== 'committed') return false
      for (const absolute of receipt.affectedFiles) {
        const path = recoveryTargetIdentity(root, absolute)
        if (!path || completed.has(path)) return false
        const prior = before.files.get(path)
        const live = recoveryPatchFileFact(root, path)
        if (!prior || prior.kind === 'link' || live.kind !== 'file' || live.hash !== receipt.postImageHashes[absolute]) return false
        const pre = prior.kind === 'file' ? prior.hash : WorkspaceTransactionManager.missingPathDigest()
        if (pre !== receipt.preImageHashes[absolute] || pre === live.hash) return false
        if (prior.kind === 'file') {
          if (prior.mode !== live.mode || prior.dev !== live.dev || prior.ino !== live.ino) return false
        } else {
          // The governed writer opens ordinary files with 0666, subject to umask.
          const createdMode = process.platform === 'win32' ? 0o666 : 0o666 & ~process.umask()
          if ((Number(live.mode) & 0o7777) !== createdMode) return false
        }
        completed.set(path, live)
      }
    }
    return completed.size === before.files.size && recoveryPatchSnapshotMatches(root, before, completed)
  } catch {
    // A racing or unreadable file provides no evidence for advancing the batch.
    return false
  }
}

function bindingFailure(unavailable: boolean): string {
  const reason = recoveryBindingUnavailableReason()
  if (reason) return `[RECOVERY_SHADOW_CONTEXT_UNSUPPORTED] ${reason}`
  return unavailable
    ? '[RECOVERY_BINDING_UNAVAILABLE] Cannot establish a stable workspace identity. Restore workspace access before gathering fresh evidence.'
    : '[RECOVERY_CANDIDATE_DRIFT] The workspace differs from the failed candidate. Rerun the verifier before repairing.'
}

/** Admit a single action and recheck owner, candidate and actual targets at dispatch. */
export function prepareRecoveryAction(
  host: ChatEngineActionExecutorHost,
  action: ChatToolAction,
  root: string,
  ownerGeneration: number,
  failedReplay: boolean,
  conditional?: ConditionalRepair,
): RecoveryAction {
  const gate = host.workingState.recoveryGate
  const edit = action.type === 'write_file' || action.type === 'str_replace' || action.type === 'apply_patch' ? action : null
  // Shell actions can mutate source even when labelled as checks. A test-first
  // episode permits the attested failed check, never a substitute command.
  const requiresRecovery = !!edit || (action.type === 'sub_agent' && action.mutation === true) ||
    action.type === 'run_command' || (action.type === 'test_run' && !!gate &&
      (!!gate.reproduction || !gate.permitConsumed || !gate.admittedPlan))
  const current = conditional?.candidate ?? (gate && requiresRecovery ? host.currentRecoveryBinding() : null)
  const driftedCandidate = !!gate && requiresRecovery &&
    (!gate.binding || !current || !sameRecoveryBinding(gate.binding, current))
  const invalidate = (unavailable: boolean): void => {
    if (!host.isSubmissionCurrent(ownerGeneration)) return
    host.workingState = applyWorkingStateEvent(host.workingState, {
      type: unavailable ? 'recovery_binding_unavailable' : 'recovery_candidate_drift',
    })
    host.persistRecoveryWorkingState()
  }
  if (driftedCandidate) invalidate(!gate?.binding || !current)

  const proposedEdit = (gate || conditional) && edit ? actualRecoveryEdit(edit, root) : null
  const admission = gate?.satisfied && proposedEdit && current && !driftedCandidate
    ? 'repair_plan' in action
      ? admitRecoveryPlan(host.workingState, action.repair_plan, proposedEdit, current)
      : admitObservedEdit(host.workingState, proposedEdit, current)
    : undefined
  const admittedThisAction = admission?.admitted === true
  const equivalentRed = gate?.satisfied && gate.mutationFingerprint &&
    (requiresRecovery || action.type === 'test_run') &&
    gate.mutationFingerprint === (proposedEdit?.exactFingerprint ?? operationFingerprint(chatActionToolName(action), action)) &&
    host.workingState.failureSurface?.errorSignature === gate.failureSignature
  let denied: string | undefined
  if (gate && !failedReplay && ((requiresRecovery && !admittedThisAction) || equivalentRed)) {
    const detail = driftedCandidate
      ? bindingFailure(!gate.binding || !current)
      : equivalentRed
        ? '[RECOVERY_STRATEGY_CHANGE_REQUIRED] The proposed edit repeats the failed operation.'
        : gate.satisfied
          ? `[RECOVERY_PLAN_REQUIRED] ${formatRecoveryPlanRejection(host.workingState, admission?.reason, proposedEdit)}`
          : `[RECOVERY_EVIDENCE_REQUIRED] ${gate.requiredEvidence}`
    denied = `${detail} failure_signature=${gate.failureSignature}`
  } else if (admission?.admitted) {
    host.workingState = applyWorkingStateEvent(admission.state, { type: 'recovery_plan_consumed' })
    // A crash or unknown effect cannot leave this permit open for replay.
    host.persistRecoveryWorkingState()
  }

  let snapshot: RecoveryPatchSnapshot | undefined
  // Refresh an ordinary gate only for a real, settled failure that can be
  // rerun through this session. A recovered plan alone cannot authorize it.
  const failed = host.workingState.settledFailedVerifier
  const verifier = host.workingState.lastVerifier
  const canAdvance = gate?.reproduction || conditional || (admittedThisAction && current && failed &&
    failed.command === verifier?.identity && failed.exitCode === verifier.exitCode &&
    sameRecoveryBinding({ ...failed.candidate, workspaceRevision: current.workspaceRevision }, current) &&
    attestedFailedVerifierExecution(host.parity.sessionEvents, failed))
  return {
    proposedEdit, admittedThisAction, requiresRecovery, driftedCandidate,
    ...(denied ? { denied } : {}),
    recoveryDispatchAuthorization() {
      const recovered = host.recoveredOperationDispatchAuthorization(action)
      if (!recovered.allowed || (!admittedThisAction && !conditional)) return recovered
      if (!proposedEdit || !edit) return { allowed: false, message: bindingFailure(true) }
      const actual = actualRecoveryEdit(edit, root)
      // Only a fully observed transition can support a later, independent edit.
      // Test-first and conditional batches also depend on this proof to dispatch.
      try {
        if (canAdvance) snapshot = captureRecoveryPatchSnapshot(root, proposedEdit.targetIdentities)
      } catch {
        snapshot = undefined
        if (gate?.reproduction || conditional) {
          invalidate(true)
          return { allowed: false, message: bindingFailure(true) }
        }
      }
      const binding = host.currentRecoveryBinding()
      if (!host.isSubmissionCurrent(ownerGeneration) || !binding || !current || !sameRecoveryBinding(binding, current) ||
          (conditional && !currentConditionalRepair(host, root, conditional.receipt.command, conditional, binding)) ||
          actual?.editFingerprint !== proposedEdit.editFingerprint ||
          JSON.stringify(actual.existingTargetIdentities) !== JSON.stringify(proposedEdit.existingTargetIdentities)) {
        invalidate(!binding || !current)
        return { allowed: false, message: bindingFailure(!binding || !current) }
      }
      // A failed, interrupted or unknown write cannot advance a conditional repair.
      if (conditional) conditional.pending = true
      return recovered
    },
    confirmedCandidate(receipts) {
      if (!snapshot || !host.isSubmissionCurrent(ownerGeneration)) return
      const binding = host.currentRecoveryBinding()
      if (!binding || !current || !sameRecoveryBinding({ ...current, workspaceRevision: binding.workspaceRevision }, binding) ||
          !confirmedPostimages(root, snapshot, receipts)) return
      if (conditional) {
        conditional.candidate = binding
        conditional.pending = false
        if (!gate?.reproduction) return
      }
      return binding
    },
  }
}
