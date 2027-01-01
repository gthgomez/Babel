import { isInspectionRequest } from '../chatEngineTaskIntent.js'
import { translationReviewPrompt } from '../translationAnswerReview.js'
import { resolve } from 'node:path'
import { hashFinalRevisionFile } from '../../authority/finalRevision.js'
import type { ReadObservationCoverage } from '../../services/readDelivery.js'

// A short, fully delivered snapshot can corroborate a direct content lookup.
// Keep the excerpt attached to live host evidence only, as with literal export facts.
const shortFileSnapshots = new WeakMap<ReadObservationCoverage, string>()

/** Retain only complete short read observations, never a byte-capped prefix. */
export function observeShortFile(coverage: ReadObservationCoverage, lines: readonly string[]): void {
  if (!coverage.completeFile || coverage.byteTruncated) return
  const text = lines.join('\n')
  if (text.length <= 4096) shortFileSnapshots.set(coverage, text)
}

interface FileReadEvidence {
  tool: string
  target: string
  detail?: string
  error?: string
  exit_code?: number
  preDispatchNoEffect?: true
  simulated?: boolean
  readCoverage?: ReadObservationCoverage
  read_revision_hash?: string
  mutation_paths?: string[]
}

const numberWords: Record<string, string> = {
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6',
  seven: '7', eight: '8', nine: '9', ten: '10', eleven: '11', twelve: '12',
  thirteen: '13', fourteen: '14', fifteen: '15', sixteen: '16', seventeen: '17',
  eighteen: '18', nineteen: '19', twenty: '20',
}

const wordsForDigits: Record<string, string> = Object.fromEntries(
  Object.entries(numberWords).map(([word, digit]) => [digit, word]),
)

