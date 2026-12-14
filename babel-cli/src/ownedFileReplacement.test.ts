import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync, existsSync, ftruncateSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync, writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  __testOnlySetOwnedFileReplacementFault, getOwnedFileReplacementCapturePaths,
  replaceOwnedFileIfScoped, withOwnedFileReplacement, type OwnedFileReplacementBinding,
} from './ownedFileReplacement.js'
import type { TrustedFileCreationEvidence } from './sandboxFileWrites.js'

const ORIGINAL = 'task-created broken check\n'
const CORRECTED = 'task-created corrected check\n'
const EXTERNAL = 'external concurrent work\n'

function isWindowsDirectoryGuardRefusal(error: unknown): boolean {
  return process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')
}

function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'babel-owned-replace-'))
  const projectRoot = join(base, 'project')
  const runDir = join(base, 'runs')
  const targetPath = join(projectRoot, 'checks', 'check.mjs')
  mkdirSync(dirname(targetPath), { recursive: true })
  mkdirSync(runDir)
  writeFileSync(targetPath, ORIGINAL, { mode: 0o640 })
  const stat = lstatSync(targetPath, { bigint: true })
  let current = true
  const binding: OwnedFileReplacementBinding = {
    projectRoot, targetPath, runDir, intendedContent: CORRECTED,
    ownership: { device: String(stat.dev), inode: String(stat.ino), expectedContent: ORIGINAL },
    isCurrent: () => current,
  }
  t.after(() => {
    __testOnlySetOwnedFileReplacementFault(null)
    rmSync(base, { recursive: true, force: true })
  })
  const evidence: TrustedFileCreationEvidence[] = []
  const validate = () => {
    assert.equal(dirname(targetPath), join(projectRoot, 'checks'))
  }
  return { base, binding, targetPath, runDir, projectRoot, evidence, validate,
    retire: () => { current = false },
    write: () => replaceOwnedFileIfScoped(targetPath, CORRECTED, validate, value => evidence.push(value)),
  }
}

async function captureFailure(f: ReturnType<typeof fixture>, run = f.write): Promise<{ error: Error; captures: readonly string[] }> {
  return withOwnedFileReplacement(f.binding, async () => {
    try { run(); assert.fail('replacement unexpectedly succeeded') }
    catch (error) {
      assert.ok(error instanceof Error)
      return { error, captures: getOwnedFileReplacementCapturePaths() }
    }
  })
}

test('owned replacement succeeds exactly, retains the old inode, and supports another owned correction', async t => {
  const f = fixture(t)
  const captures = await withOwnedFileReplacement(f.binding, async () => {
    assert.equal(f.write(), true)
    assert.throws(f.write, /single-use/)
    return getOwnedFileReplacementCapturePaths()
  })
  assert.equal(captures.length, 1)
  assert.equal(readFileSync(f.targetPath, 'utf8'), CORRECTED)
  assert.equal(readFileSync(captures[0]!, 'utf8'), ORIGINAL)
  const metadata = JSON.parse(readFileSync(join(dirname(captures[0]!), 'replacement.json'), 'utf8'))
  assert.equal(metadata.originalPath, f.targetPath)
  assert.equal(metadata.capturePath, captures[0])
  assert.equal(metadata.expectedFile.sha256, createHash('sha256').update(ORIGINAL).digest('hex'))
  assert.equal(String(lstatSync(captures[0]!, { bigint: true }).ino), f.binding.ownership.inode)
  assert.notEqual(String(lstatSync(f.targetPath, { bigint: true }).ino), f.binding.ownership.inode)
  if (process.platform !== 'win32') assert.equal(lstatSync(f.targetPath).mode & 0o777, 0o640)
  assert.equal(f.evidence.length, 1)
  assert.equal(f.evidence[0]?.settlementIncomplete, undefined)
  const second = 'another correction\n'
  await withOwnedFileReplacement({ ...f.binding, intendedContent: second,
    ownership: { ...f.evidence[0]!, expectedContent: CORRECTED },
  }, async () => {
    assert.equal(replaceOwnedFileIfScoped(f.targetPath, second, f.validate, value => f.evidence.push(value)), true)
  })
  assert.equal(readFileSync(f.targetPath, 'utf8'), second)
  assert.equal(f.evidence.length, 2)
})

