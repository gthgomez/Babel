import type { BoundChatVerifierReceipt } from '../../evidence/chatRevisionBinding.js'
import type { ChatEngineActionExecutorHost } from '../chatEngineContracts.js'
import { resolveVerifierCacheIdentity } from '../chatEngineVerifierAdapter.js'
import { attestedFailedVerifierExecution, matchesFailedVerifierReplay } from './failedVerifierExecution.js'
import { recoveryTargetIdentity } from './recoveryIdentity.js'
import { failedAssertionRegistrations } from './testFirstRecovery.js'
import { sameRecoveryBinding, type RecoveryCandidateBinding } from './workingState.js'

/** Live only. The original receipt stays stale after a write, even as the candidate advances. */
export interface ConditionalRepair {
  readonly receipt: BoundChatVerifierReceipt
  readonly ownerGeneration: number
  candidate: RecoveryCandidateBinding
  pending: boolean
}

/** Only a real failed assertion can establish a conditional repair prerequisite. */
export function observeConditionalFailure(
  host: ChatEngineActionExecutorHost, ownerGeneration: number, toolCallId: string, output: string,
): ConditionalRepair | undefined {
  const receipt = host.lastVerifierReceipt
  const failed = host.workingState.settledFailedVerifier
  if (!failed || failed.toolCallId !== toolCallId || !receipt?.authority || !receipt.boundRevision ||
      receipt.stale !== false || !receipt.tests_failed || receipt.inputClosure?.mode !== 'bound' ||
      receipt.order?.seq !== failed.order.seq || receipt.order.sessionId !== failed.order.sessionId) return
  const registrations = failedAssertionRegistrations(output)
  if (registrations?.length !== receipt.tests_failed) return
  for (const registration of registrations) {
    const path = recoveryTargetIdentity(failed.owner.workspaceRoot, registration.file)
    if (!path || !receipt.inputClosure.digests[path]) return
  }
  return { receipt, ownerGeneration, candidate: failed.candidate, pending: false }
}

/** Recheck the original execution and the latest independently proved workspace at admission and dispatch. */
export function currentConditionalRepair(
  host: ChatEngineActionExecutorHost, root: string, command: string,
  proof: ConditionalRepair | undefined, binding: RecoveryCandidateBinding | null,
): boolean {
  const failed = host.workingState.settledFailedVerifier
  if (!proof || proof.pending || !binding || !failed) return false
  const advanced = proof.candidate.workspaceRevision !== failed.candidate.workspaceRevision
  if (!host.isSubmissionCurrent(proof.ownerGeneration) || proof.receipt.stale !== advanced ||
      !host.lastVerifierFailed || host.verifierTampered !== false || host.lastVerifierReceipt !== proof.receipt ||
      proof.receipt.order?.seq !== failed.order.seq || proof.receipt.order.sessionId !== failed.order.sessionId ||
      proof.receipt.command !== failed.command || proof.receipt.exit_code !== failed.exitCode ||
      !sameRecoveryBinding(binding, proof.candidate) ||
      !attestedFailedVerifierExecution(host.parity.sessionEvents, failed)) return false
  const identity = resolveVerifierCacheIdentity({ projectRoot: root, command })
  return matchesFailedVerifierReplay(failed, { command, owner: host.currentVerifierOwner(),
    cwd: identity.cwd, environmentFingerprint: identity.envKey })
}
