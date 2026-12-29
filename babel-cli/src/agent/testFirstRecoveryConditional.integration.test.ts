import assert from 'node:assert/strict'
import { test } from 'node:test'
import { before, after, suite, verify, fixBalance, fixDisplay, conditionalFailure } from './testFirstRecovery.integration.cases.js'

test('conditional repair carries the original failed assertions across two confirmed writes until a green rerun', async t => {
  const { run, host, contents } = await conditionalFailure(t)
  const baseline = host.workingState.settledFailedVerifier
  assert.ok(baseline)
  assert.equal(host.lastVerifierReceipt?.tests_failed, 2)
  const first = await run(fixBalance)
  assert.equal(contents('balance.js'), after['balance.js'], first)
  assert.equal(host.lastVerifierReceipt?.stale, true)
  assert.deepEqual(host.workingState.settledFailedVerifier, baseline)
  const second = await run(fixDisplay)
  assert.equal(contents('display.js'), after['display.js'], second)
  assert.equal(host.lastVerifierFailed, true)
  const green = await run(verify)
  assert.equal(host.lastVerifierReceipt?.exit_code, 0, green)
  await run({ type: 'read_file', path: 'balance.js' })
  const forbidden = await run({ ...fixBalance, content: before['balance.js'] })
  assert.equal(contents('balance.js'), after['balance.js'], forbidden)
  assert.equal(host.toolCallLog.at(-1)?.detail, 'repair-prerequisite')
  assert.equal(host.writeCount, 2)
})

for (const [name, setup] of [
  ['missing dependency', "import './unavailable-setup.js'\n"],
  ['setup exception', "throw new Error('Missing local setup')\n"],
  ['top-level assertion', "assert.fail('Missing local setup')\n"],
] as const) test(`conditional repair rejects a ${name} counted as a failed suite`, async t => {
  const { run, host, contents } = await conditionalFailure(t, setup)
  assert.equal(host.lastVerifierReceipt?.tests_failed, 1)
  const result = await run(fixBalance)
  assert.equal(contents('balance.js'), before['balance.js'], result)
  assert.equal(host.toolCallLog.at(-1)?.detail, 'repair-prerequisite')
  assert.equal(host.writeCount, 0)
})

test('conditional repair supports a TAP failure followed by a governed patch and a replacement in Git', async t => {
  const { run, host, contents } = await conditionalFailure(t, '', true, 'node --test --test-reporter=tap ' + suite)
  const patch = 'diff --git a/display.js b/display.js\n--- a/display.js\n+++ b/display.js\n@@ -1 +1 @@\n-' +
    before['display.js'] + '+' + after['display.js']
  const first = await run({ type: 'apply_patch', patch })
  assert.equal(contents('display.js'), after['display.js'], first)
  const second = await run({ type: 'str_replace', file_path: 'balance.js', old_str: 'n + by', new_str: 'n - by' })
  assert.equal(contents('balance.js'), after['balance.js'], second)
  const green = await run(verify)
  assert.equal(host.lastVerifierReceipt?.exit_code, 0, green)
  assert.equal(host.writeCount, 2)
})

for (const reporter of ['tap', 'spec']) {
  test(`conditional repair rejects a ${reporter} assertion in setup hooks`, async t => {
    const { run, host, contents } = await conditionalFailure(t,
      "import { beforeEach } from 'node:test'\nbeforeEach(() => assert.fail('Missing setup'))\n", false,
      'node --test --test-reporter=' + reporter + ' ' + suite)
    assert.equal(host.lastVerifierReceipt?.tests_failed, 2)
    const result = await run(fixBalance)
    assert.equal(contents('balance.js'), before['balance.js'], result)
    assert.equal(host.toolCallLog.at(-1)?.detail, 'repair-prerequisite')
  })
}
