import { randomUUID } from 'node:crypto'
import { relative, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { getScopedExecutionProfile } from '../config/executionPolicySelection.js'
import { hasHostCheckToolchain, type HostCheck } from '../sandboxHostCheck.js'
import { uniqueVerifierCommands } from '../services/verifierIdentity.js'
import { redactSecrets } from '../utils/redaction.js'
import type { ChatEngineStreamingLoopHost as Host } from './chatEngineContracts.js'
import { recordChatHarnessFeedback } from './chatHarnessFeedback.js'
import { isReadOnlyChat } from './chatReadOnly.js'
import { isConfirmedDirectMutation, isVerifierAttemptTool } from './mutationTools.js'
import { hasRequestedLocalExecution, REQUESTED_LOCAL_EXECUTION_KIND, taskProhibitsRequestedCommand } from './requestedLocalExecution.js'
import { readLocalNodeCheck } from './safe-node-check.js'
import { recordPolicyIntervened } from './sessionEvents.js'
import { taskEditDenial } from './task-edit-constraints.js'
import type { TurnRuntimeSnapshot } from './turnRuntime.js'
import { hashVerifierTrackedContent } from './verifierIntegrity.js'

import { HOST_CHECK_PREFLIGHT, HOST_CHECK_UNAVAILABLE, type HostCheckPreflightReason } from './host-check-reasons.js'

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
  return prose.some(line => line.split(/(?<=[.!?;])\s+/).some(clause => {
    // A file-specific write limit leaves a private snapshot available.
    // An unqualified "edits only" or a separate approval condition still wins.
    if (pending.test(clause) && !/^(?:please )?only (?:edit|change) (?:[\w-]+\/)*[\w-][\w.-]*\.\w+[.!;]?$/i.test(clause.trim())) return true
    if (/\b(?:once|one time|one run|no retries|do not (?:rerun|repeat))\b/i.test(clause)) return true
    // Protecting test files does not prohibit executing them.
    if (/^(?:please )?(?:do not|don['’]t|never) (?:edit|modify|change) (?:the )?tests?[.!;]?$/i.test(clause.trim())) return false
    return execution.test(clause) && (deferred.test(clause) || limited.test(clause))
  }))
}

function admissionUnavailable(host: Host, command: string): HostCheckPreflightReason | undefined {
  const { processRestrictions: rules } = host.getForegroundToolPolicy()
  const prose = host.getForegroundRestrictionProse()
  if (isReadOnlyChat() || process.env['BABEL_ASK'] === 'true' || host.hardPlanMode ||
      host.executionProfile === 'plan' || rules.commands || rules.tests ||
      (rules.onlyCommand !== undefined && rules.onlyCommand !== command) ||
      taskProhibitsRequestedCommand(prose, command, host.options.projectRoot) || withholdsAutomaticCheck(prose)) {
    return 'policy_withheld'
  }
  if (host.verifierTampered || host.verifierInputsUnfrozen || host.parity.sessionPersistenceBoundaryFailed) {
    return 'integrity_unavailable'
  }
  if (process.platform === 'win32' && !command.startsWith('node --test ')) return 'platform_unsupported'
  if (host.options.toolExecutorForTesting) return 'custom_executor'
  if (getScopedExecutionProfile(process.env['BABEL_EXECUTION_PROFILE']) !== 'host_native') return 'profile_unsupported'
}

function allowed(host: Host, command: string): boolean {
  return admissionUnavailable(host, command) === undefined
}

/** Explain capability limits before model work; this neither grants nor dispatches a command. */
function preflightFrozenChecks(host: Host, root: string, commands: readonly string[], confinePreservationChecks: boolean): void {
  const turnId = host.parity.turnId
  if (!turnId || !commands.length || host.parity.sessionEvents.events.some(event =>
    event.kind === 'policy_intervened' && event.turn_id === turnId && event.source === 'verification_preflight' &&
    event.action === 'automatic_check_support')) return
  const unavailable = uniqueVerifierCommands(commands).flatMap(command => {
    const pathLimited = taskEditDenial(host.getForegroundRestrictionProse(),
      { type: 'run_command', command }, root, () => false, confinePreservationChecks)?.detail === 'task-path-limit'
    const reason = admissionUnavailable(host, command) ??
      (!readLocalNodeCheck(root, command, { pathLimited }) ? 'adapter_unsupported' :
        !hasHostCheckToolchain(root, command) ? 'toolchain_unavailable' : undefined)
    if (!reason) return []
    const label = redactSecrets(command).replace(/[\p{C}\s]+/gu, ' ').replace(/[`<>]/g, '').slice(0, 240)
    return [{ command: label, reason }]
  })
  if (!unavailable.length) return
  recordPolicyIntervened(host.parity.sessionEvents, turnId, {
    source: 'verification_preflight', action: 'automatic_check_support', detail: JSON.stringify(unavailable),
  })
  recordChatHarnessFeedback(host, 'Automatic check support for the frozen requirements:\n' +
    unavailable.map(item => '- ' + JSON.stringify(item.command) + ': ' + HOST_CHECK_PREFLIGHT[item.reason]).join('\n') +
    '\nThese are advisory capability diagnostics. The normal governed command route still applies its task, trust and execution policy. ' +
    'No requirement is satisfied or removed by an unavailable automatic adapter.')
}

/** A started check is replayable only after a completed red and a confirmed change to its inputs. */
function missingAfterEdit(
  host: Host, command: string, files: ReadonlyMap<string, string>, admitted: ReadonlyMap<string, unknown>,
  pathLimited: boolean,
): boolean {
  const log = host.toolCallLog
  if (log.some(row => row.tool === 'sub_agent' || row.tool === 'await_command' ||
      (row.tool !== 'test_run' && row.effect_status === 'indeterminate') || row.simulated)) return false
  const processes = log.filter(row => isVerifierAttemptTool(row.tool))
  const events = host.parity.sessionEvents.events.filter(e => e.turn_id === host.parity.turnId &&
    (e.kind === 'verifier_attempt' || ('tool_name' in e && isVerifierAttemptTool(e.tool_name))))
  if (!processes.length) return !host.lastVerifierReceipt && !host.executedVerifierLedger.length && !events.length
  if (processes.every(p => p.preDispatchNoEffect) && (host.lastVerifierReceipt || host.executedVerifierLedger.length)) return false
  if (events.some(e => !('tool_call_id' in e) || !processes.some(p => p.toolCallId === e.tool_call_id))) return false
  return processes.every(prior => {
    if (!prior.toolCallId) return false
    const history = events.filter(e => 'tool_call_id' in e && e.tool_call_id === prior.toolCallId)
    if (prior.preDispatchNoEffect) {
      // The unconfined command was never dispatched. Require both halves
      // of that exact cancellation, with no start or execution evidence.
      const [proposal, cancellation] = history
      return pathLimited && !prior.toolCallId.startsWith('host-check-') && prior.target === command &&
        (prior.tool === 'run_command' || prior.tool === 'test_run') &&
        prior.error === 'blocked' && prior.detail === 'task-path-limit' && prior.exit_code === 1 &&
        !prior.processExecuted && !prior.processCompleted && !prior.processExecutionId &&
        !prior.verifierExecuted && !prior.effect_status && !prior.mutation_paths?.length &&
        history.length === 2 && proposal?.kind === 'tool_proposed' && cancellation?.kind === 'tool_cancelled' &&
        proposal.tool_name === prior.tool && cancellation.tool_name === prior.tool &&
        proposal.target_summary === command && cancellation.target_summary === command &&
        proposal.action_index === prior.index && cancellation.action_index === prior.index &&
        proposal.idempotency_key === prior.toolCallId && cancellation.idempotency_key === prior.toolCallId &&
        cancellation.preDispatchNoEffect === true &&
        cancellation.recovery_state === 'TOOL_NOT_STARTED' && cancellation.reason === 'pre_dispatch_denied_or_invalid'
    }
    if (!prior.processExecuted || !prior.processCompleted || !prior.verifierExecuted ||
        prior.working_directory !== host.options.projectRoot) return false
    const result = history.find(e => e.kind === 'verifier_attempt' && e.authoritative && e.exit_code === prior.exit_code)
    const receipt = result?.kind === 'verifier_attempt' ? result.receipt : undefined
    const inputs = receipt?.inputClosure
    if (!receipt || receipt.command !== prior.target || !inputs || inputs.mode !== 'bound' ||
        history.filter(e => e.kind === 'tool_started').length !== 1) return false
    if (prior.exit_code === 0) {
      // A completed sibling check or npm alias cannot settle this missing
      // argv, but neither should it bar a first attempt at that obligation.
      const testAlias = (command === 'npm test' && prior.target === 'npm run test') ||
        (command === 'npm run test' && prior.target === 'npm test')
      return prior.target !== command && (admitted.has(prior.target) || testAlias) &&
        !prior.error && !prior.mutation_paths?.length && receipt.exit_code === 0 &&
        history.some(e => e.kind === 'tool_completed' && e.exit_code === 0)
    }
    if (prior.tool !== 'test_run' || prior.target !== command || prior.exit_code !== 1 ||
        !history.some(e => e.kind === 'tool_failed' && e.exit_code === 1)) return false
    return log.slice(log.indexOf(prior) + 1).some(row =>
      isConfirmedDirectMutation(row.tool, row.error, row.effect_status) && row.mutation_paths?.some(path => {
        const name = relative(prior.working_directory!, path).split(sep).join('/')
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
      runtime.presentationOnly ||
      runtime.continuedTask || runtime.objectiveContinuation || runtime.amendments?.length ||
      host.options.resumeExisting || host.options.retainedHistory || !contract?.frozen ||
      contract.user_request !== runtime.taskText) return
  const root = scope.projectRoot
  const confinePreservationChecks = runtime.taskShape?.verification !== undefined || runtime.taskShape?.verificationOnly !== undefined
  // Discovered scripts are not owner requirements and cannot enter this advice.
  preflightFrozenChecks(host, root, contract.verifier_requirements, confinePreservationChecks)
  if (runtime.taskIntent !== 'execute' || runtime.effectiveOperation === 'READ_ONLY' ||
      hasRequestedLocalExecution(contract.provenance.records) ||
      contract.acceptance.some(item => item.required && item.verification.kind === REQUESTED_LOCAL_EXECUTION_KIND) ||
      !contract.allowed_effects.includes('idempotent')) return
  const required = host.getResolvedRequiredVerifiers()
  const choices = uniqueVerifierCommands(required.length ? required : host.discoveredTestCommands.map(item => item.command))
  // Discovery alone still needs one unambiguous check. Multiple commands and
  // named scripts must each have independently entered the frozen contract.
  const candidates = choices.filter(command => contract.verifier_requirements.includes(command) ||
    (!contract.verifier_requirements.length && choices.length === 1 && !command.startsWith('npm run test:')))
  const pathLimited = (command: string) => taskEditDenial(host.getForegroundRestrictionProse(),
    { type: 'run_command', command }, root, () => false, confinePreservationChecks)?.detail === 'task-path-limit'
  const capture = (command: string) => readLocalNodeCheck(root, command, { pathLimited: pathLimited(command) })
  const originals = new Map<string, NonNullable<ReturnType<typeof readLocalNodeCheck>>>()
  for (const command of candidates) {
    const original = allowed(host, command) && capture(command)
    if (original) originals.set(command, original)
  }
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
    if (!candidates.length) return unavailable(HOST_CHECK_UNAVAILABLE[0])
    const priorSuccess = host.toolCallLog.some(row => isVerifierAttemptTool(row.tool) && row.exit_code === 0)
    const missing = priorSuccess ? host.buildGateFeedback().missingVerifierCommands : candidates
    if (!missing?.length) return
    const pending = candidates.filter(command => missing.includes(command))
    const command = pending.find(candidate => originals.has(candidate)) ?? pending[0]
    if (!command) return unavailable(HOST_CHECK_UNAVAILABLE[0])
    const original = originals.get(command)
    const current = () => host.isSubmissionCurrent(generation) && !host._cancelled && !host.abortController.signal.aborted &&
      !host.runControl?.stop() && host.checkBudgets(true).ok && host.parity.liveAuthority?.taskContract === contract &&
      allowed(host, command)
    if (!current()) return unavailable(HOST_CHECK_UNAVAILABLE[1])
    if (!original) return unavailable(HOST_CHECK_UNAVAILABLE[2])
    const candidate = capture(command)
    if (!candidate) return unavailable(HOST_CHECK_UNAVAILABLE[2])
    if (!missingAfterEdit(host, command, candidate.files, originals, pathLimited(command))) return
    if (!hasHostCheckToolchain(root, command)) return unavailable(HOST_CHECK_UNAVAILABLE[4])
    const edits = new Set(host.toolCallLog.flatMap(row =>
      isConfirmedDirectMutation(row.tool, row.error, row.effect_status)
        ? (row.mutation_paths ?? []).map(path => relative(root, path).split(sep).join('/')) : []))
    const frozen = [...original.tests, 'package.json']
    const changed = [...candidate.files.keys()].filter(path => candidate.files.get(path) !== original.files.get(path))
    if (!isDeepStrictEqual(candidate.tests, original.tests) || !changed.length || !changed.every(path => edits.has(path)) ||
        frozen.some(path => edits.has(path) || candidate.files.get(path) !== original.files.get(path)) ||
        contract.verifier_requirements.length && frozen.some(path =>
          (path !== 'package.json' || command.startsWith('npm ')) && (!contract.protected_paths.includes(path) ||
           host.verifierDependencyHashes.get(path) !== hashVerifierTrackedContent(path, original.files.get(path)!)))) {
      return unavailable(HOST_CHECK_UNAVAILABLE[3])
    }
    return {
      id: 'host-check-' + randomUUID(), command, root, files: candidate.files,
      current: () => current() && isDeepStrictEqual(candidate, capture(command)),
    }
  }
}
