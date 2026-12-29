import { createHash } from 'node:crypto'
import { normalize } from 'node:path'
import { parse, type Expression } from 'acorn'
import { observeShortFile } from './fileAnswerEvidence.js'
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

const modulePath = /\.[cm]?[jt]sx?\b/i
const nameQuestion = /\b(?:(?:names?|identifiers?|symbols?)\s+only|(?:only|just|what|which)\s+(?:(?:the|its|their|export(?:ed)?|constant)\s+)*(?:names?|identifiers?|symbols?)|(?:names?|identifiers?)\s+of|(?:export(?:ed)?|constant)\s+names?|name\s+(?:(?:all|the|its)\s+)*exports?)\b/i

function exportRequest(task: string): boolean {
  if (!/\b(?:what|which|find|identify|report|tell|give|show|check|list|name|enumerate|return|provide)\b/i.test(task) && !nameQuestion.test(task)) return false
  if (modulePath.test(task)) return /\b(?:exports?|exported|values?|constants?|what(?:'s| is) (?:[`'"]?[\w$]+[`'"]? )?(?:in|from))\b/i.test(task)
  // Do not treat a general programming question as a request to inspect
  // a file. A reference to the current module can omit a literal path.
  return /\b(?:exports?|exported)\b/i.test(task) &&
    (nameQuestion.test(task) || /\b(?:this|that|its|it|(?:the|current|selected)\s+(?:file|module)|list|enumerate|(?:is|are|gets?)\s+(?:the\s+)?export(?:ed|s))\b/i.test(task))
}

type ExportFact = { name: string, value: string, kind: 'number' | 'string' | 'boolean' | 'null', integer?: boolean }
function scalarDigest(value: string | number | boolean | null): string {
  return digest(Object.is(value, -0) ? '-0' : JSON.stringify(value))
}

const negativeClaim = /\b(?:(?:does\s+not|doesn['’]t|never)\s+export|(?:is|was)\s+not|(?:is|was)n['’]t)\b/i

type Scalar = Omit<ExportFact, 'name'>
type ExportFacts = { named: Map<string, { declaration: string, fact: ExportFact | undefined }>, wildcard: boolean }

function literal(init: Expression | null | undefined, locals: Map<string, Scalar>): Scalar | undefined {
  if (init?.type === 'Identifier') return locals.get(init.name)
  const negative = init?.type === 'UnaryExpression' && init.operator === '-'
  const node = negative ? init.argument : init
  if (node?.type !== 'Literal') return
  const value = node.value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return
    return { value: scalarDigest(negative ? -value : value), kind: 'number', integer: Number.isInteger(value) }
  }
  if (negative || (typeof value !== 'string' && typeof value !== 'boolean' && value !== null)) return
  return { value: scalarDigest(value), kind: value === null ? 'null' : typeof value === 'string' ? 'string' : 'boolean' }
}

// Resolve top-level immutable literals and local export lists. No code runs,
// and an unresolved binding remains distinct from an absent export.
function exportFacts(source: string): ExportFacts | undefined {
  const named: ExportFacts['named'] = new Map()
  const locals = new Map<string, Scalar>()
  const declarations = new Map<string, string>()
  const expose = (key: string, value?: Scalar, declaration = 'unknown') => {
    const name = digest(key)
    named.set(name, { declaration, fact: value && { name, ...value } })
  }
  let wildcard = false
  try {
    const { body } = parse(source, { ecmaVersion: 'latest', sourceType: 'module' })
    for (const statement of body) {
      const exported = statement.type === 'ExportNamedDeclaration'
      const decl = exported ? statement.declaration : statement
      if (decl?.type === 'VariableDeclaration') {
        for (const binding of decl.declarations) {
          if (binding.id.type !== 'Identifier') {
            if (exported) wildcard = true
            continue
          }
          const value = decl.kind === 'const' ? literal(binding.init, locals) : undefined
          declarations.set(binding.id.name, decl.kind)
          if (value) locals.set(binding.id.name, value)
          if (exported) expose(binding.id.name, value, decl.kind)
        }
      } else if (decl?.type === 'FunctionDeclaration' || decl?.type === 'ClassDeclaration') {
        const kind = decl.type === 'FunctionDeclaration' ? 'function' : 'class'
        declarations.set(decl.id.name, kind)
        if (exported) expose(decl.id.name, undefined, kind)
      } else if (statement.type === 'ExportAllDeclaration') {
        if (!statement.exported) wildcard = true
        else expose(statement.exported.type === 'Identifier' ? statement.exported.name : String(statement.exported.value), undefined, 'namespace')
      } else if (statement.type === 'ExportDefaultDeclaration') {
        const value = statement.declaration
        if (value.type === 'FunctionDeclaration') expose('default', undefined, 'function')
        else if (value.type === 'ClassDeclaration') expose('default', undefined, 'class')
        else expose('default', literal(value, locals), 'default')
      }
    }
    // Export lists can precede the declaration. Re-exports must not borrow a
    // same-named local when the value actually comes from another module.
    for (const statement of body) {
      if (statement.type !== 'ExportNamedDeclaration') continue
      for (const spec of statement.specifiers) {
        const key = spec.exported.type === 'Identifier' ? spec.exported.name : String(spec.exported.value)
        if (!statement.source && spec.local.type === 'Identifier') expose(key, locals.get(spec.local.name), declarations.get(spec.local.name))
        else expose(key)
      }
    }
    return { named, wildcard }
  } catch { return }
}

