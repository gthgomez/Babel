import type { SessionEvent } from './sessionEvents.js'
import { hasSettledVerifierResult } from './sessionEventCausality.js'
import { redactSecrets } from '../utils/redaction.js'
import { HOST_CHECK_UNAVAILABLE } from './host-check-reasons.js'
import { UNBOUND_VERIFICATION_ACTION } from './chatTerminalReason.js'

/** Render untrusted labels as bounded quoted data, never as commands or markup. */
function label(value: unknown): string {
  if (typeof value !== 'string') return ''
  const text = redactSecrets(value).replace(/[\p{C}\s]+/gu, ' ').replace(/[`<>]/g, '').trim()
  return text ? JSON.stringify(text.slice(0, 240)) : ''
}

/** Include the actual missing behavior in the check request when available. */
export function focusedCheckAction(events: readonly SessionEvent[]): string | undefined {
  const decision = events.filter(event => event.kind === 'completion_decision').at(-1)
  if (decision?.kind !== 'completion_decision' || decision.final_outcome !== 'UNVERIFIED_PATCH' ||
      !Array.isArray(decision.acceptance_evidence)) return
  const row = decision.acceptance_evidence.find(item => item?.required === true &&
    item.status === 'missing' && item.proof_plan === 'propose_focused_check')
  const description = label(row?.description)
  if (description) return `This task has no check bound to ${description}. ${UNBOUND_VERIFICATION_ACTION}`
}

/** Summarize a turn without assigning verification credit. Never reuse an older check's diagnosis. */
export function checkFollowUp(events: readonly SessionEvent[]): {
  unavailable?: string
  snapshot?: true
  failure?: string
} {
  const last = events.filter(event => event.kind === 'verifier_attempt' ||
    (event.kind === 'policy_intervened' && event.source === 'completion_gate' &&
      event.action === 'host_check_unavailable')).at(-1)
  if (!last) return {}
  if (last.kind === 'policy_intervened') {
    const reason = HOST_CHECK_UNAVAILABLE.find(item => item === last.detail)
    return reason ? { unavailable: reason } : {}
  }
  if (last.kind !== 'verifier_attempt' || !last.tool_call_id || !hasSettledVerifierResult(events, last) ||
      events.some(event => event.seq > last.seq && (event.kind === 'mutation_batch' ||
        ((event.kind === 'tool_cancelled' || event.kind === 'tool_started') && (event.tool_name === 'test_run' || event.tool_name === 'run_command'))))) return {}
  const snapshot = last.receipt?.host_check?.kind === 'private-node-snapshot' &&
    last.receipt.host_check.tool_call_id === last.tool_call_id && events.some(event => event.kind === 'policy_intervened' &&
    event.source === 'completion_gate' && event.action === 'host_check_snapshot' &&
    event.detail === last.tool_call_id && event.seq < last.seq)
  const origin = snapshot ? { snapshot: true as const } : {}
  const receipt = last.receipt
  if (!last.authoritative || !receipt || receipt.stale || !last.exit_code || last.exit_code !== receipt.exit_code) return origin
  const state = events.filter(event => event.kind === 'working_state_snapshot' && event.seq > last.seq).at(-1)
  const failure = state?.kind === 'working_state_snapshot' ? state.state?.failureSurface : undefined
  if (failure?.kind !== 'TEST_FAILURE' || failure.exitCode !== receipt.exit_code ||
      failure.verifierId !== receipt.command || !Array.isArray(failure.failingTests)) return origin
  const test = label(failure.failingTests[0])
  return test ? { ...origin, failure: `Inspect the failing case ${test} and reread the affected source. Apply a correction and rerun the same permitted check.` } : origin
}
