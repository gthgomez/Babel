import { createHash } from 'node:crypto'
import { parse } from 'acorn'
import type { ReadObservationCoverage } from '../../services/readDelivery.js'

// Only literal, ordered identifiers are machine-comparable. Do not attempt to
// grade explanations, lists or arbitrary prose with the identifier matcher.
const events = [
  /\bfail(?:ed|ing|ures?|s)?\b/i,
  /\berrors?\b/i,
  /\bwarn(?:ing)?s?\b/i,
  /\b(?:pass(?:ed|ing)?|success(?:ful)?)\b/i,
]

function identifierRequest(task: string): { last: boolean, event: RegExp } | undefined {
  if (!/\b(?:id|identifier)\b/i.test(task) ||
      !/\b(?:logs?|traces?|reports?|files?)\b|\b[\w.-]+\.[a-z][a-z0-9]{0,7}\b/i.test(task)) return
  const first = /\b(?:first|earliest|initial)\b/i.test(task)
  const last = /\b(?:last|latest|final|most recent)\b/i.test(task)
  if (first === last) return
  const kinds = events.filter(pattern => pattern.test(task))
  return kinds.length === 1 ? { last, event: kinds[0]! } : undefined
}

// Prefer a code containing both letters and digits to bare line numbers or
// timestamps. Without a unique literal, the check cannot support success.
function identifierDigest(text: string): string | undefined {
  const codes = new Set<string>()
  const numbers = new Set<string>()
  for (const match of text.matchAll(/[\w-]+/g)) {
    const word = match[0]
    if (word.length > 128 || !/\d/.test(word)) continue
    if (/[a-z]/i.test(word)) codes.add(word)
    else if (/^\d+$/.test(word)) numbers.add(word)
    if (codes.size > 1) return
  }
  const ids = codes.size ? codes : numbers
  if (ids.size !== 1) return
  return digest([...ids][0]!)
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function exportRequest(task: string): boolean {
  return /\b(?:what|which|find|identify|report|tell|give|show|check)\b/i.test(task) &&
    /\b(?:exports?|exported|values?|constants?|what(?:'s| is) in)\b/i.test(task) &&
    /\.[cm]?[jt]sx?\b/i.test(task) && !/\b(?:names? only|only (?:the )?names?)\b/i.test(task)
}

type ExportFact = { name: string, value: string, kind: 'number' | 'string' | 'boolean' | 'null', integer?: boolean }
function scalarDigest(value: string | number | boolean | null): string {
  return digest(Object.is(value, -0) ? '-0' : JSON.stringify(value))
}

const negativeClaim = /\b(?:(?:does\s+not|doesn['’]t|never)\s+export|(?:is|was)\s+not|(?:is|was)n['’]t)\b/i

// Limit this comparison to one unambiguous, immutable scalar export. Do not
// execute code, infer values from comments, or evaluate arbitrary expressions.
function singleExport(source: string): ExportFact | undefined {
  try {
    const program = parse(source, { ecmaVersion: 'latest', sourceType: 'module' })
    const [statement] = program.body
    if (program.body.length !== 1 || statement?.type !== 'ExportNamedDeclaration') return
    const decl = statement.declaration
    if (decl?.type !== 'VariableDeclaration' || decl.kind !== 'const' || decl.declarations.length !== 1) return
    const [binding] = decl.declarations
    if (binding?.id.type !== 'Identifier') return
    const init = binding.init
    const negative = init?.type === 'UnaryExpression' && init.operator === '-'
    const literal = negative ? init.argument : init
    if (literal?.type !== 'Literal') return
    const value = literal.value
    const name = digest(binding.id.name)
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return
      return { name, value: scalarDigest(negative ? -value : value), kind: 'number', integer: Number.isInteger(value) }
    }
    if (negative || (typeof value !== 'string' && typeof value !== 'boolean' && value !== null)) return
    return { name, value: scalarDigest(value), kind: value === null ? 'null' : typeof value === 'string' ? 'string' : 'boolean' }
  } catch { return }
}

function matchesExport(fact: ExportFact, answer: string, task: string): boolean {
  // Paths are citations, not declarations. A file named after the binding
  // must not count as mentioning its name or value.
  const text = answer.replace(/[\w./-]+\.[cm]?[jt]sx?\b(?::\d+)?/gi, '')
  if (negativeClaim.test(text) || /\d\s*[-+*/]\s*\d/.test(text)) return false
  if (!Array.from(text.matchAll(/[\w$]+/g)).some(m => digest(m[0]) === fact.name)) return false
  // Quoted string contents are data, not type claims. A correct value cannot
  // compensate for an omitted requested type or contradictory explicit type.
  const prose = text.replace(/"[^"\n]*"|'[^'\n]*'/g, '')
  const types = prose.match(/\b(?:number|numeric|integer|float|decimal|string|boolean|bool|null|undefined|bigint|symbol|object|array|function)\b/gi) ?? []
  if (!types.length && /\b(?:data[ -]?)?type(?:s|of)?\b/i.test(task)) return false
  for (const type of types) {
    const token = type.toLowerCase()
    if (token === fact.kind || (token === 'bool' && fact.kind === 'boolean')) continue
    if (fact.kind === 'number' && (['numeric', 'float', 'decimal'].includes(token) || (token === 'integer' && fact.integer))) continue
    if (fact.kind === 'null' && token === 'object' && /\btypeof\b/i.test(task)) continue
    return false
  }
  const values = new Set<string>()
  for (const match of text.matchAll(/"([^"\n]*)"|'([^'\n]*)'|(?<![\w$])(?:true|false|null|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)(?![\w$])/gi)) {
    const quoted = match[1] ?? match[2]
    if (quoted !== undefined) {
      if (digest(quoted) !== fact.name) values.add(scalarDigest(quoted))
    } else {
      const token = match[0].toLowerCase()
      if (/^(?:true|false|null)$/.test(token)) values.add(digest(token))
      else if (Number.isFinite(Number(token))) values.add(scalarDigest(Number(token)))
      else return false
    }
    if (values.size > 1) return false
  }
  if (values.size) return values.has(fact.value)
  return Array.from(text.matchAll(/\x60([^\x60\n]+)\x60/g)).some(m => scalarDigest(m[1]!) === fact.value)
}

// Never serialize file excerpts, answer tokens or digests to the journal.
const witnessed = new WeakMap<ReadObservationCoverage, { last: boolean, event: RegExp, digest: string }>()
const exportsSeen = new WeakMap<ReadObservationCoverage, ExportFact>()

/** Capture the first or last matching row in the delivered contiguous boundary only. */
export function observeLiteral(task: string, coverage: ReadObservationCoverage,
    head: readonly string[], tail?: readonly string[]): void {
  if (coverage.completeFile && exportRequest(task)) {
    const fact = singleExport(head.join('\n'))
    if (fact) exportsSeen.set(coverage, fact)
  }
  const request = identifierRequest(task)
  if (!request || (request.last ? !coverage.reachesEnd : coverage.startLine !== 1)) return
  // A clipped first line can end mid-token. A byte-capped prefix with
  // several returned rows still has a checked beginning.
  if (!request.last && coverage.byteTruncated && (!tail || head.length < 2)) return
  const lines = request.last && tail ? tail : head
  const matches = (line: string) => request.event.test(line)
  const row = (request.last ? [...lines].reverse() : lines).find(matches)
  const digest = row && identifierDigest(row)
  if (digest) witnessed.set(coverage, { ...request, digest })
}

/** Veto an unsupported literal answer using current, successful host reads only. */
export function matchesRequestedLiteral(task: string, answer: string,
    currentReads: readonly { readCoverage?: ReadObservationCoverage }[]): boolean {
  const request = identifierRequest(task)
  if (exportRequest(task) && currentReads.length) {
    if (!currentReads.some(read => read.readCoverage?.completeFile)) return false
    for (const { readCoverage } of currentReads) {
      const fact = readCoverage && exportsSeen.get(readCoverage)
      if (fact && !matchesExport(fact, answer, task)) return false
    }
  }
  if (!request) return true
  const actual = identifierDigest(answer)
  if (!actual || negativeClaim.test(answer)) return false
  const matches = new Set<string>()
  for (const { readCoverage } of currentReads) {
    const fact = readCoverage && witnessed.get(readCoverage)
    if (fact && fact.last === request.last && fact.event === request.event) matches.add(fact.digest)
  }
  return matches.size === 1 && matches.has(actual)
}
