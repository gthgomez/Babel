import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { checks, before, after, suite, verify, addTests, fixBalance, fixDisplay, fixture, observedFailure } from './testFirstRecovery.integration.cases.js'

test('earlier implementation edit followed by new failing tests keeps the one-use repair gate', async t => {
  const { run, inspect, contents, host } = fixture(t)
  await inspect()
  await run({ type: 'write_file', path: 'other.js', content: 'export const preserved = 1\n' })
  await run(addTests)
  const red = await run(verify)
  assert.equal(host.lastVerifierReceipt?.exit_code, 1, red)
  assert.equal(host.workingState.recoveryGate?.reproduction, undefined)
  assert.match(await run(fixBalance), /RECOVERY_EVIDENCE_REQUIRED/)
  await inspect()
  const repair = await run(fixBalance)
  assert.equal(contents('balance.js'), after['balance.js'], repair)
  assert.match(await run(fixDisplay), /RECOVERY_CANDIDATE_DRIFT|RECOVERY_EVIDENCE_REQUIRED/)
  assert.equal(contents('display.js'), before['display.js'])
})

test('a failed implementation cannot renew test-first privileges on the same failing assertion', async t => {
  const { run, host, contents, inspect } = fixture(t)
  const spend = t.mock.method(host, 'consumeFailureBudget')
  await inspect()
  await run(addTests)
  await run(verify)
  assert.equal(spend.mock.callCount(), 0)
  const wrong = after['balance.js'].replace('n - by', 'n * by')
  const repair = await run({ ...fixBalance, content: wrong })
  assert.equal(contents('balance.js'), wrong, repair)
  assert.ok(host.workingState.recoveryGate?.reproduction)
  const red = await run(verify)
  assert.equal(host.lastVerifierReceipt?.exit_code, 1, red)
  assert.equal(host.workingState.recoveryGate?.reproduction, undefined)
  assert.equal(host.lastVerifierFailed, true)
  assert.equal(spend.mock.callCount(), 1)
  assert.match(await run(fixDisplay), /RECOVERY_EVIDENCE_REQUIRED/)
  assert.equal(contents('display.js'), before['display.js'])
})

test('the related batch cannot change tests, a different read file, a spent target or the verifier command', async t => {
  const { run, host, contents } = await observedFailure(t)
  await run({ type: 'read_file', path: suite })
  await run({ type: 'read_file', path: 'other.js' })
  const other = contents('other.js')
  for (const action of [
    { ...addTests, content: checks.replace('15, 7), 8', '15, 7), 22') },
    { type: 'write_file', path: 'other.js', content: 'changed\n' },
    { type: 'test_run', command: 'node --test' },
    { type: 'run_command', command: 'node --test' },
  ] as const) assert.match(await run(action), /RECOVERY_|DENY|denied/i)
  assert.equal(contents(suite), checks)
  assert.equal(contents('other.js'), other)
  await run(fixBalance)
  await run({ type: 'read_file', path: 'balance.js' })
  assert.match(await run({ ...fixBalance, content: before['balance.js'] }), /target_outside_failure_scope/)
  assert.equal(contents('balance.js'), after['balance.js'])
  assert.equal(host.toolCallLog.filter(row => row.processExecuted).length, 1)
  assert.equal(host.writeCount, 2)
})

test('a non-assertion mutation in the new module cannot be presented as test-only', async t => {
  const { run, inspect, host, contents } = fixture(t)
  await inspect()
  await run({ ...addTests, content: checks + 'export function broken() { return false }\n' })
  const red = await run(verify)
  assert.equal(host.lastVerifierReceipt?.exit_code, 1, red)
  assert.equal(host.workingState.recoveryGate?.reproduction, undefined)
  assert.match(await run(fixBalance), /RECOVERY_EVIDENCE_REQUIRED/)
  assert.equal(contents('balance.js'), before['balance.js'])
})

test('a second, pre-existing failing case excludes test-first reuse of old reads', async t => {
  const { run, inspect, host } = fixture(t, true, {
    existing: { 'legacy.mjs': checks.split("test('label'")[0]! },
    script: 'node --test balances.mjs legacy.mjs',
  })
  await inspect()
  await run(addTests)
  const red = await run(verify)
  assert.equal(host.lastVerifierReceipt?.exit_code, 1, red)
  assert.equal(host.lastVerifierReceipt?.tests_failed, 3, red)
  assert.equal(host.workingState.recoveryGate?.reproduction, undefined)
  assert.match(await run(fixBalance), /RECOVERY_EVIDENCE_REQUIRED/)
})

test('read reuse requires exact bytes, including edits made before the first failing run', async t => {
  const { root, run, inspect, contents, host } = fixture(t, false)
  await inspect()
  const foreign = before['balance.js'] + '// preserve this\n'
  writeFileSync(join(root, 'balance.js'), foreign)
  await run(addTests)
  await run(verify)
  assert.ok(host.workingState.recoveryGate?.reproduction)
  assert.match(await run(fixBalance), /missing_target_read|RECOVERY_EVIDENCE_REQUIRED/)
  assert.equal(contents('balance.js'), foreign)
})
