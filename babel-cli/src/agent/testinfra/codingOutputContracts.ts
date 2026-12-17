import { chatVerifierOwner } from '../chatVerifierContext.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before } from 'node:test';
import { ChatEngineActionExecutor } from '../chatEngineActionExecutor.js';
import type { ChatEngineActionExecutorHost, ChatCallbacks, ChatTaskAllowanceSnapshot } from '../chatEngineContracts.js';
import type { ChatToolAction } from '../chatToolDefinitions.js';
import { createWorkingState } from '../codingLoop/workingState.js';
import { recordMutationBatch } from '../sessionEvents.js';
import { killAllBackgroundShells, getBackgroundShellJob } from '../backgroundShell.js';
import type { ToolContext } from '../../localTools.js';
import { establishAuthoritySession, AUTHORITY_SESSION_FILENAME } from '../../authority/sessionContext.js';
import { loadLeaseFromEnv } from '../../authority/lease.js';
import { createParityRuntime } from '../chatEngineParityBridge.js';
import { resolveLiveSessionAuthority } from '../liveSessionBridge.js';
import { openAdmissionStore, type AdmissionStore } from '../../runtime/admission.js';
import { ProgressController } from '../progressController.js';

// A Windows queue acknowledgement precedes the supervisor's physical launch.
export async function waitForBackgroundStart(taskId: string): Promise<void> {
  const deadline = Date.now() + 65_000;
  while (!getBackgroundShellJob(taskId)?.processStarted) {
    assert.equal(getBackgroundShellJob(taskId)?.status, 'running', 'background launch failed');
    assert.ok(Date.now() < deadline, 'background launch did not complete');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

export function shellArg(value: string): string {
  if (process.platform === 'win32') return `"${value.replaceAll('"', '\\"')}"`;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function writeNodeFixture(root: string, name: string, source: string): string {
  const path = join(root, name);
  writeFileSync(path, source, 'utf8');
  return path;
}

export function artifactEnrollmentCount(runDir: string): number {
  const root = join(runDir, 'tool-output-artifacts');
  if (!existsSync(root)) return 0;
  return readdirSync(root).filter((name) => name.endsWith('.json')).length;
}

/** Parsed top-level compiled observation fields (authoritative model contract). */
export function parseCompiledObservation(observation: string): { topExit: string | undefined; summary: string | undefined } {
  const lines = observation.split('\n');
  return {
    topExit: lines.find((line) => line.startsWith('exit_code: '))?.slice('exit_code: '.length),
    summary: lines.find((line) => line.startsWith('summary: '))?.slice('summary: '.length),
  };
}

export function allowance(
  taskOwnerId: string,
  acceptedTaskId: string,
): ChatTaskAllowanceSnapshot {
  return {
    schemaVersion: 2,
    taskOwnerId,
    acceptedTaskId,
    accountingEpoch: 'contract-test',
    grant: {
      grantId: 'grant',
      provenance: 'fixture',
      costCap: { kind: 'unlimited' },
      wallCapMs: 120_000,
      turnCap: 20,
    },
    consumed: { costUsd: 0, activeWallMs: 0, turns: 0 },
    repair: {
      criticRepairCostCapUsd: null,
      postWriteRepairWallCapMs: null,
      postWriteRepairRestrict: false,
    },
    accountedChargeIds: [],
    activeExecution: true,
    taskCostBaselineUsd: 0,
  };
}

export type HostControls = {
  ownerGeneration: number;
  taskAllowance: ChatTaskAllowanceSnapshot | null;
};

export function makeHost(
  authorizedRoot: string,
  projectRoot: string,
  runDir: string,
  controls: HostControls,
  trustedGitCommonDir?: string,
): { host: ChatEngineActionExecutorHost; close: () => void } {
  const engineRunId = `contract-${randomUUID()}`;
  writeFileSync(join(projectRoot, '.gitignore'), 'node_modules\n');
  const parity = createParityRuntime(engineRunId);
  const opened = openAdmissionStore({ authorizedRoot, runDir });
  if (!opened.ok) throw new Error(`admission store unavailable: ${opened.reasonCode}`);
  parity.admissionStore = opened.store;
  parity.liveAuthority = resolveLiveSessionAuthority({
    mode: 'chat',
    projectRoot,
    task: 'coding output contract fixture',
  });
  parity.authoritySession = establishAuthoritySession({
    repoRoot: projectRoot,
    ...(trustedGitCommonDir ? { trustedGitCommonDir } : {}),
    lease: loadLeaseFromEnv(),
    persistPath: join(runDir, AUTHORITY_SESSION_FILENAME),
  });
  const progressController = new ProgressController();
  const host = {
    _lastPhase: null,
    _turnIndex: 0,
    _streamNativeToolCallIds: [],
    activeSubmissionGeneration: controls.ownerGeneration,
    dedupeHitCount: 0,
    engineRunDir: runDir,
    engineRunId,
    executionProfile: 'chat',
    hardPlanMode: false,
    requireTodoBeforeMutate: false,
    isolationBrokerFlags: () => ({ hostFallbackAllowed: true }),
    readContextEpoch: 0,
    recoveryStatePersistenceUnavailable: false,
    taskClass: 'general_swe',
    todos: new Map(),
    toolCallLog: [],
    fullReadCounts: new Map(),
    readCache: new Map(),
    readCacheKey: (filePath: string) => filePath,
    options: { projectRoot, task: 'coding output contract fixture' },
    parity,
    policyEventLog: { record: () => {}, events: [] } as never,
    progressController,
    workingState: createWorkingState('coding output contract fixture'),
    writeCount: 0,
    consecutiveReadOnlyTools: 0,
    lastVerifierReceipt: null,
    executedVerifierLedger: [],
    platformUnusableVerifiers: new Set(),
    patchRecoveryPath: null,
    verifierReceiptCache: new Map(),
    get taskAllowance() {
      return controls.taskAllowance;
    },
    beginRecoveryLocalizationInspection: () => true,
    checkVerifierTamper: () => null,
    recordVerifierCustodyViolation: () => {},
    consumeFailureBudget: () => true,
    currentVerifierOwner: () => chatVerifierOwner({ projectRoot, sessionId: parity.sessionEvents.session_id,
      taskId: parity.liveAuthority!.taskContract.task_id, contractHash: parity.liveAuthority!.taskContract.contract_hash }),
    currentRecoveryBinding: () => null,
    finishRecoveryLocalizationInspection: () => {},
    getFrozenForegroundAmendments: () => [],
    getForegroundBinding: () => undefined,
    getForegroundRestrictionProse: () => [],
    captureForegroundEffectFence: () => undefined,
    recoveredTaskMutationPaths: () => [],
    getResolvedRequiredVerifiers: () => [],
    getTurnRuntimeSnapshot: () => null,
    getLiveSession: () => ({
      tools: { completed_idempotency_keys: [] },
      authorized_observation_ids: [],
      verifier: { attempts: 0 },
    }),
    hashContent: (content: string) => content,
    hashFilePath: async (filePath: string) =>
      createHash('sha256')
        .update(readFileSync(join(projectRoot, filePath)))
        .digest('hex'),
    isSubmissionCurrent: (generation: number) =>
      generation === controls.ownerGeneration,
    recoveredOperationDispatchAuthorization: () => ({ allowed: true }),
    noteToolForReadThrash: () => {},
    persistRecoveryWorkingState: () => {},
    persistToolStartedAtExecutorDispatch: () => {},
    settleStaleActionResult: (tool: string, target: string, index: number, reason: string) => ({
      index,
      observation: `stale ${tool} ${target}: ${reason}`,
    }),
    runPostEditStaticCheck: async () => null,
    invalidateRepositoryContext: () => {},
  } as unknown as ChatEngineActionExecutorHost;
  return {
    host,
    close: () => {
      (opened.store as AdmissionStore).close();
    },
  };
}

function toolContext(projectRoot: string, runDir: string): ToolContext {
  return {
    agentId: 'contract-test',
    runId: 'contract-test',
    runDir,
    babelRoot: projectRoot,
    projectRoot,
  };
}

function trackCallbacks(): ChatCallbacks & {
  completes: Array<{ detail?: string; error?: string; exitCode?: number }>;
} {
  const completes: Array<{ detail?: string; error?: string; exitCode?: number }> = [];
  return {
    completes,
    onToolStart: () => 1,
    onToolComplete: (id, detail, error, exitCode) => {
      const entry: { detail?: string; error?: string; exitCode?: number } = {};
      if (detail !== undefined) entry.detail = detail;
      if (error !== undefined) entry.error = error;
      if (exitCode !== undefined) entry.exitCode = exitCode;
      completes.push(entry);
    },
  };
}

export async function dispatch(
  executor: ChatEngineActionExecutor,
  projectRoot: string,
  runDir: string,
  action: ChatToolAction,
  ownerGeneration: number,
  idempotencyKey: string = randomUUID(),
  signal?: AbortSignal,
): Promise<{ observation: string; callbacks: ReturnType<typeof trackCallbacks> }> {
  const callbacks = trackCallbacks();
  const result = await executor.executeOneAction(
    action,
    { ...toolContext(projectRoot, runDir), ...(signal ? { signal } : {}) },
    callbacks,
    { index: 0, ownerGeneration, idempotencyKey },
  );
  return { observation: result.observation, callbacks };
}

// Each entrypoint gets an isolated environment and cleanup list. The Windows
// runner enforces its timeout on the entire test file, including helper startup.
export function setupContracts() {
  const cleanup: string[] = [];
  const envBackup: Record<string, string | undefined> = {};

  before(() => {
    for (const key of [
      'BABEL_EXECUTION_PROFILE',
      'BABEL_BENCHMARK_AUTO_APPROVE',
      'BABEL_BENCHMARK_MODE',
      'BABEL_ALLOW_HOST_FALLBACK',
      'BABEL_DRY_RUN',
      'BABEL_DRY_RUN_SOURCE',
      'BABEL_PROJECT_ROOT',
      'BABEL_AUTONOMY_LEASE',
    ]) {
      envBackup[key] = process.env[key];
    }
    process.env['BABEL_EXECUTION_PROFILE'] = 'dev_local';
    process.env['BABEL_BENCHMARK_AUTO_APPROVE'] = '1';
    process.env['BABEL_BENCHMARK_MODE'] = '1';
    process.env['BABEL_ALLOW_HOST_FALLBACK'] = '1';
    process.env['BABEL_DRY_RUN'] = '0';
    process.env['BABEL_DRY_RUN_SOURCE'] = 'session';
    process.env['BABEL_AUTONOMY_LEASE'] = JSON.stringify({
      version: 2,
      leaseId: 'coding-output-contract-lease',
      scope: { repository: 'contract-fixture', objective: 'coding output contract tests' },
      allowedCapabilities: [
        'run_arbitrary_code',
        'run_local_command',
        'run_tests',
        'edit_task_files',
        'inspect_repository',
        'search_repository',
      ],
    });
  });

  after(() => {
    killAllBackgroundShells({ includeDetached: true });
    for (const [key, value] of Object.entries(envBackup)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const dir of cleanup) rmSync(dir, { recursive: true, force: true });
  });

  function verifierFixture(expected = '1', delayMs = 0, extraFiles = 0) {
    const storage = mkdtempSync(join(tmpdir(), 'babel-background-verifier-'));
    cleanup.push(storage);
    const projectRoot = join(storage, 'project');
    const runDir = join(storage, 'run');
    mkdirSync(projectRoot);
    mkdirSync(runDir);
    const controls: HostControls = { ownerGeneration: 1, taskAllowance: allowance('owner', 'task') };
    writeFileSync(join(projectRoot, 'package.json'), JSON.stringify({ scripts: { test: 'node --test verify.test.mjs' } }));
    writeFileSync(join(projectRoot, '.gitignore'), 'node_modules\n');
    writeFileSync(join(projectRoot, 'source.txt'), '0');
    for (let i = 0; i < extraFiles; i += 1) writeFileSync(join(projectRoot, `input-${i}.txt`), 'fixture input');
    writeFileSync(join(projectRoot, 'verify.test.mjs'),
      `import { test } from 'node:test'; import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs';\n` +
      `test('source value', async () => { await new Promise(r => setTimeout(r, ${delayMs})); assert.equal(readFileSync('source.txt', 'utf8'), ${JSON.stringify(expected)}); });`);
    // Disposable fixture only; every native failure throws immediately.
    for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture']]) {
      execFileSync('git', args, { cwd: projectRoot, stdio: 'pipe', windowsHide: true });
    }
    const { host, close } = makeHost(storage, projectRoot, runDir, controls);
    writeFileSync(join(projectRoot, 'source.txt'), '1');
    host.writeCount = 1;
    host.workingState.lastMutation = { path: 'source.txt', at: Date.now() };
    recordMutationBatch(host.parity.sessionEvents, '0', { paths: ['source.txt'] });
    const executor = new ChatEngineActionExecutor(host);
    const run = (action: ChatToolAction, signal?: AbortSignal, callId: string = randomUUID()) =>
      dispatch(executor, projectRoot, runDir, action, controls.ownerGeneration, callId, signal);
    const start = async (detached = false, signal?: AbortSignal) => {
      const result = await run({ type: 'run_command', command: 'npm test', background: true, detached }, signal);
      const taskId = result.observation.match(/task_id="(bg-\d+)"/)?.[1];
      assert.ok(taskId, result.observation);
      return taskId;
    };
    return { host, close, controls, projectRoot, run, start };
  }

  return { cleanup, verifierFixture }
}
