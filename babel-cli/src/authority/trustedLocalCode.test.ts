import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createApprovalSession } from '../agent/approvalRequests.js';
import { runWithExecutionContext, type ExecutionContext } from '../agent/executionContext.js';
import { resolveIsolationBrokerFlags } from '../agent/chatEngineIsolationFlags.js';
import { createToolExecutor, executeActionWithPolicy, type PolicyGatedExecutionResult } from '../agent/toolExecutor.js';
import { defaultLeaseForAutonomyClass } from '../config/autonomyPolicy.js';
import { withExecutionPolicyChoice } from '../config/executionPolicySelection.js';
import {
  captureWorkspaceExecutionGrant, grantWorkspaceTrust, inspectWorkspaceTrust,
  hasWorkspaceExecutionGrant, isWorkspaceExecutionGrantCurrent, revokeWorkspaceTrust,
  withWorkspaceExecutionGrant, withWorkspaceTrust,
  type WorkspaceExecutionOwner,
} from '../config/workspaceTrust.js';
import { createExecutorKernel } from '../executor/kernel.js';
import { runWithLiveExecution, type ToolCallRequest } from '../localTools.js';
import { scopeExecutorKernel } from '../pipeline/executorToolDispatch.js';
import { SafeExecutor, type ToolResult } from '../sandbox.js';
import { decodeCommand } from './commandDecoder.js';
import type { AutonomyLease } from './lease.js';
import { establishAuthoritySession } from './sessionContext.js';
import { decideWithLease } from './wire.js';

const quote = (value: string): string => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const markerCode = "require('node:fs').writeFileSync('started.txt', 'real child')";
const inlineCommand = `node -e ${quote(markerCode)}`;

function fixture(t: TestContext, trusted = true) {
  const base = mkdtempSync(join(tmpdir(), 'babel-local-code-'));
  const root = join(base, 'project');
  const runDir = join(base, 'run');
  mkdirSync(root);
  mkdirSync(runDir);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const env = { ...process.env, BABEL_STATE_DIR: join(base, 'state') };
  if (trusted) grantWorkspaceTrust(inspectWorkspaceTrust(root, env), env);
  let current = true;
  const owner: WorkspaceExecutionOwner = { taskId: randomUUID(), root, isCurrent: () => current };
  const execution: ExecutionContext = {
    threadId: randomUUID(), turnId: randomUUID(), root,
    executionScope: { kind: 'project', projectRoot: root },
    indexWritePolicy: 'allow', approvalSession: createApprovalSession(randomUUID()),
  };
  const calls: ToolCallRequest[] = [];
  const observed: ToolResult[] = [];
  return { base, root, runDir, env, owner, execution, calls, observed,
    retire: () => { current = false; } };
}

async function execute(
  f: ReturnType<typeof fixture>, command = inlineCommand,
  options: {
    lease?: AutonomyLease | null;
    task?: WorkspaceExecutionOwner | null;
    preset?: 'workspace_write' | 'read_only';
    mode?: 'chat' | 'plan' | 'deep';
    profile?: 'host_native' | 'dev_local';
    omitPolicyScope?: boolean;
    omitTrustScope?: boolean;
    confirm?: () => Promise<boolean>;
    beforeExecutor?: () => void;
    beforeSpawn?: () => void | Promise<void>;
    dispatchCommand?: string;
  } = {},
): Promise<PolicyGatedExecutionResult> {
  const authority = establishAuthoritySession({ repoRoot: f.root, lease: options.lease ?? null });
  const executor = createToolExecutor({ executeTool: async request => {
    f.calls.push(request);
    assert.ok(request.tool === 'shell_exec' || request.tool === 'test_run');
    await options.beforeSpawn?.();
    const result = await new SafeExecutor(f.root).shellExecAsync(options.dispatchCommand ?? request.command, f.root, 5000, request.tool);
    f.observed.push(result);
    return result;
  } });
  const task = options.task === undefined ? f.owner : options.task;
  const run = () => runWithExecutionContext(f.execution, () => runWithLiveExecution(() => executeActionWithPolicy(
    { type: 'run_command', command }, options.preset ?? 'workspace_write',
    { agentId: 'trusted-local-code', runId: f.execution.threadId, turnId: f.execution.turnId!,
      projectRoot: f.root, babelRoot: f.root, runDir: f.runDir },
    { executor, authoritySession: authority, mode: options.mode ?? 'chat',
      ...(task ? { localCodeTask: task } : {}),
      ...(options.beforeExecutor ? { onBeforeExecutorExecute: options.beforeExecutor } : {}),
      ...resolveIsolationBrokerFlags(f.root) },
  )));
  const policy = () => options.omitPolicyScope ? run() : withExecutionPolicyChoice({
    profile: options.profile ?? 'host_native', source: 'explicit', expectedBoundary: 'host',
  }, run);
  return options.omitTrustScope ? policy() : withWorkspaceTrust(policy, { env: f.env,
    confirm: options.confirm ?? (async () => { throw new Error('Unexpected trust prompt'); }) });
}

