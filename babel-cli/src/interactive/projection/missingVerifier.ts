import { observedVerifierProcess } from '../../agent/chatEngineObservability.js'
import type { SessionEvent } from '../../agent/sessionEvents.js'
import { hasSettledVerifierResult } from '../../agent/sessionEventCausality.js'
import type { ChatResult } from '../../agent/chatEngineContracts.js'
import { chatProcessRestrictions, foregroundRestrictionProse } from '../../agent/chatForegroundCommitment.js'
import { isAuthoritativeVerifierCommand } from '../../agent/completionGatePolicy.js'
import type { ProjectedVerifierCheck } from './verifierCheckProjection.js'

const reviewEffects = 'Inspect the tool log and any partial effects before considering further execution.'

// Only repeat fixed, argument-free project checks. Targets can contain secrets or shell text.
function checkName(command: string, label = 'Check'): string {
  return /^(?:(?:npm|pnpm|yarn|bun) (?:run )?test|pytest|cargo test|go test \.\/\.\.\.|node --test)$/.test(command)
    ? `${label} "${command}"` : label === 'Check' ? 'The check' : label
}

type Diagnostic = { reason: string, next: string }

/** Explain missing completion evidence without granting authority or proposing a replay. */
export function missingVerifierDiagnostic(
  result: ChatResult, task: string, check: ProjectedVerifierCheck | undefined, events: readonly SessionEvent[],
  scope: 'full' | 'additional_attempt' = 'full',
): Diagnostic | undefined {
  const missing = 'No completion verifier receipt was recorded.'
  const live = result.verifierReceipt
  if (result.verifierTampered) return live ? undefined : {
    reason: `Verifier tampering was detected. ${missing}`,
    next: 'Review the integrity of the verifier and test files against a trusted revision.',
  }
  if (result.outcome === 'CANCELLED') return live ? undefined : { reason: `The run was cancelled. ${missing}`, next: reviewEffects }

  const call = result.toolCalls?.slice().reverse().find(entry => entry.tool === 'test_run' ||
    ((entry.tool === 'run_command' || entry.tool === 'await_command') && isAuthoritativeVerifierCommand(entry.target)))
  const process = call && observedVerifierProcess(call)
  const name = call ? checkName(call.target) : 'The check'
  const previous = check ?? live
  const stale = check?.historical || (!check && live?.stale)
  const prior = previous
    ? `${checkName(previous.command)} exited with code ${previous.exit_code}${stale ? ' and is stale for the current files' : ''}.`
    : ''
  // A current-turn journal can disambiguate repeated commands and exclude earlier or unrelated calls.
  const lastCheck = events.filter(event => event.kind === 'verifier_attempt' && event.tool_call_id &&
    event.exit_code !== undefined && (event.receipt || event.failed_execution) &&
    hasSettledVerifierResult(events, event)).at(-1)
  // A budget stop already describes the prior result. Report an additional
  // attempt without duplicating that result or inferring order from a tool list.
  const additional = scope === 'additional_attempt'
  const prefix = additional ? '' : prior + ' '
  const separate = lastCheck ? 'A later' : 'A separate'
  // Rejected proposals may have no exported call. Use only the validated terminal state,
  // never the proposal target or an earlier invocation's command, to describe this denial.
  const terminal = events.filter(event =>
    (event.kind === 'tool_failed' || event.kind === 'tool_completed' || event.kind === 'tool_cancelled') &&
    (event.tool_name === 'test_run' || (event.tool_call_id === call?.toolCallId && event.tool_name === call?.tool))
  ).at(-1)
  const afterCheck = !lastCheck || (terminal && 'tool_call_id' in terminal && lastCheck.kind === 'verifier_attempt' &&
    terminal.seq > lastCheck.seq && terminal.tool_call_id !== lastCheck.tool_call_id)
  if (afterCheck && terminal?.kind === 'tool_cancelled' && terminal.recovery_state === 'TOOL_NOT_STARTED' &&
      terminal.reason === 'pre_dispatch_denied_or_invalid') {
    const proposal = prior ? `${prefix}${separate} check` : 'The proposed check'
    return {
      reason: `${proposal} was blocked before dispatch because the request was denied or invalid.`,
      next: 'Review the check arguments, task restrictions and workspace permissions. Keep prohibited commands blocked.',
    }
  }
  const matchingCall = terminal && 'tool_name' in terminal && terminal.tool_call_id === call?.toolCallId &&
    terminal.tool_name === call?.tool
  const interrupted = process && process.status !== 'exited' && afterCheck && (!lastCheck || matchingCall)
  if (previous && !interrupted) {
    if (additional || live) return undefined
    return {
      reason: `${prior} ${missing}`,
      next: stale ? 'Review the changes made after the recorded check.'
        : 'Review the recorded output and which requirements the check covered.',
    }
  }
  const attempt = prior && call
    ? `${prefix}${checkName(call.target, separate + ' check')}`
    : name
  const evidence = prior ? 'This attempt has no settled receipt.' : missing
  switch (process?.status) {
    case 'simulated': return {
      reason: `${attempt} was simulated. It did not run. ${evidence}`,
      next: 'Review the dry-run setting and the check’s effects before considering execution.',
    }
    case 'blocked': return {
      reason: `${attempt} was blocked before dispatch. ${evidence}`,
      next: 'Review the task restrictions and workspace permissions. Keep prohibited commands blocked.',
    }
    case 'timed_out': return {
      reason: `${attempt} timed out. ${evidence}`,
      next: 'Review the timeout budget and any partial effects before considering further execution.',
    }
    case 'exited':
      if (Number.isInteger(process.exitCode)) return {
        reason: `${attempt} exited with code ${process.exitCode}. ${evidence}`,
        next: 'Review the recorded output and which requirements the check covered.',
      }
      break
    case 'cancelled': return { reason: `${attempt} was cancelled. ${evidence}`, next: reviewEffects }
    case 'terminated': return { reason: `${attempt} was terminated. ${evidence}`, next: reviewEffects }
    case 'unsettled': return {
      reason: `${attempt} started, but the host could not confirm a settled process result. ${evidence}`,
      next: 'Inspect the process log, child processes and partial effects before considering further execution.',
    }
    case 'started': return { reason: `${attempt} started. Its exit is unknown. ${evidence}`, next: reviewEffects }
  }
  if (result.toolCallAggregates?.verifier_execution_count) return {
    reason: `A verifier process started. ${missing}`, next: reviewEffects,
  }
  if (call) return {
    reason: `${name} has a recorded tool invocation. Process execution is unconfirmed. ${missing}`, next: reviewEffects,
  }
  const restrictions = chatProcessRestrictions(foregroundRestrictionProse(task))
  if (restrictions.commands || restrictions.tests) return {
    reason: `The task prohibits running ${restrictions.commands ? 'commands' : 'tests'}. ${missing}`,
    next: 'Keep the restriction in place and review the changes by inspection.',
  }
  // A command can have a real process result without being a completion
  // check. Only describe the final recorded action, never its arguments.
  const last = result.toolCalls?.at(-1)
  if (!additional && last?.tool === 'run_command') {
    const observed = observedVerifierProcess(last)
    if (observed?.status === 'exited' && Number.isInteger(observed.exitCode)) return {
      reason: `The last recorded command exited with code ${observed.exitCode}. Babel could not verify the requested behavior.`,
      next: observed.exitCode === 0
        ? 'Review what the command checked and identify a test for the outstanding requirement.'
        : 'Inspect the command failure before deciding how to continue.',
    }
    if (observed?.status === 'simulated') return {
      reason: 'The last recorded command was simulated. It did not run. The changes remain unverified.',
      next: 'Review the dry-run setting and the command’s effects before considering execution.',
    }
    if (observed?.status === 'blocked') return {
      reason: 'The last recorded command was blocked before it ran. The requested behavior remains unverified.',
      next: 'Review task restrictions and project permissions before continuing.',
    }
  }
  return {
    reason: result.toolCallAggregates?.verifier_attempt_count === 0 ? `No verifier tool call was recorded. ${missing}` : missing,
    next: 'Identify a permitted project check for the outstanding requirements and confirm its scope and side effects.',
  }
}
