// License: Apache-2.0 — see LICENSE
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, copyFileSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'

test('required native setup rejects a different executable before selecting project tests', () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-native-rg-setup-'))
  try {
    const bin = join(root, 'bin'); mkdirSync(bin)
    // A real executable that accepts --version, with a deliberately wrong identity.
    copyFileSync(process.execPath,join(bin,process.platform === 'win32' ? 'rg.exe' : 'rg'))
    const script = fileURLToPath(new URL('../../babel-cli/scripts/run_ripgrep_qualification.mjs',import.meta.url))
    const result = spawnSync(process.execPath,[script,'native'],{cwd:root,encoding:'utf8',timeout:30000,
      env:{...process.env,PATH:bin}})
    assert.notEqual(result.status,0)
    assert.match(result.stderr,/Native qualification requires pinned ripgrep 15\.1\.0/)
    assert.ok(!result.stderr.includes('ENOENT'), 'Setup must fail before looking for test source')
  } finally { rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100}) }
})

test('required native setup rejects an absent executable before selecting project tests', () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-native-rg-absent-'))
  try {
    const script = fileURLToPath(new URL('../../babel-cli/scripts/run_ripgrep_qualification.mjs',import.meta.url))
    const result = spawnSync(process.execPath,[script,'native'],{cwd:root,encoding:'utf8',timeout:30000,env:{...process.env,PATH:''}})
    assert.notEqual(result.status,0)
    assert.match(result.stderr,/Native qualification requires a real rg executable/)
    assert.ok(!result.stderr.includes('ENOENT'), 'Setup must fail before looking for test source')
  } finally { rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100}) }
})
