import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { isVerifierCommand } from '../services/terminalStatus.js';
import { extractRequiredVerifierCommandsFromTask, isDeclaredVerifierCommand } from './planVerifierInjection.js';
import { isAuthoritativeVerifierCommand } from '../agent/completionGatePolicy.js';
import { normalizeShellCommandForComparison } from './benchmarkTasks.js';
import { mandatoryVerifierProse } from '../config/verifierIntent.js';
import { canonicalScopedCommand, chatProcessRestrictions, foregroundRestrictionProse } from '../agent/chatForegroundCommitment.js';
import { parseCommandArgv } from '../utils/commandArgv.js';
import { prohibitedArgv, prohibitedCommandTargets, splitProse } from '../utils/commandDenialProse.js';

function commandBase(command: string): string {
  try {
    return parseCommandArgv(normalizeShellCommandForComparison(command))[0] ?? '';
  } catch {
    return '';
  }
}

export function isVerifierNotFoundFailure(
  command: string,
  stdout: string,
  stderr: string,
): boolean {
  const base = commandBase(command);
  const evidence = `${stdout}\n${stderr}`.toLowerCase();
  return (
    evidence.includes('missing script') ||
    evidence.includes('command not found') ||
    evidence.includes('is not recognized as an internal or external command') ||
    evidence.includes('not recognized as the name of') ||
    evidence.includes('enoent') ||
    evidence.includes('could not determine executable to run') ||
    (/npm/.test(base) &&
      /missing script:\s*["']?(?:test|typecheck|build)["']?/.test(evidence))
  );
}

export function getAllowedToolsFromEnv(): string[] | null {
  const raw = process.env['BABEL_ALLOWED_TOOLS'];
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.map((value) => String(value));
    }
  } catch {
    return raw
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
  }
  return null;
}

export function getDisallowedToolsFromEnv(): string[] {
  const raw = process.env['BABEL_DISALLOWED_TOOLS'];
  if (!raw) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.map((value) => String(value));
    }
  } catch {
    return raw
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
  }
  return [];
}

export function isFileWriteToolAvailable(): boolean {
  const allowed = getAllowedToolsFromEnv();
  return allowed === null || allowed.includes('file_write');
}

export function isShellExecutionToolAvailable(): boolean {
  const allowed = getAllowedToolsFromEnv();
  const disallowed = new Set(getDisallowedToolsFromEnv());
  return (allowed === null || allowed.includes('shell_exec')) && !disallowed.has('shell_exec');
}

export function shouldRecoverCommandFailure(command: string, rawTask: string): boolean {
  if (!isFileWriteToolAvailable()) {
    return false;
  }
  if (/\bdo not modify files\b|\binspect only\b|\bread[- ]only\b/i.test(rawTask)) {
    return false;
  }
  return isVerifierCommand(command) || /\bfix\b|\brepair\b|\bpatch\b|\bdebug\b/i.test(rawTask);
}

