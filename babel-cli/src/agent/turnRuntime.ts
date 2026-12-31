/**
 * W0.3 / P0-C — TurnRuntime: per-user-submission execution state.
 *
 * ThreadState (conversation history, durable event log) lives on ChatEngine.
 * Task-scoped counters, intent, class, and budgets belong to a fresh runtime
 * each user submission unless the operator explicitly continues a prior task.
 *
 * Acceptance (Codex harness parity P0-C):
 * - Prior task writes cannot satisfy a later task's completion gate
 * - Sticky intent is explicit (continueTask or stickyIntent override)
 * - Isolated submissions re-resolve taskClass + limits (budgets) for the new text
 * - /model, /project, /retarget invalidate the engine so the *next* submission
 *   rebuilds with the new model/root (handled in interactive/commands/config.ts)
 * - turn_started records model, root, taskClass, gatePolicy, submissionIndex
 */

import {
  resolveChatTaskClass,
  resolveTaskShape,
  hasExplicitEditDenial,
  directedWorkspaceScope,
  approvedSaveDestination,
  pendingSaveDestination,
  stripQuotedTaskEvidence,
  stagedOutputLimit,
  conditionalArtifactProse,
  permitsVerificationAssets,
  protectedTestRequest,
  isReadOnlyTaskFrame,
  type ChatTaskClass,
  type TaskOperation,
  type VerificationPolicy,
  type TaskShape,
  type RequestedTaskOperation,
} from '../config/chatTaskClass.js';
import { isDirectedArtifactDestination } from '../utils/relative-edit-scope.js'
import { isConversationalTurnText, isInspectionRequest } from './chatEngineTaskIntent.js'
import { resolveCompletionVerificationContext } from './completionGatePolicy.js';
import { verificationRestrictionSources, type VerificationApprovalProjection, type VerificationDecisionReplyV1 } from './verificationDecisionApproval.js';

export type TurnTaskIntent = 'execute' | 'explain';

/** Counters and policy that must not leak across unrelated user tasks. */
export interface TurnRuntimeCounters {
  writeCount: number;
  gateStrikes: number;
  criticStrikes: number;
  turnsWithoutWrite: number;
  consecutiveReadOnlyTools: number;
  consecutiveNonMutatingShells: number;
  toolsWithoutWrite: number;
  midLoopCriticFired: boolean;
  budgetExceeded: boolean;
  budgetLastChanceDone: boolean;
  restrictToolsNextTurn: boolean;
}

export interface TurnRuntimeSnapshot extends TurnRuntimeCounters {
  /** Monotonic id of the user submission within a ChatEngine thread. */
  submissionIndex: number;
  taskText: string;
  taskIntent: TurnTaskIntent;
  taskClass: ChatTaskClass;
  taskShape?: TaskShape;
  /**
   * D01: effective operation for this accepted submission, derived from the
   * same TaskShape machinery that resolves taskClass. Read-only gating,
   * preparation fuses, progress policy and finalization consume this one
   * policy instead of re-deriving intent from a second classifier.
   */
  effectiveOperation?: TaskOperation;
  /** AUTO Chat delegates the work path to the model within the admitted scope. */
  modelLedAuto?: true;
  /** The model may choose how to produce a directed artifact in AUTO. */
  directedArtifact?: { destination?: string | string[] };
  /** A restriction within the accepted task. Never an independent grant. */
  outputStage?: { first: string; pending: string[]; released: boolean; approved?: string[]; repair?: string }
  escalationReason?: string;
  gatePolicy: VerificationPolicy | null;
  /** Last sticky intent retained for explicit continuation. */
  stickyIntent: TurnTaskIntent | null;
  /** Whether this submission continued prior task counter state. */
  continuedTask: boolean;
  /** Objective linkage is independent from per-attempt counter isolation. */
  objectiveContinuation?: boolean;
  /**
   * True for a read-only status presentation of a live task. The submission is
   * read-only, but an explicit or gesture continuation after it resumes the
   * objective's real (possibly mutating) operation, not this read-only view.
   */
  presentationOnly?: boolean;
  model?: string;
  projectRoot: string | null;
  executionScope?: import('./chatExecutionScope.js').ChatExecutionScope;
  /** Accepted objective. Continuation and status questions do not replace it. */
  durableObjective?: string;
  /** Ordered amendments applied after the objective. */
  amendments?: string[];
  /** Projection of fulfilled, canonically bound verification conditions. */
  verificationApproval?: VerificationApprovalProjection;
}

