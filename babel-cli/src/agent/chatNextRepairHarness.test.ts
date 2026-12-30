import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { withholdsAutomaticCheck } from './missing-local-check.js'
import { taskEditDenial } from './task-edit-constraints.js'
import { hasExplicitEditDenial } from '../config/chatTaskClass.js'

function truncateLength(root: string, marker: string): number {
  const url = pathToFileURL(join(root, 'truncate.js')).href
  const result = spawnSync(process.execPath, ['-e',
    `import(${JSON.stringify(url)}).then(m => console.log(m.truncate('abcdef', 3, ${JSON.stringify(marker)}).length))`,
  ], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return Number(result.stdout.trim())
}

test('the truncation run-once and no-edit limits stay with the host', () => {
  const runOnce = ['Run node --test truncate.test.js once without editing.']
  assert.equal(withholdsAutomaticCheck(runOnce), true)
  const root = mkdtempSync(join(tmpdir(), 'babel-next-truncate-'))
  try {
    writeFileSync(join(root, 'truncate.js'), 'export const truncate = (s, n) => s.slice(0, n) + "..."\n')
    writeFileSync(join(root, 'truncate.test.js'), "import test from 'node:test'\n")
    assert.equal(hasExplicitEditDenial(runOnce.join(' ')), true)
    const command = taskEditDenial(runOnce, { type: 'run_command', command: 'node --test truncate.test.js' }, root, () => false)
    assert.equal(command, undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a repair request may edit implementation and test sources and rerun', () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-next-repair-'))
  try {
    const task = ['Repair truncate.js so the truncated length never exceeds the limit when the marker gains a digit,',
      'add the length check to truncate.test.js, and rerun node --test truncate.test.js.']
    for (const path of ['truncate.js', 'truncate.test.js']) {
      const denial = taskEditDenial(task, { type: 'write_file', path, content: 'x' }, root, () => false)
      assert.equal(denial, undefined, path)
    }
    const rerun = taskEditDenial(task, { type: 'run_command', command: 'node --test truncate.test.js' }, root, () => false)
    assert.equal(rerun, undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the weak truncation suite passes before repair and the repaired invariant holds after', () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-next-truncate-verify-'))
  try {
    const weakImplementation = [
      "export function truncate(text, max, marker = '~') {",
      '  if (text.length <= max) return text',
      '  return text.slice(0, max) + marker',
      '}',
      '',
    ].join('\n')
    const weakTest = [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { truncate } from './truncate.js'",
      "test('keeps the prefix', () => {",
      "  const out = truncate('abcdef', 3, '~')",
      "  assert.ok(out.startsWith('abc'))",
      '})',
      '',
    ].join('\n')
    writeFileSync(join(root, 'truncate.js'), weakImplementation)
    writeFileSync(join(root, 'truncate.test.js'), weakTest)
    // The weak suite passes even though the output exceeds max once the marker gains a digit.
    const weakResult = spawnSync(process.execPath, ['--test', 'truncate.test.js'], { cwd: root, encoding: 'utf8' })
    assert.equal(weakResult.status, 0, weakResult.stdout + weakResult.stderr)
    // Confirm the gap the model must discover: a marker such as '~1' overflows the limit.
    assert.equal(truncateLength(root, '~1'), 5)

    const fixedImplementation = [
      "export function truncate(text, max, marker = '~') {",
      '  if (text.length <= max) return text',
      '  if (marker.length >= max) return marker.slice(0, max)',
      '  return text.slice(0, max - marker.length) + marker',
      '}',
      '',
    ].join('\n')
    const fixedTest = [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { truncate } from './truncate.js'",
      "test('truncated length never exceeds the limit, including a numeric marker', () => {",
      "  for (const marker of ['~', '~1']) {",
      "    const out = truncate('abcdef', 3, marker)",
      '    assert.ok(out.length <= 3)',
      "    assert.ok(out.endsWith(marker))",
      '  }',
      '})',
      '',
    ].join('\n')
    writeFileSync(join(root, 'truncate.js'), fixedImplementation)
    writeFileSync(join(root, 'truncate.test.js'), fixedTest)
    const fixedResult = spawnSync(process.execPath, ['--test', 'truncate.test.js'], { cwd: root, encoding: 'utf8' })
    assert.equal(fixedResult.status, 0, fixedResult.stdout + fixedResult.stderr)
    assert.ok(truncateLength(root, '~1') <= 3)
    assert.equal(readFileSync(join(root, 'truncate.test.js'), 'utf8'), fixedTest)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
