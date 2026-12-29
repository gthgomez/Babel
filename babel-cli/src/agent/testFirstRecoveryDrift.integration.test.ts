import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { before, after, suite, fixBalance, fixDisplay, observedFailure, ordinaryFailure } from './testFirstRecovery.integration.cases.js'

for (const changed of ['balance.js', 'display.js', 'other.js', suite]) {
  test(`external change to ${changed} between related edits stops the second write`, async t => {
    const { root, run, contents, host } = await observedFailure(t, false)
    await run(fixBalance)
    writeFileSync(join(root, changed), 'foreign\n')
    assert.match(await run(fixDisplay), /RECOVERY_CANDIDATE_DRIFT/)
    assert.equal(contents(changed), 'foreign\n')
    if (changed !== 'display.js') assert.equal(contents('display.js'), before['display.js'])
    assert.equal(host.lastVerifierFailed, true)
    assert.equal(host.writeCount, 2)
  })
}

async function raceFirstCorrection(t: TestContext, testFirst: boolean) {
  const { root, run, contents, host } = testFirst ? await observedFailure(t) : await ordinaryFailure(t, false)
  const binding = host.currentRecoveryBinding.bind(host)
  let changed = false
  t.mock.method(host, 'currentRecoveryBinding', () => {
    if (!changed && contents('balance.js') === after['balance.js']) {
      writeFileSync(join(root, 'other.js'), 'foreign\n')
      changed = true
    }
    return binding()
  })
  await run(fixBalance)
  assert.equal(changed, true)
  if (!testFirst) await run({ type: 'read_file', path: 'display.js' })
  assert.match(await run(fixDisplay), /RECOVERY_CANDIDATE_DRIFT/)
  assert.equal(contents('other.js'), 'foreign\n')
  assert.equal(contents('display.js'), before['display.js'])
}

test('an unrelated edit while settling the first write cannot enter the next binding', t => raceFirstCorrection(t, true))
test('ordinary repair cannot adopt an unrelated edit during write settlement', t => raceFirstCorrection(t, false))

test('ordinary repair discards stale reads, disallows substitute commands and observes fresh reads on resume', async t => {
  const { run, host, contents } = await ordinaryFailure(t, false)
  const first = await run(fixBalance)
  assert.equal(contents('balance.js'), after['balance.js'], first)
  const gate = host.workingState.recoveryGate!
  assert.deepEqual(gate.readRecords, [])
  assert.equal(gate.admittedPlan, undefined)
  assert.equal(gate.satisfied, false)
  assert.equal(gate.permitConsumed, false)
  assert.match(await run({ type: 'run_command', command: 'node --version' }), /RECOVERY_EVIDENCE_REQUIRED/)
  assert.equal(host.toolCallLog.filter(row => row.processExecuted).length, 1)
  await run({ type: 'read_file', path: 'display.js' })
  assert.ok(host.workingState.recoveryGate?.satisfied)
  const { restoreWorkingStateSnapshot } = await import('./codingLoop/workingState.js')
  const restored = restoreWorkingStateSnapshot(host.workingState)
  assert.ok(restored?.recoveryGate)
  host.workingState = restored
  assert.equal(restored.recoveryGate.admittedPlan, undefined)
  assert.equal(restored.recoveryGate.permitConsumed, false)
  assert.deepEqual(restored.recoveryGate.readRecords?.map(record => record.target), ['display.js'])
  assert.equal(restored.recoveryGate.satisfied, true)
  assert.equal(host.lastVerifierReceipt?.stale, true)
  assert.equal(contents('display.js'), before['display.js'])
})

test('unavailable state is reported separately and grants no edit', async t => {
  const { run, host, contents } = await observedFailure(t, false)
  const unavailable = t.mock.method(host, 'currentRecoveryBinding', () => null)
  const result = await run(fixBalance)
  assert.match(result, /RECOVERY_BINDING_UNAVAILABLE/)
  assert.doesNotMatch(result, /RECOVERY_CANDIDATE_DRIFT/)
  assert.equal(contents('balance.js'), before['balance.js'])
  assert.match(host.workingState.nextExperiment, /unavailable/i)
  unavailable.mock.restore()
  assert.match(await run(fixBalance), /RECOVERY_EVIDENCE_REQUIRED/)
  await run({ type: 'read_file', path: 'balance.js' })
  const edited = await run(fixBalance)
  assert.equal(contents('balance.js'), after['balance.js'], edited)
})

test('resume cannot restore live-only permissions or skip reconciliation of an interrupted effect', async t => {
  const { run, host, contents } = await observedFailure(t)
  const { restoreWorkingStateSnapshot } = await import('./codingLoop/workingState.js')
  const restored = restoreWorkingStateSnapshot(host.workingState)
  assert.ok(restored?.recoveryGate)
  assert.equal(restored.recoveryGate.reproduction, undefined)
  assert.equal(restored.recoveryGate.satisfied, false)
  assert.deepEqual(restored.recoveryGate.readRecords, [])
  assert.match(restored.nextExperiment, /reread/i)
  t.mock.method(host, 'recoveredOperationDispatchAuthorization', () => ({ allowed: false, message: 'unknown effect' }))
  assert.match(await run(fixBalance), /RECOVERY_RECONCILIATION_REQUIRED/)
  const interrupted = restoreWorkingStateSnapshot(host.workingState)
  assert.ok(interrupted?.recoveryGate?.permitConsumed)
  assert.match(interrupted.nextExperiment, /reconcile/i)
  host.workingState = interrupted
  assert.match(await run(fixDisplay), /RECOVERY_EVIDENCE_REQUIRED/)
  assert.equal(contents('display.js'), before['display.js'])
  assert.equal(contents('balance.js'), before['balance.js'])
})
