/**
 * Thin ChatEngine bindings so coding-loop logic does not grow chatEngine.ts.
 */

import { classifyFailureSurface } from './failureSurface.js'
import { compileObservation } from './observationCompiler.js'
import {
  applyWorkingStateEvent,
  greenVerifierClearsRecoveryGate,
  sameRecoveryBinding,
  reproductionEdited,
  type WorkingState,
  type RecoveryCandidateBinding,
  type VerifierTestCounts,
} from './workingState.js'
import { rememberReadInjection, selectReadWindow } from './readWindow.js'
import { recoveryTargetIdentity } from './recoveryIdentity.js'
import { captureLocalizationCandidates, captureLocalizationTestHints, startFailureLocalization } from './failureLocalization.js'
import type { TestFirstReproduction } from './testFirstRecovery.js'
import type { ReadInjectionCache } from './readWindow.js'

/**
 * After a verifier command, update WorkingState + last-failed flag.
 */
export function ingestVerifierResult(input: {
  state: WorkingState
  tool: string
  target: string
  exitCode: number
  stdout: string
  stderr: string
  summary: string
  testCounts?: VerifierTestCounts
  knownBaselineSignature?: string
  verifierId?: string
  workspaceRevision?: string
  recoveryBinding?: RecoveryCandidateBinding
  recoveryProjectRoot?: string
  reproduction?: TestFirstReproduction
}): { state: WorkingState; lastVerifierFailed: boolean } {
  let state = applyWorkingStateEvent(input.state, {
    type: 'verifier',
    identity: input.target,
    exitCode: input.exitCode,
    summary: input.summary,
    ...(input.testCounts ? { testCounts: input.testCounts } : {}),
  })
  if (input.exitCode !== 0) {
    const compiled = compileObservation({
      tool: input.tool,
      target: input.target,
      command: input.target,
      exitCode: input.exitCode,
      stdout: input.stdout,
      stderr: input.stderr,
    })
    state = applyWorkingStateEvent(state, {
      type: 'failure_surface',
      surface: classifyFailureSurface({
        observation: compiled,
        ...(state.failureSurface?.errorSignature !== undefined
          ? { previousSignature: state.failureSurface.errorSignature }
          : {}),
        ...(state.baselineFailureSignature !== undefined
          ? { knownBaselineSignature: state.baselineFailureSignature }
          : {}),
        ...(input.knownBaselineSignature !== undefined
          ? { knownBaselineSignature: input.knownBaselineSignature }
          : {}),
        ...(input.verifierId !== undefined ? { verifierId: input.verifierId } : {}),
        ...(input.workspaceRevision !== undefined ? { workspaceRevision: input.workspaceRevision } : {}),
      }),
    })
    if (
      state.failureSurface &&
      // Keep a bound red after every mutation. Only a demonstrated test
      // addition can carry unchanged source reads into implementation.
      (state.lastMutation || input.state.recoveryGate) &&
      ['TEST_FAILURE', 'TYPECHECK_FAILURE', 'BUILD_FAILURE', 'LINT_FAILURE', 'RUNTIME_FAILURE', 'UNKNOWN_FAILURE', 'BASELINE_FAILURE'].includes(state.failureSurface.kind)
    ) {
      const rawTargets = [
        ...state.failureSurface.failingFiles,
        ...(state.lastMutation?.path ? [state.lastMutation.path] : []),
      ].filter((value) => value.trim().length > 0)
      const failingTargets = input.recoveryProjectRoot
        ? rawTargets.map((value) => recoveryTargetIdentity(input.recoveryProjectRoot!, value)).filter((value): value is string => value !== null)
        : rawTargets
      // A controller-observed prior edit is an implicated target. A path in
      // diagnostic output alone is only a localization candidate.
      const mutationTarget = state.lastMutation?.path && input.recoveryProjectRoot
        ? recoveryTargetIdentity(input.recoveryProjectRoot, state.lastMutation.path)
        : state.lastMutation?.path ?? null
      const trustedTargets = mutationTarget ? failingTargets : []
      const failureSignature = state.failureSurface.errorSignature
      const previousGate = input.state.recoveryGate
      const reproduction = !previousGate && state.failureSurface.kind === 'TEST_FAILURE' && input.recoveryBinding
        ? input.reproduction : undefined
      const sameFailedCandidate = previousGate?.binding && input.recoveryBinding && !reproductionEdited(input.state) &&
        previousGate.failureSignature === failureSignature &&
        sameRecoveryBinding(previousGate.binding, input.recoveryBinding)
      if (sameFailedCandidate) {
        // Re-running the same red verifier observes the same episode. It cannot
        // replenish a spent localization allowance or a consumed repair permit.
        if (input.state.localization) state = applyWorkingStateEvent(state, {
          type: 'localization_update', localization: input.state.localization,
        })
      } else {
        state = applyWorkingStateEvent(state, {
          type: 'recovery_gate',
          failureSignature,
          ...(input.recoveryBinding ? { binding: input.recoveryBinding } : {}),
          ...(reproduction && input.recoveryBinding ? { reproduction: {
            initialRevision: input.recoveryBinding.workspaceRevision, remainingTargets: reproduction.targets,
          } } : {}),
          requiredEvidence: reproduction
            ? 'Inspect each implementation target before editing. Unchanged reads already delivered for these checks remain available.'
            : 'Acquire discriminating evidence before another mutation: reread the failing assertion and inspect the relevant caller/callee boundary.',
          ...(state.lastMutation?.fingerprint ? { mutationFingerprint: state.lastMutation.fingerprint } : {}),
          ...(trustedTargets.length > 0 ? { failingTargets: trustedTargets } : {}),
          hypothesisAtFailure: state.currentHypothesis,
        })
        if (input.recoveryBinding && input.recoveryProjectRoot) {
          for (const read of reproduction?.reads ?? []) {
            state = applyWorkingStateEvent(state, {
              type: 'add_evidence', evidence: `${read.tool}:${read.target}`,
              provenance: { ...read, binding: input.recoveryBinding, failureSignature },
            })
          }
          const candidates = captureLocalizationCandidates({
            projectRoot: input.recoveryProjectRoot, stdout: input.stdout,
            stderr: input.stderr, tool: input.tool, command: input.target,
          })
          // A prior edit must not hide a remaining assertion's dependency.
          // Preserve direct recovery for an already implicated non-test target.
          if (trustedTargets.length === 0 || candidates.some(candidate => candidate.source === 'test_identity')) {
            state = applyWorkingStateEvent(state, {
            type: 'localization_begin',
            localization: startFailureLocalization(
              failureSignature,
              input.recoveryBinding,
              candidates,
              captureLocalizationTestHints({
                stdout: input.stdout, stderr: input.stderr, tool: input.tool, command: input.target,
              }),
            ),
            })
          }
        }
      }
    }
  } else if (
    !greenVerifierClearsRecoveryGate(input.exitCode, input.summary, input.testCounts) &&
    input.state.localization
  ) {
    // The verifier event drops localization along with a real green. A
    // zero-test green is not a new episode and must not refill a spent
    // localization allowance while the open gate stays in place.
    state = applyWorkingStateEvent(state, {
      type: 'localization_update',
      localization: input.state.localization,
    })
  }
  return { state, lastVerifierFailed: !greenVerifierClearsRecoveryGate(input.exitCode, input.summary, input.testCounts) }
}

/**
 * Remember a bounded or complete full-file read using the range-aware cache.
 */
export function rememberFullReadWindow(
  cache: ReadInjectionCache,
  pathKey: string,
  fileHash: string,
  stdout: string,
  contextEpoch = 0,
): void {
  const window = selectReadWindow(stdout, { kind: 'full' })
  if (window.truncated) {
    rememberReadInjection(
      cache,
      `${pathKey}::${window.startLine}-${window.endLine}::epoch=${Math.max(0, Math.floor(contextEpoch))}`,
      fileHash,
    )
    return
  }
  rememberReadInjection(
    cache,
    `${pathKey}::full::epoch=${Math.max(0, Math.floor(contextEpoch))}`,
    fileHash,
  )
}
