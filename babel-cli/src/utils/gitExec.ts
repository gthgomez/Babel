import { terminateChildTree } from '../processTree.js';
import { isUtf8 } from 'node:buffer';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { hardenGitHostEnvironment } from '../authority/unprivilegedChildEnv.js';
import { resolveHostGit, assertHostGitCurrent } from '../authority/hostGit.mjs';

const FIXTURE_GIT_CONFIG_OVERRIDES = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.attributesFile=/dev/null',
  '-c', 'core.autocrlf=false',
  '-c', 'commit.gpgsign=false',
] as const;

export interface GitCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface GitCommandBytesResult {
  status: number | null;
  stdout: Buffer;
  stderr: Buffer;
}

export function getGitCommand(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env['BABEL_GIT_PATH']?.trim();
  if (configured) {
    return configured;
  }

  if (process.platform !== 'win32') {
    return 'git';
  }

  for (const root of [
    env['ProgramFiles'],
    env['ProgramFiles(x86)'],
    env['LOCALAPPDATA'] ? join(env['LOCALAPPDATA'], 'Programs') : undefined,
    'C:\\Program Files',
  ]) {
    if (!root) {
      continue;
    }
    const candidate = join(root, 'Git', 'cmd', 'git.exe');
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return 'git';
}

export function buildGitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const next = { ...env };
  for (const name of Object.keys(next)) {
    if (/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_PARAMETERS)$/i.test(name)) delete next[name];
  }
  const pathValue = next['PATH'] ?? next['Path'];
  if (pathValue) {
    next['PATH'] = pathValue;
    next['Path'] = pathValue;
  }
  return hardenGitHostEnvironment({ ...next, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' });
}

/** Metadata never invokes repository fsmonitor, pagers, diff drivers or textconv. */
function safeGitArgs(args: string[]): string[] {
  const command = args[0];
  const body = command === 'diff' || command === 'show' || command === 'log'
    ? [command, '--no-ext-diff', '--no-textconv', ...args.slice(1)] : args;
  return ['--no-pager', '-c', 'core.fsmonitor=false', ...body];
}

export function runGitCommand(
  args: string[],
  cwd: string,
  options: {
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
  } = {},
): GitCommandResult {
  const result = runGitCommandBytes(args, cwd, options);
  return {
    status: result.status,
    stdout: result.stdout.toString('utf8'),
    stderr: result.stderr.toString('utf8'),
  };
}

/** Preserve raw Git pathname bytes for callers that must validate UTF-8 identity. */
export function runGitCommandBytes(
  args: string[],
  cwd: string,
  options: {
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    maxBuffer?: number;
  } = {},
): GitCommandBytesResult {
  const env = buildGitEnv(options.env);
  let executable;
  try { executable = resolveHostGit(cwd, env); assertHostGitCurrent(executable); }
  catch (error) { return { status: null, stdout: Buffer.alloc(0), stderr: Buffer.from(String(error instanceof Error ? error.message : error)) }; }
  const result = spawnSync(executable.path, safeGitArgs(args), {
    cwd,
    env,
    timeout: options.timeoutMs ?? 15_000,
    ...(options.maxBuffer !== undefined ? { maxBuffer: options.maxBuffer } : {}),
    windowsHide: true,
  });
  return {
    // A spawn error (including maxBuffer overflow) means the process result is incomplete.
    status: result.error ? null : result.status,
    stdout: result.stdout ?? Buffer.alloc(0),
    stderr: result.stderr?.length ? result.stderr : result.error
      ? Buffer.from(`Git process error: ${(result.error as NodeJS.ErrnoException).code ?? 'UNKNOWN'}`)
      : Buffer.alloc(0),
  };
}

/**
 * Async version of runGitCommand. Uses non-blocking spawn so multiple calls
 * can be run in parallel without blocking the event loop.
 */
export function runGitCommandAsync(
  args: string[],
  cwd: string,
  options: {
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<GitCommandResult> {
  return new Promise((resolve) => {
    const env = buildGitEnv(options.env);
    let executable;
    try { executable = resolveHostGit(cwd, env); assertHostGitCurrent(executable); }
    catch (error) { resolve({ status: null, stdout: '', stderr: String(error instanceof Error ? error.message : error) }); return; }
    const proc = spawn(executable.path, safeGitArgs(args), {
      cwd,
      env,
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    const timeout = options.timeoutMs ?? 15_000;

    proc.stdout?.on('data', (data: Buffer) => {
      stdout += data.toString();
    });
    proc.stderr?.on('data', (data: Buffer) => {
      stderr += data.toString();
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // Git for Windows normally starts through cmd/git.exe. Killing just
      // that launcher lets its child outlive the inspection deadline.
      if (proc.exitCode === null && proc.signalCode === null) {
        if (process.platform === 'win32') terminateChildTree(proc);
        else proc.kill();
      }
    }, timeout);

    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        status: timedOut ? null : code,
        stdout: timedOut ? '' : stdout,
        stderr: timedOut ? `Timeout after ${timeout}ms` : stderr,
      });
    });

    proc.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        status: null,
        stdout: '',
        stderr: err.message,
      });
    });
  });
}

