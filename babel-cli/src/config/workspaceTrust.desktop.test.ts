import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { inspectWorkspaceTrust, revokeWorkspaceTrust } from './workspaceTrust.js'

test('Desktop and CLI use the same physical grant and a CLI revocation cannot be migrated back', async t => {
  const base = mkdtempSync(join(tmpdir(), 'babel-shared-trust-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'project')
  mkdirSync(root)
  const env = { ...process.env, BABEL_STATE_DIR: join(base, 'state') }
  const native = await import(new URL('../../../babel-desktop/native/project-authority.mjs', import.meta.url).href)
  const bridge = await import(new URL('../../../babel-desktop/native/workspace-trust.mjs', import.meta.url).href)
  const authority = await native.ProjectAuthority.open(join(base, 'profile', 'authority.json'))
  const identity = await native.inspectProjectIdentity(root)
  const entry = fileURLToPath(new URL('../index.ts', import.meta.url))
  const options = { entry, identity, env }
  assert.equal((await bridge.inspectCliWorkspaceTrust(options)).trusted, false)
  await authority.grant(root, identity)
  assert.equal((await bridge.ensureCliWorkspaceTrust(options)).trusted, true)
  assert.equal(inspectWorkspaceTrust(root, env).trusted, true)
  revokeWorkspaceTrust(root, env)
  await assert.rejects(bridge.ensureCliWorkspaceTrust(options), /revoked/)
  assert.equal(inspectWorkspaceTrust(root, env).trusted, false)
  const confirmed = await bridge.inspectCliWorkspaceTrust(options)
  assert.equal((await bridge.grantCliWorkspaceTrust({ entry, status: confirmed, env })).trusted, true)
  await bridge.revokeCliWorkspaceTrust({ entry, root, env })
  assert.equal(inspectWorkspaceTrust(root, env).trusted, false)
})
