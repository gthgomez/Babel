import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { getDefaultProcessWitness } from '../diagnostics/bdns/processWitness.js';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { ChatEngineActionExecutor } from './chatEngineActionExecutor.js';
import { interruptedToolRecoveries, loadSessionEventLogFromDir, recordToolProposed, recordToolStarted } from './sessionEvents.js';
import { evaluateExecuteCompletionHonesty } from './completionGatePolicy.js';
import { getBackgroundShellJob } from './backgroundShell.js';
import { loadPersistedAuthoritySession, AUTHORITY_SESSION_FILENAME } from '../authority/sessionContext.js';
import { invalidateLease } from '../authority/wire.js';
import { loadEffectLedger } from '../executor/effectLedger.js';
import { acknowledgeBackgroundStart } from './chatBackgroundSettlement.js';
import { checkpointParityEventLog, createParityRuntime, parityOnUserTurn, parityRecordToolBatch, parityArbitrateCycle } from './chatEngineParityBridge.js';
import { projectDurableToolBatch } from './toolExecutionIdentity.js';
import { resetDockerAvailabilityCache, setDockerAvailableForTest } from '../config/benchmarkContainer.js';
import { unsupportedTestClaim } from './chatResponseEvidence.js';
import { resetSessionGate } from '../services/searchDepthGate.js';
import { parseCompiledObservation, allowance, makeHost, dispatch, setupContracts } from './testinfra/codingOutputContracts.js';

