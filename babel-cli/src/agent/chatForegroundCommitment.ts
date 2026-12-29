import { isAbsolute, resolve } from 'node:path'
import { approvalForSeparateCheck, isExclusiveTestCreation, isStandaloneCommandApproval, withholdsTaskEffects } from '../config/chatTaskClass.js'
import { canonicalizeContained } from '../bridge/workspaceBound.js'
import { acceptedObjectiveInputDigest } from './taskObjectiveLifecycle.js'
import type { ParityRuntime } from './chatEngineParityBridge.js'
import type { ContextCheckpointOwnerV1 } from '../runtime/contextCheckpoints.js'
import { frozenExactForegroundCommands, REQUESTED_LOCAL_EXECUTION_KIND, taskProhibitsRequestedCommand, type RequestedForegroundEffect } from './requestedLocalExecution.js'
import { inferFreshTaskAcceptance } from './taskAcceptanceMeaning.js'
import { foregroundTaskClauses, formatArgvAsCommand, parseSingleProcessArgv } from '../utils/commandArgv.js'
import { redactSecrets } from '../utils/redaction.js'
import { resolveSandboxProjectPath } from '../utils/projectPath.js'
import { foregroundDenialTargets, GENERAL_COMMANDS, splitProse, TESTS } from '../utils/commandDenialProse.js'
import { requestsBehaviorVerification } from '../config/verifierIntent.js'
import { decodeCommand } from '../authority/commandDecoder.js'
import { parseProcessObservationRequest } from '../utils/processObservationRequest.js'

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
  /** Limit tool proposals to inspection, these frozen checks and named foreground effects. */
  readonly verificationOnly?: readonly string[]
  /** The user requested behavioral checking, without requesting implementation edits. */
  readonly verification?: { readonly allowNewFiles: boolean }
  /** Undefined leaves normal admission in place. Null means no exact command can satisfy the limit. */
  readonly onlyCommand?: string | null
}

