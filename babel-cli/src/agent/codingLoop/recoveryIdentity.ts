import { isAbsolute, relative, resolve, sep } from 'node:path'
import { canonicalizeContained } from '../../bridge/workspaceBound.js'
import { capturePhysicalWorkspace } from '../../evidence/revisionBoundReceipt.js'
import { fileURLToPath } from 'node:url'

export const SHADOW_RECOVERY_UNSUPPORTED_MESSAGE =
  'Recovery is unavailable while BABEL_SHADOW_ROOT is configured: file reads and writes use the shadow overlay, but verifier commands execute against the project workspace. Rerun in a non-shadow workspace to bind the same candidate bytes.'

export function recoveryBindingUnavailableReason(): string | null {
  return process.env['BABEL_SHADOW_ROOT']?.trim() ? SHADOW_RECOVERY_UNSUPPORTED_MESSAGE : null
}

/** Resolve through the existing path-containment primitive before reduction. */
export function recoveryTargetIdentity(projectRoot: string, target: string): string | null {
  if (!target.trim() || target.includes('\0')) return null
  try {
    // safe_repo's fixed /app mount names the same contained candidate tree.
    // Reject traversal before URL parsing can normalize it away.
    const decoded = decodeURIComponent(target)
    if (decoded.split(/[\\/]/).includes('..')) return null
    if (decoded.startsWith('file:///app/')) target = decoded.slice('file:///app/'.length)
    else if (decoded.startsWith('/app/')) target = decoded.slice('/app/'.length)
    else if (target.startsWith('file:')) target = fileURLToPath(target)
    const root = canonicalizeContained(projectRoot)
    const absolute = canonicalizeContained(isAbsolute(target) ? target : resolve(root, target))
    const within = relative(root, absolute)
    if (!within || within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) return null
    return within.split(sep).join('/')
  } catch {
    return null
  }
}

/**
 * Bind the whole physical project. During an edit, the caller may separately
 * prove exact postimages for the named files while comparing all other inputs.
 */
export function recoveryWorkspaceRevision(projectRoot: string, omitTargets: readonly string[] = []): string | null {
  const paths: string[] = []
  for (const target of omitTargets) {
    const identity = recoveryTargetIdentity(projectRoot, target)
    if (!identity || identity !== target.split(sep).join('/')) return null
    paths.push(identity)
  }
  return capturePhysicalWorkspace(projectRoot, paths)?.digest ?? null
}
