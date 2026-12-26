/**
 * backgroundShell.ts — Chat-session background shell jobs.
 *
 * Long-running commands can be started with run_command(background=true) and
 * later collected via await_command(task_id). This prevents wall-clock stalls
 * where a single blocking shellExec holds the agent loop for minutes.
 *
 * Security: callers must validate commands (allowlist / operators), plan mode,
 * execution profile, and cwd-within-project before startBackgroundShell.
 * This module applies getSafeEnv(), output caps, hard job timeout, and lifecycle.
 *
 * Argv uses the shared quote-aware parser: quoted whitespace and empty arguments
 * are preserved. No shell expansion or shell operators are supported.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve as pathResolve } from 'node:path';

import { terminateChildTree } from '../sandbox.js';
import { waitForProcessGroupExit } from '../processTree.js';
import type { ShellExecutionBackend } from '../sandbox.js';
import { buildWindowsCommandShellArgs, parseCommandArgv } from '../utils/commandArgv.js';
import { childEnvForSandbox } from '../authority/unprivilegedChildEnv.js';
import { classifyResolvedCommand, commandControlledRoots, hostWindowsSystem32Directory, isCanonicalWindowsSystemShell, isResolvedCommandCurrent, resolveCommandExecutable, type ResolvedCommandExecutable } from '../authority/commandResolver.js';
import { getDefaultProcessWitness, type ProcessWitness } from '../diagnostics/bdns/processWitness.js';
import { assertWorkspaceExecutionTrust } from '../config/workspaceTrust.js'
import { spawnOwnedWindowsCommand, type OwnedWindowsCommand } from '../windowsProcessSettlement.js'

/** Cap retained on the job record (same ballpark as SafeExecutor maxBuffer). */
const MAX_OUTPUT_BYTES = 5 * 1024 * 1024;
/** Max chars of stdout/stderr injected into LLM observations (context budget). */
export const OBSERVATION_OUTPUT_CAP_CHARS = 32_000;
const DEFAULT_AWAIT_TIMEOUT_MS = 120_000;
/** Hard wall-clock kill for background children when caller omits timeoutMs. */
export const DEFAULT_BACKGROUND_JOB_TIMEOUT_MS = 600_000;
const MAX_CONCURRENT_JOBS = 8;
const trustedBackgroundExecutionBackend = new WeakMap<Promise<void>, ShellExecutionBackend>();

/** Return backend provenance only for a background job whose host spawn event was observed. */
export function getTrustedBackgroundExecutionBackend(job: BackgroundShellJob): ShellExecutionBackend | undefined {
  return trustedBackgroundExecutionBackend.get(job.done);
}

export type BackgroundShellStatus = 'running' | 'completed' | 'failed' | 'killed';

export interface BackgroundShellJob {
  /** Set only by the owned child spawn event. */
  processStarted?: boolean;
  /** The supervisor settled without being released to run the command. */
  preDispatchNoEffect?: true;
  /** Set only when host evidence proves no owned process-tree work can continue. */
  processCompleted?: boolean;
  /** Raw owned command exit, separate from the job's policy or recovery status. */
  processExitCode?: number;
  processTermination?: 'cancelled' | 'timed_out' | 'terminated';
  id: string;
  command: string;
  cwd: string;
  startedAt: number;
  status: BackgroundShellStatus;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error?: string;
  /** When true, job survives turn cancellation (killAllBackgroundShells skips it). */
  detached?: boolean;
  /** Engine/session that owns this job — scopes turn-cancel and registry clears. */
  ownerId?: string;
  /** Resolves when the process exits (or is killed). */
  done: Promise<void>;
}

export interface StartBackgroundShellInput {
  command: string;
  /** Must already be validated to sit within project root by the caller. */
  cwd: string;
  /** Hard wall-clock kill for the child (default DEFAULT_BACKGROUND_JOB_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Detached jobs survive turn cancellation (default false). */
  detached?: boolean;
  /** Owning engine/session id — lets killAllBackgroundShells target one engine. */
  ownerId?: string;
  /** Canonical tool-call id for BDNS process correlation. */
  toolCallId?: string;
  /** Optional explicit BDNS process witness; defaults to Babel's bounded witness. */
  processWitness?: ProcessWitness;
  /** Trusted project boundary supplied by the session owner. */
  projectRoot?: string;
  /** Preflight resolution from the policy boundary, reused for the pinned spawn. */
  resolvedExecutable?: ResolvedCommandExecutable;
  /** The caller still owns the dispatch when a delayed host launch is released. */
  authorizeLaunch?: () => boolean;
}

