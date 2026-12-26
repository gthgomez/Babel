/**
 * Static additive-export witness.
 *
 * An explicitly requested additive export ("Add a doubled export to
 * src/value.mjs") can be certified only when its stated derived behavior is
 * established on the candidate tree, not merely its name. This module freezes
 * a deterministic relation between the requested export and an unambiguous
 * frozen literal export in the same file, then evaluates only pure literal
 * arithmetic in the candidate module. Candidate code is never imported or
 * executed on the host, so execution isolation and workspace trust remain the
 * sole authority for running project code.
 *
 * When the request, source literal or relation is ambiguous, or the candidate
 * uses non-literal behavior, no witness is admitted and completion stays
 * partial (fail closed).
 */
import { parse, type AnyNode } from 'acorn'
import { readFileSync, realpathSync } from 'node:fs'
import { posix } from 'node:path'
import { sha256Canonical } from '../acceptance/canonical.js'
import type { TaskContractProvenanceRecord } from './taskContract.js'
import { stripJsComments } from './verifierBehaviorEvidence.js'
import {
  computePublicApiSurface,
  exportedName,
  exportNames,
  frozenPublicApiSurfaceForWitness,
  listMembers,
  publicApiPreservationViolation,
  requestedExportNames,
  type PublicApiSurface,
} from './publicApiPreservation.js'

export const EXPORT_ADDITION_WITNESS_TARGET_PREFIX = 'babel:export-addition:v1:'
export const EXPORT_ADDITION_VERIFIER_ID = 'verifier:export-addition-observation'

export interface RequestedExportAddition {
  name: string
  file: string
}

export type NamedExportRelation =
  | { kind: 'multiply'; factor: number }
  | { kind: 'divide'; divisor: number }
  | { kind: 'negate' }
  | { kind: 'square' }
  | { kind: 'add'; delta: number }

export interface FrozenExportAdditionWitness {
  target: string
  additions: readonly RequestedExportAddition[]
  /** File-relative literal baseline values that must remain intact. */
  frozenLiterals: Record<string, Record<string, number>>
  /** Expected runtime value of each requested export, keyed by `file\0name`. */
  expected: Record<string, number>
}

const EXPORT_ADDITION_FILE = String.raw`([\w./-]+\.[cm]?[jt]sx?)`
const EXPORT_ADDITION_NAME = String.raw`([A-Za-z_$][\w$]*)`
const EXPORT_ADDITION_QUOTE = String.raw`[` + '"' + String.raw`'` + '`]?'

/**
 * Export additions stated with both the export name and its target file.
 * Unlocated additions cannot be observed against a specific module.
 */
