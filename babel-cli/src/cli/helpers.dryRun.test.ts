import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildApprovalProfilePayload } from '../commands/coreCommandSupport.js'
import { readApprovalProfileStatus } from '../config/approvalProfiles.js'
import { renderDryRunSummary } from '../ui/renderers.js'
import { writeDryRunState } from './helpers.js'

test('permission and dry status distinguish authorized chat edits from explicit simulation', t => {
  const dir = mkdtempSync(join(tmpdir(), 'babel-dry-status-'))
  const original = process.env
  process.env = { ...original, BABEL_CONFIG_DIR: dir, BABEL_RUNTIME_MODE: 'act' }
  t.after(() => {
    process.env = original
    rmSync(dir, { recursive: true, force: true })
  })
  for (const key of ['BABEL_DRY_RUN', 'BABEL_DRY_RUN_SOURCE', 'BABEL_LIVE', 'BABEL_SHADOW_ROOT']) {
    delete process.env[key]
  }
  const status = () => {
    const current = readApprovalProfileStatus()
    const payload = buildApprovalProfilePayload(current)
    return { ...current.dryRun, action: String(payload['action']), summary: renderDryRunSummary(current.dryRun) }
  }
  const fresh = status()
  assert.equal(fresh.source, 'default')
  assert.equal(fresh.effective, true)
  assert.equal(fresh.chatEdits.mode, 'per-action')
  assert.match(fresh.summary, /authorized.*edit.*live/i)
  assert.match(fresh.action, /authorized.*edit.*live/i)
  writeDryRunState(true)
  assert.equal(status().source, 'persisted')
  assert.match(status().action, /simulated/i)
  process.env['BABEL_DRY_RUN_SOURCE'] = 'session'
  process.env['BABEL_DRY_RUN'] = '0'
  assert.equal(status().effective, false)
  assert.match(status().action, /edit files and run local checks/i)
  process.env['BABEL_LIVE'] = '1'
  process.env['BABEL_DRY_RUN'] = 'on'
  delete process.env['BABEL_DRY_RUN_SOURCE']
  assert.equal(status().effective, true)
  assert.equal(status().sessionOverride, true)
  assert.match(status().action, /simulated/i)
  delete process.env['BABEL_DRY_RUN']
  process.env['BABEL_SHADOW_ROOT'] = dir
  assert.match(status().action, /shadow/i)
  process.env['BABEL_RUNTIME_MODE'] = 'plan'
  assert.match(status().action, /read-only/i)
})
