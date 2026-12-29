import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checks, before, after, suite, verify, addTests, fixBalance, fixture } from './testFirstRecovery.integration.cases.js'

test('Node TAP locations can bind a new assertion to an unchanged source read', async t => {
  const { run, inspect, contents, host } = fixture(t, false, { script: 'node --test --test-reporter=tap ' + suite })
  await inspect()
  await run(addTests)
  const red = await run(verify)
  assert.ok(host.workingState.recoveryGate?.reproduction, red)
  assert.equal(host.lastVerifierReceipt?.exit_code, 1)
  const repair = await run(fixBalance)
  assert.equal(contents('balance.js'), after['balance.js'], repair)
})

for (const change of ['appended', 'altered'] as const) {
  test(`a discovered suite with an ${change} assertion uses only proved additions for test-first recovery`, async t => {
    const path = 'regression.test.js'
    const prior = checks.split("test('debit'")[0]! + "test('zero debit', () => assert.equal(debit(7, 0), 7))\n"
    const { run, inspect, contents, host } = fixture(t, false, { script: 'node --test', existing: { [path]: prior } })
    await inspect()
    await run({ type: 'read_file', path })
    const content = change === 'appended'
      ? prior + "test('debit', () => assert.equal(debit(15, 7), 8))\n"
      : prior.replace('debit(7, 0), 7', 'debit(7, 0), 3')
    const write = await run({ type: 'write_file', path, content })
    assert.equal(contents(path), content, write)
    const red = await run(verify)
    assert.equal(host.lastVerifierReceipt?.exit_code, 1, red)
    assert.equal(!!host.workingState.recoveryGate?.reproduction, change === 'appended', red)
    const result = await run(fixBalance)
    assert.equal(contents('balance.js'), change === 'appended' ? after['balance.js'] : before['balance.js'], result)
  })
}

test('incidental calls in a failing test do not extend the related implementation set', async t => {
  const { run, host, inspect, contents } = fixture(t, false, {
    existing: { 'other.js': 'export function cleanup() {}\n' },
  })
  await inspect()
  await run({ type: 'read_file', path: 'other.js' })
  const content = "import { cleanup } from './other.js'\n" +
    checks.replace('assert.equal(debit(15, 7), 8)', '{ assert.equal(debit(15, 7), 8); cleanup() }')
  await run({ ...addTests, content })
  const red = await run(verify)
  assert.equal(host.lastVerifierReceipt?.exit_code, 1, red)
  const blocked = await run({ type: 'write_file', path: 'other.js', content: 'changed\n' })
  assert.equal(contents('other.js'), 'export function cleanup() {}\n', blocked)
})

for (const deadline of ['editing', 'finishing']) {
  test(`a real requested check due before ${deadline} only gates the appropriate edit boundary`, async t => {
    const task = `Fix debit in balance.js. Run \`npm test\` before ${deadline}.`
    const { contents, host, inspect, run } = fixture(t, false, {
      task,
      existing: { [suite]: "import { test } from 'node:test'\ntest('works', () => {})\n" },
    })
    await inspect()
    const first = await run(fixBalance)
    if (deadline === 'editing') {
      assert.match(first, /before editing/)
      assert.equal(contents('balance.js'), before['balance.js'])
    } else {
      assert.equal(contents('balance.js'), after['balance.js'], first)
    }
    const execution = await run(verify)
    const receipt = host.toolCallLog.at(-1)
    assert.equal(receipt?.processExecuted, true, execution)
    assert.equal(receipt?.processCompleted, true, execution)
    assert.equal(receipt?.exit_code, 0, execution)
    if (deadline === 'editing') {
      // The streaming loop starts a new tool batch for the next provider turn.
      Object.assign(host, { _turnToolCallLogStart: host.toolCallLog.length })
      const second = await run(fixBalance)
      assert.equal(contents('balance.js'), after['balance.js'], second)
    }
  })
}

for (const reviewOnly of [false, true]) {
  test(`a model-proposed edit reaches the real permission boundary (review only: ${reviewOnly})`, async t => {
    const request = 'Feature request: The debit result belongs below the original balance.'
    const task = reviewOnly ? 'Review only. ' + request : request
    const { inspect, run, contents, host } = fixture(t, false, { task })
    await inspect()
    const observation = await run(fixBalance)
    assert.equal(contents('balance.js'), reviewOnly ? before['balance.js'] : after['balance.js'], observation)
    assert.equal(host.writeCount, reviewOnly ? 0 : 1)
  })
}

for (const task of ['Count the files in src.', 'Which files contain the loading state?', 'Read balance.js and report its contents.', 'Inspect balance.js.', 'List the files in this directory.']) {
  test(`automatic operation keeps inspection read-only: ${task}`, async t => {
    const { inspect, run, contents, host } = fixture(t, false, { task })
    await inspect()
    const result = await run(fixBalance)
    assert.equal(contents('balance.js'), before['balance.js'], result)
    assert.equal(host.writeCount, 0)
  })
}
