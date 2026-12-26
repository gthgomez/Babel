/**
 * Host-observed behavioral witness with project-test sensitivity.
 *
 * A concrete behavioral goal ("Fix src/value.mjs so value is 2") is certified
 * only when two independent facts hold on the candidate revision:
 *  1. a bounded host Node probe imports the named module and observes the exact
 *     stated value or call result, and
 *  2. the project's already-authorized verifier goes red on a disposable
 *     single-behavior mutation of that module (so a green project suite is
 *     actually sensitive to the stated behavior, not merely exit 0).
 *
 * Additive derived exports under compatibility wording are observed directly
 * against the frozen public API surface: there is no pre-existing test duty
 * for a newly introduced export, so host observation plus preservation plus a
 * green verifier is the proof.
 *
 * Everything is fail-closed: ambiguous prose, unresolvable paths, non-literal
 * expectations, ambiguous mutations or execution errors admit no witness.
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, type Dirent } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sha256Canonical } from '../acceptance/canonical.js'
import type { TaskContractProvenanceRecord } from './taskContract.js'
import {
  frozenPublicApiSurfaceForWitness, publicApiPreservationViolation,
  requestedExportNames, splitPublicApiPreservationStatement,
} from './publicApiPreservation.js'

export const HOST_BEHAVIOR_WITNESS_TARGET_PREFIX = 'babel:host-behavior:v1:'
export const HOST_BEHAVIOR_WITNESS_REF_PREFIX = 'babel:host-behavior-witness:v1:'

export type BehaviorLiteral = number | string | boolean | null

export interface BehaviorExpectation {
  modulePath: string
  symbol: string
  kind: 'property' | 'call' | 'additive_export'
  args?: readonly BehaviorLiteral[]
  expected: BehaviorLiteral
  /** Whether the frozen project verifier must detect a violation of this behavior. */
  requireProjectTestSensitivity: boolean
}

export interface HostBehaviorWitness {
  target: string
  command: string
  expectation: BehaviorExpectation
  /** Frozen baseline literal used to derive an additive export's expectation. */
  baselineLiteral?: { name: string; value: number }
}

const NUMBER = String.raw`-?(?:0|[1-9]\d*)(?:\.\d+)?`
const STRING_LITERAL = String.raw`'(?:[^'\\\r\n]|\\.)*'|"(?:[^"\\\r\n]|\\.)*"`
const LITERAL = String.raw`(?:${NUMBER}|${STRING_LITERAL}|true|false|null)`
const PATH = String.raw`(?:(?:[\w.-]+\/)*[\w.-]+\.[cm]?js)`
const SYMBOL = String.raw`[A-Za-z_$][\w$]*`
const VERB = String.raw`(?:fix|repair|change|update|make|ensure|set|adjust|tweak|add|create|introduce)`
const CALL_EXPECTATION = new RegExp(
  '^' + String.raw`(?:please\s+)?(?:${VERB})\s+(?:the\s+)?` +
  String.raw`(?<quote>` + '`' + String.raw`?)(?<path>${PATH})\k<quote>\s+so\s+(?:it\s+)?` +
  String.raw`(?<quote2>` + '`' + String.raw`?)(?<symbol>${SYMBOL})\k<quote2>` +
  String.raw`\(\s*(?<args>${NUMBER}(?:\s*,\s*${NUMBER})*)?\s*\)\k<quote2>` +
  String.raw`\s+(?:to\s+return|returns?|equals?)\s+(?<expected>${LITERAL})[.!]?$`,
  'i',
)
const PROPERTY_EXPECTATION = new RegExp(
  '^' + String.raw`(?:please\s+)?(?:${VERB})\s+(?:the\s+)?` +
  String.raw`(?<quote>` + '`' + String.raw`?)(?<path>${PATH})\k<quote>\s+so\s+` +
  String.raw`(?:it\s+)?(?:exports?\s+(?:the\s+(?:constant\s+)?)?)?` +
  String.raw`(?<quote2>` + '`' + String.raw`?)(?<symbol>${SYMBOL})\k<quote2>` +
  String.raw`\s+(?:so\s+)?(?:it\s+)?(?:is|to\s+be|equals?|comes?\s+out\s+to|comes?\s+out\s+as)\s+` +
  String.raw`(?<expected>${LITERAL})[.!]?$`,
  'i',
)
const SET_TO_EXPECTATION = new RegExp(
  '^' + String.raw`(?:please\s+)?(?:${VERB})\s+(?:the\s+)?` +
  String.raw`(?<phrase>[a-z][\w -]{0,60}?)\s+(?:in|of|inside)\s+` +
  String.raw`(?<quote>` + '`' + String.raw`?)(?<path>${PATH})\k<quote>` +
  String.raw`\s+to\s+(?<expected>${LITERAL})[.!]?$`,
  'i',
)
const ADDITIVE_EXPORT = new RegExp(
  '^' + String.raw`(?:please\s+)?(?:add|create|introduce)\s+(?:an?|the)\s+` +
  String.raw`(?<quote>` + '`' + String.raw`?)(?<symbol>${SYMBOL})\k<quote>\s+export\s+` +
  String.raw`(?:to|in|from)\s+(?<pathQuote>` + '`' + String.raw`?)(?<path>${PATH})\k<pathQuote>[.!]?$`,
  'i',
)