function assertNotStarted(f: ReturnType<typeof fixture>, result: PolicyGatedExecutionResult): void {
  assert.equal(result.policyBlocked, true, result.results[0]?.stderr);
  assert.equal(result.preDispatchNoEffect, true, result.results[0]?.stderr);
  assert.ok(f.observed.every(row => row.process_started !== true));
  assert.equal(existsSync(join(f.root, 'started.txt')), false);
}

test('trusted Host task may choose inline local code without an autonomy lease', async t => {
  const f = fixture(t);
  assert.equal(decodeCommand(inlineCommand).capability, 'run_arbitrary_code');
  const result = await execute(f);
  assert.equal(result.policyBlocked, false, result.results[0]?.stderr);
  assert.equal(result.effectTransaction?.status, 'commit');
  assert.equal(f.observed.length, 1);
  assert.equal(f.observed[0]?.process_started, true);
  assert.equal(f.observed[0]?.process_termination, 'exited');
  assert.equal(f.observed[0]?.exit_code, 0);
  assert.equal(readFileSync(join(f.root, 'started.txt'), 'utf8'), 'real child');
});

test('trusted Host task may choose a project script and independently read back its bounded artifact edit', async t => {
  const f = fixture(t);
  const artifact = { cells: { B2: 81, C2: '=B2*2' }, format: '0.00', otherSheet: { note: 'preserve me' } };
  writeFileSync(join(f.root, 'sheet.json'), JSON.stringify(artifact));
  writeFileSync(join(f.root, 'unrelated.txt'), 'user work, unchanged');
  writeFileSync(join(f.root, 'update.cjs'), "const fs=require('node:fs');const p='sheet.json';const w=JSON.parse(fs.readFileSync(p));w.cells.B2=87;fs.writeFileSync(p,JSON.stringify(w));");
  const result = await execute(f, 'node update.cjs');
  assert.equal(result.policyBlocked, false, result.results[0]?.stderr);
  assert.equal(f.observed[0]?.process_started, true);
  assert.equal(f.observed[0]?.process_termination, 'exited');
  assert.equal(f.observed[0]?.exit_code, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(f.root, 'sheet.json'), 'utf8')), {
    ...artifact, cells: { ...artifact.cells, B2: 87 },
  });
  assert.equal(readFileSync(join(f.root, 'unrelated.txt'), 'utf8'), 'user work, unchanged');
});

test('trust is requested once for the physical workspace and a headless refusal never dispatches', async t => {
  const f = fixture(t, false);
  let prompts = 0;
  const first = await execute(f, inlineCommand, { confirm: async () => { prompts += 1; return true; } });
  assert.equal(first.policyBlocked, false, first.results[0]?.stderr);
  const second = await execute(f);
  assert.equal(second.policyBlocked, false, second.results[0]?.stderr);
  assert.equal(prompts, 1);
  const untrusted = fixture(t, false);
  assertNotStarted(untrusted, await execute(untrusted, inlineCommand, { confirm: async () => false }));
  assert.equal(untrusted.calls.length, 0);
});

test('profile, trust record or structural grant objects alone cannot grant local code', async t => {
  for (const options of [{ omitTrustScope: true }, { omitPolicyScope: true }, { task: null }] as const) {
    const f = fixture(t);
    const result = await execute(f, inlineCommand, options);
    assertNotStarted(f, result);
    assert.equal(f.calls.length, 0);
  }
  const f = fixture(t);
  await withWorkspaceTrust(async () => {
    const forged = { taskId: f.owner.taskId, root: f.root, trustRevision: inspectWorkspaceTrust(f.root, f.env).revision! };
    assert.equal(isWorkspaceExecutionGrantCurrent(forged, f.root), false);
    assert.equal(decideWithLease({ type: 'run_command', command: inlineCommand }, 'workspace_write', {
      lease: null, cwd: f.root, hostFallbackAllowed: true, localCodeGrant: forged,
    }).reasonCode, 'DENY_MISSING_AUTHORITY');
  }, { env: f.env });
});