test('no scope falls through, while wrong target/content and expired scope cannot fall through', async t => {
  const f = fixture(t)
  assert.equal(f.write(), false)
  await withOwnedFileReplacement(f.binding, async () => {
    assert.throws(() => replaceOwnedFileIfScoped(join(f.projectRoot, 'other.mjs'), CORRECTED, f.validate, () => {}), /scope/)
    assert.throws(() => replaceOwnedFileIfScoped(f.targetPath, 'different', f.validate, () => {}), /scope/)
  })
  let release: () => void = () => {}
  let retired: Promise<boolean> | undefined
  await withOwnedFileReplacement(f.binding, async () => {
    retired = new Promise<void>(resolve => { release = resolve }).then(f.write)
  })
  release()
  await assert.rejects(retired!, /expired/)
  assert.equal(readFileSync(f.targetPath, 'utf8'), ORIGINAL)
  assert.equal(f.evidence.length, 0)
})

test('a creation receipt for another inode never authorizes a pre-existing file with identical bytes', async t => {
  const f = fixture(t)
  const unrelated = join(f.projectRoot, 'existing.mjs')
  writeFileSync(unrelated, ORIGINAL)
  await withOwnedFileReplacement({ ...f.binding, targetPath: unrelated }, async () => {
    assert.throws(() => replaceOwnedFileIfScoped(unrelated, CORRECTED, () => {}, () => {}), /identity/)
  })
  assert.equal(readFileSync(unrelated, 'utf8'), ORIGINAL)
  assert.equal(readFileSync(f.targetPath, 'utf8'), ORIGINAL)
})

test('target outside the physical workspace is rejected before replacement admission', async t => {
  const f = fixture(t)
  const outside = join(f.base, 'outside.mjs')
  writeFileSync(outside, ORIGINAL)
  await assert.rejects(withOwnedFileReplacement({ ...f.binding, targetPath: outside }, async () => {}), /outside/)
  assert.equal(readFileSync(outside, 'utf8'), ORIGINAL)
})

test('a changed physical project root never acquires the old file replacement authority', async t => {
  const f = fixture(t)
  let guarded = false
  await withOwnedFileReplacement(f.binding, async () => {
    try { renameSync(f.projectRoot, join(f.base, 'held-project')) }
    catch (error) {
      if (!isWindowsDirectoryGuardRefusal(error)) throw error
      guarded = true
      assert.equal(readFileSync(f.targetPath, 'utf8'), ORIGINAL)
      assert.deepEqual(getOwnedFileReplacementCapturePaths(), [])
      return
    }
    mkdirSync(dirname(f.targetPath), { recursive: true })
    writeFileSync(f.targetPath, EXTERNAL)
    assert.throws(f.write, /Physical project root changed/)
    assert.deepEqual(getOwnedFileReplacementCapturePaths(), [])
  })
  if (guarded) {
    assert.equal(readFileSync(f.targetPath, 'utf8'), ORIGINAL)
    assert.equal(f.evidence.length, 0)
    return
  }
  assert.equal(readFileSync(f.targetPath, 'utf8'), EXTERNAL)
  assert.equal(readFileSync(join(f.base, 'held-project', 'checks', 'check.mjs'), 'utf8'), ORIGINAL)
})

test('a multiply linked inode cannot authorize replacement of an aliased file', async t => {
  const f = fixture(t)
  const alias = join(f.projectRoot, 'alias.mjs')
  linkSync(f.targetPath, alias)
  const result = await captureFailure(f)
  assert.match(result.error.message, /identity/)
  assert.deepEqual(result.captures, [])
  assert.equal(readFileSync(f.targetPath, 'utf8'), ORIGINAL)
  assert.equal(readFileSync(alias, 'utf8'), ORIGINAL)
})

