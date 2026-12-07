import { ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX } from './taskAcceptanceExecutableBinding.js'

/**
 * Chat aggregate verifier runs cannot identify the executed case for a generic
 * source assertion. This is a proof-planning hint, never a receipt or a gate.
 */
export function chatCannotSettleProofTarget(target: string): boolean {
  return target.startsWith(ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX)
}
