import assert from 'node:assert/strict'
import { setImmediate as nextTurn } from 'node:timers/promises'
import test from 'node:test'
import * as sandbox from './sandbox.js'
import { ProcessWitness } from './diagnostics/bdns/processWitness.js'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isProcessAlive, isProcessGroupAlive, waitForProcessExit } from './processTree.js'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { createToolExecutor, ToolExecutionCancelledError } from './agent/toolExecutor.js'

function readPublishedDescendantPid(childPidFile: string): number | undefined {
  if (!existsSync(childPidFile)) return undefined
  const raw = readFileSync(childPidFile, 'utf8').trim()
  if (!/^\d+$/.test(raw)) return undefined
  const pid = Number(raw)
  return Number.isFinite(pid) && pid > 0 ? pid : undefined
}

/** Owned hold.mjs fixtures self-exit after 8s; a job-owner failure can leave Windows handles busy until cleanup settles. */
const OWNED_HOLD_FIXTURE_EXIT_MS = 8000

async function removeOwnedFixtureRoot(root: string, ownedPid?: number): Promise<void> {
  if (ownedPid !== undefined) {
    await waitForProcessExit(ownedPid, OWNED_HOLD_FIXTURE_EXIT_MS + 2000)
  }
  const attempts = process.platform === 'win32' ? 12 : 3
  const baseDelayMs = process.platform === 'win32' ? 200 : 50
  let lastError: unknown
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: baseDelayMs })
      return
    } catch (error) {
      lastError = error
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'EBUSY' && code !== 'ENOTEMPTY' && code !== 'EPERM') throw error
      await new Promise<void>(resolve => { setTimeout(resolve, baseDelayMs * (attempt + 1)) })
    }
  }
  throw lastError
}

function parentSpawnsGrandchildFixture(root: string, childPidFile: string): string {
  return `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const child = spawn(process.execPath, ['grandchild.mjs'], { cwd: ${JSON.stringify(root)}, stdio: 'ignore' });
child.unref();
child.once('spawn', () => {
  writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));
  process.exit(0);
});
`
}

test('container removal waits for the cancelled launch client physical closure', async t => {
  const executor = new sandbox.SafeExecutor(process.cwd())
  const controller = new AbortController()
  const owner = 'container-launch-order'
  let child: ReturnType<typeof childProcess.spawn> | undefined
  let launched!: () => void
  let launchFailed!: (error: Error) => void
  const launch = new Promise<void>((resolve, reject) => { launched = resolve; launchFailed = reject })
  let cleanupAfterClose = false
  const spawn = childProcess.spawn
  t.mock.method(executor as unknown as { prepareShellExecution: () => unknown }, 'prepareShellExecution', () => ({
    executable: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'],
    cwd: process.cwd(), env: process.env,
    ownedContainerName: 'babel-run-00000000-0000-0000-0000-000000000000',
  }))
  t.mock.method(childProcess, 'spawn', (...args: Parameters<typeof spawn>) => {
    const real = spawn(...args)
    // On Windows the launch-client stream is owned by its Job Object host.
    if (!child) {
      child = real
      real.once('spawn', launched)
      real.once('error', launchFailed)
    }
    return real
  })
  t.mock.method(childProcess, 'execFile', (...args: unknown[]) => {
    cleanupAfterClose = child?.exitCode != null || child?.signalCode != null
    const callback = args.at(-1)
    assert.equal(typeof callback, 'function')
    if (typeof callback === 'function') queueMicrotask(() => callback(null, 'removed', ''))
    return new childProcess.ChildProcess()
  })
  syncBuiltinESMExports()
  try {
    const pending = executor.shellExecAsync('node hold.mjs', '.', 15_000, 'test_run', controller.signal, { sessionId: owner })
    await Promise.race([launch, pending.then(() => { throw new Error('Launch client settled before its spawn event') })])
    controller.abort()
    assert.notEqual((await pending).exit_code, 0)
    await sandbox.awaitPendingProcessTerminations(owner)
    assert.equal(cleanupAfterClose, true, 'daemon cleanup must follow this launch client physical closure')
  } finally {
    controller.abort()
    await sandbox.awaitPendingProcessTerminations(owner)
    t.mock.restoreAll(); syncBuiltinESMExports()
  }
})