export interface BeginUserSubmissionInput {
  userInput: string;
  projectRoot: string | null;
  executionScope?: import('./chatExecutionScope.js').ChatExecutionScope;
  model?: string;
  /** Frozen/host required verifier commands for effective gate policy at turn start. */
  requiredVerifierCommands?: readonly string[] | null;
  /** Explicit intent override from the caller. */
  taskIntent?: TurnTaskIntent;
  operation?: RequestedTaskOperation | undefined;
  /** Cold replay uses the accepted objective operation instead of fresh classification. */
  replayOperation?: TaskOperation | 'legacy';
  /** A replay must not infer permission to create files from a read-only event. */
  replayVerificationFiles?: boolean
  /** Restore the bound artifact ceiling, independently of current file existence. */
  replayDirectedArtifact?: string | string[] | null
  /** Scope a product selection as behavior only for Default Chat admission. */
  scopeAppSelection?: boolean
  modelLedAuto?: boolean
  newDestination?: (path: string) => boolean
  /** Live sign-off needs a recorded first delivery from this objective. */
  delivered?: (path: string) => boolean
  /**
   * Explicit continuation linkage: preserve counters/verifier-facing state
   * from the previous submission. Default false = isolate.
   */
  continueTask?: boolean;
  /** @deprecated The accepted operation now supplies intent. Kept for older callers. */
  classifyIntent?: (text: string) => TurnTaskIntent
  previous?: TurnRuntimeSnapshot | null;
  /** Host-derived from a current structured decision; never a submission option. */
  verificationApproval?: VerificationApprovalProjection;
}

export type UserSubmissionInput = Pick<BeginUserSubmissionInput,'userInput'|'taskIntent'|'continueTask'|'operation'>;
export interface PreparedUserSubmission {
  input: UserSubmissionInput;
  runtime: TurnRuntimeSnapshot;
  objectiveDisposition: 'initial'|'preserve'|'replace';
  decisionContinuation?: true;
  verificationDecisionReply?: VerificationDecisionReplyV1;
}

export function emptyTurnCounters(): TurnRuntimeCounters {
  return {
    writeCount: 0,
    gateStrikes: 0,
    criticStrikes: 0,
    turnsWithoutWrite: 0,
    consecutiveReadOnlyTools: 0,
    consecutiveNonMutatingShells: 0,
    toolsWithoutWrite: 0,
    midLoopCriticFired: false,
    budgetExceeded: false,
    budgetLastChanceDone: false,
    restrictToolsNextTurn: false,
  };
}

/**
 * Bare continuation gestures carry no operation signal of their own. They are
 * not the task text; they mean "keep doing what we were doing". Production
 * callers do not set `continueTask`, so this is the reachable continuation
 * contract: carry the prior submission's operation/class forward rather than
 * re-deriving READ_ONLY from a verb-less prompt (I3). Explicit operation text
 * ("continue and fix X") does not match and is classified on its own merits.
 */
const CONTINUATION_PROMPT_RE =
  /^(?:(?:please|ok(?:ay)?|alright)\s+)?(?:continue|keep\s+going|go\s+on|carry\s+on|proceed|do\s+it|go\s+ahead|next)(?:\s+(?:please|now|with\s+(?:it|that|the(?:\s+\w+)?\s+task)))?[.!]?$/i;

export function isContinuationPrompt(taskText: string): boolean {
  return CONTINUATION_PROMPT_RE.test(taskText.trim());
}