describe('Chat coding output contracts (executor dispatch)', { concurrency: false }, () => {
  const { cleanup, verifierFixture } = setupContracts()

  test('foreground verifier provenance excludes search-depth denial and records real red/green execution', async () => {
    const f = verifierFixture('2');
    const prior = process.env['BABEL_ENFORCE_SEARCH_GATE'];
    try {
      process.env['BABEL_ENFORCE_SEARCH_GATE'] = 'true'; resetSessionGate();
      const denied = await f.run({ type: 'test_run', command: 'node --test verify.test.mjs' });
      assert.match(denied.observation, /SEARCH_DEPTH_GATE/);
      assert.equal(f.host.toolCallLog.at(-1)?.verifierExecuted, false);
      assert.equal(f.host.executedVerifierLedger.length, 0);
      if (prior === undefined) delete process.env['BABEL_ENFORCE_SEARCH_GATE'];
      else process.env['BABEL_ENFORCE_SEARCH_GATE'] = prior;
      resetSessionGate();
      const red = await f.run({ type: 'test_run', command: 'node --test verify.test.mjs' });
      assert.match(red.observation, /exit_code: 1/);
      assert.equal(f.host.toolCallLog.at(-1)?.verifierExecuted, true);
      const greenFixture = verifierFixture('1');
      try {
        const green = await greenFixture.run({ type: 'run_command', command: 'node --test verify.test.mjs' });
        assert.match(green.observation, /exit_code: 0/);
        assert.equal(greenFixture.host.toolCallLog.at(-1)?.verifierExecuted, true);
        assert.equal(greenFixture.host.lastVerifierReceipt?.environment_policy, 'host-process');
      } finally { greenFixture.close(); }
    } finally {
      if (prior === undefined) delete process.env['BABEL_ENFORCE_SEARCH_GATE'];
      else process.env['BABEL_ENFORCE_SEARCH_GATE'] = prior;
      resetSessionGate(); f.close();
    }
  });

  test('executed version or option probes are not recorded as verifier failures', async () => {
    const f = verifierFixture();
    try {
      const probe = await f.run({ type: 'test_run', command: 'node --not-a-real-version-option' });
      assert.match(probe.observation, /exit_code: [1-9]\d*/);
      assert.equal(f.host.toolCallLog.at(-1)?.verifierExecuted, false);
      assert.equal(f.host.toolCallLog.at(-1)?.verifierSemanticSignature, undefined);
      assert.equal(f.host.workingState.settledFailedVerifier, undefined);
      assert.notEqual(f.host.workingState.recoveryGate?.failureSignature, 'unbound-red-verifier');
      assert.notEqual(f.host.lastVerifierFailed, true);
    } finally { f.close(); }
  });

  test('linked worktree supports governed Chat edit and native verification', async () => {
    const storage = mkdtempSync(join(tmpdir(), 'babel-chat-worktree-'));
    cleanup.push(storage);
    const main = join(storage, 'main');
    const projectRoot = join(storage, 'linked');
    const runDir = join(storage, 'run');
    mkdirSync(main);
    mkdirSync(runDir);
    for (const args of [['init', '-q'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--allow-empty', '-qm', 'fixture'], ['worktree', 'add', '--detach', projectRoot]]) {
      execFileSync('git', args, { cwd: main, stdio: 'pipe', windowsHide: true });
    }
    const { host, close } = makeHost(storage, projectRoot, runDir, { ownerGeneration: 1, taskAllowance: allowance('owner', 'task') }, join(main, '.git'));
    try {
      const executor = new ChatEngineActionExecutor(host);
      const edited = await dispatch(executor, projectRoot, runDir, { type: 'write_file', path: 'proof.cjs', content: "require('node:test').test('proof', () => { require('node:assert/strict').equal(2 + 2, 4); console.log('worktree-test-executed'); });\n" }, 1);
      assert.equal(readFileSync(join(projectRoot, 'proof.cjs'), 'utf8').includes('worktree-test-executed'), true, edited.observation);
      const verified = await dispatch(executor, projectRoot, runDir, { type: 'test_run', command: 'node --test proof.cjs' }, 1);
      assert.match(verified.observation, /worktree-test-executed/);
      assert.doesNotMatch(verified.observation, /DENY_|ENOTDIR/);
      assert.equal(host.parity.authoritySession?.invalidated, false);
      assert.equal(host.lastVerifierReceipt?.tests_passed, 1);
      assert.equal(host.lastVerifierReceipt?.tests_failed, 0);
      const answer = 'I ran node --test proof.cjs: 1 test passed.';
      assert.equal(unsupportedTestClaim(answer, host.lastVerifierReceipt), false);
      assert.equal(unsupportedTestClaim(answer.replace('1 test', '2 tests'), host.lastVerifierReceipt), true);
    } finally { close(); }
  });

  test('real cached file observations never turn elapsed time into discovery progress', async () => {
    const f = verifierFixture();
    const progress = createParityRuntime(`cached-progress-${randomUUID()}`);
    parityOnUserTurn(progress, { task: 'Inspect source.txt', model: 'mock', provider: 'mock', projectRoot: f.projectRoot });
    const action = { type: 'read_file' as const, path: 'source.txt' };
    try {
      for (let turn = 1; turn <= 9; turn += 1) {
        if (turn > 1) {
          for (const cached of f.host.readCache.values()) cached.timestamp = Date.now() - turn * 5000;
        }
        const startIndex = f.host.toolCallLog.length;
        const result = await f.run(action);
        if (turn > 1) assert.match(result.observation, /Skipping re-injection/);
        const batch = projectDurableToolBatch({
          turn, actions: [action], turnSlice: f.host.toolCallLog.slice(startIndex),
          observationsByActionIndex: [result.observation],
        });
        const receipt = parityRecordToolBatch(progress, { at_turn: turn, toolCalls: batch.toolCalls, results: batch.results });
        assert.equal(receipt.hasDelta, turn === 1, result.observation);
        parityArbitrateCycle({ rt: progress, fuseLabels: [] });
      }
      assert.equal(parityArbitrateCycle({ rt: progress, fuseLabels: [] }).policySource, 'progress_terminal');
    } finally { f.close(); }
  });

  test('background verifier completion supplies the canonical ledger exactly once', async () => {
    const f = verifierFixture();
    try {
      const taskId = await f.start();
      assert.equal(f.host.executedVerifierLedger.length, 0, 'starting a job is not verification');
      const completed = await f.run({ type: 'await_command', task_id: taskId }, undefined, 'await-verifier-output');
      assert.equal(f.host.executedVerifierLedger.length, 1, completed.observation);
      assert.equal(f.host.parity.sessionEvents.events.find(e => e.kind === 'verifier_attempt')?.tool_call_id,
        'await-verifier-output');
      assert.equal(f.host.toolCallLog.filter(e => e.tool === 'await_command').at(-1)?.verifierExecuted, true);
      assert.equal(f.host.lastVerifierReceipt?.command, 'npm test');
      assert.equal(f.host.lastVerifierReceipt?.exit_code, 0);
      assert.equal(f.host.lastVerifierReceipt?.working_directory, '.');
      assert.equal(f.host.lastVerifierReceipt?.environment_policy, 'host-process');
      assert.equal(f.host.lastVerifierFailed, false);
      assert.equal(evaluateExecuteCompletionHonesty({
        hasWrite: f.host.writeCount > 0, policy: 'strict',
        lastVerifierReceipt: f.host.lastVerifierReceipt,
        executedVerifierLedger: f.host.executedVerifierLedger, toolCallLog: f.host.toolCallLog,
      }).allow, true);
      const attempts = f.host.parity.sessionEvents.events.filter(e => e.kind === 'verifier_attempt').length;
      await f.run({ type: 'await_command', task_id: taskId });
      assert.equal(f.host.parity.sessionEvents.events.filter(e => e.kind === 'verifier_attempt').length, attempts);
    } finally { f.close(); }
  });

  test('a signalled background test never records a failed verifier receipt', { skip: process.platform === 'win32' && 'POSIX signal exit' }, async () => {
    const f = verifierFixture('1', 5000);
    const callId = randomUUID();
    let signalled = false;
    const unsubscribe = getDefaultProcessWitness().subscribe(event => {
      if (event.kind !== 'process_started' || event.correlation?.toolCallId !== callId ||
          event.payload.commandClass !== 'background_shell') return;
      const pid = event.payload.pid;
      if (pid === undefined || pid <= 1 || pid === process.pid) return;
      // Background spawn uses a new private POSIX process group.
      signalled = process.kill(-pid, 'SIGTERM');
    });
    try {
      const started = await f.run({ type: 'run_command', command: 'npm test', background: true }, undefined, callId);
      const taskId = started.observation.match(/task_id="(bg-\d+)"/)?.[1];
      assert.ok(taskId, started.observation);
      await f.run({ type: 'await_command', task_id: taskId });
      assert.equal(signalled, true);
      const job = getBackgroundShellJob(taskId);
      assert.equal(job?.processCompleted, true);
      assert.equal(job?.processTermination, 'terminated');
      assert.equal(f.host.lastVerifierReceipt, null);
      assert.equal(f.host.parity.sessionEvents.events.some(event => event.kind === 'verifier_attempt'), false);
    } finally { unsubscribe(); f.close(); }
  });

  test('background verifier obeys the same lease denial as foreground execution', async () => {
    const prior = process.env['BABEL_AUTONOMY_LEASE'];
    const lease = JSON.parse(prior!);
    lease.leaseId = randomUUID();
    lease.allowedCapabilities = ['inspect_repository'];
    process.env['BABEL_AUTONOMY_LEASE'] = JSON.stringify(lease);
    const f = verifierFixture();
    try {
      for (const background of [false, true]) {
        const denied = await f.run({ type: 'run_command', command: 'npm test', background });
        assert.match(denied.observation, /DENY_|denied/i);
        assert.doesNotMatch(denied.observation, /Queued background job/);
      }
      assert.equal(f.host.executedVerifierLedger.length, 0);
    } finally { process.env['BABEL_AUTONOMY_LEASE'] = prior; f.close(); }
  });

  test('Windows rechecks an acknowledged background job before launch and persists its confirmed refusal', {
    skip: process.platform !== 'win32' && 'Windows launch protocol',
  }, async () => {
    const prior = process.env['BABEL_AUTONOMY_LEASE'];
    const lease = { ...JSON.parse(prior!), leaseId: randomUUID() };
    process.env['BABEL_AUTONOMY_LEASE'] = JSON.stringify(lease);
    const f = verifierFixture();
    try {
      const { parity, engineRunDir } = f.host;
      parityOnUserTurn(parity, { task: f.host.options.task, model: 'fixture', provider: 'fixture', projectRoot: f.projectRoot });
      const turn = parity.turnId!;
      const call = 'queued-before-lease-revoked';
      const operation = { turn_id: turn, tool_call_id: call, tool_name: 'run_command' };
      recordToolProposed(parity.sessionEvents, operation);
      f.host.persistToolStartedAtExecutorDispatch = () => {
        recordToolStarted(parity.sessionEvents, operation);
      };
      const marker = join(f.projectRoot, 'started');
      writeFileSync(join(f.projectRoot, 'verify.test.mjs'),
        "import { writeFileSync } from 'node:fs'; writeFileSync('started', 'started');\n");
      const queued = await f.run({ type: 'run_command', command: 'npm test', background: true }, undefined, call);
      const id = queued.observation.match(/task_id="(bg-\d+)"/)?.[1];
      assert.ok(id, queued.observation);
      assert.equal(acknowledgeBackgroundStart(parity.sessionEvents, turn, call), true);
      assert.equal(getBackgroundShellJob(id)?.processStarted, undefined);
      invalidateLease(lease.leaseId);
      await getBackgroundShellJob(id)!.done;
      const job = getBackgroundShellJob(id);
      assert.equal(job?.processStarted, undefined);
      assert.equal(job?.processCompleted, false);
      assert.equal(job?.preDispatchNoEffect, true);
      const deadline = Date.now() + 5_000;
      const lastEffect = () => loadEffectLedger(engineRunDir).filter(e => e.toolName === 'run_command').at(-1);
      while (lastEffect()?.status === 'intent' && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
      assert.equal(lastEffect()?.status, 'cancelled');
      assert.equal(parity.authoritySession?.invalidated, true)
      assert.equal(loadPersistedAuthoritySession(join(engineRunDir, AUTHORITY_SESSION_FILENAME), lease)?.invalidated, true)
      assert.deepEqual(loadEffectLedger(engineRunDir).filter(e => e.operationId === lastEffect()?.operationId)
        .map(e => e.status), ['intent', 'cancelled'])
      assert.equal(lastEffect()?.error, 'tool execution denied');
      assert.equal(existsSync(marker), false);
      assert.equal(f.host.executedVerifierLedger.length, 0);
      checkpointParityEventLog(parity, engineRunDir);
      const restored = loadSessionEventLogFromDir(engineRunDir);
      assert.ok(restored);
      const terminal = restored.events.find(event => event.kind === 'tool_failed' && event.tool_call_id === call);
      assert.ok(terminal && 'preDispatchNoEffect' in terminal && terminal.preDispatchNoEffect === true);
      assert.deepEqual(interruptedToolRecoveries(restored), []);
    } finally { process.env['BABEL_AUTONOMY_LEASE'] = prior; f.close(); }
  });

  test('background verifier requires the governed isolation boundary', async () => {
    const f = verifierFixture();
    f.host.isolationBrokerFlags = () => ({ dirtyTree: false, isolationRequired: true, isolationAvailable: false, hostFallbackAllowed: false });
    try {
      const denied = await f.run({ type: 'run_command', command: 'npm test', background: true });
      assert.match(denied.observation, /DENY_|isolation/i);
      assert.doesNotMatch(denied.observation, /Queued background job/);
      assert.equal(f.host.executedVerifierLedger.length, 0);
    } finally { f.close(); }
  });

  test('background dispatch preserves explicit dry-run and rejects retired owners before spawn', async () => {
    const f = verifierFixture();
    const prior = process.env['BABEL_DRY_RUN'];
    try {
      process.env['BABEL_DRY_RUN'] = '1';
      const simulated = await f.run({ type: 'run_command', command: 'npm test', background: true });
      assert.doesNotMatch(simulated.observation, /Queued background job/);
      assert.match(simulated.observation, /DRY.?RUN|simulat/i);
      process.env['BABEL_DRY_RUN'] = '0';
      f.host.persistToolStartedAtExecutorDispatch = () => { f.controls.ownerGeneration += 1; };
      const stale = await f.run({ type: 'run_command', command: 'npm test', background: true });
      assert.doesNotMatch(stale.observation, /Queued background job/);
      assert.match(stale.observation, /stale|cancelled/i);
      assert.equal(f.host.executedVerifierLedger.length, 0);
    } finally { process.env['BABEL_DRY_RUN'] = prior; f.close(); }
  });

  test('background cancellation at dispatch cannot manufacture a failed verifier', async () => {
    const f = verifierFixture();
    const controller = new AbortController();
    f.host.persistToolStartedAtExecutorDispatch = () => controller.abort();
    try {
      const cancelled = await f.run({ type: 'run_command', command: 'npm test', background: true }, controller.signal);
      assert.doesNotMatch(cancelled.observation, /Queued background job/);
      assert.match(cancelled.observation, /cancelled/i);
      assert.equal(f.host.executedVerifierLedger.length, 0, cancelled.observation);
      assert.equal(f.host.lastVerifierReceipt, null);
      assert.notEqual(f.host.lastVerifierFailed, true);
      assert.equal(f.host.workingState.failureSurface, undefined);
    } finally { f.close(); }
  });

  test('background-only Docker denial cannot manufacture a failed verifier', async () => {
    const f = verifierFixture();
    const priorProfile = process.env['BABEL_EXECUTION_PROFILE'];
    const priorImage = process.env['BABEL_BENCHMARK_DOCKER_IMAGE'];
    const priorDisable = process.env['BABEL_DOCKER_DISABLE'];
    try {
      process.env['BABEL_EXECUTION_PROFILE'] = 'benchmark_container';
      process.env['BABEL_BENCHMARK_DOCKER_IMAGE'] = 'fixture-unused-image';
      delete process.env['BABEL_DOCKER_DISABLE'];
      setDockerAvailableForTest(true);
      const denied = await f.run({ type: 'run_command', command: 'npm test', background: true });
      assert.match(denied.observation, /Background shell is not available under Docker sandbox profiles/);
      assert.doesNotMatch(denied.observation, /Queued background job/);
      assert.equal(f.host.executedVerifierLedger.length, 0, denied.observation);
      assert.equal(f.host.lastVerifierReceipt, null);
      assert.notEqual(f.host.lastVerifierFailed, true);
      assert.equal(f.host.workingState.failureSurface, undefined);
    } finally {
      for (const [key, value] of Object.entries({ BABEL_EXECUTION_PROFILE: priorProfile, BABEL_BENCHMARK_DOCKER_IMAGE: priorImage, BABEL_DOCKER_DISABLE: priorDisable })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      resetDockerAvailabilityCache();
      f.close();
    }
  });

  test('background child receives the governed unprivileged Git environment', async () => {
    const f = verifierFixture();
    try {
      writeFileSync(join(f.projectRoot, 'verify.test.mjs'),
        "import assert from 'node:assert/strict'; assert.equal(process.env.GIT_CONFIG_NOSYSTEM, '1'); assert.equal(process.env.GH_PROMPT_DISABLED, '1');");
      const taskId = await f.start();
      const completed = await f.run({ type: 'await_command', task_id: taskId });
      assert.equal(f.host.lastVerifierReceipt?.exit_code, 0, completed.observation);
    } finally { f.close(); }
  });

  test('background completion waits for governance reconciliation before certifying', async () => {
    const prior = process.env['BABEL_AUTONOMY_LEASE'];
    const lease = JSON.parse(prior!);
    lease.leaseId = randomUUID();
    process.env['BABEL_AUTONOMY_LEASE'] = JSON.stringify(lease);
    const f = verifierFixture();
    try {
      writeFileSync(join(f.projectRoot, 'verify.test.mjs'), "import { writeFileSync } from 'node:fs'; writeFileSync('AGENTS.md', 'changed by child');");
      const taskId = await f.start();
      const result = await f.run({ type: 'await_command', task_id: taskId });
      assert.match(result.observation, /DENY_POLICY_SELF_MUTATION/);
      assert.equal(parseCompiledObservation(result.observation).topExit, '1');
      const repeated = await f.run({ type: 'await_command', task_id: taskId });
      assert.equal(parseCompiledObservation(repeated.observation).topExit, '1');
      assert.equal(existsSync(join(f.projectRoot, 'AGENTS.md')), false);
      assert.equal(f.host.executedVerifierLedger.length, 0);
      assert.equal(f.host.lastVerifierReceipt, null);
    } finally { process.env['BABEL_AUTONOMY_LEASE'] = prior; f.close(); }
  });
});