test('cancellation during execution admission starts no child and requires no container cleanup', async t => {
  const executor = new sandbox.SafeExecutor(process.cwd())
  const controller = new AbortController()
  const owner = 'container-cancel-before-launch'
  let spawns = 0
  let cleanups = 0
  t.mock.method(executor as unknown as { prepareShellExecution: () => unknown }, 'prepareShellExecution', () => ({
    executable: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'],
    cwd: process.cwd(), env: process.env,
    ownedContainerName: 'babel-run-00000000-0000-0000-0000-000000000000',
  }))
  t.mock.method(childProcess, 'spawn', () => { spawns++; throw new Error('Cancelled admission must not spawn') })
  t.mock.method(childProcess, 'execFile', () => { cleanups++; throw new Error('No container was launched') })
  syncBuiltinESMExports()
  try {
    const pending = executor.shellExecAsync('node hold.mjs', '.', 15_000, 'test_run', controller.signal, { sessionId: owner })
    controller.abort()
    const result = await pending
    assert.notEqual(result.exit_code, 0)
    assert.equal(result.process_started, false)
    await sandbox.awaitPendingProcessTerminations(owner)
    assert.equal(spawns, 0)
    assert.equal(cleanups, 0)
  } finally {
    controller.abort()
    t.mock.restoreAll(); syncBuiltinESMExports()
  }
})

test('owner drain waits for a cancelled executor child when process diagnostics are disabled', async () => {
  // Trusted host-only supervisor fixture; this is not live-provider qualification.
  const root = mkdtempSync(join(tmpdir(), 'babel-owner-drain-'))
  const previous = process.env['BABEL_EXECUTION_PROFILE']
  const previousFallback = process.env['BABEL_ALLOW_HOST_FALLBACK']
  process.env['BABEL_EXECUTION_PROFILE'] = 'dev_local'
  process.env['BABEL_ALLOW_HOST_FALLBACK'] = '1'
  writeFileSync(join(root, 'hold.mjs'), "import fs from 'node:fs';fs.writeFileSync('pid.txt',String(process.pid));setInterval(()=>{},1000);\n")
  const controller = new AbortController()
  try {
    const pending = new sandbox.SafeExecutor(root).shellExecAsync('node hold.mjs', root, 15_000, 'test_run', controller.signal, { sessionId: 'owner-without-diagnostics' })
    let earlyResult: sandbox.ToolResult | undefined
    void pending.then(result => { earlyResult = result })
    const deadline = Date.now() + (process.platform === 'win32' ? 70_000 : 5_000)
    while (!existsSync(join(root, 'pid.txt'))) {
      if (earlyResult) throw new Error(`Owned fixture ended before its start marker: ${earlyResult.stderr}`)
      if (Date.now() > deadline) throw new Error('Owned fixture process did not start')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const pid = Number(readFileSync(join(root, 'pid.txt'), 'utf8'))
    controller.abort()
    assert.notEqual((await pending).exit_code, 0)
    await sandbox.awaitPendingProcessTerminations('owner-without-diagnostics')
    assert.equal(isProcessAlive(pid), false, 'an owner drain must include its real child even without a ProcessWitness')
  } finally {
    controller.abort()
    await sandbox.awaitPendingProcessTerminations()
    if (previous === undefined) delete process.env['BABEL_EXECUTION_PROFILE']; else process.env['BABEL_EXECUTION_PROFILE'] = previous
    if (previousFallback === undefined) delete process.env['BABEL_ALLOW_HOST_FALLBACK']; else process.env['BABEL_ALLOW_HOST_FALLBACK'] = previousFallback
    rmSync(root, { recursive: true, force: true })
  }
})

test('tool executor does not settle cancellation before its real child tree exits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-tool-owner-drain-'))
  const previous = process.env['BABEL_EXECUTION_PROFILE']
  const previousFallback = process.env['BABEL_ALLOW_HOST_FALLBACK']
  process.env['BABEL_EXECUTION_PROFILE'] = 'dev_local'
  process.env['BABEL_ALLOW_HOST_FALLBACK'] = '1'
  writeFileSync(join(root, 'hold.mjs'), "import fs from 'node:fs';fs.writeFileSync('pid.txt',String(process.pid));setInterval(()=>{},1000);\n")
  const controller = new AbortController(); const owner = 'tool-owner-real-child'
  try {
    const sandboxExecutor = new sandbox.SafeExecutor(root)
    const executor = createToolExecutor({ executeTool: async (_request, context) => sandboxExecutor.shellExecAsync('node hold.mjs', root, 15_000, 'test_run', context.signal, { sessionId: context.sessionId ?? context.runId }) })
    const pending = executor.execute({ type: 'run_command', command: 'node hold.mjs' }, { agentId: 'fixture', runId: owner, babelRoot: root, projectRoot: root, signal: controller.signal }, { perToolTimeoutMs: process.platform === 'win32' ? 75_000 : 15_000, maxIterations: 1 }).then(() => null, error => error)
    const deadline = Date.now() + (process.platform === 'win32' ? 70_000 : 5_000)
    while (!existsSync(join(root, 'pid.txt'))) {
      if (Date.now() > deadline) throw new Error('Owned fixture process did not start')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const pid = Number(readFileSync(join(root, 'pid.txt'), 'utf8'))
    controller.abort()
    assert.ok(await pending instanceof ToolExecutionCancelledError)
    assert.equal(isProcessAlive(pid), false, 'the owner must wait for its real child to exit')
  } finally {
    controller.abort()
    await sandbox.awaitPendingProcessTerminations(owner)
    if (previous === undefined) delete process.env['BABEL_EXECUTION_PROFILE']; else process.env['BABEL_EXECUTION_PROFILE'] = previous
    if (previousFallback === undefined) delete process.env['BABEL_ALLOW_HOST_FALLBACK']; else process.env['BABEL_ALLOW_HOST_FALLBACK'] = previousFallback
    rmSync(root, { recursive: true, force: true })
  }
})

