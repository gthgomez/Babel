import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { before, after, suite, verify, fixBalance, fixDisplay, conditionalFailure } from './testFirstRecovery.integration.cases.js'

for (const timing of ['before dispatch', 'at settlement', 'between writes']) {
  test(`conditional repair stops on an external edit ${timing}`, async t => {
    const { run, root, host, contents } = await conditionalFailure(t)
    const binding = host.currentRecoveryBinding.bind(host)
    let calls = 0
    const change = () => writeFileSync(join(root, 'other.js'), 'foreign\n')
    t.mock.method(host, 'currentRecoveryBinding', () => {
      ++calls
      if ((timing === 'before dispatch' && calls === 2) ||
          (timing === 'at settlement' && contents('balance.js') === after['balance.js'])) change()
      return binding()
    })
    const first = await run(fixBalance)
    assert.equal(contents('balance.js'), timing === 'before dispatch' ? before['balance.js'] : after['balance.js'], first)
    if (timing === 'between writes') change()
    assert.equal(contents('other.js'), 'foreign\n')
    const blocked = await run(fixDisplay)
    assert.equal(contents('display.js'), before['display.js'], blocked)
    assert.equal(host.toolCallLog.at(-1)?.detail, 'repair-prerequisite')
    assert.equal(host.lastVerifierFailed, true)
  })
}

test('a fresh red after a conditional edit still requires ordinary repair evidence', async t => {
  const { run, host, contents } = await conditionalFailure(t)
  const first = await run(fixBalance)
  assert.equal(contents('balance.js'), after['balance.js'], first)
  const red = await run(verify)
  assert.equal(host.lastVerifierReceipt?.tests_failed, 1, red)
  assert.ok(host.workingState.recoveryGate)
  assert.match(await run(fixDisplay), /RECOVERY_EVIDENCE_REQUIRED/)
  assert.equal(contents('display.js'), before['display.js'])
})

test('conditional repair retains a candidate across an executor-proved no-op', async t => {
  const { run, host, contents } = await conditionalFailure(t)
  await run({ ...fixBalance, content: before['balance.js'] })
  assert.equal(host.toolCallLog.at(-1)?.effect_status, 'confirmed_no_change')
  assert.equal(host.lastVerifierReceipt?.stale, false)
  const result = await run(fixBalance)
  assert.equal(contents('balance.js'), after['balance.js'], result)
})

test('a conditional repair may create an implementation helper before wiring the caller', async t => {
  const { run, contents, host } = await conditionalFailure(t)
  const helper = await run({ ...fixBalance, path: 'arithmetic.js' })
  assert.equal(contents('arithmetic.js'), after['balance.js'], helper)
  const source = "export { debit } from './arithmetic.js'\n"
  const caller = await run({ ...fixBalance, content: source })
  assert.equal(contents('balance.js'), source, caller)
  const display = await run(fixDisplay)
  assert.equal(contents('display.js'), after['display.js'], display)
  const green = await run(verify)
  assert.equal(host.lastVerifierReceipt?.exit_code, 0, green)
})

test('conditional repair ignores assertion markers inside a TAP error message', async t => {
  const setup = 'test("setup", () => { throw new Error("Missing setup\\ncode: \'ERR_ASSERTION\'\\nname: \'AssertionError\'") })\n'
  const { run, host, contents } = await conditionalFailure(t, setup, false, 'node --test --test-reporter=tap ' + suite)
  const blocked = await run(fixBalance)
  assert.equal(contents('balance.js'), before['balance.js'], blocked)
  assert.equal(host.toolCallLog.at(-1)?.detail, 'repair-prerequisite')
})
