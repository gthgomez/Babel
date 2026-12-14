/**
 * ripgrep.ts — Spawns `rg --json` and returns typed results.
 *
 * The riprep wrapper used by repoSearch.ts. Falls back to pure-JS if rg
 * is not installed.
 *
 * Arguments go directly to the executable on every platform, never a shell.
 * Output is capped at 5 MB (same as MAX_SHELL_OUTPUT_BYTES in sandbox.ts).
 */

import { spawn, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { resolveHostTool, assertHostToolCurrent } from '../authority/hostGit.mjs';

// ─── Types ──────────────────────────────────────────────────────────────────────

export interface RipgrepMatch {
  type: 'match';
  path: string;
  line: number;
  column: number;
  text: string;
  submatches: Array<{ start: number; end: number; text: string }>;
  contextBefore?: string[];
  contextAfter?: string[];
}

export interface RipgrepOptions {
  pattern: string;
  paths?: string[];
  glob?: string;
  ignoreCase?: boolean;
  fixedStrings?: boolean;
  maxMatches?: number;
  contextLines?: number;
  multiline?: boolean;
  gitignoreRespect?: boolean;
  type?: string;
  /** When aborted, rejects with RipgrepAbortedError (no JS fallback). */
  signal?: AbortSignal;
}

export class RipgrepAbortedError extends Error {
  constructor() {
    super('ripgrep aborted');
    this.name = 'RipgrepAbortedError';
  }
}

export interface RipgrepResult {
  matches: RipgrepMatch[];
  truncated: boolean;
  elapsedMs: number;
}

// ─── Detection cache ────────────────────────────────────────────────────────────

const rgDetected = new Map<string, boolean>();

function hostRipgrep(projectRoot: string): string {
  const executable = resolveHostTool('rg', projectRoot);
  assertHostToolCurrent(executable);
  return executable.path;
}

/**
 * Returns true if `rg --version` succeeds. Result is cached after first call.
 * Use `resetRipgrepDetection()` in tests to clear the cache.
 */
export function detectRipgrep(projectRoot = process.cwd()): boolean {
  const root = resolve(projectRoot);
  const cached = rgDetected.get(root);
  if (cached !== undefined) return cached;
  let available = false;
  try {
    const result = spawnSync(hostRipgrep(root), ['--no-config', '--version'], {
      cwd: root,
      encoding: 'utf-8',
      timeout: 5000,
      shell: false,
      windowsHide: true,
    });
    available = result.status === 0;
  } catch {
    // Pure filesystem search remains available without a trusted host helper.
  }
  rgDetected.set(root, available);
  return available;
}

/** Clear the cached ripgrep detection result. Useful in tests. */
export function resetRipgrepDetection(): void {
  rgDetected.clear();
}

// ─── Helpers ─────────────────────────────────────────────────────────────────────

/** Sort paths by depth (shallowest first), then alphabetically.
 *  Ensures root-level files survive truncation instead of being
 *  pushed out by deeply nested node_modules matches. */
export function sortPathsByDepth(paths: string[]): void {
  paths.sort((a, b) => {
    const depthA = (a.match(/\//g) ?? []).length;
    const depthB = (b.match(/\//g) ?? []).length;
    if (depthA !== depthB) return depthA - depthB;
    return a.localeCompare(b);
  });
}

// ─── Main API ───────────────────────────────────────────────────────────────────

const MAX_RIPGREP_OUTPUT_BYTES = 5 * 1024 * 1024; // 5 MB
const DEFAULT_RIPGREP_TIMEOUT_MS = 30_000;

function runRipgrepProcess(
  projectRoot: string,
  args: string[],
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; status: number | null }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new RipgrepAbortedError());
      return;
    }
    const child = spawn(hostRipgrep(projectRoot), ['--no-config', ...args], {
      cwd: projectRoot,
      shell: false,
      windowsHide: true,
      env: process.env,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };
    const onAbort = (): void => {
      child.kill();
      finish(() => reject(new RipgrepAbortedError()));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      child.kill();
      finish(() => reject(new Error(`ripgrep timed out after ${DEFAULT_RIPGREP_TIMEOUT_MS}ms`)));
    }, DEFAULT_RIPGREP_TIMEOUT_MS);
    child.stdout?.setEncoding('utf-8');
    child.stderr?.setEncoding('utf-8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
      if (Buffer.byteLength(stdout, 'utf8') > MAX_RIPGREP_OUTPUT_BYTES) {
        child.kill();
      }
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      finish(() => reject(error));
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      finish(() => resolve({ stdout, stderr, status }));
    });
  });
}