/** Decode only ordinary JavaScript literal values; unsupported forms stay unbound. */
export function parseBehaviorLiteral(raw: string): BehaviorLiteral | undefined {
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (raw === 'null') return null
  if (raw.startsWith("'") || raw.startsWith('"')) {
    const quote = raw[0]
    if (raw.at(-1) !== quote) return undefined
    let value = ''
    for (let index = 1; index < raw.length - 1; index += 1) {
      const char = raw[index]!
      if (char !== '\\') { value += char; continue }
      const escaped = raw[++index]
      if (escaped === undefined) return undefined
      const simple: Record<string, string> = {
        n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '0': '\0',
        '\\': '\\', "'": "'", '"': '"', '`': '`',
      }
      if (escaped in simple) { value += simple[escaped]!; continue }
      return undefined
    }
    return value
  }
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw)) return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}

function normalizePath(value: string): string | undefined {
  const normalized = posix.normalize(value.replace(/\\/g, '/').replace(/^\.\//, ''))
  if (!normalized || normalized.startsWith('../') || normalized.includes('/../') || posix.isAbsolute(normalized)) return undefined
  return normalized
}

function readBoundedModule(root: string, relativePath: string): string | undefined {
  try {
    const absolute = realpathSync.native(join(root, relativePath))
    if (relative(root, absolute).replaceAll('\\', '/').startsWith('../')) return undefined
    const stat = statSync(absolute)
    if (!stat.isFile() || stat.size > 256_000) return undefined
    return readFileSync(absolute, 'utf8')
  } catch { return undefined }
}

function exportedNumericLiterals(content: string): Record<string, number> {
  const literals: Record<string, number> = {}
  const pattern = /^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(-?(?:0|[1-9]\d*)(?:\.\d+)?)\s*[;\n]/gm
  for (const match of content.matchAll(pattern)) {
    const value = Number(match[2]!)
    if (Number.isFinite(value)) literals[match[1]!] = value
  }
  return literals
}

function namedRelation(name: string): ((source: number) => number) | undefined {
  const lower = name.toLowerCase()
  if (/^(?:doubled|double|twice|twofold)$/.test(lower)) return value => value * 2
  if (/^(?:tripled|triple|threefold)$/.test(lower)) return value => value * 3
  if (/^(?:quadrupled|quadruple|fourfold)$/.test(lower)) return value => value * 4
  if (/^(?:halved|half)$/.test(lower)) return value => value / 2
  if (/^(?:negated|negate|opposite|inverted)$/.test(lower)) return value => -value
  if (/^(?:squared|square)$/.test(lower)) return value => value * value
  if (/^(?:incremented|increment|plusone|successor)$/.test(lower)) return value => value + 1
  if (/^(?:decremented|decrement|minusone|predecessor)$/.test(lower)) return value => value - 1
  return undefined
}

function stripPreservationClauses(text: string): string[] {
  const split = splitPublicApiPreservationStatement(text)
  return split ? split.behaviors : [text.trim()]
}

/**
 * Derive one unambiguous literal behavioral expectation from a behavior clause.
 * Non-literal or multi-interpretation requests stay unbound (fail closed).
 */
export function parseBehaviorExpectation(
  description: string,
  options: {
    projectRoot?: string
    records?: readonly TaskContractProvenanceRecord[]
  } = {},
): { expectation: BehaviorExpectation; baselineLiteral?: { name: string; value: number } } | undefined {
  type Parsed = { expectation: BehaviorExpectation; baselineLiteral?: { name: string; value: number } }
  const matches: Parsed[] = stripPreservationClauses(description).flatMap((clause): Parsed[] => {
    const trimmed = clause.trim().replace(/^(?:ACTION:\s*)?/i, '')
    const call = CALL_EXPECTATION.exec(trimmed)?.groups
    if (call) {
      const expected = parseBehaviorLiteral(call.expected!)
      const args = call.args ? call.args.split(',').map(item => parseBehaviorLiteral(item.trim())) : []
      const modulePath = normalizePath(call.path!)
      if (expected === undefined || args.some(arg => arg === undefined) || !modulePath) return []
      return [{
        expectation: { modulePath, symbol: call.symbol!, kind: 'call' as const, args: args as BehaviorLiteral[],
          expected, requireProjectTestSensitivity: true },
      }]
    }
    const property = PROPERTY_EXPECTATION.exec(trimmed)?.groups
    if (property) {
      const expected = parseBehaviorLiteral(property.expected!)
      const modulePath = normalizePath(property.path!)
      if (expected === undefined || !modulePath) return []
      return [{
        expectation: { modulePath, symbol: property.symbol!, kind: 'property' as const,
          expected, requireProjectTestSensitivity: true },
      }]
    }
    const additive = ADDITIVE_EXPORT.exec(trimmed)?.groups
    if (additive && options.projectRoot && options.records) {
      const frozen = frozenPublicApiSurfaceForWitness(options.records)
      if (!frozen || frozen.corrupt || frozen.mode !== 'compatible') return []
      if (!requestedExportNames(description).includes(additive.symbol!)) return []
      const modulePath = normalizePath(additive.path!)
      const content = modulePath ? readBoundedModule(options.projectRoot, modulePath) : undefined
      const relation = namedRelation(additive.symbol!)
      const literals = content ? Object.entries(exportedNumericLiterals(content)) : []
      if (!modulePath || !relation || literals.length !== 1) return []
      const [name, value] = literals[0]!
      const expected = relation(value!)
      if (!Number.isFinite(expected)) return []
      return [{
        expectation: { modulePath, symbol: additive.symbol!, kind: 'additive_export' as const,
          expected, requireProjectTestSensitivity: false },
        baselineLiteral: { name: name!, value: value! },
      }]
    }
    const setTo = SET_TO_EXPECTATION.exec(trimmed)?.groups
    if (setTo && options.projectRoot) {
      const expected = parseBehaviorLiteral(setTo.expected!)
      const modulePath = normalizePath(setTo.path!)
      const content = modulePath ? readBoundedModule(options.projectRoot, modulePath) : undefined
      // Match a plain-English noun phrase ("the tax rate") to a unique exported
      // literal via its camelCase identifier. Never guess between several exports.
      const words = setTo.phrase!.replace(/^(?:the|its|our|this|that)\s+/i, '').split(/[^A-Za-z0-9]+/).filter(Boolean)
      const camel = words[0]?.toLowerCase() + words.slice(1).map(word => word[0]!.toUpperCase() + word.slice(1).toLowerCase()).join('')
      const literals = content ? Object.entries(exportedNumericLiterals(content)) : []
      if (expected === undefined || !camel || literals.length !== 1 || literals[0]![0] !== camel) return []
      return [{
        expectation: { modulePath: modulePath!, symbol: camel, kind: 'property' as const,
          expected, requireProjectTestSensitivity: true },
      }]
    }
    return []
  })
  return matches.length === 1 ? matches[0] : undefined
}

/** Freeze a witness from a trusted criterion command and the current baseline. */
export function freezeHostBehaviorWitness(input: {
  projectRoot: string
  criterion: string
  task: string
  records: readonly TaskContractProvenanceRecord[]
  command: string
}): HostBehaviorWitness | undefined {
  const parsed = parseBehaviorExpectation(input.criterion, {
    projectRoot: input.projectRoot, records: input.records,
  })
  if (!parsed) return undefined
  const root = (() => { try { return realpathSync.native(input.projectRoot) } catch { return undefined } })()
  if (!root || !readBoundedModule(root, parsed.expectation.modulePath)) return undefined
  if (parsed.expectation.kind === 'additive_export') {
    if (publicApiPreservationViolation({
      records: input.records, projectRoot: root, requestedExports: requestedExportNames(input.task),
    }) !== null) return undefined
  }
  const body = {
    command: input.command,
    expectation: parsed.expectation,
    ...(parsed.baselineLiteral ? { baselineLiteral: parsed.baselineLiteral } : {}),
  }
  return { ...body, target: HOST_BEHAVIOR_WITNESS_TARGET_PREFIX + sha256Canonical(body) }
}

/** Reconstruct the exact frozen witness from a contract's provenance records. */
export function witnessFromProvenance(
  records: readonly TaskContractProvenanceRecord[],
): HostBehaviorWitness | undefined {
  const record = records.find(item => item.ref.startsWith(HOST_BEHAVIOR_WITNESS_REF_PREFIX))
  if (!record) return undefined
  try {
    const payload = record.ref.slice(HOST_BEHAVIOR_WITNESS_REF_PREFIX.length)
    const separator = payload.indexOf(':')
    if (separator <= 0) return undefined
    const expectedTarget = HOST_BEHAVIOR_WITNESS_TARGET_PREFIX + payload.slice(0, separator)
    const decoded: unknown = JSON.parse(Buffer.from(payload.slice(separator + 1), 'base64url').toString('utf8'))
    if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) return undefined
    const body = decoded as Omit<HostBehaviorWitness, 'target'>
    if (typeof body.command !== 'string' || body.expectation === null || typeof body.expectation !== 'object') return undefined
    return sha256Canonical(body) === payload.slice(0, separator)
      ? { ...body, target: expectedTarget }
      : undefined
  } catch { return undefined }
}

/** Encode the frozen witness as a self-verifying contract provenance record. */
export function witnessProvenanceRef(witness: HostBehaviorWitness): string {
  const { target: _target, ...body } = witness
  const payload = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url')
  return `${HOST_BEHAVIOR_WITNESS_REF_PREFIX}${sha256Canonical(body)}:${payload}`
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env['NODE_TEST_CONTEXT']
  return env
}

function sentinelFor(expected: BehaviorLiteral): string {
  if (typeof expected === 'number') return expected === 999 ? '998' : '999'
  if (typeof expected === 'string') return JSON.stringify('__babel_behavior_mutation__')
  if (typeof expected === 'boolean') return String(!expected)
  return 'undefined'
}

/**
 * Execute a bounded host probe on the candidate module. No shell, no network,
 * no ambient credentials; exits 0 only on exact Object.is equality.
 */
export function observeBehaviorProbe(
  root: string,
  expectation: BehaviorExpectation,
): boolean {
  let absolute: string
  try {
    const resolved = realpathSync.native(join(root, expectation.modulePath))
    if (relative(root, resolved).replaceAll('\\', '/').startsWith('../')) return false
    absolute = resolved
  } catch { return false }
  const probe = [
    'const expected = ' + JSON.stringify(expectation.expected) + ';',
    'const mod = await import(' + JSON.stringify(pathToFileURL(absolute).href) + ');',
    'const symbol = ' + JSON.stringify(expectation.symbol) + ';',
    'let actual;',
    expectation.kind === 'call'
      ? 'if (typeof mod[symbol] !== "function") process.exit(8); actual = mod[symbol](...' +
        JSON.stringify(expectation.args ?? []) + ');'
      : 'actual = mod[symbol];',
    'if (!Object.is(actual, expected)) process.exit(7);',
  ].join('\n')
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: root, encoding: 'utf8', timeout: 10_000, maxBuffer: 262_144, env: cleanEnv(),
  })
  return !result.error && result.status === 0
}

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'coverage', 'runs', 'artifacts',
  'runtime', 'vendor', '.next', '.turbo', '.cache',
])
const MAX_FILES = 400
const MAX_FILE_BYTES = 2_000_000