test('a settled deferred termination failure remains visible until its owner drains it', async () => {
  assert.equal(typeof sandbox.registerPendingProcessTermination, 'function')
  sandbox.registerPendingProcessTermination(Promise.reject(new Error('kill failed')), 'task-A', 'process-A')
  await nextTurn()
  await sandbox.awaitPendingProcessTerminations('task-B')
  await assert.rejects(
    sandbox.awaitPendingProcessTerminations('task-A'),
    (error: unknown) => error instanceof Error &&
      'code' in error && error.code === 'PROCESS_TERMINATION_FAILED' &&
      'ownerId' in error && error.ownerId === 'task-A',
  )
  await sandbox.awaitPendingProcessTerminations('task-A')
})

test('a successful deferred termination closes once and does not affect another owner', async () => {
  let finish!: () => void
  const termination = new Promise<void>((resolve) => { finish = resolve })
  sandbox.registerPendingProcessTermination(termination, 'task-success', 'process-success')
  await sandbox.awaitPendingProcessTerminations('task-other')
  finish()
  await sandbox.awaitPendingProcessTerminations('task-success')
  await sandbox.awaitPendingProcessTerminations('task-success')
})

function awaitableWitnessStart(witness: ProcessWitness): Promise<void> {
  const recordStart = witness.started.bind(witness)
  return new Promise(resolve => {
    witness.started = (...args) => {
      recordStart(...args)
      resolve()
    }
  })
}

async function expectWitnessedStart(
  started: Promise<void>,
  result: ReturnType<typeof sandbox.spawnCommandAsync>,
): Promise<void> {
  await Promise.race([
    started,
    result.then(outcome => assert.fail(`process settled before its start witness: ${outcome.error?.message ?? outcome.status}`)),
  ])
}