export interface AwaitBackgroundShellResult {
  id: string;
  command: string;
  status: BackgroundShellStatus;
  exit_code: number | null;
  stdout: string;
  stderr: string;
  timed_out: boolean;
  elapsed_ms: number;
}

type InternalJob = BackgroundShellJob & {
  child?: ChildProcessWithoutNullStreams;
  windowsCommand?: OwnedWindowsCommand;
  physicalClosed?: boolean;
  treeTerminationUnknown?: boolean;
  projectRootKey?: string;
};

let nextId = 1;
const jobs = new Map<string, InternalJob>();

function appendCapped(current: string, chunk: string, label: 'stdout' | 'stderr'): string {
  if (Buffer.byteLength(current, 'utf8') >= MAX_OUTPUT_BYTES) {
    // Already at/over cap — drop further chunks (avoid re-allocating 5MB each time).
    return current;
  }
  const next = current + chunk;
  if (Buffer.byteLength(next, 'utf8') <= MAX_OUTPUT_BYTES) return next;
  return (
    Buffer.from(next, 'utf8').subarray(0, MAX_OUTPUT_BYTES).toString('utf8') +
    `\n[background_shell] ${label} truncated — exceeded ${MAX_OUTPUT_BYTES / (1024 * 1024)} MB cap.`
  );
}

/** Truncate text for model observations (not for job storage). Keeps head and tail so
 * late failures past the cap stay visible instead of a green-looking prefix. */
export function capObservationText(
  text: string,
  maxChars: number = OBSERVATION_OUTPUT_CAP_CHARS,
): string {
  if (text.length <= maxChars) return text;
  const marker = (omitted: number): string =>
    `\n[truncated — ${omitted} chars omitted from observation; full output retained on job record]\n`;
  if (maxChars <= 0) return '';
  if (maxChars <= marker(text.length).length) return text.slice(-maxChars);
  const budget = maxChars - marker(text.length).length;
  const headChars = Math.ceil(budget / 2);
  const tailChars = budget - headChars;
  const omitted = text.length - budget;
  return text.slice(0, headChars) + marker(omitted) + (tailChars > 0 ? text.slice(-tailChars) : '');
}

function activeCount(): number {
  let n = 0;
  for (const job of jobs.values()) {
    if (job.status === 'running') n++;
  }
  return n;
}

function stopJobProcess(job: InternalJob): boolean {
  if (job.windowsCommand) {
    job.windowsCommand.requestStop();
    return true;
  }
  if (!job.child) return false;
  try {
    return terminateChildTree(job.child).treeKillAccepted;
  } catch {
    return false;
  }
}

function physicalProjectKey(root: string): string | null {
  try {
    const resolved = realpathSync(root);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  } catch { return null; }
}