function decodeFixtureGitStdout(output: Buffer): string | null {
  return isUtf8(output) ? output.toString('utf8') : null;
}

/** Isolated env for disposable fixture roots only; not used by runGitCommandBytes. */
export function benchmarkGitObserveEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    PATH: base['PATH'],
    SystemRoot: base['SystemRoot'],
    TEMP: base['TEMP'],
    TMP: base['TMP'],
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  };
}

function spawnFixtureGit(
  root: string,
  args: string[],
  options: { timeoutMs?: number; maxBuffer?: number; encoding: 'utf8' | 'buffer' },
): { status: number | null; stdout: string | Buffer; stderr: string | Buffer } {
  const empty = options.encoding === 'buffer' ? Buffer.alloc(0) : '';
  const env = benchmarkGitObserveEnv();
  let executable: ReturnType<typeof resolveHostGit>;
  try {
    executable = resolveHostGit(root, env);
    assertHostGitCurrent(executable);
  } catch {
    // A missing or unreadable fixture root cannot establish a trusted host Git.
    // Report it as an unavailable spawn so callers keep the fail-closed dirty verdict.
    return { status: null, stdout: empty, stderr: empty };
  }
  const result = spawnSync(executable.path, [
    ...FIXTURE_GIT_CONFIG_OVERRIDES,
    '--git-dir', join(root, '.git'),
    '--work-tree', root,
    ...args,
  ], {
    cwd: root,
    encoding: options.encoding,
    timeout: options.timeoutMs ?? 10_000,
    ...(options.maxBuffer !== undefined ? { maxBuffer: options.maxBuffer } : {}),
    env,
    windowsHide: true,
  });
  return {
    status: result.error ? null : result.status,
    stdout: result.stdout ?? (options.encoding === 'buffer' ? Buffer.alloc(0) : ''),
    stderr: result.stderr ?? (options.encoding === 'buffer' ? Buffer.alloc(0) : ''),
  };
}

/** Fixture-only UTF-8 observer; hardened porcelain uses runBenchmarkGitCommandBytes. */
export function runBenchmarkGitObserve(
  root: string,
  args: string[],
  options: { timeoutMs?: number } = {},
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnFixtureGit(root, args, { ...options, encoding: 'utf8' });
  return {
    status: result.status,
    stdout: String(result.stdout),
    stderr: String(result.stderr),
  };
}

/** Fixture-only byte-accurate Git output (GIT_OPTIONAL_LOCKS=0, explicit git-dir/work-tree). */
export function runBenchmarkGitCommandBytes(
  root: string,
  args: string[],
  options: { timeoutMs?: number; maxBuffer?: number } = {},
): GitCommandBytesResult {
  const result = spawnFixtureGit(root, args, { ...options, encoding: 'buffer' });
  return {
    status: result.status,
    stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0),
    stderr: Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.alloc(0),
  };
}

export type BenchmarkPorcelainObserveFailure =
  | 'spawn_failed'
  | 'git_exit'
  | 'non_utf8'
  | 'truncated_nul'
  | 'invalid_porcelain';