test('cancel settles promptly but process exit witness waits for physical close', async () => {
  const witness = new ProcessWitness()
  let exits = 0
  const recordExit = witness.exited.bind(witness)
  witness.exited = (...args) => { exits++; recordExit(...args) }
  const started = awaitableWitnessStart(witness)
  const controller = new AbortController()
  const result = sandbox.spawnCommandAsync(process.execPath, [
    '-e', 'setTimeout(() => {}, 10000)',
  ], {
    cwd: process.cwd(), timeoutMs: 15_000, env: process.env,
    signal: controller.signal, processWitness: witness,
    processContext: { sessionId: 'pr242-cancel-witness' },
  })
  await expectWitnessedStart(started, result)
  controller.abort()
  assert.equal((await result).aborted, true)
  assert.equal(exits, 0)
  await sandbox.awaitPendingProcessTerminations('pr242-cancel-witness')
  assert.equal(exits, 1)
})

test('cancel records process_exited before process_killed on the witness bus', async () => {
  const witness = new ProcessWitness()
  const events: string[] = []
  const recordExit = witness.exited.bind(witness)
  const recordKilled = witness.killed.bind(witness)
  witness.exited = (...args) => {
    events.push('exited')
    recordExit(...args)
  }
  witness.killed = (...args) => {
    events.push('killed')
    recordKilled(...args)
  }
  const started = awaitableWitnessStart(witness)
  const controller = new AbortController()
  const pending = sandbox.spawnCommandAsync(process.execPath, [
    '-e', 'setTimeout(() => {}, 10_000)',
  ], {
    cwd: process.cwd(), timeoutMs: 15_000, env: process.env,
    signal: controller.signal, processWitness: witness,
    processContext: { sessionId: 'pr242-cancel-witness-order' },
  })
  await expectWitnessedStart(started, pending)
  controller.abort()
  assert.equal((await pending).aborted, true)
  assert.deepEqual(events, [], 'witness must not fire before physical close and latch drain')
  await sandbox.awaitPendingProcessTerminations('pr242-cancel-witness-order')
  assert.deepEqual(events, ['exited', 'killed'], 'exited must precede killed')
})