test('explicit restrictive lease, Plan, read-only and restricted child ceilings remain ceilings', async t => {
  for (const restriction of ['lease', 'plan', 'read_only', 'child', 'dev_local'] as const) {
    const f = fixture(t);
    if (restriction === 'child') f.execution = { ...f.execution, approvalSession: createApprovalSession('read-child', ['other']) };
    const result = await execute(f, inlineCommand, {
      ...(restriction === 'lease' ? { lease: defaultLeaseForAutonomyClass('A', { repository: f.root }) } : {}),
      ...(restriction === 'plan' ? { mode: 'plan' as const } : {}),
      ...(restriction === 'read_only' ? { preset: 'read_only' as const } : {}),
      ...(restriction === 'dev_local' ? { profile: 'dev_local' as const } : {}),
    });
    assertNotStarted(f, result);
    assert.equal(f.calls.length, 0, restriction);
  }
});

test('changed task or different task root cannot inherit a trusted Host grant', async t => {
  const retired = fixture(t);
  retired.retire();
  assertNotStarted(retired, await execute(retired));
  const f = fixture(t);
  const other = fixture(t);
  assertNotStarted(f, await execute(f, inlineCommand, { task: other.owner }));
  assert.equal(f.calls.length, 0);
});

test('revocation after admission is observed before the executor starts', async t => {
  const f = fixture(t);
  const result = await execute(f, inlineCommand, { beforeExecutor: () => revokeWorkspaceTrust(f.root, f.env) });
  assertNotStarted(f, result);
  assert.equal(f.calls.length, 0);
});

test('actual spawn rechecks revocation, replacement physical root and retired task after async preparation', async t => {
  for (const change of ['trust', 'root', 'owner'] as const) {
    const f = fixture(t);
    const result = await execute(f, inlineCommand, { beforeSpawn: async () => {
      await Promise.resolve();
      if (change === 'trust') revokeWorkspaceTrust(f.root, f.env);
      if (change === 'owner') f.retire();
      if (change === 'root') {
        renameSync(f.root, join(f.base, 'original-project'));
        mkdirSync(f.root);
      }
    } });
    assertNotStarted(f, result);
    assert.equal(f.calls.length, 1, 'runtime handler admitted, real process still blocked');
    assert.equal(f.observed.length, 1);
    assert.equal(existsSync(join(f.base, 'original-project', 'started.txt')), false);
  }
});

test('trusted code grant cannot cross invocation scopes or grant consequential command semantics', async t => {
  const f = fixture(t);
  const grant = await withWorkspaceTrust(() => captureWorkspaceExecutionGrant(f.owner, inlineCommand), { env: f.env });
  assert.ok(grant);
  await withWorkspaceTrust(async () => {
    assert.equal(isWorkspaceExecutionGrantCurrent(grant, f.root), false);
  }, { env: f.env });
  for (const command of [
    `node -e ${quote(`/* gh pr merge 88 */ ${markerCode}`)}`,
    `node -e ${quote(`/* terraform apply */ ${markerCode}`)}`,
    `node -e ${quote(`/* git push origin main */ ${markerCode}`)}`,
    'gh auth token',
  ]) {
    const isolated = fixture(t);
    const result = await execute(isolated, command);
    assertNotStarted(isolated, result);
    assert.equal(isolated.calls.length, 0, command);
  }
});