export type BenchmarkPorcelainObserveResult =
  | { ok: true; records: readonly string[] }
  | { ok: false; reason: BenchmarkPorcelainObserveFailure };

function isBenchmarkInternalPath(path: string): boolean {
  return path === '.babel' || path.startsWith('.babel/');
}

/** Git porcelain v1 XY columns (index + work tree). */
const PORCELAIN_XY = /^[ MADRCU?!]{2}$/;

function isPorcelainStatusRecord(record: string): boolean {
  if (record.length < 4 || record[2] !== ' ') return false;
  if (!PORCELAIN_XY.test(record.slice(0, 2))) return false;
  const path = record.slice(3);
  return path.length > 0 && path.trim().length > 0;
}

function porcelainStatusPath(record: string): string | null {
  return isPorcelainStatusRecord(record) ? record.slice(3) : null;
}

type PorcelainDigest =
  | { ok: true; records: string[] }
  | { ok: false; reason: 'invalid_porcelain' };

function digestBenchmarkPorcelainRecords(records: string[]): PorcelainDigest {
  const dirty: string[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    const path = porcelainStatusPath(record);
    if (path === null) return { ok: false, reason: 'invalid_porcelain' };
    const renameOrCopy = /[RC]/.test(record.slice(0, 2));
    if (renameOrCopy) {
      index += 1;
      if (index >= records.length) return { ok: false, reason: 'invalid_porcelain' };
      const partner = records[index]!;
      if (!partner || isPorcelainStatusRecord(partner)) {
        return { ok: false, reason: 'invalid_porcelain' };
      }
      const touchesWorkspace = !isBenchmarkInternalPath(path) || !isBenchmarkInternalPath(partner);
      if (touchesWorkspace) dirty.push(record);
      continue;
    }
    if (!isBenchmarkInternalPath(path)) dirty.push(record);
  }
  return { ok: true, records: dirty };
}

/** Classify hardened fixture porcelain bytes; empty records mean valid clean. */
export function parseBenchmarkPorcelainBytes(
  status: number | null,
  stdout: Buffer,
): BenchmarkPorcelainObserveResult {
  if (status !== 0) {
    return { ok: false, reason: status === null ? 'spawn_failed' : 'git_exit' };
  }
  const decoded = decodeFixtureGitStdout(stdout);
  if (decoded === null) return { ok: false, reason: 'non_utf8' };
  const records = decoded.split('\0');
  if (records.pop() !== '') return { ok: false, reason: 'truncated_nul' };
  if (records.length === 0) return { ok: true, records: [] };
  const digested = digestBenchmarkPorcelainRecords(records);
  if (!digested.ok) return { ok: false, reason: digested.reason };
  return { ok: true, records: digested.records };
}

export function observeBenchmarkPorcelain(projectRoot: string): BenchmarkPorcelainObserveResult {
  try {
    const status = runBenchmarkGitCommandBytes(projectRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    return parseBenchmarkPorcelainBytes(status.status, status.stdout);
  } catch {
    // Host-tool resolution (e.g. a missing cwd) is a spawn failure for this
    // observer's contract: unverifiable observation stays conservatively
    // dirty instead of escaping as an exception. Other callers of
    // runBenchmarkGitCommandBytes keep the fail-closed throw.
    return { ok: false, reason: 'spawn_failed' };
  }
}

/**
 * Benchmark dirty probe: valid clean → false; valid dirty → true;
 * unverifiable Git/porcelain → true (conservative; broker must not skip ownership).
 */
export function observeBenchmarkWorkingTreeDirty(projectRoot: string): boolean {
  const observed = observeBenchmarkPorcelain(projectRoot);
  if (!observed.ok) return true;
  return observed.records.length > 0;
}

/** Valid porcelain paths only; invalid/unavailable observation yields empty (use observeBenchmarkPorcelain). */
export function benchmarkPorcelainRecords(projectRoot: string): string[] {
  const observed = observeBenchmarkPorcelain(projectRoot);
  return observed.ok ? [...observed.records] : [];
}
