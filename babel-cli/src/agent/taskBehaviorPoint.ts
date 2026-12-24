/** A single required numeric observation of a named function, not a general rule. */
export interface TaskBehaviorPoint {
  symbol: string
  args: number[]
  expected: number
}

const NUMBER = String.raw`-?(?:0|[1-9]\d*)(?:\.\d+)?`
const SYMBOL = String.raw`[A-Za-z_$][\w$]*`
const DECLARATIVE = /^(?:we|i) need /i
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
const DIRECT_CALL_EXPECTATION = new RegExp(
  String.raw`^(?<call>\x60?${SYMBOL}\([^()\r\n]*\)\x60?)[ \t]+should[ \t]+return(?=[ \t])`,
  'i',
)

/** Parse a complete point statement. Trailing domain, conditions or examples stay unbound. */
export function taskBehaviorPoint(text: string): TaskBehaviorPoint | undefined {
  const normalized = text.trim().replace(/^please\s+/i, '')
  const point = (PROSE_POINT.exec(normalized) ?? CALL_POINT.exec(normalized))?.groups
  if (!point) return undefined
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
  if (!qualifier) {
    const direct = taskBehaviorPoint(withoutPointImplementationFraming(normalized)) ??
      taskBehaviorPoint(`Ensure ${normalized}`)
    if (direct) return direct
    // Ordinary contextual phrasing ("In src/calc.mjs the helper is wrong — make
    // add(2, 3) equal 5") carries one complete point after a leading clause.
    // Never discard leading text that states a preservation or prohibition.
    const leading = LEADING_CONTEXT.exec(normalized)
    if (!leading || PROHIBITION_CONTEXT.test(leading[0])) return undefined
    const remainder = normalized.slice(leading[0].length)
    const modulePath = /^(?:in\s+)?(?:the\s+)?`?((?:[\w.-]+\/)*[\w.-]+\.[cm]?js)`?\b/i.exec(leading[0])?.[1]?.replace(/^\.\//, '')
    const point = taskBehaviorPoint(withoutPointImplementationFraming(remainder)) ??
      taskBehaviorPoint(`Ensure ${remainder}`)
    return point && { ...(modulePath ? { modulePath } : {}), ...point }
  }
  const point = taskBehaviorPoint(withoutPointImplementationFraming(`${qualifier.verb} ${qualifier.call}`))
  return point && { ...point, modulePath: qualifier.path!.replace(/^\.\//, '') }
}

/** An optional terminal instruction to implement the already stated point adds no obligation. */
export function withoutPointImplementationFraming(text: string): string {
  const suffix = /\.\s+(?:please\s+)?implement this change[.!]?$/i.exec(text)
  if (!suffix) return text
  const goal = text.slice(0, suffix.index + 1)
  return taskBehaviorPoint(goal) ? goal : text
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
