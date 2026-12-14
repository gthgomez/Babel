/**
 * Structural verifier identity — full-suite vs targeted scope and directional coverage.
 *
 * Normative: docs/architecture/HARNESS_ARCHITECTURE_V1.md §6.8
 * Golden: examples/golden-harness/negative/narrow-verifier-vs-broad-required.json
 *
 * Rules:
 * - Identity is family + scope (+ selectors for targeted).
 * - Directional coverage: a full-suite run MAY satisfy a targeted requirement;
 *   a targeted run MUST NOT satisfy a full-suite requirement.
 * - Different families never satisfy each other (e.g. npm test ≠ vitest).
 *
 * Pure helpers; no I/O.
 */

import { parseCommandArgv } from '../utils/commandArgv.js';

export type VerifierScope = 'full' | 'targeted' | 'unknown';

export interface VerifierIdentity {
  /** Runner family key, e.g. npm-test, vitest, pytest, jest, node-test. */
  family: string;
  scope: VerifierScope;
  /** Normalized path / filter selectors when scope is targeted. */
  targetSelectors: string[];
  /** Structural coverage key (family + scope + selectors), never an argv identity. */
  identityKey: string;
  displayCommand: string;
}

const FILTER_FLAGS_WITH_VALUE = new Set([
  '-t',
  '--testnamepattern',
  '--test-name-pattern',
  '-g',
  '--grep',
  '-k',
  '-m',
  '--testpathpattern',
  '--test-path-pattern',
  '-f',
  '--filter',
  '--testpathignorepatterns',
]);

const BOOLEAN_RUNNER_FLAGS = new Set([
  '--run',
  '--watch=false',
  '--watchall=false',
  '--coverage',
  '--ci',
  '--passwithnodiff',
  '--silent',
  '--verbose',
  '-q',
  '--quiet',
  '-v',
  '--bail',
  '--runinband',
  '--detectopenhandles',
  '--forceexit',
  '--no-cache',
  '--update',
  '-u',
  '--watch',
  '--ui',
  '--reporter=verbose',
  '--reporter=dot',
  '--allow-no-tests',
]);

/**
 * Flags that make a command a help / version / listing invocation rather than
 * a test execution. A command carrying one of these anywhere in its runner
 * arguments must not satisfy a required verifier: `npm test --help` prints
 * help and runs nothing, yet the flag was previously dropped during scope
 * analysis and the command classified as a full-suite run.
 */
const NON_EXECUTING_FLAGS = new Set([
  '-h',
  '--help',
  '--usage',
  '--version',
]);
// `-v` is ambiguous (verbose in some runners) and stays in BOOLEAN_RUNNER_FLAGS;
// only unambiguous version/help/listing forms are treated as non-executing.
const NON_EXECUTING_FLAG_PREFIXES = ['--list', '--collect-only', '--show-config', '--print-config', '--dry-run', '--dryrun'];

/**
 * Classify structural scope of a verifier command.
 */
export function classifyVerifierScope(command: string): VerifierScope {
  return analyzeVerifierIdentity(command)?.scope ?? 'unknown';
}

function verifierArgvKey(command: string): string | undefined {
  try {
    return JSON.stringify(parseCommandArgv(command))
  } catch {
    return undefined
  }
}

/** Compare exact process arguments. Malformed commands can never prove execution. */
export function sameVerifierArgv(left: string, right: string): boolean {
  const key = verifierArgvKey(left)
  return key !== undefined && key === verifierArgvKey(right)
}