const citation = /(?<![\w./-])[\w./-]+\.[cm]?[jt]sx?\b(?::\d+)?/gi

// A names-only answer is an exhaustive list. Compare public identifiers,
// not private bindings, declarations in comments, or filename stems.
function matchesNames(facts: ExportFacts, answer: string, question: string): boolean {
  if (facts.wildcard) return false
  const categories = new Set<string>()
  if (/\b(?:constants?|consts?)\b/i.test(question)) categories.add('const')
  if (/\bfunctions?\b/i.test(question)) categories.add('function')
  if (/\bclass(?:es)?\b/i.test(question)) categories.add('class')
  const expected = new Set<string>()
  for (const [name, binding] of facts.named) {
    if (categories.size && binding.declaration === 'unknown') return false
    if (!categories.size || categories.has(binding.declaration)) expected.add(name)
  }
  const list = answer.trim().replace(/^(?:(?:it|(?:this|the) (?:module|file)) exports?\s+|(?:the )?(?:exported )?(?:names?|exports?|constants?|functions?|classes)(?: are| is|:)\s*)/i, '')
    .replace(/^[ \t]*(?:[-*+•]|\d+[.)])\s+/gm, '').replace(/\.$/, '')
  if (!expected.size) return facts.named.size > 0 && /^(?:none|\[\]|no (?:exported )?(?:constants|functions|classes))$/i.test(list)
  const tokens = list.split(/[\s,;\[\]{}*`"'&]+/).filter(Boolean)
  for (const [index, token] of tokens.entries()) {
    if (expected.delete(digest(token))) continue
    if (token !== 'and' || index === 0 || index === tokens.length - 1) return false
  }
  return expected.size === 0
}

function requestedNames(task: string, facts: ExportFacts): Set<string> {
  const prose = task.replace(citation, '')
  const names = new Set<string>()
  if (!/\b(?:each|all|every|both)\b/i.test(prose)) {
    for (const match of prose.matchAll(/\b(?:exported(?:\s+(?:constant|const|variable))?|(?:value|type)\s+of(?:\s+the)?(?:\s+exported)?)\s+[`'"]?([\w$]+)/gi)) {
      if (!/^(?:the|this|that|its|a|an|in|from|by|as|exports?|constants?|const|variables?|classes|functions|names|identifiers|symbols|values|types)$/i.test(match[1]!)) names.add(digest(match[1]!))
    }
    // Follow terse questions about a known symbol, ignoring generic words
    // such as "value" when the user asks for the value of another binding.
    for (const match of prose.matchAll(/[\w$]+/g)) {
      if (/^(?:values?|types?|exports?|constants?)$/i.test(match[0])) continue
      const name = digest(match[0])
      if (facts.named.has(name)) names.add(name)
    }
  }
  return names
}

