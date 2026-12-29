import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ChatEngine } from './chatEngine.js'
import { unsupportedTestClaim } from './chatResponseEvidence.js'
import { prepareObjectiveSubmission, type ObjectiveAdmissionHost } from './chatEngineObjectiveAdmission.js'
import { grantWorkspaceTrust, inspectWorkspaceTrust } from '../config/workspaceTrust.js'
import { attachSessionAdmissionStore } from '../interactive/execution/chatTransport.js'
import { recordToolProposed, recordToolTerminal } from './sessionEvents.js'
import type { ChatToolAction } from './chatToolDefinitions.js'
import type { ChatEngineActionExecutorHost } from './chatEngineContracts.js'
import type { ToolContext } from '../localTools.js'

const checks = `import test from 'node:test'
import assert from 'node:assert/strict'
import { debit } from './balance.js'
import { label } from './display.js'

test('debit', () => assert.equal(debit(15, 7), 8))
test('label', () => assert.equal(label(8), '8 credits'))
`
const before = {
  'balance.js': 'export function debit(n, by) { return n + by }\n',
  'display.js': 'export function label(n) { return String(n) }\n',
}
const after = {
  'balance.js': 'export function debit(n, by) { return n - by }\n',
  'display.js': 'export function label(n) { return n + " credits" }\n',
}
const suite = 'balances.mjs'
const verify = { type: 'run_command', command: 'npm test' } as const
const addTests = { type: 'write_file', path: suite, content: checks } as const
const fixBalance = { type: 'write_file', path: 'balance.js', content: after['balance.js'] } as const
const fixDisplay = { type: 'write_file', path: 'display.js', content: after['display.js'] } as const

function fixture(t: TestContext, git = true, options: {
  task?: string
  script?: string
  requiredVerifierCommands?: string[]
  existing?: Record<string, string>
} = {}) {
  const storage = mkdtempSync(join(tmpdir(), 'babel-test-first-'))
  const root = join(storage, 'project')
  mkdirSync(root)
  const environment = {
    BABEL_LIVE: 'true', BABEL_RUNS_DIR: join(storage, 'runs'), BABEL_EXECUTION_PROFILE: 'dev_local',
    BABEL_STATE_DIR: join(storage, 'state'), BABEL_CONFIG_DIR: join(storage, 'config'),
    BABEL_ALLOW_HOST_FALLBACK: '1', BABEL_DRY_RUN: 'false', BABEL_DRY_RUN_SOURCE: 'session',
  }
  const original = Object.keys(environment).map(key => [key, process.env[key]] as const)
  let admitted: ChatEngine | undefined
  t.after(() => {
    admitted?.closeAdmissionStore()
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(storage, { recursive: true, force: true })
  })
  Object.assign(process.env, environment)
  for (const [path, contents] of Object.entries(before)) writeFileSync(join(root, path), contents)
  writeFileSync(join(root, 'other.js'), 'export const preserved = true\n')
  for (const [path, contents] of Object.entries(options.existing ?? {})) writeFileSync(join(root, path), contents)
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: options.script ?? 'node --test ' + suite } }))
  if (git) {
    for (const args of [['init', '-q'], ['add', '--all'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture']]) {
      execFileSync('git', args, { cwd: root, windowsHide: true })
    }
  }
  const task = options.task ?? 'Fix debit and the credit label. Add regression tests. Run npm test.'
  grantWorkspaceTrust(inspectWorkspaceTrust(root), process.env)
  const engine = new ChatEngine({ model: 'deepseek-v4-flash-openrouter', task, projectRoot: root, requiredVerifierCommands: options.requiredVerifierCommands ?? ['npm test'] })
  admitted = engine
  attachSessionAdmissionStore(engine)
  // Direct action tests still need the stream wrapper's durable attempt owner.
  engine['activateSubmissionGeneration'](1)
  const objective = prepareObjectiveSubmission(engine as unknown as ObjectiveAdmissionHost, { userInput: task })
  const claim = engine['admitCurrentSubmission'](1, task, {
    taskId: objective.taskId, taskClass: objective.submission.runtime.taskClass, attemptId: objective.attemptId,
  })
  assert.ok(claim)
  assert.equal(engine.admitUserSubmission({ userInput: task }, { model: 'fixture-model', provider: 'ollama' }, objective).status, 'committed')
  engine['initializeSubmissionControl'](1)
  const host = engine as unknown as ChatEngineActionExecutorHost & {
    executeOneAction: (action: ChatToolAction, context: ToolContext, callbacks: object, meta: object) => Promise<{ observation: string }>
  }
  const context: ToolContext = { agentId: 'test', runId: 'test', runDir: join(storage, 'runtime'), babelRoot: root, projectRoot: root }
  const run = async (action: ChatToolAction) => {
    const id = 'action-' + (++host._turnIndex)
    const identity = { turn_id: host.parity.turnId!, tool_call_id: id, tool_name: action.type }
    recordToolProposed(host.parity.sessionEvents, identity)
    const { observation } = await host.executeOneAction(action, context, {}, { index: host._turnIndex, idempotencyKey: id })
    const row = host.toolCallLog.at(-1)!
    const started = host.parity.sessionEvents.events.some(event => event.kind === 'tool_started' && event.tool_call_id === id)
    recordToolTerminal(host.parity.sessionEvents, { ...identity, ...(started
      ? { ...(row.exit_code !== undefined ? { exit_code: row.exit_code } : {}), content: observation, failed: !!row.error }
      : { cancelled: true, reason: 'pre_dispatch_denied_or_invalid', recovery_state: 'TOOL_NOT_STARTED' as const }) })
    return observation
  }
  const contents = (path: string) => readFileSync(join(root, path), 'utf8')
  const inspect = async () => {
    for (const path of Object.keys(before)) await run({ type: 'read_file', path })
  }
  return { root, run, host, inspect, contents }
}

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

async function observedFailure(t: TestContext, git = true) {
  const project = fixture(t, git)
  await project.inspect()
  await project.run(addTests)
  const red = await project.run(verify)
  assert.equal(project.host.lastVerifierReceipt?.exit_code, 1, red)
  assert.deepEqual(project.host.workingState.recoveryGate?.reproduction?.remainingTargets.slice().sort(), Object.keys(before), red)
  return project
}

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

async function ordinaryFailure(t: TestContext, git: boolean, sameFile = false, task?: string) {
  const project = fixture(t, git, {
    ...(task ? { task } : {}),
    existing: {
      [suite]: checks,
      ...(sameFile ? { 'display.js': after['display.js'] } : {}),
    },
  })
  const { run, inspect, host, contents } = project
  await inspect()
  const broken = 'export function debit(n, by) { return n + by + 1 }\n'
  const edit = await run({ type: 'write_file', path: 'balance.js', content: broken })
  assert.equal(contents('balance.js'), broken, edit)
  const red = await run(verify)
  assert.equal(host.lastVerifierReceipt?.exit_code, 1, red)
  assert.ok(host.workingState.recoveryGate, red)
  assert.equal(host.workingState.recoveryGate.reproduction, undefined)
  await inspect()
  return project
}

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

const conditionalTask = 'Run npm test. If it fails, fix debit and the credit label and rerun it.'

async function conditionalFailure(t: TestContext, setup = '', git = false, script?: string) {
  const project = fixture(t, git, { task: conditionalTask, existing: { [suite]: setup + checks }, ...(script ? { script } : {}) })
  await project.inspect()
  const red = await project.run(verify)
  assert.equal(project.host.lastVerifierReceipt?.exit_code, 1, red)
  assert.ok(project.host.lastVerifierReceipt.tests_failed, red)
  return project
}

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
