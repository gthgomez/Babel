import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { SafeExecutor } from '../sandbox.js'
import { authorizeWorkspaceExecution, assertWorkspaceExecutionTrust, grantWorkspaceTrust, inspectWorkspaceIdentity, inspectWorkspaceTrust, revokeWorkspaceTrust, revokeWorkspaceTrustIfCurrent, withWorkspaceTrust } from './workspaceTrust.js'

function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'babel-project-trust-'))
  const root = join(base, 'project')
  const state = join(base, 'state')
  const other = join(base, 'other')
  mkdirSync(root); mkdirSync(other)
  writeFileSync(join(root, 'note.txt'), 'ordinary code')
  const env = { ...process.env, BABEL_STATE_DIR: state, BABEL_EXECUTION_PROFILE: 'host_native', BABEL_RUNTIME_MODE: 'act' }
  t.after(() => rmSync(base, { recursive: true, force: true }))
  return { base, root, state, other, env }
}

test('inspection has no trust ceremony or writes, while first executable dispatch is denied', async t => {
  const f = fixture(t)
  const original = process.env
  process.env = f.env
  t.after(() => { process.env = original })
  let prompts = 0
  await withWorkspaceTrust(async () => {
    const executor = new SafeExecutor(f.root)
    assert.match(executor.fileRead('note.txt').stdout, /ordinary code/)
    assert.equal(existsSync(f.state), false)
    const sync = executor.shellExec('node --version', f.root, 3000)
    assert.match(sync.stderr, /WORKSPACE_TRUST_REQUIRED/)
    assert.equal(sync.process_started, undefined)
    const asyncResult = await executor.shellExecAsync('node --version', f.root, 3000)
    assert.match(asyncResult.stderr, /WORKSPACE_TRUST_REQUIRED/)
    assert.equal(asyncResult.process_started, undefined)
    await assert.rejects(authorizeWorkspaceExecution(f.root), /WORKSPACE_TRUST_REQUIRED/)
    assert.equal(prompts, 1, 'one declined decision must not prompt repeatedly')
    assert.equal(existsSync(f.state), false)
  }, { env: f.env, confirm: async () => { prompts += 1; return false } })
})

test('one confirmed physical project executes normally, persists, and never grants an alternate cwd', async t => {
  const f = fixture(t)
  const original = process.env
  process.env = f.env
  t.after(() => { process.env = original })
  writeFileSync(join(f.root, 'check.test.mjs'), "import { writeFileSync } from 'node:fs'; import test from 'node:test'; test('actually ran', () => writeFileSync('executed.txt', 'yes'))\n")
  let prompts = 0
  await withWorkspaceTrust(async () => {
    const executor = new SafeExecutor(f.root)
    const first = await executor.shellExecAsync('node --test check.test.mjs', f.root, 5000, 'test_run')
    assert.equal(first.exit_code, 0, first.stderr)
    assert.equal(first.process_started, true)
    assert.equal(readFileSync(join(f.root, 'executed.txt'), 'utf8'), 'yes')
    assert.equal(executor.shellExec('node --version', f.root, 3000).exit_code, 0)
    const outside = await executor.shellExecAsync('node --version', f.other, 3000)
    assert.notEqual(outside.exit_code, 0)
    assert.equal(outside.process_started, undefined)
    assert.equal(prompts, 1)
  }, { env: f.env, confirm: async () => { prompts += 1; return true } })
  await withWorkspaceTrust(async () => {
    await authorizeWorkspaceExecution(f.root)
    assertWorkspaceExecutionTrust(f.root)
    await assert.rejects(authorizeWorkspaceExecution(f.other), /WORKSPACE_TRUST_REQUIRED/)
  }, { env: f.env, confirm: async () => false })
})

