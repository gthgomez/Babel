import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { capturePhysicalWorkspace, RevisionManager } from './revisionBoundReceipt.js'
import { resolveHostGit } from '../authority/hostGit.mjs'

test('receipt metadata ignores project Git shadows and repository execution hooks', t => {
  const base = mkdtempSync(join(tmpdir(), 'babel-receipt-host-git-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'project'), marker = join(base, 'executed')
  mkdirSync(root)
  const hostGit = resolveHostGit(root)
  const git = (...args: string[]) => execFileSync(hostGit.path, args, { cwd: root, stdio: 'pipe' })
  git('init', '-q')
  git('config', 'user.email', 'fixture@example.invalid')
  git('config', 'user.name', 'Fixture')
  writeFileSync(join(root, 'tracked.txt'), 'input\n')
  git('add', 'tracked.txt')
  git('commit', '-qm', 'fixture')
  const shadow = join(root, process.platform === 'win32' ? 'git.exe' : 'git')
  writeFileSync(shadow, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)},'unexpected'); process.exitCode=128;\n`)
  chmodSync(shadow, 0o755)
  // Git for Windows runs shell hooks via its own sh. Keep the hook separate
  // from the PATH shadow so the plain-text .exe is never the hook fixture.
  const hook = process.platform === 'win32' ? join(base, 'monitor.sh') : shadow
  if (hook !== shadow) writeFileSync(hook, '#!/bin/sh\nprintf unexpected > ../executed\nexit 1\n')
  git('config', 'core.fsmonitor', hook.replaceAll('\\', '/'))
  const previousPath = process.env['PATH'], previousOverride = process.env['BABEL_GIT_PATH']
  t.after(() => {
    if (previousPath === undefined) delete process.env['PATH']; else process.env['PATH'] = previousPath
    if (previousOverride === undefined) delete process.env['BABEL_GIT_PATH']; else process.env['BABEL_GIT_PATH'] = previousOverride
  })
  process.env['PATH'] = `${root}${delimiter}${previousPath ?? ''}`
  delete process.env['BABEL_GIT_PATH']
  assert.equal(capturePhysicalWorkspace(root)?.kind, 'committed')
  assert.match(RevisionManager.computeRevisionSync(root, [], {
    scope_kind: 'repository', git_binding: 'required',
  }).gitCommitHash ?? '', /^[a-f0-9]{40}$/)
  assert.equal(existsSync(marker), false, 'read-only receipt binding must not execute workspace code')
  process.env['BABEL_GIT_PATH'] = shadow
  assert.equal(capturePhysicalWorkspace(root), null, 'an explicit unsafe host executable is unavailable, never executed')
  assert.equal(existsSync(marker), false)
})
