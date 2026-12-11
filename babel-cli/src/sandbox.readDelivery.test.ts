import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SafeExecutor } from './sandbox.js'

test('sandbox distinguishes byte completeness from the actual delivered line window', () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-delivery-'))
  try {
    writeFileSync(join(root, 'large.ts'), Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join('\n') + '\n')
    const executor = new SafeExecutor(root)
    const first = executor.fileRead('large.ts')
    assert.equal(first.output_completeness?.complete, true, 'existing byte-completeness meaning is preserved')
    assert.deepEqual(first.read_window, { startLine: 1, endLine: 200, totalLines: 300, completeFile: false, byteTruncated: false })
    assert.deepEqual(executor.fileRead('large.ts', { offset: 201, limit: 5 }).read_window,
      { startLine: 201, endLine: 205, totalLines: 300, completeFile: false, byteTruncated: false })
    assert.equal(executor.fileRead('large.ts', { offset: 999 }).read_window, undefined, 'a range notice is not a delivered read')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('empty files have a delivered complete zero-line window', () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-empty-delivery-'))
  try {
    writeFileSync(join(root, 'empty.ts'), '')
    const result = new SafeExecutor(root).fileRead('empty.ts')
    assert.deepEqual(result.read_window, { startLine: 1, endLine: 0, totalLines: 0, completeFile: true, byteTruncated: false })
    assert.equal(result.output_completeness?.returned_bytes, 0)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('Unicode byte caps retain complete characters and never claim a full file', () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-unicode-delivery-'))
  try {
    writeFileSync(join(root, 'unicode.ts'), '€'.repeat(34_134))
    const result = new SafeExecutor(root).fileRead('unicode.ts', { raw: true })
    assert.doesNotMatch(result.stdout, /�/)
    assert.ok(Buffer.byteLength(result.stdout, 'utf8') <= 100 * 1024)
    assert.equal(result.output_completeness?.returned_bytes, Buffer.byteLength(result.stdout, 'utf8'))
    assert.deepEqual(result.read_window, { startLine: 1, endLine: 1, totalLines: 1, completeFile: false, byteTruncated: true })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('workbook reads report unavailable previews without delivering binary as text', () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-workbook-recovery-'))
  try {
    const executor = new SafeExecutor(root)
    for (const name of ['sample.XLSX', 'invalid.xlsx', 'sample.xls', 'sample.ods']) {
      writeFileSync(join(root, name), name === 'invalid.xlsx' ? 'plain text' : Buffer.from([0x50, 0x4b, 3, 4, 0xff]))
      const result = executor.fileRead(name)
      assert.equal(result.exit_code, 1, name)
      assert.equal(result.stdout, '', name)
      assert.equal(result.read_window, undefined, name)
      assert.match(result.stderr, /No worksheet cells or formulas were read/)
      assert.match(result.stderr, /text or CSV excerpt/)
      assert.doesNotMatch(result.stderr, /read_range|plain text/)
    }

    writeFileSync(join(root, 'oversized.xlsx'), Buffer.alloc(1024 * 1024 + 1))
    const oversized = executor.fileRead('oversized.xlsx')
    assert.equal(oversized.exit_code, 1)
    assert.match(oversized.stderr, /exceeds the 1 MiB/)
    assert.doesNotMatch(oversized.stderr, /read_range/)

    writeFileSync(join(root, 'sample.csv'), 'name,total\nSample,5\n')
    const csv = executor.fileRead('sample.csv')
    assert.equal(csv.exit_code, 0)
    assert.match(csv.stdout, /Sample,5/)
    assert.equal(executor.fileRead('missing.xlsx').exit_code, 1)
    assert.doesNotMatch(executor.fileRead('missing.xlsx').stderr, /No worksheet cells or formulas were read/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('workbook recovery keeps the guarded shadow read and text formatting separate', () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-workbook-project-'))
  const shadow = mkdtempSync(join(tmpdir(), 'babel-workbook-shadow-'))
  try {
    writeFileSync(join(root, 'book.xlsx'), 'stale base bytes')
    writeFileSync(join(shadow, 'book.xlsx'), 'shadow bytes')
    writeFileSync(join(root, 'note.txt'), 'base note')
    writeFileSync(join(shadow, 'note.txt'), 'shadow note')
    const executor = new SafeExecutor(root, shadow)
    const workbook = executor.fileRead('book.xlsx', { raw: true })
    assert.equal(workbook.exit_code, 1)
    assert.equal(workbook.stdout, '')
    assert.match(workbook.stderr, /No worksheet cells or formulas were read/)
    assert.match(executor.fileRead('note.txt').stdout, /shadow note/)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(shadow, { recursive: true, force: true })
  }
})