for (const settlement of ['sync success', 'async success', 'sync throw', 'async rejection'] as const) {
  test('trusted code grant retires inherited callbacks after ' + settlement, async t => {
    const f = fixture(t);
    const command = `node -e ${quote("require('node:fs').appendFileSync('started.txt', 'x')")}`;
    await withWorkspaceTrust(() => withExecutionPolicyChoice(
      { profile: 'host_native', source: 'explicit', expectedBoundary: 'host' },
      () => runWithLiveExecution(async () => {
        const positive = await captureWorkspaceExecutionGrant(f.owner, command);
        assert.ok(positive);
        const first = await withWorkspaceExecutionGrant(positive, async () => {
          await Promise.resolve();
          assert.equal(hasWorkspaceExecutionGrant(f.root, command), true,
            'normal awaited preparation must retain its current grant');
          return new SafeExecutor(f.root).shellExecAsync(command, f.root, 5000, 'shell_exec');
        });
        assert.equal(first.exit_code, 0, first.stderr);
        assert.equal(first.process_started, true);
        assert.equal(first.process_termination, 'exited');
        assert.equal(readFileSync(join(f.root, 'started.txt'), 'utf8'), 'x');
        assert.equal(isWorkspaceExecutionGrantCurrent(positive, f.root, command), false);

        const grant = await captureWorkspaceExecutionGrant(f.owner, command);
        assert.ok(grant);
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        let late!: Promise<{ current: boolean; started: boolean; detail: string }>;
        const scheduleDetached = (): void => {
          late = (async () => {
            await gate;
            const current = hasWorkspaceExecutionGrant(f.root, command);
            try {
              const result = await new SafeExecutor(f.root).shellExecAsync(command, f.root, 5000, 'shell_exec');
              return { current, started: result.process_started === true, detail: result.stderr };
            } catch (error) {
              return { current, started: false, detail: String(error) };
            }
          })();
        };
        let thrown: unknown;
        try {
          const value = await withWorkspaceExecutionGrant(grant, () => {
            scheduleDetached();
            if (settlement === 'sync throw') throw new Error('synchronous callback failure');
            if (settlement === 'async rejection') return Promise.reject(new Error('asynchronous callback failure'));
            return settlement === 'async success' ? Promise.resolve(7) : 7;
          });
          assert.equal(value, 7);
        } catch (error) { thrown = error; }
        assert.equal(thrown instanceof Error, settlement === 'sync throw' || settlement === 'async rejection');
        assert.equal(isWorkspaceExecutionGrantCurrent(grant, f.root, command), false);
        assert.throws(() => withWorkspaceExecutionGrant(grant, () => undefined), /WORKSPACE_EXECUTION_CHANGED/,
          'a settled invocation cannot reuse its grant');
        release();
        const observed = await late;
        assert.equal(observed.current, false);
        assert.equal(observed.started, false, observed.detail);
        assert.equal(readFileSync(join(f.root, 'started.txt'), 'utf8'), 'x',
          'the detached duplicate must not start after its invocation settles');
      }),
    ), { env: f.env, confirm: async () => { throw new Error('Unexpected trust request'); } });
  });
}

test('literal argv grant rejects real chaining, redirects, malformed quotes and a changed dispatched command', async t => {
  for (const command of [
    `${inlineCommand} && node other.cjs`, `${inlineCommand}; node other.cjs`,
    `${inlineCommand} > redirected.txt`, 'node -e "unterminated',
    `${inlineCommand}\nnode other.cjs`,
  ]) {
    const f = fixture(t);
    const result = await execute(f, command);
    assertNotStarted(f, result);
    assert.equal(f.calls.length, 0, command);
    assert.equal(existsSync(join(f.root, 'redirected.txt')), false);
  }
  const f = fixture(t);
  writeFileSync(join(f.root, 'retarget.cjs'), markerCode);
  assertNotStarted(f, await execute(f, inlineCommand, { dispatchCommand: 'node retarget.cjs' }));
  assert.equal(f.calls.length, 1, 'the handler cannot substitute a different argv after admission');
});

test('Deep admitted task uses the same Host grant and a Plan file scope still rejects shell execution', async t => {
  const f = fixture(t);
  const kernel = createExecutorKernel('deep', undefined, f.owner);
  const result = await withWorkspaceTrust(() => withExecutionPolicyChoice({ profile: 'host_native', source: 'explicit' },
    () => runWithLiveExecution(() => kernel.tools.execute({ tool: 'shell_exec', command: inlineCommand }, {
      agentId: 'deep-task', runId: f.execution.threadId, runDir: f.runDir, babelRoot: f.root,
    }))), { env: f.env });
  assert.equal(result.exit_code, 0, result.stderr);
  assert.equal(result.process_started, true);
  assert.equal(result.process_termination, 'exited');
  assert.equal(readFileSync(join(f.root, 'started.txt'), 'utf8'), 'real child');
  const constrained = fixture(t);
  const scoped = scopeExecutorKernel(createExecutorKernel('deep', undefined, constrained.owner), {
    projectRoot: constrained.root, allowedPaths: ['permitted.txt'],
  });
  const blocked = await scoped.tools.execute({ tool: 'shell_exec', command: inlineCommand }, {
    agentId: 'scoped-deep-task', runId: constrained.execution.threadId, babelRoot: constrained.root,
  });
  assert.match(blocked.stderr, /PLAN_HANDOFF_GUARD/);
  assert.equal(existsSync(join(constrained.root, 'started.txt')), false);
});