test('a cross-volume run directory fails before target capture', async t => {
  const f = fixture(t)
  let otherVolume: string
  try {
    if (process.platform !== 'linux' || lstatSync('/dev/shm').dev === lstatSync(f.projectRoot).dev) {
      return t.skip('No independent writable volume fixture on this platform')
    }
    otherVolume = mkdtempSync('/dev/shm/babel-owned-replace-')
  } catch { return t.skip('Independent volume fixture unavailable') }
  t.after(() => rmSync(otherVolume, { recursive: true, force: true }))
  await assert.rejects(withOwnedFileReplacement({ ...f.binding, runDir: otherVolume }, async () => {}), /another volume/)
  assert.equal(readFileSync(f.targetPath, 'utf8'), ORIGINAL)
  assert.equal(f.evidence.length, 0)
})

test('replacement and same-inode external edits before capture remain untouched', async t => {
  for (const kind of ['replacement', 'same-inode'] as const) {
    const f = fixture(t)
    const result = await withOwnedFileReplacement(f.binding, async () => {
      if (kind === 'replacement') renameSync(f.targetPath, join(f.projectRoot, 'original.mjs'))
      writeFileSync(f.targetPath, EXTERNAL)
      assert.throws(f.write, /identity|bytes/)
      return getOwnedFileReplacementCapturePaths()
    })
    assert.deepEqual(result, [])
    assert.equal(readFileSync(f.targetPath, 'utf8'), EXTERNAL)
    assert.equal(f.evidence.length, 0)
  }
})

test('replacement precisely at capture is restored only by an exclusive link and never read as owned content', async t => {
  const f = fixture(t)
  const held = join(f.projectRoot, 'held-original.mjs')
  __testOnlySetOwnedFileReplacementFault(phase => {
    if (phase !== 'before_capture') return
    renameSync(f.targetPath, held)
    writeFileSync(f.targetPath, EXTERNAL)
  })
  const result = await captureFailure(f)
  assert.match(result.error.message, /identity/)
  assert.equal(result.captures.length, 1)
  assert.ok(result.error.message.includes(result.captures[0]!))
  assert.equal(readFileSync(f.targetPath, 'utf8'), EXTERNAL)
  assert.equal(readFileSync(result.captures[0]!, 'utf8'), EXTERNAL)
  assert.equal(readFileSync(held, 'utf8'), ORIGINAL)
  assert.equal(f.evidence.length, 0)
})

test('a new external entry after capture wins over exclusive publication and remains intact', async t => {
  const f = fixture(t)
  __testOnlySetOwnedFileReplacementFault(phase => {
    if (phase === 'after_capture') writeFileSync(f.targetPath, EXTERNAL)
  })
  const result = await captureFailure(f)
  assert.match(result.error.message, /EEXIST/)
  assert.equal(readFileSync(f.targetPath, 'utf8'), EXTERNAL)
  assert.equal(readFileSync(result.captures[0]!, 'utf8'), ORIGINAL)
  assert.equal(f.evidence.length, 0)
})

test('an unexpected symlink is refused before any owned read or capture', async t => {
  const f = fixture(t)
  const outside = join(f.base, 'private-data.txt')
  writeFileSync(outside, EXTERNAL)
  renameSync(f.targetPath, join(f.projectRoot, 'held-original.mjs'))
  try { symlinkSync(outside, f.targetPath) }
  catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return t.skip('Windows symlink creation unavailable')
    throw error
  }
  const result = await captureFailure(f)
  assert.match(result.error.message, /identity/)
  assert.deepEqual(result.captures, [])
  assert.equal(lstatSync(f.targetPath).isSymbolicLink(), true)
  assert.equal(readFileSync(outside, 'utf8'), EXTERNAL)
})

