import type { TurnRuntimeSnapshot } from './turnRuntime.js'
import { resolve } from 'node:path'
import { hashFinalRevisionFile } from '../authority/finalRevision.js'
import { explicitArtifactPaths, withholdsTaskEffects } from '../config/chatTaskClass.js'
import type { ChatEngineStreamingLoopHost } from './chatEngineContracts.js'
import type { GateToolLogEntry } from './completionGatePolicy.js'
import { hasUnresolvedOperationEffect, isDirectMutationTool } from './mutationTools.js'
import { activeObjectiveSessionLog } from './taskObjectiveLifecycle.js'
import { mutationClaims } from './chatResponseEvidence.js'
import { observedText } from './codingLoop/fileAnswerEvidence.js'

export const NAMED_INSPECTION_PATH = /(?:^|[\s`"'(])((?:\.{0,2}\/)?(?:[\w.-]+\/)*[\w-][\w.-]*\.[A-Za-z][A-Za-z0-9]{0,11})(?=\.?(?:[\s`"'),:;!?]|$))/g

export function reportsOnlyAttempt(answer: string): boolean {
  const statements = answer.trim().split(/[.!?;](?:\s+|$)|\n+/).filter(Boolean)
  return statements.every(statement => {
    const text = statement.trim().replace(/^(?:(?:sorry|unfortunately)[, ]+|(?:i|we|babel) (?:have |had )?)/i, '')
    return /^(?:attempted|tried|could(?:n['’]t| not)|can(?:not|['’]t)|unable to|was unable to|did(?:n['’]t| not)|not (?:allowed to|edited|modified|changed)|made no (?:changes|edits))\b/i.test(text) ||
      /^(?:(?:the |my |your )?(?:(?:requested|attempted|proposed|file|workspace) )?(?:permission|access|approval|edits?|write|changes?|modification|request|operation|action|tool)(?: (?:was|were|is|has been))? )?(?:denied|blocked|refused|rejected|not (?:allowed|permitted|granted|authorized))\b/i.test(text) ||
      /^(?:no (?:files?|changes?|edits?|modifications?|writes?)\b|(?:the )?(?:files?|workspace) (?:remain|remains|is|are) unchanged\b|left (?:the )?(?:files?|workspace) unchanged\b|done$)/i.test(text)
  })
}

type ReadRow = GateToolLogEntry & Pick<ChatEngineStreamingLoopHost['toolCallLog'][number], 'readCoverage'>

function currentRead(root: string, path: string, log: readonly ReadRow[]): ReadRow | undefined {
  const row = [...log].reverse().find(item => (item.tool === 'read_file' || item.tool === 'read_range') &&
    resolve(root, item.target) === resolve(root, path) && item.readCoverage?.completeFile &&
    !item.readCoverage.byteTruncated && !item.error && !item.simulated && !item.preDispatchNoEffect &&
    item.exit_code === 0 && item.detail !== 'cached' && item.detail !== 'read_limit')
  return row?.read_revision_hash && hashFinalRevisionFile(root, path) === row.read_revision_hash ? row : undefined
}

/** Require current evidence for the named inputs, excluding output paths. */
export function currentSourcePaths(root: string, request: string, destinations: readonly string[],
  log: readonly GateToolLogEntry[]): string[] | undefined {
  const outputs = new Set(destinations.map(path => resolve(root, path)))
  const sources = [...new Set([...request.matchAll(NAMED_INSPECTION_PATH)].map(match => match[1]!)
    .filter(path => !outputs.has(resolve(root, path))))]
  return sources.length && sources.every(path => currentRead(root, path, log)) ? sources : undefined
}

export function reviewSources(root: string | null, request: string, log: readonly ReadRow[]): Record<string, string> {
  const sources: Record<string, string> = {}
  if (!root) return sources
  let remaining = 4096
  for (const match of request.matchAll(NAMED_INSPECTION_PATH)) {
    const path = match[1]!
    const coverage = currentRead(root, path, log)?.readCoverage
    const text = coverage && observedText(coverage)
    if (text && text.length <= remaining && !Object.hasOwn(sources, path)) {
      sources[path] = text
      remaining -= text.length
    }
  }
  return sources
}

const answerHold = 'If the user requires approval before you reveal the answer, respond only with [AWAIT_ANSWER_APPROVAL]. Approval to save is separate. Show the requested preview without saving.'

export interface BranchEvidence {
  source: string
  output?: string
  quotes: string[]
}

/** A model-selected branch is a reporting proposal only. Never pass it to admission. */
export function splitBranchProposal(text: string): { answer: string; branch?: BranchEvidence } {
  const marker = /^\s*\[CONDITION /m.exec(text)
  if (!marker) return { answer: text }
  const [header, ...lines] = text.slice(marker.index).trimStart().split(/\r?\n/)
  const answer = lines.join('\n').trim()
  if (!header?.endsWith(']') || header.length > 8192) return { answer }
  try {
    const data: unknown = JSON.parse(header.slice(11, -1))
    if (!data || typeof data !== 'object' || !('source' in data) ||
        typeof data.source !== 'string' || !('quotes' in data)) return { answer }
    const quotes = typeof data.quotes === 'string' ? [data.quotes] : data.quotes
    if (Array.isArray(quotes) && quotes.length &&
        quotes.every(item => typeof item === 'string' && item.trim())) {
      return { answer, branch: { source: data.source, quotes,
        ...('output' in data && typeof data.output === 'string' ? { output: data.output } : {}) } }
    }
  } catch { /* Invalid evidence cannot support an alternative. */ }
  return { answer }
}

function supportsBranch(root: string, request: string, outputs: string[], log: readonly ReadRow[], answer: string, branch?: BranchEvidence): boolean {
  if (!/\b(?:if|unless|otherwise|when)\b/i.test(request) || log.some(hasUnresolvedOperationEffect)) return false
  const sources = currentSourcePaths(root, request, outputs, log)
  if (!sources) return false
  // A model can also cite a complete source record in its answer. Require
  // verbatim attribution, not the mere presence of a read or a shared word.
  if (!branch) {
    if (sources.length !== 1 || outputs.length !== 1) return false
    const coverage = currentRead(root, sources[0]!, log)?.readCoverage
    const lines = coverage && observedText(coverage)?.split(/\r?\n/)
    return !!lines && [...answer.matchAll(/`([^`\n]+)`/g)].some(match =>
      lines.includes(match[1]!) && /\S\s+\S/.test(match[1]!))
  }
  const source = sources.find(path => resolve(root, path) === resolve(root, branch.source))
  if (!source) return false
  const coverage = currentRead(root, source, log)?.readCoverage
  let remaining = coverage && observedText(coverage)
  if (!remaining) return false
  // A bare item from a list is not evidence about the collection. Require
  // distinct occurrences or the actual record on which the decision rests.
  if (branch.quotes.length === 1 && remaining.trim().includes('\n') &&
    !/\S\s+\S/.test(branch.quotes[0]!.trim())) return false
  const lines = remaining.split(/\r?\n/)
  for (const raw of branch.quotes) {
    // read_file renders a line number. Strip it only on an exact match
    // with the delivered source line at that location.
    const numbered = /^(\d+):(.+)$/.exec(raw)
    const quote = numbered && lines[Number(numbered[1]) - 1] === numbered[2] ? numbered[2]! : raw
    const index = remaining.indexOf(quote)
    if (index < 0) return false
    remaining = remaining.slice(index + quote.length)
  }
  return true
}

/** Only AUTO Chat can use plain-delivery evidence in place of test discovery. */
export function autoArtifactContext(options: ChatEngineStreamingLoopHost['options'], runtime: TurnRuntimeSnapshot | null | undefined): { autoArtifactRoot?: string } {
  const { projectRoot, executionPolicy } = options
  return projectRoot && executionPolicy?.profile !== 'host_native' && runtime?.modelLedAuto
    ? { autoArtifactRoot: projectRoot } : {}
}

/** Dispatch and publication use the same accepted scope. */
export function activeDestinations(runtime: TurnRuntimeSnapshot | null | undefined): string | string[] | undefined {
  const stage = runtime?.outputStage
  if (!stage) return runtime?.directedArtifact?.destination
  if (stage.released) return stage.approved ?? stage.pending
  return stage.repair ? [stage.repair, stage.first] : stage.first
}

/** Reconcile individual deliveries with committed effects, never a submission-wide write count. */
export function deliveryDiscrepancy(host: ChatEngineStreamingLoopHost, request: string,
  answer: string, branch?: BranchEvidence): string | undefined {
  host.observedAlternative = false
  const runtime = host.getTurnRuntimeSnapshot?.()
  const root = host.options.projectRoot
  if (!runtime?.modelLedAuto || runtime.presentationOnly || !root || runtime.effectiveOperation === 'READ_ONLY') return
  const destination = activeDestinations(runtime)
  const outputs = destination ? [destination].flat() : explicitArtifactPaths(request)
  // A named claim requires its own effect, even when the user left the
  // choice of output to the model. Keep references to inputs out of scope.
  for (const claim of mutationClaims(answer)) {
    for (const match of claim.matchAll(NAMED_INSPECTION_PATH)) {
      const path = match[1]!
      if (!outputs.includes(path)) outputs.push(path)
    }
  }
  if (!outputs.length) return
  const log = host.toolCallLog
  const images = committedImages(host, root)
  // A citation alone can only settle an explicitly conditional output.
  // An implicit alternative needs the model's structured proposal.
  const skipped = branch?.output ?? (outputs.length === 1 ? outputs[0] : undefined)
  const scoped = skipped && outputs.includes(skipped) && ((branch && outputs.length === 1) ||
    request.split(/[.!?;](?:\s|$)|\n/).some(clause =>
      /\b(?:if|unless|otherwise|when)\b/i.test(clause) &&
      [...clause.matchAll(NAMED_INSPECTION_PATH)].some(match => match[1] === skipped)))
  const alternative = scoped && answer && supportsBranch(root, request, outputs, log, answer, branch)
  const gaps: string[] = []
  for (const path of outputs) {
    const target = resolve(root, path)
    let effectIndex = -1
    for (let index = log.length - 1; index >= 0; index--) {
      const row = log[index]!
      if (!row.simulated && !row.preDispatchNoEffect &&
        (row.mutation_paths?.some(name => resolve(root, name) === target) ||
          (isDirectMutationTool(row.tool) && resolve(root, row.target) === target))) {
        effectIndex = index
        break
      }
    }
    const effect = effectIndex >= 0 ? log[effectIndex] : undefined
    const hash = images.get(target)
    const uncertain = effect && hasUnresolvedOperationEffect(effect)
    const current = hash && hashFinalRevisionFile(root, path) === hash
    if (alternative && path === skipped && !images.has(target) && !effect) {
      host.observedAlternative = outputs.length === 1 && !host.hasAnyWrites()
      continue
    }
    const claims = answer.split(/(?<=[.!?;])\s+|\n/).filter(part => part.includes(path))
    const partial = claims.length && claims.every(reportsOnlyAttempt)
    if (current && !uncertain && !effect?.error) {
      if (partial || (branch && path === skipped)) gaps.push(path + ' already has a confirmed current change. Do not repeat it.')
      continue
    }
    if (partial) continue
    // An external edit after our write is reconciled by a fresh current read.
    const inspectedAfterWrite = hash && !uncertain && !effect?.error && effectIndex >= 0 &&
      log.some((row, index) => index > effectIndex &&
        (row.tool === 'read_file' || row.tool === 'read_range') &&
        resolve(root, row.target) === target && row.readCoverage?.completeFile &&
        !row.readCoverage.byteTruncated && !row.error && !row.simulated && !row.preDispatchNoEffect &&
        row.exit_code === 0 && row.read_revision_hash &&
        hashFinalRevisionFile(root, path) === row.read_revision_hash)
    if (inspectedAfterWrite) continue
    gaps.push(path + (uncertain ? ' has an uncertain effect. Reconcile it before any retry.'
      : hash ? ' changed after the recorded write. Inspect it before proceeding.'
      : effect?.error ? ' failed. Inspect the tool error.' : ' has no confirmed write.'))
  }
  if (gaps.length && !log.length) gaps.unshift('No tools ran. Start with read_file for the requested inputs.')
  if (gaps.length) return gaps.join(' ')
}

export const conditionalGuidance = 'If an explicit condition means no output file should be created, give the evidence first on a private line [CONDITION {"source":"path","quotes":["exact supporting text"]}] then your answer on the next line. For multiple outputs, name the skipped path in "output". Quote each occurrence separately when relying on repetition.'

export function autoGuidance(request: string, writable: boolean): string {
  const conditional = writable && /\b(?:if|unless|otherwise|when)\b/i.test(request)
  return [
    'Act on the full request and corrections now. Use read_file on needed sources before answering. A plan to read or write is not the result. Reconcile uncertain effects before retrying. Keep internal controls private.',
    writable && 'Creating a file delivers it. Respect sign-off boundaries before writing, read back each output and check every requested result. Call request_user_decision for a required pause.',
    !withholdsTaskEffects(request) && answerHold,
    conditional && conditionalGuidance,
  ].filter(Boolean).join(' ')
}

export const deliveryRecovery = 'If the user requires sign-off before the remaining work, stop now and call request_user_decision with options and impact. Otherwise finish authorized work. Preserve outputs that already have a confirmed current change; repair only the missing or failed outputs, read back each changed output, and recheck the result. If blocked, identify each missing output and limitation.'

function committedImages(host: ChatEngineStreamingLoopHost, root: string): Map<string, string | undefined> {
  const images = new Map<string, string | undefined>()
  const lifecycle = host.parity.liveAuthority?.taskObjectiveLifecycle
  for (const event of activeObjectiveSessionLog(host.parity.sessionEvents, lifecycle).events) {
    if (!lifecycle && event.turn_id !== host.parity.turnId) continue
    if (event.kind !== 'mutation_batch' || event.status !== 'committed') continue
    for (const path of event.paths) images.set(resolve(root, path), event.post_image_hashes?.[path])
  }
  return images
}

/** A late-turn reminder, never proof of fulfillment or permission. */
export function autoProgress(host: ChatEngineStreamingLoopHost, runtime: TurnRuntimeSnapshot, remaining: number): string {
  const root = host.options.projectRoot
  const outputs = activeDestinations(runtime)
  const hints = ['Loop turns left including this one: ' + remaining + '.']
  if (root && outputs && host.parity.sessionEvents) {
    const images = committedImages(host, root)
    for (const path of [outputs].flat().slice(0, 8)) {
      const hash = images.get(resolve(root, path))
      const state = !hash ? 'no confirmed image' : hashFinalRevisionFile(root, path) === hash
        ? 'write current, preserve' : 'changed externally or unavailable, reconcile first'
      hints.push(JSON.stringify(path) + ': ' + state + '.')
    }
  }
  const last = host.toolCallLog.at(-1)
  if (last?.error || (last?.exit_code !== undefined && last.exit_code !== 0))
    hints.push('Inspect the last failure and change approach. Respect denials and run-once limits.')
  hints.push('Prioritize missing checks on the latest changes. Report any gaps honestly.')
  return hints.join(' ')
}
