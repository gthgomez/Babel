/**
 * Durable verifier custody for interrupted/restarted runs.
 *
 * ChatEngine freezes verifier dependency hashes at admission to detect test
 * tampering. On a cold resume, those hashes were previously lost, forcing every
 * resumed task with verifier custody into an indefinite custody failure even
 * when the candidate and verifier inputs were untouched. Persist the baseline
 * hash map alongside the contract hash in the private run directory so a
 * resumed engine can restore the exact baseline custody or fail closed if the
 * file is missing, stale, or corrupt.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const FILENAME = 'verifier-custody.json'

interface CustodyRecord {
  version: 1
  contract_hash: string
  hashes: Record<string, string>
}

export function saveVerifierCustody(
  runDir: string,
  contractHash: string,
  hashes: ReadonlyMap<string, string>,
): void {
  if (contractHash.length === 0 || hashes.size === 0) return
  try {
    mkdirSync(runDir, { recursive: true })
    const record: CustodyRecord = {
      version: 1,
      contract_hash: contractHash,
      hashes: Object.fromEntries([...hashes.entries()].sort(([a], [b]) => a.localeCompare(b))),
    }
    const target = join(runDir, FILENAME)
    const temp = `${target}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(record), { mode: 0o600 })
    renameSync(temp, target)
  } catch { /* fail closed on resume if custody could not be persisted */ }
}

export function restoreVerifierCustody(
  runDir: string,
  contractHash: string,
): Map<string, string> | null {
  if (contractHash.length === 0) return null
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(runDir, FILENAME), 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const record = parsed as Partial<CustodyRecord>
    if (record.version !== 1 || record.contract_hash !== contractHash ||
      record.hashes === null || typeof record.hashes !== 'object' || Array.isArray(record.hashes)) return null
    const hashes = new Map<string, string>()
    for (const [key, value] of Object.entries(record.hashes)) {
      if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) return null
      hashes.set(key, value)
    }
    return hashes.size > 0 ? hashes : null
  } catch { return null }
}
