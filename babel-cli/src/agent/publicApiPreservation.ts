/**
 * Public API preservation constraints.
 *
 * "Do not change public APIs" is a preservation obligation, not a read-only
 * task and not just a classification hint. Admission freezes a digest of the
 * project's exported surface in contract provenance; completion recomputes it
 * and refuses certification when an export on a frozen file changed. For
 * JavaScript modules this includes declaration kind, primitive type, object
 * members and callable signature, following static local aliases and imports.
 * Deletions, renames and (strictly) additions to a frozen file are
 * violations. New files and files without exports at admission are not observed.
 * The scan is capped at 800 files (max 2 MB each) using a deterministic bounded
 * DFS that skips `node_modules`, `.git`, `dist`, `build`, `coverage`, `runs`,
 * `artifacts`, `runtime`, `vendor` and dot directories, then sorts paths.
 */
import { parse, type AnyNode } from 'acorn'
import { readdirSync, realpathSync } from 'node:fs'
import { checkedFileBytes } from '../utils/checkedFileRead.js'
import { isCredentialTargetPath } from '../authority/protectedPath.js'
import { join, posix } from 'node:path'
import { sha256Canonical } from '../acceptance/canonical.js'
import type { TaskContractProvenanceRecord } from './taskContract.js'
import { stripJsComments } from './verifierBehaviorEvidence.js'
import { scopedEditProhibitions, stripFencedCodeBodies, stripQuotedTaskEvidence } from '../config/chatTaskClass.js'
import { pointRequestBody } from './taskBehaviorPoint.js'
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