export function requestedExportAdditions(rawTaskText: string): RequestedExportAddition[] {
  const additions = new Map<string, RequestedExportAddition>()
  const patterns = [
    new RegExp(String.raw`\badd\s+(?:an|a|the)\s+${EXPORT_ADDITION_QUOTE}\b${EXPORT_ADDITION_NAME}\b${EXPORT_ADDITION_QUOTE}\s+export\s+(?:to|in|from)\s+${EXPORT_ADDITION_QUOTE}${EXPORT_ADDITION_FILE}\b`, 'gi'),
    new RegExp(String.raw`\badd\s+(?:an|a|the)\s+export\s+(?:named|called)\s+${EXPORT_ADDITION_QUOTE}\b${EXPORT_ADDITION_NAME}\b${EXPORT_ADDITION_QUOTE}\s+(?:to|in|from)\s+${EXPORT_ADDITION_QUOTE}${EXPORT_ADDITION_FILE}\b`, 'gi'),
    new RegExp(String.raw`\bexport\s+(?:a|an|the)?\s*${EXPORT_ADDITION_QUOTE}\b${EXPORT_ADDITION_NAME}\b${EXPORT_ADDITION_QUOTE}\s+(?:from|in)\s+${EXPORT_ADDITION_QUOTE}${EXPORT_ADDITION_FILE}\b`, 'gi'),
  ]
  for (const pattern of patterns) {
    for (const match of rawTaskText.matchAll(pattern)) {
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

/**
 * Common deterministic derivation names. Only relations with one unambiguous
 * numeric source export in the target file are admitted; anything else stays
 * unbound.
 */
export function namedExportRelation(name: string): NamedExportRelation | null {
  const lower = name.toLowerCase()
  if (/^(?:doubled|double|twice|twofold)$/.test(lower)) return { kind: 'multiply', factor: 2 }
  if (/^(?:tripled|triple|threefold)$/.test(lower)) return { kind: 'multiply', factor: 3 }
  if (/^(?:quadrupled|quadruple|fourfold)$/.test(lower)) return { kind: 'multiply', factor: 4 }
  if (/^(?:halved|half)$/.test(lower)) return { kind: 'divide', divisor: 2 }
  if (/^(?:negated|negate|opposite|inverted)$/.test(lower)) return { kind: 'negate' }
  if (/^(?:squared|square)$/.test(lower)) return { kind: 'square' }
  if (/^(?:incremented|increment|plusone|successor)$/.test(lower)) return { kind: 'add', delta: 1 }
  if (/^(?:decremented|decrement|minusone|predecessor)$/.test(lower)) return { kind: 'add', delta: -1 }
  return null
}

function applyRelation(relation: NamedExportRelation, source: number): number {
  switch (relation.kind) {
    case 'multiply': return source * relation.factor
    case 'divide': return source / relation.divisor
    case 'negate': return -source
    case 'square': return source * source
    case 'add': return source + relation.delta
  }
}

/** Extract literal numeric `export const|let|var NAME = <number>` bindings. */
function exportedNumericLiterals(content: string): Record<string, number> {
  const code = stripJsComments(content)
  const values: Record<string, number> = {}
  const pattern = /^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(-?(?:0|[1-9]\d*)(?:\.\d+)?)\s*[;\n]/gm
  for (const match of code.matchAll(pattern)) {
    const value = Number(match[2]!)
    if (Number.isFinite(value)) values[match[1]!] = value
  }
  return values
}

/**
 * Freeze an additive-export witness from the compatible frozen public API
 * surface, the explicitly requested additions, and their derived numerical
 * expectations. Requires exactly one unambiguous numeric source per file.
 */
export function freezeExportAdditionWitness(input: {
  records: readonly TaskContractProvenanceRecord[]
  projectRoot: string
  task: string
}): FrozenExportAdditionWitness | null {
  const frozen = frozenPublicApiSurfaceForWitness(input.records)
  if (!frozen || frozen.corrupt || frozen.mode !== 'compatible' || !frozen.files) return null
  const requested = new Set(requestedExportNames(input.task))
  const additions = requestedExportAdditions(input.task).filter(item => requested.has(item.name))
  if (additions.length === 0) return null
  let root: string
  try { root = realpathSync.native(input.projectRoot) } catch { return null }
  const frozenLiterals: Record<string, Record<string, number>> = {}
  const expected: Record<string, number> = {}
  for (const addition of additions) {
    const relation = namedExportRelation(addition.name)
    if (!relation) return null
    const frozenEntries = frozen.files[addition.file]
    if (frozenEntries === undefined) return null
    if (frozenEntries.some(entry => exportNames(`export ${entry}\n`).includes(`name:${addition.name}`) ||
      (entry.startsWith('list:') && entry.includes(addition.name)))) return null
    let content: string
    try { content = readFileSync(`${root}/${addition.file}`, 'utf8') } catch { return null }
    const literals = exportedNumericLiterals(content)
    const candidates = Object.keys(literals)
    if (candidates.length !== 1) return null
    const source = candidates[0]!
    frozenLiterals[addition.file] = { [source]: literals[source]! }
    expected[`${addition.file}\0${addition.name}`] = applyRelation(relation, literals[source]!)
  }
  const target = EXPORT_ADDITION_WITNESS_TARGET_PREFIX + sha256Canonical({ additions, frozenLiterals, expected })
  return { target, additions, frozenLiterals, expected }
}

type StaticScalar = number | string | boolean | null

interface StaticModuleBindings {
  bindings: Map<string, AnyNode>
  exports: Map<string, string>
}

/** Parse only top-level const declarations and export bindings; execution never occurs. */
function parseStaticModuleBindings(content: string): StaticModuleBindings | null {
  let ast: AnyNode
  try {
    ast = parse(content, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true }) as AnyNode
  } catch {
    return null
  }
  if (ast.type !== 'Program') return null
  const bindings = new Map<string, AnyNode>()
  const exports = new Map<string, string>()
  const addDeclaration = (node: AnyNode | null | undefined, exported: boolean): boolean => {
    if (!node || node.type !== 'VariableDeclaration' || node.kind !== 'const') return false
    for (const declarator of node.declarations) {
      if (declarator.id.type !== 'Identifier' || !declarator.init) return false
      const name = declarator.id.name
      if (bindings.has(name)) return false
      bindings.set(name, declarator.init)
      if (exported) exports.set(name, name)
    }
    return true
  }
  for (const statement of ast.body) {
    if (statement.type === 'ImportDeclaration' || statement.type === 'EmptyStatement') continue
    if (statement.type === 'ExpressionStatement' && statement.expression.type === 'Literal' &&
        typeof statement.expression.value === 'string') continue // directive prologue
    if (statement.type === 'VariableDeclaration') {
      if (!addDeclaration(statement, false)) return null
      continue
    }
    if (statement.type === 'ExportNamedDeclaration') {
      if (statement.source) return null
      if (statement.declaration) {
        if (statement.declaration.type === 'VariableDeclaration') {
          if (!addDeclaration(statement.declaration, true)) return null
        } else if (statement.declaration.type !== 'FunctionDeclaration' &&
          statement.declaration.type !== 'ClassDeclaration') return null
      }
      for (const specifier of statement.specifiers) {
        if (specifier.local.type !== 'Identifier' || specifier.exported.type !== 'Identifier') return null
        if (exports.has(specifier.exported.name)) return null
        exports.set(specifier.exported.name, specifier.local.name)
      }
      continue
    }
    if (statement.type === 'FunctionDeclaration' || statement.type === 'ClassDeclaration') continue
    if (statement.type === 'ExportDefaultDeclaration') return null
    return null
  }
  return { bindings, exports }
}

function staticBindingValue(
  name: string,
  bindings: ReadonlyMap<string, AnyNode>,
  cache: Map<string, StaticScalar | undefined>,
  stack: Set<string>,
): StaticScalar | undefined {
  if (cache.has(name)) return cache.get(name)
  if (stack.has(name)) return undefined
  const initializer = bindings.get(name)
  if (!initializer) return undefined
  stack.add(name)
  const resolved = staticExpressionValue(initializer, bindings, cache, stack)
  stack.delete(name)
  cache.set(name, resolved)
  return resolved
}

function staticExpressionValue(
  node: AnyNode,
  bindings: ReadonlyMap<string, AnyNode>,
  cache: Map<string, StaticScalar | undefined>,
  stack: Set<string>,
): StaticScalar | undefined {
  switch (node.type) {
    case 'Literal':
      return typeof node.value === 'number' || typeof node.value === 'string' ||
        typeof node.value === 'boolean' || node.value === null
        ? node.value as StaticScalar : undefined
    case 'Identifier':
      return staticBindingValue(node.name, bindings, cache, stack)
    case 'UnaryExpression': {
      const value = staticExpressionValue(node.argument, bindings, cache, stack)
      if (value === undefined) return undefined
      if (node.operator === '!' && typeof value === 'boolean') return !value
      if (typeof value !== 'number') return undefined
      const result = node.operator === '-' ? -value : node.operator === '+' ? value : undefined
      return result !== undefined && Number.isFinite(result) ? result : undefined
    }
    case 'BinaryExpression': {
      const left = staticExpressionValue(node.left, bindings, cache, stack)
      const right = staticExpressionValue(node.right, bindings, cache, stack)
      if (typeof left !== 'number' || typeof right !== 'number') return undefined
      const result = node.operator === '+' ? left + right
        : node.operator === '-' ? left - right
          : node.operator === '*' ? left * right
            : node.operator === '/' ? left / right
              : node.operator === '%' ? left % right
                : node.operator === '**' ? left ** right : undefined
      return result !== undefined && Number.isFinite(result) ? result : undefined
    }
    case 'ConditionalExpression': {
      const test = staticExpressionValue(node.test, bindings, cache, stack)
      if (test === undefined) return undefined
      return staticExpressionValue(test ? node.consequent : node.alternate, bindings, cache, stack)
    }
    default:
      return undefined
  }
}

/**
 * Static behavioral observation of the requested additive exports. Verifies:
 *  - the candidate export surface preserves the frozen surface except for
 *    the explicitly requested additions;
 *  - every frozen literal export still has its frozen value;
 *  - every requested export is a pure constant expression with its derived
 *    expected value. No candidate module is executed.
 */
export function exportAdditionBehaviorObserved(input: {
  witness: FrozenExportAdditionWitness
  records: readonly TaskContractProvenanceRecord[]
  projectRoot: string
}): boolean {
  const { witness } = input
  if (publicApiPreservationViolation({
    records: input.records,
    projectRoot: input.projectRoot,
    requestedExports: requestedExportNames(witness.additions.map(item => `add ${item.name} export`).join(' ')),
  }) !== null) return false
  let root: string
  try { root = realpathSync.native(input.projectRoot) } catch { return false }
  const currentSurface: PublicApiSurface | null = computePublicApiSurface(root)
  if (!currentSurface) return false
  const frozen = frozenPublicApiSurfaceForWitness(input.records)
  if (!frozen || frozen.corrupt || !frozen.files) return false
  const files = [...new Set(witness.additions.map(item => item.file))]
  const allowedByFile = new Map<string, Set<string>>()
  for (const addition of witness.additions) {
    const allowed = allowedByFile.get(addition.file) ?? new Set<string>()
    allowed.add(addition.name)
    allowedByFile.set(addition.file, allowed)
  }
  for (const file of Object.keys(frozen.files)) {
    const before = frozen.files[file]
    const after = currentSurface.files[file]
    if (before === undefined) continue
    if (after === undefined) return false
    const beforeSet = new Set(before)
    const allowed = allowedByFile.get(file) ?? new Set<string>()
    for (const entry of after) {
      if (beforeSet.has(entry)) continue
      const members = listMembers(entry)
      if (members) {
        if (!members.every(member => allowed.has(member))) return false
        continue
      }
      const name = exportedName(entry)
      if (name === null || !allowed.has(name)) return false
    }
  }
  for (const file of files) {
    let content: string
    try { content = readFileSync(`${root}/${file}`, 'utf8') } catch { return false }
    const parsed = parseStaticModuleBindings(content)
    if (!parsed) return false
    const cache = new Map<string, StaticScalar | undefined>()
    const evaluateExport = (name: string): StaticScalar | undefined => {
      const local = parsed.exports.get(name)
      if (!local || !parsed.bindings.has(local)) return undefined
      return staticBindingValue(local, parsed.bindings, cache, new Set())
    }
    for (const [name, baseline] of Object.entries(witness.frozenLiterals[file] ?? {})) {
      const actual = evaluateExport(name)
      if (typeof actual !== 'number' || !Object.is(actual, baseline)) return false
    }
    for (const addition of witness.additions.filter(item => item.file === file)) {
      const expected = witness.expected[`${file}\0${addition.name}`]
      if (expected === undefined) return false
      const actual = evaluateExport(addition.name)
      if (typeof actual !== 'number' || !Object.is(actual, expected)) return false
    }
  }
  return true
}
