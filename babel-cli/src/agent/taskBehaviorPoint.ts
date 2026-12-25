/** One observable result of a named export or function, not a general rule. */
export type BehaviorLiteral = number | string | boolean | null
export interface TaskBehaviorPoint {
  symbol: string
  args: BehaviorLiteral[]
  expected: BehaviorLiteral
  /** True when the observation reads an exported binding rather than calling it. */
  property?: true
}

const NUMBER = String.raw`-?(?:0|[1-9]\d*)(?:\.\d+)?`
const SYMBOL = String.raw`[A-Za-z_$][\w$]*`
const DECLARATIVE = /^(?:we|i) need /i
const STRING_LITERAL = String.raw`'(?:[^'\\\r\n]|\\.)*'|"(?:[^"\\\r\n]|\\.)*"`
const LITERAL = String.raw`(?:${NUMBER}|${STRING_LITERAL}|true|false|null)`
const POINT_FRAME = String.raw`(?:fix|repair|change|update|make|ensure|(?:we|i) need)\s+`
const PROSE_POINT = new RegExp(
  '^' + POINT_FRAME + String.raw`(?:the\s+)?(?<quote>\x60?)(?<symbol>${SYMBOL})\k<quote>(?:\s+function)?` +
  String.raw`\s+(?:so\s+it\s+returns|to\s+return|returns)\s+(?<expected>${NUMBER})` +
  String.raw`\s+(?:for\s+(?:a|an)\s+[\w-]+\s+of|when\s+(?:the\s+)?[\w-]+\s+is)\s+(?<input>${NUMBER})[.!]?$`,
  'i',
)
const CALL_POINT = new RegExp(
  '^' + POINT_FRAME + String.raw`(?<quote>\x60?)(?<symbol>${SYMBOL})` +
  String.raw`\(\s*(?<input>${NUMBER}(?:\s*,\s*${NUMBER})*)\s*\)\k<quote>` +
  String.raw`\s+(?:to\s+return|returns|equals?)\s+(?<expected>${NUMBER})[.!]?$`,
  'i',
)
const OBSERVATION_PROPERTY_POINT = new RegExp(
  '^' + POINT_FRAME + String.raw`(?:the\s+)?(?<quote>\x60?)(?<symbol>${SYMBOL})\k<quote>` +
  String.raw`\s+(?:so\s+(?:it\s+)?is|to\s+be|is|equals?)\s+(?<expected>${LITERAL})[.!]?$`,
  'i',
)
const OBSERVATION_EXPORT_POINT = new RegExp(
  '^' + POINT_FRAME + String.raw`(?:it\s+)?exports?\s+(?:the\s+)?(?:constant\s+)?(?<quote>\x60?)(?<symbol>${SYMBOL})\k<quote>` +
  String.raw`\s+(?:as\s+|to\s+(?:be\s+)?|is\s+|equals?\s+)?(?<expected>${LITERAL})[.!]?$`,
  'i',
)
const OBSERVATION_CALL_POINT = new RegExp(
  '^' + POINT_FRAME + String.raw`(?<quote>\x60?)(?<symbol>${SYMBOL})` +
  String.raw`\(\s*(?<input>${LITERAL}(?:\s*,\s*${LITERAL})*)?\s*\)\k<quote>` +
  String.raw`\s+(?:to\s+return|returns|equals?)\s+(?<expected>${LITERAL})[.!]?$`,
  'i',
)
const DIRECT_CALL_EXPECTATION = new RegExp(
  String.raw`^(?<call>\x60?${SYMBOL}\([^()\r\n]*\)\x60?)[ \t]+should[ \t]+return(?=[ \t])`,
  'i',
)

/** Decode only ordinary JavaScript string-literal escapes; unsupported forms stay unbound. */
function parseStringLiteral(raw: string): string | undefined {
  const quote = raw[0]
  if ((quote !== "'" && quote !== '"') || raw.at(-1) !== quote) return undefined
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
    if (escaped === 'x') {
      const hex = raw.slice(index + 1, index + 3)
      if (!/^[0-9a-f]{2}$/i.test(hex)) return undefined
      value += String.fromCharCode(Number.parseInt(hex, 16))
      index += 2
      continue
    }
    if (escaped === 'u') {
      const hex = raw.slice(index + 1, index + 5)
      if (!/^[0-9a-f]{4}$/i.test(hex)) return undefined
      value += String.fromCharCode(Number.parseInt(hex, 16))
      index += 4
      continue
    }
    return undefined
  }
  return value
}