function exportNames(content: string): string[] {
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

type ExportSurface = { names: string[]; values: Map<string, string> }

// Indeterminate initializers must never collapse to one common "binding" type.
// The caller falls back to an opaque digest of the code it actually inspected.
function unsupportedShape(): never {
  throw new Error('Cannot determine the exported shape')
}

function staticSurface(content: string, imported: (from: string, name: string) => string): ExportSurface {
  const names: string[] = []
  const values = new Map<string, string>()
  const { body } = parse(content, { ecmaVersion: 'latest', sourceType: 'module' })
  if (/\bexports\b/.test(stripJsComments(content))) return unsupportedShape()
  const locals = new Map<string, { kind: string; resolve: (depth: number) => string }>()
  const resolved = new Map<string, string>()
  const local = (name: string, depth: number): string => {
    const previous = resolved.get(name)
    if (previous !== undefined) return previous
    const binding = locals.get(name)
    if (!binding || depth > 32) return unsupportedShape()
    const value = binding.resolve(depth + 1)
    resolved.set(name, value)
    return value
  }
  // Compare the public shape, allowing literal values and function bodies to
  // change. Follow aliases instead of treating identifiers as opaque values.
  const shape = (node: AnyNode | null | undefined, depth = 0): string => {
    if (!node || depth > 32) return unsupportedShape()
    const child = (value: AnyNode) => shape(value, depth + 1)
    switch (node.type) {
      case 'Identifier': return local(node.name, depth)
      case 'Literal':
        if (node.value === null) return 'null'
        if (node.value instanceof RegExp) return 'regexp'
        return typeof node.value
      case 'TemplateLiteral':
        node.expressions.forEach(child)
        return 'string'
      case 'UnaryExpression':
        if (node.operator === '!') return 'boolean'
        if (['-', '+', '~'].includes(node.operator) && child(node.argument) === 'number') return 'number'
        return unsupportedShape()
      case 'BinaryExpression': {
        const left = child(node.left)
        const right = child(node.right)
        if (node.operator === '+' && (left === 'string' || right === 'string')) return 'string'
        if (left === 'number' && right === left && ['+', '-', '*', '/', '**', '%'].includes(node.operator)) return left
        if (['===', '!==', '==', '!=', '<', '>', '<=', '>='].includes(node.operator)) return 'boolean'
        return unsupportedShape()
      }
      case 'ConditionalExpression': {
        child(node.test)
        const kind = child(node.consequent)
        return kind === child(node.alternate) ? kind : unsupportedShape()
      }
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        return 'call:' + sha256Canonical([node.type, node.async, node.generator, node.params.map(param =>
          param.type === 'Identifier' ? 'argument' : content.slice(param.start, param.end))])
      case 'ObjectExpression': {
        const seen = new Set<string>()
        const members = node.properties.map(property => {
          if (property.type !== 'Property' || property.computed || property.kind !== 'init') return unsupportedShape()
          const key = property.key.type === 'Identifier' ? property.key.name :
            property.key.type === 'Literal' ? String(property.key.value) : unsupportedShape()
          if (key === '__proto__' || seen.has(key)) return unsupportedShape()
          seen.add(key)
          return [key, property.method, child(property.value)] as const
        })
        return 'object:' + sha256Canonical(members.sort(([a], [b]) => a.localeCompare(b)))
      }
      case 'ArrayExpression':
        return 'array:' + sha256Canonical(node.elements.map(element => element ? child(element) : 'hole'))
      default: return unsupportedShape()
    }
  }
  const publish = (name: string, kind: string, value: string) => {
    names.push('name:' + name, 'shape:' + name + ':' + kind + ':' + value)
    values.set(name, value)
  }
  const bindings = new Map<string, string>()
  for (const statement of body) {
    if (statement.type === 'ImportDeclaration') {
      const from = String(statement.source.value)
      for (const spec of statement.specifiers) {
        const name = spec.type === 'ImportDefaultSpecifier' ? 'default' :
          spec.type === 'ImportSpecifier' && spec.imported.type === 'Identifier' ? spec.imported.name : undefined
        if (name) locals.set(spec.local.name, { kind: 'import', resolve: () => imported(from, name) })
      }
      continue
    }
    const exporting = statement.type === 'ExportNamedDeclaration'
    const node = exporting ? statement.declaration : statement
    if (node?.type === 'FunctionDeclaration' && node.id) {
      locals.set(node.id.name, { kind: 'function', resolve: depth => shape(node, depth) })
      if (exporting) bindings.set(node.id.name, node.id.name)
    } else if (node?.type === 'VariableDeclaration') {
      for (const { id, init } of node.declarations) {
        if (id.type !== 'Identifier') {
          if (exporting) return unsupportedShape()
          continue
        }
        locals.set(id.name, { kind: node.kind, resolve: depth => shape(init, depth) })
        if (exporting) bindings.set(id.name, id.name)
      }
    } else if (exporting && node) return unsupportedShape()
  }
  for (const item of body) {
    if (item.type === 'ExportDefaultDeclaration') {
      const value = item.declaration
      if (value.type === 'Identifier') bindings.set('default', value.name)
      else publish('default', 'default', shape(value))
    } else if (item.type === 'ExportNamedDeclaration' && !item.declaration) {
      for (const spec of item.specifiers) {
        if (spec.local.type !== 'Identifier' || spec.exported.type !== 'Identifier') return unsupportedShape()
        const name = spec.local.name
        if (item.source) {
          const from = String(item.source.value)
          publish(spec.exported.name, 'from:' + sha256Canonical([name, from]), imported(from, name))
        } else bindings.set(spec.exported.name, name)
      }
    } else if (item.type === 'ExportAllDeclaration') return unsupportedShape()
  }
  for (const [name, alias] of bindings) publish(name, locals.get(alias)?.kind ?? unsupportedShape(), local(alias, 0))
  // An object can be extended or overwritten after its declaration. If an
  // exported shape can change during initialization, require static declarations
  // throughout the module. Otherwise preserve it as opaque code.
  const mutable = [...values.values()].some(value => /^(?:object:|array:|call:|regexp$)/.test(value)) ||
    [...locals.values()].some(binding => binding.kind === 'let' || binding.kind === 'var')
  if (mutable && names.length) {
    for (const item of body) {
      if (item.type === 'VariableDeclaration') {
        for (const { id } of item.declarations) {
          if (id.type !== 'Identifier') return unsupportedShape()
          local(id.name, 0)
        }
      } else if (item.type !== 'ImportDeclaration' && item.type !== 'FunctionDeclaration' &&
          item.type !== 'ExportNamedDeclaration' && item.type !== 'ExportDefaultDeclaration' &&
          item.type !== 'EmptyStatement' && !(item.type === 'ExpressionStatement' && item.expression.type === 'Literal')) {
        return unsupportedShape()
      }
    }
  }
  return { names: names.sort(), values }
}

// A named import used as an exported value must have a local, inspectable
// definition. Resolve only relative ESM edges, including generated dependencies
// that the ordinary public-source directory scan deliberately skips.
function moduleExports(content: string, root: string, path: string): string[] {
  if (!/\b(?:exports?|module)\b/.test(content)) return []
  const graph = new Map<string, ExportSurface | undefined>()
  const digests: string[] = []
  const inspect = (file: string, source: string): ExportSurface => {
    if (graph.size >= 32) return unsupportedShape()
    graph.set(file, undefined)
    digests.push(sha256Canonical([file, source]))
    const result = staticSurface(source, (from, name) => {
      if (!/^\.{1,2}\//.test(from) || /[?#%\\]/.test(from)) return unsupportedShape()
      const child = posix.join(posix.dirname(file), from)
      const provider = graph.has(child) ? graph.get(child) :
        inspect(child, sourceFile(root, child) ?? unsupportedShape())
      return provider?.values.get(name) ?? unsupportedShape()
    })
    graph.set(file, result)
    return result
  }
  try { return inspect(path, content).names } catch { return ['opaque:' + sha256Canonical(digests)] }
}

function sourceFile(root: string, relative: string): string | null {
  if (!SOURCE_EXTENSION.test(relative) || isCredentialTargetPath(relative) || /[:\\]/.test(relative) ||
      relative.split('/').some(part => !part || part === '.' || part === '..')) return null
  const file = join(root, relative)
  const bytes = checkedFileBytes(file, MAX_FILE_BYTES, () => realpathSync.native(file) === file)
  return bytes && Buffer.from(bytes.toString()).equals(bytes) ? bytes.toString() : null
}

/** Deterministic exported-surface snapshot for a project tree. */
export function computePublicApiSurface(projectRoot: string): PublicApiSurface | null {
  let root: string
  try { root = realpathSync.native(projectRoot) } catch { return null }
  const files: Record<string, string[]> = {}
  const pending: string[] = ['']
  let scanned = 0
  while (pending.length > 0) {
    const relative = pending.pop()!
    const absolute = relative ? join(root, relative) : root
    let entries
    try { entries = readdirSync(absolute, { withFileTypes: true }) } catch { return null }
    for (const entry of entries) {
      const child = relative ? `${relative}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) pending.push(child)
        continue
      }
      if (!entry.isFile() || !SOURCE_EXTENSION.test(entry.name)) continue
      if (++scanned > MAX_FILES) return null
      const content = sourceFile(root, child)
      if (content === null) return null
      const names = moduleExports(content, root, child)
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
  // Preserve a quoted identifier, but do not turn a negative instruction or
  // quoted example into permission for an otherwise forbidden addition.
  const text = stripQuotedTaskEvidence(stripFencedCodeBodies(rawTaskText)
    .replace(/([`"'])([A-Za-z_$][\w$]*)\1/g, '$2'))
  const names = new Set<string>()
  for (const sentence of text.split(/(?<=[.!?;])\s+|[\r\n]+/)) {
    const action = pointRequestBody(sentence.trim().replace(/^[-*]\s+/, ''))
    const name = /^(?:add\s+(?:(?:an|a|the)\s+)?export\s+(?:(?:named|called)\s+)?|export\s+)([A-Za-z_$][\w$]*)\b/i.exec(action)?.[1] ??
      /^add\s+(?:(?:an|a|the)\s+)?([A-Za-z_$][\w$]*)\s+export\b/i.exec(action)?.[1]
    if (name && !/^(?:a|an|the|new|export|exports|for|to|of|in|with|on|by|from|as|at|and|or)$/i.test(name)) names.add(name)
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
  const record = {
    mode: options.mode ?? 'exact',
    syntax: 'esm-v1',
    files: surface.files,
  }
  const payload = Buffer.from(JSON.stringify(record), 'utf8').toString('base64url')
  return `${PUBLIC_API_FREEZE_REF_PREFIX_V2}${sha256Canonical(record)}:${payload}`
}

interface FrozenPublicApi {
  digest: string | null
  paths: string[]
  mode: PublicApiPreservationMode
  files: Record<string, string[]> | null
  syntax?: boolean
  corrupt?: boolean
}

function unreadableFreeze(): FrozenPublicApi {
  return { digest: null, paths: [], mode: 'exact', files: null, corrupt: true }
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
      const record = decoded as { mode?: unknown; files?: unknown; syntax?: unknown }
      if (record.syntax !== undefined && record.syntax !== 'esm-v1') return unreadableFreeze()
      if (record.mode !== 'exact' && record.mode !== 'compatible') return unreadableFreeze()
      if (record.files === null || typeof record.files !== 'object' || Array.isArray(record.files)) return unreadableFreeze()
      const files: Record<string, string[]> = {}
      for (const [path, names] of Object.entries(record.files as Record<string, unknown>)) {
        if (!Array.isArray(names) || !names.every(name => typeof name === 'string')) return unreadableFreeze()
        files[path] = [...names]
      }
      const digest = sha256Canonical(record.syntax ? { mode: record.mode, syntax: record.syntax, files } : files)
      if (digest !== payload.slice(0, separator)) return unreadableFreeze()
      return { digest: payload.slice(0, separator), paths: Object.keys(files), mode: record.mode, files,
        syntax: record.syntax === 'esm-v1' }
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

function listMembers(entry: string): string[] | null {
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

function exportedName(entry: string): string | null {
  if (entry.startsWith('shape:')) return entry.split(':')[1] ?? null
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
    if (!current.has(entry) && entry.startsWith('opaque:')) return 'public API preservation could not compare a changed declaration'
    if (!current.has(entry) && entry.startsWith('shape:')) return `public API surface changed: export ${exportedName(entry)} changed signature`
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
    const content = sourceFile(root, relative)
    if (content === null) return null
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
      const content = sourceFile(root, relative)
      if (content === null) return `public API preservation could not inspect ${relative}`
      const violation = surfaceViolation(
        frozen.files[relative] ?? [],
        frozen.syntax ? moduleExports(content, root, relative) : exportNames(content),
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