test('a natural foreground close does not return success while owned group descendants remain', {
  skip: process.platform === 'win32' ? 'POSIX process-group cleanup is not available on Windows' : false,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-fg-linger-'))
  const childPidFile = join(root, 'child.pid')
  const parentFile = join(root, 'parent.mjs')
  writeFileSync(join(root, 'grandchild.mjs'), 'setInterval(() => {}, 1000);\n')
  writeFileSync(parentFile, parentSpawnsGrandchildFixture(root, childPidFile))
  try {
    const result = await sandbox.spawnCommandAsync(process.execPath, [parentFile], {
      cwd: root,
      timeoutMs: 15_000,
      env: process.env,
      processContext: { sessionId: 'synthetic-fg-linger' },
    })
    assert.equal(result.timedOut, false)
    assert.equal(result.status, 1)
    assert.ok(result.error)
    assert.match(result.error.message, /descendants remained|could not be confirmed/i)
    const childPid = Number(readFileSync(childPidFile, 'utf8'))
    assert.equal(isProcessAlive(childPid), false, 'owned descendants must be terminated before settle')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('abort during natural-close settlement records terminal witness after physical close', {
  skip: process.platform === 'win32' ? 'POSIX process-group cleanup is not available on Windows' : false,
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'babel-fg-witness-close-'))
  const childPidFile = join(root, 'child.pid')
  const parentFile = join(root, 'parent.mjs')
  const owner = 'synthetic-fg-natural-close-witness'
  const controller = new AbortController()
  const witness = new ProcessWitness()
  const events: string[] = []
  let releaseSettlementGate!: () => void
  const settlementGate = new Promise<void>((resolve) => { releaseSettlementGate = resolve })
  let hostChildCloseDelivered = false
  let naturalSettlementEntered = false
  const recordCancel = witness.cancelRequested.bind(witness)
  const recordExit = witness.exited.bind(witness)
  const recordKilled = witness.killed.bind(witness)
  witness.cancelRequested = (...args) => {
    events.push('cancel_requested')
    recordCancel(...args)
  }
  witness.exited = (...args) => {
    events.push('exited')
    recordExit(...args)
  }
  witness.killed = (...args) => {
    events.push('killed')
    recordKilled(...args)
  }
  const spawn = childProcess.spawn
  t.mock.method(childProcess, 'spawn', (...args: Parameters<typeof spawn>) => {
    const child = spawn(...args)
    child.once('close', () => { hostChildCloseDelivered = true })
    return child
  })
  syncBuiltinESMExports()
  writeFileSync(join(root, 'grandchild.mjs'), 'setInterval(() => {}, 1000);\n')
  writeFileSync(parentFile, parentSpawnsGrandchildFixture(root, childPidFile))
  const waitFor = async (predicate: () => boolean, label: string): Promise<void> => {
    const deadline = Date.now() + (process.platform === 'win32' ? 70_000 : 5_000)
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(label)
      await nextTurn()
    }
  }
  try {
    const pending = sandbox.spawnCommandAsync(process.execPath, [parentFile], {
      cwd: root,
      timeoutMs: 15_000,
      env: process.env,
      signal: controller.signal,
      processWitness: witness,
      processContext: { sessionId: owner },
      testContext: {
        onNaturalCloseSettlementEntered: () => { naturalSettlementEntered = true },
        awaitNaturalCloseSettlementGate: () => settlementGate,
      },
    })
    let spawnSettled = false
    void pending.finally(() => { spawnSettled = true })
    await waitFor(
      () => readPublishedDescendantPid(childPidFile) !== undefined,
      'descendant pid must be published before the controlled boundary',
    )
    const childPid = readPublishedDescendantPid(childPidFile)!
    await waitFor(
      () => hostChildCloseDelivered && naturalSettlementEntered,
      'host child close and natural-settlement entry must precede cancel',
    )
    assert.equal(spawnSettled, false,
      'spawn must remain unsettled while the natural-close gate holds settlement pending')
    assert.equal(isProcessAlive(childPid), true,
      'owned descendant must remain live at the controlled settlement boundary')
    assert.deepEqual(events, [],
      'terminal witness must not publish before cancel at the settlement barrier')
    controller.abort()
    assert.deepEqual(events, ['cancel_requested'],
      'cancel must arrive only after the host close/settlement barrier')
    releaseSettlementGate()
    const drain = sandbox.awaitPendingProcessTerminations(owner)
    const result = await pending
    await drain
    assert.equal(result.aborted, true)
    assert.equal(isProcessAlive(childPid), false)
    assert.deepEqual(events, ['cancel_requested', 'exited', 'killed'],
      'confirmed tree settlement must publish terminal witness after cancel settled the spawn')
  } finally {
    try { await sandbox.awaitPendingProcessTerminations(owner) } catch { /* asserted above */ }
    t.mock.restoreAll()
    syncBuiltinESMExports()
    rmSync(root, { recursive: true, force: true })
  }
})

test('abort during natural-close settlement preserves owner drain without latch timeout', {
  skip: process.platform === 'win32' ? 'POSIX process-group cleanup is not available on Windows' : false,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-fg-abort-close-'))
  const childPidFile = join(root, 'child.pid')
  const parentFile = join(root, 'parent.mjs')
  const owner = 'synthetic-fg-abort-during-settlement'
  const controller = new AbortController()
  writeFileSync(join(root, 'grandchild.mjs'), 'setInterval(() => {}, 1000);\n')
  writeFileSync(parentFile, parentSpawnsGrandchildFixture(root, childPidFile))
  try {
    const pending = sandbox.spawnCommandAsync(process.execPath, [parentFile], {
      cwd: root,
      timeoutMs: 15_000,
      env: process.env,
      signal: controller.signal,
      processContext: { sessionId: owner },
    })
    const deadline = Date.now() + (process.platform === 'win32' ? 70_000 : 5_000)
    let childPid: number | undefined
    while ((childPid = readPublishedDescendantPid(childPidFile)) === undefined) {
      if (Date.now() > deadline) throw new Error('owned descendant never published its pid')
      await nextTurn()
    }
    await nextTurn()
    controller.abort()
    const drain = sandbox.awaitPendingProcessTerminations(owner)
    const result = await pending
    await drain
    assert.equal(result.aborted, true)
    assert.equal(isProcessAlive(childPid), false)
  } finally {
    try { await sandbox.awaitPendingProcessTerminations(owner) } catch { /* asserted above */ }
    rmSync(root, { recursive: true, force: true })
  }
})

