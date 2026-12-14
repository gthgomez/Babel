import { Marked, type Token, type Tokens } from 'marked'
import { hasArgumentSeparator, maskQuotedOperands } from '../utils/oneTimeProcess.js'

const markdown = new Marked()
const instruction = /\b(?:run|execute|verify|verifier\s+(?:commands?|is))\b/i
const commandStart = /^(?:npm|npx|pnpm|yarn|node|pytest|python\d*|go|cargo|make|bash|sh|pwsh)\b/i

/** The selected cwd is context. Quoted commands and operands after `--` are data. */
export function stripVerifierWorkspaceQualifier(operand: string, allowNamedDirectory = false): string {
  const masked = maskQuotedOperands(operand)
  if (hasArgumentSeparator(masked)) return operand
  const location = /\s+(?:in|from)\s+(?:this|the current|the selected)\s+(?:working directory|project|workspace|folder|directory)$/i.exec(masked)
    ?? (allowNamedDirectory ? /\s+from\s+(?:the\s+)?[A-Za-z0-9_.\\/-]+(?:\s+(?:directory|folder|subdirectory))?$/i.exec(operand) : null)
  return location ? operand.slice(0, location.index) : operand
}

export function unwrapVerifierCommandAtom(operand: string): string {
  return operand.replace(/^`([^`]+)`(?=\s|$)/, '$1')
}

/**
 * Project task prose used to infer mandatory verification. Quoted instructions,
 * examples, negations and explicitly availability-dependent requests are not
 * mandatory contracts. Explicit host-bound commands bypass this projection.
 */
export function mandatoryVerifierProse(task: string, purpose: 'commands' | 'active_commands' | 'intent' | 'behavior' = 'commands'): string {
  const literals: string[] = []
  const protect = (text: string): string => `\uE000${literals.push(text) - 1}\uE001`
  const prose = (tokens: Token[]): string => tokens.map(token => {
    if (token.type === 'code' || token.type === 'blockquote' || token.type === 'html') return '\n'
    // Keep command atoms (`npm run test`) intact, not imperative examples.
    if (token.type === 'codespan') {
      const command = commandStart.test(token.text)
      if (!command && instruction.test(token.text)) return ' '
      return protect(command && (purpose === 'active_commands' || purpose === 'commands') ? '`' + token.text + '`' : token.text)
    }
    // Preserve structural boundaries in both projections. Otherwise the first
    // list item becomes part of its label, and a following heading can disappear.
    if (token.type === 'heading') return `\n${'#'.repeat(token.depth)} ${prose(token.tokens ?? [])}\n`
    if (token.type === 'list') {
      const items = token.items.map((item: Tokens.ListItem) => prose(item.tokens)).join('\n')
      return '\n' + items + '\n'
    }
    if ('tokens' in token && token.tokens) return prose(token.tokens)
    return token.raw
  }).join('')
  const projected = prose(markdown.lexer(task.replace(/\r\n?/g, '\n')))
  const text = purpose !== 'commands'
    ? activeVerifierLines(projected).replace(/‘(?:[^‘’\n]|’(?=\w))*’/g, ' ')
    : projected
  let quoteContext = ''
  let quoteEnd = 0
  const masked = text
    .replace(/(["“])([^"”\n]+)["”]|(?:^|\s)'([^'\n]+)'/g, (whole, _quote, double, single, offset: number) => {
      const content = double ?? single ?? ''
      // Prior quoted arguments are opaque: their punctuation cannot end a command.
      quoteContext += text.slice(quoteEnd, offset)
      const prefix = (quoteContext.split(/[\n;]|[.!?](?=\s|$)/).at(-1) ?? '')
        .replace(/\uE000(\d+)\uE001/g, (_match, index: string) => {
          const literal = (literals[Number(index)] ?? '').replace(/^`+/, '')
          return commandStart.test(literal) ? literal.split(/\s/)[0]! : 'quoted_literal'
        })
      quoteEnd = offset + whole.length
      quoteContext += ' quoted_argument '
      const commandArgument = /\b(?:verifier\s+commands?\s*:|verifier\s+(?:is|:)|(?:run|execute)\s+(?:npm|npx|pnpm|yarn|node|pytest|python\d*|go|cargo|make)\b)/i.test(prefix)
      return commandArgument || commandStart.test(content) || !instruction.test(content) ? protect(whole) : ' '
    })
  // An execution prohibition removes permission, not a positive behavioral
  // verification obligation. Its absence of evidence must remain reportable.
  if (purpose !== 'commands' && purpose !== 'behavior' && noSuiteExecution.test(masked)) return ''
  return masked.split(/(\n|;|[.!?](?=\s|$)|\b(?:but|however|and)\b)/i)
    .map(clause => {
      if (/\b(?:must|should|has\s+to)\s+(?:pass|succeed)\s+(?:only\s+)?(?:if|when)\s+(?:available|possible|feasible)\b/i.test(clause)) return ''
      // Only an immediately qualified verifier request is optional. Availability
      // of documentation or a later action must never erase a mandatory test.
      clause = clause.replace(/\b(?:if|when)\s+(?:available|possible|feasible)\s*,?\s*(?:please\s+)?(?:run|execute|verify)\b[^,;\n.!?]*/gi, '')
      clause = clause.replace(/\b(?:run|execute)\s+(?:(?:the|all|full|existing|project(?:['’]s)?|repository|repo|targeted|relevant|unit|integration)\s+)*(?:tests?(?:\s+suite)?|lint|npm\s+(?:test|run\s+[\w:.-]+)|pytest|cargo\s+test|make\s+test|\uE000\d+\uE001)\s+(?:only\s+)?(?:if|when)\s+(?:available|possible|feasible)\b(?:\s+before\s+completing\b)?/gi, '')
      return clause.replace(/\b(?:do\s+not|don['’]t|must not|never|skip|avoid)\s+(?:(?:run|running|execute|executing|verify|verifying)\b)[^,]*/i, '')
    }).join('')
    .replace(/\uE000(\d+)\uE001/g, (_match, index: string) => {
      const literal = literals[Number(index)] ?? ''
      // A command argument may contain imperative words. Only the exact
      // command parser needs to see the contents of that argument.
      return purpose === 'intent' && instruction.test(literal) ? ' ' : literal
    })
}

// A whole-suite prohibition takes precedence over a generic request. A
// prohibition targeting a particular runner is still handled at dispatch.
const noSuiteExecution = /\b(?:do not|don['’]t|never|must not)\s+(?:run|execute)\s+(?:(?:any|all|the)\s+)?(?:(?:shell\s+)?commands?|(?:project\s+)?tests?(?:\s+suite)?)(?=\s*(?:[.,;!?]|$))/im
const evidenceIntroduction = /^(?:(?:examples?|samples?)(?:\s+(?:request|ticket|task|prompt))?|logs?|non-goals?|out of scope|context|background|references?|input)(?:\s*:|$)|\b(?:says|said|wrote|reads|states|asked|requested)\s*:/i
const assessment = /^(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:assess|evaluate|critique|classify)\b|^(?:is|are|does|do)\b.*\?$/i

function activeVerifierLines(text: string): string {
  let excludedDepth: number | undefined
  let plain = false
  let background = false
  return text.split('\n').filter(line => {
    const heading = /^(#{1,6})\s+/.exec(line)
    const label = line.slice(heading?.[0].length ?? 0).trim()
    if (excludedDepth !== undefined) {
      // A new owner label can close plain background prose. A "Task:"
      // inside a quoted example or a nested Markdown heading cannot.
      const ownerLabel = /^(?:requirements?|acceptance criteria):/i.test(label) ||
        (background && /^(?:task|goal|objective|instructions?|verification):/i.test(label))
      if (heading ? heading[1]!.length > excludedDepth : !plain || !ownerLabel) return false
      excludedDepth = undefined
    }
    if (evidenceIntroduction.test(label) || assessment.test(label)) {
      excludedDepth = heading?.[1]?.length ?? 1
      plain = !heading
      background = /^(?:context|background|input)(?:\s*:|$)/i.test(label)
      return false
    }
    return !heading
  }).join('\n')
}

// Match a directive and a complete suite noun, never take a command from its
// suffix. Runner choice remains with explicit commands and host discovery.
const suiteRequest = new RegExp(
  String.raw`(?:^|[,:—–]\s+|\b(?:and|then|also|but)\s+|^(?:task|goal|objective|instructions?|requirements?|acceptance criteria|verification):\s*)` +
  String.raw`(?:(?:(?:make|be)\s+sure|remember)\s+to\s+)?` +
  String.raw`(?:(?:(?:can|could|would)\s+you|you\s+(?:must|should))\s+)?(?:please\s+)?(?:run|execute|verify\s+(?:with|via))\s+` +
  String.raw`(?:(?:all|the|our|full|existing|project(?:['’]s)?|repository|repo)\s+)*` +
  String.raw`(?:tests\b|test\s+suite\b|test(?=$|[,;.!?]|\s+(?:before|after|when|to verify)\b))` +
  String.raw`(?!-|,?\s+(?:only\s+)?(?:if\b|when\s+(?:available|possible|feasible)\b|\(\s*(?:example only|not required)\b))`, 'i',
)

/** Recognize requests for existing project tests in filtered operator prose. */
export function requestsProjectTests(prose: string): boolean {
  return prose.split(/\n|[.;!?](?=\s|$)|\s+but\s+/i).some(sentence => {
    const text = sentence.trim()
    // In an indirect question, “and run” continues the subject being
    // discussed. A separate sentence can still require the suite.
    const review = /^(?:(?:can|could|would) you\s+)?(?:please\s+)?review\s+(.+?),\s+then\s+(.+)$/i.exec(text)
    if (review && !/\b(?:how|whether|why|if|to)\b/i.test(review[1]!)) return suiteRequest.test(review[2]!)
    if (/^(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:if|unless|optionally|how|why|what|should we|explain|show me|describe|research|review|do not|don['’]t|never)\b/i.test(text)) return false
    return suiteRequest.test(text)
  })
}

/**
 * An affirmative request to exercise behavior is separate from permission to
 * repair it. Reuse the active-prose projection: advice, quotations, examples
 * and optional requests cannot acquire an execution facet.
 */
export function requestsBehaviorVerification(task: string): boolean {
  const prose = mandatoryVerifierProse(task, 'behavior')
  return prose.split(/\n|[.;!?](?=\s|$)|,\s+then\s+/i).some(sentence => {
    const text = sentence.trim().replace(/^(?:task|goal|objective|instructions?|verification):\s*/i, '')
      .replace(/^(?:(?:can|could|would)\s+you\s+|you\s+(?:must|should)\s+|please\s+)/i, '')
    if (/^(?:how|why|what|should\s+we|explain|describe|plan|research|review|assess|evaluate|if|unless|optionally|do\s+not|don['’]t|never)\b/i.test(text)) return false
    if (/^(?:test|exercise)\s+\S/i.test(text)) return true
    const subject = /^(?:verify|validate|check|confirm|prove|demonstrate)\s+(.+)$/i.exec(text)?.[1]
    if (subject && /\b(?:behaviou?r|correct(?:ness|ly)?|implementation|works?|handles?|returns?|produces?|conforms?|matches?|satisf(?:y|ies)|contract|specification|requirements?|rules|edge\s+cases?|boundary\s+(?:cases?|inputs?)|failure\s+modes?|semantics)\b/i.test(subject)) return true
    return /(?:^|\b(?:and|then)\s+)(?:provide|supply|produce|gather|collect)\s+(?:(?:[\w-]+)\s+){0,5}(?:verification|validation|test\s+evidence|behavioral\s+evidence)\b/i.test(text)
  })
}
