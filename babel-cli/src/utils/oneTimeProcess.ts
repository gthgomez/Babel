import { parseForegroundCommandClause } from './commandArgv.js'

const ONE_TIME_COUNT = /(?<!\S)(?:(?:exactly|only|just|at\s+most)\s+)?(?:once|one\s+time)(?=\s|$)/gi
const LOCAL_ARTIFACT_PURPOSE = /\s+to\s+(?:create|generate|produce|write(?:\s+to)?)\s+/i

/** Keep offsets while excluding literal argv and path operands from prose grammar. */
export function maskQuotedOperands(text: string): string {
  return text.replace(/`[^`]*`|"(?:\\.|[^"\\])*"|'[^']*'/g, span => 'Q'.repeat(span.length))
}

export function hasArgumentSeparator(maskedCommand: string): boolean {
  return /(?:^|\s)--(?=\s|$)/.test(maskedCommand)
}

/** Separate the exact process, its execution count and optional artifact purpose. */
export function oneTimeOperationParts(clause: string): { argv: string[]; purpose?: string } | null {
  const body = /^(?:please\s+)?(?:run|execute)\s+(.+)$/i.exec(clause)?.[1]
  if (!body) return null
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
    if (masked.slice(count.index + count[0].length, end).trim()) return null
    command = body.slice(0, count.index).trim()
  }
  const argv = parseForegroundCommandClause('Run ' + command.trim())
  if (!argv || (purpose !== undefined && !purpose.trim())) return null
  return { argv, ...(purpose !== undefined ? { purpose: purpose.trim() } : {}) }
}
