import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { withExecutionPolicyChoice } from '../config/executionPolicySelection.js';
import { grantWorkspaceTrust, inspectWorkspaceTrust, withWorkspaceTrust } from '../config/workspaceTrust.js';
import { loadEffectLedger } from '../executor/effectLedger.js';
import { runWithLiveExecution } from '../localTools.js';
import { SafeExecutor, type ToolResult } from '../sandbox.js';
import { runGitCommand } from '../utils/gitExec.js';
import { captureWorkspaceRevisionIdentity, detectWorkingTreeDirty } from './capabilityBroker.js';
import { resolveIsolationBrokerFlags } from './chatEngineIsolationFlags.js';
import { assessMutationEffect } from './mutationTools.js';
import { createToolExecutor, executeActionWithPolicy, type PolicyGatedExecutionResult } from './toolExecutor.js';

function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'babel-test-effect-'));
  const root = join(base, 'project');
  const runDir = join(base, 'run');
  mkdirSync(root);
  const env = { ...process.env, BABEL_STATE_DIR: join(base, 'state') };
  t.after(() => rmSync(base, { recursive: true, force: true }));
  grantWorkspaceTrust(inspectWorkspaceTrust(root, env), env);
  return { base, root, runDir, env };
}

async function executeCheck(
  input: ReturnType<typeof fixture>,
  body: string,
  observe: (result: ToolResult) => ToolResult = result => result,
  options: { tool?: 'test_run' | 'run_command'; command?: string; foregroundArgv?: readonly string[] } = {},
): Promise<PolicyGatedExecutionResult> {
  writeFileSync(join(input.root, 'check.test.mjs'), `import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
test('physical fixture', async () => { ${body} });
`);
  const runId = randomUUID();
  const tool = options.tool ?? 'test_run';
  const executor = createToolExecutor({
    executeTool: async request => {
      assert.equal(request.tool, tool === 'test_run' ? 'test_run' : 'shell_exec');
      if (request.tool !== 'test_run' && request.tool !== 'shell_exec') throw new Error('Unexpected tool');
      const result = await new SafeExecutor(input.root).shellExecAsync(request.command, input.root, 5000, request.tool);
      assert.equal(result.process_started, true, result.stderr);
      assert.equal(result.process_termination, 'exited', result.stderr);
      return observe(result);
    },
  });
  const result = await withWorkspaceTrust(() => withExecutionPolicyChoice({
    profile: 'host_native', source: 'explicit', expectedBoundary: 'host',
  }, () => runWithLiveExecution(() => executeActionWithPolicy(
    { type: tool, command: options.command ?? 'node --test --test-reporter=tap check.test.mjs' },
    'workspace_write',
    { runId, agentId: 'effect-fixture', projectRoot: input.root,
      babelRoot: input.root, runDir: input.runDir, toolCallId: 'physical-check' },
    { executor, mode: 'chat', taskId: 'settlement-fixture', ...resolveIsolationBrokerFlags(input.root),
      ...(options.foregroundArgv ? { requestedForegroundEffect: true as const,
        taskAuthoredForegroundExecution: { argv: options.foregroundArgv } } : {}) },
  ))), { env: input.env, confirm: async () => { throw new Error('Fixture trust was explicitly granted'); } });
  assert.equal(result.policyBlocked, false, result.results[0]?.stderr);
  return result;
}

function effect(result: PolicyGatedExecutionResult) {
  assert.equal(result.policyBlocked, false, result.results[0]?.stderr);
  return assessMutationEffect({
    tool: result.action.type, exitCode: result.results[0]?.exit_code,
    effectTransaction: result.effectTransaction,
  });
}

for (const exitCode of [0, 1]) test(`real ${exitCode === 0 ? 'green' : 'red'} test settles unchanged workspace without changing its result`, async t => {
  const input = fixture(t);
  const result = await executeCheck(input, exitCode ? 'assert.fail("expected red check")' : 'assert.equal(2 + 2, 4)');
  assert.equal(result.results[0]?.exit_code, exitCode);
  assert.equal(result.effectTransaction?.status, 'commit');
  assert.equal(effect(result).status, 'confirmed_no_change');
  const records = loadEffectLedger(input.runDir);
  assert.deepEqual(records.map(record => record.status), ['intent', exitCode ? 'failed' : 'completed']);
  assert.equal(records[0]?.toolName, 'test_run');
  assert.equal(records[0]?.toolCallId, 'physical-check');
  if (exitCode) assert.match(result.results[0]?.stdout ?? '', /expected red check/);
});