function parseObservationLiteral(raw: string): BehaviorLiteral | undefined {
  const text = raw.trim()
  if (new RegExp(`^${NUMBER}$`).test(text)) {
    const value = Number(text)
    return Number.isFinite(value) ? value : undefined
  }
  if (text === 'true') return true
  if (text === 'false') return false
  if (text === 'null') return null
  return parseStringLiteral(text)
}

/** Split literal arguments without breaking commas inside quoted strings. */
function splitLiteralArguments(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return []
  const text = raw.trim()
  if (!text) return []
  const parts: string[] = []
  let start = 0
  let quote = ''
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!
    if (quote) {
      if (char === '\\') index += 1
      else if (char === quote) quote = ''
      continue
    }
    if (char === "'" || char === '"') { quote = char; continue }
    if (char === ',') {
      parts.push(text.slice(start, index).trim())
      start = index + 1
    }
  }
  if (quote) return undefined
  parts.push(text.slice(start).trim())
  return parts
}

/**
 * Extended literal observations (property reads, exported bindings, and calls
 * with literal numeric/string/boolean/null arguments). Numeric call parsing
 * above stays first so historical point identities and rejection rules remain
 * unchanged.
 */
function observationBehaviorPoint(text: string): TaskBehaviorPoint | undefined {
  const normalized = text.trim().replace(/^please\s+/i, '')
  const property = OBSERVATION_PROPERTY_POINT.exec(normalized)?.groups ??
    OBSERVATION_EXPORT_POINT.exec(normalized)?.groups
  if (property) {
    const expected = parseObservationLiteral(property.expected!)
    if (expected === undefined) return undefined
    return { symbol: property.symbol!, args: [], expected, property: true }
  }
  const call = OBSERVATION_CALL_POINT.exec(normalized)?.groups
  if (!call) return undefined
  const expected = parseObservationLiteral(call.expected!)
  if (expected === undefined) return undefined
  const rawArgs = splitLiteralArguments(call.input)
  if (!rawArgs) return undefined
  const args = rawArgs.map(parseObservationLiteral)
  if (args.some(arg => arg === undefined)) return undefined
  return { symbol: call.symbol!, args: args as BehaviorLiteral[], expected }
}

/** Parse a complete point statement. Trailing domain, conditions or examples stay unbound. */
export function taskBehaviorPoint(text: string): TaskBehaviorPoint | undefined {
  const normalized = text.trim().replace(/^please\s+/i, '')
  const point = (PROSE_POINT.exec(normalized) ?? CALL_POINT.exec(normalized))?.groups
  if (!point) return observationBehaviorPoint(normalized)
  const args = point.input!.split(',').map(Number)
  const expected = Number(point.expected)
  if (![...args, expected].every(Number.isFinite)) return undefined
  return { symbol: point.symbol!, args, expected }
}

