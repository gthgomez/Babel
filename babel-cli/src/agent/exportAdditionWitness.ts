/**
 * Host-observed additive-export witness.
 *
 * "Add a doubled export to src/value.mjs" states a behavior no pre-existing
 * test imports, so a green suite cannot prove it. Admission may freeze this
 * witness only when the requested name deterministically derives from the
 * file's single numeric literal export (doubled = 2x, halved = /2, ...).
 * Completion re-checks the frozen literal, the export surface, and the
 * candidate value in a fresh host Node process. Anything ambiguous — no
 * relation, zero or several numeric sources, a moved literal — stays unbound
 * and completion remains partial instead of inventing proof.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { join, posix } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sha256Canonical } from '../acceptance/canonical.js'
import { stripJsComments } from './verifierBehaviorEvidence.js'
import type { TaskContractProvenanceRecord } from './taskContract.js'

export const EXPORT_ADDITION_TARGET_PREFIX = 'babel:export-addition:v1:'
export const EXPORT_ADDITION_FREEZE_REF_PREFIX = 'babel:export-addition-freeze:v1:'
export const EXPORT_ADDITION_WITNESS_MARKER = 'host-evaluated export-addition witness'

export interface RequestedExportAddition {
  name: string
  file: string
}

export interface FrozenExportAddition {
  name: string
  file: string
  sourceName: string
  sourceValue: number
  expected: number
}

export interface FrozenExportAdditionWitness {
  target: string
  additions: FrozenExportAddition[]
}

const NAME_SOURCE = String.raw`([A-Za-z_$][\w$]*)`
const PATH_SOURCE = String.raw`([\w./-]+\.[cm]?[jt]sx?)`
const QUOTE_SOURCE = String.raw`["'` + '`]?'
const STOP_NAMES = new Set(['a', 'an', 'the', 'new', 'export', 'exports', 'for', 'to', 'of', 'in', 'with', 'on', 'by', 'from', 'as', 'at', 'and', 'or'])

/** Additive exports the text explicitly requests, located in a named file. */
export function requestedExportAdditions(taskText: string): RequestedExportAddition[] {
  const additions = new Map<string, RequestedExportAddition>()
  const patterns = [
    new RegExp(String.raw`\badd\s+(?:an|a|the)\s+${QUOTE_SOURCE}${NAME_SOURCE}${QUOTE_SOURCE}\s+export\s+(?:to|in|from)\s+${QUOTE_SOURCE}${PATH_SOURCE}`, 'gi'),
    new RegExp(String.raw`\badd\s+export\s+(?:(?:named|called)\s+)?${QUOTE_SOURCE}${NAME_SOURCE}${QUOTE_SOURCE}\s+(?:to|in|from)\s+${QUOTE_SOURCE}${PATH_SOURCE}`, 'gi'),
    new RegExp(String.raw`\badd\s+(?:an|a|the)\s+${QUOTE_SOURCE}${NAME_SOURCE}${QUOTE_SOURCE}\s+(?:to|in|from)\s+${QUOTE_SOURCE}${PATH_SOURCE}\s+as\s+an?\s+export\b`, 'gi'),
  ]
  for (const pattern of patterns) {
    for (const match of taskText.matchAll(pattern)) {
      const name = match[1]!
      if (STOP_NAMES.has(name.toLowerCase())) continue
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

type NameRelation =
  | { kind: 'multiply'; factor: number }
  | { kind: 'divide'; divisor: number }
  | { kind: 'negate' }
  | { kind: 'square' }
  | { kind: 'add'; delta: number }

/** Deterministic derivation encoded by the requested export's own name. */
export function namedExportRelation(name: string): NameRelation | null {
  switch (name.toLowerCase()) {
    case 'doubled': case 'double': case 'twice': case 'twofold': return { kind: 'multiply', factor: 2 }
    case 'tripled': case 'triple': case 'threefold': return { kind: 'multiply', factor: 3 }
    case 'quadrupled': case 'quadruple': case 'fourfold': return { kind: 'multiply', factor: 4 }
    case 'halved': case 'half': return { kind: 'divide', divisor: 2 }
    case 'negated': case 'negate': case 'opposite': case 'inverted': return { kind: 'negate' }
    case 'squared': case 'square': return { kind: 'square' }
    case 'incremented': case 'increment': case 'plusone': case 'successor': return { kind: 'add', delta: 1 }
    case 'decremented': case 'decrement': case 'minusone': case 'predecessor': return { kind: 'add', delta: -1 }
    default: return null
  }
}

function applyRelation(relation: NameRelation, source: number): number {
  switch (relation.kind) {
    case 'multiply': return source * relation.factor
    case 'divide': return source / relation.divisor
    case 'negate': return -source
    case 'square': return source * source
    case 'add': return source + relation.delta
  }
}

/** Literal numeric exports (`export const NAME = <number>`) in one source file. */
export function exportedNumericLiterals(content: string): Record<string, number> {
  const code = stripJsComments(content)
  const literals: Record<string, number> = {}
  for (const match of code.matchAll(/^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(-?(?:0|[1-9]\d*)(?:\.\d+)?)\s*(?:;|$)/gm)) {
    literals[match[1]!] = Number(match[2])
  }
  return literals
}

function witnessTarget(additions: readonly FrozenExportAddition[]): string {
  const sorted = [...additions].sort((left, right) =>
    left.file.localeCompare(right.file) || left.name.localeCompare(right.name))
  return EXPORT_ADDITION_TARGET_PREFIX + sha256Canonical(sorted)
}

/**
 * Freeze additions from the task text against the current tree. Returns null
 * when any requested addition has no deterministic relation or its file does
 * not hold exactly one numeric literal export to derive from.
 */
export function freezeExportAdditionWitness(input: {
  projectRoot: string
  task: string
}): FrozenExportAdditionWitness | null {
  const requested = requestedExportAdditions(input.task)
  if (requested.length === 0) return null
  const byFile = new Map<string, string>()
  let root: string
  try { root = realpathSync.native(input.projectRoot) } catch { return null }
  const additions: FrozenExportAddition[] = []
  for (const item of requested) {
    const relation = namedExportRelation(item.name)
    if (!relation) return null
    let literals = byFile.get(item.file)
    if (literals === undefined) {
      let content: string
      try { content = readFileSync(join(root, item.file), 'utf8') } catch { return null }
      const found = exportedNumericLiterals(content)
      const entries = Object.entries(found)
      if (entries.length !== 1) return null
      literals = `${entries[0]![0]}\0${entries[0]![1]}`
      byFile.set(item.file, literals)
    }
    const [sourceName, rawValue] = literals.split('\0')
    const sourceValue = Number(rawValue)
    if (!Number.isFinite(sourceValue)) return null
    additions.push({
      name: item.name,
      file: item.file,
      sourceName: sourceName!,
      sourceValue,
      expected: applyRelation(relation, sourceValue),
    })
  }
  return { target: witnessTarget(additions), additions }
}

/** Provenance record carrying the frozen additions for completion-time checks. */
export function exportAdditionFreezeRef(witness: FrozenExportAdditionWitness): string {
  const payload = Buffer.from(JSON.stringify(witness), 'utf8').toString('base64url')
  return `${EXPORT_ADDITION_FREEZE_REF_PREFIX}${payload}`
}

/** Decode and shape-check the frozen witness recorded at admission. */
export function frozenExportAdditionWitness(
  records: readonly TaskContractProvenanceRecord[],
): FrozenExportAdditionWitness | null {
  const record = records.find(item => item.ref.startsWith(EXPORT_ADDITION_FREEZE_REF_PREFIX))
  if (!record) return null
  try {
    const decoded: unknown = JSON.parse(
      Buffer.from(record.ref.slice(EXPORT_ADDITION_FREEZE_REF_PREFIX.length), 'base64url').toString('utf8'))
    if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) return null
    const witness = decoded as FrozenExportAdditionWitness
    if (typeof witness.target !== 'string' || !witness.target.startsWith(EXPORT_ADDITION_TARGET_PREFIX)) return null
    if (!Array.isArray(witness.additions) || witness.additions.length === 0) return null
    for (const item of witness.additions) {
      if (item === null || typeof item !== 'object') return null
      if (![item.name, item.file, item.sourceName].every(value => typeof value === 'string')
        || !Number.isFinite(item.sourceValue) || !Number.isFinite(item.expected)) return null
      if (!normalizeAdditionPath(item.file) || item.file !== normalizeAdditionPath(item.file)) return null
      const relation = namedExportRelation(item.name)
      if (!relation || applyRelation(relation, item.sourceValue) !== item.expected) return null
    }
    if (witnessTarget(witness.additions) !== witness.target) return null
    return witness
  } catch { return null }
}

function literalsIntact(witness: FrozenExportAdditionWitness, projectRoot: string): boolean {
  let root: string
  try { root = realpathSync.native(projectRoot) } catch { return false }
  for (const item of witness.additions) {
    let content: string
    try { content = readFileSync(join(root, item.file), 'utf8') } catch { return false }
    if (exportedNumericLiterals(content)[item.sourceName] !== item.sourceValue) return false
  }
  return true
}

/** Import each addition's module once in a fresh host process; numeric values only. */
function observedExportValues(
  witness: FrozenExportAdditionWitness,
  projectRoot: string,
): Record<string, number | null> | null {
  let root: string
  try { root = realpathSync.native(projectRoot) } catch { return null }
  const byFile = new Map<string, string[]>()
  for (const item of witness.additions) {
    const names = byFile.get(item.file) ?? []
    names.push(item.name)
    byFile.set(item.file, names)
  }
  const files: Record<string, string[]> = Object.fromEntries(byFile)
  const urls: Record<string, string> = {}
  for (const file of Object.keys(files)) urls[file] = pathToFileURL(join(root, file)).href
  const program = `
const files = ${JSON.stringify(files)};
const urls = ${JSON.stringify(urls)};
const out = {};
for (const [file, names] of Object.entries(files)) {
  const mod = await import(urls[file]);
  for (const name of names) out[file + '\\0' + name] = typeof mod[name] === 'number' ? mod[name] : null;
}
process.stdout.write(JSON.stringify(out));
`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
    cwd: root,
    timeout: 10_000,
    maxBuffer: 1_048_576,
    encoding: 'utf8',
    env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '' },
  })
  if (result.status !== 0 || typeof result.stdout !== 'string') return null
  try {
    const decoded: unknown = JSON.parse(result.stdout)
    if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) return null
    return decoded as Record<string, number | null>
  } catch { return null }
}

/**
 * True only when every frozen literal still holds in the candidate tree and a
 * fresh host import observes exactly the derived expected value per addition.
 */
export function exportAdditionBehaviorObserved(input: {
  witness: FrozenExportAdditionWitness
  projectRoot: string
}): boolean {
  if (!literalsIntact(input.witness, input.projectRoot)) return false
  const observed = observedExportValues(input.witness, input.projectRoot)
  if (!observed) return false
  return input.witness.additions.every(item => observed[`${item.file}\0${item.name}`] === item.expected)
}