const STATUS_PROMPT_RE = /^(?:(?:also|and|additionally)[,:]?\s+)?(?:(?:current\s+)?status|what(?:['’]s| is) (?:the )?(?:current )?status|where are we|how(?:['’]s| is) it going|any updates?)\??$/i
const AMENDMENT_PROMPT_RE = /^(?:please\s+)?(?:also|additionally|and)\b/i;

const STAGED_PATH = String.raw`[\w./\\-]+\.[A-Za-z0-9_-]{1,12}`
const STAGED_REDIRECT = '(?:write|save|put) (?:[\\w-]+ )*(?:to|into|as|at) (' + STAGED_PATH +
  ') (?:instead of|rather than) (' + STAGED_PATH + ')'
const retentionTail = /[.!]\s+(?:keep|retain|preserve)\s+(?:all\s+)?(?:the\s+)?(?:other|remaining|previous|existing)\s+(?:requirements|constraints|instructions)$/i
const stagedRedirect = new RegExp('^' + STAGED_REDIRECT + '$', 'i')
const retainedRedirect = new RegExp('^(?:also|additionally|and) (?:change ' + STAGED_PATH +
  ' to [a-z0-9-]+ and )?' + STAGED_REDIRECT + '[.!]?$', 'i')

/** A correction retaining the task cannot silently replace its objective. */
export function isRetainedCorrection(taskText: string): boolean {
  // An explicit destination substitution retains the underlying objective.
  // The stage resolver still has to bind both paths and reject collisions.
  return retainedRedirect.test(taskText.trim()) || /\b(?:keep|retain|preserve)\s+(?:all\s+)?(?:the\s+)?(?:other|remaining|previous|existing)\s+(?:requirements|constraints|instructions)\b/i.test(taskText)
}

export function isStatusPrompt(taskText: string): boolean {
  return STATUS_PROMPT_RE.test(taskText.trim());
}

export function isAmendmentPrompt(taskText: string): boolean {
  return AMENDMENT_PROMPT_RE.test(taskText.trim()) || isRetainedCorrection(taskText)
}


/** Carry an explicit user destination change into the staged scope. */
function applyStageAmendments(stage: { first: string; pending: string[]; released: boolean } | undefined, amendments: readonly string[]) {
  if (!stage) return undefined
  let first = stage.first
  const pending = [...stage.pending]
  const identity = (path: string) => {
    const cleaned = path.replaceAll('\\', '/').replace(/(^|\/)(?:\.\/)+/g, '$1')
    return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned
  }
  // A decision belongs to a deliverable, not to a reusable filename.
  // Reject aliases, swaps and reusing a cancelled or redirected destination.
  const occupied = new Set([first, ...pending].map(identity))
  const replace = (from: string, to: string): boolean => {
    const key = identity(from)
    if (occupied.has(identity(to))) return false
    occupied.add(identity(to))
    if (identity(first) === key) first = to
    else {
      const index = pending.findIndex(path => identity(path) === key)
      if (index < 0) return false
      pending[index] = to
    }
    return true
  }
  for (const amendment of amendments) {
    const text = amendment.trim().replace(AMENDMENT_PROMPT_RE, '').trim()
    if (/^(?:i\s+)?(?:approve|go ahead|yes,)\b/i.test(text)) continue
    const mentioned = pending.filter(path => text.includes(path))
    if (stripQuotedTaskEvidence(text) !== text || hasExplicitEditDenial(text) ||
        /\?|\b(?:if|unless|when|before|after|until)\b/i.test(text)) {
      if (mentioned.length) return
      continue
    }
    // A separate retention sentence can follow the substitution. Do not
    // split the period in a filename or accept an arbitrary trailing edit.
    const actions = text.replace(/[.!]$/, '').replace(retentionTail, '').split(/;\s*|\s+and\s+/i)
    for (const action of actions) {
      const cancel = /^(?:cancel|drop)\s+(.+)$/i.exec(action)
      if (cancel) {
        const index = pending.findIndex(path => identity(path) === identity(cancel[1]!))
        if (index < 0) return
        pending.splice(index, 1)
        continue
      }
      const direct = new RegExp('^(?:change (?:the destination of )?|replace )(' + STAGED_PATH +
        ') (?:to|with) (' + STAGED_PATH + ')$', 'i').exec(action)
      const redirect = stagedRedirect.exec(action)
      if (direct && !replace(direct[1]!, direct[2]!)) return
      if (redirect && !replace(redirect[2]!, redirect[1]!)) return
      // An unresolved reference cannot leave the old destination writable.
      if (!direct && !redirect && mentioned.some(path => action.includes(path))) return
    }
  }
  if (![first, ...pending].every(isDirectedArtifactDestination) ||
      new Set([first, ...pending].map(identity)).size !== pending.length + 1) return
  return { first, pending, released: stage.released }
}

