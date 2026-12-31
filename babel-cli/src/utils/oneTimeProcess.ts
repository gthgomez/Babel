import { parseForegroundCommandClause } from './commandArgv.js'

// Numeric counts require an explicit modifier. A final polite aside must
// consume the whole suffix so later conditions and arguments stay visible.
const ONE_TIME_COUNT = /(?<!\S)(?:exactly\s+1\s+time|once\s+only|(?:(?:exactly|only|just|at\s+most)\s+)?(?:once|one\s+time))(?:,\s+please$)?(?=\s|$)/gi
const LOCAL_ARTIFACT_PURPOSE = /\s+to\s+(?:create|generate|produce|write(?:\s+to)?)\s+/i
// A trailing edit prohibition qualifies the same run; it is not a second command or purpose.
const EDIT_ONLY_TAIL = /^\s+(?:without\s+(?:editing|changing|modifying|touching|altering)(?:\s+(?:any|the)?\s*(?:files?|code))?|(?:and\s+)?(?:do not|don['’]t|never)\s+(?:edit|change|modify|touch)(?:\s+(?:any|the)?\s*(?:files?|code))?)\s*[.!]?$/i

/** Keep offsets while excluding literal argv and path operands from prose grammar. */
export function maskQuotedOperands(text: string): string {
  return text.replace(/`[^`]*`|"(?:\\.|[^"\\])*"|'[^']*'/g, span => 'Q'.repeat(span.length))
}

export function hasArgumentSeparator(maskedCommand: string): boolean {
  return /(?:^|\s)--(?=\s|$)/.test(maskedCommand)
}

/** Separate the exact process, its execution count and optional artifact purpose. */
export function oneTimeOperationParts(clause: string): { argv: string[]; purpose?: string; report?: true } | null {
  const polite = /^(?:can|could|would|will) you\s+/i.test(clause)
  const instruction = polite ? clause.replace(/^\w+ you\s+/i, '').replace(/\?$/, '') : clause
  let body = /^(?:please\s+)?(?:just\s+)?(?:run|execute)\s+(.+)$/i.exec(instruction)?.[1]
  if (!body) return null
  // Keep a following request for a report separate from the counted command.
  // Never strip conditional execution, quoted operands or an output purpose.
  const report = /(?<=\bonce|\bone time)(?:,?\s+(?:and(?: then)?|then)\s+(?:explain|tell|report|summarize|describe|show)\b[^;]*|,?\s+even if it fails)$/i
  const cut = report.exec(maskQuotedOperands(body))
  if (cut && !LOCAL_ARTIFACT_PURPOSE.test(body)) body = body.slice(0, cut.index)
  const masked = maskQuotedOperands(body)
  // Quote the process to put an execution count after literal `--` arguments.
  if (hasArgumentSeparator(masked)) return null
  const purposeMarker = LOCAL_ARTIFACT_PURPOSE.exec(masked)
  let command = purposeMarker ? body.slice(0, purposeMarker.index) : body
  let purpose = purposeMarker ? body.slice(purposeMarker.index + purposeMarker[0].length) : undefined
  const counts = [...masked.matchAll(ONE_TIME_COUNT)]
  if (counts.length !== 1) return null
  const count = counts[0]!
  if (purposeMarker && count.index > purposeMarker.index) {
    if (masked.slice(count.index + count[0].length).trim()) return null
    purpose = body.slice(purposeMarker.index + purposeMarker[0].length, count.index).trim()
  } else {
    const end = purposeMarker?.index ?? body.length
    const tail = body.slice(count.index + count[0].length, end)
    if (tail.trim() && !EDIT_ONLY_TAIL.test(tail)) return null
    command = body.slice(0, count.index).trim()
  }
  const argv = parseForegroundCommandClause('Run ' + command.trim())
  if (!argv || (purpose !== undefined && !purpose.trim())) return null
  return { argv, ...(cut && !/even if it fails$/i.test(cut[0]) ? { report: true as const } : {}), ...(purpose !== undefined ? { purpose: purpose.trim() } : {}) }
}