/**
 * Run ripgrep with `--json` output and parse the results into typed matches.
 *
 * Throws if `rg` is not available (caller should fall back to pure-JS).
 */
export async function ripgrep(
  projectRoot: string,
  options: RipgrepOptions,
): Promise<RipgrepResult> {
  if (!detectRipgrep(projectRoot)) {
    throw new Error('ripgrep (rg) is not available');
  }

  const args: string[] = ['--json'];

  if (options.glob) {
    args.push('--glob', options.glob);
  }
  if (options.ignoreCase) {
    args.push('-i');
  }
  if (options.fixedStrings) {
    args.push('-F');
  }
  if (options.maxMatches) {
    // One additional hit proves truncation; reaching the requested count alone does not.
    args.push('-m', String(Math.max(1, options.maxMatches) + 1));
  }
  if (options.contextLines) {
    args.push('-C', String(options.contextLines));
  }
  if (options.multiline) {
    args.push('-U', '--multiline-dotall');
  }
  if (options.gitignoreRespect === false) {
    args.push('--no-ignore');
  }
  if (options.type) {
    args.push('--type', options.type);
  }

  // Pattern and path strings are data, including leading '-' and shell syntax.
  args.push('-e', options.pattern, '--');

  if (options.paths && options.paths.length > 0) {
    args.push(...options.paths);
  } else {
    // On Windows rg does not default to cwd; pass '.' explicitly.
    // On other platforms this is a harmless no-op equivalent.
    args.push('.');
  }

  const startTime = Date.now();

  const result = await runRipgrepProcess(projectRoot, args, options.signal);

  const elapsedMs = Date.now() - startTime;

  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`ripgrep failed: ${result.stderr?.trim() || `exit ${result.status}`}`);
  }

  const matches: RipgrepMatch[] = [];
  let truncated = false;
  const maxMatches = Math.max(1, options.maxMatches ?? Number.POSITIVE_INFINITY);
  const contexts = new Map<string, Map<number, string>>();

  const stdout = result.stdout ?? '';
  const lines = stdout.split('\n');

  for (const line of lines) {
    if (!line.trim()) {
      continue;
    }
    try {
      const parsed = JSON.parse(line);
      if (parsed.type === 'match' || parsed.type === 'context') {
        const data = parsed.data;
        const file = data.path?.text ?? '';
        let context = contexts.get(file);
        if (!context) { context = new Map(); contexts.set(file, context); }
        const textLines = String(data.lines?.text ?? '').replace(/\r?\n$/, '').split(/\r?\n/);
        textLines.forEach((text, offset) => context!.set((data.line_number ?? 0) + offset, text));
      }
      if (parsed.type === 'match') {
        if (matches.length >= maxMatches) { truncated = true; continue; }
        const data = parsed.data;
        const rawSubmatches: Array<Record<string, unknown>> = data.submatches ?? [];
        const firstSub = rawSubmatches[0];

        const matchObj: RipgrepMatch = {
          type: 'match',
          path: data.path?.text ?? '',
          line: data.line_number ?? 0,
          column: ((firstSub?.start as number | undefined) ?? 0) + 1,
          text: data.lines?.text ?? '',
          submatches: rawSubmatches.map((sm) => ({
            start: (sm.start as number) ?? 0,
            end: (sm.end as number) ?? 0,
            text:
              ((sm.match as Record<string, unknown> | undefined)?.text as string | undefined) ?? '',
          })),
        };
        matches.push(matchObj);
      }
    } catch {
      // Skip unparseable lines
    }
  }

  const contextLines = options.contextLines ?? 0;
  for (const match of matches) {
    const context = contexts.get(match.path);
    match.contextBefore = [];
    match.contextAfter = [];
    for (let n = Math.max(1, match.line - contextLines); n < match.line; n++) {
      const text = context?.get(n);
      if (text !== undefined) match.contextBefore.push(`${n}:${text}`);
    }
    const endLine = match.line + match.text.replace(/\r?\n$/, '').split(/\r?\n/).length - 1;
    for (let n = endLine + 1; n <= endLine + contextLines; n++) {
      const text = context?.get(n);
      if (text !== undefined) match.contextAfter.push(`${n}:${text}`);
    }
  }

  return { matches, truncated, elapsedMs };
}

