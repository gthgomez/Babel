import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { isExplicitDryRunEnabled, resolveExecutorDryRun } from './dryRun.js'
import { planApplyCapability } from '../commands/planApplySupport.js'
import { printBanner } from '../commands/coreCommands.js'

test('explicit simulation has the same meaning at executor, apply and banner boundaries', t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-dry-surface-'))
  const original = process.env
  const base = { ...original, BABEL_CONFIG_DIR: root, BABEL_RUNTIME_MODE: 'act', BABEL_LIVE: '1', BABEL_READ_ONLY: 'false' }
  t.after(() => { process.env = original; rmSync(root, { recursive: true, force: true }) })
  let output = ''
  t.mock.method(process.stdout, 'write', (chunk: string | Uint8Array) => { output += String(chunk); return true })
  for (const value of ['true', '1', 'yes', 'on', 'TRUE', ' On ']) {
    process.env = { ...base, BABEL_DRY_RUN: value }
    assert.equal(isExplicitDryRunEnabled(), true)
    assert.equal(resolveExecutorDryRun().dryRun, true)
    assert.equal(planApplyCapability('plan_example').available, false)
    output = ''
    printBanner()
    assert.match(output, /DRY RUN/)
  }
  for (const value of ['false', '0', 'no', 'off', 'invalid']) {
    process.env = { ...base, BABEL_DRY_RUN: value }
    assert.equal(isExplicitDryRunEnabled(), false)
    assert.equal(resolveExecutorDryRun().dryRun, false)
    assert.equal(planApplyCapability('plan_example').available, true)
    output = ''
    printBanner()
    assert.doesNotMatch(output, /DRY RUN/)
  }
})