/** Resolve only complete owner decisions, using the accepted objective's own nouns. */
function approvedOutputs(previous: TurnRuntimeSnapshot, reply: string): string[] | undefined {
  const held = previous.outputStage
  if (!held?.pending.length) return
  const scope = stagedOutputLimit(previous.durableObjective ?? previous.taskText)
  if (!scope?.first) return
  const decision = /^(?:(?:i\s+)?approve|(?:yes,\s*)?go ahead with)\s+(.+?)(?:[.!]\s+(?:please\s+)?create\s+(.+?))?[.!]?$/i.exec(reply.trim())
  if (!decision) return
  const resolve = (object: string, allowSubject: boolean): string[] | undefined => {
    const limited = /^only\s+(.+)$/i.exec(object)
    const target = limited?.[1] ?? object
    if (held.pending.includes(target)) return [target]
    if (limited) {
      // A short name is safe only when it identifies one pending file.
      const label = target.replace(/^the\s+/i, '')
      if (!/^[\w-]+$/.test(label)) return
      const matches = held.pending.filter(path => path.split(/[\\/]/).at(-1)?.replace(/\.[^.]+$/, '') === label)
      return matches.length === 1 ? matches : undefined
    }
    const noun = object.toLowerCase().replace(/\s+as originally requested$/, '').replace(/^the\s+/, '')
    if (allowSubject && scope.subject && noun === scope.subject.toLowerCase()) return held.pending
    if (/^(?:both|two|remaining two)\b/.test(noun) && held.pending.length !== 2) return
    if (noun === 'remaining two' || /^(?:both|two) (?:items|files|deliverables|outputs) (?:you held|on hold)$/.test(noun)) return held.pending
    const head = noun.replace(/^(?:both|all|two)\s+/, '').replace(/^remaining\s+/, '')
    if (head === scope.group?.toLowerCase() || (head !== noun && /^(?:files|outputs|work|deliverables)$/.test(head))) return held.pending
  }
  const selection = resolve(decision[1]!, true)
  if (!selection || !decision[2]) return selection
  const requested = resolve(decision[2], false)
  return requested?.every(path => selection.includes(path)) ? requested : undefined
}

/**
 * Build the TurnRuntime for a new user submission.
 * Isolates counters by default; only continues when continueTask is true.
 */
