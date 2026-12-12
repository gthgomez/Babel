import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ChatEngine } from './chatEngine.js'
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
  existing?: Record<string, string>
} = {}) {
  const storage = mkdtempSync(join(tmpdir(), 'babel-test-first-'))
  const root = join(storage, 'project')
  mkdirSync(root)
  const environment = {
    BABEL_LIVE: 'true', BABEL_RUNS_DIR: join(storage, 'runs'), BABEL_EXECUTION_PROFILE: 'dev_local',
    BABEL_ALLOW_HOST_FALLBACK: '1', BABEL_DRY_RUN: 'false', BABEL_DRY_RUN_SOURCE: 'session',
  }
  const original = Object.keys(environment).map(key => [key, process.env[key]] as const)
  t.after(() => {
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
  const engine = new ChatEngine({ model: 'deepseek-v4-flash-openrouter', task, projectRoot: root, requiredVerifierCommands: ['npm test'] })
  engine.admitUserSubmission({ userInput: task }, { model: 'fixture-model', provider: 'ollama' })
  t.after(() => engine.closeAdmissionStore())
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

test('an unrelated edit while settling the first write cannot enter the next binding', async t => {
  const { root, run, contents, host } = await observedFailure(t)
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
  assert.match(await run(fixDisplay), /RECOVERY_CANDIDATE_DRIFT/)
  assert.equal(contents('other.js'), 'foreign\n')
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
