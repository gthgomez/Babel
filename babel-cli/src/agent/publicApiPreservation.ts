/**
 * Public API preservation constraints.
 *
 * "Do not change public APIs" is a preservation obligation, not a read-only
 * task and not just a classification hint. Admission freezes a digest of the
 * project's exported surface in contract provenance; completion recomputes it
 * and refuses certification when an export on a frozen file changed. The freeze
 * compares export NAMES only; declaration signatures and bodies are not
 * compared. Deletions, renames and (strictly) additions to a frozen file are
 * violations. New files and files without exports at admission are not observed.
 * The scan is capped at 800 files (max 2 MB each) using a deterministic bounded
 * DFS that skips `node_modules`, `.git`, `dist`, `build`, `coverage`, `runs`,
 * `artifacts`, `runtime`, `vendor` and dot directories, then sorts paths.
 */
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, posix } from 'node:path'
import { sha256Canonical } from '../acceptance/canonical.js'
import type { TaskContractProvenanceRecord } from './taskContract.js'
import { stripJsComments } from './verifierBehaviorEvidence.js'
import { scopedEditProhibitions, stripFencedCodeBodies, stripQuotedTaskEvidence } from '../config/chatTaskClass.js'
import { API_SURFACE_OBJECT } from '../config/api-surface.js'

export const PUBLIC_API_FREEZE_REF_PREFIX = 'babel:public-api-freeze:v1:'
export const PUBLIC_API_FREEZE_REF_PREFIX_V2 = 'babel:public-api-freeze:v2:'
export const PUBLIC_API_PRESERVATION_STRATEGY =
  'public API preservation constraint (enforced by the frozen export surface at completion)'

/**
 * `exact` forbids any surface change; `compatible` permits additive exports
 * while still refusing removals, renames and signature-visible rewrites of the
 * frozen list entries. Omission defaults to `exact` (fail closed).
 */
export type PublicApiPreservationMode = 'exact' | 'compatible'
const SOURCE_EXTENSION = /\.(?:[cm]?[jt]sx?)$/i
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'coverage', 'runs', 'artifacts',
  'runtime', 'vendor', '.next', '.turbo', '.cache',
])
const MAX_FILES = 800
const MAX_FILE_BYTES = 2_000_000

export interface PublicApiSurface {
  files: Record<string, string[]>
  digest: string
}

export function exportNames(content: string): string[] {
  const code = stripJsComments(content)
  const names = new Set<string>()
  const declaration =
    /^\s*export\s+(?:declare\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum|namespace)\s+([A-Za-z_$][\w$]*)/gm
  for (const match of code.matchAll(declaration)) names.add(`name:${match[1]!}`)
  if (/^\s*export\s+default\b/m.test(code)) names.add('default')
  for (const match of code.matchAll(/^\s*export\s*\{([^}]*)\}/gm)) {
    names.add(`list:${match[1]!.replace(/\s+/g, ' ').trim()}`)
  }
  for (const match of code.matchAll(/^\s*(?:module\.exports|exports)\.([A-Za-z_$][\w$]*)\s*=/gm)) {
    names.add(`cjs:${match[1]!}`)
  }
  for (const match of code.matchAll(/^\s*module\.exports\s*=\s*\{([\s\S]{0,4000}?)\}/gm)) {
    names.add(`cjs-object:${match[1]!.replace(/\s+/g, ' ').trim()}`)
  }
  return [...names].sort()
}