/**
 * ripgrep's globset (observed with rg 14.1.1) silently fails to match a glob
 * whose final character is a literal `.` (e.g. `No paths matched.` or
 * `*matched.`), which made glob report 0 matches for files that exist.
 * Express that trailing dot as a one-character class so the match is exact
 * and independent of rg's literal/extension fast paths.
 */
export function normalizeRgGlob(globPattern: string): string {
  if (!globPattern.endsWith('.')) return globPattern;
  // Count preceding backslashes: an escaped dot (`\.`) is already literal.
  let slashes = 0;
  for (let i = globPattern.length - 2; i >= 0 && globPattern[i] === '\\'; i--) slashes++;
  if (slashes % 2 === 1) return `${globPattern.slice(0, -2)}[.]`;
  return `${globPattern.slice(0, -1)}[.]`;
}

/**
 * Run `rg --files --glob <pattern>` and return matching file paths.
 * Useful for fast glob matching when rg is available.
 */
export function rgGlobFiles(
  projectRoot: string,
  globPattern: string,
  maxFiles: number,
): { paths: string[]; truncated: boolean } {
  if (!detectRipgrep(projectRoot)) {
    throw new Error('ripgrep (rg) is not available');
  }

  const args: string[] = ['--no-config', '--files', '--null', '--glob', normalizeRgGlob(globPattern), '--no-ignore-vcs'];

  const result = spawnSync(hostRipgrep(projectRoot), args, {
    cwd: projectRoot,
    shell: false,
    windowsHide: true,
    encoding: 'utf-8',
    maxBuffer: MAX_RIPGREP_OUTPUT_BYTES,
    timeout: DEFAULT_RIPGREP_TIMEOUT_MS,
  });

  if (result.error) throw result.error;
  if (result.status !== 0 && result.status !== 1) throw new Error(`ripgrep file listing failed: ${result.stderr?.trim() || `exit ${result.status}`}`);

  const stdout = result.stdout ?? '';
  const allLines = stdout
    .split('\0')
    .filter((l) => l.length > 0)
    .map((p) => p.replace(/\\/g, '/'));

  sortPathsByDepth(allLines);

  const truncated = allLines.length > maxFiles;
  const paths = allLines.slice(0, maxFiles);

  return { paths, truncated };
}

/**
 * Run `rg --files` with an optional `--max-depth` and return paths.
 * Used by buildWorkspaceMap.
 */
export function rgListFiles(projectRoot: string, maxDepth?: number): string[] {
  if (!detectRipgrep(projectRoot)) {
    throw new Error('ripgrep (rg) is not available');
  }

  const args: string[] = ['--no-config', '--files', '--null'];
  if (maxDepth !== undefined) {
    args.push('--max-depth', String(maxDepth));
  }

  const result = spawnSync(hostRipgrep(projectRoot), args, {
    cwd: projectRoot,
    shell: false,
    windowsHide: true,
    encoding: 'utf-8',
    maxBuffer: MAX_RIPGREP_OUTPUT_BYTES,
    timeout: DEFAULT_RIPGREP_TIMEOUT_MS,
  });

  if (result.error) throw result.error;
  if (result.status !== 0 && result.status !== 1) throw new Error(`ripgrep file listing failed: ${result.stderr?.trim() || `exit ${result.status}`}`);

  const stdout = result.stdout ?? '';
  const allLines = stdout
    .split('\0')
    .filter((l) => l.length > 0)
    .map((p) => p.replace(/\\/g, '/'));
  sortPathsByDepth(allLines);
  return allLines;
}
