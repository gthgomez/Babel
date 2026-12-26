import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { restoreVerifierCustody, saveVerifierCustody } from './verifierCustodyPersistence.js'

const DIGEST = 'a'.repeat(64)

test('verifier custody restores only for the exact contract and valid hashes', t => {
  const runDir = mkdtempSync(join(tmpdir(), 'babel-custody-'))
  t.after(() => rmSync(runDir, { recursive: true, force: true }))
  assert.equal(restoreVerifierCustody(runDir, 'contract-1'), null)

  saveVerifierCustody(runDir, 'contract-1', new Map([['test/value.test.mjs', DIGEST]]))
  assert.deepEqual([...restoreVerifierCustody(runDir, 'contract-1')?.entries() ?? []], [
    ['test/value.test.mjs', DIGEST],
  ])
  assert.equal(restoreVerifierCustody(runDir, 'contract-2'), null)

  writeFileSync(join(runDir, 'verifier-custody.json'), JSON.stringify({
    version: 1, contract_hash: 'contract-1', hashes: { 'test/value.test.mjs': 'short' },
  }))
  assert.equal(restoreVerifierCustody(runDir, 'contract-1'), null)
})
