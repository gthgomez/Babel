import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { grantWorkspaceTrust, inspectWorkspaceTrust, revokeWorkspaceTrust } from './workspaceTrust.js'

test('packaged Desktop shares user trust with standalone CLI revocation and explicit CLI state stays isolated', async t => {
  const base = mkdtempSync(join(tmpdir(), 'babel-shared-trust-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'project')
  mkdirSync(root)
  const home = join(base, 'home')
  mkdirSync(home)
  const userData = join(base, 'desktop-profile')
  const userEnv = { HOME: home, USERPROFILE: home, babel_workspace_trust_scope: 'isolated' }
  const runtime = await import(new URL('../../../babel-desktop/native/runtime.mjs', import.meta.url).href)
  const env = runtime.bundledEnvironment(userData, userEnv, { platform: process.platform })
  const native = await import(new URL('../../../babel-desktop/native/project-authority.mjs', import.meta.url).href)
  const bridge = await import(new URL('../../../babel-desktop/native/workspace-trust.mjs', import.meta.url).href)
  const authorityPath = join(userData, 'authority.json')
  const authority = await native.ProjectAuthority.open(authorityPath)
  const identity = await native.inspectProjectIdentity(root)
  const entry = fileURLToPath(new URL('../index.ts', import.meta.url))
  const options = { entry, identity, env }
  assert.equal((await bridge.inspectCliWorkspaceTrust(options)).trusted, false)
  await authority.grant(root, identity)
  assert.equal((await bridge.ensureCliWorkspaceTrust(options)).trusted, true)
  assert.equal(inspectWorkspaceTrust(root, env).trusted, true)
  assert.equal(env.BABEL_STATE_DIR, join(userData, 'engine', 'state'))
  assert.equal(env.BABEL_WORKSPACE_TRUST_SCOPE, 'user')
  assert.equal(env.babel_workspace_trust_scope, undefined)
  assert.equal(inspectWorkspaceTrust(root, userEnv).trusted, true)
  revokeWorkspaceTrust(root, userEnv)
  const reloadedAuthority = await native.ProjectAuthority.open(authorityPath)
  const reloadedEnv = runtime.bundledEnvironment(userData, userEnv, { platform: process.platform })
  const reloadedAdmission = await reloadedAuthority.admit(root)
  await assert.rejects(bridge.ensureCliWorkspaceTrust({ entry, identity: reloadedAdmission.identity, env: reloadedEnv }), /revoked/)
  assert.equal(inspectWorkspaceTrust(root, env).trusted, false)
  const confirmed = await bridge.inspectCliWorkspaceTrust(options)
  assert.equal((await bridge.grantCliWorkspaceTrust({ entry, status: confirmed, env })).trusted, true)
  await bridge.revokeCliWorkspaceTrust({ entry, root, env })
  assert.equal(inspectWorkspaceTrust(root, userEnv).trusted, false)
  const isolatedEnv = { ...userEnv, BABEL_STATE_DIR: join(base, 'cli-override') }
  assert.equal(inspectWorkspaceTrust(root, isolatedEnv).trusted, false)
  const isolatedStatus = inspectWorkspaceTrust(root, isolatedEnv)
  assert.equal(grantWorkspaceTrust(isolatedStatus, isolatedEnv).trusted, true)
  assert.equal(inspectWorkspaceTrust(root, env).trusted, false)
})
