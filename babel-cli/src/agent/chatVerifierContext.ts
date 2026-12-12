import { capturePhysicalWorkspace, discoverVerifierInputClosure } from '../evidence/revisionBoundReceipt.js'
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
export function freezeChatVerifierCandidate(root: string): string | null {
  try {
    let closure = discoverVerifierInputClosure(root)
    if (closure.mode === 'unsupported' && closure.reason === 'Input closure exceeds the file cap')
      closure = discoverVerifierInputClosure(root, true)
    if (closure.mode !== 'bound' || closure.paths.length === 0) return null
    return capturePhysicalWorkspace(root)?.digest ?? null
  } catch { return null }
}

/** Both dispatch and settlement must have a complete matching measurement. */
export function chatVerifierCandidateCurrent(root: string, candidate: string | null): boolean {
  return candidate !== null && freezeChatVerifierCandidate(root) === candidate
}
