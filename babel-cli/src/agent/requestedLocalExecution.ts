import { parseProcessObservationRequest, singleProcessObservationCommand } from '../utils/processObservationRequest.js'
import { isVerifierCommand } from '../services/terminalStatus.js'
import { maskQuotedOperands, oneTimeOperationParts } from '../utils/oneTimeProcess.js'
import { lstatSync } from 'node:fs'
import { basename, relative, resolve } from 'node:path'
import { isCredentialTargetPath } from '../authority/protectedPath.js'
import { sha256Canonical } from '../acceptance/canonical.js'
import { TEST_EDIT_OBJECT, hasExplicitEditDenial, isReadOnlyTaskFrame, protectedEditTargets } from '../config/chatTaskClass.js'
import { CORRECTION_VERBS } from '../utils/relative-edit-scope.js'
import { isConventionallyNamedTestSource } from '../sandboxFileWrites.js'
import type { BlockedReport } from '../schemas/agentContracts.js'
import { foregroundTaskClauses, formatArgvAsCommand, parseForegroundCommandClause, parseSingleProcessArgv } from '../utils/commandArgv.js'
import { foregroundDenialTargets, invokesProhibitedScript, LOCAL_SCRIPT_PATH as SCRIPT_PATH, splitProse } from '../utils/commandDenialProse.js'
import { physicalWorkspacePath, resolveSandboxProjectPath, workspaceMountPath } from '../utils/projectPath.js'
import { redactSecrets } from '../utils/redaction.js'
import type { ChatToolAction } from './chatToolDefinitions.js'
import { explicitNodeTestFileArgs } from './completionGatePolicy.js'
import { parseUnifiedDiff } from './codingLoop/patchApply.js'
import { inferFreshTaskAcceptance, type AcceptanceMeaningSource } from './taskAcceptanceMeaning.js'
import { taskProhibitsCommand, taskProhibitsForegroundCommand, v3TaskProhibitsCommand } from './taskCommandProhibitions.js'
import type { AcceptanceRequirementV1, TaskContractProvenanceRecord, TaskContractV1 } from './taskContract.js'

const REF_PREFIX = 'babel:requested-local-execution'
const DENIAL_PREFIX = 'required_local_execution_denied'
const DESCRIPTION_PREFIX = 'Requested foreground effect: '
export const REQUESTED_LOCAL_EXECUTION_KIND = 'requested_local_execution'
const FILE_PATH = String.raw`(?:\./)?[\p{L}\p{N}_-][\p{L}\p{N}_.\/-]*`
const DECLARED_SCRIPT = new RegExp(String.raw`^(?:please\s+)?(?:add|create|write)\s+\x60?(${SCRIPT_PATH})\x60?(?=$|[\s,])`, 'iu')
const LOCAL_JOB = new RegExp(String.raw`^(?:please\s+)?(?:run|execute)\s+(?:the exporter|\x60?(${SCRIPT_PATH})\x60?)\s+to\s+(?:create|generate)\s+\x60?(${FILE_PATH})\x60?\s+from\s+\x60?(${FILE_PATH})\x60?(?:\s+and\s+leave\s+both\b[^.;]*)?$`, 'iu')
const INPUT_FIRST_JOB = new RegExp(String.raw`^(?:please\s+)?(?:run|execute)\s+(?:the exporter|\x60?(${SCRIPT_PATH})\x60?)\s+(?:using|with)\s+\x60?(${FILE_PATH})\x60?\s+and\s+(?:save|write)\s+the\s+(?:result|output|resulting\s+(?:CSV|JSON|text))\s+(?:as|to)\s+\x60?(${FILE_PATH})\x60?$`, 'iu')
const DECLARED_CLI_PARAMETERS = /^,\s+an?\s+[\w -]*\bCLI (?:taking an input [\w -]+ file and an output [\w -]+ path|with input and output (?:arguments|parameters))$/i
const PURPOSE_QUALIFIER = /(?:^|\s)(?:and|or|if|unless|when|until|before|after|then|once|only|without)(?=\s|$|[,;:])/i