function snapshotTree(root: string): string | undefined {
  let snapshot: string
  try { snapshot = mkdtempSync(join(tmpdir(), 'babel-behavior-verify-')) } catch { return undefined }
  try {
    let count = 0
    const pending: string[] = ['']
    while (pending.length > 0 && count < MAX_FILES) {
      const rel = pending.pop()!
      const source = rel ? join(root, rel) : root
      let entries: Dirent[]
      try { entries = readdirSync(source, { withFileTypes: true }) } catch {
        rmSync(snapshot, { recursive: true, force: true })
        return undefined
      }
      for (const entry of entries) {
        if (entry.name === 'node_modules' && !rel) {
          try { symlinkSync(join(root, 'node_modules'), join(snapshot, 'node_modules'), 'dir') } catch { /* optional */ }
          continue
        }
        if (entry.isSymbolicLink()) continue
        const child = rel ? `${rel}/${entry.name}` : entry.name
        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) pending.push(child)
          continue
        }
        if (!entry.isFile() || count >= MAX_FILES) continue
        try {
          if (statSync(join(source, entry.name)).size > MAX_FILE_BYTES) continue
          mkdirSync(join(snapshot, child, '..'), { recursive: true })
          copyFileSync(join(source, entry.name), join(snapshot, child))
          count += 1
        } catch { /* fail closed on unreadable entry */ }
      }
    }
    return count > 0 ? snapshot : (rmSync(snapshot, { recursive: true, force: true }), undefined)
  } catch {
    rmSync(snapshot, { recursive: true, force: true })
    return undefined
  }
}

