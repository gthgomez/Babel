import { randomUUID } from 'node:crypto'
import { relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { getScopedExecutionProfile } from '../config/executionPolicySelection.js'
import { hasHostCheckToolchain, type HostCheck } from '../sandboxHostCheck.js'
import type { ChatEngineStreamingLoopHost as Host } from './chatEngineContracts.js'
import { isReadOnlyChat } from './chatReadOnly.js'
import { isConfirmedDirectMutation, isVerifierAttemptTool } from './mutationTools.js'
import { REQUESTED_LOCAL_EXECUTION_KIND, taskProhibitsRequestedCommand } from './requestedLocalExecution.js'
import { readLocalNodeCheck } from './safe-node-check.js'
import { recordPolicyIntervened } from './sessionEvents.js'
import type { TurnRuntimeSnapshot } from './turnRuntime.js'
import { hashVerifierTrackedContent } from './verifierIntegrity.js'

import { HOST_CHECK_UNAVAILABLE } from './host-check-reasons.js'

// Automatic initiation is optional. When a clause qualifies execution in an
// unfamiliar way, leave the decision to the normal tool path. These tests can
// only suppress a host proposal, never authorize or amend a command.
export function withholdsAutomaticCheck(prose: readonly string[]): boolean {
  const execution = /\b(?:runs?|running|execut\w*|launch\w*|commands?|shell|scripts?|testing|tests?|suites?|checks?|verification|verify|npm|node|anything|(?:sub)?process(?:es)?)\b/i
  const limited = /\b(?:no|not|never|don['’]t|mustn['’]t|cannot|can['’]t|without|skip|avoid|omit|defer|stop|prevent|forbid\w*|disallow\w*|exclude|disabled?|except|prohibited|instead|manual\w*)\b/i
  // An approval condition can occupy its own sentence or requirements item.
  // Do not infer that a preceding or following execution request waives it.
  const pending = /\b(?:ask|approv\w*|permission|consent|confirm\w*|authori[sz]\w*|wait|pause|hold (?:off|on)|check with me|go[- ]ahead|(?:edits?|patch|changes?) only|only (?:make )?(?:the )?(?:edits?|patch|changes?))\b/i
  const deferred = /\b(?:later|unless|until|only (?:if|after)|before (?:running|executing)|when I|if I|I will|I['’]ll|leave .+ to me)\b/i
  return prose.some(line => pending.test(line) || line.split(/(?<=[.!?;])\s+/).some(clause => {
    if (/\b(?:once|one time|one run|no retries|do not (?:rerun|repeat))\b/i.test(clause)) return true
    // Protecting test files does not prohibit executing them.
    if (/^(?:please )?(?:do not|don['’]t|never) (?:edit|modify|change) (?:the )?tests?[.!;]?$/i.test(clause.trim())) return false
    return execution.test(clause) && (deferred.test(clause) || limited.test(clause))
  }))
}

function allowed(host: Host, command: string): boolean {
  const { processRestrictions: rules } = host.getForegroundToolPolicy()
  const prose = host.getForegroundRestrictionProse()
  return process.platform !== 'win32' && !isReadOnlyChat() && process.env['BABEL_ASK'] !== 'true' && !host.hardPlanMode &&
    host.executionProfile !== 'plan' && !host.options.toolExecutorForTesting &&
    !host.verifierTampered && !host.verifierInputsUnfrozen && !host.parity.sessionPersistenceBoundaryFailed &&
    getScopedExecutionProfile(process.env['BABEL_EXECUTION_PROFILE']) === 'host_native' &&
    !rules.commands && !rules.tests && (rules.onlyCommand === undefined || rules.onlyCommand === command) &&
    !taskProhibitsRequestedCommand(prose, command, host.options.projectRoot) &&
    !withholdsAutomaticCheck(prose)
}

/** Only a completed red with a later confirmed edit to different bytes is replayable. */
function missingAfterEdit(host: Host, command: string, files: ReadonlyMap<string, string>): boolean {
  const log = host.toolCallLog
  if (log.some(row => row.tool === 'sub_agent' || row.tool === 'await_command' ||
      (row.tool !== 'test_run' && row.effect_status === 'indeterminate') || row.simulated)) return false
  const processes = log.filter(row => isVerifierAttemptTool(row.tool))
  const events = host.parity.sessionEvents.events.filter(e => e.turn_id === host.parity.turnId &&
    (e.kind === 'verifier_attempt' || ('tool_name' in e && isVerifierAttemptTool(e.tool_name))))
  if (!processes.length) return !host.lastVerifierReceipt && !host.executedVerifierLedger.length && !events.length
  if (events.some(e => !('tool_call_id' in e) || !processes.some(p => p.toolCallId === e.tool_call_id))) return false
  return processes.every(prior => {
    if (prior.tool !== 'test_run' || prior.target !== command || prior.exit_code !== 1 ||
        !prior.processCompleted || !prior.verifierExecuted || !prior.toolCallId ||
        prior.working_directory !== host.options.projectRoot) return false
    const history = events.filter(e => 'tool_call_id' in e && e.tool_call_id === prior.toolCallId)
    const result = history.find(e => e.kind === 'verifier_attempt' && e.authoritative && e.exit_code === 1)
    const inputs = result?.kind === 'verifier_attempt' && result.receipt?.inputClosure
    if (!inputs || inputs.mode !== 'bound' || history.filter(e => e.kind === 'tool_started').length !== 1 ||
        !history.some(e => e.kind === 'tool_failed' && e.exit_code === 1)) return false
    return log.slice(log.indexOf(prior) + 1).some(row =>
      isConfirmedDirectMutation(row.tool, row.error, row.effect_status) && row.mutation_paths?.some(path => {
        const name = relative(prior.working_directory!, path)
        const text = files.get(name)
        return text !== undefined && !!inputs.digests[name] && inputs.digests[name] !== hashVerifierTrackedContent(name, text)
      }))
  })
}

/**
 * Freeze before the first provider turn. Discovery may supply a diagnostic
 * suite when the gate requires checking, never a replacement for a requirement.
 */
export function prepareMissingLocalCheck(
  host: Host, runtime: TurnRuntimeSnapshot, generation: number,
): (() => HostCheck | undefined) | undefined {
  const scope = host.options.executionScope
  const contract = host.parity.liveAuthority?.taskContract
  if (scope?.kind !== 'project' || scope.projectRoot !== host.options.projectRoot ||
      runtime.taskIntent !== 'execute' || runtime.effectiveOperation === 'READ_ONLY' || runtime.presentationOnly ||
      runtime.continuedTask || runtime.objectiveContinuation || runtime.amendments?.length ||
      host.options.resumeExisting || host.options.retainedHistory || !contract?.frozen ||
      contract.acceptance.some(item => item.required && item.verification.kind === REQUESTED_LOCAL_EXECUTION_KIND) ||
      contract.user_request !== runtime.taskText || !contract.allowed_effects.includes('idempotent')) return
  const root = scope.projectRoot
  const required = host.getResolvedRequiredVerifiers()
  const choices = required.length ? required : host.discoveredTestCommands.map(item => item.command)
  const command = choices.length === 1 ? choices[0] : undefined
  const original = command && allowed(host, command) ? readLocalNodeCheck(root, command) : undefined
  let lastProposalAt = -1
  return () => {
    if (host.gateStrikes !== 1 || !host.gatePolicy || host.gatePolicy === 'none' ||
        !host.hasTaskMutationForCompletion() || !host.parity.turnId || host.toolCallLog.length === lastProposalAt) return
    lastProposalAt = host.toolCallLog.length
    const unavailable = (detail: typeof HOST_CHECK_UNAVAILABLE[number]) => {
      if (!host.lastVerifierReceipt) recordPolicyIntervened(host.parity.sessionEvents, host.parity.turnId!, {
        source: 'completion_gate', action: 'host_check_unavailable', detail,
      })
      return undefined
    }
    if (!command || (contract.verifier_requirements.length && !contract.verifier_requirements.includes(command))) {
      return unavailable(HOST_CHECK_UNAVAILABLE[0])
    }
    const current = () => host.isSubmissionCurrent(generation) && !host._cancelled && !host.abortController.signal.aborted &&
      !host.runControl?.stop() && host.checkBudgets(true).ok && host.parity.liveAuthority?.taskContract === contract &&
      allowed(host, command)
    if (!current()) return unavailable(HOST_CHECK_UNAVAILABLE[1])
    if (!original) return unavailable(HOST_CHECK_UNAVAILABLE[2])
    const candidate = readLocalNodeCheck(root, command)
    if (!candidate) return unavailable(HOST_CHECK_UNAVAILABLE[2])
    if (!missingAfterEdit(host, command, candidate.files)) return
    if (!hasHostCheckToolchain(root, command)) return unavailable(HOST_CHECK_UNAVAILABLE[4])
    const edits = new Set(host.toolCallLog.flatMap(row =>
      isConfirmedDirectMutation(row.tool, row.error, row.effect_status)
        ? (row.mutation_paths ?? []).map(path => relative(root, path)) : []))
    const frozen = [...original.tests, 'package.json']
    const changed = [...candidate.files.keys()].filter(path => candidate.files.get(path) !== original.files.get(path))
    if (!changed.length || !changed.every(path => edits.has(path)) ||
        frozen.some(path => edits.has(path) || candidate.files.get(path) !== original.files.get(path)) ||
        contract.verifier_requirements.length && frozen.some(path =>
          (path !== 'package.json' || command.startsWith('npm ')) && (!contract.protected_paths.includes(path) ||
           host.verifierDependencyHashes.get(path) !== hashVerifierTrackedContent(path, original.files.get(path)!)))) {
      return unavailable(HOST_CHECK_UNAVAILABLE[3])
    }
    return {
      id: 'host-check-' + randomUUID(), command, root, files: candidate.files,
      current: () => current() && isDeepStrictEqual(candidate, readLocalNodeCheck(root, command)),
    }
  }
}