test('owner drain waits for natural-close descendant cleanup', {
  skip: process.platform === 'win32' ? 'POSIX process-group cleanup is not available on Windows' : false,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-fg-drain-'))
  const childPidFile = join(root, 'child.pid')
  const parentFile = join(root, 'parent.mjs')
  const owner = 'synthetic-fg-linger-drain'
  writeFileSync(join(root, 'grandchild.mjs'), 'setInterval(() => {}, 1000);\n')
  writeFileSync(parentFile, parentSpawnsGrandchildFixture(root, childPidFile))
  try {
    const pending = sandbox.spawnCommandAsync(process.execPath, [parentFile], {
      cwd: root,
      timeoutMs: 15_000,
      env: process.env,
      processContext: { sessionId: owner },
    })
    const deadline = Date.now() + (process.platform === 'win32' ? 70_000 : 5_000)
    let childPid: number | undefined
    while ((childPid = readPublishedDescendantPid(childPidFile)) === undefined) {
      if (Date.now() > deadline) throw new Error('owned descendant never published its pid')
      await nextTurn()
    }
    const drain = sandbox.awaitPendingProcessTerminations(owner)
    const result = await pending
    await drain
    assert.equal(result.status, 1)
    assert.ok(result.error)
    assert.equal(isProcessAlive(childPid), false, 'owner drain must observe natural-close tree cleanup')
  } finally {
    try { await sandbox.awaitPendingProcessTerminations(owner) } catch { /* asserted above */ }
    rmSync(root, { recursive: true, force: true })
  }
})

test('a local supervisor deadline does not return while its owned descendant is alive', async () => {
  const root = mkdtempSync(join(tmpdir(), 'babel-timeout-descendant-'));
  const childFile = join(root, 'child.mjs');
  const parentFile = join(root, 'parent.mjs');
  writeFileSync(childFile, "import fs from 'node:fs'; fs.writeFileSync('child.pid', String(process.pid)); setTimeout(() => process.exit(0), 8000);\n");
  writeFileSync(parentFile, "import { spawn } from 'node:child_process'; import { writeFileSync } from 'node:fs'; writeFileSync('parent.pid', String(process.pid)); spawn(process.execPath, ['child.mjs'], { stdio: 'ignore' }); setTimeout(() => process.exit(0), 10000);\n");
  try {
    const result = await sandbox.spawnCommandAsync(process.execPath, [parentFile], {
      cwd: root, timeoutMs: 2000, env: process.env,
      processContext: { sessionId: 'synthetic-timeout-descendant' },
    });
    assert.equal(result.timedOut, true);
    assert.equal(existsSync(join(root, 'child.pid')), true, 'owned descendant must have started before the deadline');
    const pid = Number(readFileSync(join(root, 'child.pid'), 'utf8'));
    if (process.platform === 'linux') {
      const groupLeaderPid = Number(readFileSync(join(root, 'parent.pid'), 'utf8'));
      if (isProcessAlive(pid)) {
        const taskDir = `/proc/${pid}/task`;
        const taskStates = readdirSync(taskDir).map(tid => {
          const stat = readFileSync(`${taskDir}/${tid}/stat`, 'utf8');
          return stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[0];
        });
        assert.ok(taskStates.length > 0 && taskStates.every(state => state === 'Z' || state === 'X' || state === 'x'),
          `a runnable descendant thread survived its supervisor (states=${taskStates.join(',')})`);
      }
      const groupVisible = isProcessGroupAlive(groupLeaderPid);
      if (result.error) assert.match(result.error.message, /ETIMEDOUT|did not (?:close|exit)/);
      else assert.equal(groupVisible, false, 'a successful result requires the kernel to confirm group absence');
    } else {
      assert.equal(isProcessAlive(pid), false, 'supervisor returned before its descendant exited');
    }
  } finally {
    // The owned synthetic descendant also has a bounded self-exit, even if the assertion fails.
    rmSync(root, { recursive: true, force: true });
  }
});