/**
 * Replace exactly one literal initializer or return expression with a
 * same-typed sentinel. Ambiguity or unsupported syntax fails closed.
 */
export function mutateModuleForExpectation(content: string, expectation: BehaviorExpectation): string | undefined {
  const sentinel = sentinelFor(expectation.expected)
  const symbol = expectation.symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (expectation.kind === 'call') {
    const fn = new RegExp(`^([ \\t]*export[ \\t]+function[ \\t]+${symbol}[ \\t]*\\([^)]*\\)[ \\t]*\\{)([^{}]{0,4000})(\\})`, 'm')
      .exec(content)
    if (fn) {
      const body = fn[2]!
      const returns = [...body.matchAll(/[ \t\n]*return[ \t]+([^;\r\n}]+)[ \t]*;?/g)]
      if (returns.length !== 1) return undefined
      const only = returns[0]!
      const raw = only[0]!
      const start = fn.index! + fn[1]!.length + only.index!
      const indent = raw.slice(0, raw.indexOf('return'))
      const trail = /[ \t]*;?[ \t]*$/.exec(raw)?.[0] ?? ''
      return content.slice(0, start) + `${indent}return ${sentinel}${trail}` +
        content.slice(start + raw.length)
    }
    const arrow = new RegExp(`^([ \\t]*export[ \\t]+(?:const|let|var)[ \\t]+${symbol}[ \\t]*=[ \\t]*(?:async[ \\t]*)?\\([^)]*\\)[ \\t]*=>[ \\t]*)([^;\\r\\n]{1,400})`, 'm')
      .exec(content)
    if (!arrow) return undefined
    return content.slice(0, arrow.index! + arrow[1]!.length) + sentinel +
      content.slice(arrow.index! + arrow[0]!.length)
  }
  const declarations = [...content.matchAll(new RegExp(`^[ \\t]*export[ \\t]+(?:const|let|var|function|class)[ \\t]+${symbol}\\b`, 'gm'))]
  if (declarations.length !== 1) return undefined
  const declaration = new RegExp(`^([ \\t]*export[ \\t]+(?:const|let|var)[ \\t]+${symbol}[ \\t]*=[ \\t]*)([^;\\r\\n]{1,400})`, 'm')
    .exec(content)
  if (!declaration) return undefined
  return content.slice(0, declaration.index! + declaration[1]!.length) + sentinel +
    content.slice(declaration.index! + declaration[0]!.length)
}

