/**
 * Host-observed additive-export witness.
 *
 * An explicitly requested additive export ("Add a doubled export to
 * src/value.mjs") can be certified only when its *behavior* is established on
 * the candidate tree, not merely its name. This module freezes a deterministic
 * relation between the requested export and an unambiguous frozen literal
 * export in the same file, then evaluates the candidate module in a fresh
 * host Node process to compare the actual exported value against the expected
 * transformation.
 *
 * When the request, source literal or relation is ambiguous, no witness is
 * admitted and completion stays partial (fail closed).
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { posix } from 'node:path'
import { pathToFileURL } from 'node:url'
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

/**
 * Host behavioral observation of the requested additive exports. Runs a
 * fresh, bounded Node process against the candidate module (no shell) and
 * verifies:
 *  - the candidate export surface preserves the frozen surface except for
 *    the explicitly requested additions;
 *  - every frozen literal export still has its frozen runtime value;
 *  - every requested export has its derived runtime value.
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
  for (const file of files) {
    const before = frozen.files[file]
    const after = currentSurface.files[file]
    if (before === undefined || after === undefined) return false
    const beforeSet = new Set(before)
    const allowed = new Set(witness.additions.filter(item => item.file === file).map(item => item.name))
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
  const fileUrls: Record<string, string> = {}
  for (const file of files) {
    try { fileUrls[file] = pathToFileURL(`${root}/${file}`).href } catch { return false }
  }
  const uniqueFiles = [...new Set(Object.values(fileUrls))]
  const frozenEntries = Object.entries(witness.frozenLiterals).map(([file, literals]) => ({
    url: fileUrls[file], literals,
  }))
  if (frozenEntries.some(entry => entry.url === undefined)) return false
  const requestKeys = witness.additions.map(item => {
    const value = witness.expected[`${item.file}\0${item.name}`]
    return value === undefined ? null : { url: fileUrls[item.file], name: item.name, value }
  })
  if (requestKeys.some(item => item === null || item.url === undefined)) return false
  const probe = [
    'const frozen = ' + JSON.stringify(frozenEntries) + ';',
    'const requested = ' + JSON.stringify(requestKeys) + ';',
    'for (const entry of frozen) {',
    '  const mod = await import(entry.url);',
    '  for (const [name, value] of Object.entries(entry.literals)) {',
    '    if (!Object.is(mod[name], value)) process.exit(7);',
    '  }',
    '}',
    'for (const item of requested) {',
    '  const mod = await import(item.url);',
    '  if (!Object.is(mod[item.name], item.value)) process.exit(8);',
    '}',
  ].join('\n')
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe, ...uniqueFiles], {
    cwd: root,
    encoding: 'utf8',
    timeout: 10_000,
    env: (() => {
      const env = { ...process.env }
      delete env['NODE_TEST_CONTEXT']
      return env
    })(),
  })
  return result.status === 0
}