for (const mode of ['stop', 'timeout'] as const) {
  test(`Windows ${mode} fails closed when the job owner exits without a settlement receipt`, {
    skip: process.platform !== 'win32' && 'requires native Windows',
    timeout: 90_000,
  }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'babel-job-failure-'))
    const owner = `windows-job-${mode}-failure`
    const controller = new AbortController()
    const spawn = childProcess.spawn
    let ownedPid: number | undefined
    writeFileSync(join(root, 'hold.mjs'), "import fs from 'node:fs'; fs.writeFileSync('pid.txt', String(process.pid)); setTimeout(() => {}, 8000);\n")
    t.mock.method(childProcess, 'spawn', (...args: Parameters<typeof spawn>) => {
      const helper = spawn(...args)
      if (helper.stdin && String(args[0]).toLowerCase().endsWith('powershell.exe')) {
        const input = helper.stdin
        t.mock.method(input, 'end', () => { helper.kill(); return input })
      }
      return helper
    })
    syncBuiltinESMExports()
    try {
      const pending = sandbox.spawnCommandAsync(process.execPath, [join(root, 'hold.mjs')], {
        cwd: root, env: process.env, timeoutMs: mode === 'timeout' ? 6_000 : 15_000,
        signal: controller.signal, processContext: { sessionId: owner },
      })
      const deadline = Date.now() + 70_000
      while (!existsSync(join(root, 'pid.txt'))) {
        if (Date.now() > deadline) throw new Error('Owned fixture process did not start')
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      ownedPid = Number(readFileSync(join(root, 'pid.txt'), 'utf8'))
      assert.ok(isProcessAlive(ownedPid))
      if (mode === 'stop') controller.abort()
      const result = await pending
      assert.equal(mode === 'stop' ? result.aborted : result.timedOut, true)
      assert.notEqual(result.status, 0)
      await assert.rejects(sandbox.awaitPendingProcessTerminations(owner), /did not terminate cleanly/)
    } finally {
      controller.abort()
      try { await sandbox.awaitPendingProcessTerminations(owner); } catch { /* observed by the assertion above */ }
      t.mock.restoreAll()
      syncBuiltinESMExports()
      await removeOwnedFixtureRoot(root, ownedPid)
    }
  })
}

test('failed owned-container cleanup is surfaced as unsettled work', async t => {
  const executor = new sandbox.SafeExecutor(process.cwd());
  const controller = new AbortController();
  const owner = 'container-cleanup-failure-control';
  let launched!: () => void;
  let launchFailed!: (error: Error) => void;
  const launch = new Promise<void>((resolve, reject) => { launched = resolve; launchFailed = reject });
  const spawn = childProcess.spawn;
  let childObserved = false;
  t.mock.method(executor as unknown as { prepareShellExecution: () => unknown }, 'prepareShellExecution', () => ({
    executable: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'],
    cwd: process.cwd(), env: process.env,
    ownedContainerName: 'babel-run-00000000-0000-0000-0000-000000000000',
  }));
  t.mock.method(childProcess, 'spawn', (...args: Parameters<typeof spawn>) => {
    const child = spawn(...args);
    if (!childObserved) {
      childObserved = true;
      child.once('spawn', launched);
      child.once('error', launchFailed);
    }
    return child;
  });
  t.mock.method(childProcess, 'execFile', (...args: unknown[]) => {
    const callback = args.at(-1);
    if (typeof callback === 'function') queueMicrotask(() => callback(new Error('synthetic daemon failure'), '', ''));
    return new childProcess.ChildProcess();
  });
  syncBuiltinESMExports();
  try {
    const pending = executor.shellExecAsync('synthetic', '.', 15000, 'test_run', controller.signal, { sessionId: owner });
    await Promise.race([launch, pending.then(() => { throw new Error('Launch client settled before its spawn event'); })]);
    controller.abort();
    await assert.rejects(pending, /did not terminate cleanly/);
  } finally {
    controller.abort();
    try { await sandbox.awaitPendingProcessTerminations(owner); } catch { /* failure is asserted above */ }
    t.mock.restoreAll(); syncBuiltinESMExports();
  }
});
