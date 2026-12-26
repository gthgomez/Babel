import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { NESTED_TEST_CONTEXT_ENV, stripNestedTestContext } from './childProcessEnv.js'

test('stripNestedTestContext removes only the nested runner marker', () => {
  const original = { PATH: '/bin', [NESTED_TEST_CONTEXT_ENV]: '{"fd":3}' }
  assert.deepEqual(stripNestedTestContext(original), { PATH: '/bin' })
  assert.equal(original[NESTED_TEST_CONTEXT_ENV], '{"fd":3}', 'caller env is not mutated')
})

test('a failing nested node --test assertion is executed when the marker is stripped', () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-nested-verifier-'))
  try {
    const testFile = join(root, 'broken.test.mjs')
    writeFileSync(testFile, [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "test('broken implementation', () => { assert.equal(1, 2) })",
      '',
    ].join('\n'))
    const command = `node --test ${JSON.stringify(testFile)}`
    // Inside a node:test runner, an inherited NODE_TEST_CONTEXT can turn a
    // nested failing `node --test` verifier into a false green.
    const inherited = spawnSync(command, {
      cwd: root,
      shell: true,
      encoding: 'utf8',
      env: { ...process.env, [NESTED_TEST_CONTEXT_ENV]: process.env[NESTED_TEST_CONTEXT_ENV] ?? '{"fd":3}' },
    })
    assert.equal(stripNestedTestContext({ ...process.env, [NESTED_TEST_CONTEXT_ENV]: '{"fd":3}' })[NESTED_TEST_CONTEXT_ENV], undefined)
    const clean = spawnSync(command, {
      cwd: root,
      shell: true,
      encoding: 'utf8',
      env: stripNestedTestContext({ ...process.env, [NESTED_TEST_CONTEXT_ENV]: '{"fd":3}' }),
    })
    assert.equal(clean.status, 1, 'sanitized verifier observes the real failing assertion')
    assert.match(`${clean.stdout}\n${clean.stderr}`, /broken implementation/)
    if (process.env[NESTED_TEST_CONTEXT_ENV]) {
      assert.equal(inherited.status, 0, 'inherited runner context reports a false green')
      assert.notEqual(inherited.status, clean.status, 'nested runner context changes the observed verdict')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
