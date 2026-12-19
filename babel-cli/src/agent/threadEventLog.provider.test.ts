import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createThreadEventLog, persistThreadEventLog, serializeThreadEventLog } from './threadEventLog.js'

test('provider phases reuse only unchanged thread bytes from a successful write', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'provider-phase-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const log = createThreadEventLog('thread-a')
  const save = () => persistThreadEventLog(dir, log, 'provider')
  const file = await save()
  const inode = () => statSync(file, { bigint: true }).ino
  const original = inode()
  await save()
  assert.equal(inode(), original)

  const replacement = file + '.replacement'
  writeFileSync(replacement, serializeThreadEventLog(log))
  renameSync(replacement, file)
  const replaced = inode()
  await save()
  assert.notEqual(inode(), replaced, 'foreign replacement is not a prior flush')

  writeFileSync(file, serializeThreadEventLog(log).replace('thread-a', 'thread-b'))
  await save()
  assert.equal(readFileSync(file, 'utf8'), serializeThreadEventLog(log))
  unlinkSync(file)
  await save()
  assert.equal(readFileSync(file, 'utf8'), serializeThreadEventLog(log))
  const before = inode()
  await persistThreadEventLog(dir, log)
  assert.notEqual(inode(), before, 'ordinary checkpoints still replace their primary')
  const other = createThreadEventLog('thread-b')
  await persistThreadEventLog(dir, other, 'provider')
  await save()
  assert.equal(readFileSync(file, 'utf8'), serializeThreadEventLog(log))
})