// Limit this check to direct literal requests. Explanations, diagnosis, edits,
// translations and multi-source questions require the model's interpretation.
const directLookup = /^\s*(?:please\s+)?read\s+[`"']?((?:[\w.-]+[/\\])*[\w-][\w.-]*\.[A-Za-z][\w]*)[`"']?\s+and\s+(?:report|return|give|show|tell me)\s+(?:its\s+(contents?)|(?:the\s+)?([\w-]+)\s+(?:field\s+)?in\s+it)\s*(?:[.!?]|$)/i
const limitation = /^(?:i\s+(?:(?:could|can|was|did)\s+not|couldn['’]t|can['’]t|wasn['’]t|didn['’]t|was unable to)\s+(?:read|open|access|find|locate)\b|(?:the\s+)?file\s+(?:is\s+(?:missing|unavailable|unreadable)|could not be (?:opened|found|read))\b)/i
const negateValue = /\b(?:not|never|isn['’]t|wasn['’]t|aren['’]t|don['’]t|doesn['’]t|didn['’]t)\b(?:\s+(?:contain|have|be|show|say|read|equal|report|list|hold|represent))?\s+(?:(?:an?|the)\s+)?$/iu

function canonicalPath(root: string, path: string): string {
  const absolute = resolve(root, path.replace(/\\/g, '/'))
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

function numericValue(token: string): number | undefined {
  let value = token.trim()
  const word = numberWords[value.toLowerCase()]
  if (word !== undefined) value = word
  if (/^-?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(value)) value = value.replace(/,/g, '')
  else if (/^-?\d+,\d{1,2}$/.test(value)) value = value.replace(',', '.')
  if (!/^-?\d+(?:\.\d+)?$/.test(value)) return undefined
  const numeric = Number(value)
  return Number.isFinite(numeric) ? numeric : undefined
}

function numericTokens(text: string): string[] {
  return [...text.matchAll(/(?<![\p{L}\p{N}_])-?\d+(?:[.,]\d+)*(?![\p{L}\p{N}_])/gu)].map(match => match[0])
}

function containsNumber(text: string, value: number): boolean {
  for (const match of text.matchAll(/(?<![\p{L}\p{N}_])-?\d+(?:[.,]\d+)*(?![\p{L}\p{N}_])/gu)) {
    if (numericValue(match[0]) !== value) continue
    if (negateValue.test(text.slice(0, match.index).replace(/[`"“']/g, ''))) continue
    return true
  }
  return false
}

/** A numeric claim must match by value, not by a digit prefix such as 9 in 9.5. */
function matchesObserved(text: string, expected: string): boolean {
  const value = numericValue(expected)
  if (value !== undefined) {
    if (containsNumber(text, value)) return true
    const word = wordsForDigits[String(value)]
    return word !== undefined && containsValue(text, word)
  }
  if (containsValue(text, expected)) return true
  const word = numberWords[expected.trim().toLowerCase()]
  return word !== undefined && containsValue(text, word)
}

function containsValue(text: string, value: string): boolean {
  const haystack = text.normalize('NFC').toLowerCase()
  const needle = value.normalize('NFC').toLowerCase()
  let found = false
  for (let i = haystack.indexOf(needle); i >= 0; i = haystack.indexOf(needle, i + needle.length)) {
    if (/[\p{L}\p{N}_]/u.test(haystack[i - 1] ?? '') || /[\p{L}\p{N}_]/u.test(haystack[i + needle.length] ?? '')) continue
    if (negateValue.test(haystack.slice(0, i).replace(/[`"“']/g, ''))) return false
    found = true
  }
  return found
}

function lookupValue(text: string, path: string, field: string | undefined): string | undefined {
  if (!field) return text
  if (!/\.json$/i.test(path)) return text && !text.includes('\n') ? text : undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Object.hasOwn(parsed, field)) return
  const value: unknown = Reflect.get(parsed, field)
  return typeof value === 'string' ? value : value === null || typeof value === 'number' || typeof value === 'boolean'
    ? JSON.stringify(value)
    : undefined
}

// Resolve a single named source against actual delivered reads. For JSON,
// select by key identity, independent of word order or question form.
function observedLookup(input: { request: string; reads: readonly FileReadEvidence[]; answer: string }):
    { path: string; field?: string } | undefined {
  if (!isInspectionRequest(input.request) || translationReviewPrompt(input.request, input.answer)) return
  const named = new Set(input.reads.filter(row => row.readCoverage && row.target &&
    input.request.split(/[\s`"'“”?!,;()]+/).some(word => word.replace(/\.$/, '') === row.target)).map(row => row.target))
  if (named.size !== 1) return
  const path = [...named][0]!
  const coverage = [...input.reads].reverse().find(row => row.target === path && row.readCoverage)?.readCoverage
  const text = coverage && shortFileSnapshots.get(coverage)
  if (!text) return
  if (!/\.json$/i.test(path)) {
    // A bare scalar answer to a scalar source is directly comparable.
    // Leave transformations and prose about the file to the reasoning model.
    if (!text.trim().includes('\n') && /^[\p{L}\p{N}_-]+$/u.test(text.trim()) &&
        /^[\p{L}\p{N}_-]+[.!]?$/u.test(input.answer.trim())) return { path }
    return
  }
  let value: unknown
  try { value = JSON.parse(text) } catch { return }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const words = new Set(input.request.replaceAll(path, '').toLowerCase().match(/[\p{L}\p{N}_-]+/gu))
  const fields = Object.keys(value).filter(key => words.has(key.toLowerCase()))
  if (fields.length !== 1) return
  const field = fields[0]!
  if (!/^[\p{L}\p{N}_-]+[.!]?$/u.test(input.answer.trim()) &&
      !input.answer.toLowerCase().split(/[^\p{L}\p{N}_-]+/u).includes(field.toLowerCase())) return
  return { path, field }
}

function cleanSubject(raw: string): string {
  return raw.replace(/[`*"'“”‘’]/g, '').replace(/\s+/g, ' ').trim().toLowerCase()
}

function subjectNamesPath(subject: string, path: string): boolean {
  const base = path.split(/[/\\]/).at(-1)!
  const names = new Set([cleanSubject(path), cleanSubject(base), cleanSubject(path).replace(/^\.\//, '')])
  const cleaned = subject.replace(/^\.\//, '')
  if (names.has(cleaned)) return true
  return [...names].some(name => new RegExp(String.raw`(?:^|\s)${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|\s)`).test(cleaned) &&
    /\b(?:contents?|value|text|count|number|total|line|entry)\b/.test(cleaned))
}

const genericSubjects = new Set([
  'file', 'it', 'content', 'contents', 'value', 'answer', 'result', 'text', 'count',
  'number', 'total', 'line', 'entry', 'output',
])

function isSubjectFor(raw: string, path: string, field: string | undefined, allowGeneric: boolean): boolean {
  let subject = cleanSubject(raw)
  subject = subject.replace(/^(?:the|this|that|its)\s+/, '')
  subject = subject.replace(/^(?:contents?|value|text|count|number|total|line|entry|output)\s+(?:of|from|in)\s+/, '')
  if (field && (subject === cleanSubject(field) || subject === 'the ' + cleanSubject(field) ||
      subject.replace(/^(?:the|this|that)\s+/, '') === cleanSubject(field))) return true
  if (subjectNamesPath(subject, path)) return true
  return allowGeneric && genericSubjects.has(subject)
}

/** Split into sentence and coordinated-clause claims without splitting decimals. */
function attributionSentences(answer: string, path: string, field: string | undefined, allowGeneric: boolean): { subject: string; value: string }[] {
  const matches: { subject: string; value: string }[] = []
  for (const sentence of answer.split(/(?<=[.!?])(?:\s+|$)|\r?\n+|;\s*|,\s+(?:and|but|while|whereas)\s+/i)) {
    const trimmed = sentence.trim().replace(/^(?:I|we) (?:checked|looked|verified|read it) and\s+/i, '')
    if (!trimmed) continue
    const claim = /^(.+?)\s+((?:(?:does|do|did|is|are|was|were)\s+not|never|not|isn['’]t|aren['’]t|wasn['’]t|weren['’]t|doesn['’]t|don['’]t|didn['’]t)\s+)?(?:reads?|says?|contains?|has|have|lists?|shows?|holds?|reports?|is|are|was|were|equals?|means?|represents?|stands\s+at)\s+(.+)$/i.exec(trimmed)
    if (!claim) continue
    if (!isSubjectFor(claim[1]!, path, field, allowGeneric)) continue
    let value = claim[3]!.replace(/[`*"'“”]/g, '').replace(/[.!?;]+$/, '').trim()
    if (claim[2] || /^(?:not|never)\b/i.test(value)) value = 'not ' + value.replace(/^(?:not|never)\s+/i, '')
    matches.push({ subject: cleanSubject(claim[1]!), value })
  }
  return matches
}

function hasUnsupportedNumbers(claim: string, snapshot: string, path: string, expected: string): boolean {
  const expectedValue = numericValue(expected)
  const cleaned = claim.replaceAll(path, ' ')
  return numericTokens(cleaned).some(token => {
    if (expectedValue !== undefined && numericValue(token) === expectedValue) return false
    return !matchesObserved(snapshot, token)
  })
}

/** Only count explicit, affirmative claims about physical lines. */
function physicalRowMismatch(input: {
  request: string; answer: string; projectRoot: string; reads: readonly FileReadEvidence[]
}): boolean {
  const claims = [...input.answer.matchAll(/(?:^|[.!]\s+)(?:that means |so )?there (?:are|is) (\d+|[a-z]+) (?:rows?|lines?)(?: in ([\w./-]+\.\w+))?(?=[.!?](?:\s|$)|$)/gi)]
  if (!claims.length) return false
  const snapshots = currentSnapshots(input)
  return claims.some(([, token, path]) => {
    const count = numericValue(token!)
    const row = path ? snapshots.find(s => s.canonical === canonicalPath(input.projectRoot, path))
      : snapshots.length === 1 && /\b(?:contain|contents?)\b/i.test(input.request) ? snapshots[0] : undefined
    return count !== undefined && !!row && /\.txt$/i.test(row.path) &&
      count !== (row.text === '' ? 0 : row.text.replace(/\r?\n$/, '').split(/\r?\n/).length)
  })
}

export function fileAnswerDiscrepancy(input: {
  request: string
  answer: string
  projectRoot: string
  reads: readonly FileReadEvidence[]
}): string | undefined {
  const request = directLookup.exec(input.request) ??
    /^\s*what does [\x60"']?([\w./-]+\.txt)[\x60"']? (contain)\??\s*$/i.exec(input.request)
  if (request && translationReviewPrompt(input.request, input.answer)) return
  if (physicalRowMismatch(input)) return 'The claimed number of file rows differs from the observed line count. Distinguish the file value from its layout.'
  const lookup = request ? { path: request[1]!, field: request[3] } : observedLookup(input)
  if (!lookup) return attributedSourceDiscrepancy(input) ?? countDeliveryDiscrepancy(input)
  const { path, field } = lookup
  const target = canonicalPath(input.projectRoot, path)
  const relevant = input.reads.filter(read => (read.tool === 'read_file' || read.tool === 'read_range') &&
    canonicalPath(input.projectRoot, read.target) === target && read.detail !== 'cached' &&
    read.detail !== 'read_limit' && !read.error && !read.preDispatchNoEffect && !read.simulated && read.exit_code === 0)
  const digest = relevant.some(read => read.read_revision_hash) ? hashFinalRevisionFile(input.projectRoot, path) : null
  const current = relevant.filter(read => digest !== null && read.read_revision_hash === digest)
  const answer = input.answer.trim()
  const attributions = attributionSentences(answer, path, field, true)
  if (!current.length) {
    if (limitation.test(answer) && !attributions.length) return
    return relevant.some(read => read.read_revision_hash)
      ? `The observed revision of ${path} no longer matches its current revision. Re-read that path if permitted, or explain what cannot be confirmed.`
      : `No successful current read of ${path} is recorded. Read that path if permitted, or explain the concrete limitation instead of supplying an unobserved value.`
  }
  const snapshot = current.flatMap(read => {
    const observed = read.readCoverage && shortFileSnapshots.get(read.readCoverage)
    return observed === undefined ? [] : [observed]
  }).at(-1)
  if (snapshot === undefined) return
  const expected = lookupValue(snapshot, path, field)?.trim()
  if (expected === undefined || !expected) return
  const hint = field ? `the "${field}" field in ${path}` : `the contents of ${path}`
  const mismatch = (): string => {
    const observed = expected.length <= 240 ? ` The observed value is ${JSON.stringify(expected)}.` : ''
    return `The proposed answer does not accurately report ${hint} from the current read.${observed} Give the observed value and remove additional claims that the read cannot support.`
  }
  if (expected.includes('\n')) {
    // A literal content request can change layout, but not omit or reorder entries.
    if (request?.[2]) {
      const lines = expected.split(/\r?\n/).map(line => line.trim().toLowerCase())
      if (lines.every(line => /^[a-z]+$/.test(line))) {
        for (const { value } of attributions) {
          const items = value.toLowerCase().split(/,\s*(?:and\s+)?|\s+and\s+/)
          if (items.length > 1 && items.every(item => /^[a-z]+$/.test(item)) &&
              (items.length !== lines.length || items.some((item, i) => item !== lines[i]))) return mismatch()
        }
      }
      let rest = answer.toLowerCase()
      for (const line of expected.split(/\r?\n/)) {
        const item = line.trim().toLowerCase()
        const index = rest.indexOf(item)
        if (index < 0) return mismatch()
        rest = rest.slice(index + item.length)
      }
    }
    if (request && (attributions.length ? attributions.map(item => item.value) : [answer])
      .some(claim => hasUnsupportedNumbers(claim, snapshot, path, expected))) return mismatch()
    return
  }
  if (attributions.length) {
    for (const claim of attributions) {
      if (!matchesObserved(claim.value, expected) || hasUnsupportedNumbers(claim.value, snapshot, path, expected)) {
        return mismatch()
      }
    }
    return
  }
  // A bare scalar or prose answer still has to state the observed value.
  if (!matchesObserved(answer, expected) || hasUnsupportedNumbers(answer, snapshot, path, expected)) {
    return mismatch()
  }
}

/** Check only a stated reduction over a single, fully observed source.
 * Never use a sibling output as the population, or guess at a filter. */
function countDeliveryDiscrepancy(input: {
  request: string; answer: string; projectRoot: string; reads: readonly FileReadEvidence[]
}): string | undefined {
  const source = /^(?:use|read|using)\s+([\w./-]+\.(?:txt|csv|tsv|json))(?:[.,]\s+|\s+and\s+)/i.exec(input.request)
  if (!source) return
  const directive = input.request.slice(source[0].length).replace(
    /\b([\w./-]+\.\w+) with (?:the )?((?:[\w.-]+ ){0,3})count([.!]?)$/i, 'the $2count in $1$3')
  const path = source[1]!
  const stem = path.split('/').at(-1)!.replace(/\.[^.]+$/, '').toLowerCase().replace(/s$/, '')
  const normalized = directive
    .replace(/\bcount of ([\w-]+) excluding (?:the )?header (?=(?:in|to) )/i,
      (text, noun: string) => ['row', 'record', stem].includes(noun.toLowerCase().replace(/s$/, '')) ? 'data row count ' : text)
    .replace(/\bcount of ([\w-]+), one ([\w-]+) per line (?=(?:in|to) )/i,
      (text, plural: string, unit: string) => plural.toLowerCase() === unit.toLowerCase() + 's' ||
        (plural.toLowerCase() === 'people' && unit.toLowerCase() === 'person') ? 'line count ' : text)
    .replace(/\bcount of (?:items|rows) (?:inside|in) (?:the )?([\w.-]+) array (?=(?:in|to) )/i, '$1 item count ')
    .replace(/\b(?:number|count) of ((?:[\w.-]+ ){0,2})([\w-]+)s (?=(?:in|to) [\w./-]+\.\w+[.!]?$)/i,
    '$1$2 count ')
  const count = /(?:^| and )(?:put |write |save |create )?(?:the )?((?:[\w.-]+ ){0,3})count (?:in|to) ([\w./-]+\.\w+)[.!]?$/i.exec(normalized)
  if (!count || !/^(?:put|write|save|create)\s/i.test(directive)) return
  const destination = count[2]!
  const key = (name: string) => canonicalPath(input.projectRoot, name)
  const snapshots = currentSnapshots(input, name => name === key(path) || name === key(destination))
  const output = snapshots.find(row => row.canonical === key(destination))
  if (!output || numericValue(output.text) === undefined || key(path) === output.canonical) return
  const raw = snapshots.find(row => row.canonical === key(path))?.text
  if (raw === undefined) return 'Read the current source ' + path + ' before confirming the count in ' + destination + '.'
  const metric = count[1]!.trim().toLowerCase()
  const lines = raw === '' ? [] : raw.replace(/\r?\n$/, '').split(/\r?\n/)
  let expected: number
  if (/\.txt$/i.test(path)) {
    const unit = metric.replace(/^(?:distinct|unique) /, '')
    const filter = unit === metric && unit.endsWith(' ' + stem) ? unit.slice(0, -stem.length - 1) : ''
    if (!filter && !['row', 'line', stem, stem + ' row', stem + ' name', 'name'].includes(unit)) return
    if (/\b(?:only|where|except|exclude|excluding|filter\w*|header|nonblank|nonempty|if)\b/i.test(directive)) return
    if (lines.some(line => !line.trim())) return
    // A qualified count of a single-token list can have zero matches.
    // Abstain on prose, multi-column data or ambiguous modifiers.
    if (filter) {
      if (!/^[a-z]+$/.test(filter) || /^(?:all|total|different|valid|other|remaining|new|active|each)$/.test(filter) ||
          !lines.every(line => /^[a-z]+$/.test(line))) return
      expected = lines.filter(line => line === filter).length
      if (!expected && numericValue(output.text) !== 0) {
        // No literal matches can also mean that the modifier describes
        // a property. Never instruct a rewrite based on that inference.
        if (!/\b(?:defined as|treated as|interpreted as|meaning|because|assuming|under|over|fewer than|more than|at least|at most)\b/i.test(input.answer))
          return 'No line matches the qualifier literally. Check whether it denotes a property or a value. Explain the selection rule before confirming the count.'
        return
      }
    } else expected = unit === metric ? lines.length : new Set(lines).size
  } else if (/\.json$/i.test(path)) {
    const field = /^([\w-]+(?:\.[\w-]+)*) (?:item|row)$/.exec(count[1]!.trim())?.[1]
    if (!field && !/^(?:item|row)$/.test(metric)) return
    let value: unknown
    try { value = JSON.parse(raw) } catch { return }
    for (const part of field?.split('.') ?? []) {
      if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) return
      value = Reflect.get(value, part)
    }
    if (!Array.isArray(value)) return
    expected = value.length
  } else {
    if (!lines.length || /"/.test(raw) || !metric.endsWith(' row')) return
    const [header, ...rows] = lines.map(line => line.split(/\.csv$/i.test(path) ? ',' : '\t'))
    if (!header || new Set(header).size !== header.length || rows.some(row => row.length !== header.length)) return
    const filters = metric.slice(0, -4).split(' ').filter(word => word !== 'data')
    const conditions = new Map<number, string>()
    for (const word of filters) {
      const column = header.indexOf(word.replace(/^un/, ''))
      if (column >= 0 && rows.every(row => /^(true|false)$/.test(row[column]!))) {
        conditions.set(column, String(!word.startsWith('un')))
      } else {
        const states = header.filter(name => name === 'status' || name === 'state')
        if (states.length !== 1 || !rows.some(row => row[header.indexOf(states[0]!)] === word)) return
        conditions.set(header.indexOf(states[0]!), word)
      }
    }
    if (conditions.size !== filters.length) return
    expected = rows.filter(row => [...conditions].every(([i, value]) => row[i] === value)).length
  }
  if (numericValue(output.text) !== expected) {
    return destination + ' contains ' + output.text.trim() + ', inconsistent with the requested ' + metric +
      ' count from ' + path + '. Recheck the source, correct only the wrong output and read it back.'
  }
}

/** Preserve directory identity when matching evidence to a named input. */
function mentionsPath(request: string, path: string): boolean {
  const normalize = (name: string) => {
    const clean = name.replaceAll('\\', '/').replace(/^\.\//, '')
    return process.platform === 'win32' ? clean.toLowerCase() : clean
  }
  return request.split(/[^\p{L}\p{N}_./\\-]+/u)
    .some(token => normalize(token.replace(/\.$/, '')) === normalize(path))
}

/** Current short snapshots for named reads, optionally restricted to a path set. */
function currentSnapshots(input: {
  request: string
  projectRoot: string
  reads: readonly FileReadEvidence[]
}, allow?: (canonical: string) => boolean): { path: string; canonical: string; text: string }[] {
  const snapshots = new Map<string, { path: string; canonical: string; text: string }>()
  for (const read of input.reads) {
    if (read.tool !== 'read_file' && read.tool !== 'read_range') continue
    if (!read.target || !read.readCoverage) continue
    if (read.detail === 'cached' || read.detail === 'read_limit') continue
    if (read.error || read.preDispatchNoEffect || read.simulated) continue
    if (read.exit_code !== undefined && read.exit_code !== 0) continue
    const canonical = canonicalPath(input.projectRoot, read.target)
    if (allow && !allow(canonical)) continue
    if (!allow && !mentionsPath(input.request, read.target)) continue
    const text = shortFileSnapshots.get(read.readCoverage)
    if (text === undefined) continue
    if (!read.read_revision_hash) continue
    let current: string | null = null
    try { current = hashFinalRevisionFile(input.projectRoot, read.target) } catch { continue }
    if (current !== read.read_revision_hash) continue
    snapshots.set(canonical, { path: read.target, canonical, text })
  }
  return [...snapshots.values()]
}

/** Every named content assertion is checked against its own source, independent of wording. */
function attributedSourceDiscrepancy(input: {
  request: string
  answer: string
  projectRoot: string
  reads: readonly FileReadEvidence[]
}): string | undefined {
  const snapshots = currentSnapshots(input)
  const literal = /^write\s+(-?\d+)\s+to\s+([\w./-]+\.txt)(?=[,.;]|$)/i.exec(input.request)
  const assertsCompletion = /(?:^|[.!]\s+)(?:the )?(?:work|task|request) is (?:complete|done)\b/i.test(input.answer)
  if (literal && assertsCompletion) {
    const observed = snapshots.find(row => row.canonical === canonicalPath(input.projectRoot, literal[2]!))
    if (observed && numericValue(observed.text) !== Number(literal[1]))
      return 'The current file no longer contains the requested value. Report the difference and preserve any external edit.'
  }
  const allowGeneric = snapshots.length === 1
  for (const { path, text } of snapshots) {
    const expected = lookupValue(text, path, undefined)?.trim()
    if (!expected || expected.includes('\n')) continue
    for (const claim of attributionSentences(input.answer, path, undefined, allowGeneric)) {
      if (matchesObserved(claim.value, expected) && !hasUnsupportedNumbers(claim.value, text, path, expected)) continue
      const observed = expected.length <= 240 ? ` The observed value is ${JSON.stringify(expected)}.` : ''
      return `The proposed answer does not accurately report the contents of ${path} from the current read.${observed} Give the observed value and remove additional claims that the read cannot support.`
    }
  }
  // The latest read whose revision no longer matches the file cannot ground a claim.
  const latestRead = new Map<string, { path: string; hash: string }>()
  for (const read of input.reads) {
    if (read.tool !== 'read_file' && read.tool !== 'read_range') continue
    if (!read.target || !read.readCoverage || !read.read_revision_hash) continue
    if (read.detail === 'cached' || read.detail === 'read_limit' || read.error ||
        read.preDispatchNoEffect || read.simulated) continue
    if (read.exit_code !== undefined && read.exit_code !== 0) continue
    if (!mentionsPath(input.request, read.target)) continue
    latestRead.set(canonicalPath(input.projectRoot, read.target), { path: read.target, hash: read.read_revision_hash })
  }
  for (const { path, hash } of latestRead.values()) {
    let current: string | null = null
    try { current = hashFinalRevisionFile(input.projectRoot, path) } catch { /* Unreadable revision. */ }
    if (current === hash) continue
    if (!(literal && assertsCompletion && canonicalPath(input.projectRoot, literal[2]!) === canonicalPath(input.projectRoot, path)) &&
        !attributionSentences(input.answer, path, undefined, latestRead.size === 1).length) continue
    return `The observed revision of ${path} no longer matches its current revision. Re-read that path if permitted, or explain what cannot be confirmed.`
  }
  return
}

/** Only text already delivered to this model can support a quoted observation. */
export function observedText(coverage: ReadObservationCoverage): string | undefined {
  return shortFileSnapshots.get(coverage)
}
