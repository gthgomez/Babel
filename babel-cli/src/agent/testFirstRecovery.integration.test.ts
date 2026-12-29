import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { unsupportedTestClaim } from './chatResponseEvidence.js'
import { checks, after, suite, verify, addTests, fixBalance, fixDisplay, fixture } from './testFirstRecovery.integration.cases.js'

for (const git of [true, false]) {
  for (const schedule of ['test first', 'reread', 'batch']) {
    test(`${git ? 'Git' : 'plain'} ${schedule} can complete two related edits before the final verification`, async t => {
      const { run, inspect, contents, host } = fixture(t, git)
      await inspect()
      const write = await run(addTests)
      assert.equal(contents(suite), checks, write)
      if (schedule !== 'batch') {
        const red = await run(verify)
        assert.equal(host.lastVerifierReceipt?.exit_code, 1, red)
        assert.equal(host.lastVerifierFailed, true)
        if (schedule === 'reread') await inspect()
      }
      const first = await run(fixBalance)
      assert.equal(contents('balance.js'), after['balance.js'], first)
      const second = await run(fixDisplay)
      assert.equal(contents('display.js'), after['display.js'], second)
      assert.equal(contents(suite), checks)
      if (schedule !== 'batch') {
        assert.equal(host.workingState.lastVerifier?.fresh, false)
        assert.equal(host.workingState.lastVerifier?.exitCode, 1)
        assert.equal(host.lastVerifierFailed, true)
      }
      const green = await run(verify)
      assert.equal(host.lastVerifierReceipt?.exit_code, 0, green)
      assert.equal(host.lastVerifierReceipt?.stale, false)
      assert.equal(host.workingState.recoveryGate, undefined)
      assert.equal(host.toolCallLog.filter(row => row.processExecuted).length, schedule === 'batch' ? 1 : 2)
      assert.equal(host.writeCount, 3)
    })
  }
}

function pythonDoctestCommand(): string {
  const python = ['python', 'python3', 'py'].find(executable =>
    spawnSync(executable, ['--version'], { stdio: 'ignore', windowsHide: true }).status === 0)
  assert.ok(python, 'Python is required for the real verifier regression')
  return `${python} -m doctest solution.py -v`
}

test('a Python verifier that changes the candidate reports the binding failure despite a green exit', async t => {
  const command = pythonDoctestCommand()
  const source = '"""\n>>> from pathlib import Path\n>>> Path("test-output.txt").touch()\n"""\n'
  const { root, run, host } = fixture(t, false, {
    task: `Run \`${command}\` to check the example in solution.py.`,
    requiredVerifierCommands: [command],
    existing: { 'solution.py': source },
  })
  const result = await run({ type: 'run_command', command })
  assert.match(result, /exit_code: 0/)
  assert.match(result, /Verifier evidence is unavailable \(workspace_changed\)/)
  assert.equal(existsSync(join(root, 'test-output.txt')), true)
  assert.equal(host.lastVerifierReceipt, null)
})

for (const due of ['before editing', 'before finishing', 'before completion']) {
  test(`Python doctest ${due} produces a bound receipt for the actual governed edit`, async t => {
    const command = pythonDoctestCommand()
    const check = { type: 'run_command', command } as const
    const original = 'def f():\n    """\n    >>> f()\n    42\n    """\n    return 0\n'
    const repaired = original.replace('return 0', 'return 42')
    const edit = { type: 'write_file', path: 'solution.py', content: repaired } as const
    const read = { type: 'read_file', path: 'solution.py' } as const
    const { run, host, root, contents } = fixture(t, false, {
      task: `Fix the failing doctest in solution.py. Run \`${command}\` ${due}. Preserve the example.`,
      requiredVerifierCommands: [command],
      existing: { 'solution.py': original },
    })

    await run(read)
    if (due === 'before editing') {
      assert.match(await run(edit), /Run the requested foreground check before editing/)
      assert.equal(contents('solution.py'), original)
      const red = await run(check)
      assert.match(red, /exit_code: 1/)
      assert.equal(host.lastVerifierReceipt?.tests_failed, 1, red)
      const failure = host.workingState.settledFailedVerifier
      assert.ok(failure, red)
      assert.deepEqual(failure.candidate, host.currentRecoveryBinding(), red)
      await run(read)
    }
    const written = await run(edit)
    assert.equal(contents('solution.py'), repaired, written)
    const green = await run(check)
    assert.match(green, /exit_code: 0/)
    const receipt = host.lastVerifierReceipt
    assert.ok(receipt, green)
    assert.equal(receipt.stale, false)
    assert.equal(receipt.exit_code, 0)
    assert.equal(receipt.tests_passed, 1)
    assert.equal(receipt.tests_failed, 0)
    assert.equal(unsupportedTestClaim('The test now passes.', receipt), false)
    assert.equal(unsupportedTestClaim('All tests pass.', receipt), true)
    assert.equal(existsSync(join(root, '__pycache__')), false)
    assert.equal(host.workingState.recoveryGate, undefined)
    assert.equal(host.toolCallLog.filter(row => row.processExecuted).length, due === 'before editing' ? 2 : 1)
  })
}
