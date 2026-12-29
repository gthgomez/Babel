import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { checks, before, after, suite, verify, fixBalance, fixDisplay, fixture, observedFailure, ordinaryFailure } from './testFirstRecovery.integration.cases.js'

test('plain repair supports reversed target order, a patch, a replacement and one real rerun', async t => {
  const { run, contents, host } = await observedFailure(t, false)
  const patch = 'diff --git a/display.js b/display.js\n--- a/display.js\n+++ b/display.js\n@@ -1 +1 @@\n-' +
    before['display.js'] + '+' + after['display.js']
  const edited = await run({ type: 'apply_patch', patch })
  assert.equal(contents('display.js'), after['display.js'], edited)
  assert.deepEqual(host.workingState.recoveryGate?.reproduction?.remainingTargets, ['balance.js'])
  const replacement = await run({ type: 'str_replace', file_path: 'balance.js', old_str: 'n + by', new_str: 'n - by' })
  assert.equal(contents('balance.js'), after['balance.js'], replacement)
  assert.deepEqual(host.workingState.recoveryGate?.reproduction?.remainingTargets, [])
  assert.equal(host.lastVerifierReceipt?.stale, true)
  const green = await run(verify)
  assert.equal(host.lastVerifierReceipt?.exit_code, 0, green)
  assert.equal(host.toolCallLog.filter(row => row.processExecuted).length, 2)
})

for (const git of [true, false]) {
  test(`ordinary repair in ${git ? 'Git' : 'a plain folder'} can continue after a fresh read of another file`, async t => {
    const { run, host, contents } = await ordinaryFailure(t, git)
    const prior = host.workingState.recoveryGate!.recoveryGateRef
    const first = await run(fixBalance)
    assert.equal(contents('balance.js'), after['balance.js'], first)
    assert.match(await run(fixDisplay), /RECOVERY_EVIDENCE_REQUIRED/)
    assert.equal(contents('display.js'), before['display.js'])
    await run({ type: 'read_file', path: 'display.js' })
    const second = await run(fixDisplay)
    assert.equal(contents('display.js'), after['display.js'], second)
    assert.notEqual(host.workingState.recoveryGate!.recoveryGateRef, prior)
    assert.equal(host.lastVerifierReceipt?.stale, true)
    assert.equal(contents(suite), checks)
    const green = await run(verify)
    assert.equal(host.lastVerifierReceipt?.exit_code, 0, green)
    assert.equal(host.toolCallLog.filter(row => row.processExecuted).length, 2)
  })
}

test('ordinary repair of two expressions in the same file needs a new observation, not a second red', async t => {
  const { run, host, contents } = await ordinaryFailure(t, false, true)
  const first = await run({ type: 'str_replace', file_path: 'balance.js', old_str: 'n + by', new_str: 'n - by' })
  assert.match(contents('balance.js'), /n - by \+ 1/, first)
  await run({ type: 'read_range', file_path: 'balance.js', start_line: 1, end_line: 1 })
  const second = await run({ type: 'str_replace', file_path: 'balance.js', old_str: 'by + 1', new_str: 'by' })
  assert.equal(contents('balance.js'), after['balance.js'], second)
  assert.equal(host.lastVerifierReceipt?.stale, true)
  const green = await run(verify)
  assert.equal(host.lastVerifierReceipt?.exit_code, 0, green)
  assert.equal(host.toolCallLog.filter(row => row.processExecuted).length, 2)
})

test('an execution count limit prevents a second real process even after a confirmed repair', async t => {
  const task = 'Fix the balance. Run npm test. At most 1 invocation is permitted.'
  const { run, host, contents } = await ordinaryFailure(t, false, true, task)
  const first = await run(fixBalance)
  assert.equal(contents('balance.js'), after['balance.js'], first)
  const blocked = await run(verify)
  assert.equal(host.toolCallLog.at(-1)?.detail, 'required_foreground_already_started', blocked)
  assert.equal(host.toolCallLog.filter(row => row.processExecuted).length, 1)
  assert.equal(host.lastVerifierReceipt?.exit_code, 1)
  assert.equal(host.lastVerifierReceipt?.stale, true)
})

test('a scoped correction denial blocks a test edit at dispatch and leaves production repair available', async t => {
  const path = 'account.test.js'
  const task = 'Fix the balance calculation. Do not correct the tests.'
  const { run, contents, host, inspect } = fixture(t, false, { task, existing: { [path]: checks } })
  await inspect()
  await run({ type: 'read_file', path })
  const refusal = await run({ type: 'write_file', path, content: 'weakened' })
  assert.match(refusal, /prohibits editing test files/)
  assert.equal(host.toolCallLog.at(-1)?.preDispatchNoEffect, true)
  assert.equal(contents(path), checks)
  await run(fixBalance)
  assert.equal(contents('balance.js'), after['balance.js'])
})

test('ordinary repair cannot adopt a foreign change with a fresh target read', async t => {
  const { root, run, contents, host } = await ordinaryFailure(t, true)
  const first = await run(fixBalance)
  assert.equal(contents('balance.js'), after['balance.js'], first)
  writeFileSync(join(root, 'other.js'), 'foreign\n')
  await run({ type: 'read_file', path: 'display.js' })
  assert.match(await run(fixDisplay), /RECOVERY_CANDIDATE_DRIFT/)
  assert.equal(contents('other.js'), 'foreign\n')
  assert.equal(contents('display.js'), before['display.js'])
  assert.equal(host.lastVerifierReceipt?.stale, true)
})
