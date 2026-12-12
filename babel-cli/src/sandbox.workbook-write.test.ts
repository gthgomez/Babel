import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { governedApplyPatch, governedStrReplace } from './agent/governedMutations.js'
import { createToolExecutor, executeActionWithPolicy } from './agent/toolExecutor.js'
import { writeUtf8FileSafely } from './sandboxFileWrites.js'
import { getTrustedFileCreationEvidence, SafeExecutor } from './sandbox.js'

function fixture(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'babel-workbook-write-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  return root
}

const original = Buffer.from([0x50, 0x4b, 3, 4, 0xff, 0x80])
const unsupported = /text.*workbook/i

test('sandbox text writes refuse workbook formats before creating directories or overwriting bytes', t => {
  const root = fixture(t)
  const shadow = fixture(t)
  for (const executor of [new SafeExecutor(root), new SafeExecutor(root, shadow)]) {
    for (const name of ['incoming.XLSX', 'macro.xlsm', 'binary.XlsB', 'table.ods', 'book.xls']) {
      const failed = executor.fileWrite('/project/out/' + name, 'plain text', { createOnly: true })
      assert.equal(failed.exit_code, 1, name)
      assert.match(failed.stderr, unsupported)
      assert.equal(failed.stdout, '')
      assert.equal(getTrustedFileCreationEvidence(failed), undefined)
      assert.equal(existsSync(join(root, 'out')), false)
      assert.equal(existsSync(join(shadow, 'out')), false)
      for (const dir of [root, shadow]) writeFileSync(join(dir, name), original)
      const overwritten = executor.fileWrite('  ' + name + '  ', 'not workbook data')
      assert.equal(overwritten.exit_code, 1)
      assert.match(overwritten.stderr, unsupported)
      for (const dir of [root, shadow]) assert.deepEqual(readFileSync(join(dir, name)), original)
    }
  }
})

test('ordinary text writes remain available even when a workbook name is mentioned', t => {
  const root = fixture(t)
  const executor = new SafeExecutor(root)
  for (const path of ['report.csv', 'summary.json', 'book.xlsx.txt', 'project.xls/notes.md']) {
    const text = 'Name,Total\nCafé,5\n'
    assert.equal(executor.fileWrite(path, text).exit_code, 0)
    assert.equal(readFileSync(join(root, path), 'utf8'), text)
  }
})

test('workbook edits fail before replacement, transaction rollback, patch staging or sibling dispatch', async t => {
  const projectRoot = fixture(t)
  const context = { projectRoot, babelRoot: projectRoot, runId: 'workbook', agentId: 'fixture' }
  const path = 'quarter.xlsx'
  writeFileSync(join(projectRoot, path), original)
  let calls = 0
  const executor = createToolExecutor({ executeTool: async () => {
    calls++
    return { exit_code: 1, stdout: '', stderr: 'unexpected dispatch' }
  } })
  const opts = { context, projectRoot, executor }
  assert.throws(() => writeUtf8FileSafely(path, join(projectRoot, path), 'text', true, () => {}), unsupported)
  const replace = await governedStrReplace({ file_path: path, old_str: 'PK', new_str: 'new' }, opts)
  assert.equal(replace.preDispatchNoEffect, true)
  assert.match(replace.observation, unsupported)
  const patch = ['staged/readme.txt', 'new/book.ODS'].map(file =>
    ['--- /dev/null', '+++ b/' + file, '@@ -0,0 +1 @@', '+sample'].join('\n')).join('\n') + '\n'
  const edited = await governedApplyPatch({ patch }, opts)
  assert.equal(edited.preDispatchNoEffect, true)
  assert.match(edited.observation, unsupported)
  for (const action of [
    { type: 'write_file' as const, path, content: 'sample' },
    { type: 'apply_patch' as const, patch },
  ]) {
    const raw = await executor.execute(action, context)
    assert.match(raw.results[0]!.stderr, unsupported)
    const result = await executeActionWithPolicy(action, 'workspace_write', context, { executor })
    assert.equal(result.preDispatchNoEffect, true)
    assert.match(result.results[0]!.stderr, unsupported)
    assert.equal(result.effectTransaction, undefined)
  }
  assert.equal(calls, 0)
  assert.deepEqual(readdirSync(projectRoot), [path])
  assert.deepEqual(readFileSync(join(projectRoot, path)), original)
})

test('a text alias cannot expose or corrupt workbook bytes in a replacement', { skip: process.platform === 'win32' }, async t => {
  const projectRoot = fixture(t)
  const context = { projectRoot, babelRoot: projectRoot, runId: 'alias', agentId: 'fixture' }
  const file = join(projectRoot, 'input.xls')
  writeFileSync(file, original)
  symlinkSync('input.xls', join(projectRoot, 'alias.txt'))
  const result = await governedStrReplace({ file_path: 'alias.txt', old_str: 'PK', new_str: 'text' }, { projectRoot, context })
  assert.equal(result.preDispatchNoEffect, true)
  assert.match(result.observation, unsupported)
  assert.deepEqual(readFileSync(file), original)
})