function overlapsProject(a: string, b: string): boolean {
  const within = (parent: string, child: string) => {
    const path = relative(parent, child);
    return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`));
  };
  return within(a, b) || within(b, a);
}

/** Killed status alone does not prove closure; overlapping projects share the fence. */
export function hasUnsettledBackgroundShells(ownerId?: string, projectRoot?: string | null): boolean {
  const projectKey = projectRoot ? physicalProjectKey(projectRoot) : null;
  return [...jobs.values()].some(job => {
    if (job.physicalClosed === true && job.treeTerminationUnknown !== true) return false;
    if (ownerId && job.ownerId === ownerId) return true;
    // Only detached jobs outlive their owning turn; other sessions in the same
    // project are not blocked by a job that cancellation will settle.
    if (job.detached !== true) return false;
    if (!projectRoot) return false;
    if (!projectKey || !job.projectRootKey) return true;
    return overlapsProject(projectKey, job.projectRootKey);
  });
}

/**
 * Start a command without blocking the agent loop. Returns immediately with a
 * task id the model can later pass to await_command.
 */
export function startBackgroundShell(input: StartBackgroundShellInput): BackgroundShellJob {
  if (activeCount() >= MAX_CONCURRENT_JOBS) {
    throw new Error(
      `Too many background shell jobs (max ${MAX_CONCURRENT_JOBS}). Await or kill existing jobs first.`,
    );
  }

  const command = input.command.trim();
  if (!command) throw new Error('background shell command must be non-empty');

  // Caller is responsible for project-root safety; still normalize to absolute.
  const cwd = pathResolve(input.cwd);
  const id = `bg-${nextId++}`;
  const isWin = process.platform === 'win32';
  // Use the sandbox argv parser so quoted whitespace and empty args match the
  // foreground shell contract; shell operators remain rejected by admission.
  const argv = parseCommandArgv(command, process.platform);
  const rawCmd = argv[0] ?? '';
  const childEnvironment = childEnvForSandbox();
  const resolvedExecutable = input.resolvedExecutable ?? resolveCommandExecutable(rawCmd, {
    cwd,
    env: childEnvironment,
    platform: process.platform,
    controlledRoots: commandControlledRoots(input.projectRoot, process.env['BABEL_SHADOW_ROOT']),
  });
  if (!resolvedExecutable) {
    throw new Error(`background shell denied: executable identity is unresolved (${rawCmd})`);
  }
  const identityPolicy = classifyResolvedCommand(resolvedExecutable, argv.slice(1),
    { ...(input.projectRoot ? { repoRoot: input.projectRoot } : {}), invokedBase: rawCmd });
  if (identityPolicy.reason === 'indirect_executable_dispatch') {
    throw new Error('background shell denied: indirect executable dispatch cannot be pinned');
  }
  let spawnCmd = resolvedExecutable.path;
  let spawnArgs = argv.slice(1);
  let commandShell: ResolvedCommandExecutable | undefined;
  if (isWin) {
    const hostSystem32 = hostWindowsSystem32Directory();
    const expectedShell = hostSystem32 ? pathResolve(hostSystem32, 'cmd.exe') : undefined;
    const resolvedShell = expectedShell ? resolveCommandExecutable(expectedShell, {
      cwd,
      env: childEnvironment,
      platform: process.platform,
      controlledRoots: commandControlledRoots(input.projectRoot, process.env['BABEL_SHADOW_ROOT']),
    }) : null;
    if (!resolvedShell?.trusted || !hostSystem32 || !isCanonicalWindowsSystemShell(resolvedShell.path, hostSystem32)) {
      throw new Error('background shell denied: trusted Windows command shell could not be resolved');
    }
    commandShell = resolvedShell;
    spawnCmd = commandShell.path;
    spawnArgs = buildWindowsCommandShellArgs([resolvedExecutable.path, ...argv.slice(1)]);
  }

  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const detached = input.detached === true;
  const projectRootKey = input.projectRoot ? physicalProjectKey(input.projectRoot) : null;

  const job: InternalJob = {
    id,
    command,
    cwd,
    startedAt: Date.now(),
    status: 'running',
    exitCode: null,
    stdout: '',
    stderr: '',
    detached,
    ...(input.ownerId !== undefined ? { ownerId: input.ownerId } : {}),
    ...(projectRootKey ? { projectRootKey } : {}),
    done,
  };

  const timeoutMs =
    input.timeoutMs !== undefined && input.timeoutMs > 0
      ? input.timeoutMs
      : DEFAULT_BACKGROUND_JOB_TIMEOUT_MS;
  const processWitness = input.processWitness ?? getDefaultProcessWitness();
  const sessionId = input.ownerId ?? process.env['BABEL_SESSION_ID'];
  const processInput = {
    executable: spawnCmd,
    args: spawnArgs,
    cwd,
    toolName: 'background_shell',
    timeoutMs,
    ...(sessionId ? { sessionId } : {}),
    ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
  };
  const processExecutionId = processWitness.requested(processInput);

  let child: ChildProcessWithoutNullStreams;
  let windowsCommand: OwnedWindowsCommand | undefined;
  let processStarted = false;
  let processExitRecorded = false;
  try {
    assertWorkspaceExecutionTrust(input.projectRoot ?? cwd)
    const executableCurrent = () => isResolvedCommandCurrent(resolvedExecutable) &&
      (commandShell === undefined || isResolvedCommandCurrent(commandShell));
    if (!executableCurrent()) {
      throw new Error('background shell denied: executable identity changed before spawn');
    }
    if (isWin) {
      const physicalCwd = realpathSync(cwd);
      windowsCommand = spawnOwnedWindowsCommand(spawnCmd, spawnArgs, {
        cwd,
        env: childEnvironment,
        validateExecutable: executableCurrent,
        release: launch => {
          assertWorkspaceExecutionTrust(input.projectRoot ?? cwd);
          if (input.authorizeLaunch?.() === false || job.status !== 'running' || realpathSync(cwd) !== physicalCwd) return;
          return launch();
        },
      }, spawn);
      child = windowsCommand.child;
    } else {
      child = spawn(spawnCmd, spawnArgs, {
        cwd,
        env: childEnvironment,
        windowsHide: true,
        // Own a process group so terminateChildTree can signal its descendants.
        detached: true,
      });
    }
  } catch (err) {
    processWitness.failedToStart(processInput, processExecutionId, err);
    job.status = 'failed';
    job.error = err instanceof Error ? err.message : String(err);
    job.exitCode = 1;
    job.physicalClosed = true;
    resolveDone();
    jobs.set(id, job);
    return job;
  }

  job.child = child;
  if (windowsCommand) job.windowsCommand = windowsCommand;
  jobs.set(id, job);

  let killTimer: NodeJS.Timeout | undefined;

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    job.stdout = appendCapped(job.stdout, chunk, 'stdout');
  });
  child.stderr.on('data', (chunk: string) => {
    job.stderr = appendCapped(job.stderr, chunk, 'stderr');
  });

  const recordStart = (pid: number | undefined): void => {
    processStarted = true;
    job.processStarted = true;
    trustedBackgroundExecutionBackend.set(job.done, 'host-process');
    processWitness.started(processInput, processExecutionId, pid);
    // The Windows supervisor already bounds its own startup. The command's
    // runtime allowance begins when the owned command can do work.
    killTimer = setTimeout(() => {
      if (job.status !== 'running') return;
      if (!stopJobProcess(job)) job.treeTerminationUnknown = true;
      job.status = 'killed';
      job.processTermination = 'timed_out';
      job.error = `Background shell timed out after ${timeoutMs}ms`;
      job.exitCode = job.exitCode ?? 1;
      processWitness.timeout(processInput, processExecutionId);
      processWitness.killed(processInput, processExecutionId);
    }, timeoutMs);
    killTimer.unref();
  };
  if (windowsCommand) windowsCommand.onStarted(recordStart);
  else child.once('spawn', () => recordStart(child.pid));

  child.on('error', (err) => {
    clearTimeout(killTimer);
    if (job.status === 'running') {
      job.status = 'failed';
      job.error = err.message;
      job.exitCode = 1;
    }
    // A failed signal can emit 'error' while the Windows helper is still
    // alive. Only its close handler can settle the job from physical receipts.
    if (windowsCommand) {
      windowsCommand.requestStop()
      return
    }
    if (!processExitRecorded) {
      processExitRecorded = true;
      if (!processStarted) processWitness.failedToStart(processInput, processExecutionId, err);
      else processWitness.exited(processInput, processExecutionId, {
        exitCode: job.exitCode,
        stdoutBytes: Buffer.byteLength(job.stdout, 'utf8'),
        stderrBytes: Buffer.byteLength(job.stderr, 'utf8'),
        error: err.message,
      });
    }
    if (!processStarted) job.physicalClosed = true;
    resolveDone();
  });

  child.on('close', (code, signal) => {
    clearTimeout(killTimer);
    void (async () => {
      // Read after asynchronous settlement checks too: a timeout or explicit
      // cancellation may arrive while this close handler is waiting for the
      // process group to settle.
      const cancellationRecorded = () => job.status === 'killed';
      const commandExitCode = windowsCommand ? windowsCommand.readExit(code) : code;
      let descendantsSettled = !windowsCommand || commandExitCode !== null;
      let hadLingeringDescendants = false;
      // POSIX jobs run in a private process group. The direct child closing
      // does not prove that an unref'ed grandchild has stopped; allow a brief
      // natural drain, then terminate any remaining group members and wait for
      // a complete host observation before releasing await_command. Use the
      // same leader-only reaping grace as the foreground supervisor; a real
      // descendant is reported immediately so it can be terminated before any
      // delayed work.
      if (process.platform !== 'win32' && child.pid !== undefined) {
        descendantsSettled = await waitForProcessGroupExit(child.pid, 1_500, { leaderOnlyGraceMs: 800 });
        if (!descendantsSettled) {
          hadLingeringDescendants = true;
          terminateChildTree(child);
          descendantsSettled = await waitForProcessGroupExit(child.pid, 5_000);
        }
        // A previous timeout/cancellation may have failed to signal a group
        // that exited before this close handler ran. A complete POSIX group
        // observation supersedes that earlier uncertainty.
        if (descendantsSettled) job.treeTerminationUnknown = false;
      } else if (windowsCommand) {
        // The supervisor only publishes a settled receipt after its job empties.
        job.treeTerminationUnknown = !descendantsSettled;
        if (windowsCommand.confirmedNotStarted()) job.preDispatchNoEffect = true;
        if (!processStarted) job.error ??= windowsCommand.launchError()?.message ?? 'Background process did not start';
      }
      job.physicalClosed = descendantsSettled;
      // On Windows the supervisor can exit successfully even if the owned command failed.
      if (processStarted && commandExitCode !== null) job.processExitCode = commandExitCode;
      if (!job.processTermination && (signal || hadLingeringDescendants)) job.processTermination = 'terminated';
      if (job.status === 'running') {
        const ok = processStarted && commandExitCode === 0 && descendantsSettled && !hadLingeringDescendants;
        job.status = ok ? 'completed' : 'failed';
        job.exitCode = ok ? 0 : commandExitCode || 1;
      } else if (job.exitCode === null) {
        job.exitCode = commandExitCode ?? 1;
      }
      if (hadLingeringDescendants && descendantsSettled) {
        if (!cancellationRecorded()) {
          job.status = 'failed';
          job.exitCode = 1;
        }
        const cleanupError = 'Background descendants remained after the direct child exited and were terminated';
        if (!job.error?.includes(cleanupError)) {
          job.error = job.error ? `${job.error}; ${cleanupError}` : cleanupError;
        }
      }
      if (!descendantsSettled) {
        // Keep an already recorded timeout/cancellation cause. `killed` says
        // the owned command was cancelled; processCompleted and the owner
        // fence separately remain false until tree settlement is confirmed.
        // A natural close with unknown descendants is still a failed result.
        if (!cancellationRecorded()) {
          job.status = 'failed';
          job.exitCode = 1;
        }
        const settlementError = 'Background process-tree termination could not be confirmed';
        if (!job.error?.includes(settlementError)) {
          job.error = job.error ? `${job.error}; ${settlementError}` : settlementError;
        }
      }
      if (!processExitRecorded) {
        processExitRecorded = true;
        if (!processStarted) processWitness.failedToStart(processInput, processExecutionId, new Error(job.error ?? 'Background process did not start'));
        else processWitness.exited(processInput, processExecutionId, {
          exitCode: job.exitCode,
          stdoutBytes: Buffer.byteLength(job.stdout, 'utf8'),
          stderrBytes: Buffer.byteLength(job.stderr, 'utf8'),
          stdoutTruncated: job.stdout.includes('[background_shell] stdout truncated'),
          stderrTruncated: job.stderr.includes('[background_shell] stderr truncated'),
        });
      }
      resolveDone();
    })();
  });

  return job;
}

/**
 * Wait for a background job to finish (or until timeoutMs).
 * Does not kill the job on await timeout — returns timed_out=true so the model
 * can decide whether to keep waiting or call kill_background_shell / re-await.
 */
/** True when an await request names a live/local background job. */
export function hasBackgroundShellJob(taskId: string): boolean {
  return jobs.has(taskId);
}

export async function awaitBackgroundShell(
  taskId: string,
  timeoutMs: number = DEFAULT_AWAIT_TIMEOUT_MS,
): Promise<AwaitBackgroundShellResult> {
  const job = jobs.get(taskId);
  if (!job) {
    return {
      id: taskId,
      command: '',
      status: 'failed',
      exit_code: null,
      stdout: '',
      stderr: `Unknown background task_id: ${taskId}`,
      timed_out: false,
      elapsed_ms: 0,
    };
  }

  const started = Date.now();
  let timedOut = false;

  await Promise.race([
    job.done,
    new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        timedOut = job.status === 'running';
        resolve();
      }, Math.max(1, timeoutMs));
      if (typeof t.unref === 'function') t.unref();
    }),
  ]);

  return {
    id: job.id,
    command: job.command,
    status: job.status,
    exit_code: job.exitCode,
    stdout: job.stdout,
    stderr: job.stderr + (job.error ? `\n${job.error}` : ''),
    timed_out: timedOut,
    elapsed_ms: Date.now() - started,
  };
}

/**
 * Tree-kill running background jobs. By default skips detached jobs
 * (they survive turn cancellation). When ownerId is provided, only that
 * engine's jobs are killed — sibling engines in the same process are
 * untouched. Job status flips synchronously; the actual tree kill is
 * deferred to setImmediate so cancel paths (abortTurn) never block on
 * Windows taskkill. Returns ids that were killed.
 */
export function killAllBackgroundShells(options?: {
  includeDetached?: boolean;
  ownerId?: string;
}): { killed: string[] } {
  const includeDetached = options?.includeDetached ?? false;
  const ownerId = options?.ownerId;
  const killed: string[] = [];
  for (const job of jobs.values()) {
    if (job.status !== 'running') continue;
    if (job.detached && !includeDetached) continue;
    if (ownerId !== undefined && job.ownerId !== ownerId) continue;
    job.status = 'killed';
    job.processTermination = 'cancelled';
    job.error = job.error ?? 'Killed by turn cancellation';
    job.exitCode = job.exitCode ?? 1;
    setImmediate(() => { if (!stopJobProcess(job)) job.treeTerminationUnknown = true; });
    killed.push(job.id);
  }
  return { killed };
}

/** Best-effort kill of a running background job. */
export function killBackgroundShell(taskId: string): AwaitBackgroundShellResult {
  const job = jobs.get(taskId);
  if (!job) {
    return {
      id: taskId,
      command: '',
      status: 'failed',
      exit_code: null,
      stdout: '',
      stderr: `Unknown background task_id: ${taskId}`,
      timed_out: false,
      elapsed_ms: 0,
    };
  }

  if (job.status === 'running') {
    if (!stopJobProcess(job)) job.treeTerminationUnknown = true;
    job.status = 'killed';
    job.processTermination = 'cancelled';
    job.error = job.error ?? 'Killed by killBackgroundShell';
    job.exitCode = job.exitCode ?? 1;
  }

  return {
    id: job.id,
    command: job.command,
    status: job.status,
    exit_code: job.exitCode,
    stdout: job.stdout,
    stderr: job.stderr + (job.error ? `\n${job.error}` : ''),
    timed_out: false,
    elapsed_ms: Date.now() - job.startedAt,
  };
}

export function getBackgroundShellJob(taskId: string): BackgroundShellJob | undefined {
  const job = jobs.get(taskId);
  if (!job) return undefined;
  const { child: _child, windowsCommand: _windowsCommand, physicalClosed, treeTerminationUnknown, projectRootKey: _projectRootKey, ...publicJob } = job;
  return {
    ...publicJob,
    processCompleted: job.processStarted === true && physicalClosed === true && treeTerminationUnknown !== true,
  };
}

/**
 * Kill running jobs and clear registry entries.
 * With ownerId: only that engine's jobs are killed and removed (task ids are
 * NOT reset — sibling engines may still hold live ids). Without ownerId:
 * full process-wide clear and id reset (session teardown / tests only).
 */
export function clearBackgroundShellRegistry(ownerId?: string): void {
  for (const [id, job] of jobs.entries()) {
    if (ownerId !== undefined && job.ownerId !== ownerId) continue;
    if (job.status === 'running') {
      stopJobProcess(job);
      job.status = 'killed';
      job.error = job.error ?? 'Cleared with background shell registry';
      job.exitCode = job.exitCode ?? 1;
    }
    if (ownerId !== undefined) jobs.delete(id);
  }
  if (ownerId === undefined) {
    jobs.clear();
    nextId = 1;
  }
}

/** Test helper alias — clears registry between unit tests. */
export function resetBackgroundShellRegistryForTests(): void {
  clearBackgroundShellRegistry();
}