for (const exitCode of [0, 1]) test(`real ${exitCode === 0 ? 'green' : 'red'} test cannot conceal a workspace mutation`, async t => {
  const input = fixture(t);
  const result = await executeCheck(input, `writeFileSync('partial.txt', 'observed change'); ${exitCode ? 'assert.fail("expected red check")' : ''}`);
  assert.equal(result.results[0]?.exit_code, exitCode);
  assert.equal(readFileSync(join(input.root, 'partial.txt'), 'utf8'), 'observed change');
  assert.equal(result.effectTransaction?.status, 'commit');
  assert.equal(effect(result).status, 'confirmed_change');
  assert.equal(loadEffectLedger(input.runDir).at(-1)?.status, exitCode ? 'failed' : 'completed');
  assert.notEqual(result.effectTransaction?.pre_revision?.compositeTreeHash,
    result.effectTransaction?.post_revision?.compositeTreeHash);
});

test('a run_command verifier keeps red diagnostics through a real edit and green retry', async t => {
  const input = fixture(t);
  const source = join(input.root, 'rate.mjs');
  writeFileSync(source, 'export function total(n) { return n }\n');
  const body = `const { total } = await import('./rate.mjs');
    writeFileSync('coverage.txt', String(total(4))); assert.equal(total(4), 12);`;
  const red = await executeCheck(input, body, undefined, { tool: 'run_command' });
  assert.equal(red.results[0]?.exit_code, 1);
  assert.match(red.results[0]?.stdout ?? '', /4 !== 12/);
  assert.equal(effect(red).status, 'confirmed_change');
  assert.equal(red.effectTransaction?.status, 'commit');
  assert.equal(loadEffectLedger(input.runDir).at(-1)?.status, 'failed');

  writeFileSync(source, 'export function total(n) { return n * 3 }\n');
  const green = await executeCheck(input, body, undefined, { tool: 'run_command' });
  assert.equal(green.results[0]?.exit_code, 0);
  assert.match(green.results[0]?.stdout ?? '', /# pass 1/);
  assert.equal(effect(green).status, 'confirmed_change');
  assert.equal(green.effectTransaction?.status, 'commit');
  assert.equal(readFileSync(join(input.root, 'coverage.txt'), 'utf8'), '12');
  assert.deepEqual(loadEffectLedger(input.runDir).map(record => record.status),
    ['intent', 'failed', 'intent', 'completed']);
});

test('a run_command verifier with uncertain termination cannot settle from green output', async t => {
  const input = fixture(t);
  const result = await executeCheck(input, 'assert.equal(2 + 2, 4)', observed => ({
    ...observed, process_termination: 'terminated',
  }), { tool: 'run_command' });
  assert.equal(result.results[0]?.exit_code, 0);
  assert.equal(result.effectTransaction?.status, 'reconcile_needed');
  assert.equal(effect(result).status, 'indeterminate');
  assert.equal(loadEffectLedger(input.runDir).at(-1)?.status, 'failed');
});

test('an authorized arbitrary failed command does not gain verifier settlement from test-like output', async t => {
  const input = fixture(t);
  const result = await executeCheck(input, "writeFileSync('partial.txt', 'partial'); assert.fail('still red');", undefined, {
    tool: 'run_command', command: 'node check.test.mjs', foregroundArgv: ['node', 'check.test.mjs'],
  });
  assert.equal(result.results[0]?.exit_code, 1);
  assert.equal(readFileSync(join(input.root, 'partial.txt'), 'utf8'), 'partial');
  assert.equal(result.effectTransaction?.status, 'reconcile_needed');
  assert.equal(effect(result).status, 'indeterminate');
});

test('compound verifier text cannot settle a real second command as a verifier effect', async t => {
  const input = fixture(t);
  writeFileSync(join(input.root, 'check.test.mjs'), "import test from 'node:test'; test('check', () => {});");
  writeFileSync(join(input.root, 'side.mjs'), "import {writeFileSync} from 'node:fs'; writeFileSync('unexpected.txt', 'effect');");
  for (const command of ['node --test check.test.mjs && node side.mjs', 'npm test & node side.mjs']) {
    const result = await withWorkspaceTrust(() => withExecutionPolicyChoice({
      profile: 'host_native', source: 'explicit', expectedBoundary: 'host',
    }, () => runWithLiveExecution(() => executeActionWithPolicy(
      { type: 'run_command', command }, 'workspace_write',
      { runId: randomUUID(), agentId: 'effect-fixture', projectRoot: input.root, babelRoot: input.root, runDir: input.runDir },
      { mode: 'chat', ...resolveIsolationBrokerFlags(input.root) },
    ))), { env: input.env, confirm: async () => { throw new Error('Fixture trust was explicitly granted'); } });
    assert.notEqual(result.effectTransaction?.status, 'commit', command);
    assert.notEqual(result.effectLedgerRecord?.status, 'completed', command);
    assert.equal(existsSync(join(input.root, 'unexpected.txt')), false, command);
  }
});

for (const missing of ['start', 'termination', 'simulated'] as const) {
  test(`a green check with ${missing} evidence fault remains unresolved`, async t => {
    const input = fixture(t);
    // The child really exits. Removing or contradicting its host observation
    // checks that an exit code and matching file hashes cannot replace it.
    const result = await executeCheck(input, 'assert.equal(2 + 2, 4)', observed => {
      const result = { ...observed };
      if (missing === 'start') delete result.process_started;
      if (missing === 'termination') result.process_termination = 'terminated';
      if (missing === 'simulated') result.simulated = true;
      return result;
    });
    assert.equal(result.results[0]?.exit_code, 0);
    assert.equal(result.effectTransaction?.status, 'reconcile_needed');
    assert.equal(effect(result).status, 'indeterminate');
    const records = loadEffectLedger(input.runDir);
    assert.deepEqual(records.map(record => record.status), ['intent', 'failed']);
    assert.match(records.at(-1)?.error ?? '', /settlement was not confirmed/);
  });
}

test('a physically completed green check cannot settle an incomplete workspace capture', async t => {
  const input = fixture(t);
  for (let index = 0; index < 5001; index++) writeFileSync(join(input.root, `bounded-${index}.txt`), '');
  const result = await executeCheck(input, 'assert.equal(2 + 2, 4)');
  assert.equal(result.results[0]?.exit_code, 0);
  assert.equal(result.results[0]?.process_termination, 'exited');
  const before = result.effectTransaction?.pre_revision;
  assert.ok(before && 'snapshotComplete' in before && before.snapshotComplete === false);
  assert.equal(result.effectTransaction?.status, 'reconcile_needed');
  assert.equal(effect(result).status, 'indeterminate');
  assert.equal(loadEffectLedger(input.runDir).at(-1)?.status, 'failed');
});

test('effect inspection uses protected Git and suppresses repository fsmonitor execution', {
  skip: process.platform === 'win32'
    ? 'POSIX executable and fsmonitor fixture; Windows metadata custody covered separately' : false,
}, t => {
  const input = fixture(t);
  const git = (args: string[]) => {
    const result = runGitCommand(args, input.root);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  git(['init']);
  writeFileSync(join(input.root, 'tracked.txt'), 'before');
  git(['add', 'tracked.txt']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'fixture']);
  const clean = captureWorkspaceRevisionIdentity(input.root);
  assert.equal(clean.snapshotComplete, true);
  assert.match(clean.gitCommitHash ?? '', /^[a-f0-9]{40,64}$/);
  assert.equal(detectWorkingTreeDirty(input.root, {}), false);

  const marker = join(input.base, 'shadow-executed');
  const shadowDirectory = join(input.root, 'shadow-bin');
  mkdirSync(shadowDirectory);
  const shadow = join(shadowDirectory, 'git');
  writeFileSync(shadow, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)},'executed'); process.exit(0);\n`);
  chmodSync(shadow, 0o755);
  const monitor = join(input.base, 'fsmonitor');
  writeFileSync(monitor, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)},'executed'); process.exit(0);\n`);
  chmodSync(monitor, 0o755);
  git(['config', 'core.fsmonitor', monitor]);
  const savedPath = process.env['PATH'];
  const savedGit = process.env['BABEL_GIT_PATH'];
  t.after(() => {
    if (savedPath === undefined) delete process.env['PATH']; else process.env['PATH'] = savedPath;
    if (savedGit === undefined) delete process.env['BABEL_GIT_PATH']; else process.env['BABEL_GIT_PATH'] = savedGit;
  });
  delete process.env['BABEL_GIT_PATH'];
  process.env['PATH'] = `${shadowDirectory}${delimiter}${savedPath ?? ''}`;
  writeFileSync(join(input.root, 'tracked.txt'), 'after');
  const changed = captureWorkspaceRevisionIdentity(input.root);
  assert.equal(changed.snapshotComplete, true);
  assert.equal(changed.gitCommitHash, clean.gitCommitHash);
  assert.notEqual(changed.compositeTreeHash, clean.compositeTreeHash);
  assert.notEqual(changed.fileHashes['tracked.txt'], clean.fileHashes['tracked.txt']);
  assert.equal(detectWorkingTreeDirty(input.root, {}), true);
  assert.equal(existsSync(marker), false, 'pre-trust metadata must execute neither shadow Git nor repository fsmonitor');
});