/** Preserve the first spelling of each argv within one working directory and environment. */
export function uniqueVerifierCommands(commands: readonly string[]): string[] {
  const seen = new Set<string>()
  return commands.map(command => command.trim()).filter(command => {
    if (!command) return false
    // Retain unsupported obligations so callers can report the missing proof.
    const key = verifierArgvKey(command) ?? `invalid:${command}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * Execution-cache fingerprint of a verifier command: quote-aware tokens in
 * original order, executable lower-cased, argument values case-preserved.
 *
 * Deliberately DISTINCT from {@link analyzeVerifierIdentity}'s identityKey:
 * the structural identity exists for coverage matching and intentionally
 * collapses argument detail (npm test and npm test -- --coverage are both
 * family npm-test, scope full). Execution-cache identity must NOT collapse —
 * `pytest -m slow` and `pytest -m fast` are different executions, argument
 * order can matter, and quoted values must stay one token. No sorting, no
 * case-folding of arguments.
 */
export function verifierExecutionFingerprint(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) return '';
  // Identity is the argv the sandbox would execute. Coverage matching keeps
  // its own collapsed tokenizer; do not run that cleanup first.
  let argv: string[];
  try {
    argv = parseCommandArgv(trimmed);
  } catch {
    return `unparsed\u0000${trimmed}`;
  }
  return argv
    .map((token, index) => (index === 0 && !/[\\/]/.test(token) ? normalizeExecutable(token) : token))
    .join('\u0000');
}

/**
 * Analyze structural identity of a verifier command.
 * Returns null only when the command is empty after clean.
 */
export function analyzeVerifierIdentity(command: string): VerifierIdentity | null {
  const display = cleanCommand(command);
  if (!display) return null;

  const tokens = tokenizeCommand(display);
  if (tokens.length === 0) return null;

  const stripped = stripLauncher(tokens);
  if (stripped.length === 0) {
    return identityOf('unknown', 'unknown', [], display);
  }

  const executable = normalizeExecutable(stripped[0]!);
  const args = stripped.slice(1).map(normalizeArg);
  // A Make override, alternate executable or dry run can change the recipe.
  const makeTest = executable === 'make' && sameVerifierArgv(command, 'make test');
  const family = makeTest ? 'make-test' : resolveFamily(executable, args);
  if (!family) {
    return identityOf('unknown', 'unknown', [], display);
  }

  const selectors = extractTargetSelectors(family, executable, args);
  // A help / version / listing flag means the command may not execute tests at
  // all; downgrade so it can never satisfy a full-suite or targeted requirement.
  const scope: VerifierScope = hasNonExecutingFlag(args)
    ? 'unknown'
    : selectors.length > 0
      ? 'targeted'
      : 'full';
  return identityOf(family, scope, selectors, display);
}

function hasNonExecutingFlag(args: readonly string[]): boolean {
  for (const token of args) {
    if (NON_EXECUTING_FLAGS.has(token)) return true;
    if (NON_EXECUTING_FLAG_PREFIXES.some((prefix) => token.startsWith(prefix))) return true;
  }
  return false;
}

/**
 * Whether an actual execution satisfies a required verifier command.
 * Directional: full covers targeted; targeted does not cover full.
 */
export function satisfiesVerifierRequirement(required: string, actual: string): boolean {
  const req = analyzeVerifierIdentity(required);
  const act = analyzeVerifierIdentity(actual);
  if (!req || !act) {
    return verifierExecutionFingerprint(required) === verifierExecutionFingerprint(actual);
  }

  if (req.family === 'unknown' || act.family === 'unknown') {
    // Unknown families never share a key. Only the same argv fingerprint matches.
    return req.family === act.family
      && verifierExecutionFingerprint(req.displayCommand) === verifierExecutionFingerprint(act.displayCommand);
  }

  if (req.family !== act.family) {
    return false;
  }

  if (hasUnknownRunnerOption(required) || hasUnknownRunnerOption(actual)) {
    return verifierExecutionFingerprint(req.displayCommand) === verifierExecutionFingerprint(act.displayCommand);
  }

  if (!coverageFlagsCovered(required, actual)) return false;

  if (req.scope === 'full') {
    // Only a full-suite actual can satisfy a full-suite requirement.
    return act.scope === 'full';
  }

  if (req.scope === 'targeted') {
    // Directional coverage: full suite covers any targeted requirement in-family.
    if (act.scope === 'full') return true;
    if (act.scope !== 'targeted') return false;
    return selectorsEqual(req.targetSelectors, act.targetSelectors);
  }

  // required unknown scope within known family: match same key only
  return req.identityKey === act.identityKey;
}

/**
 * Symmetric structural scope match. This ignores execution detail like instrumentation.
 */
export function sameVerifierIdentity(left: string, right: string): boolean {
  const a = analyzeVerifierIdentity(left);
  const b = analyzeVerifierIdentity(right);
  if (!a || !b) {
    return verifierExecutionFingerprint(left) === verifierExecutionFingerprint(right);
  }
  return a.identityKey === b.identityKey;
}

function identityOf(
  family: string,
  scope: VerifierScope,
  targetSelectors: string[],
  displayCommand: string,
): VerifierIdentity {
  const selectors = [...new Set(targetSelectors)].sort();
  const identityKey = family === 'unknown'
    ? `unknown#${verifierExecutionFingerprint(displayCommand)}`
    : scope === 'targeted'
      ? `${family}#targeted:${JSON.stringify(selectors)}`
      : `${family}#${scope}`;
  return {
    family,
    scope,
    targetSelectors: selectors,
    identityKey,
    displayCommand,
  };
}

function resolveFamily(executable: string, args: readonly string[]): string | null {
  if (executable === 'npx') {
    const body = skipLeadingOptions(args);
    const tool = body[0];
    if (!tool) return null;
    if (tool === 'vitest') return 'vitest';
    if (tool === 'jest') return 'jest';
    if (tool === 'mocha') return 'mocha';
    return `npx-${tool}`;
  }
  // Package managers: npm/pnpm/yarn/bun test scripts share family npm-test.
  if (executable === 'npm' || executable === 'pnpm' || executable === 'yarn' || executable === 'bun') {
    const body = skipLeadingOptions(args);
    if (body[0] === 'test') return 'npm-test';
    if (body[0] === 'run' && body[1] === 'test') return 'npm-test';
    if (body[0] === 'run' && body[1]) return `npm-run-${body[1]}`;
    return null;
  }
  if (executable === 'vitest') return 'vitest';
  if (executable === 'jest') return 'jest';
  if (executable === 'mocha') return 'mocha';
  if (executable === 'pytest') return 'pytest';
  if (executable === 'tsc') return args.includes('-b') ? 'tsc-b' : 'tsc';
  if (executable === 'node' && args.some((a) => a === '--test')) return 'node-test';
  if (executable === 'go' && skipLeadingOptions(args)[0] === 'test') return 'go-test';
  if (executable === 'cargo' && skipLeadingOptions(args)[0] === 'test') return 'cargo-test';
  if (executable === 'gradle' && skipLeadingOptions(args)[0] === 'test') return 'gradle-test';
  if (executable === 'gradlew' && skipLeadingOptions(args)[0] === 'test') return 'gradle-test';
  if (executable === 'deno' && skipLeadingOptions(args)[0] === 'test') return 'deno-test';
  if (executable === 'dotnet' && skipLeadingOptions(args)[0] === 'test') return 'dotnet-test';
  const pythonModuleIndex = pythonTestModuleIndex(executable, args);
  if (pythonModuleIndex !== undefined) {
    const module = args[pythonModuleIndex];
    if (module === 'pytest' || module === 'unittest' || module === 'doctest') return module;
  }
  return null;
}

function pythonTestModuleIndex(executable: string, args: readonly string[]): number | undefined {
  if (!/^python(?:3(?:\.\d+)?)?$/.test(executable) && executable !== 'py') return undefined;
  let moduleFlagIndex = 0;
  if (executable === 'py' && /^-\d+(?:\.\d+)?$/.test(args[0] ?? '')) moduleFlagIndex++;
  if (args[moduleFlagIndex] !== '-m') return undefined;
  return moduleFlagIndex + 1;
}

function extractTargetSelectors(
  family: string,
  executable: string,
  args: readonly string[],
): string[] {
  const runnerArgs = argsAfterRunner(family, executable, args);
  const selectors: string[] = [];

  for (let i = 0; i < runnerArgs.length; i += 1) {
    const token = runnerArgs[i]!;
    if (token === '--') {
      // Remaining after bare `--` may include suite flags and paths.
      continue;
    }
    if (FILTER_FLAGS_WITH_VALUE.has(token)) {
      const value = runnerArgs[i + 1];
      if (value && !value.startsWith('-')) {
        selectors.push(`${token}=${JSON.stringify(value)}`);
        i += 1;
      }
      continue;
    }
    const eqIndex = token.indexOf('=');
    if (eqIndex > 0) {
      const flag = token.slice(0, eqIndex);
      const val = token.slice(eqIndex + 1);
      if (FILTER_FLAGS_WITH_VALUE.has(flag)) {
        if (val) selectors.push(`${flag}=${JSON.stringify(val)}`);
        continue;
      }
    }
    if (token.startsWith('-') || BOOLEAN_RUNNER_FLAGS.has(token)) {
      continue;
    }
    // Positional: path, package, or test id
    selectors.push(normalizeSelector(token));
  }

  return selectors;
}

function argsAfterRunner(
  family: string,
  executable: string,
  args: readonly string[],
): string[] {
  if (executable === 'npm' || executable === 'pnpm' || executable === 'yarn' || executable === 'bun') {
    const body = skipLeadingOptions(args);
    if (body[0] === 'test') {
      return body.slice(1);
    }
    if (body[0] === 'run' && body[1]) {
      return body.slice(2);
    }
    return body;
  }
  if (executable === 'npx') {
    const body = skipLeadingOptions(args);
    const runnerArgs = body.slice(1);
    return family === 'vitest' && runnerArgs[0] === 'run' ? runnerArgs.slice(1) : runnerArgs;
  }
  if (family === 'node-test') {
    return args.filter((a) => a !== '--test');
  }
  if (family === 'make-test') return [];
  if (family === 'pytest' || family === 'unittest' || family === 'doctest') {
    const moduleIndex = pythonTestModuleIndex(executable, args);
    if (moduleIndex !== undefined) return args.slice(moduleIndex + 1);
  }
  if (family === 'go-test' || family === 'cargo-test' || family === 'gradle-test' || family === 'deno-test' || family === 'dotnet-test') {
    const body = skipLeadingOptions(args);
    if (body[0] === 'test') return body.slice(1);
    return body;
  }
  if (family === 'vitest') {
    // vitest [run] ...
    const body = skipLeadingOptions(args);
    if (body[0] === 'run') return body.slice(1);
    return body;
  }
  if (family === 'jest' || family === 'mocha' || family === 'pytest' || family === 'unittest') {
    return [...args];
  }
  return [...args];
}

function selectorsEqual(required: readonly string[], actual: readonly string[]): boolean {
  if (required.length !== actual.length) return false;
  const actualSet = new Set(actual);
  return required.every((sel) => actualSet.has(sel));
}

const COVERAGE_FLAGS = ['--coverage', '--collectcoverage', '--coverage=true'];

/** Required instrumentation must still be present. Extra coverage on the actual run is allowed. */
function coverageFlagsCovered(required: string, actual: string): boolean {
  const actualFlags = commandFlagSet(actual);
  for (const flag of commandFlagSet(required)) {
    if (COVERAGE_FLAGS.includes(flag) && !actualFlags.has(flag)) return false;
  }
  return true;
}

function commandFlagSet(command: string): Set<string> {
  return new Set(tokenizeCommand(cleanCommand(command)).map((token) => token.toLowerCase()));
}

function hasUnknownRunnerOption(command: string): boolean {
  const display = cleanCommand(command);
  const tokens = tokenizeCommand(display);
  const stripped = stripLauncher(tokens);
  if (stripped.length === 0) return false;
  const executable = normalizeExecutable(stripped[0]!);
  const args = stripped.slice(1).map(normalizeArg);
  const family = resolveFamily(executable, args) ?? 'unknown';
  const runnerArgs = family === 'unknown' ? args : argsAfterRunner(family, executable, args);
  for (let i = 0; i < runnerArgs.length; i += 1) {
    const token = runnerArgs[i]!;
    if (token === '--') continue;
    if (FILTER_FLAGS_WITH_VALUE.has(token)) {
      i += 1;
      continue;
    }
    const eqIndex = token.indexOf('=');
    const flag = eqIndex > 0 ? token.slice(0, eqIndex) : token;
    if (FILTER_FLAGS_WITH_VALUE.has(flag)) continue;
    if (BOOLEAN_RUNNER_FLAGS.has(token) || BOOLEAN_RUNNER_FLAGS.has(flag)) continue;
    if (NON_EXECUTING_FLAGS.has(flag) || NON_EXECUTING_FLAG_PREFIXES.some((prefix) => flag.startsWith(prefix))) continue;
    if (token.startsWith('-')) return true;
  }
  return false;
}

function normalizeSelector(token: string): string {
  return token.replace(/\\/g, '/').replace(/^\.\//, '');
}

function stripLauncher(tokens: readonly string[]): string[] {
  // No cmd.exe / shell wrappers expected for verifier lines; keep as-is.
  return [...tokens];
}

function skipLeadingOptions(args: readonly string[]): string[] {
  const out = [...args];
  while (out.length > 0 && (out[0] ?? '').startsWith('-') && out[0] !== '--') {
    out.shift();
  }
  return out;
}

function tokenizeCommand(command: string): string[] {
  try {
    return parseCommandArgv(command);
  } catch {
    return [];
  }
}

function normalizeExecutable(token: string): string {
  const trimmed = token.replace(/^['"]|['"]$/g, '').trim();
  const base = trimmed.split(/[\\/]/).at(-1) ?? '';
  return base
    .toLowerCase()
    .replace(/\.(cmd|bat|exe)$/i, '');
}

function normalizeArg(token: string): string {
  // Normalize known flag names only. Values are runtime arguments, not prose.
  const eq = token.indexOf('=');
  const flag = eq > 0 ? token.slice(0, eq) : token;
  const lower = flag.toLowerCase();
  const known = FILTER_FLAGS_WITH_VALUE.has(lower) || BOOLEAN_RUNNER_FLAGS.has(lower)
    || NON_EXECUTING_FLAGS.has(lower) || NON_EXECUTING_FLAG_PREFIXES.includes(lower);
  return known && flag.startsWith('--')
    ? lower + (eq > 0 ? token.slice(eq) : '')
    : token;
}

function cleanCommand(raw: string): string {
  // Commands reach this boundary as commands. Presentation/prose cleanup must
  // happen before extraction, never inside execution identity.
  return raw.trim();
}