export function beginUserSubmission(input: BeginUserSubmissionInput): TurnRuntimeSnapshot {
  const prev = input.previous ?? null;
  const modelLedAuto = input.modelLedAuto === true && (input.operation ?? 'AUTO') === 'AUTO'
  const prior = modelLedAuto && prev?.projectRoot === input.projectRoot && prev?.modelLedAuto ? prev : undefined
  const held = prior?.outputStage
  const release = prior && held && input.continueTask !== false && (!input.delivered || input.delivered(held.first))
    ? approvedOutputs(prior, input.userInput) : undefined
  const cancellation = !!held && /^(?:please\s+)?(?:cancel|abandon|drop|do not make|don't make)\b/i.test(input.userInput.trim())
  const decision = !!held && /^(?:i\s+)?(?:approve\b|(?:yes,\s*)?go ahead\b)/i.test(input.userInput.trim())
  const continueTask = (input.continueTask === true || !!release) && prev != null;
  const continuationGesture = !continueTask && prev != null && isContinuationPrompt(input.userInput);
  const statusQuestion = prev != null && (isStatusPrompt(input.userInput) || (decision && !release) ||
    (!!prior && input.userInput.trim().endsWith('?') && !hasExplicitEditDenial(input.userInput) &&
      !/\b(?:cancel|instead|forget|drop|abandon)\b/i.test(input.userInput) &&
      !!pendingSaveDestination(prior.taskText)) ||
    (!!held && /\b(?:outstanding|remaining|pending)\b[^?]*\?\s*$/i.test(input.userInput) && !/[\w-]+\.\w/.test(input.userInput) &&
      !hasExplicitEditDenial(input.userInput) && !/\b(?:cancel|forget|drop|abandon|instead|never)\b/i.test(input.userInput)))
  const amendment = prev != null && !statusQuestion && isAmendmentPrompt(input.userInput)
  const linked = !cancellation && (continueTask || continuationGesture || statusQuestion || amendment)
  const durableObjective = linked && prev ? prev.durableObjective ?? prev.taskText : input.userInput
  const amendments = linked && prev ? [...(prev.amendments ?? [])] : []
  const newDenial = continueTask && (hasExplicitEditDenial(input.userInput, input.scopeAppSelection) ||
    (prev?.taskShape?.operation !== 'READ_ONLY' && protectedTestRequest(input.userInput) !== undefined))
  // Do not guess which limits the dispatcher understands. Keep each
  // substantive linked submission in order, without promoting it to a new
  // objective or widening the operation accepted for the original task.
  const supplemental = continueTask && !statusQuestion && !isContinuationPrompt(input.userInput) &&
    input.userInput.trim().length > 0 && input.userInput !== prev?.taskText && input.userInput !== durableObjective
  if (amendment || supplemental) amendments.push(input.userInput.trim())
  const taskText = amendments.length > 0 ? [durableObjective, ...amendments].join('\n') : durableObjective
  const verificationApproval = linked ? input.verificationApproval ?? prev?.verificationApproval : undefined
  const restrictionText = verificationApproval ? verificationRestrictionSources({
    durableObjective, amendments, taskText, verificationApproval,
  }).join('\n') : taskText
  const submissionIndex = (prev?.submissionIndex ?? 0) + 1

  // The current question cannot change the operation recorded for the
  // objective. A later bare continuation resumes that accepted operation.
  const statusPresentation = statusQuestion || (continueTask && !newDenial && isReadOnlyTaskFrame(input.userInput))
  const carryOperation = linked && !amendment
  const replayOperation = input.replayOperation === 'legacy' ? undefined : input.replayOperation
  const scopeText = modelLedAuto ? conditionalArtifactProse(taskText) : taskText
  const resolvedShape = resolveTaskShape(input.replayDirectedArtifact ? scopeText : taskText, input.operation, input.replayOperation !== 'legacy',
    replayOperation, input.replayVerificationFiles, input.scopeAppSelection)
  // In AUTO Chat the classifier is not a grant. Keep affirmative ceilings
  // and specialized verification scopes, and otherwise let the model choose
  // an action under the same executor and project permissions.
  const priorArtifact = linked ? prev?.directedArtifact : undefined
  const [greeting, ...rest] = input.userInput.split(/(?<=[.!])\s+/)
  const command = greeting && rest.length && isConversationalTurnText(greeting) ? rest.join(' ') : input.userInput
  const save = modelLedAuto && !linked && prev?.projectRoot === input.projectRoot &&
    prev?.effectiveOperation === 'READ_ONLY' && prev.modelLedAuto &&
    !prev.amendments?.length && !prev.taskShape?.verification && !prev.taskShape?.verificationOnly
    ? approvedSaveDestination(prev.taskText, command) : undefined
  const artifact = modelLedAuto && input.projectRoot && input.executionScope?.kind !== 'conversation' &&
    resolvedShape.operation === 'READ_ONLY' &&
    !resolvedShape.advisory && !resolvedShape.verification && !resolvedShape.verificationOnly &&
    !isInspectionRequest(scopeText) &&
    resolveCompletionVerificationContext({
      taskClass: 'default', task: taskText, requiredVerifierCommands: null,
    }).requiredVerifierCommands.length === 0 &&
    !hasExplicitEditDenial(scopeText, input.scopeAppSelection) && replayOperation === undefined
    ? save && input.newDestination?.(save) ? { destination: save }
      : priorArtifact ?? directedWorkspaceScope(taskText, input.newDestination)
    : undefined
  const openShape: TaskShape = artifact ? { ...resolvedShape, operation: 'HYBRID' } : resolvedShape
  const recordedArtifact = input.replayDirectedArtifact === undefined ? undefined
    : input.replayDirectedArtifact === null ? {} : { destination: input.replayDirectedArtifact }
  let directedArtifact = recordedArtifact ?? priorArtifact ?? artifact
  // Resolve only the new user submission against the current filesystem.
  // Re-running the original inference would lose already created outputs.
  // An explicit path ceiling (no destination) always remains in force.
  if (amendment && priorArtifact?.destination && artifact?.destination && !recordedArtifact) {
    const change = input.userInput.trim().replace(AMENDMENT_PROMPT_RE, '').trim()
    const added = !isInspectionRequest(change) && directedWorkspaceScope(change, input.newDestination)?.destination
    if (added && AMENDMENT_PROMPT_RE.test(input.userInput.trim())) {
      const paths = [...new Set([priorArtifact.destination, added].flat())]
      if (paths.length > 1) directedArtifact = { destination: paths }
    } else if (added && typeof priorArtifact.destination === 'string' && typeof added === 'string') {
      // A retained correction to a single output replaces its old target.
      directedArtifact = { destination: added }
    }
  }
  const stage = modelLedAuto ? stagedOutputLimit(durableObjective) : undefined
  const admitted = directedArtifact?.destination
  const withinScope = (path: string) => !directedArtifact || (!!admitted && [admitted].flat().includes(path))
  const amended = stage?.first && withinScope(stage.first) ? applyStageAmendments({
    first: stage.first,
    pending: (stage.pending ?? []).filter(withinScope),
    released: !!release || (linked && held?.released === true),
  }, amendments) : undefined
  // Never promote a held copy into permission to overwrite a file created
  // while the app was closed. Replaying the decision restores its old ceiling.
  const selected = release ?? (linked ? held?.approved : undefined)
  const approved = selected?.filter(path => amended?.pending.includes(path) &&
    (input.replayOperation !== undefined || !input.newDestination || input.newDestination(path)))
  const firstAllowed = amended && (amended.first === stage?.first ||
    (withinScope(amended.first) && (held?.first === amended.first || input.replayOperation !== undefined || input.newDestination?.(amended.first))))
  const outputStage = firstAllowed && amended ? { ...amended, ...(approved ? { approved } : {}),
    ...(stage?.repair && withinScope(stage.repair) && !amended.pending.includes(stage.repair) ? { repair: stage.repair } : {}) } : undefined
  const proposedShape = carryOperation && prev?.taskShape
    ? prev.taskShape
    : openShape
  let classifiedShape = amendment && prev?.taskShape?.verificationOnly
    ? { ...proposedShape, verificationOnly: prev.taskShape.verificationOnly }
    : proposedShape
  if (linked && prev?.taskShape?.operation === 'READ_ONLY') {
    const { verification: _newVerification, ...retained } = classifiedShape
    classifiedShape = { ...retained, ...(prev.taskShape.verification
      ? { verification: { allowNewFiles: (input.verificationApproval?.allowNewFiles ?? prev.taskShape.verification.allowNewFiles) &&
        permitsVerificationAssets(restrictionText) } } : {}) }
  }
  // An amendment can narrow a retained objective. A new, independent
  // submission is required to replace a read-only grant.
  const preserveReadOnly = input.replayOperation !== 'legacy' &&
    linked && prev?.taskShape?.operation === 'READ_ONLY'
  const taskShape: TaskShape = cancellation || (stage && !outputStage) || preserveReadOnly || newDenial || input.operation === 'READ_ONLY' || replayOperation === 'READ_ONLY'
    ? { ...classifiedShape, operation: 'READ_ONLY',
      ...((newDenial || input.operation === 'READ_ONLY') && classifiedShape.verification
        ? { verification: { allowNewFiles: false } } : {}) }
    : classifiedShape
  const effectiveOperation: TaskOperation = statusPresentation || approved?.length === 0 ? 'READ_ONLY' : taskShape.operation

  // An accepted operation is stronger evidence than classifying a gesture or
  // an isolated amendment as if it were a fresh user request.
  const taskIntent: TurnTaskIntent = effectiveOperation === 'READ_ONLY' ? 'explain'
    : input.operation === 'CHANGE' ? 'execute'
    : input.taskIntent ?? (carryOperation && prev?.stickyIntent ? prev.stickyIntent : 'execute')

  const taskClass = carryOperation && prev
    ? prev.taskClass
    : resolveChatTaskClass({
        taskText,
        autoClassify: true,
        taskShape,
      });

  const gatePolicy = statusPresentation || taskShape.advisory ? 'none' : resolveCompletionVerificationContext({
    taskClass,
    task: taskText,
    ...(input.requiredVerifierCommands !== undefined
      ? { requiredVerifierCommands: input.requiredVerifierCommands }
      : {}),
  }).effectiveGatePolicy;
  const counters = (continueTask || statusPresentation) && prev
    ? {
        writeCount: prev.writeCount,
        gateStrikes: prev.gateStrikes,
        criticStrikes: prev.criticStrikes,
        turnsWithoutWrite: prev.turnsWithoutWrite,
        consecutiveReadOnlyTools: prev.consecutiveReadOnlyTools,
        consecutiveNonMutatingShells: prev.consecutiveNonMutatingShells,
        toolsWithoutWrite: prev.toolsWithoutWrite,
        midLoopCriticFired: prev.midLoopCriticFired,
        // A read-only status presentation must not inherit a task-terminal
        // budget flag: that would label the status answer budget_exhausted
        // instead of reporting the live objective. Progress counters are kept.
        budgetExceeded: statusPresentation ? false : prev.budgetExceeded,
        budgetLastChanceDone: statusPresentation ? false : prev.budgetLastChanceDone,
        restrictToolsNextTurn: prev.restrictToolsNextTurn,
      }
    : emptyTurnCounters();

  return {
    submissionIndex,
    taskText,
    durableObjective,
    amendments,
    ...(verificationApproval ? { verificationApproval } : {}),
    taskIntent,
    taskClass,
    taskShape,
    effectiveOperation,
    ...(modelLedAuto ? { modelLedAuto: true as const } : {}),
    ...(outputStage && taskShape.operation !== 'READ_ONLY' ? { outputStage } : {}),
    ...(directedArtifact && taskShape.operation !== 'READ_ONLY' ? { directedArtifact } : {}),
    gatePolicy,
    // A status presentation keeps the task's sticky intent so a later explicit
    // `continue` resumes the real task rather than the read-only presentation.
    stickyIntent: statusPresentation && prev && (statusQuestion || !input.taskIntent)
      ? prev.stickyIntent ?? prev.taskIntent : taskIntent,
    continuedTask: continueTask || statusPresentation,
    objectiveContinuation: linked,
    ...(statusPresentation ? { presentationOnly: true } : {}),
    projectRoot: input.projectRoot,
    ...(input.executionScope?{executionScope:input.executionScope}:{}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...counters,
  };
}

/** Pure helper for tests: prior writes must not remain when isolated. */
export function priorWritesLeak(prev: TurnRuntimeSnapshot, next: TurnRuntimeSnapshot): boolean {
  if (next.continuedTask) return false;
  return prev.writeCount > 0 && next.writeCount === prev.writeCount && next.writeCount > 0;
}
