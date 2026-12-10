import { resolve } from 'node:path'
import { canonicalizeContained } from '../bridge/workspaceBound.js'
import { acceptedObjectiveInputDigest } from './taskObjectiveLifecycle.js'
import type { ParityRuntime } from './chatEngineParityBridge.js'
import type { ContextCheckpointOwnerV1 } from '../runtime/contextCheckpoints.js'
import { frozenExactForegroundCommands, REQUESTED_LOCAL_EXECUTION_KIND, taskProhibitsRequestedCommand, type RequestedForegroundEffect } from './requestedLocalExecution.js'
import { inferFreshTaskAcceptance } from './taskAcceptanceMeaning.js'
import { foregroundDenialTargets, GENERAL_COMMANDS, splitProse, TESTS } from '../utils/commandDenialProse.js'

export interface ForegroundCommitment extends RequestedForegroundEffect {
  readonly command: string
  readonly cwd: string
  readonly projectRoot: string
  readonly attemptId: string
  readonly contractHash: string
  readonly owner: ContextCheckpointOwnerV1
}

export interface ChatProcessRestrictions {
  readonly commands: boolean
  readonly tests: boolean
}

const adoptionFrame = /^(?:please\s+)?(?:apply|implement|follow|respect|honor)\s+(?:this|the|these)\s+(?:(?:following|quoted)\s+)?(?:ticket|instructions?|requirements?|constraints?|restrictions?)\s*:\s*(?=["“'‘`])/i
const adoptedQuote = /^(?:"((?:[^"\\]|\\.)*)"|“([^”]*)”|'([^']*)'|‘([^’]*)’|`([^`]+)`)\s*[.!]?$/u

/** Owner text may import restrictions from an explicitly adopted quote. It never imports grants. */
export function foregroundRestrictionProse(request: string): string[] {
  const direct = inferFreshTaskAcceptance(request).activeProse
  const adopted = direct.flatMap(line => splitProse(line, /(?<=[.!?;])\s+/).flatMap(clause => {
    const frame = adoptionFrame.exec(clause)
    if (!frame) return []
    const content = adoptedQuote.exec(clause.slice(frame[0].length))?.slice(1).find(value => value !== undefined)
    // The apparent adoption could not be bounded. Keep source inspection available.
    return content === undefined ? ['Do not run commands.'] : inferFreshTaskAcceptance(content).activeProse
  }))
  const prose = [...direct, ...adopted]
  const explicitDenials = prose.flatMap(line => splitProse(line,
    /,?\s+(?:and|but)\s+(?=(?:please\s+)?(?:do not|don['’]t|must not|never)\s+(?:run|execute|generate)\b)/,
  ).slice(1))
  const declaredBans = [...prose, ...explicitDenials].flatMap(line =>
    splitProse(line, /[.!?;](?=\s|$)/).flatMap(clause => {
      const match = /^no\s+((?:shell\s+)?commands?|tests?)\s+(?:are|is)\s+(?:allowed|permitted)$/i.exec(clause)
      return match ? [`Do not run ${match[1]}.`] : []
    }))
  return [...prose, ...explicitDenials, ...declaredBans]
}

export function chatProcessRestrictions(prose: readonly string[]): ChatProcessRestrictions {
  const { commands } = foregroundDenialTargets(prose)
  return {
    commands: commands.some(command => GENERAL_COMMANDS.test(command)),
    tests: commands.some(command => TESTS.test(command)),
  }
}

/** Project accepted foreground effects once. Permission at actual dispatch stays independent. */
export function captureForegroundCommitments(input: {
  parity: ParityRuntime
  projectRoot: string
  owner: ContextCheckpointOwnerV1 | null
  amendments: readonly string[]
  restrictionProse: readonly string[]
}): {
  requested: ReadonlyMap<string, RequestedForegroundEffect>
  committed: ReadonlyMap<string, ForegroundCommitment>
} {
  const { parity, owner, amendments, restrictionProse } = input
  const projectRoot = resolve(input.projectRoot)
  const authority = parity.liveAuthority
  const contract = authority?.taskContract
  const requested = contract?.acceptance.some(item => item.verification.kind === REQUESTED_LOCAL_EXECUTION_KIND)
    ? frozenExactForegroundCommands(contract, amendments) : new Map<string, RequestedForegroundEffect>()
  const committed = new Map<string, ForegroundCommitment>()
  if (!owner || requested.size === 0 || !authority || !contract) return { requested, committed }

  const lifecycle = authority.taskObjectiveLifecycle
  const attempt = lifecycle?.attempts.at(-1)
  if (!lifecycle || !attempt || lifecycle.active_task_id !== contract.task_id ||
      attempt.turn_id !== parity.turnId || attempt.task_id !== contract.task_id ||
      attempt.contract_id !== contract.contract_id || attempt.contract_hash !== contract.contract_hash) return { requested, committed }
  const start = parity.eventLog.events.find(event => event.kind === 'turn_started' && !event.context_copy &&
    event.turn_id === attempt.turn_id)
  const admission = parity.eventLog.events.find(event => event.kind === 'task_attempt_admitted' && event.event_id === attempt.admission_event_id)
  if (start?.kind !== 'turn_started' || admission?.kind !== 'task_attempt_admitted' ||
      !start.projectRoot || resolve(start.projectRoot) !== projectRoot ||
      start.attempt_id !== attempt.attempt_id || start.task_id !== contract.task_id ||
      start.contract_id !== contract.contract_id || start.contract_hash !== contract.contract_hash ||
      admission.attempt_id !== attempt.attempt_id || admission.turn_id !== start.turn_id ||
      admission.task_id !== contract.task_id || admission.contract_hash !== contract.contract_hash ||
      admission.submission_event_id !== attempt.submission_event_id ||
      admission.input_digest !== attempt.input_digest || acceptedObjectiveInputDigest(start) !== attempt.input_digest) return { requested, committed }

  let cwd: string
  try { cwd = canonicalizeContained(projectRoot) }
  catch { return { requested, committed } }
  for (const [command, effect] of requested) {
    if (!taskProhibitsRequestedCommand(restrictionProse, command, projectRoot, '.')) {
      committed.set(command, {
        ...effect, command, cwd, projectRoot, attemptId: attempt.attempt_id, contractHash: contract.contract_hash, owner,
      })
    }
  }
  return { requested, committed }
}
