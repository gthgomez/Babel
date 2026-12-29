import { randomUUID } from 'node:crypto'
import { stripQuotedTaskEvidence } from '../config/chatTaskClass.js'
import { foregroundTaskClauses } from '../utils/commandArgv.js'
import { sha256Canonical } from '../acceptance/canonical.js'
import { deepFreeze } from '../acceptance/freeze.js'
import {
  buildTaskContractV1, freezeTaskContract, validateTaskContractV1,
  type TaskContractV1, type AcceptanceRequirementV1,
} from './taskContract.js'
import {
  acceptanceMeaningRefForVersion,
  inferTaskAcceptance,
  inferTaskAcceptanceForVersion,
  isAcceptanceMeaningDerivedRef,
  isLegacyAcceptancePlaceholderContract,
  requireAcceptanceMeaningVersion,
  type AcceptanceMeaningSource,
} from './taskAcceptanceMeaning.js'
import {
  acceptanceCriterionPoint,
  bindExecutableVerifiersToTaskAcceptance,
  bindRelevanceWitness,
  commandsMatchForExecutableBinding,
  explicitCriterionVerifierLink,
  requiresPointEvidence,
} from './taskAcceptanceExecutableBinding.js'
import { isRequestedOperationAmendmentRef, requestedLocalExecutionAcceptance, REQUESTED_LOCAL_EXECUTION_KIND, taskProhibitsRequestedCommand } from './requestedLocalExecution.js'
import { isAmendmentPrompt, isRetainedCorrection, isStatusPrompt } from './turnRuntime.js'
import { POINT_TARGET_PREFIX, pointTargetForCase, pointVerifierCaseInputDigest, pointVerifierCaseRef, pointVerifierInputRefPrefix, pointVerifierWitness,
  snapshotPointVerifierInputs, type PointVerifierCase } from './pointVerifierWitness.js'
import { taskProhibitsCommand } from './taskCommandProhibitions.js'

export const ACCEPTANCE_AMENDMENT_REF = `user:task-${'acceptance-amendment:v1'}` as const
type AmendmentPointBinding = { criterion_id: string; command: string; input_ref: string } &
  ({ target: string } | { case: PointVerifierCase })
export interface TaskAcceptanceDescriptorV1 {
  /** V4 applies current command restrictions and requires case evidence for point links. */
  schema_version: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9
  kind: 'add' | 'initialize' | 'migrate_addition'
  amendment_id: string
  task_id: string
  previous_contract_id: string
  previous_contract_hash: string
  source_attempt_id: string
  input_digest: string
  text_digest: string
  added_acceptance: AcceptanceRequirementV1[]
  meaning_sources: AcceptanceMeaningSource[]
  requested_execution_refs?: string[]
  /** V5 records the case admitted against an unchanged predecessor verifier. */
  point_bindings?: AmendmentPointBinding[]
}
export type TaskRevisionEdgeV2 = {
  from_contract_id: string
  to_contract_id: string
} & ({ kind: 'mode' } | { kind: 'acceptance'; descriptor: TaskAcceptanceDescriptorV1 })
export interface TaskModeHistoryV2 {
  schema_version: 2
  revisions: TaskContractV1[]
  edges: TaskRevisionEdgeV2[]
}