test('a Desktop child cannot inherit a replacement grant before its first command', async t => {
  const f = fixture(t)
  const first = grantWorkspaceTrust(inspectWorkspaceTrust(f.root, f.env), f.env)
  assert.ok(first.revision)
  const desktopEnv = {
    ...f.env, BABEL_DESKTOP_IPC: '1', BABEL_DESKTOP_WORKSPACE_TRUST_REVISION: first.revision,
  }
  revokeWorkspaceTrust(f.root, f.env)
  const replacement = grantWorkspaceTrust(inspectWorkspaceTrust(f.root, f.env), f.env)
  assert.ok(replacement.revision)

  await withWorkspaceTrust(async () => {
    await assert.rejects(authorizeWorkspaceExecution(f.root), /WORKSPACE_TRUST_CHANGED/)
  }, { env: desktopEnv, confirm: async () => assert.fail('A stale process must not prompt for a replacement grant') })
  await withWorkspaceTrust(() => authorizeWorkspaceExecution(f.root), {
    env: { ...desktopEnv, BABEL_DESKTOP_WORKSPACE_TRUST_REVISION: replacement.revision },
  })
})

test('revocation immediately prevents another start in an admitted invocation', async t => {
  const f = fixture(t)
  grantWorkspaceTrust(inspectWorkspaceTrust(f.root, f.env), f.env)
  await withWorkspaceTrust(async () => {
    await authorizeWorkspaceExecution(f.root)
    revokeWorkspaceTrust(f.root, f.env)
    assert.throws(() => assertWorkspaceExecutionTrust(f.root), /WORKSPACE_TRUST_CHANGED/)
    await assert.rejects(authorizeWorkspaceExecution(f.root), /WORKSPACE_TRUST_CHANGED/)
  }, { env: f.env, confirm: async () => { throw new Error('Revocation must not reopen confirmation within a running invocation') } })
  assert.equal(inspectWorkspaceTrust(f.root, f.env).trusted, false)
})

test('conditional compensation revokes only its exact current grant receipt', t => {
  const f = fixture(t)
  const receipt = grantWorkspaceTrust(inspectWorkspaceTrust(f.root, f.env), f.env)
  const revoked = revokeWorkspaceTrustIfCurrent(receipt, f.env)
  assert.equal(revoked.trusted, false)
  assert.notEqual(revoked.revision, receipt.revision)
  assert.equal(inspectWorkspaceTrust(f.root, f.env).trusted, false)
  assert.throws(() => revokeWorkspaceTrustIfCurrent(receipt, f.env), /trust changed/)
  assert.throws(() => revokeWorkspaceTrustIfCurrent({ ...receipt, revision: null }, f.env), /exact workspace trust grant receipt/)
  assert.throws(() => revokeWorkspaceTrustIfCurrent(revoked, f.env), /exact workspace trust grant receipt/)
})

test('conditional compensation preserves a later independent CLI decision', t => {
  const f = fixture(t)
  const original = grantWorkspaceTrust(inspectWorkspaceTrust(f.root, f.env), f.env)
  const newer = grantWorkspaceTrust(inspectWorkspaceTrust(f.root, f.env), f.env)
  assert.throws(() => revokeWorkspaceTrustIfCurrent(original, f.env), /trust changed/)
  assert.deepEqual(inspectWorkspaceTrust(f.root, f.env), newer)
  const revoked = revokeWorkspaceTrust(f.root, f.env)
  assert.throws(() => revokeWorkspaceTrustIfCurrent(newer, f.env), /trust changed/)
  assert.deepEqual(inspectWorkspaceTrust(f.root, f.env), revoked)
})

test('conditional compensation never follows a replacement physical root', t => {
  const f = fixture(t)
  const original = grantWorkspaceTrust(inspectWorkspaceTrust(f.root, f.env), f.env)
  renameSync(f.root, join(f.base, 'original-project')); mkdirSync(f.root)
  const newer = grantWorkspaceTrust(inspectWorkspaceTrust(f.root, f.env), f.env)
  assert.throws(() => revokeWorkspaceTrustIfCurrent(original, f.env), /identity changed/)
  assert.deepEqual(inspectWorkspaceTrust(f.root, f.env), newer)
})