const INLINE_CHECK_SUFFIX = /\s+(?:and|then)\s+(?:please\s+)?(?:ensure|make sure)\s+`?npm\s+(?:run\s+)?test`?\s+pass(?:es)?[.!]?\s*$/i
const LEADING_CONTEXT = /^.{1,160}?(?:[—–:;,-]\s*|\.\s+)(?=(?:please\s+)?(?:fix|repair|change|update|make|ensure)\b)/i
const PROHIBITION_CONTEXT = /\b(?:do\s+not|don['’]?t|never|without|must\s+not|should\s+not|preserve|keep)\b/i

/** A verifier-only path qualifier does not change the frozen meaning of historical submissions. */
export function taskBehaviorPointForVerification(text: string): (TaskBehaviorPoint & { modulePath?: string }) | undefined {
  const normalized = text.trim()
    .replace(DIRECT_CALL_EXPECTATION, '$<call> returns')
    .replace(/\b(returns|to return|equals)\s+the value\s+(?=-?\d)/i, '$1 ')
    .replace(INLINE_CHECK_SUFFIX, '')
  const qualifier = /^(?<verb>(?:please\s+)?(?:fix|repair|change|update|make|ensure))\s+(?<quote>`?)(?<path>(?:[\w.-]+\/)*[\w.-]+\.[cm]?js)\k<quote>\s+so\s+(?<call>.+)$/i
    .exec(normalized)?.groups
  const parse = (text: string): (TaskBehaviorPoint & { modulePath?: string }) | undefined => {
    const direct = withoutPointImplementationFraming(text)
    return taskBehaviorPoint(direct) ?? taskBehaviorPoint(`Ensure ${text}`) ??
      observationBehaviorPoint(direct) ?? observationBehaviorPoint(`Ensure ${text}`)
  }
  if (!qualifier) {
    const direct = parse(normalized)
    if (direct) return direct
    // Ordinary contextual phrasing ("In src/calc.mjs the helper is wrong — make
    // add(2, 3) equal 5") carries one complete point after a leading clause.
    // Never discard leading text that states a preservation or prohibition.
    const leading = LEADING_CONTEXT.exec(normalized)
    if (!leading || PROHIBITION_CONTEXT.test(leading[0])) return undefined
    const remainder = normalized.slice(leading[0].length)
    const modulePath = /^(?:in\s+)?(?:the\s+)?`?((?:[\w.-]+\/)*[\w.-]+\.[cm]?js)`?\b/i.exec(leading[0])?.[1]?.replace(/^\.\//, '')
    const point = parse(remainder)
    return point && { ...(modulePath ? { modulePath } : {}), ...point }
  }
  const point = parse(`${qualifier.verb} ${qualifier.call}`)
  return point && { ...point, modulePath: qualifier.path!.replace(/^\.\//, '') }
}

/** An optional terminal instruction to implement the already stated point adds no obligation. */
export function withoutPointImplementationFraming(text: string): string {
  const suffix = /\.\s+(?:please\s+)?implement this change[.!]?$/i.exec(text)
  if (!suffix) return text
  const goal = text.slice(0, suffix.index + 1)
  return taskBehaviorPoint(goal) || observationBehaviorPoint(goal) ? goal : text
}

/** A concrete desired code behavior can express an edit without an imperative verb. */
export function isDeclarativeBehaviorPoint(text: string): boolean {
  return DECLARATIVE.test(text.trim()) && !!taskBehaviorPoint(withoutPointImplementationFraming(text.trim()))
}

/**
 * Split only an entire conjunction of numeric calls to the same function.
 * Each point must parse independently. Keep the original module qualifier on
 * every row, including when a second module exports the same symbol.
 */
export function finiteCallConjunction(text: string): string[] | undefined {
  const parts = text.split(/(?:,[ \t]+(?:and[ \t]+)?|[ \t]+and[ \t]+)(?=`?[A-Za-z_$][\w$]*\()/i)
  if (parts.length < 2 || !/[ \t]and[ \t]+(?=`?[A-Za-z_$][\w$]*\()/i.test(text)) return
  const first = taskBehaviorPointForVerification(parts[0]!)
  if (!first || !parts[0]!.includes('(')) return
  const prefix = first.modulePath ? 'Fix ' + first.modulePath + ' so ' : ''
  const descriptions = parts.map((part, index) => index ? prefix + part : part)
  const inputs = new Set<string>()
  for (const description of descriptions) {
    const point = taskBehaviorPointForVerification(description)
    if (!point || point.symbol !== first.symbol || point.modulePath !== first.modulePath) return
    const key = point.args.map(arg => Object.is(arg, -0) ? '-0' : String(arg)).join(',')
    if (inputs.has(key)) return
    inputs.add(key)
  }
  return descriptions
}

/** A complete point request followed by one unconditional test-success instruction. */
export function inlinePointCheck(text: string): { goal: string; command: string } | undefined {
  const suffix = /\.[ \t]+(?:[Rr]un|[Ee]xecute)[ \t]+`(npm (?:run )?test|node --test (?:\.\/)?(?:[\w][\w.-]*\/)*[\w][\w.-]*\.[cm]?js)`[ \t]+and make sure it passes[.!]?$/.exec(text)
  if (!suffix) return
  const goal = text.slice(0, suffix.index + 1)
  if (!taskBehaviorPointForVerification(goal) && !finiteCallConjunction(goal)) return
  return { goal, command: suffix[1]! }
}