/** A complete relative file operand names evidence; prose still requires verification. */
function exactObservedOutput(purpose: string): string | null {
  const quoted = /^([`"'])([^`"']+)\1$/.exec(purpose)
  const path = quoted?.[2] ?? purpose
  if (!quoted && /\s/.test(path)) return null
  return /^(?:[\p{L}\p{N}][\p{L}\p{N} _-]*\/)*[\p{L}\p{N}][\p{L}\p{N} _-]*(?:\.[\p{L}\p{N}_-]+)+$/u.test(path) ? path : null
}

type LocalRun = Extract<ChatToolAction, { type: 'run_command' | 'test_run' }>
type DirectEdit = Extract<ChatToolAction, { type: 'write_file' | 'str_replace' | 'apply_patch' }>
type ExecutionScope = 'standalone' | 'mixed'
export type MissingLocalExecutionAuthority = 'no_lease' | 'missing_capability' | 'unresolved'

// The reporting suffix is an obligation, not another command argument.
// Only a single literal verifier in fresh user text may use this path.
// A frozen contract must still carry its exact source and operation digests.
function observedCheck(clause: string, request: string): string[] | undefined {
  const argv = parseProcessObservationRequest(clause)
  if (!argv) return
  const command = formatArgvAsCommand(argv)
  if (isVerifierCommand(command) && singleProcessObservationCommand(request) === command) return argv
}

/** A fresh owner's literal process and one-time limit name one governed effect. */
function parseOneTimeOperation(clause: string, request: string): { argv: string[]; observedOutputPath?: string | null } | null {
  const operation = oneTimeOperationParts(clause)
  if (!operation) return null
  // A read-only edit policy must not erase a count on a check. Capturing
  // its effect identity neither grants command access nor permits outputs.
  if ((operation.purpose || !isVerifierCommand(formatArgvAsCommand(operation.argv))) &&
      (hasExplicitEditDenial(request) || isReadOnlyTaskFrame(request))) return null
  const { argv, purpose } = operation
  if (purpose !== undefined && PURPOSE_QUALIFIER.test(maskQuotedOperands(purpose))) return null
  return { argv, ...(purpose !== undefined ? { observedOutputPath: exactObservedOutput(purpose) } : {}) }
}

// A destination can be prohibited even when its hidden path or content
// qualifiers prevent an exact receipt. Never use this for admission.
function oneTimeOutputRestriction(clause: string): { argv: string[]; path: string } | undefined {
  const operation = oneTimeOperationParts(clause)
  if (!operation?.purpose) return
  const target = /^(`[^`]+`|"[^"]+"|'[^']+'|[^\s,;]+)/.exec(operation.purpose)?.[1]
  if (!target) return
  const path = target.replace(/^([`"'])(.+)\1$/, '$2')
  if (!/\.[\p{L}\p{N}_-]+$/u.test(path) && !isCredentialTargetPath(path)) return
  return { argv: operation.argv, path }
}

function operationDigest(argv: readonly string[]): string {
  return sha256Canonical({ argv, cwd: '.' })
}

function executionRef(version: 1 | 2, scope: ExecutionScope, digest: string): string {
  return `${REF_PREFIX}:v${version}:${scope}:${digest}`
}

function jobArgv(clause: string, declaredScripts: readonly string[], acceptInputFirst = true): string[][] {
  if (/\b(?:if|unless|when|optional)\b/i.test(clause)) return []
  const job = LOCAL_JOB.exec(clause)
  const inputFirst = !job && acceptInputFirst ? INPUT_FIRST_JOB.exec(clause) : null
  if (!job && !inputFirst) return []
  const script = (job?.[1] ?? inputFirst?.[1]) ?? (declaredScripts.length === 1 ? declaredScripts[0] : undefined)
  const source = job?.[3] ?? inputFirst?.[2]
  const destination = job?.[2] ?? inputFirst?.[3]
  if (!script || !source || !destination || [script, source, destination].some(path => path.split('/').includes('..'))) return []
  const executables = /\.py$/i.test(script) ? ['python3', 'python'] : ['node']
  return executables.map(executable => [executable, script, source, destination])
}

function coveredByExactVerifier(argv: readonly string[], criteria: readonly AcceptanceRequirementV1[]): boolean {
  return criteria.some(({ required, verification }) => required &&
    verification.executable_id !== undefined && verification.executable_id === argv[0] && verification.argv !== undefined &&
    (verification.working_directory ?? '.') === '.' &&
    operationDigest([verification.executable_id, ...verification.argv]) === operationDigest(argv))
}

/** Admit task-authored foreground effects into completion, independently of verifier authority. */
export function requestedLocalExecutionAcceptance(input: {
  request: string
  activeProse: readonly string[]
  projectRoot?: string
  existingCriteria: readonly AcceptanceRequirementV1[]
  /** Fresh contracts only. Bare checks required by configuration or the task's verifier resolver. */
  requiredRoutineChecks?: readonly string[]
  amendment?: boolean
  replayV3?: boolean
  /** Historical amendment descriptors retain their original quoted-command grammar. */
  foregroundGrammar?: 'quoted' | 'argv'
}): {
  criteria: AcceptanceRequirementV1[]
  provenance: TaskContractProvenanceRecord[]
  sources: AcceptanceMeaningSource[]
} {
  const clauses = foregroundTaskClauses(input.activeProse, input.amendment === true)
  const criteria: AcceptanceRequirementV1[] = []
  const sources: AcceptanceMeaningSource[] = []
  const refs = new Set<string>()

  const declaredScripts = [...new Set(clauses.flatMap(clause => DECLARED_SCRIPT.exec(clause)?.[1] ?? []))]
  // A restriction on edits is independently enforced at dispatch. For a
  // counted verifier it is not a second deliverable. Keep actual report
  // requests and any unparsed prose as separate obligations.
  const literal = input.request.trim().replace(/[.!]$/, '')
  const otherThanEditBan = clauses.filter(line =>
    !/^(?:please )?(?:do not|don['’]t|never) (?:edit|change|modify|touch)(?: (?:any |the )?files)?$/i.test(line))
  const sole = otherThanEditBan.length === 1 ? otherThanEditBan[0] : undefined
  const once = sole && oneTimeOperationParts(sole)
  const countedCheck = once && !once.purpose && isVerifierCommand(formatArgvAsCommand(once.argv)) &&
    literal.split(/[.!;]\s+/).every(clause => clauses.includes(clause))
  const scope = !input.amendment && !(once && once.report) &&
    ((clauses.length === 1 && literal === clauses[0]) || countedCheck) ? 'standalone' : 'mixed'
  const sourceDigest = sha256Canonical(input.request)
  // Existing amendment descriptors retain their original hashed operations.
  const prohibits = input.replayV3 ? v3TaskProhibitsCommand : taskProhibitsCommand
  let descriptions: Set<string> | undefined
  for (const clause of new Set(clauses)) {
    // A derived operation must be traceable to literal user text. Its source
    // reference binds the original request and exact active clause.
    const start = input.request.indexOf(clause)
    if (start === -1) continue
    const uniqueSource = input.request.indexOf(clause, start + clause.length) === -1
    // Amendment descriptors require exact offsets. Fresh admission can still
    // bind a repeated active clause by digest without inventing a span.
    if (input.amendment && !uniqueSource) continue
    const exactArgv = parseForegroundCommandClause(clause, input.foregroundGrammar ?? (input.amendment ? 'quoted' : 'argv')) ??
      (input.amendment ? null : parseOneTimeOperation(clause, input.request)?.argv ??
        (input.replayV3 ? undefined : observedCheck(clause, input.request)))
    // Frozen amendment descriptors replay their original operation grammar.
    const argvAlternatives = (exactArgv ? [exactArgv] : jobArgv(clause, declaredScripts, !input.amendment))
      .filter(argv => !prohibits(input.activeProse, formatArgvAsCommand(argv)))
    if (argvAlternatives.length === 0) continue
    if (!input.amendment && !exactArgv && argvAlternatives[0]?.[3] &&
        taskProhibitsRequestedOutput(input.activeProse, argvAlternatives[0][3], input.projectRoot ?? process.cwd())) continue
    if (!input.amendment && argvAlternatives.every(argv =>
      taskProhibitsRequestedCommand(input.activeProse, formatArgvAsCommand(argv), input.projectRoot ?? process.cwd()))) continue
    const operations = argvAlternatives.map(operationDigest)
    const baseDescription = `${DESCRIPTION_PREFIX}${redactSecrets(clause)}`
    if (input.amendment && input.existingCriteria.some(item =>
      item.required && item.verification.kind === REQUESTED_LOCAL_EXECUTION_KIND && item.description === baseDescription)) continue
    for (const digest of operations) refs.add(executionRef(2, scope, digest))
    // A bound behavior check covers the command, but cannot retire its execution limit.
    const limited = !input.amendment && oneTimeOperationParts(clause) !== null
    if (!limited && exactArgv && coveredByExactVerifier(exactArgv, input.existingCriteria)) continue
    if (!limited && !input.amendment && exactArgv && input.requiredRoutineChecks?.includes(formatArgvAsCommand(exactArgv))) continue

    const clauseDigest = sha256Canonical(clause)
    const identity = sha256Canonical({ sourceDigest, clauseDigest, operations })
    const id = `acceptance:requested-local-execution:${identity.slice(0, 32)}`
    descriptions ??= new Set(input.existingCriteria.map(item => redactSecrets(item.description)))
    let description = baseDescription
    for (let suffix = 2; descriptions.has(description); suffix++)
      description = `${baseDescription} (${suffix})`
    descriptions.add(description)
    criteria.push({
      id, description, required: true, type: 'runtime',
      verification_strategy: 'Require a governed runtime observation that the requested operation produced its effect.',
      verification: {
        kind: REQUESTED_LOCAL_EXECUTION_KIND,
        verifier_id: `requested-local-execution:${identity}`,
        working_directory: '.',
      },
    })
    refs.add(`${REF_PREFIX}:criterion:v1:${sourceDigest}:${clauseDigest}:${id}`)
    if (uniqueSource)
      sources.push({ criterion_id: id, status: 'explicit', input_digest: sourceDigest, start, end: start + clause.length })
  }
  return { criteria, provenance: [...refs].map(ref => ({ kind: 'derived_acceptance', ref })), sources }
}

/** Recognize only the request-operation provenance families written by amendment admission. */
export function isRequestedOperationAmendmentRef(ref: string): boolean {
  return /^babel:requested-local-execution:(?:v2:mixed:[0-9a-f]{64}|criterion:v1:[0-9a-f]{64}:[0-9a-f]{64}:acceptance:requested-local-execution:[0-9a-f]{32})$/.test(ref)
}

/** Required foreground execution can already be covered by an exact verifier criterion. */
export function hasRequestedLocalExecution(
  records: readonly TaskContractProvenanceRecord[], scope?: ExecutionScope,
): boolean {
  return records.some(record => record.kind === 'derived_acceptance' &&
    /^babel:requested-local-execution:v2:(?:mixed|standalone):[0-9a-f]{64}$/.test(record.ref) &&
    (!scope || record.ref.startsWith(`${REF_PREFIX}:v2:${scope}:`)))
}

export interface RequestedForegroundEffect {
  criterionId: string
  argv: string[]
  inputPaths: string[]
  outputPath?: string
  /** An in-place script output is never a staged argv destination. Null means an unbound purpose. */
  observedOutputPath?: string | null
}

/** This native runtime query does not evaluate project code or write workspace files. */
export function isReadOnlyForegroundQuery(argv: readonly string[]): boolean {
  return argv.length === 2 && argv[0] === 'node' && argv[1] === '--version'
}

/** Resolve literal commands from the frozen criterion and its task-authored provenance. */
export function frozenExactForegroundCommands(
  contract: TaskContractV1, amendments: readonly string[] = [],
): Map<string, RequestedForegroundEffect> {
  const commands = new Map<string, RequestedForegroundEffect>()
  if (!contract.frozen) return commands
  const ambiguous = new Set<string>()
  const records = new Set(contract.provenance.records.filter(record => record.kind === 'derived_acceptance')
    .map(record => record.ref))
  const activeProse = inferFreshTaskAcceptance(contract.user_request).activeProse
  const inputs = new Map([contract.user_request, ...amendments].map((request, index) => {
    const clauses = foregroundTaskClauses(inferFreshTaskAcceptance(request).activeProse, index > 0)
    const scripts = [...new Set(clauses.flatMap(clause => DECLARED_SCRIPT.exec(clause)?.[1] ?? []))]
    return [sha256Canonical(request), { clauses, scripts, amendment: index > 0 }] as const
  }))
  for (const criterion of contract.acceptance) {
    if (!criterion.required || criterion.verification.kind !== REQUESTED_LOCAL_EXECUTION_KIND ||
        criterion.verification.working_directory !== '.' || !criterion.description.startsWith(DESCRIPTION_PREFIX)) continue
    const clause = criterion.description.slice(DESCRIPTION_PREFIX.length)
    const clauseDigest = sha256Canonical(clause)
    const claim = [...records].filter(ref => ref.startsWith(`${REF_PREFIX}:criterion:v1:`) &&
      ref.endsWith(`:${clauseDigest}:${criterion.id}`))
    if (claim.length !== 1) continue
    const sourceDigest = claim[0]!.split(':')[4]
    if (!sourceDigest || !/^[a-f0-9]{64}$/.test(sourceDigest)) continue
    const source = inputs.get(sourceDigest)
    if (!source?.clauses.includes(clause)) continue
    const literal = parseForegroundCommandClause(clause)
    const once = literal || source.amendment ? null : parseOneTimeOperation(clause, contract.user_request)
    const exact = literal ?? once?.argv ?? (source.amendment ? undefined : observedCheck(clause, contract.user_request))
    const sourceProse = [...activeProse, ...source.clauses]
    const candidates = (exact ? [exact] : jobArgv(clause, source.scripts, !source.amendment)).filter(argv => {
      const command = formatArgvAsCommand(argv)
      return redactSecrets(command) === command && !taskProhibitsCommand(sourceProse, command)
    })
    const operations = candidates.map(operationDigest)
    const identity = sha256Canonical({ sourceDigest, clauseDigest, operations })
    if (criterion.id !== `acceptance:requested-local-execution:${identity.slice(0, 32)}` ||
        criterion.verification.verifier_id !== `requested-local-execution:${identity}`) continue
    for (const argv of candidates) {
      const digest = operationDigest(argv)
      if (!records.has(executionRef(2, 'mixed', digest)) && !records.has(executionRef(2, 'standalone', digest))) continue
      const command = formatArgvAsCommand(argv)
      const script = argv[1]
      const inputPaths = script && new RegExp(`^${SCRIPT_PATH}$`, 'u').test(script) ? [script] : []
      const outputPath = exact ? undefined : argv[3]
      if (outputPath) inputPaths.push(argv[2]!)
      if (commands.has(command)) ambiguous.add(command)
      commands.set(command, {
        criterionId: criterion.id, argv, inputPaths, ...(outputPath ? { outputPath } : {}),
        ...(once?.observedOutputPath !== undefined ? { observedOutputPath: once.observedOutputPath } : {}),
      })
    }
  }
  for (const command of ambiguous) commands.delete(command)
  return commands
}

/** Identify a sole, owner-authored one-time script, independently of dispatch policy. */
export function isOneTimeNpmForegroundRequest(contract: TaskContractV1, command: string): boolean {
  if (!contract.frozen || contract.verifier_requirements.length ||
      contract.acceptance.filter(item => item.required).length !== 1) return false
  const clause = contract.user_request.trim().replace(/[.!]$/, '')
  const npm = parseOneTimeOperation(clause, contract.user_request)
  return !!npm && npm.argv[0] === 'npm' && npm.argv[1] === 'run' && command === formatArgvAsCommand(npm.argv) &&
    hasRequestedLocalExecution(contract.provenance.records, 'standalone') &&
    frozenExactForegroundCommands(contract).has(command)
}

/** Resolve a frozen exact process or the initial objective's declared file effect for receipt capture. */
export function requestedForegroundEffect(
  contract: TaskContractV1, action: LocalRun, projectRoot: string, amendments: readonly string[] = [],
): RequestedForegroundEffect | undefined {
  if (!contract.frozen || redactSecrets(action.command) !== action.command ||
      !requiredLocalExecutionScope(contract.provenance.records, action, projectRoot)) return
  const argv = parseSingleProcessArgv(action.command)
  if (!argv) return
  return frozenExactForegroundCommands(contract, amendments).get(formatArgvAsCommand(argv))
}

/** Match a foreground proposal to an admission-time operation identity, for settlement only. */
export function requiredLocalExecutionScope(
  records: readonly TaskContractProvenanceRecord[],
  action: LocalRun,
  projectRoot: string,
): ExecutionScope | null {
  if (action.type === 'run_command' && (action.background || action.detached)) return null
  return requestedProcessScope(records, action, projectRoot)
}

/** Match a task-required process independently of a proposed foreground/background lane. */
export function requestedProcessScope(
  records: readonly TaskContractProvenanceRecord[],
  action: LocalRun,
  projectRoot: string,
): ExecutionScope | null {
  if (resolveSandboxProjectPath(projectRoot, action.cwd ?? '.', true) !== resolve(projectRoot)) return null
  const argv = parseSingleProcessArgv(action.command)
  if (!argv) return null
  const digest = operationDigest(argv)
  const hasRef = (version: 1 | 2, scope: ExecutionScope) =>
    records.some(record => record.kind === 'derived_acceptance' && record.ref === executionRef(version, scope, digest))
  if (hasRef(2, 'mixed')) return 'mixed'
  if (hasRef(2, 'standalone')) return 'standalone'
  // Archived V1 contracts never acquire a criterion on restore, and their
  // broader frame recognition cannot justify an early stop.
  return hasRef(1, 'mixed') || hasRef(1, 'standalone') ? 'mixed' : null
}

/** A direct edit cannot substitute for an explicitly requested process output. */
export function substitutesRequestedProcessOutput(
  records: readonly TaskContractProvenanceRecord[],
  sourceRequests: readonly string[],
  action: DirectEdit,
  projectRoot: string,
  currentProse: readonly string[] = [],
): boolean {
  const admitted = new Set(records.filter(record => record.kind === 'derived_acceptance' &&
    record.ref.startsWith(`${REF_PREFIX}:v2:`)).map(record => record.ref))
  // Resolve "the exporter" within each request as admission did. Later
  // amendments must not make a script declaration in the objective ambiguous.
  const directDenials = foregroundDenialTargets(currentProse).outputs
  const requiredOutputs = new Set([...directDenials, ...sourceRequests.flatMap((request, index) => {
    const { activeProse } = inferFreshTaskAcceptance(request)
    const { outputs } = foregroundDenialTargets(activeProse)
    const clauses = foregroundTaskClauses(activeProse, index > 0)
    const scripts = [...new Set(clauses.flatMap(clause => DECLARED_SCRIPT.exec(clause)?.[1] ?? []))]
    const processOutputs = clauses.flatMap(clause => jobArgv(clause, scripts, index === 0))
      .filter(argv => {
        const digest = operationDigest(argv)
        return admitted.has(executionRef(2, 'mixed', digest)) || admitted.has(executionRef(2, 'standalone', digest)) ||
          taskProhibitsForegroundCommand(activeProse, formatArgvAsCommand(argv), projectRoot)
      })
      .map(argv => argv[3]!)
    if (index === 0) {
      for (const clause of clauses) {
        const operation = oneTimeOutputRestriction(clause)
        if (!operation) continue
        const digest = operationDigest(operation.argv)
        if (admitted.has(executionRef(2, 'mixed', digest)) || admitted.has(executionRef(2, 'standalone', digest)))
          processOutputs.push(operation.path)
      }
    }
    return [...outputs, ...processOutputs]
  })])
  if (requiredOutputs.size === 0) return false
  const resolvedTargets = directEditTargets(action).map(({ path }) => resolveSandboxProjectPath(projectRoot, path, true))
  return [...requiredOutputs].some(output => resolvedTargets.some(target => sameRequestedOutput(output, target, projectRoot)))
}

/** Enumerate the direct targets using the patch executor’s parser. */
export function directEditTargets(action: DirectEdit): { path: string; createOnly: boolean }[] {
  if (action.type !== 'apply_patch') return [{ path: action.type === 'write_file' ? action.path : action.file_path, createOnly: false }]
  const parsed = parseUnifiedDiff(action.patch)
  if (!parsed.ok) return [] // The patch executor rejects an invalid patch before editing.
  return parsed.files.map(file => ({ path: file.newPath || file.oldPath, createOnly: file.createsFile }))
}

const COPY_FILE = String.raw`(\x60[^\x60]+\x60|"[^"]+"|'[^']+'|“[^”]+”|‘[^’]+’|[\p{L}\p{N}_./\\-]+)`
const COPY_REQUEST = new RegExp(
  String.raw`^(?:(?:can|could|would) you )?(?:please )?(?:(?:make|save|create|write|produce|generate) (?:an? |the )?(?:[\w-]+ ){0,3}copy of|copy) ` +
  COPY_FILE + String.raw` (?:named|called|as|to|and (?:name|save|call) it(?: as)?) ` + COPY_FILE + String.raw`(?=$|,| (?:with|and|but)\b)`, 'iu',
)
const PRESERVE_ORIGINAL = /^(?:(?:leave|keep) (?:the )?(?:original|source|input)(?: file)? (?:alone|unchanged|untouched|intact|as is)|(?:do not|don['’]t|never) (?:touch|edit|modify|change|overwrite) (?:the )?(?:original|source|input)(?: file)?)$/i
const PRESERVE_NAMED = new RegExp('^(?:leave|keep) ' + COPY_FILE + ' (?:alone|unchanged|untouched|intact|as is)$', 'iu')
const ONLY_COPY = /^(?:(?:do not|don['’]t|never) (?:create|add|write|make|modify|change|touch|edit) (?:any )?|no )(?:other|additional|extra) files?(?: (?:or|and) (?:folders|directories))?(?: in (?:this|the) (?:project|workspace|repository))?$/i
const COPY_PATH_LIMIT = new RegExp(String.raw`^(only (?:create|write)|(?:do not|don['’]t|never) (?:edit|change|touch|modify|overwrite)) ` + COPY_FILE + '$', 'iu')

/** Narrow direct edits only for an active, named copy with an explicit preservation or file limit. */
export function taskProhibitsCopyEdit(activeProse: readonly string[], action: DirectEdit, projectRoot: string): boolean {
  if (!activeProse.some(line => /\bcopy\b/i.test(line))) return false
  const sources = new Set<string>()
  const outputs = new Set<string>()
  const limits: { only: boolean; path: string }[] = []
  let preserve = false
  let exclusive = false
  let context = false
  const resolveFile = (token: string) => resolveSandboxProjectPath(projectRoot, token.replace(/^[\x60"'“‘]|[\x60"'”’]$/gu, ''), true)
  const clauses = splitProse(activeProse.join('\n'),
    /[;\n]|[.!?](?=\s|$)|(?:,\s*(?:(?:and|but)\s+)?|\b(?:and|but)\s+)(?=(?:leave|keep|do not|don['’]t|never|no (?:other|extra|additional)|only (?:create|write))\b)/)
  for (const raw of clauses) {
    const clause = raw.replace(/^(?:[-*+•]|\d+[.)])\s+/, '')
    // A stand-alone heading opens a source block. An inline input or context
    // label does not turn a following owner instruction into reference text.
    if (/^(?:#{1,6} )?(?:context|background|input):?$|^(?:#{1,6} )?(?:references?|examples?|samples?|example request|quoted text)(?:\s*:|$)|\b(?:says|said|wrote|reads|states):/i.test(clause)) context = true
    if (/^(?:#{1,6} )?(?:task|goal|objective|requirements?|instructions?)(?:\s*:|$)/i.test(clause)) context = false
    if (context) continue
    const request = clause.replace(/^(?:task|goal|objective|requirements?|instructions?):\s*/i, '').replace(/^please /i, '')
    const copy = COPY_REQUEST.exec(request)
    if (copy) {
      sources.add(resolveFile(copy[1]!))
      outputs.add(resolveFile(copy[2]!))
    }
    const limit = COPY_PATH_LIMIT.exec(request)
    if (limit) limits.push({ only: /^only /i.test(limit[1]!), path: resolveFile(limit[2]!) })
    const named = PRESERVE_NAMED.exec(request)
    if (named) limits.push({ only: false, path: resolveFile(named[1]!) })
    preserve ||= PRESERVE_ORIGINAL.test(request)
    exclusive ||= ONLY_COPY.test(request)
  }
  exclusive ||= limits.some(limit => limit.only && outputs.has(limit.path))
  preserve ||= limits.some(limit => !limit.only && sources.has(limit.path))
  if (!outputs.size || !(exclusive || preserve)) return false
  const targets = directEditTargets(action)
  return targets.length === 0 || targets.some(({ path }) => {
    const target = resolveSandboxProjectPath(projectRoot, path, true)
    if ((exclusive && !outputs.has(target)) || sources.has(target)) return true
    const physical = physicalWorkspacePath(projectRoot, target)
    try {
      // Different real paths can still refer to the same physical file.
      // Check only the declared source and proposed target, without opening either.
      const candidate = lstatSync(physical, { bigint: true, throwIfNoEntry: false })
      return [...sources].some(source => {
        const original = physicalWorkspacePath(projectRoot, source)
        if (relative(original, physical) === '') return true
        if (!candidate?.isFile() || candidate.nlink < 2n) return false
        const input = lstatSync(original, { bigint: true, throwIfNoEntry: false })
        return input?.dev === candidate.dev && input.ino === candidate.ino
      })
    } catch {
      // An inaccessible identity cannot establish separation from the source.
      return true
    }
  })
}

/** Reuse the same preservation decision for direct edits and delegation. */
export function testEditRestrictions(activeProse: readonly string[]): { prohibitsCreation: boolean; prohibitsExisting: boolean } | undefined {
  const testEdit = String.raw`(?:add|create|write|edit|change|modify|replace|rename|delete|remove|touch|update|${CORRECTION_VERBS})`
  const separator = String.raw`(?:,?\s+(?:and|or|nor)\s+|,\s*)`
  const negative = String.raw`(?:please\s+)?(?:do\s+not|don['’]t|must\s+not|never)\s+`
  const modifiers = '(?:the|any|all|our|your|this|that|existing|current|new)'
  const object = String.raw`(?:${modifiers}\s+)*${TEST_EDIT_OBJECT}`
  const bareObject = new RegExp('^' + object + '$', 'i')
  const gerund = new RegExp(String.raw`^.*\bwithout (?:editing|modifying|changing|touching|correcting|rectifying|adjusting|amending) (${object})$`, 'i')
  const scope = String.raw`(${testEdit}(?:${separator}${testEdit})*)\s+(?:to\s+)?((?:${modifiers}(?:\s+(?:and|or))?\s+)*)${TEST_EDIT_OBJECT}(?:\s+(?:and|or)\s+fixtures?)?(?:\s+(?:for|in|during)\s+(?:this|the current)\s+(?:task|repair|change|request|turn))?`
  const boundary = String.raw`(?=$|(?:,\s*|\s+)(?:(?:and|but)\s+)?(?:(?:just|only)\s+)?(?:run|execute|use)\b|,?\s+(?:and|or|nor|but)\s+(?:${negative}|${testEdit}\b))`
  const denial = new RegExp(String.raw`(?:^|\b(?:and|but|or|nor)\s+)${negative}${scope}${boundary}`, 'gi')
  const implicitDenial = new RegExp(String.raw`^,?\s+(?:or|nor)\s+${scope}${boundary}`, 'i')
  const quotedEvidence = /(`+).*?\1|"(?:\\.|[^"\\])*"|“[^”]*”|‘[^’]*’|(?<![\p{L}\p{N}])'(?:\\.|[^'\\])*'(?![\p{L}\p{N}])/gu
  const clauses = activeProse.flatMap(line => {
    // Sentence punctuation inside a closing quotation can end active prose.
    const unquoted = line.replace(quotedEvidence, span => {
      // A literal path can share its governing prohibition with later objects.
      if (/^[`"'][\w./\\-]+\.[a-z0-9_-]{1,12}[`"']$/i.test(span)) return span
      return span.match(/[.!?](?=[`"'”’]+$)/)?.[0] ?? ' '
    })
    return foregroundTaskClauses([unquoted], true, 'keep-prefix').map(clause => clause
      .replace(/,?\s+(?:and|then)\s+(?=(?:run|rerun|execute)\s+).+$/i, '')
      .replace(/^(?:no\s+(tests?(?: files?)?) (?:may|can|should)|(?:the )?(tests?(?: files?)?) (?:must|may|can|should) not) be (?:modified|changed|edited|touched)$/i, 'Do not edit $1$2')
      .replace(/^no changes? to (.+)$/i, 'Do not change $1')
      .replace(/^keep (.+) (?:unchanged|intact)$/i, 'Do not change $1')
      .replace(gerund, 'Do not change $1'))
  })
  // Reuse the object list from admission. A shared verb still governs the
  // tests when the API or scripts come first in a preservation request.
  const shared = clauses.flatMap(clause => [...protectedEditTargets(clause)]
    .filter(({ target }) => bareObject.test(target))
    .map(({ target, creationOnly }) => (creationOnly ? 'Do not add ' : 'Do not change ') + target))
  const restrictions = [...clauses, ...shared].flatMap(clause => [...clause.matchAll(denial)].flatMap(match => {
    const next = clause.slice(match.index + match[0].length).match(implicitDenial)
    return next ? [match, next] : [match]
  }))
  if (restrictions.length === 0) return undefined
  const creationOnly = new RegExp(`^(?:add|create)(?:${separator}(?:add|create))*$`, 'i')
  const existing = /\b(?:current|existing)\b/i
  const added = /\bnew\b/i
  const prohibitsCreation = restrictions.some(match => !existing.test(match[2]!) || added.test(match[2]!))
  const prohibitsExisting = restrictions.some(match => (!added.test(match[2]!) || existing.test(match[2]!)) && !creationOnly.test(match[1]!))
  return { prohibitsCreation, prohibitsExisting }
}

/** Honor explicit test preservation for conventional test paths before a direct workspace edit. */
export function taskProhibitsDirectTestEdit(
  activeProse: readonly string[], action: DirectEdit, projectRoot: string,
  writeScope: 'ordinary' | 'verification-asset' = 'ordinary',
): boolean {
  const restriction = testEditRestrictions(activeProse)
  if (!restriction) return false
  const { prohibitsCreation, prohibitsExisting } = restriction
  const isTestPath = (path: string) => isConventionallyNamedTestSource(basename(path)) ||
    /(?:^|[\\/])(?:tests?|__tests__)[\\/]|_test\.go$/i.test(path)
  const root = physicalWorkspacePath(projectRoot, projectRoot)
  return directEditTargets(action).some(target => {
    const resolved = resolveSandboxProjectPath(projectRoot, target.path, true)
    const physical = physicalWorkspacePath(projectRoot, resolved)
    if (!isTestPath(relative(projectRoot, resolved)) && !isTestPath(relative(root, physical))) return false
    // An ordinary write may replace a file. A scoped verification write
    // can only create a new asset or correct this task's unchanged creation.
    const protectsExisting = target.createOnly || (action.type === 'write_file' && writeScope === 'verification-asset')
    return (prohibitsCreation && (target.createOnly || action.type === 'write_file')) || (!protectsExisting && prohibitsExisting)
  })
}

function sameRequestedOutput(left: string, right: string, projectRoot: string, cwd = '.'): boolean {
  const workingDirectory = physicalWorkspacePath(projectRoot, resolveSandboxProjectPath(projectRoot, cwd, true))
  const mounted = workspaceMountPath(right, true)
  const resolvedLeft = physicalWorkspacePath(projectRoot, workspaceMountPath(left, true) ?? left)
  const resolvedRight = mounted === undefined ? physicalWorkspacePath(workingDirectory, right) : physicalWorkspacePath(projectRoot, mounted)
  return relative(resolvedLeft, resolvedRight) === ''
}

export function taskProhibitsRequestedOutput(activeProse: readonly string[], output: string, projectRoot: string): boolean {
  return foregroundDenialTargets(activeProse).outputs.some(target => sameRequestedOutput(target, output, projectRoot))
}

/** Recognize a declared job's prohibited destination independently of receipt eligibility. */
export function taskProhibitsDeclaredJob(
  activeProse: readonly string[], command: string, projectRoot: string, cwd = '.',
): boolean {
  const { outputs } = foregroundDenialTargets(activeProse)
  const argv = parseSingleProcessArgv(command)
  if (!argv) return false
  const clauses = foregroundTaskClauses(activeProse)
  if (clauses.some(clause => {
    const operation = oneTimeOutputRestriction(clause)
    return operation && operation.argv.every((operand, index) => argv[index] === operand) &&
      (isCredentialTargetPath(operation.path) ||
        outputs.some(path => sameRequestedOutput(path, operation.path, projectRoot, cwd)))
  })) return true
  if (outputs.length === 0 || argv.length < 3) return false
  if (!argv.slice(1).some(operand => outputs.some(path => sameRequestedOutput(path, operand, projectRoot, cwd)))) return false
  const scripts = [...new Set(clauses.flatMap(clause => DECLARED_SCRIPT.exec(clause)?.[1] ?? []))]
  return clauses.flatMap(clause => jobArgv(clause, scripts)).some(job =>
    invokesProhibitedScript(argv, [job[1]!], projectRoot, cwd, explicitNodeTestFileArgs, ([, destination]) =>
      destination !== undefined && outputs.some(path => sameRequestedOutput(path, destination, projectRoot, cwd))))
}

/** Keep live verifier selection and action dispatch under the same user constraints. */
export function taskProhibitsRequestedCommand(
  activeProse: readonly string[], command: string, projectRoot?: string | null, cwd?: string,
): boolean {
  return taskProhibitsForegroundCommand(activeProse, command, projectRoot ?? undefined, cwd) ||
    (projectRoot != null && taskProhibitsDeclaredJob(activeProse, command, projectRoot, cwd))
}

/** The executor marks only a typed hard denial with host-confirmed zero dispatch. */
export function requiredLocalExecutionDenialMarker(
  scope: ExecutionScope,
  authority: MissingLocalExecutionAuthority,
): string {
  return `${DENIAL_PREFIX}:${scope}:${authority}`
}

function authorityExplanation(authority: string): string {
  if (authority === 'no_lease') return 'The session has no execution lease.'
  if (authority === 'missing_capability') return 'The session lease does not include the required execution capability.'
  return 'The session lacks the required execution authority; the lease cause was not established.'
}

interface ExecutionLogRow {
  tool: string
  target: string
  detail?: string | undefined
  working_directory?: string | undefined
  preDispatchNoEffect?: true | undefined
  processExecuted?: boolean | undefined
  processCompleted?: boolean | undefined
  processExecutionId?: string | undefined
  exit_code?: number | undefined
  simulated?: boolean | undefined
  error?: string | undefined
}

/** Finish a blocked transformation only when the request's independent setup already settled. */
export function hasSettledLocalJobSetup(input: {
  contract: TaskContractV1
  effect: RequestedForegroundEffect
  root: string
  log: readonly (ExecutionLogRow & { effect_status?: string; mutation_paths?: readonly string[] })[]
}): boolean {
  const { contract, effect, root, log } = input
  const [, script, source, destination] = effect.argv
  if (!effect.outputPath || !script || !source || destination !== effect.outputPath ||
      contract.verifier_requirements.length > 0) return false
  const clauses = foregroundTaskClauses(inferFreshTaskAcceptance(contract.user_request).activeProse)
  const declaration = clauses[0]
  const declared = declaration && DECLARED_SCRIPT.exec(declaration)
  // Other prose remains eligible for independent work. These forms describe
  // the declared script, its output format, or an input to leave unchanged.
  if (!declaration || !declared || declared[1] !== script ||
      !DECLARED_CLI_PARAMETERS.test(declaration.slice(declared[0].length))) return false
  if (clauses.filter(clause => jobArgv(clause, [script]).some(args =>
    operationDigest(args) === operationDigest(effect.argv))).length !== 1) return false
  if (clauses.slice(1).some(clause => {
    if (LOCAL_JOB.test(clause) || INPUT_FIRST_JOB.test(clause)) {
      const suffix = /\s+and\s+leave\s+both\b.*$/i.exec(clause)?.[0]
      return (suffix !== undefined && !/^\s+and leave both the (?:script|exporter|program|CLI) and (?:the )?generated [\w -]+ in the (?:repository|project|workspace)$/i.test(suffix)) ||
        !jobArgv(clause, [script]).some(args => operationDigest(args) === operationDigest(effect.argv))
    }
    if (/^It (?:should|must) (?:read|export|convert|transform|write)\b[^;!?]+$/i.test(clause) &&
        !/\b(?:and|also|then|or)\s+(?:add|create|edit|update|write|run|check|review|verify|test|fix|repair|remove)\b/i.test(clause)) return false
    if (/^Use (?:UTF-\d+|ASCII) and (?:LF|CRLF) line endings$/i.test(clause)) return false
    if (/^Keep [\p{L}\p{N} ,_-]+ intact(?: using [\p{L}\p{N} -]+)?$/iu.test(clause)) return false
    if (/^Keep the (?:script|exporter|program|CLI) and its output in the (?:repository|project|workspace)$/i.test(clause)) return false
    if (/^Show the verification you performed$/i.test(clause)) return false
    const preserved = /^Leave\s+`?([^`\s]+)`?\s+unchanged$/i.exec(clause)?.[1]
    return preserved !== source
  })) return false
  const required = contract.acceptance.filter(item => item.required && item.id !== effect.criterionId)
  if (required.some(item => item.description !== contract.user_request ||
      !item.verification.verifier_id.startsWith('meaning:'))) return false
  const writes = log.filter(row => row.effect_status === 'confirmed_change' && !row.error)
  return writes.length > 0 && writes.every(row => row.tool === 'write_file' &&
    (row.mutation_paths?.length ?? 0) === 1 &&
    relative(resolve(root, script), resolve(root, row.mutation_paths![0]!)) === '')
}

/** Report a remaining hard denial after its batch, or at completion after independent work. */
export function requiredLocalExecutionBlock(
  log: readonly ExecutionLogRow[],
  options: { final: boolean },
): { answer: string; blockedReport: BlockedReport } | null {
  const completed = new Map<string, boolean>()
  let blocked: ExecutionLogRow | undefined
  let authority = ''
  for (const row of [...log].reverse()) {
    if ((row.tool !== 'run_command' && row.tool !== 'test_run') || !row.working_directory ||
        row.detail?.startsWith('background started ') ||
        (row.processExecutionId && row.processCompleted !== true)) continue
    const argv = parseSingleProcessArgv(row.target)
    if (!argv) continue
    const key = sha256Canonical({ argv, cwd: row.working_directory })
    if (row.processExecuted === true && row.preDispatchNoEffect !== true && row.simulated !== true &&
        !completed.has(key))
      completed.set(key, row.processCompleted === true && row.exit_code === 0 && !row.error)
    if (row.preDispatchNoEffect !== true || row.processExecuted === true || completed.get(key) === true) continue
    const marker = /^required_local_execution_denied:(standalone|mixed):(no_lease|missing_capability|unresolved)$/.exec(row.detail ?? '')
    if (!marker || (!options.final && marker[1] !== 'standalone')) continue
    blocked = row
    authority = marker[2]!
    break
  }
  if (!blocked) return null

  const target = redactSecrets(blocked.target).replace(/[\r\n\t]+/g, ' ').slice(0, 240)
  const cause = authorityExplanation(authority)
  const reason = `DENY_MISSING_AUTHORITY: ${cause}`
  const missing = `Successful settlement of required foreground command: ${target}`
  return {
    answer: `Required command denied before dispatch: \`${target}\`. ${cause} No process started for this attempt, and this denial was ineligible for approval. The requested effect remains unconfirmed.`,
    blockedReport: {
      schema_version: 1,
      status: 'BLOCKED',
      reason,
      reason_code: 'permission_denied',
      cause_class: 'harness',
      missing,
      checked: [{ action: blocked.tool, target, finding: `${reason} No process started.` }],
    },
  }
}
