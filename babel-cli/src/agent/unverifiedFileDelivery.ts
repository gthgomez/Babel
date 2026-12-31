import { createHash } from 'node:crypto'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { GateToolLogEntry, CompletionVerificationContext } from './completionGatePolicy.js'
import { analyzeTaskShape, directedWorkspaceScope, explicitArtifactPaths, type ChatTaskClass } from '../config/chatTaskClass.js'
import { isAuthoritativeVerifierCommand } from './completionGatePolicy.js'
import type { ChatEngineStreamingLoopHost } from './chatEngineContracts.js'
import { discoverProjectTestCommands } from './projectTestDiscovery.js'
import type { TurnRuntimeSnapshot } from './turnRuntime.js'
import { selectReadWindow } from './codingLoop/readWindow.js'
import { hashFinalRevisionFile } from '../authority/finalRevision.js'
import { hasRequestedLocalExecution, REQUESTED_LOCAL_EXECUTION_KIND } from './requestedLocalExecution.js'
import { splitChains, tokenize } from '../authority/commandDecoder.js'
import { hasUnresolvedOperationEffect } from './mutationTools.js'

function isVersionProbe(command: string): boolean {
  const commands = splitChains(command)
  if (commands.length !== 1) return false
  const args = tokenize(commands[0]!)
  return args.some(arg => arg === '--version' || arg === '-V')
}

// Conservative recovery eligibility only. Neither a file suffix nor wording
// can create a verification requirement, authorize a process or certify work.
const artifactTypes = new Set(['.txt', '.md', '.markdown', '.rst', '.adoc', '.csv', '.tsv', '.jsonl', '.ndjson'])
const checkRequest = /\b(?:tests?|testing|checks?|verif(?:y|ication)|validat(?:e|ion)|build|compile|lint|type[- ]?check|execute)\b/i

