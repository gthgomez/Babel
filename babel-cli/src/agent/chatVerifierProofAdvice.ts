/**
 * Chat settlement supports exact point witnesses, executed-case assertion
 * witnesses, and host-observed additive-export witnesses. No current frozen
 * target family is categorically unsettleable; an unexecuted or altered check
 * still fails closed through the normal receipt gates. This is only a
 * proof-planning hint, never a receipt or a gate.
 */
export function chatCannotSettleProofTarget(_target: string): boolean {
  return false
}
