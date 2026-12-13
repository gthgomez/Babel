import { inspectPhysicalWorkspace, discoverVerifierInputClosure, type PhysicalWorkspaceBindingFailure } from '../evidence/revisionBoundReceipt.js'
import { canonicalizeContained } from '../bridge/workspaceBound.js'
import type { RequiredVerifierRecord, VerifierEvidenceOwner } from '../executor/contracts.js'
import { analyzeVerifierIdentity } from '../services/verifierIdentity.js'
import { resolveVerifierCacheIdentity } from './chatEngineVerifierAdapter.js'

/** Freeze host acceptance identity independently from any verifier receipt. */
export function chatVerifierOwner(input: {
  projectRoot: string | null; sessionId: string; taskId: string; contractHash: string
}): VerifierEvidenceOwner | undefined {
  if (!input.projectRoot || ![input.sessionId, input.taskId, input.contractHash].every(value => value.length > 0)) return undefined
  try { return { workspaceRoot: canonicalizeContained(input.projectRoot), sessionId: input.sessionId, taskId: input.taskId, contractHash: input.contractHash } }
  catch { return undefined }
}

export function chatVerifierRequirements(owner: VerifierEvidenceOwner | undefined, commands: readonly string[], task: string, governedProjectRoot?: string): RequiredVerifierRecord[] {
  if (!owner) return []
  // Ownership is physical; the actual execution environment retains the host's
  // chosen root spelling. Never derive either from a receipt or recanonicalize
  // the frozen owner after an alias has been retargeted.
  const executionRoot = governedProjectRoot ?? owner.workspaceRoot
  try { if (canonicalizeContained(executionRoot) !== owner.workspaceRoot) return [] }
  catch { return [] }
  const explicitBroad = /\b(?:full[ -]suite|all (?:the )?tests|entire test suite|high[ -]assurance)\b/i.test(task)
  return commands.map(command => {
    const identity = analyzeVerifierIdentity(command)
    const context = resolveVerifierCacheIdentity({ projectRoot: executionRoot, command })
    return { command, executionContext: { workspaceRoot: owner.workspaceRoot, taskId: owner.taskId, contractHash: owner.contractHash,
      workingDirectory: context.cwd, environmentFingerprint: context.envKey, targetSelectors: identity?.targetSelectors ?? [] },
      requiredScope: explicitBroad || identity?.scope !== 'targeted' ? 'full_suite' : 'targeted', greenRequired: true }
  })
}

/**
 * Keep verifier-specific input limits and bind the same physical project as
 * recovery, including the Git index, modes and installed dependency bytes.
 */
export type ChatVerifierBindingFailure = PhysicalWorkspaceBindingFailure | 'verifier_inputs_unavailable' | 'no_verifier_inputs'
export type ChatVerifierCandidateInspection =
  | { candidate: string; reason?: never }
  | { candidate: null; reason: ChatVerifierBindingFailure }

/** Preserve why a host cannot bind evidence, separately from the process result. */
export function inspectChatVerifierCandidate(root: string): ChatVerifierCandidateInspection {
  try {
    let closure = discoverVerifierInputClosure(root)
    if (closure.mode === 'unsupported' && closure.reason === 'Input closure exceeds the file cap')
      closure = discoverVerifierInputClosure(root, true)
    if (closure.mode !== 'bound') return { candidate: null, reason: 'verifier_inputs_unavailable' }
    if (closure.paths.length === 0) return { candidate: null, reason: 'no_verifier_inputs' }
    const physical = inspectPhysicalWorkspace(root)
    return physical.status === 'bound'
      ? { candidate: physical.workspace.digest }
      : { candidate: null, reason: physical.reason }
  } catch { return { candidate: null, reason: 'workspace_unreadable' } }
}

/** Freeze the existing nullable candidate API for currency callers. */
export function freezeChatVerifierCandidate(root: string): string | null {
  return inspectChatVerifierCandidate(root).candidate
}

/** Safe, actionable host diagnostic; contains no project filenames or stderr. */
export function describeChatVerifierBindingFailure(reason: ChatVerifierBindingFailure): string {
  const detail: Record<ChatVerifierBindingFailure, string> = {
    workspace_unreadable: 'The physical project directory cannot be read. Restore project access before requesting a verification receipt.',
    git_identity_unresolved: 'Git metadata in the project or an ancestor cannot establish a consistent repository identity. Repair that metadata, or reopen an independent project outside the unresolved repository.',
    input_closure_unavailable: 'The complete physical workspace inputs cannot be safely measured. Resolve unsupported, inaccessible or changing inputs before requesting a verification receipt.',
    invalid_scope: 'The requested measurement scope cannot be safely bound to the project. Reopen the task with a valid project scope.',
    workspace_changed: 'The workspace changed while its identity was being measured. Wait for those changes to settle before retrying verification.',
    verifier_inputs_unavailable: 'The verifier input set cannot be safely measured. Resolve unsupported or inaccessible inputs before requesting a verification receipt.',
    no_verifier_inputs: 'No verifier input files can be bound in this project. Inspect the selected project directory and its test setup.',
  }
  return `Verifier evidence is unavailable (${reason}). ${detail[reason]} Repeating the same command while this condition persists cannot produce accepted proof.`
}

/** Both dispatch and settlement must have a complete matching measurement. */
export function chatVerifierCandidateCurrent(root: string, candidate: string | null): boolean {
  return candidate !== null && freezeChatVerifierCandidate(root) === candidate
}