function matchesExports(facts: ExportFacts | undefined, answer: string, task: string): boolean {
  // A free-form description of an expression can be useful. Unsupported
  // expressions, aliases and parse failures cannot substantiate a literal.
  const text = answer.replace(citation, '')
  const question = task.replace(citation, '')
  const wantsDetails = /\b(?:values?|types?)\b/i.test(question)
  if (!wantsDetails && nameQuestion.test(question)) return !!facts && matchesNames(facts, text, question)
  const literalClaim = /(?:\d|\b(?:true|false|null)\b|["'][^"'\n]*["'])/i.test(text)
  const unresolved = !literalClaim && !/\b(?:value|type)s?\s+of\b/i.test(task)
  if (!facts || !facts.named.size) return unresolved
  const needed = requestedNames(task, facts)
  if (needed.size === 0) {
    if (!wantsDetails && matchesNames(facts, text, question)) return true
    if (facts.wildcard) return unresolved
    for (const name of facts.named.keys()) needed.add(name)
  }
  const mentions: Array<{ name: string, index: number }> = []
  // Ignore an exported name inside another binding's quoted string value.
  const prose = text.replace(/"[^"\n]*"|'[^'\n]*'/g, (token, index: number) =>
    /^\s*(?:[:=]|is\b)/i.test(text.slice(index + token.length)) ? token : ' '.repeat(token.length))
  for (const match of prose.matchAll(/[\w$]+/g)) {
    const name = digest(match[0])
    const after = prose.slice(match.index + match[0].length)
    if (!facts.named.has(name) && /^\s*=(?!=|>)/.test(after)) return false
    if (!facts.named.has(name) || mentions.at(-1)?.name === name) continue
    if (/^(?:value|type)$/i.test(match[0]) && /^\s+of\b/i.test(after)) continue
    mentions.push({ name, index: match.index })
  }
  // Check each answer segment against its own declaration. Matching the set
  // of values alone would accept swapped values, aliases or types.
  for (const [index, mention] of mentions.entries()) {
    const fact = facts.named.get(mention.name)?.fact
    const segment = text.slice(index === 0 ? 0 : mention.index, mentions[index + 1]?.index)
    if (fact ? !matchesExport(fact, segment, task) : !unresolved) return false
    needed.delete(mention.name)
  }
  return needed.size === 0
}

function matchesExport(fact: ExportFact, text: string, task: string): boolean {
  if (negativeClaim.test(text) || /\d\s*[-+*/]\s*\d/.test(text)) return false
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
  if (types.length && /\btype\s+of\b/i.test(task) && !/\b(?:value|constant)s?\b/i.test(task.replace(citation, ''))) return true
  return Array.from(text.matchAll(/\x60([^\x60\n]+)\x60/g)).some(m => scalarDigest(m[1]!) === fact.value)
}

// Never serialize file excerpts, answer tokens or digests to the journal.
const witnessed = new WeakMap<ReadObservationCoverage, { last: boolean, event: RegExp, digest: string }>()
const exportsSeen = new WeakMap<ReadObservationCoverage, ExportFacts | undefined>()

/** Capture the first or last matching row in the delivered contiguous boundary only. */
export function observeLiteral(task: string, coverage: ReadObservationCoverage,
    head: readonly string[], tail?: readonly string[]): void {
  observeShortFile(coverage, head)
  if (coverage.completeFile && exportRequest(task)) {
    exportsSeen.set(coverage, exportFacts(head.join('\n')))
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
    currentReads: readonly { target?: string, readCoverage?: ReadObservationCoverage }[]): boolean {
  const request = identifierRequest(task)
  if (exportRequest(task) && (currentReads.length || !modulePath.test(task) || nameQuestion.test(task))) {
    const modules = currentReads.filter(read => !read.target || /\.[cm]?[jt]sx?$/i.test(read.target))
    if (!modulePath.test(task)) {
      // Multiple reads of one module are valid. Never select a convenient
      // source from several possible modules by comparing the model answer.
      const targets = new Set(modules.map(read => read.target ? normalize(read.target) : read.readCoverage))
      if (targets.size !== 1) return false
    }
    if (!modules.some(read => read.readCoverage?.completeFile)) return false
    for (const { readCoverage } of modules) {
      if (readCoverage?.completeFile &&
          (!exportsSeen.has(readCoverage) || !matchesExports(exportsSeen.get(readCoverage), answer, task))) return false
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