/** Only complete supported status forms prove a non-amending continuation. */
function isStandaloneAcceptanceStatus(input: string): boolean {
  const meaning = inferTaskAcceptance(input)
  if (!meaning.structurallyComplete || meaning.sources.some(source => source.status !== 'unresolved')) return false
  const prose = meaning.activeProse.join(' ').replace(/\s+/g, ' ').trim()
  // A question prefix and absence of known mutation verbs cannot prove that
  // arbitrary trailing prose contains no obligation. Ambiguity stays explicit.
  return isStatusPrompt(prose) || /^what(?:'s| is) (?:the )?current status\??$/i.test(prose)
}

const ADDITIVE_EDIT = /^(?:please\s+)?(?:also|additionally|and)\b[\s,:]+(?:update|implement|fix|repair|document|extend)\s+\S/i
const LATER_WAIVER = /(?:[,;!?]\s*|\.\s+|\b(?:and|but|then|also|instead)\s+)(?:(?:please|then|also)\s+){0,2}(?:skip|remove|drop|ignore|waive|replace|stop requiring|no longer|(?:do not|don['’]t)\s+(?:run|require))\b/i

function singleActiveAddition(input: string): boolean {
  const prose = stripQuotedTaskEvidence(input)
  return !/[\r\n?]/.test(prose) && !LATER_WAIVER.test(prose) &&
    /^(?:please\s+)?(?:also|additionally|and)\b[\s,:]+\w+\s+[^\s.,:;!?]/i.test(input.trim()) &&
    foregroundTaskClauses([prose]).length === 1
}

/** Earlier descriptors and migrations retain their original admission grammar. */
export function isAcceptanceAddition(input: string, version: TaskAcceptanceDescriptorV1['schema_version'] = 7): boolean {
  if (!isAmendmentPrompt(input)) return false
  if (version === 9) {
    const prose = stripQuotedTaskEvidence(input)
    return isRetainedCorrection(prose) && !LATER_WAIVER.test(prose.replace(/\r?\n/g, "; "))
  }
  const directive = input.trim().replace(/^(?:please\s+)?(?:also|additionally|and)\b[\s,:]*/i, '')
  if (/^(?:skip|remove|drop|ignore|waive|replace|stop requiring|no longer)\b/i.test(directive) ||
      (version === 8 && !/[\r\n]/.test(input) && LATER_WAIVER.test(stripQuotedTaskEvidence(directive))))
    throw new Error('TASK_ACCEPTANCE_AMENDMENT_UNSUPPORTED: Required checks cannot be waived by ambiguous prose; identify an explicit task change instead')
  const positive = /^(?:require|preserve|ensure|support|add|include|keep|maintain|reject|prevent|display|return|allow|validate|run|test)\b/i.test(directive) ||
    (version === 8 && ADDITIVE_EDIT.test(input.trim()) && singleActiveAddition(input))
  if (!positive && isStandaloneAcceptanceStatus(directive)) return false
  if (!positive && isRetainedCorrection(input))
    throw new Error('TASK_ACCEPTANCE_AMENDMENT_UNSUPPORTED: This correction was not applied; the current task and constraints remain. Restate the complete revised task, including every requirement and restriction to retain, as a new request.')
  if (!positive || directive.endsWith('?') && !directive.includes('\n'))
    throw new Error('TASK_ACCEPTANCE_AMENDMENT_UNSUPPORTED: State the additional observable requirement explicitly')
  return true
}

/** Project an amendment from its canonical source under the predecessor's original meaning. */
export function projectTaskAcceptanceRevision(
  previous: TaskContractV1,
  userInput: string,
  kind: TaskAcceptanceDescriptorV1['kind'],
  version: TaskAcceptanceDescriptorV1['schema_version'],
  pointBindings: readonly AmendmentPointBinding[] = [],
): {
  added: AcceptanceRequirementV1[]
  meaningSources: AcceptanceMeaningSource[]
  operationRefs: string[]
  unresolved: boolean
} {
  const interpretationVersion = requireAcceptanceMeaningVersion(previous.provenance.records, previous)
  if (version === 9) {
    // Record the owner’s correction as ordered semantic guidance. It cannot
    // change executable criteria or any of the predecessor’s authority.
    const meaning = inferTaskAcceptanceForVersion(userInput, 9)
    return { added: meaning.criteria, meaningSources: meaning.sources, operationRefs: [],
      unresolved: previous.mode !== 'chat' || kind !== 'add' ||
        !isAcceptanceAddition(userInput, 9) || !meaning.structurallyComplete || meaning.unresolved }
  }
  let inferred = inferTaskAcceptanceForVersion(userInput, interpretationVersion)
  // V8 amendments can retain a single active instruction that an older
  // contract interpreted as an empty section ("Also add ..."). No partial
  // parsing, changes to earlier descriptors, or reclassification of commands.
  if (kind === 'add' && version === 8 && inferred.unresolved &&
      inferred.sources.every(source => source.status === 'unresolved') &&
      singleActiveAddition(userInput) && isAcceptanceAddition(userInput, version)) {
    const active = inferTaskAcceptanceForVersion(userInput, 9)
    if (active.structurallyComplete && !active.unresolved && active.sources.length === 1 &&
        active.sources[0]?.status === 'inferred' && active.criteria[0]?.description === userInput.trim()) {
      inferred = { ...active, interpretation_version: interpretationVersion }
    }
  }
  const meaning = version === 1 ? inferred : bindExecutableVerifiersToTaskAcceptance({
    meaning: inferred,
    trustedVerifierCommands: previous.verifier_requirements,
    defaultWorkingDirectory: '.',
    existingVerifierInputFiles: previous.protected_paths,
    ...(version === 2 || version === 3 ? { replayBinding: version === 2 ? 'v2' : 'v3' } : {}),
    ...(version >= 4 ? { requirePointWitness: true } : {}),
  })
  const retained = kind === 'initialize' ? [] : previous.acceptance
  const descriptions = new Set(retained.map(item => item.description))
  const usedPointBindings = new Set<string>()
  const standard = meaning.criteria.filter(item => !descriptions.has(item.description)).map(item => {
    const binding = version >= 5 ? pointBindings.find(entry => entry.criterion_id === item.id) : undefined
    if (!binding || !binding.input_ref.startsWith(pointVerifierInputRefPrefix(binding.command))) return item
    const point = eligibleAmendmentPoint(previous, item, binding.command, meaning.activeProse)
    if (!point) return item
    let target: string
    let frozenRef = binding.input_ref
    if (version === 5 && 'target' in binding) {
      target = binding.target
    } else if (version >= 6 && 'case' in binding && point.modulePath &&
        binding.input_ref.startsWith(`${pointVerifierInputRefPrefix(binding.command)}${pointVerifierCaseInputDigest(binding.case)}:`)) {
      target = pointTargetForCase(binding.case, point.modulePath, point)
      frozenRef = pointVerifierCaseRef(binding.input_ref, target)
    } else return item
    if (!previous.provenance.records.some(record => record.kind === 'derived_acceptance' &&
        record.ref === frozenRef)) return item
    const bound = bindRelevanceWitness(item, binding.command, '.', previous.protected_paths, target)
    if (bound.verification.target === target) usedPointBindings.add(binding.criterion_id)
    return bound
  })
  const requested = version >= 3 ? requestedLocalExecutionAcceptance({
    request: userInput, activeProse: meaning.activeProse,
    existingCriteria: [...retained, ...standard],
    amendment: true,
    replayV3: version === 3,
    foregroundGrammar: version >= 7 ? 'argv' : 'quoted',
  }) : undefined
  const soleSource = requested?.sources.length === 1 ? requested.sources[0] : undefined
  const soleExplicitEffect = soleSource !== undefined &&
    userInput.trim().replace(/^(?:also|additionally|and)\b[\s,:]*/i, '').replace(/[.!]$/, '') ===
      userInput.slice(soleSource.start, soleSource.end)
  const added = [...(soleExplicitEffect && meaning.unresolved ? [] : standard), ...(requested?.criteria ?? [])]
  const ids = new Set(added.map(item => item.id))
  return {
    added,
    meaningSources: [...meaning.sources, ...(requested?.sources ?? [])].filter(item => ids.has(item.criterion_id)),
    operationRefs: requested?.criteria.length ? requested.provenance.map(record => record.ref) : [],
    unresolved: (meaning.unresolved && !soleExplicitEffect) || usedPointBindings.size !== pointBindings.length,
  }
}

function eligibleAmendmentPoint(
  previous: TaskContractV1, item: AcceptanceRequirementV1, command: string, activeProse: readonly string[],
) {
  if (!item.verification.verifier_id.startsWith('meaning:') ||
      !previous.verifier_requirements.includes(command) || taskProhibitsCommand(activeProse, command)) return
  const designated = explicitCriterionVerifierLink(item)?.command
  if (designated && !commandsMatchForExecutableBinding(designated, command)) return
  const point = acceptanceCriterionPoint(item)
  return point?.modulePath ? point : undefined
}

function captureAmendmentPoints(
  previous: TaskContractV1, request: string, added: readonly AcceptanceRequirementV1[], projectRoot: string,
): AmendmentPointBinding[] {
  const inputRefs = new Set(previous.provenance.records.filter(record => record.kind === 'derived_acceptance').map(record => record.ref))
  const protectedPaths = new Set(previous.protected_paths)
  const prose = inferTaskAcceptanceForVersion(request, requireAcceptanceMeaningVersion(previous.provenance.records, previous)).activeProse
  const bindings: AmendmentPointBinding[] = []
  for (const item of added) {
    const matches = previous.verifier_requirements.flatMap(command => {
      const point = eligibleAmendmentPoint(previous, item, command, prose)
      if (!point) return []
      const inputs = snapshotPointVerifierInputs(projectRoot, command, protectedPaths)
      if (!inputs) return []
      const witness = pointVerifierWitness(projectRoot, command, point, inputs.fs)
      if (!witness) return []
      const inputRef = inputs.inputRef(witness.case)
      if (!inputRefs.has(pointVerifierCaseRef(inputRef, witness.target))) return []
      return [{ criterion_id: item.id, command, input_ref: inputRef, case: witness.case }]
    })
    if (matches.length === 1) bindings.push(matches[0]!)
  }
  return bindings
}

function revisionProvenance(
  previous: TaskContractV1,
  descriptor: TaskAcceptanceDescriptorV1,
): TaskContractV1['provenance']['records'] {
  const meaningRef = acceptanceMeaningRefForVersion(requireAcceptanceMeaningVersion(previous.provenance.records, previous))
  return [
    ...previous.provenance.records,
    ...descriptor.meaning_sources.map(source => ({ kind: 'derived_acceptance' as const,
      ref: `${meaningRef}:${source.status}:${source.input_digest}:${source.start}:${source.end}:${source.criterion_id}` })),
    ...(descriptor.requested_execution_refs ?? []).map(ref => ({ kind: 'derived_acceptance' as const, ref })),
    { kind: 'explicit_user_authority', ref: `${ACCEPTANCE_AMENDMENT_REF}:${sha256Canonical(descriptor)}` },
  ]
}

/** Build the descriptor before the resulting hash, avoiding circular provenance. */
export function createTaskAcceptanceRevision(
  current: TaskContractV1,
  source: { userInput: string; inputDigest: string; attemptId: string },
  kind: TaskAcceptanceDescriptorV1['kind'] = 'add',
  projectRoot?: string,
): { contract: TaskContractV1; descriptor: TaskAcceptanceDescriptorV1 } | null {
  const correction = kind === 'add' && current.mode === 'chat' && isAcceptanceAddition(source.userInput, 9)
  if (kind === 'initialize') {
    if (!isLegacyAcceptancePlaceholder(current) || source.userInput !== current.user_request)
      throw new Error('TASK_ACCEPTANCE_INITIALIZATION_UNAVAILABLE')
  } else if (!correction && !isAcceptanceAddition(source.userInput, kind === 'add' ? 8 : 2)) return null
  // A retained verifier cannot both be required and be newly forbidden.
  // Use the same command interpretation as dispatch. Historical replay
  // remains independent of project files on the current machine.
  if (kind === 'add' && current.verifier_requirements.length > 0) {
    const active = inferTaskAcceptanceForVersion(source.userInput, 9).activeProse
    if (current.verifier_requirements.some(command => taskProhibitsRequestedCommand(active, command, projectRoot)))
      throw new Error('TASK_ACCEPTANCE_AMENDMENT_UNSUPPORTED: The new limit conflicts with a required check. No change was applied. Restate the complete task with the revised check requirements and restrictions.')
  }
  // Only a new user addition can admit a new runtime obligation. Legacy
  // initialization and migration still use their historical V2 semantics.
  const legacyVersion = kind === 'add' ? 4 : 2
  const legacyProjection = projectTaskAcceptanceRevision(current, source.userInput, kind, legacyVersion)
  const literal = kind === 'add'
    ? projectTaskAcceptanceRevision(current, source.userInput, kind, 7) : legacyProjection
  // Newly accepted syntax must also be recorded when its rows happen to
  // match a historical projection. Replay checks both the grammar and rows.
  const needsActiveLine = kind === 'add' && (literal.unresolved || ADDITIVE_EDIT.test(source.userInput.trim()))
  const projected = correction ? projectTaskAcceptanceRevision(current, source.userInput, kind, 9)
    : needsActiveLine ? projectTaskAcceptanceRevision(current, source.userInput, kind, 8) : literal
  const initialVersion = correction ? 9 : needsActiveLine ? 8 :
    sha256Canonical(projected) === sha256Canonical(legacyProjection) ? legacyVersion : 7
  const points = kind === 'add' && !correction && projectRoot && !projected.unresolved
    ? captureAmendmentPoints(current, source.userInput, projected.added, projectRoot) : []
  const version = points.length && initialVersion < 7 ? 6 : initialVersion
  const { added, meaningSources, operationRefs, unresolved } = points.length
    ? projectTaskAcceptanceRevision(current, source.userInput, kind, version, points) : projected
  // Existing descriptors must replay exactly. Do not mint a new descriptor
  // under an older projection that equates aggregate exit with point evidence.
  if (kind === 'add' && added.some(item => {
    const link = explicitCriterionVerifierLink(item)
    return link && item.verification.executable_id && !item.verification.target && requiresPointEvidence(link.behavior)
  })) throw new Error('TASK_ACCEPTANCE_AMENDMENT_UNSUPPORTED: State each numeric point as a separate requirement')
  if (unresolved)
    throw new Error('TASK_ACCEPTANCE_AMENDMENT_UNSUPPORTED: State the additional observable requirement explicitly')
  if (!added.length) return null
  if (added.some(item => /^(?:skip|remove|drop|ignore|waive|replace|stop requiring|no longer)\b/i.test(item.description)))
    throw new Error('TASK_ACCEPTANCE_AMENDMENT_UNSUPPORTED: An additive amendment cannot remove required obligations')
  const descriptor: TaskAcceptanceDescriptorV1 = deepFreeze({
    schema_version: version, kind, amendment_id: randomUUID(),
    task_id: current.task_id, previous_contract_id: current.contract_id,
    previous_contract_hash: current.contract_hash, source_attempt_id: source.attemptId,
    input_digest: source.inputDigest, text_digest: sha256Canonical(source.userInput),
    added_acceptance: structuredClone(added),
    meaning_sources: meaningSources,
    ...(operationRefs.length ? { requested_execution_refs: operationRefs } : {}),
    ...(points.length ? { point_bindings: points } : {}),
  })
  const acceptance = [...(kind === 'initialize' ? [] : current.acceptance), ...added]
  const contract = freezeTaskContract(buildTaskContractV1({
    ...current, acceptance, acceptance_criteria: acceptance.map(item => item.description),
    provenance: revisionProvenance(current, descriptor),
    source: 'taskAcceptanceRevision', parent_contract_id: current.contract_id,
    failure_class_budgets: current.budgets.failure_class_budgets,
    ...(current.budgets.max_turns !== undefined ? { max_turns: current.budgets.max_turns } : {}),
    ...(current.budgets.max_tokens !== undefined ? { max_tokens: current.budgets.max_tokens } : {}),
  }))
  if (validateTaskAcceptanceRevision(current, contract, descriptor).length)
    throw new Error('TASK_ACCEPTANCE_AMENDMENT_INVALID')
  return { contract, descriptor }
}

/** Recognize only the exact historical generated placeholder, never a real check. */
export function isLegacyAcceptancePlaceholder(contract: TaskContractV1): boolean {
  return isLegacyAcceptancePlaceholderContract(contract)
}

function stableAuthority(contract: TaskContractV1): string {
  const { contract_id: _id, contract_hash: _hash, created_at: _time, frozen: _frozen,
    provenance: _provenance, acceptance: _acceptance, acceptance_criteria: _criteria, ...rest } = contract
  return sha256Canonical(rest)
}

/** Structural edge validation; canonical source validation belongs to the lifecycle. */
export function isTaskAcceptanceDescriptor(value:unknown):value is TaskAcceptanceDescriptorV1{
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const descriptor=value as TaskAcceptanceDescriptorV1
  const fields = ['schema_version', 'kind', 'amendment_id', 'task_id', 'previous_contract_id',
    'previous_contract_hash', 'source_attempt_id', 'input_digest', 'text_digest', 'added_acceptance', 'meaning_sources']
  if (descriptor.schema_version === 3 || (descriptor.schema_version >= 4 && Object.hasOwn(descriptor, 'requested_execution_refs')))
    fields.push('requested_execution_refs')
  const hasPointBindings = descriptor.schema_version === 5 || descriptor.schema_version === 6 ||
    ((descriptor.schema_version === 7 || descriptor.schema_version === 8) && Object.hasOwn(descriptor, 'point_bindings'))
  if (hasPointBindings) fields.push('point_bindings')
  const points = descriptor.point_bindings
  const validPoints = !hasPointBindings || (
    Array.isArray(points) && points.length > 0 && points.length <= 128 &&
    new Set(points.map(point => point?.criterion_id)).size === points.length &&
    points.every(point => point && Object.keys(point).length === 4 &&
      typeof point.criterion_id === 'string' && typeof point.command === 'string' &&
      point.command.length > 0 && point.command.length <= 1024 &&
      typeof point.input_ref === 'string' && (descriptor.schema_version === 5
        ? 'target' in point && /^babel:point-verifier-inputs:v1:[a-f0-9]{64}:[a-f0-9]{64}$/.test(point.input_ref) &&
          typeof point.target === 'string' && point.target.startsWith(POINT_TARGET_PREFIX) &&
          /^[a-f0-9]{64}$/.test(point.target.slice(POINT_TARGET_PREFIX.length))
        : 'case' in point && /^babel:point-verifier-inputs:v1:(?:[a-f0-9]{64}:){2}[a-f0-9]{64}$/.test(point.input_ref) &&
          point.case && Object.keys(point.case).length === 4 &&
          typeof point.case.checkDigest === 'string' && /^[a-f0-9]{64}$/.test(point.case.checkDigest) &&
          [point.case.entry, point.case.testPath, point.case.test].every(value =>
            typeof value === 'string' && value.length > 0 && value.length <= 1024)))
  )
  const hasOperation = Array.isArray(descriptor.added_acceptance) &&
    descriptor.added_acceptance.some(item => item?.verification?.kind === REQUESTED_LOCAL_EXECUTION_KIND)
  const validOperationRefs = !fields.includes('requested_execution_refs') ? !hasOperation : (
    descriptor.kind === 'add' && Array.isArray(descriptor.added_acceptance) &&
    descriptor.added_acceptance.some(item => item?.verification?.kind === REQUESTED_LOCAL_EXECUTION_KIND) &&
    Array.isArray(descriptor.requested_execution_refs) && descriptor.requested_execution_refs.length > 0 &&
    descriptor.requested_execution_refs.length <= 384 &&
    descriptor.requested_execution_refs.every(ref => typeof ref === 'string' && isRequestedOperationAmendmentRef(ref))
  )
  return Object.keys(descriptor).length===fields.length&&fields.every(field=>Object.hasOwn(descriptor,field))&&
    validOperationRefs && validPoints && (descriptor.schema_version===1||descriptor.schema_version===2||descriptor.schema_version===3||
      ((descriptor.schema_version===4||descriptor.schema_version===7||descriptor.schema_version===8||descriptor.schema_version===9||hasPointBindings)&&descriptor.kind==='add'))&&['add','initialize','migrate_addition'].includes(descriptor.kind)&&
    [descriptor.amendment_id,descriptor.task_id,descriptor.previous_contract_id,descriptor.source_attempt_id].every(field=>typeof field==='string'&&field.length>0&&field.length<=512)&&
    /^[0-9a-f]{32,64}$/.test(descriptor.previous_contract_hash)&&/^[0-9a-f]{64}$/.test(descriptor.input_digest)&&/^[0-9a-f]{64}$/.test(descriptor.text_digest)&&
    Array.isArray(descriptor.added_acceptance)&&descriptor.added_acceptance.length>0&&descriptor.added_acceptance.length<=128&&
    Array.isArray(descriptor.meaning_sources)&&descriptor.meaning_sources.length===descriptor.added_acceptance.length&&
    descriptor.added_acceptance.every(item=>item&&typeof item==='object'&&typeof item.description==='string'&&item.description.length>0&&item.description.length<=4096&&item.required===true)&&
    descriptor.meaning_sources.every(item=>item&&typeof item==='object'&&typeof item.criterion_id==='string'&&['explicit','inferred'].includes(item.status)&&item.input_digest===descriptor.text_digest&&Number.isInteger(item.start)&&item.start>=0&&Number.isInteger(item.end)&&item.end>=item.start&&item.end<=65536)
}

/** Structural edge validation; canonical source validation belongs to the lifecycle. */
export function validateTaskAcceptanceRevision(
  previous: TaskContractV1, current: TaskContractV1, value: unknown,
): string[] {
  if(!isTaskAcceptanceDescriptor(value))return ['descriptor']
  if(validateTaskContractV1(previous).length||validateTaskContractV1(current).length)return ['contract']
  const descriptor=value
  const errors: string[] = []
  if (descriptor.task_id !== previous.task_id || descriptor.previous_contract_id !== previous.contract_id ||
    descriptor.previous_contract_hash !== previous.contract_hash || current.provenance.parent_contract_id !== previous.contract_id)
    errors.push('predecessor')
  if (stableAuthority(previous) !== stableAuthority(current)) errors.push('authority')
  if (descriptor.kind === 'initialize' && !isLegacyAcceptancePlaceholder(previous)) errors.push('initialization')
  const retained = descriptor.kind === 'initialize' ? [] : previous.acceptance
  if (sha256Canonical(current.acceptance) !== sha256Canonical([...retained, ...descriptor.added_acceptance]) ||
    sha256Canonical(current.acceptance_criteria) !== sha256Canonical(current.acceptance.map(item => item.description))) errors.push('delta')
  const predecessorVersion = requireAcceptanceMeaningVersion(previous.provenance.records, previous)
  try {
    if (requireAcceptanceMeaningVersion(current.provenance.records, current) !== predecessorVersion) {
      errors.push('interpretation_version')
    }
  } catch {
    errors.push('interpretation_version')
  }
  const expectedRecords = [
    { kind: 'user_goal', ref: 'user_request' },
    { kind: 'derived_acceptance', ref: 'acceptance_criteria' },
    ...revisionProvenance(previous, descriptor),
  ]
  if (current.provenance.source !== 'taskAcceptanceRevision' ||
    sha256Canonical(current.provenance.records) !== sha256Canonical(expectedRecords)) errors.push('provenance')
  if (!current.provenance.records.some(record => record.kind === 'explicit_user_authority' &&
    record.ref === `${ACCEPTANCE_AMENDMENT_REF}:${sha256Canonical(descriptor)}`)) errors.push('marker')
  return errors
}
