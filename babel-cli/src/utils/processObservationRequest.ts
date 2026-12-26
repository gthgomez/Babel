import { foregroundTaskClauses, formatArgvAsCommand, parseForegroundCommandClause } from './commandArgv.js'
import { splitProse } from './commandDenialProse.js'
import { hasArgumentSeparator, maskQuotedOperands } from './oneTimeProcess.js'

const fileObject = String.raw`(?:(?:all|any|the|project|source|existing|current)\s+)*(?:files?|code|anything|implementation)`
const edit = String.raw`(?:modify|edit|change|create|delete|write(?:\s+to)?)`
const noEdit = new RegExp(String.raw`^(?:(?:do not|don['’]t|never|must not)\s+${edit}(?:(?:,\s*(?:(?:or|and)\s+)?|\s+(?:or|and)\s+)${edit})*\s+${fileObject}|no file changes)$`, 'i')
const preserve = new RegExp(String.raw`^(?:keep|leave)\s+${fileObject}\s+(?:unchanged|untouched|intact)$`, 'i')
const withoutEdit = new RegExp(String.raw`^(.+?)\s+without\s+(?:modifying|editing|changing|writing(?:\s+to)?)\s+${fileObject}$`, 'i')
const observation = new RegExp([
  String.raw`^(?:please\s+)?(?:(?:report|show|summari[sz]e|tell|say|state)(?:\s+(?:me|us))?|let\s+me\s+know)\s+`,
  String.raw`(?:(?:the|its|their|actual|observed|exact|full|complete|test|command|process|check|any)\s+)*`,
  String.raw`(?:`,
  String.raw`(?:exit\s+)?(?:status|code)|output|results?|outcome|failures?|errors?|failure\s+if\s+one\s+appears`,
  String.raw`|whether\s+(?:it|they|the\s+(?:command|process|check|tests?|suite))\s+(?:passes|passed|succeeds|succeeded|fails|failed|works|worked)`,
  String.raw`|if\s+(?:it|they|the\s+(?:command|process|check|tests?|suite))\s+(?:passes|passed|succeeds|succeeded|fails|failed|works|worked)`,
  String.raw`|(?:what|which)\s+(?:passed|failed|happened|was\s+printed|is\s+the\s+(?:output|result|status|exit\s+code))`,
  String.raw`|how\s+(?:many|much)\b[^.;]*?\b(?:pass(?:es|ed)?|fail(?:ed|s)?|print(?:ed)?|ran|run|return(?:ed)?|report(?:ed)?|lines?|tests?|files?|matches?|items?)\b[^.;]*`,
  String.raw`)$`,
].join(''), 'i')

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

function parseObservedProcess(clause: string): string[] | null {
  const operand = /^(?:please\s+)?(?:run|execute)\s+(.+)$/i.exec(clause)?.[1]
  return operand ? parseForegroundCommandClause('Run ' + stripVerifierWorkspaceQualifier(operand)) : null
}

/** A complete no-edit clause is a ceiling, not an independent behavior claim. */
export function isProcessNoEditConstraint(clause: string): boolean {
  return noEdit.test(clause.trim()) || preserve.test(clause.trim())
}

/**
 * Current task intent may request the observation of one exact process. All argv
 * still comes from the existing parser; a suffix is accepted only when the
 * whole suffix asks for that process's observed output/status or forbids edits.
 * Historical foreground descriptors keep their unchanged grammar.
 */
export function parseProcessObservationRequest(clause: string): string[] | null {
  const exact = parseObservedProcess(clause)
  if (exact) return exact
  const constrained = withoutEdit.exec(clause)
  if (constrained) return parseProcessObservationRequest(constrained[1]!)
  const parts = splitProse(clause, /,?\s+(?:and\s+then|and|then)\s+/)
  if (parts.length !== 2 || !observation.test(parts[1]!)) return null
  return parseObservedProcess(parts[0]!)
}

/** Bind just one process observation and any explicit ceiling on workspace edits. */
export function singleProcessObservationCommand(text: string): string | null {
  const clauses = foregroundTaskClauses([text]).filter(clause => !isProcessNoEditConstraint(clause));
  const [request, report] = clauses;
  if (!request || clauses.length > 2 || (report !== undefined && !observation.test(report))) return null;
  const argv = parseProcessObservationRequest(request);
  return argv ? formatArgvAsCommand(argv) : null;
}
