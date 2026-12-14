import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { assertHostGitCurrent, pathOnReadOnlyMount, resolveHostGit } from './hostGit.mjs'

test('readonly installation provenance uses the deepest kernel mount and component boundaries', () => {
  const mounts = '1 0 0:1 / / rw - rootfs rootfs rw\n2 1 0:2 / /tools ro - squashfs image ro\n3 2 0:3 / /tools/mutable rw - tmpfs tmpfs rw\n4 1 0:4 / /space\\040dir ro - squashfs image ro\n'
  assert.equal(pathOnReadOnlyMount('/tools/git', mounts), true)
  assert.equal(pathOnReadOnlyMount('/tools/mutable/git', mounts), false)
  assert.equal(pathOnReadOnlyMount('/tools-other/git', mounts), false)
  assert.equal(pathOnReadOnlyMount('/space dir/git', mounts), true)
  assert.equal(pathOnReadOnlyMount('/not-listed/git', ''), false)
  assert.equal(pathOnReadOnlyMount('/tools/git', `${mounts}5 1 0:5 / /tools rw - tmpfs tmpfs rw\n`), false)
})

test('a read-only bind with a writable filesystem cannot establish immutable tool provenance', () => {
  const mounts = '1 0 0:1 / / rw - rootfs rootfs rw\n2 1 0:1 /usr /tools ro - overlay overlay rw\n'
  assert.equal(pathOnReadOnlyMount('/tools/git', mounts), false)
  assert.equal(pathOnReadOnlyMount('/tools/git', mounts + '3 1 0:2 / /tools ro - squashfs image ro\n'), false,
    'an overlapping writable filesystem remains a denial')
  assert.equal(pathOnReadOnlyMount('/tools/git', '2 1 0:2 / /tools ro - squashfs image ro,rw\n'), false,
    'contradictory filesystem metadata fails closed')
  assert.equal(pathOnReadOnlyMount('/tools/git', '2 1 0:2 / /tools ro - squashfs image ro\n'), true)
})

test('inspection pins host Git and rejects project and mutable executable overrides', t => {
  const base = mkdtempSync(join(tmpdir(), 'babel-host-git-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'project')
  mkdirSync(root)
  const shadow = join(root, process.platform === 'win32' ? 'git.exe' : 'git')
  writeFileSync(shadow, 'untrusted executable'); chmodSync(shadow, 0o755)
  assert.throws(() => resolveHostGit(root, { ...process.env, BABEL_GIT_PATH: shadow }), /protected host Git/)
  const mutable = join(base, 'git')
  writeFileSync(mutable, 'untrusted executable'); chmodSync(mutable, 0o777)
  assert.throws(() => resolveHostGit(root, { ...process.env, BABEL_GIT_PATH: mutable }), /protected host Git/)
  const host = resolveHostGit(root)
  assertHostGitCurrent(host)
  assert.match(execFileSync(host.path, ['--version'], { encoding: 'utf8' }), /^git version /)
  assert.throws(() => assertHostGitCurrent({ ...host, identity: 'changed' }), /identity changed/)
})

test('Desktop first-use inspection cannot execute a project PATH shadow', t => {
  const base = mkdtempSync(join(tmpdir(), 'babel-native-git-shadow-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'project'), marker = join(base, 'executed')
  mkdirSync(root)
  // On Windows an invalid git.exe would prevent a successful inspection.
  // POSIX also exercises an executable sentinel with plausible Git output.
  const fake = join(root, process.platform === 'win32' ? 'git.exe' : 'git')
  writeFileSync(fake, `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(process.env.TEST_SENTINEL,'unexpected'); process.stderr.write('fatal: not a git repository'); process.exitCode=128;\n`)
  chmodSync(fake, 0o755)
  const moduleUrl = new URL('../../../babel-desktop/native/project-authority.mjs', import.meta.url).href
  const result = execFileSync(process.execPath, ['--input-type=module', '-e', `const {inspectProjectIdentity}=await import(${JSON.stringify(moduleUrl)}); console.log((await inspectProjectIdentity(process.cwd())).root);`], {
    cwd: root, encoding: 'utf8', timeout: 5000,
    env: { ...process.env, PATH: `${root}${delimiter}${process.env['PATH'] ?? ''}`, TEST_SENTINEL: marker },
  })
  assert.equal(result.trim(), realpathSync.native(root))
  assert.equal(existsSync(marker), false)
})