test('parent replacement and cancellation before capture prevent any target mutation', async t => {
  const changed = fixture(t)
  let guarded = false
  await withOwnedFileReplacement(changed.binding, async () => {
    try { renameSync(dirname(changed.targetPath), join(changed.projectRoot, 'held-checks')) }
    catch (error) {
      if (!isWindowsDirectoryGuardRefusal(error)) throw error
      guarded = true
      assert.equal(readFileSync(changed.targetPath, 'utf8'), ORIGINAL)
      assert.deepEqual(getOwnedFileReplacementCapturePaths(), [])
      return
    }
    mkdirSync(dirname(changed.targetPath))
    writeFileSync(changed.targetPath, EXTERNAL)
    assert.throws(changed.write, /IDENTITY_CHANGED/)
  })
  assert.equal(readFileSync(changed.targetPath, 'utf8'), guarded ? ORIGINAL : EXTERNAL)
  if (!guarded) assert.equal(readFileSync(join(changed.projectRoot, 'held-checks', 'check.mjs'), 'utf8'), ORIGINAL)
  assert.equal(changed.evidence.length, 0)
  const cancelled = fixture(t)
  __testOnlySetOwnedFileReplacementFault(phase => { if (phase === 'before_capture') cancelled.retire() })
  const result = await captureFailure(cancelled)
  assert.match(result.error.message, /expired/)
  assert.deepEqual(result.captures, [])
  assert.equal(readFileSync(cancelled.targetPath, 'utf8'), ORIGINAL)
})

test('parent replacement after capture cannot redirect restoration into a new directory', async t => {
  const f = fixture(t)
  let guarded = false
  __testOnlySetOwnedFileReplacementFault(phase => {
    if (phase !== 'after_capture') return
    try { renameSync(dirname(f.targetPath), join(f.projectRoot, 'held-checks')) }
    catch (error) {
      if (isWindowsDirectoryGuardRefusal(error)) guarded = true
      throw error
    }
    mkdirSync(dirname(f.targetPath))
    writeFileSync(f.targetPath, EXTERNAL)
  })
  const result = await captureFailure(f)
  assert.match(result.error.message, guarded ? /EPERM|EACCES|EBUSY/ : /IDENTITY_CHANGED/)
  assert.equal(readFileSync(f.targetPath, 'utf8'), guarded ? ORIGINAL : EXTERNAL)
  if (!guarded) assert.equal(readFileSync(join(f.projectRoot, 'held-checks', 'check.mjs'), 'utf8'), ORIGINAL)
  assert.equal(readFileSync(result.captures[0]!, 'utf8'), ORIGINAL)
  assert.equal(f.evidence.length, 0)
})

test('cancellation after capture restores exclusively and never publishes corrected bytes', async t => {
  const f = fixture(t)
  __testOnlySetOwnedFileReplacementFault(phase => { if (phase === 'after_capture') f.retire() })
  const result = await captureFailure(f)
  assert.match(result.error.message, /expired/)
  assert.equal(readFileSync(f.targetPath, 'utf8'), ORIGINAL)
  assert.equal(readFileSync(result.captures[0]!, 'utf8'), ORIGINAL)
  assert.equal(f.evidence.length, 0)
})

test('a same-inode late writer retains its bytes in the captured original', async t => {
  const f = fixture(t)
  const writer = openSync(f.targetPath, 'r+')
  t.after(() => closeSync(writer))
  __testOnlySetOwnedFileReplacementFault(phase => {
    if (phase !== 'before_write') return
    writeSync(writer, Buffer.from(EXTERNAL), 0, Buffer.byteLength(EXTERNAL), 0)
    ftruncateSync(writer, Buffer.byteLength(EXTERNAL))
  })
  const captures = await withOwnedFileReplacement(f.binding, async () => {
    assert.equal(f.write(), true)
    return getOwnedFileReplacementCapturePaths()
  })
  assert.equal(readFileSync(f.targetPath, 'utf8'), CORRECTED)
  assert.equal(readFileSync(captures[0]!, 'utf8'), EXTERNAL)
  assert.equal(f.evidence.length, 1)
})

