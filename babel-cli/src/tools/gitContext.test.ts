import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gitContext } from './gitContext.js'

test('Git status preserves the first unstaged path and literal unusual filenames', () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-git-observation-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  try {
    git('init', '--quiet')
    writeFileSync(join(root, 'alpha.txt'), 'before\n')
    git('add', 'alpha.txt')
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'fixture')
    writeFileSync(join(root, 'alpha.txt'), 'after\n')
    // Win32 strips trailing spaces and reserves double quotes.
    const names = [' spaced name.txt', 'caf\u00e9.txt', "single'quote.txt",
      ...(process.platform === 'win32' ? [] : [' spaced name.txt ', 'quoted"name.txt'])]
    for (const name of names) writeFileSync(join(root, name), 'kept\n')
    const result = gitContext(root)
    assert.deepEqual(result.files.find(file => file.path === 'alpha.txt'), { status: 'M', path: 'alpha.txt' })
    for (const name of names) {
      assert.ok(result.files.some(file => file.path === name), name)
    }
    git('add', 'alpha.txt')
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'updated fixture')
    renameSync(join(root, 'alpha.txt'), join(root, 'renamed target.txt'))
    git('add', '-A')
    assert.ok(gitContext(root).files.some(file => file.status.startsWith('R') && file.path === 'renamed target.txt'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