const adoptionFrame = /^(?:please\s+)?(?:apply|implement|follow|respect|honor)\s+(?:this|the|these)\s+(?:(?:following|quoted)\s+)?(?:ticket|instructions?|requirements?|constraints?|restrictions?)\s*:\s*(?=["“'‘`])/i
const commandQualifier = /,?\s+(?:and|but)\s+(?=(?:please\s+)?(?:only\s+(?:run|execute)|(?:run|execute)\s+only|(?:do not|don['’]t|must not|never)\s+(?:run|execute|generate))\b)/
const explicitCommandLimit = /^(?:please\s+)?(?:(?:only\s+(?:run|execute)|(?:run|execute)\s+only)|(?:do not|don['’]t|must not|never)\s+(?:run|execute)\s+(?:any\s+)?(?:shell\s+)?commands?\s+(?:except|other than))\s+(.+)$/i
const otherCommandBan = /^(?:please\s+)?(?:do not|don['’]t|must not|never)\s+(?:run|execute)\s+(?:any\s+)?(?:other|additional)\s+(?:shell\s+)?commands?$/i
const adoptedQuote = /^(?:"((?:[^"\\]|\\.)*)"|“([^”]*)”|'([^']*)'|‘([^’]*)’|`([^`]+)`)\s*[.!]?$/u

// Normalize owner-authored directives once for both the tool offer and dispatch.
// Only a complete directive can narrow the tools available to a provider.
function declaredProcessBans(clause: string, approvalRequired: boolean): string[] {
  const directive = clause.replace(/^(?:please\s+)?(?:you\s+)?(?:then\s+)?/i, '')
  if (/\b(?:except|other than)\b/i.test(directive)) return []
  if (/^(?:do not|don['’]t|never|must not)\s+test\b/i.test(directive)) return ['Do not run tests.']
  const withheld = /^(?:(?:do not|don['’]t|never|must not|avoid)\s+(?:run(?:ning)?|execut(?:e|ing)|use|using)|skip|defer|no|hold off (?:on|before)|pause before)\s+(.+)$/i.exec(directive)?.[1]
  const conditional = /^(?:(?:ask|check with|wait for|obtain|get|request)\b.{0,60}\bbefore\s+(?:running|executing)|(?:only\s+)?(?:run|execute))\s+(.+)$/i.exec(directive)?.[1]
  const pending = conditional && (approvalRequired || /\b(?:ask|permission|confirm(?:ation)?|approval|approve|authorize|consent|check with)\b/i.test(directive))
  const target = (withheld ?? (pending ? conditional : undefined))?.replace(/^(?:running|executing)\s+/i, '')
  if (!target) return []
  if (pending && /^`?(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test|node\s+--test|pytest)\b/i.test(target)) return ['Do not run tests.']
  if (/^(?:(?:any|the|all|project|local|unit|automatic|automated|full|these|existing)\s+)*(?:tests?|checks?|suites?|testing|verification)\b/i.test(target)) return ['Do not run tests.']
  if (/^(?:(?:any|the|all|project|local|shell|child)\s+)*(?:scripts?|commands?|anything|(?:sub)?process(?:es)?)\b/i.test(target)) return ['Do not run commands.']
  if (/^(?:(?:the|any|all)\s+)?`?npm(?:`?$|\s+(?:scripts?|(?:run\s+)?test)\b)/i.test(target)) return ['Do not run npm test.', 'Do not run npm run test.']
  return []
}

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
  const explicitDenials = prose.flatMap(line => splitProse(line, commandQualifier).slice(1))
  const clauses = [...prose, ...explicitDenials].flatMap(line =>
    foregroundTaskClauses([line], true, 'keep-prefix').flatMap(clause =>
      splitProse(clause, /,\s+(?=(?:please\s+)?(?:skip|defer|no|hold off)\b)/)))
  const approvalRequired = clauses.some(isStandaloneCommandApproval)
  const behaviorApprovalRequired = requestsBehaviorVerification(request) && clauses.some((clause, index) =>
    !approvalForSeparateCheck(clause, clauses[index - 1]) &&
    (isStandaloneCommandApproval(clause) || approvalForSeparateCheck(clause, clauses[index - 1], true)))
  const declaredBans = clauses.flatMap((clause, index) =>
    approvalForSeparateCheck(clause, clauses[index - 1])
      ? ['Do not run tests.'] : declaredProcessBans(clause, approvalRequired))
  return [...prose, ...explicitDenials, ...declaredBans, ...(behaviorApprovalRequired || withholdsTaskEffects(request) ? ['Do not run commands.'] : [])]
}

export function canonicalScopedCommand(command: string): string | null {
  const argv = parseSingleProcessArgv(command)
  if (!argv) return null
  const formatted = formatArgvAsCommand(argv)
  return redactSecrets(formatted) === formatted ? formatted : null
}

export function chatProcessRestrictions(prose: readonly string[]): ChatProcessRestrictions {
  const { commands } = foregroundDenialTargets(prose)
  const clauses = foregroundTaskClauses(prose, true, 'keep-prefix').flatMap(clause => splitProse(clause, commandQualifier))
  const limits = new Set(clauses.flatMap(clause => {
    const target = explicitCommandLimit.exec(clause)?.[1]
    if (target === undefined) return []
    const literal = /^`([^`]+)`$/.exec(target)?.[1]
    const bareClause = splitProse(target, /\s+(?:and|or|as|after|before|if|unless|when|to|for)\s+/).length === 1
    return [literal !== undefined || bareClause ? canonicalScopedCommand(literal ?? target) : null]
  }))
  // Permission only to create a test is not permission to execute arbitrary
  // project tests. A separately named command can still be offered exactly.
  if (clauses.some(clause => otherCommandBan.test(clause) || isExclusiveTestCreation(clause))) {
    const literals = new Set(clauses.flatMap(clause => {
      const argv = parseProcessObservationRequest(clause)
      return argv ? [canonicalScopedCommand(formatArgvAsCommand(argv))] : []
    }))
    if (literals.size || !limits.size) limits.add(literals.size === 1 ? [...literals][0]! : null)
  }
  const onlyCommand = limits.size === 1 ? [...limits][0]! : null
  return {
    commands: commands.some(command => GENERAL_COMMANDS.test(command)),
    tests: commands.some(command => TESTS.test(command)),
    ...(limits.size ? { onlyCommand } : {}),
  }
}

/** An exact owner limit can only narrow the ordinary verifier and command lanes. */
export function matchesForegroundCommandLimit(
  onlyCommand: ChatProcessRestrictions['onlyCommand'], command: string, projectRoot: string, cwd = '.',
): boolean {
  return onlyCommand === undefined || (onlyCommand !== null && canonicalScopedCommand(command) === onlyCommand &&
    resolveSandboxProjectPath(projectRoot, cwd, true) === resolve(projectRoot))
}

/** Compare the recorded dispatch directory to the physical project root. */
export function matchesCompletedForegroundCommand(
  required: string, command: string, projectRoot: string, dispatchCwd: string | undefined,
): boolean {
  if (!dispatchCwd || !isAbsolute(dispatchCwd) || canonicalScopedCommand(command) !== required) return false
  try {
    return dispatchCwd === canonicalizeContained(projectRoot)
  } catch {
    return false
  }
}

export function prohibitsForegroundCommand(
  prose: readonly string[], restrictions: ChatProcessRestrictions, command: string, projectRoot: string, cwd?: string,
): boolean {
  return restrictions.commands || (restrictions.tests && decodeCommand(command).capability === 'run_tests') ||
    !matchesForegroundCommandLimit(restrictions.onlyCommand, command, projectRoot, cwd) ||
    taskProhibitsRequestedCommand(prose, command, projectRoot, cwd)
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
  const { onlyCommand } = chatProcessRestrictions(restrictionProse)
  for (const [command, effect] of requested) {
    if (matchesForegroundCommandLimit(onlyCommand, command, projectRoot) &&
        !taskProhibitsRequestedCommand(restrictionProse, command, projectRoot, '.')) {
      committed.set(command, {
        ...effect, command, cwd, projectRoot, attemptId: attempt.attempt_id, contractHash: contract.contract_hash, owner,
      })
    }
  }
  return { requested, committed }
}