/** Deterministic exported-surface snapshot for a project tree. */
export function computePublicApiSurface(projectRoot: string): PublicApiSurface | null {
  let root: string
  try { root = realpathSync.native(projectRoot) } catch { return null }
  const files: Record<string, string[]> = {}
  const pending: string[] = ['']
  let scanned = 0
  while (pending.length > 0 && scanned < MAX_FILES) {
    const relative = pending.pop()!
    const absolute = relative ? join(root, relative) : root
    let entries
    try { entries = readdirSync(absolute, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (scanned >= MAX_FILES) break
      const child = relative ? `${relative}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) pending.push(child)
        continue
      }
      if (!entry.isFile() || !SOURCE_EXTENSION.test(entry.name)) continue
      const path = join(root, child)
      let size = 0
      try { size = statSync(path).size } catch { continue }
      if (size > MAX_FILE_BYTES) continue
      let content: string
      try { content = readFileSync(path, 'utf8') } catch { continue }
      scanned += 1
      const names = exportNames(content)
      if (names.length > 0) files[child.replace(/\\/g, '/')] = names
    }
  }
  const ordered = Object.fromEntries(Object.entries(files).sort(([left], [right]) => left.localeCompare(right)))
  return { files: ordered, digest: sha256Canonical(ordered) }
}

/**
 * A user-stated preservation clause about the public surface. Both denial and
 * "keep ... unchanged" forms count; unrelated ordinary wording does not.
 */
export function hasPublicApiPreservationClause(rawTaskText: string): boolean {
  const prose = stripQuotedTaskEvidence(stripFencedCodeBodies(rawTaskText))
  return hasSharedSurfaceClause(prose) || EXACT_PRESERVATION.test(prose) || COMPATIBLE_PRESERVATION.test(prose)
}

// Use the same bounded clause grammar for detection, criterion splitting
// and freeze mode. Never consume an intervening behavior to reach "API".
const SURFACE = String.raw`(?:(?:the|any|its|this|our|your)\s+)?${API_SURFACE_OBJECT}`
const NEGATION = String.raw`(?:do\s+not|don['’]?t|never|must\s+not|should\s+not)`
const KEEP = String.raw`(?:keep|preserve|maintain|leave)`
const INVARIANT = String.raw`(?:${KEEP}\s+${SURFACE}\s+|${SURFACE}\s+(?:must|should)\s+(?:be|remain|stay)\s+)`
const NO_CHANGE = String.raw`(?:no|without(?:\s+(?:making\s+)?any)?)`

function clausePattern(...forms: string[]): RegExp {
  // Without the object boundary, "preserve the API key" would be downgraded
  // from a mandatory behavior to an export-name invariant.
  return new RegExp(String.raw`\b(?:${forms.join('|')})(?=[ \t]*(?:$|[\r\n.,;:!?]|\b(?:and|or|but|then|while|yet)\b))`, 'i')
}

const EXACT_PRESERVATION = clausePattern(
  String.raw`${NEGATION}\s+(?:change|modify|edit|alter|touch|remove|rename)\s+${SURFACE}`,
  String.raw`without\s+(?:changing|modifying|editing|altering|touching|removing|renaming)\s+${SURFACE}`,
  String.raw`${INVARIANT}(?:unchanged|stable|intact|untouched)`,
  String.raw`(?:preserve|maintain|keep)\s+${SURFACE}`,
  String.raw`${NO_CHANGE}\s+(?:${SURFACE}\s+changes?|(?:changes?|edits?|modifications?)\s+to\s+${SURFACE})`,
)
const COMPATIBLE_PRESERVATION = clausePattern(
  String.raw`${NEGATION}\s+break\s+${SURFACE}`,
  String.raw`without\s+breaking\s+${SURFACE}`,
  String.raw`${INVARIANT}(?:backwards?[-\s]?)?compatible`,
  String.raw`${NO_CHANGE}\s+${SURFACE}\s+breaks?`,
)

// With one verb governing multiple protected objects, freeze the API but
// keep the complete clause mandatory. Removing the verb would orphan the
// other objects and could turn a prohibition into a positive requirement.
const SHARED_SURFACE = new RegExp(
  String.raw`(?:^|,\s*|\b(?:and|or|nor)\s+)${SURFACE}(?=$|,|\s+(?:and|or|nor)\b)`, 'i',
)

function hasSharedSurfaceClause(prose: string): boolean {
  for (const { object } of scopedEditProhibitions(prose)) {
    if (/(?:,|\b(?:and|or|nor)\b)/i.test(object) && SHARED_SURFACE.test(object)) return true
  }
  return false
}

/** True when this text is itself a public-surface preservation constraint. */
export function isPublicApiPreservationStatement(taskText: string): boolean {
  return preservationMatch(taskText) !== null
}

function preservationMatch(sentence: string): { start: number; end: number } | null {
  const prose = stripQuotedTaskEvidence(sentence, true)
  if (hasSharedSurfaceClause(prose)) return null
  for (const pattern of [EXACT_PRESERVATION, COMPATIBLE_PRESERVATION]) {
    const match = pattern.exec(prose)
    if (match) return { start: match.index, end: match.index + match[0].length }
  }
  return null
}

/** Exact clauses take precedence over compatibility, including on mixed tasks. */
export function publicApiPreservationMode(rawTaskText: string): PublicApiPreservationMode {
  const text = stripQuotedTaskEvidence(stripFencedCodeBodies(rawTaskText))
  if (EXACT_PRESERVATION.test(text) || hasSharedSurfaceClause(text)) return 'exact'
  return COMPATIBLE_PRESERVATION.test(text) ? 'compatible' : 'exact'
}

/** Exports the task explicitly asks to add; only these may extend an exact surface. */
export function requestedExportNames(rawTaskText: string): string[] {
  const text = stripFencedCodeBodies(rawTaskText)
  const names = new Set<string>()
  for (const pattern of [
    /\badd\s+(?:an|a|the)?\s*export\s+(?:named\s+|called\s+)?[`"']?([A-Za-z_$][\w$]*)[`"']?/gi,
    /\badd\s+(?:(?:an|a|the)\s+)?[`"']?([A-Za-z_$][\w$]*)[`"']?\s+export\b/gi,
    /\bexport\s+[`"']([A-Za-z_$][\w$]*)[`"']/gi,
  ]) {
    for (const match of text.matchAll(pattern)) {
      const name = match[1]!
      if (!/^(?:a|an|the|new|export|exports|for|to|of|in|with|on|by|from|as|at|and|or)$/i.test(name)) names.add(name)
    }
  }
  return [...names].sort()
}

/**
 * Split a criterion that states a behavior and one or more preservation
 * clauses. The behavioral remainder stays mandatory; each preservation clause
 * becomes a non-required invariant. Only the clause boundary is normalized, so
 * punctuation inside the user's goal survives.
 */
export interface PublicApiPreservationSplit {
  behaviors: string[]
  preservations: string[]
}

const COORDINATOR = String.raw`(?:and|but|while|yet|also|then)`

/** Remove clause-boundary separators without rewriting the goal's own text. */
function trimBeforeClause(value: string): string {
  const cleaned = value
    .replace(/[\s,;:]+$/, '')
    .replace(new RegExp(String.raw`\b${COORDINATOR}\s*$`, 'i'), '')
    .replace(/[\s,;:]+$/, '')
    .replace(/^(?:please|kindly)\s+/i, '')
    .trim()
  return /^(?:please|kindly|and|but|while|yet|also|then)?$/i.test(cleaned) ? '' : cleaned
}

function trimAfterClause(value: string): string {
  const cleaned = value
    .replace(/^[\s.;:!?]+/, '')
    .replace(new RegExp(String.raw`^(?:${COORDINATOR}|please|kindly)\b\s*`, 'i'), '')
    .trim()
  // A bare state word left behind by a greedy clause match belongs to the
  // clause; a sentence that starts with one is still a real requirement.
  return /^(?:unchanged|stable|intact|compatible)[.!?]?$/i.test(cleaned) ? '' : cleaned
}

function clauseText(sentence: string, match: { start: number; end: number }): string {
  const after = sentence.slice(match.end)
  const terminal = /^\s*[.!?]\s*$/.test(after) ? after.trim() : ''
  return `${sentence.slice(match.start, match.end).trim()}${terminal}`
}

const CLAUSE_STARTER = String.raw`(?:please\s+)?(?:${NEGATION}|${KEEP}|without|no\s+(?:${SURFACE}|changes?\s+to))`
const CLAUSE_SEPARATOR = new RegExp(
  String.raw`\s*(?:(?:[,;]\s*)?(?:and|but)\b\s+|[,;]\s+)(?=${CLAUSE_STARTER})`,
  'gi',
)

/** Split one sentence at boundaries that introduce another preservation clause. */
function clauseSegments(sentence: string): string[] {
  const segments: string[] = []
  let start = 0
  for (const match of sentence.matchAll(CLAUSE_SEPARATOR)) {
    const text = sentence.slice(start, match.index!).trim()
    if (text) segments.push(text)
    start = match.index! + match[0].length
  }
  const tail = sentence.slice(start).trim()
  if (tail) segments.push(tail)
  return segments.length > 0 ? segments : [sentence]
}

export function splitPublicApiPreservationStatement(
  taskText: string,
): PublicApiPreservationSplit | null {
  const sentences = taskText
    .split(/(?<=[.!?])\s+/)
    .map(sentence => sentence.trim())
    .filter(sentence => sentence.length > 0)
  const behaviors: string[] = []
  const preservations: string[] = []
  for (const sentence of sentences) {
    for (const clause of clauseSegments(sentence)) {
      const match = preservationMatch(clause)
      if (!match) {
        const text = trimBeforeClause(trimAfterClause(clause))
        if (text.length > 0) behaviors.push(text)
        continue
      }
      const before = trimBeforeClause(clause.slice(0, match.start))
      const after = trimAfterClause(clause.slice(match.end))
      if (before.length > 0) behaviors.push(before)
      if (after.length > 0) behaviors.push(after)
      preservations.push(clauseText(clause, match))
    }
  }
  if (preservations.length === 0) return null
  return {
    behaviors: behaviors
      .map(value => value.replace(/\s+/g, ' ').trim())
      .filter(value => value.length > 0 && /[A-Za-z0-9]/.test(value)),
    preservations,
  }
}

export function publicApiFreezeRef(
  surface: PublicApiSurface,
  options: { mode?: PublicApiPreservationMode } = {},
): string {
  const payload = Buffer.from(JSON.stringify({
    mode: options.mode ?? 'exact',
    files: surface.files,
  }), 'utf8').toString('base64url')
  return `${PUBLIC_API_FREEZE_REF_PREFIX_V2}${surface.digest}:${payload}`
}

interface FrozenPublicApi {
  digest: string | null
  paths: string[]
  mode: PublicApiPreservationMode
  files: Record<string, string[]> | null
  corrupt?: boolean
}

function unreadableFreeze(): FrozenPublicApi {
  return { digest: null, paths: [], mode: 'exact', files: null, corrupt: true }
}

/** Read the frozen surface recorded in contract provenance (for owned witnesses). */
export function frozenPublicApiSurfaceForWitness(
  records: readonly TaskContractProvenanceRecord[],
): { digest: string | null; paths: string[]; mode: PublicApiPreservationMode; files: Record<string, string[]> | null; corrupt?: boolean } | null {
  return frozenPublicApiSurface(records)
}

function frozenPublicApiSurface(records: readonly TaskContractProvenanceRecord[]): FrozenPublicApi | null {
  const v2 = records.find(item => item.ref.startsWith(PUBLIC_API_FREEZE_REF_PREFIX_V2))
  if (v2) {
    const payload = v2.ref.slice(PUBLIC_API_FREEZE_REF_PREFIX_V2.length)
    const separator = payload.indexOf(':')
    if (separator <= 0) return unreadableFreeze()
    try {
      const decoded: unknown = JSON.parse(Buffer.from(payload.slice(separator + 1), 'base64url').toString('utf8'))
      if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) return unreadableFreeze()
      const record = decoded as { mode?: unknown; files?: unknown }
      if (record.mode !== 'exact' && record.mode !== 'compatible') return unreadableFreeze()
      if (record.files === null || typeof record.files !== 'object' || Array.isArray(record.files)) return unreadableFreeze()
      const files: Record<string, string[]> = {}
      for (const [path, names] of Object.entries(record.files as Record<string, unknown>)) {
        if (!Array.isArray(names) || !names.every(name => typeof name === 'string')) return unreadableFreeze()
        files[path] = [...names]
      }
      return { digest: payload.slice(0, separator), paths: Object.keys(files), mode: record.mode, files }
    } catch {
      return unreadableFreeze()
    }
  }
  const record = records.find(item => item.ref.startsWith(PUBLIC_API_FREEZE_REF_PREFIX))
  if (!record) return null
  const payload = record.ref.slice(PUBLIC_API_FREEZE_REF_PREFIX.length)
  const separator = payload.indexOf(':')
  if (separator <= 0) return unreadableFreeze()
  try {
    const paths = JSON.parse(Buffer.from(payload.slice(separator + 1), 'base64url').toString('utf8'))
    if (!Array.isArray(paths) || !paths.every(path => typeof path === 'string')) return unreadableFreeze()
    return { digest: payload.slice(0, separator), paths, mode: 'exact', files: null }
  } catch {
    return unreadableFreeze()
  }
}

export function listMembers(entry: string): string[] | null {
  if (entry.startsWith('list:')) {
    return entry.slice('list:'.length)
      .replace(/^\{|\}$/g, '')
      .split(',')
      .map(member => member.trim())
      .filter(member => member.length > 0)
  }
  if (entry.startsWith('cjs-object:')) {
    return entry.slice('cjs-object:'.length)
      .split(',')
      .map(member => member.split(':')[0]?.trim() ?? '')
      .filter(member => member.length > 0)
  }
  return null
}

export function exportedName(entry: string): string | null {
  if (entry.startsWith('name:')) return entry.slice('name:'.length)
  if (entry.startsWith('cjs:')) return entry.slice('cjs:'.length)
  return null
}

/** Compare frozen names with current names under the recorded mode. */
function surfaceViolation(
  frozenNames: readonly string[],
  currentNames: readonly string[],
  mode: PublicApiPreservationMode,
  requested: ReadonlySet<string>,
): string | null {
  const current = new Set(currentNames)
  const frozen = new Set(frozenNames)
  for (const entry of frozenNames) {
    const members = listMembers(entry)
    if (members) {
      const currentMembers = new Set(currentNames.flatMap(candidate => listMembers(candidate) ?? []))
      for (const member of members) {
        if (!currentMembers.has(member)) return `public API surface changed: member ${member} was removed or renamed`
      }
      continue
    }
    if (!current.has(entry)) return `public API surface changed: export ${entry} was removed or renamed`
  }
  for (const entry of currentNames) {
    if (frozen.has(entry)) continue
    const members = listMembers(entry)
    if (members) {
      const frozenMembers = new Set(frozenNames.flatMap(candidate => listMembers(candidate) ?? []))
      for (const member of members) {
        if (frozenMembers.has(member)) continue
        if (mode === 'compatible' || requested.has(member)) continue
        return `public API surface changed: member ${member} was added under an exact preservation constraint`
      }
      continue
    }
    const name = exportedName(entry)
    if (mode === 'compatible') continue
    if (name && requested.has(name)) continue
    return `public API surface changed: export ${entry} was added under an exact preservation constraint`
  }
  return null
}

/** Surface digest limited to the frozen paths; new files are not violations. */
function digestForPaths(projectRoot: string, paths: readonly string[]): string | null {
  const root = (() => { try { return realpathSync.native(projectRoot) } catch { return null } })()
  if (!root) return null
  const files: Record<string, string[]> = {}
  for (const relative of paths) {
    let content: string
    try { content = readFileSync(join(root, relative), 'utf8') } catch { return null }
    files[relative] = exportNames(content)
  }
  const ordered = Object.fromEntries(Object.entries(files).sort(([left], [right]) => left.localeCompare(right)))
  return sha256Canonical(ordered)
}

/**
 * Completion check: the frozen export surface must remain intact. Exact mode
 * also refuses additions; compatibility mode permits additive exports but still
 * refuses every removal, rename or changed export list entry.
 */
export function publicApiPreservationViolation(input: {
  records: readonly TaskContractProvenanceRecord[]
  projectRoot: string
  requestedExports?: readonly string[]
}): string | null {
  const frozen = frozenPublicApiSurface(input.records)
  if (!frozen) return null
  if (frozen.corrupt) return 'public API preservation record is unreadable'
  if (frozen.files) {
    const requested = new Set(input.requestedExports ?? [])
    const root = (() => { try { return realpathSync.native(input.projectRoot) } catch { return null } })()
    if (!root) return 'public API preservation could not inspect the candidate tree'
    for (const relative of frozen.paths) {
      let content: string
      try { content = readFileSync(join(root, relative), 'utf8') } catch {
        return `public API preservation could not inspect ${relative}`
      }
      const violation = surfaceViolation(
        frozen.files[relative] ?? [],
        exportNames(content),
        frozen.mode,
        requested,
      )
      if (violation) return violation
    }
    return null
  }
  const current = digestForPaths(input.projectRoot, frozen.paths)
  if (!current) return 'public API preservation could not inspect the candidate tree'
  if (current === frozen.digest) return null
  return 'public API surface changed despite the stated preservation constraint'
}

/** Project-relative source paths the frozen surface covers (diagnostics only). */
export function publicApiSurfacePaths(projectRoot: string): string[] {
  const surface = computePublicApiSurface(projectRoot)
  if (!surface) return []
  return Object.keys(surface.files).map(path => posix.normalize(path)).sort()
}

export interface RequestedExportAddition {
  name: string
  file: string
}

const EXPORT_ADDITION_FILE = String.raw`([\w./-]+\.[cm]?[jt]sx?)`
const EXPORT_ADDITION_NAME = String.raw`([A-Za-z_$][\w$]*)`
const EXPORT_ADDITION_QUOTE = String.raw`[` + '"' + String.raw`'` + '`]?'

/**
 * Export additions stated with both the export name and its target file,
 * e.g. "Add a doubled export to src/value.mjs." or "Add an export named
 * sum to src/math.js." Only this fully located form can be settled by host
 * observation of the final export surface.
 */
export function requestedExportAdditions(rawTaskText: string): RequestedExportAddition[] {
  const text = stripFencedCodeBodies(rawTaskText)
  const additions = new Map<string, RequestedExportAddition>()
  const patterns = [
    new RegExp(String.raw`\badd\s+(?:an|a|the)\s+${EXPORT_ADDITION_QUOTE}\b${EXPORT_ADDITION_NAME}\b${EXPORT_ADDITION_QUOTE}\s+export\s+(?:to|in|from)\s+${EXPORT_ADDITION_QUOTE}${EXPORT_ADDITION_FILE}\b`, 'gi'),
    new RegExp(String.raw`\badd\s+(?:an|a|the)\s+export\s+(?:named|called)\s+${EXPORT_ADDITION_QUOTE}\b${EXPORT_ADDITION_NAME}\b${EXPORT_ADDITION_QUOTE}\s+(?:to|in|from)\s+${EXPORT_ADDITION_QUOTE}${EXPORT_ADDITION_FILE}\b`, 'gi'),
  ]
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const name = match[1]!
      if (/^(?:a|an|the|new|export|exports|for|to|of|in|with|on|by|from|as|at|and|or)$/i.test(name)) continue
      const file = normalizeAdditionPath(match[2]!)
      if (!file) continue
      additions.set(`${file}\0${name}`, { name, file })
    }
  }
  return [...additions.values()].sort((left, right) =>
    left.file.localeCompare(right.file) || left.name.localeCompare(right.name))
}

function normalizeAdditionPath(value: string): string | null {
  const normalized = posix.normalize(value.replace(/\\/g, '/').replace(/^\.\//, ''))
  if (!normalized || normalized.startsWith('../') || normalized.includes('/../') || posix.isAbsolute(normalized)) return null
  return normalized
}

/** A stated expected behavior for a requested export addition. */
export type ExportAdditionExpectation =
  | { kind: 'literal'; value: string | number | boolean | null }
  | { kind: 'expression'; source: string }

const EXPECTATION_NUMBER = String.raw`-?(?:0|[1-9]\d*)(?:\.\d+)?`
const EXPECTATION_EXPRESSION = String.raw`(?:[A-Za-z_$][\w$]*|-?\d+(?:\.\d+)?)(?:\s*(?:\*\*|[+\-*/%])\s*(?:[A-Za-z_$][\w$]*|-?\d+(?:\.\d+)?))+`

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function decodeExpectationString(raw: string): string | null {
  const quote = raw[0]
  if ((quote !== "'" && quote !== '"') || raw.at(-1) !== quote) return null
  let value = ''
  for (let index = 1; index < raw.length - 1; index += 1) {
    const char = raw[index]!
    if (char !== '\\') { value += char; continue }
    const escaped = raw[++index]
    if (escaped === "'") value += "'"
    else if (escaped === '"') value += '"'
    else if (escaped === '\\') value += '\\'
    else if (escaped === 'n') value += '\n'
    else if (escaped === 't') value += '\t'
    else if (escaped === 'r') value += '\r'
    else return null
  }
  return value
}

/**
 * The exact behavior stated for one export addition, when the text states
 * one: a literal value ("so doubled is 2") or an arithmetic derivation over
 * other bindings ("doubled equals value * 2"). Prose that merely names the
 * addition carries no expectation, and existence alone never settles it.
 */
export function exportAdditionExpectation(
  text: string,
  addition: RequestedExportAddition,
): ExportAdditionExpectation | null {
  const prose = stripFencedCodeBodies(text)
  const name = escapeRegExp(addition.name)
  const verb = String.raw`(?:is|equals?|to\s+be|=)`
  const expression = new RegExp(
    String.raw`\b${name}\b\s*${verb}\s+(?<expression>${EXPECTATION_EXPRESSION})`, 'i',
  ).exec(prose)?.groups?.expression
  if (expression) {
    const identifiers = [...expression.matchAll(/[A-Za-z_$][\w$]*/g)].map(match => match[0])
    if (identifiers.length > 0 && identifiers.every(identifier => identifier !== addition.name)) {
      return { kind: 'expression', source: expression }
    }
    return null
  }
  const literal = new RegExp(
    String.raw`\b${name}\b\s*${verb}\s+(?<literal>${EXPECTATION_NUMBER}|'(?:[^'\\\r\n]|\\.)*'|"(?:[^"\\\r\n]|\\.)*"|true|false|null)`,
    'i',
  ).exec(prose)?.groups?.literal
  if (literal === undefined) return null
  if (/^-?\d/.test(literal)) {
    const value = Number(literal)
    return Number.isFinite(value) ? { kind: 'literal', value } : null
  }
  if (literal === 'true') return { kind: 'literal', value: true }
  if (literal === 'false') return { kind: 'literal', value: false }
  if (literal === 'null') return { kind: 'literal', value: null }
  const decoded = decodeExpectationString(literal)
  return decoded === null ? null : { kind: 'literal', value: decoded }
}

type EvaluableValue = string | number | boolean | null

function evaluateArithmetic(source: string, env: ReadonlyMap<string, EvaluableValue>): EvaluableValue | undefined {
  const tokens: Array<{ type: 'value'; value: EvaluableValue } | { type: 'name'; name: string } | { type: 'op'; op: string }> = []
  let index = 0
  while (index < source.length) {
    const char = source[index]!
    if (/\s/.test(char)) { index += 1; continue }
    const rest = source.slice(index)
    const number = /^-?(?:\d+(?:\.\d+)?|\.\d+)/.exec(rest)
    if (number && /[\d.]/.test(char)) {
      tokens.push({ type: 'value', value: Number(number[0]) })
      index += number[0].length
      continue
    }
    const string = /^'(?:[^'\\\r\n]|\\.)*'|^"(?:[^"\\\r\n]|\\.)*"/.exec(rest)
    if (string) {
      const decoded = decodeExpectationString(string[0])
      if (decoded === null) return undefined
      tokens.push({ type: 'value', value: decoded })
      index += string[0].length
      continue
    }
    const word = /^[A-Za-z_$][\w$]*/.exec(rest)
    if (word) {
      if (word[0] === 'true') tokens.push({ type: 'value', value: true })
      else if (word[0] === 'false') tokens.push({ type: 'value', value: false })
      else if (word[0] === 'null') tokens.push({ type: 'value', value: null })
      else tokens.push({ type: 'name', name: word[0] })
      index += word[0].length
      continue
    }
    if (rest.startsWith('**')) { tokens.push({ type: 'op', op: '**' }); index += 2; continue }
    if ('+-*/%()'.includes(char)) { tokens.push({ type: 'op', op: char }); index += 1; continue }
    return undefined
  }
  let position = 0
  const peek = (): string | undefined => {
    const token = tokens[position]
    return token?.type === 'op' ? token.op : undefined
  }
  const apply = (left: EvaluableValue, op: string, right: EvaluableValue): EvaluableValue | undefined => {
    if (op === '+' && (typeof left === 'string' || typeof right === 'string')) {
      return `${left}${right}`
    }
    if (typeof left !== 'number' || typeof right !== 'number') return undefined
    const result = op === '+' ? left + right : op === '-' ? left - right : op === '*' ? left * right :
      op === '/' ? left / right : op === '%' ? left % right : op === '**' ? left ** right : Number.NaN
    return Number.isFinite(result) ? result : undefined
  }
  const parsePrimary = (): EvaluableValue | undefined => {
    const token = tokens[position]
    if (token?.type === 'op' && token.op === '(') {
      position += 1
      const inner = parseExpression(0)
      if (peek() !== ')') return undefined
      position += 1
      return inner
    }
    if (token?.type === 'op' && token.op === '-') {
      position += 1
      const inner = parsePrimary()
      return typeof inner === 'number' ? -inner : undefined
    }
    position += 1
    if (token?.type === 'value') return token.value
    if (token?.type === 'name') return env.get(token.name)
    return undefined
  }
  const precedence: Record<string, number> = { '+': 1, '-': 1, '*': 2, '/': 2, '%': 2, '**': 3 }
  const parseExpression = (minimum: number): EvaluableValue | undefined => {
    let left = parsePrimary()
    if (left === undefined) return undefined
    while (true) {
      const op = peek()
      if (op === undefined || !(op in precedence) || precedence[op]! < minimum) break
      position += 1
      const right = parseExpression(precedence[op]! + (op === '**' ? 0 : 1))
      if (right === undefined) return undefined
      const combined = apply(left, op, right)
      if (combined === undefined) return undefined
      left = combined
    }
    return left
  }
  if (tokens.length === 0) return undefined
  const result = parseExpression(0)
  return position === tokens.length ? result : undefined
}

function declarationInitializer(content: string, name: string): string | null {
  const code = stripJsComments(content)
  const escaped = escapeRegExp(name)
  const match = new RegExp(
    String.raw`^\s*(?:export\s+)?(?:const|let|var)\s+${escaped}\s*=\s*([^\n;]+)`, 'm',
  ).exec(code)
  return match ? match[1]!.trim() : null
}

function frozenExportNames(frozenNames: readonly string[]): string[] {
  const names = new Set<string>()
  for (const entry of frozenNames) {
    const exported = exportedName(entry)
    if (exported) names.add(exported)
    for (const member of listMembers(entry) ?? []) names.add(member)
  }
  return [...names]
}

function valuesEqual(left: EvaluableValue, right: EvaluableValue): boolean {
  return Object.is(left, right) || (typeof left === 'number' && typeof right === 'number' &&
    Number.isNaN(left) && Number.isNaN(right))
}

/**
 * Host observation for a stated export addition with stated behavior: the
 * frozen surface did not contain the named export in the named file, the
 * candidate surface does, preservation (with explicitly requested exports
 * allowed) is otherwise intact, and the candidate initializer *evaluates*
 * to the stated expectation. A literal expectation is evaluated against the
 * candidate file's own frozen bindings; a derivation expectation must agree
 * with the candidate initializer under every probe valuation of the frozen
 * bindings it references, so `value * 999` never certifies `value * 2` and
 * a coincidental constant never certifies a stated derivation. Additions
 * whose text states no behavior, additions in any other file, and
 * initializers outside the bounded evaluator stay unverified.
 */
export function exportSurfaceAdditionObserved(input: {
  records: readonly TaskContractProvenanceRecord[]
  projectRoot: string
  additions: readonly RequestedExportAddition[]
  requestedExports?: readonly string[]
  /** Criterion/task text stating the additions and their expected behavior. */
  text?: string
}): boolean {
  if (input.additions.length === 0 || input.text === undefined) return false
  const frozen = frozenPublicApiSurface(input.records)
  if (!frozen || frozen.corrupt || !frozen.files) return false
  const root = (() => { try { return realpathSync.native(input.projectRoot) } catch { return null } })()
  if (!root) return false
  if (publicApiPreservationViolation({
    records: input.records,
    projectRoot: input.projectRoot,
    ...(input.requestedExports !== undefined ? { requestedExports: input.requestedExports } : {}),
  }) !== null) return false
  for (const addition of input.additions) {
    const file = normalizeAdditionPath(addition.file)
    if (!file) return false
    const frozenNames = frozen.files[file]
    if (frozenNames === undefined) return false
    const hasName = (names: readonly string[]): boolean =>
      names.some(entry => exportedName(entry) === addition.name ||
        (listMembers(entry)?.includes(addition.name) ?? false))
    if (hasName(frozenNames)) return false
    let content: string
    try { content = readFileSync(join(root, file), 'utf8') } catch { return false }
    if (!hasName(exportNames(content))) return false
    const expectation = exportAdditionExpectation(input.text, addition)
    if (!expectation) return false
    const initializer = declarationInitializer(content, addition.name)
    if (!initializer) return false
    const frozenBindings = new Map<string, EvaluableValue>()
    for (const frozenName of frozenExportNames(frozenNames)) {
      const source = declarationInitializer(content, frozenName)
      if (!source) continue
      const value = evaluateArithmetic(source, frozenBindings)
      if (value !== undefined) frozenBindings.set(frozenName, value)
    }
    if (expectation.kind === 'literal') {
      const evaluated = evaluateArithmetic(initializer, frozenBindings)
      if (evaluated === undefined || !valuesEqual(evaluated, expectation.value)) return false
      continue
    }
    const referenced = [...new Set(
      [...expectation.source.matchAll(/[A-Za-z_$][\w$]*/g)].map(match => match[0])
        .filter(name => name !== 'true' && name !== 'false' && name !== 'null'),
    )]
    if (referenced.length === 0 || referenced.length > 3) return false
    const probes = [0, 1, 2, 3, 7, -2, 0.5]
    const assignments: Array<Record<string, number>> = [{}]
    for (const name of referenced) {
      const next: Array<Record<string, number>> = []
      for (const assignment of assignments) {
        for (const probe of probes) next.push({ ...assignment, [name]: probe })
      }
      assignments.length = 0
      assignments.push(...next)
    }
    for (const assignment of assignments) {
      const env = new Map<string, EvaluableValue>(frozenBindings)
      for (const [name, value] of Object.entries(assignment)) env.set(name, value)
      const actual = evaluateArithmetic(initializer, env)
      const expected = evaluateArithmetic(expectation.source, env)
      if (actual === undefined || expected === undefined || !valuesEqual(actual, expected)) return false
    }
  }
  return true
}

/** A stated dependency version goal located in one JSON manifest file. */
export interface RequestedDependencyVersion {
  file: string
  name: string
  version: string
}

const DEPENDENCY_VERSION = String.raw`\^?\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?`
const DEPENDENCY_NAME = String.raw`[@A-Za-z0-9_][\w./@-]*`

function normalizeManifestPath(value: string): string | null {
  const normalized = posix.normalize(value.replace(/\\/g, '/').replace(/^\.\//, ''))
  if (!normalized || normalized.startsWith('../') || normalized.includes('/../') || posix.isAbsolute(normalized)) return null
  return normalized
}

/**
 * Parse a stated dependency-version goal, e.g. "Update the chalk dependency
 * to ^5.3.0 per README.md ... Only edit package.json." The manifest file must
 * be the single JSON path the text names; a version mentioned for some other
 * file, or several candidate files, binds nothing.
 */
export function requestedDependencyVersion(rawTaskText: string): RequestedDependencyVersion | null {
  const text = stripFencedCodeBodies(rawTaskText)
  const patterns = [
    new RegExp(String.raw`\b(?:update|upgrade|bump|set|change)\s+(?:the\s+)?(?<name>${DEPENDENCY_NAME})\s+dependency\s+(?:version\s+)?to\s+(?<version>${DEPENDENCY_VERSION})`, 'i'),
    new RegExp(String.raw`\b(?<name>${DEPENDENCY_NAME})\s+dependency\s+version\s+to\s+(?<version>${DEPENDENCY_VERSION})`, 'i'),
  ]
  let found: { name: string; version: string } | null = null
  for (const pattern of patterns) {
    const groups = pattern.exec(text)?.groups
    if (!groups) continue
    const candidate = { name: groups.name!, version: groups.version! }
    if (found && (found.name !== candidate.name || found.version !== candidate.version)) return null
    found = candidate
  }
  if (!found) return null
  const files = new Set<string>()
  for (const match of text.matchAll(/([\w./-]+\.json)\b/g)) {
    const file = normalizeManifestPath(match[1]!)
    if (file) files.add(file)
  }
  if (files.size !== 1) return null
  const [file] = [...files]
  return { file: file!, name: found.name, version: found.version }
}

/**
 * Host observation for a stated dependency-version goal: the named JSON
 * manifest parses, and the dependency's declared range in `dependencies` or
 * `devDependencies` is exactly the stated version. A contradicting entry in
 * either section fails closed; prose mentions never count.
 */
export function dependencyVersionObserved(input: {
  projectRoot: string
  goal: RequestedDependencyVersion
}): boolean {
  const file = normalizeManifestPath(input.goal.file)
  if (!file) return false
  const root = (() => { try { return realpathSync.native(input.projectRoot) } catch { return null } })()
  if (!root) return false
  let parsed: unknown
  try { parsed = JSON.parse(readFileSync(join(root, file), 'utf8')) } catch { return false }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  const manifest = parsed as Record<string, unknown>
  let seen = false
  for (const section of ['dependencies', 'devDependencies']) {
    const entries = manifest[section]
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue
    if (!Object.hasOwn(entries, input.goal.name)) continue
    seen = true
    if ((entries as Record<string, unknown>)[input.goal.name] !== input.goal.version) return false
  }
  return seen
}
