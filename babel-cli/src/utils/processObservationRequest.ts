import { parseForegroundCommandClause } from './commandArgv.js'
import { splitProse } from './commandDenialProse.js'

const fileObject = String.raw`(?:(?:any|the|project|source)\s+)*(?:files?|code|anything|implementation)`
const edit = String.raw`(?:modify|edit|change|write(?:\s+to)?)`
const noEdit = new RegExp(String.raw`^(?:(?:do not|don['’]t|never|must not)\s+${edit}\s+${fileObject}|no file changes)$`, 'i')
const withoutEdit = new RegExp(String.raw`^(.+?)\s+without\s+(?:modifying|editing|changing|writing(?:\s+to)?)\s+${fileObject}$`, 'i')
const observation = /^(?:report|show|summari[sz]e)\s+(?:(?:the|its|actual|observed)\s+)*(?:(?:exit\s+)?(?:status|code)|output|results?|outcome|whether\s+(?:it|the\s+(?:command|process|check))\s+(?:passes|passed|succeeds|succeeded))$/i

/** A complete no-edit clause is a ceiling, not an independent behavior claim. */
export function isProcessNoEditConstraint(clause: string): boolean {
  return noEdit.test(clause.trim())
}

/**
 * Current task intent may request the observation of one exact process. All argv
 * still comes from the existing parser; a suffix is accepted only when the
 * whole suffix asks for that process's observed output/status or forbids edits.
 * Historical foreground descriptors keep their unchanged grammar.
 */
export function parseProcessObservationRequest(clause: string): string[] | null {
  const exact = parseForegroundCommandClause(clause)
  if (exact) return exact
  const constrained = withoutEdit.exec(clause)
  if (constrained) return parseProcessObservationRequest(constrained[1]!)
  const parts = splitProse(clause, /,?\s+(?:and|then)\s+/)
  if (parts.length !== 2 || !observation.test(parts[1]!)) return null
  return parseForegroundCommandClause(parts[0]!)
}