function runFrozenVerifier(root: string, command: string): number | null {
  const shell = process.platform === 'win32' ? 'cmd.exe' : 'sh'
  const args = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command]
  const result = spawnSync(shell, args, {
    cwd: root, encoding: 'utf8', timeout: 15_000, maxBuffer: 512_000, env: cleanEnv(),
  })
  return result.error ? null : result.status
}

/**
 * Verify the candidate on the host and, for in-place behavior goals, prove
 * that the frozen project verifier detects a single-behavior violation.
 */
export function observeHostBehaviorWitness(input: {
  projectRoot: string
  witness: HostBehaviorWitness
  records?: readonly TaskContractProvenanceRecord[]
}): boolean {
  const { witness } = input
  let root: string
  try { root = realpathSync.native(input.projectRoot) } catch { return false }
  if (!observeBehaviorProbe(root, witness.expectation)) return false
  if (witness.expectation.kind === 'additive_export') {
    if (!input.records || publicApiPreservationViolation({
      records: input.records, projectRoot: root, requestedExports: [witness.expectation.symbol],
    }) !== null) return false
    return true
  }
  if (!witness.expectation.requireProjectTestSensitivity) return true
  const content = readBoundedModule(root, witness.expectation.modulePath)
  if (content === undefined) return false
  const mutated = mutateModuleForExpectation(content, witness.expectation)
  if (mutated === undefined || mutated === content) return false
  const snapshot = snapshotTree(root)
  if (!snapshot) return false
  try {
    const target = join(snapshot, witness.expectation.modulePath)
    if (!resolve(snapshot, witness.expectation.modulePath).startsWith(resolve(snapshot))) return false
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, mutated)
    // The mutation must be observable by the host probe before the verifier runs.
    if (observeBehaviorProbe(snapshot, witness.expectation)) return false
    const exit = runFrozenVerifier(snapshot, witness.command)
    return exit !== null && exit !== 0
  } finally {
    rmSync(snapshot, { recursive: true, force: true })
  }
}