export function extractMissingNpmScript(
  command: string,
  stdout: string,
  stderr: string,
): string | null {
  const base = commandBase(command);
  if (!/npm/.test(base)) {
    return null;
  }
  const evidence = `${stdout}\n${stderr}`.toLowerCase();
  const match = evidence.match(/missing script:\s*["']?([a-z0-9:_-]+)["']?/);
  return match?.[1] ?? null;
}

export function findDescendantPackageScriptCwd(
  projectRoot: string | null | undefined,
  scriptName: string,
): string | null {
  if (!projectRoot || !existsSync(projectRoot)) {
    return null;
  }

  const ignored = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage', 'runs']);
  const queue: Array<{ path: string; depth: number }> = [{ path: projectRoot, depth: 0 }];
  while (queue.length > 0) {
    const next = queue.shift()!;
    if (next.depth > 3) {
      continue;
    }

    const packageJsonPath = join(next.path, 'package.json');
    if (next.path !== projectRoot && existsSync(packageJsonPath)) {
      try {
        const parsed = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
          scripts?: Record<string, unknown>;
        };
        if (typeof parsed.scripts?.[scriptName] === 'string') {
          return next.path;
        }
      } catch {
        // Ignore malformed nested package files; verifier retry should remain evidence-driven.
      }
    }

    let children: string[] = [];
    try {
      children = readdirSync(next.path);
    } catch {
      continue;
    }
    for (const child of children) {
      if (ignored.has(child)) {
        continue;
      }
      const childPath = join(next.path, child);
      try {
        if (statSync(childPath).isDirectory()) {
          queue.push({ path: childPath, depth: next.depth + 1 });
        }
      } catch {
        // Ignore racey or inaccessible children.
      }
    }
  }

  return null;
}

export function getNpmWrongWorkingDirectoryHint(
  command: string,
  stdout: string,
  stderr: string,
  projectRoot: string | null | undefined,
): string | null {
  const missingScript = extractMissingNpmScript(command, stdout, stderr);
  if (!missingScript) {
    return null;
  }
  const packageCwd = findDescendantPackageScriptCwd(projectRoot, missingScript);
  if (!packageCwd || !projectRoot) {
    return null;
  }
  const relativeCwd = relative(projectRoot, packageCwd).replace(/\\/g, '/');
  if (!relativeCwd || relativeCwd.startsWith('..')) {
    return null;
  }
  return `[VERIFIER_WRONG_WORKING_DIRECTORY_RETRY] npm script "${missingScript}" was not found in the current cwd, but package.json with that script exists at "${relativeCwd}". Retry the same verifier command with working_directory "${relativeCwd}".`;
}

export function inferVerifierCommandFromTask(task: string): string | null {
  return inferSingleVerifierCommand(task, false);
}

/** A shortcut must preserve a single active request and all of its arguments. */
function inferSingleVerifierCommand(task: string, allowScript: boolean): string | null {
  const required = extractRequiredVerifierCommandsFromTask(task);
  // Optional commands still run when allowed and available. Only remove this
  // suffix for shortcut selection, leaving the required plan unchanged.
  const request = task.replace(/\s+if possible(?=\s*(?:[.!?]|$))/gi, '');
  const active = mandatoryVerifierProse(request, 'intent');
  if (!active.trim() || required.length > 1) return null;
  const direct = active.split(/\r?\n/).flatMap(line => splitProse(line, /[.!?](?=\s|$)/))
    .flatMap(clause => /^(?:please\s+)?(?:run|execute)\s+(.+?)(?:\s+before\s+completing)?$/i.exec(clause)?.[1] ?? []);
  // The extractor also recognizes embedded phrases such as “how to run …”.
  // Only direct instructions and owner-labelled requirements can dispatch.
  const labelled = /^\s*(?:verifier(?:\s+commands?)?(?:\s*:|\s+is\b)|(?:requirements?|acceptance(?: criteria)?)\s*:)/im.test(active);
  if (direct.length > 1 || (!direct.length && !labelled)) return null;
  const command = required[0] ?? direct[0];
  if (!command || !task.includes(command) || !active.includes(command) || (direct[0] && direct[0] !== command)) return null;
  if (!required.length && splitProse(command, /\s+(?:then|and|or|if|unless|once|after|before|when)\s+/).length !== 1) return null;
  const canonical = canonicalScopedCommand(command);
  if (!canonical || !isAuthoritativeVerifierCommand(command, [command])) return null;
  const script = allowScript && /^node\s+[A-Za-z0-9._/\\-]+\.[cm]?js$/i.test(command);
  if (!required.length && !script && !isDeclaredVerifierCommand(command)) return null;
  const prose = foregroundRestrictionProse(task);
  const { commands, tests, onlyCommand } = chatProcessRestrictions(prose);
  if (commands || tests || (onlyCommand !== undefined && canonical !== onlyCommand)) return null;
  const argv = parseCommandArgv(command);
  return prohibitedCommandTargets(prose).some(target => prohibitedArgv(target, argv)) ? null : command;
}

export function inferCommandOnlyNoModificationRequest(task: string): string | null {
  const normalized = task.toLowerCase();
  if (
    !/\bdo not (?:modify|edit|change|write)|\bno file changes\b|\bwithout modifying\b/.test(
      normalized,
    )
  ) {
    return null;
  }
  const strippedNoModify = normalized
    .replace(/\bdo not (?:modify|edit|change|write)[^.]*\.?/g, ' ')
    .replace(/\bwithout modifying[^.]*\.?/g, ' ')
    .replace(/\bno file changes[^.]*\.?/g, ' ');
  if (
    /\b(fix|repair|patch|create|update|edit|modify|write|delete|remove)\b/.test(strippedNoModify)
  ) {
    return null;
  }
  const commandTask = task
    .replace(/\bdo not (?:modify|edit|change|write)[^.]*\.?/gi, ' ')
    .replace(/\bwithout modifying[^.]*\.?/gi, ' ')
    .replace(/\bno file changes[^.]*\.?/gi, ' ');
  return inferSingleVerifierCommand(commandTask, true);
}

export function isOptionalVerifierRequest(task: string): boolean {
  return /\brun\b[^.?!]*\bif possible\b|\bif possible\b[^.?!]*\brun\b/i.test(task);
}

export function isExecutorCommandPlaceholder(command: string): boolean {
  return /<cmd-without-cmd-slash-c-or-cd>/i.test(command.trim());
}

/**
 * Marker prefix injected into stderr by the sandbox layer when a spawn-level
 * transient error has exhausted all retries. The executor loop uses this to
 * distinguish infrastructure failures from command logic failures so that the
 * LLM repair budget is not consumed by transient infrastructure issues.
 */
export const TRANSIENT_SPAWN_STDERR_MARKER = '[sandbox] Transient spawn error (retries exhausted):';

/**
 * Returns true when `stderr` contains the transient spawn error marker,
 * indicating that the sandbox layer exhausted its retries for a transient
 * infrastructure error (Docker daemon down, network timeout, ENOENT race, etc.)
 * and that this failure should NOT consume the LLM repair budget.
 */
export function isTransientSpawnFailure(stderr: string): boolean {
  return typeof stderr === 'string' && stderr.startsWith(TRANSIENT_SPAWN_STDERR_MARKER);
}