// Require one named deliverable. Remove just that directive and use the
// ordinary intent parser to veto further mutations. Inspect the full text,
// since a test prohibition can hide unrelated work from verifier parsing.
function singleFileRequest(prose: string, root: string, images: ReadonlyMap<string, string>): boolean {
  if (images.size !== 1 || checkRequest.test(prose) || /\b(?:also|then|additionally|debug|launch|invoke|linter|deploy|publish)\b/i.test(prose)) return false
  // Distinguish imperative "run" from a noun such as "the run history".
  if (/(?:^|[.;!?:,\n]|\b(?:and|by|please|first|next|must|should|you|before|after|to))\s*\brun(?:ning)?\b/i.test(prose)) return false
  const directive = /\b(?:create|write|make|update|edit|save|produce|generate|give me)\s+(?:(?:a|an|the)\s+)?([`"']?)([\w/-]+\.[\w-]+)\1(?=$|\s|[.,;:!?](?=\s|$))/i.exec(prose)
  if (!directive?.[2] || !images.has(resolve(root, directive[2]))) return false
  const rest = prose.replace(directive[0], ' ')
  if (analyzeTaskShape(rest).operation !== 'READ_ONLY') return false
  // Even a second target with no verb (e.g. "and index.md") is ambiguous.
  // Allow an explicit input after "from" or "using".
  for (const file of rest.matchAll(/[\w/-]+\.[a-z][\w-]*\b/gi)) {
    if (!artifactTypes.has(extname(file[0]).toLowerCase()) ||
        !/\b(?:from|using)\s+[`"']?$/i.test(rest.slice(0, file.index))) return false
  }
  return true
}

// Only shorten a repeated, non-certifying recovery. Require the complete
// named batch, with no pending decisions, extra edits or command requests.
function completeBatch(runtime: TurnRuntimeSnapshot, root: string, images: ReadonlyMap<string, string>): boolean {
  if ([...images.keys()].some(path => !artifactTypes.has(extname(path).toLowerCase()))) return false
  if (!runtime.modelLedAuto || runtime.outputStage || images.size < 2 || checkRequest.test(runtime.taskText) ||
      /\b(?:also|then|additionally|debug|launch|invoke|run|deploy|publish|repair|fix|if|unless|hold|approve)\b/i.test(runtime.taskText)) return false
  const directed = directedWorkspaceScope(runtime.taskText, () => true)?.destination
  const outputs = new Set([...explicitArtifactPaths(runtime.taskText), ...[directed ?? []].flat()].map(path => resolve(root, path)))
  return outputs.size === images.size && [...outputs].every(path => images.has(path))
}

const inspections = new Set(['read_file', 'read_range', 'grep', 'glob', 'list_dir', 'search'])
const edits = new Set(['write_file', 'str_replace', 'apply_patch'])

/** One chance to check the work independently within the original task. */
export const FILE_CHECK_FEEDBACK = [
  'COMPLETION_GATE_REJECTED: verifier_missing. No authoritative verifier execution is recorded and no project test command was identified.',
  'Read back any changed files you have not inspected since the last edit. Compare the output independently with the inputs and requirements.',
  'Do not invent a test or change files solely to satisfy the gate. Report what you checked and what remains unverified.',
].join(' ')

function onlyFileActions(log: readonly GateToolLogEntry[]): boolean {
  return log.some(row => edits.has(row.tool)) && log.every(row =>
    !row.error && row.exit_code === 0 && !row.simulated && !row.preDispatchNoEffect &&
    !row.processExecuted && !row.verifierExecuted &&
    (edits.has(row.tool) ? row.effect_status === 'confirmed_change' && row.mutation_paths?.length &&
      row.mutation_paths.every(path => artifactTypes.has(extname(path).toLowerCase())) :
      inspections.has(row.tool) && (!row.effect_status || row.effect_status === 'not_applicable')))
}

/** Limit early delivery to fresh, file-only tasks. Check the durable
 * attempts too, including proposals denied or interrupted before a tool result. */
export function fileRecoveryPostImages(
  host: ChatEngineStreamingLoopHost, runtime: TurnRuntimeSnapshot,
): ReadonlyMap<string, string> | null {
  const root = host.options.projectRoot
  const contract = host.parity.liveAuthority?.taskContract
  const { turnId, sessionEvents } = host.parity
  if (!root || !turnId || !contract?.frozen || contract.user_request !== runtime.taskText ||
      runtime.effectiveOperation !== 'MUTATING' || runtime.presentationOnly || runtime.continuedTask ||
      runtime.objectiveContinuation || runtime.amendments?.length || host.options.resumeExisting || host.options.retainedHistory) return null
  if (host.gatePolicy !== 'required' || !['default', 'general_swe'].includes(host.taskClass) ||
      host.discoveredTestCommands.length || host.options.requiredVerifierCommands?.length || contract.verifier_requirements.length ||
      hasRequestedLocalExecution(contract.provenance.records) ||
      contract.acceptance.some(item => item.required && item.verification.kind === REQUESTED_LOCAL_EXECUTION_KIND)) return null
  if (host.verifierTampered || host.verifierInputsUnfrozen || host.workingState.failedVerifierHistory?.length ||
      host.workingState.failedVerifierHistoryOverflow || host.parity.sessionPersistenceBoundaryFailed ||
      host._cancelled || host.abortController.signal.aborted || host.runControl?.stop()) return null

  if (!onlyFileActions(host.toolCallLog) || discoverProjectTestCommands(root, { includeUnittestHints: true }).length) return null

  const writes = host.toolCallLog.filter(row => edits.has(row.tool))
  const images = new Map<string, string>()
  let index = 0
  for (const event of sessionEvents.events) {
    if (event.turn_id !== turnId) continue
    if (event.kind === 'verifier_attempt' || event.kind === 'tool_failed' ||
        ('tool_name' in event && !edits.has(event.tool_name) && !inspections.has(event.tool_name))) return null
    // Cached reads have a cancelled dispatch but no new readback bytes.
    if (event.kind === 'tool_cancelled' && !(event.tool_name === 'read_file' &&
        host.toolCallLog.some(row => row.toolCallId === event.tool_call_id && row.tool === 'read_file' &&
          row.detail === 'cached' && row.exit_code === 0 && !row.error && row.stdout === undefined))) return null
    if (event.kind !== 'mutation_batch') continue
    const paths = writes[index++]?.mutation_paths
    if (event.status !== 'committed' || !paths || paths.length !== event.paths.length) return null
    for (const path of paths) {
      const hash = event.post_image_hashes?.[path]
      if (!event.paths.includes(path) || !hash) return null
      images.set(resolve(root, path), hash)
    }
  }
  if (index !== writes.length) return null
  return singleFileRequest(runtime.taskText, root, images) || completeBatch(runtime, root, images) ? images : null
}

/** Retained file delivery only: these observations never certify task fulfillment. */
export function unverifiedFileDeliveryPaths(input: {
  projectRoot: string
  taskClass: ChatTaskClass
  verification: CompletionVerificationContext
  shellUnavailable: boolean
  /** True only after the required-verifier recovery policy has exhausted its retries. */
  allowAfterExhaustion?: boolean
  /** Host-committed post-images for a second answer after a file-only gap. */
  retryPostImages?: ReadonlyMap<string, string> | null
  verifierEvidencePresent: boolean
  verifierTampered: boolean
  toolCallLog: readonly (GateToolLogEntry & { stdout?: string })[]
}): string[] | null {
  if (!['default', 'general_swe'].includes(input.taskClass) ||
      (!input.shellUnavailable && !input.retryPostImages && input.allowAfterExhaustion !== true) || input.verifierTampered ||
      (input.verifierEvidencePresent && input.allowAfterExhaustion !== true) || input.verification.resolvedPolicy !== 'required' ||
      input.verification.mandatoryVerifierContract) return null
  if (input.retryPostImages && (input.verifierEvidencePresent || input.verification.requiredVerifierCommands.length ||
      input.verification.requiredVerifiers.length || !onlyFileActions(input.toolCallLog))) return null
  const normalize = (path: string): string | null => {
    if (!path.trim()) return null
    const rel = relative(resolve(input.projectRoot), resolve(input.projectRoot, path))
    return !rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`) ? null : rel
  }
  const mutations = new Map<string, number>()
  for (const [index, entry] of input.toolCallLog.entries()) {
    if (entry.effect_status === 'indeterminate') return null
    if (entry.effect_status !== 'confirmed_change') continue
    if (!edits.has(entry.tool) || entry.error || entry.exit_code !== 0 ||
        !entry.mutation_paths?.length) return null
    for (const path of entry.mutation_paths) {
      const normalized = normalize(path)
      if (!normalized) return null
      mutations.set(normalized, index)
    }
  }
  if (!mutations.size) return null
  for (const [path, index] of mutations) {
    const read = input.toolCallLog.slice(index + 1).find(entry =>
      (input.retryPostImages ? entry.tool === 'read_file' && entry.stdout !== undefined :
        entry.tool === 'read_file' || entry.tool === 'read_range') &&
      !entry.error && entry.exit_code === 0 && normalize(entry.target) === path)
    if (!read) return null
    // The source hash alone can accompany a cached read or a clipped window.
    if (input.retryPostImages && (!read.read_revision_hash || read.stdout === undefined ||
        input.retryPostImages.get(resolve(input.projectRoot, path)) !== read.read_revision_hash ||
        selectReadWindow(read.stdout, { kind: 'full' }).truncated ||
        createHash('sha256').update(read.stdout).digest('hex') !== read.read_revision_hash ||
        read.read_revision_hash !== hashFinalRevisionFile(input.projectRoot, path))) return null
  }
  return [...mutations.keys()].sort()
}

/** Confirm that each settled direct edit has current, subsequently observed bytes. */
export function hasCurrentFileDelivery(root: string | null, log: ChatEngineStreamingLoopHost['toolCallLog'], required: readonly string[]): boolean {
  if (!root || log.some(hasUnresolvedOperationEffect)) return false
  const images = new Map<string, string | undefined>()
  const completed = new Set<string>()
  for (const row of log) {
    if (row.effect_status === 'confirmed_change') {
      if (!edits.has(row.tool) || row.error || !row.mutation_paths?.length) return false
      completed.clear()
      for (const path of row.mutation_paths) images.set(resolve(root, path), undefined)
    }
    if ((row.tool === 'test_run' || row.tool === 'run_command') && row.target &&
        !row.preDispatchNoEffect && !row.simulated && row.processExecuted) {
      if (!row.processCompleted || row.exit_code !== 0 || row.error || row.effect_status !== 'confirmed_no_change') return false
      completed.add(row.target)
    }
    if (row.tool === 'read_file' && row.readCoverage?.completeFile && !row.readCoverage.byteTruncated &&
        !row.error && !row.simulated && row.detail !== 'cached' && row.detail !== 'read_limit' &&
        !row.preDispatchNoEffect && row.exit_code === 0 && row.read_revision_hash && row.target && images.has(resolve(root, row.target))) {
      images.set(resolve(root, row.target), row.read_revision_hash)
    }
  }
  return images.size > 0 && required.every(command => completed.has(command)) && [...images].every(([path, hash]) => !!hash && hashFinalRevisionFile(root, path) === hash)
}

/** Explain verification state from host execution records without echoing command output. */
export function describeUnverifiedVerifierStatus(toolCallLog: readonly GateToolLogEntry[]): string {
  const commands = toolCallLog.filter(entry =>
    (entry.tool === 'run_command' || entry.tool === 'test_run') && typeof entry.target === 'string')
  const attempts = commands.filter(entry =>
    (entry.tool === 'run_command' || entry.tool === 'test_run') && isAuthoritativeVerifierCommand(entry.target))
  const executed = attempts.filter(entry => entry.verifierExecuted === true && entry.preDispatchNoEffect !== true)
  const denied = commands.filter(entry => entry.preDispatchNoEffect === true)
  const last = executed.at(-1)
  const probes = commands.filter(entry => entry.preDispatchNoEffect !== true &&
    entry.exit_code !== undefined && isVersionProbe(entry.target ?? ''))
  const facts: string[] = []
  if (denied.length > 0) facts.push('A command was denied before dispatch; it did not run and provides no test result.')
  if (last) {
    facts.push(last.exit_code === 0
      ? 'The latest authoritative verifier invocation exited with status 0; this result alone does not establish that all task-acceptance requirements are satisfied.'
      : last.exit_code !== undefined
        ? `The latest authoritative verifier invocation returned exit status ${last.exit_code}; no passing current verifier result was accepted.`
      : 'An authoritative verifier invocation was recorded, but no current passing verifier result was accepted.')
  }
  const lastProbe = probes.at(-1)
  if (lastProbe) facts.push(`A version/availability probe returned exit status ${lastProbe.exit_code}; it was not a test.`)
  if (!last) {
    const diagnostic = commands.reverse().find(entry =>
      entry.processExecuted === true && entry.processCompleted === true && entry.simulated !== true &&
      entry.preDispatchNoEffect !== true && entry.exit_code !== undefined && !isVersionProbe(entry.target))
    if (diagnostic) facts.push(`The latest completed command returned exit status ${diagnostic.exit_code}. Its execution is diagnostic evidence.`)
    facts.push('No authoritative verifier execution is recorded. Task fulfillment is not certified.')
  }
  return facts.join(' ')
}