test('a cwd remapped outside the selected root during consent never starts a command', async t => {
  const f = fixture(t)
  const original = process.env
  process.env = f.env
  t.after(() => { process.env = original })
  const cwd = join(f.root, 'child')
  mkdirSync(cwd)
  await withWorkspaceTrust(async () => {
    const result = await new SafeExecutor(f.root).shellExecAsync('node --version', cwd, 3000)
    assert.notEqual(result.exit_code, 0)
    assert.equal(result.process_started, undefined)
    assert.match(result.stderr, /identity changed|working.directory/i)
  }, { env: f.env, confirm: async () => {
    renameSync(cwd, join(f.root, 'original-child'))
    symlinkSync(f.other, cwd, process.platform === 'win32' ? 'junction' : 'dir')
    return true
  } })
})

test('root replacement and a change during confirmation never inherit a grant', async t => {
  const f = fixture(t)
  const confirmed = inspectWorkspaceTrust(f.root, f.env)
  grantWorkspaceTrust(confirmed, f.env)
  await withWorkspaceTrust(async () => {
    await authorizeWorkspaceExecution(f.root)
    renameSync(f.root, join(f.base, 'old')); mkdirSync(f.root)
    assert.throws(() => assertWorkspaceExecutionTrust(f.root), /WORKSPACE_TRUST_CHANGED/)
  }, { env: f.env })
  assert.equal(inspectWorkspaceTrust(f.root, f.env).trusted, false)
  assert.throws(() => grantWorkspaceTrust(confirmed, f.env), /identity changed/i)
})

test('a revoke while confirmation is open invalidates the pending answer', async t => {
  const f = fixture(t)
  await withWorkspaceTrust(async () => {
    await assert.rejects(authorizeWorkspaceExecution(f.root), /trust changed while confirming/i)
  }, { env: f.env, confirm: async () => { revokeWorkspaceTrust(f.root, f.env); return true } })
  assert.equal(inspectWorkspaceTrust(f.root, f.env).trusted, false)
})

test('physical aliases share trust, while Git replacement and redirected worktrees invalidate it', t => {
  const f = fixture(t)
  const git = (args: string[]) => execFileSync('git', args, { cwd: f.root, env: { ...f.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' }, stdio: 'pipe' })
  const alias = join(f.base, 'alias')
  symlinkSync(f.root, alias, process.platform === 'win32' ? 'junction' : 'dir')
  grantWorkspaceTrust(inspectWorkspaceTrust(alias, f.env), f.env)
  assert.equal(inspectWorkspaceTrust(f.root, f.env).trusted, true)
  git(['init', '-q'])
  assert.equal(inspectWorkspaceTrust(f.root, f.env).trusted, false)
  grantWorkspaceTrust(inspectWorkspaceTrust(f.root, f.env), f.env)
  git(['symbolic-ref', 'HEAD', 'refs/heads/different'])
  assert.equal(inspectWorkspaceTrust(f.root, f.env).trusted, true)
  renameSync(join(f.root, '.git'), join(f.base, 'old-git'))
  git(['init', '-q'])
  assert.equal(inspectWorkspaceTrust(f.root, f.env).trusted, false)
  git(['config', 'core.worktree', f.other])
  assert.throws(() => inspectWorkspaceIdentity(f.root), /physical project binding/)
})

test('a project cannot host its own authority record or follow a linked trust directory', t => {
  const f = fixture(t)
  assert.throws(() => inspectWorkspaceTrust(f.root, { ...f.env, BABEL_STATE_DIR: join(f.root, 'state') }), /outside the project/)
  const alias = join(f.base, 'nested-alias')
  symlinkSync(f.root, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const missing = join(alias, 'absent', 'state')
  assert.throws(() => inspectWorkspaceTrust(f.root, { ...f.env, BABEL_STATE_DIR: missing }), /outside the project/)
  assert.equal(existsSync(join(f.root, 'absent')), false)
  mkdirSync(f.state)
  symlinkSync(f.other, join(f.state, 'workspace-trust'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => inspectWorkspaceTrust(f.root, f.env), /Unsafe workspace trust storage/)
})
