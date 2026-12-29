import { foregroundTaskClauses } from './commandArgv.js'

/** A relative exclusion binds only earlier, explicit edit targets in active owner prose. */
export interface RelativeEditLimit {
  clause: string
  paths: string[]
}

export const CORRECTION_VERBS = 'correct|rectify|adjust|amend'
const EDIT = String.raw`(?:fix|repair|${CORRECTION_VERBS}|update|change|modify|edit|touch|patch|refactor|replace|rename|create|write|add|remove|delete|convert|migrate|port)`
const exclusiveVerb = `(?:change|edit|modify|touch|update|fix|${CORRECTION_VERBS})`
const passiveEditVerb = '(?:changed|edited|modified|touched|updated|fixed|corrected|rectified|adjusted|amended)'
export const EXCLUSIVE_EDIT_SOURCE = String.raw`(?:please\s+)?(?:(?:only\s+${exclusiveVerb}|${exclusiveVerb}\s+only)\s+(.+)|${exclusiveVerb}\s+(.+)\s+only|only\s+(.+?)\s+(?:can|may|should|must)\s+be\s+${passiveEditVerb})`
const PREFIX = String.raw`(?:(?:also|additionally|then)\s+)?(?:(?:can|could|would)\s+you\s+|i\s+(?:want|need)\s+you\s+to\s+)?(?:please\s+)?`
const EXCLUSION = new RegExp(String.raw`^${PREFIX}(?:do not|don['’]t|never|must not)\s+${EDIT}\s+(?:anything else|(?:any |all )?other files?)$`, 'i')
const EDIT_TARGETS = new RegExp(String.raw`^${PREFIX}${EDIT}\s+(?:(?:the\s+)?files?\s+)?(.+)$`, 'i')
const PATH = /^(?:`([^`]+)`|"([^"]+)"|'([^']+)'|([\p{L}\p{N}_.\/\\-]+))$/u

function explicitPaths(text: string): string[] {
  // Purpose or result prose can follow the named targets; a second imperative
  // cannot silently become another target. Quotes preserve literal spaces.
  const quoteMask = text.replace(/`[^`]*`|"[^"]*"|'[^']*'/g, value => 'Q'.repeat(value.length))
  const purpose = /\s+(?:so|to|with|by|without|only if)\s+/i.exec(quoteMask)
  const operands = purpose ? text.slice(0, purpose.index) : text
  const parts = operands.split(/,\s*(?:and\s+)?|\s+and\s+/i)
  const paths = parts.map(part => PATH.exec(part.trim())?.slice(1).find(Boolean))
  if (!paths.length || paths.some(path => !path || path.split(/[\\/]/).includes('..') ||
    (!/[.\/\\]/.test(path) && !/^(?:README|CHANGELOG|LICENSE|Makefile|Dockerfile)$/.test(path)))) return []
  return paths as string[]
}

/** A portable workspace-relative named destination suitable for durable replay. */
export function isDirectedArtifactDestination(value: unknown): value is string {
  return typeof value === 'string' && /^[\w./\\-]+$/.test(value) &&
    value.split(/[\\/]/).every(part => part !== '' && part !== '..') && value !== '.'
}

/** A complete exclusive path ceiling does not itself request an implementation. */
export function isExclusivePathEditConstraint(clause: string): boolean {
  const target = new RegExp('^' + EXCLUSIVE_EDIT_SOURCE + '$', 'i').exec(clause)
  const text = target?.slice(1).find(Boolean)
  if (!text) return false
  const mask = text.replace(/`[^`]*`|"[^"]*"|'[^']*'/g, value => 'Q'.repeat(value.length))
  if (/\s+(?:so|to|with|by|without|only if)\s+/i.test(mask)) return false
  return explicitPaths(text).length > 0
}

/** Empty paths mean an unresolved restriction, never a broad grant. */
export function relativeEditLimits(activeProse: readonly string[]): RelativeEditLimit[] {
  const targets = new Set<string>()
  const limits: RelativeEditLimit[] = []
  for (const clause of foregroundTaskClauses(activeProse, true, 'keep-prefix')) {
    // The relative exclusion may follow the edit in the same comma clause.
    const pieces = clause.split(/,?\s+(?:and|but)\s+(?=(?:do not|don['’]t|never|must not)\s+)/i).flatMap(part => {
      const masked = part.replace(/`[^`]*`|"[^"]*"|'[^']*'/g, value => ' '.repeat(value.length))
      for (const match of masked.matchAll(/\b(?:do not|don['’]t|never|must not)\s+/gi)) {
        if (match.index > 0 && EXCLUSION.test(part.slice(match.index)))
          return [part.slice(0, match.index).trim().replace(/[,;]$/, ''), part.slice(match.index)]
      }
      return [part]
    })
    for (const piece of pieces) {
      if (EXCLUSION.test(piece)) {
        limits.push({ clause: piece, paths: [...targets] })
        continue
      }
      const target = EDIT_TARGETS.exec(piece)?.[1]
      if (target) for (const path of explicitPaths(target)) targets.add(path)
    }
  }
  return limits
}

export function hasResolvedRelativeEditLimit(activeProse: readonly string[], clause: string): boolean {
  const key = clause.trim().replace(/\s+/g, ' ').toLowerCase()
  return relativeEditLimits(activeProse).some(limit => limit.paths.length > 0 &&
    limit.clause.trim().replace(/\s+/g, ' ').toLowerCase() === key)
}
