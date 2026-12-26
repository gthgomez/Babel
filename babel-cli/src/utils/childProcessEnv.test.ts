import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runIndependentVerifier } from './childProcessEnv.js'

test('nested verifier executes passing and failing controls without ambient credentials', t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-nested-verifier-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }))
  const key = 'TEST_PRIVATE_GRADER_CANARY'
  const original = process.env[key]
  t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original })
  process.env[key] = 'synthetic'
  for (const status of [1, 0]) {
    writeFileSync(join(root, 'control.test.mjs'), [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import {appendFileSync} from 'node:fs'",
      "test('control', () => {",
      "  assert.ok(!process.env.TEST_PRIVATE_GRADER_CANARY)",
      "  appendFileSync('executed', 'X')",
      '  assert.equal(0, ' + status + ')',
      '})',
    ].join('\n'))
    const result = runIndependentVerifier(process.execPath, ['--test', 'control.test.mjs'], { cwd: root, encoding: 'utf8' })
    assert.equal(result.status, status, result.stderr)
  }
  assert.equal(readFileSync(join(root, 'executed'), 'utf8'), 'XX')
})
