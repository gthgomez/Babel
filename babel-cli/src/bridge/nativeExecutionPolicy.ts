import type { SessionDescriptor } from '../executor/contracts.js'
import { chatSessionDir } from '../cli/runsLayout.js'
import { resolveExecutionProfile } from '../config/executionProfiles.js'
import {
  loadExecutionPolicyRecord, resolveExecutionPolicyChoice, type ExecutionPolicyChoice,
} from '../config/executionPolicySelection.js'

/** Capture a server-owned boundary once; remote requests cannot select it. */
export function resolveBridgeExecutionPolicy(
  explicitProfile?: string, env: NodeJS.ProcessEnv = process.env,
): Readonly<ExecutionPolicyChoice> {
  const selected = resolveExecutionPolicyChoice({
    ...(explicitProfile !== undefined ? { explicitProfile } : {}),
    ...(env['BABEL_EXECUTION_PROFILE'] !== undefined ? { environmentProfile: env['BABEL_EXECUTION_PROFILE'] } : {}),
  })
  return Object.freeze({ ...selected,
    expectedBoundary: resolveExecutionProfile(selected.profile).dockerSandbox ? 'docker' : 'host',
  })
}

/** Validate the descriptor and durable policy before native inference or control. */
export function nativeThreadExecutionPolicy(
  descriptor: SessionDescriptor, owned: Readonly<ExecutionPolicyChoice>, resumed = false,
): ExecutionPolicyChoice {
  if (descriptor.policyProfile !== owned.profile) {
    throw new Error('The thread execution profile differs from this bridge. Restart the bridge with the saved profile.')
  }
  const saved = loadExecutionPolicyRecord(chatSessionDir(descriptor.threadId))
  if (saved) {
    if (saved.profile !== owned.profile || saved.effectiveBoundary !== owned.expectedBoundary) {
      throw new Error('The saved execution boundary differs from this bridge. Resume with the original boundary.')
    }
    return { profile: saved.profile, source: 'persisted', expectedBoundary: saved.effectiveBoundary }
  }
  // Older shared threads did not publish an execution policy. Their descriptor
  // alone cannot establish that host execution was authorized.
  if (resumed && (owned.profile !== 'safe_repo' || owned.expectedBoundary !== 'docker')) {
    throw new Error('This shared thread has no proven execution policy. Resume it with Docker or start a new session.')
  }
  return { ...owned }
}