test('partial new write retains original public bytes and private partial output without full attestation', async t => {
  const f = fixture(t)
  __testOnlySetOwnedFileReplacementFault((phase, context) => {
    if (phase !== 'before_write') return
    writeSync(context.fd!, Buffer.from('partial'), 0, 7, 0)
    throw new Error('injected partial write failure')
  })
  const result = await captureFailure(f)
  assert.match(result.error.message, /partial write failure/)
  assert.ok(result.error.message.includes(result.captures[0]!))
  assert.equal(readFileSync(f.targetPath, 'utf8'), ORIGINAL)
  assert.equal(readFileSync(result.captures[0]!, 'utf8'), ORIGINAL)
  const partial = join(dirname(result.captures[0]!), 'replacement')
  assert.equal(readFileSync(partial, 'utf8'), 'partial')
  assert.ok(result.error.message.includes(partial))
  assert.equal(f.evidence.length, 0)
})

test('post-write external pathname replacement is preserved and cannot receive creation attestation', async t => {
  const f = fixture(t)
  __testOnlySetOwnedFileReplacementFault(phase => {
    if (phase !== 'after_publish') return
    renameSync(f.targetPath, join(f.projectRoot, 'held-correction.mjs'))
    writeFileSync(f.targetPath, EXTERNAL)
  })
  const result = await captureFailure(f)
  assert.match(result.error.message, /identity/)
  assert.equal(readFileSync(f.targetPath, 'utf8'), EXTERNAL)
  assert.equal(readFileSync(result.captures[0]!, 'utf8'), ORIGINAL)
  assert.equal(readFileSync(join(f.projectRoot, 'held-correction.mjs'), 'utf8'), CORRECTED)
  assert.equal(f.evidence.length, 0)
})

test('an external public write during private preparation is preserved before exclusive publication', async t => {
  const f = fixture(t)
  __testOnlySetOwnedFileReplacementFault(phase => {
    if (phase === 'before_write') {
      assert.equal(existsSync(f.targetPath), false, 'unfinished bytes are never exposed at the public target')
      writeFileSync(f.targetPath, EXTERNAL)
    }
  })
  const result = await captureFailure(f)
  assert.match(result.error.message, /EEXIST/)
  assert.equal(readFileSync(f.targetPath, 'utf8'), EXTERNAL)
  assert.equal(readFileSync(result.captures[0]!, 'utf8'), ORIGINAL)
  assert.equal(readFileSync(join(dirname(result.captures[0]!), 'replacement'), 'utf8'), CORRECTED)
  assert.equal(f.evidence.length, 0)
})

test('SIGKILL after capture leaves durable recovery mapping and original bytes without claiming publication', async t => {
  if (process.platform === 'win32') return t.skip('POSIX SIGKILL boundary control')
  const f = fixture(t)
  const module = new URL('./ownedFileReplacement.ts', import.meta.url).href
  const script = `import { withOwnedFileReplacement, replaceOwnedFileIfScoped, __testOnlySetOwnedFileReplacementFault } from ${JSON.stringify(module)};
    const binding = { ...${JSON.stringify(f.binding)}, isCurrent: () => true };
    __testOnlySetOwnedFileReplacementFault(phase => { if (phase === 'after_capture') process.kill(process.pid, 'SIGKILL'); });
    await withOwnedFileReplacement(binding, async () => replaceOwnedFileIfScoped(binding.targetPath, binding.intendedContent, () => {}, () => {}));`
  const child = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', script], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), env: { PATH: process.env['PATH'] ?? '' },
    encoding: 'utf8', timeout: 10000,
  })
  assert.equal(child.signal, 'SIGKILL', child.stderr)
  assert.equal(existsSync(f.targetPath), false)
  const directories = readdirSync(f.runDir).filter(name => name.startsWith('owned-file-replacement-'))
  assert.equal(directories.length, 1)
  const mapping = JSON.parse(readFileSync(join(f.runDir, directories[0]!, 'replacement.json'), 'utf8'))
  assert.equal(mapping.state, 'prepared')
  assert.equal(mapping.originalPath, f.targetPath)
  assert.equal(mapping.physicalProject.path, f.projectRoot)
  assert.equal(mapping.expectedFile.inode, f.binding.ownership.inode)
  assert.equal(mapping.expectedFile.sha256, createHash('sha256').update(ORIGINAL).digest('hex'))
  assert.equal(readFileSync(mapping.capturePath, 'utf8'), ORIGINAL)
})
