import { sha256Canonical } from '../acceptance/canonical.js'
import { discoverVerifierInputClosure } from '../evidence/revisionBoundReceipt.js'
import type { TaskAcceptanceMeaning } from './taskAcceptanceMeaning.js'
import type { TaskContractV1 } from './taskContract.js'

const PREFIX = 'babel:edit-preservation:v1:'

// A constraint on file edits is discharged only by an unchanged complement.
// Keep the independent dispatch restrictions even when a snapshot is unavailable.
function restriction(text: string): string | undefined {
  if (/^(?:(?:keep|leave) (?:the )?)?(?:existing )?tests? (?:unchanged|intact)[.!]?$/i.test(text) ||
      /^do not (?:edit|change|modify) (?:the )?tests?[.!]?$/i.test(text)) return 'tests'
  return /^only (?:edit|change|modify) `?((?:[\w-]+\/)*[\w-][\w.-]*\.\w+)`?[.!]?$/i.exec(text)?.[1]
}

function snapshot(root: string, limits: readonly string[]): string | undefined {
  const closure = discoverVerifierInputClosure(root, true)
  if (closure.mode !== 'bound') return
  const files = closure.paths.filter(path => limits.some(limit => limit === 'tests'
    ? /(?:^|\/)(?:tests?|__tests__)(?:\/|$)|(?:^|[./_-])(?:test|spec)(?:[._-]|$)/i.test(path)
    : path !== limit))
  return PREFIX + sha256Canonical({ limits, files: files.sort().map(path => [path, closure.digests[path]]) })
}

/** Freeze supported edit constraints separately from the behavior and command. */
export function freezeEditPreservation(meaning: TaskAcceptanceMeaning, root: string): void {
  const rows = meaning.criteria.filter(row => row.required && row.verification.verifier_id.startsWith('meaning:') &&
    restriction(row.description) !== undefined)
  if (!rows.length || meaning.unresolved || !meaning.criteria.some(row =>
    row.required && row.verification.verifier_id.startsWith('verifier:') && row.verification.command_hash)) return
  const ref = snapshot(root, rows.map(row => restriction(row.description)!))
  if (!ref) return
  meaning.provenance.push({ kind: 'derived_acceptance', ref })
  for (const row of rows) {
    row.required = false
    row.verification_strategy = 'Edit limit enforced by comparison with the frozen workspace inputs.'
  }
}

/** Recheck additions, removals and content changes at the final revision. */
export function preservedEditsMatch(contract: TaskContractV1, root: string): boolean {
  const frozen = contract.provenance.records.filter(record => record.ref.startsWith(PREFIX))
  if (!frozen.length) return true
  const limits = contract.acceptance.filter(row => !row.required).flatMap(row => restriction(row.description) ?? [])
  return frozen.length === 1 && limits.length > 0 && frozen[0]!.ref === snapshot(root, limits)
}
