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
}

// Limit this check to direct literal requests. Explanations, diagnosis, edits,
// translations and multi-source questions require the model's interpretation.
const directLookup = /^\s*(?:please\s+)?read\s+[`"']?((?:[\w.-]+[/\\])*[\w-][\w.-]*\.[A-Za-z][\w]*)[`"']?\s+and\s+(?:report|return|give|show|tell me)\s+(?:its\s+(contents?)|(?:the\s+)?([\w-]+)\s+(?:field\s+)?in\s+it)\s*(?:[.!?]|$)/i
const limitation = /^(?:i\s+(?:(?:could|can|was|did)\s+not|couldn['’]t|can['’]t|wasn['’]t|didn['’]t|was unable to)\s+(?:read|open|access|find|locate)\b|(?:the\s+)?file\s+(?:is\s+(?:missing|unavailable|unreadable)|could not be (?:opened|found|read))\b)/i
const negateValue = /\b(?:not|never|isn['’]t|wasn['’]t)\s+(?:(?:an?|the)\s+)?$/iu

function canonicalPath(root: string, path: string): string {
  const absolute = resolve(root, path.replace(/\\/g, '/'))
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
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
    if (!text.trim().includes('\n') && /^[\p{L}\p{N}_ -]+$/u.test(text.trim()) &&
        /^[\p{L}\p{N}_ -]+[.!]?$/u.test(input.answer.trim()) &&
        (text.trim().split(/\s+/).length === input.answer.trim().split(/\s+/).length)) return { path }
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

/** Return a concrete discrepancy for an unambiguous short-file lookup. */
export function fileAnswerDiscrepancy(input: {
  request: string
  answer: string
  projectRoot: string
  reads: readonly FileReadEvidence[]
}): string | undefined {
  const request = directLookup.exec(input.request)
  if (request && translationReviewPrompt(input.request, input.answer)) return
  const lookup = request ? { path: request[1]!, field: request[3] } : observedLookup(input)
  if (!lookup) return
  const { path, field } = lookup
  const target = canonicalPath(input.projectRoot, path)
  const relevant = input.reads.filter(read => (read.tool === 'read_file' || read.tool === 'read_range') &&
    canonicalPath(input.projectRoot, read.target) === target && read.detail !== 'cached' &&
    read.detail !== 'read_limit' && !read.error && !read.preDispatchNoEffect && !read.simulated && read.exit_code === 0)
  const digest = relevant.some(read => read.read_revision_hash) ? hashFinalRevisionFile(input.projectRoot, path) : null
  const current = relevant.filter(read => digest !== null && read.read_revision_hash === digest)
  const answer = input.answer.trim()
  // Compare the assertion about the selected source, even when another
  // sentence mentions the expected value as a guess or an earlier result.
  const subjects = new Set(['the file', 'it', 'the contents', 'its contents', 'the content', 'its content',
    path, path.split(/[/\\]/).at(-1)!, ...(field ? [field, 'the ' + field] : [])].map(text => text.toLowerCase()))
  const attributions = answer.split(/(?<=[.!?;])\s+/).flatMap(sentence => {
    const claim = /^(.+?)\s+(?:reads?|says?|contains?|is|are)\s+(.+)/i.exec(sentence)
    if (!claim) return []
    const subject = claim[1]!.replace(/[`*"“”']/g, '').trim().toLowerCase()
    return subjects.has(subject) ? [claim[2]!] : []
  })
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
  if (!request && field && !attributions.length && /\s/.test(answer)) return
  const value = lookupValue(snapshot, path, field)
  if (value === undefined || !value.trim()) return
  const hint = field ? `the "${field}" field in ${path}` : `the contents of ${path}`
  const expected = value.trim()
  // Numeric assertions beyond the supplied snapshot cannot be justified by
  // this direct read. Ignore cited source paths (which may contain digits).
  const unquoted = answer.replaceAll(path, '').replaceAll(expected, '')
  const inventedNumber = /\b\d+(?:[.,]\d+)*\b/g
  const unknownNumber = [...unquoted.matchAll(inventedNumber)]
    .some(match => !containsValue(snapshot, match[0]))
  // Quoting the correct value in an earlier sentence cannot corroborate
  // a conflicting direct attribution. Keep unrelated explanation intact.
  const conflictingAttribution = answer !== expected && !expected.includes('\n') && attributions.some(claim => !containsValue(claim, expected))
  if (!containsValue(answer, expected) || unknownNumber || conflictingAttribution) {
    const observed = expected.length <= 240 ? ` The observed value is ${JSON.stringify(expected)}.` : ''
    return `The proposed answer does not accurately report ${hint} from the current read.${observed} Give the observed value and remove additional claims that the read cannot support.`
  }
}

/** Only text already delivered to this model can support a quoted observation. */
export function observedText(coverage: ReadObservationCoverage): string | undefined {
  return shortFileSnapshots.get(coverage)
}
