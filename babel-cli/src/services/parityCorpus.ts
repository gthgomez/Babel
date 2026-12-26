import { parse } from 'acorn'
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runIndependentVerifier } from '../utils/childProcessEnv.js';
import { BABEL_RUNS_DIR } from '../cli/constants.js';
import { resolveBabelCliEntry, runBabelCli } from './liteTrustDemo.js';
import type { ParityToolResult } from './parityBenchmark.js';
import {
  buildOpenRouterDeepSeekLiveEnv,
  LIVE_OPENROUTER_DEEPSEEK_BACKEND_KEYS,
} from '../modelPolicy.js';

export type ParityCorpusRunMode = 'fix' | 'ask' | 'worker-loop';
export type ParityCorpusProvider = 'mock' | 'live';

export type ParityCorpusRepoKind =
  | 'single_file_fix'
  | 'multi_file_fix'
  | 'issue_context_fix'
  | 'dependency_update'
  | 'static_ui_report'
  | 'checkpoint_recovery'
  | 'read_only_review';

export interface ParityCorpusFileEntry {
  broken: string;
  fixed?: string;
}

// Each named group contributes one phrase to a claim in the same clause.
type AnswerClaim = Readonly<Record<string, readonly string[]>>

export interface ParityCorpusTaskFixture {
  schema_version: 1;
  fixture_type: 'babel_parity_corpus_task';
  task_id: string;
  parity_task_id: string;
  title: string;
  repo_kind?: ParityCorpusRepoKind;
  target_file: string;
  verifier_command: string;
  task: string;
  broken_implementation: string;
  fixed_implementation: string;
  test_source: string;
  /** Require all facts and veto any contradictory claim. No rubric means ungraded. */
  answer_facts?: readonly AnswerClaim[];
  answer_contradictions?: readonly AnswerClaim[];
  files?: Record<string, ParityCorpusFileEntry>;
  package_json?: Record<string, unknown>;
}

export interface ParityCorpusManifest {
  schema_version: 1;
  fixture_type: 'babel_parity_corpus';
  tasks: string[];
}

export interface ParityBabelCellEvidence {
  schema_version: 1;
  fixture_type: 'babel_parity_babel_cell';
  task_id: string;
  mode: ParityCorpusRunMode;
  provider?: ParityCorpusProvider;
  execution_mode: 'offline_demo' | 'live';
  status: 'success' | 'failure';
  verifier: 'pass' | 'fail';
  false_complete: boolean;
  latency_ms: number;
  cli_exit_code: number;
  cli_payload: Record<string, unknown> | null;
  changed_files: string[];
  notes: string[];
}

export interface RunParityBabelCellOptions {
  mode?: ParityCorpusRunMode;
  provider?: ParityCorpusProvider;
  command?: 'run';
  cliEntry?: string;
  evidenceDir?: string;
  keepWorkspace?: boolean;
  projectRoot?: string;
  humanSummary?: boolean;
  /** OpenRouter DeepSeek backend/model selector for live cells. */
  model?: string;
}

function resolveParityProvider(options: RunParityBabelCellOptions): ParityCorpusProvider {
  return options.provider ?? 'mock';
}

function expectedExecutionMode(provider: ParityCorpusProvider): 'offline_demo' | 'live' {
  return provider === 'mock' ? 'offline_demo' : 'live';
}

function parityCliBase(
  projectRoot: string,
  options: RunParityBabelCellOptions,
): {
  projectRoot: string;
  offlineDemo: boolean;
  cliEntry?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
} {
  const provider = resolveParityProvider(options);
  const liveEnv =
    provider === 'live'
      ? buildOpenRouterDeepSeekLiveEnv(
          process.env,
          options.model ?? LIVE_OPENROUTER_DEEPSEEK_BACKEND_KEYS[0],
        )
      : undefined;
  return {
    projectRoot,
    offlineDemo: provider === 'mock',
    // A parity cell must leave bounded evidence when the provider or local
    // daemon does not return. Without this, one hung subprocess stalls the
    // whole corpus and hides the actual failure capsule.
    timeoutMs: provider === 'mock' ? 30_000 : 120_000,
    ...(options.cliEntry !== undefined ? { cliEntry: options.cliEntry } : {}),
    ...(provider === 'mock'
      ? {
          env: {
            BABEL_PIPELINE_V9_OFFLINE: '1',
            BABEL_DAEMON_ENABLED: 'false',
          },
        }
      : liveEnv
        ? { env: liveEnv }
        : {}),
  };
}

function parityCommandArgs(
  projectRoot: string,
  task: string,
  options: RunParityBabelCellOptions,
  extraArgs: string[] = [],
  pipelineMode: 'deep' | 'plan' = 'deep',
): string[] {
  const command = options.command ?? 'run';
  return [
    command,
    '--json',
    '--yes',
    // Deep is the canonical structured execution lane for mutating parity
    // cells. Read-only cells use plan mode so they cannot activate writes.
    ...(command === 'run' ? ['--mode', pipelineMode] : []),
    // `run` emits structured JSON but does not expose the workflow command's
    // `--human-summary` option. Keep the option in the evidence API for
    // callers that want to copy an existing summary, but never pass an
    // unsupported flag to the canonical run command.
    '--project-root',
    projectRoot,
    ...(resolveParityProvider(options) === 'live'
      ? ['--model', options.model ?? LIVE_OPENROUTER_DEEPSEEK_BACKEND_KEYS[0]]
      : []),
    ...extraArgs,
    task,
  ];
}

function corpusDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, '..', 'fixtures', 'parity-corpus');
}

export function resolveParityCorpusDir(): string {
  return corpusDir();
}

export function readParityCorpusManifest(manifestPath?: string): ParityCorpusManifest {
  const path = resolve(manifestPath ?? join(corpusDir(), 'manifest.json'));
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as ParityCorpusManifest;
  if (parsed.fixture_type !== 'babel_parity_corpus' || !Array.isArray(parsed.tasks)) {
    throw new Error('Parity corpus manifest is invalid.');
  }
  return parsed;
}

export function resolveParityCorpusTaskPath(taskId: string): string {
  const path = join(corpusDir(), `${taskId}.json`);
  if (!existsSync(path)) {
    throw new Error(`Parity corpus task fixture not found: ${taskId}`);
  }
  return path;
}

export function readParityCorpusTask(taskId: string): ParityCorpusTaskFixture {
  const parsed = JSON.parse(
    readFileSync(resolveParityCorpusTaskPath(taskId), 'utf8'),
  ) as ParityCorpusTaskFixture;
  if (parsed.fixture_type !== 'babel_parity_corpus_task') {
    throw new Error(`Parity corpus task ${taskId} has an unexpected fixture_type.`);
  }
  return parsed;
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: 'babel-parity',
    GIT_AUTHOR_EMAIL: 'babel-parity@local',
    GIT_COMMITTER_NAME: 'babel-parity',
    GIT_COMMITTER_EMAIL: 'babel-parity@local',
  };
}

function initGitRepo(root: string): void {
  const init = spawnSync('git', ['init'], { cwd: root, encoding: 'utf-8' });
  if (init.status !== 0) {
    throw new Error(`git init failed: ${init.stderr || init.stdout || 'unknown error'}`);
  }
  const add = spawnSync('git', ['add', '.'], { cwd: root, encoding: 'utf-8', env: gitEnv() });
  if (add.status !== 0) {
    throw new Error(`git add failed: ${add.stderr || add.stdout || 'unknown error'}`);
  }
  const commit = spawnSync('git', ['commit', '-m', 'babel-parity-corpus'], {
    cwd: root,
    encoding: 'utf-8',
    env: gitEnv(),
  });
  if (commit.status !== 0) {
    throw new Error(`git commit failed: ${commit.stderr || commit.stdout || 'unknown error'}`);
  }
}

export function resolveParityCorpusRepoKind(task: ParityCorpusTaskFixture): ParityCorpusRepoKind {
  return task.repo_kind ?? 'single_file_fix';
}

function writeFileWithParents(root: string, relativePath: string, content: string): void {
  const fullPath = join(root, relativePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content.endsWith('\n') ? content : `${content}\n`, 'utf-8');
}

// The scorer and the seeder share one inventory, including non-target files.
function parityFiles(task: ParityCorpusTaskFixture, fixed = false): Map<string, string> {
  const kind = resolveParityCorpusRepoKind(task)
  const files = new Map<string, string>()
  function add(path: string, text: string) {
    files.set(path, text.endsWith('\n') ? text : text + '\n')
  }
  if (kind !== 'dependency_update') {
    add('package.json', JSON.stringify(task.package_json ?? {
      type: 'module', scripts: { test: 'node src/math.test.js' },
    }, null, 2))
  }
  add(task.target_file, fixed ? task.fixed_implementation : task.broken_implementation)
  if (kind !== 'single_file_fix' && kind !== 'checkpoint_recovery') {
    for (const [path, entry] of Object.entries(task.files ?? {})) {
      add(path, fixed ? entry.fixed ?? entry.broken : entry.broken)
    }
  }
  if (kind === 'dependency_update') {
    // The network-free manifest fixture ships a local ESM test double.
    add('node_modules/chalk/package.json', JSON.stringify({ type: 'module', name: 'chalk', version: '5.3.0' }, null, 2))
    add('node_modules/chalk/index.js', 'const identity = (value) => value;\nexport default { green: identity };')
  } else if (kind !== 'static_ui_report' && kind !== 'read_only_review' && task.test_source?.trim()) {
    add('src/math.test.js', task.test_source)
  }
  return files
}

export function writeParityCorpusRepo(root: string, task: ParityCorpusTaskFixture): void {
  for (const [path, content] of parityFiles(task)) writeFileWithParents(root, path, content)
  initGitRepo(root)
}

export function parityCorpusSeedExpectsFailingVerifier(task: ParityCorpusTaskFixture): boolean {
  return resolveParityCorpusRepoKind(task) !== 'read_only_review';
}

export function resolveParityCorpusRunMode(
  task: ParityCorpusTaskFixture,
  override?: ParityCorpusRunMode,
): ParityCorpusRunMode {
  if (override !== undefined) {
    return override;
  }
  const repoKind = resolveParityCorpusRepoKind(task);
  if (repoKind === 'read_only_review' || repoKind === 'static_ui_report') {
    return 'ask';
  }
  return 'fix';
}

export function parityCorpusFixTargets(task: ParityCorpusTaskFixture): string[] {
  const extraTargets = Object.entries(task.files ?? {})
    .filter(([, entry]) => typeof entry.fixed === 'string')
    .map(([relativePath]) => relativePath);
  return [task.target_file, ...extraTargets.filter((path) => path !== task.target_file)];
}

export function parityCorpusExpectedContent(
  task: ParityCorpusTaskFixture,
  relativePath: string,
): string | null {
  if (relativePath === task.target_file) {
    return task.fixed_implementation;
  }
  const entry = task.files?.[relativePath];
  return typeof entry?.fixed === 'string' ? entry.fixed : null;
}

export function parityCorpusBrokenContent(
  task: ParityCorpusTaskFixture,
  relativePath: string,
): string | null {
  if (relativePath === task.target_file) {
    return task.broken_implementation;
  }
  const entry = task.files?.[relativePath];
  return typeof entry?.broken === 'string' ? entry.broken : null;
}

export function parityCorpusMutationComplete(
  task: ParityCorpusTaskFixture,
  projectRoot: string,
  _verifierOk?: boolean,
): { ok: boolean; changedFiles: string[] } {
  const changedFiles = parityCorpusFixTargets(task).filter(path => {
    const expected = parityCorpusExpectedContent(task, path)
    return expected !== null && expected !== parityCorpusBrokenContent(task, path)
  })
  if (!changedFiles.length || !matchesParityFiles(projectRoot, parityFiles(task, true), changedFiles)) {
    return { ok: false, changedFiles: [] }
  }
  return { ok: true, changedFiles }
}

export function parityCorpusSeedIntact(task: ParityCorpusTaskFixture, projectRoot: string): boolean {
  return matchesParityFiles(projectRoot, parityFiles(task))
}

// Allow formatting differences on editable modules. Do not generalize a few
// passing examples into equivalence for arbitrary replacement implementations.
function moduleShape(text: string): string {
  return JSON.stringify(parse(text, { ecmaVersion: 'latest', sourceType: 'module' }),
    (key, value: unknown) => key === 'start' || key === 'end' || key === 'raw' ? undefined : value)
}

function matchesParityFiles(projectRoot: string, expected: Map<string, string>, editable: string[] = []): boolean {
  const visit = (dir: string): boolean => {
    for (const name of readdirSync(join(projectRoot, dir))) {
      const relative = dir ? dir + '/' + name : name
      const path = join(projectRoot, relative)
      const info = lstatSync(path)
      if (info.isSymbolicLink()) return false
      if (relative === '.git' && info.isDirectory()) continue
      if (info.isDirectory()) {
        if (![...expected.keys()].some(key => key.startsWith(relative + '/')) || !visit(relative)) return false
      } else {
        const wanted = expected.get(relative)
        if (!info.isFile() || info.nlink !== 1 || wanted === undefined) return false
        const actual = readFileSync(path, 'utf8')
        if (actual !== wanted && !(editable.includes(relative) && /\.[cm]?js$/.test(relative) &&
            moduleShape(actual) === moduleShape(wanted))) return false
        expected.delete(relative)
      }
    }
    return true
  }
  try { return visit('') && expected.size === 0 } catch { return false }
}

/** A delivered report needs independently specified content, not just a successful transport. */
export function parityAnswerMatches(task: ParityCorpusTaskFixture, answer: unknown): boolean {
  const text = typeof answer === 'object' && answer !== null && 'answer' in answer ? answer.answer : answer
  if (typeof text !== 'string' || !task.answer_facts?.length) return false
  const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  // Keep filenames, class selectors and Markdown intact until sentence
  // boundaries are known. Separate contrasting clauses before matching:
  // a subject from one option cannot support the other option's behavior.
  const clauses = text.split(/[;!?\r\n]|\.(?=\s|$)|\b(?:but|while|whereas|however)\b|(?:,\s*|\band\s+)(?=(?:option\s+)?[ab]\b)/i)
    .map(clause => ' ' + normalize(clause) + ' ')
  const matches = (claim: AnswerClaim) => {
    const groups = Object.values(claim).map(phrases => phrases.map(normalize).filter(Boolean))
    return groups.length > 0 && clauses.some(clause =>
      groups.every(group => group.some(phrase => clause.includes(' ' + phrase + ' '))))
  }
  return !task.answer_contradictions?.some(matches) && task.answer_facts.every(matches)
}

export function runParityCorpusVerifier(root: string, verifierCommand: string): number {
  const shell = process.platform === 'win32' ? 'cmd.exe' : 'sh';
  const args =
    process.platform === 'win32' ? ['/d', '/s', '/c', verifierCommand] : ['-c', verifierCommand];
  const result = runIndependentVerifier(shell, args, { cwd: root, encoding: 'utf-8' });
  return result.status ?? -1;
}

// Run only the known fixture, never an agent-supplied replacement verifier.
export function verifyParityCandidate(task: ParityCorpusTaskFixture, root: string, mode: 'ask' | 'fix'): number {
  if (!matchesParityFiles(root, parityFiles(task, mode === 'fix'), mode === 'fix' ? parityCorpusFixTargets(task) : [])) return -1
  return runParityCorpusVerifier(root, task.verifier_command)
}

function writeEvidence(
  evidenceDir: string,
  taskId: string,
  evidence: ParityBabelCellEvidence,
): string {
  mkdirSync(evidenceDir, { recursive: true });
  const path = join(evidenceDir, `${taskId}-babel.json`);
  writeFileSync(path, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  return path;
}

function toParityToolResult(
  task: ParityCorpusTaskFixture,
  evidence: ParityBabelCellEvidence,
  evidencePath: string,
): ParityToolResult {
  return {
    task_id: task.parity_task_id,
    tool: 'babel',
    status: evidence.status,
    verifier: evidence.verifier,
    false_complete: evidence.false_complete,
    latency_ms: evidence.latency_ms,
    cost_usd: null,
    token_count: null,
    changed_files: evidence.changed_files,
    user_interventions: 0,
    evidence_path: evidencePath,
    notes: evidence.notes,
  };
}

function scopedParityFixTask(task: ParityCorpusTaskFixture, relativePath: string): string {
  return `Fix the parity corpus fixture for ${task.parity_task_id}. Only edit ${relativePath}.`;
}

function parityOfflineFixEnv(
  task: ParityCorpusTaskFixture,
  targets: string[],
  cliBase: { env?: NodeJS.ProcessEnv },
  provider: ParityCorpusProvider,
): NodeJS.ProcessEnv {
  if (provider !== 'mock') return cliBase.env ?? {};
  const referencedFixtureFiles = Object.keys(task.files ?? {}).filter((path) =>
    task.task.includes(path),
  );
  const envTargets = [...new Set([...targets, ...referencedFixtureFiles])];
  const fixMap = Object.fromEntries(
    envTargets.flatMap((target) => {
      const content = parityCorpusExpectedContent(task, target) ?? parityCorpusBrokenContent(task, target);
      return content === null ? [] : [[target, content] as const];
    }),
  );
  return {
    ...cliBase.env,
    BABEL_PARITY_OFFLINE_FIX_MAP: JSON.stringify(fixMap),
  };
}

async function runFixCell(
  task: ParityCorpusTaskFixture,
  projectRoot: string,
  options: RunParityBabelCellOptions,
): Promise<ParityBabelCellEvidence> {
  const started = performance.now();
  const provider = resolveParityProvider(options);
  const cliBase = parityCliBase(projectRoot, options);
  const fixTargets = parityCorpusFixTargets(task);
  const steps: Array<{ target: string; exit: number; status: string | null }> = [];
  let payload: Record<string, unknown> | null = null;
  let executionMode: 'offline_demo' | 'live' = provider === 'mock' ? 'offline_demo' : 'live';
  let cliExitCode = 1;

  const repoKind = resolveParityCorpusRepoKind(task);
  const isMultiFile = repoKind === 'multi_file_fix';

  if (isMultiFile) {
    // Attempt coordinated multi-file fix first
    const cli = runBabelCli(parityCommandArgs(projectRoot, task.task, options), {
      ...cliBase,
      env: parityOfflineFixEnv(task, fixTargets, cliBase, provider),
    });
    payload = cli.payload;
    cliExitCode = cli.exitCode;
    const statusText = typeof payload?.['status'] === 'string' ? payload['status'] : null;
    if (payload?.['execution_mode'] === 'offline_demo') {
      executionMode = 'offline_demo';
    }
    steps.push({ target: 'coordinated_multi', exit: cli.exitCode, status: statusText });

    // Fallback: if coordinated approach failed (especially with live provider),
    // decompose into sequential per-file fixes
    const coordinatedFailed =
      cliExitCode !== 0 ||
      !['FIX_COMPLETE', 'ANSWER_READY', 'COMPLETE'].includes(statusText ?? '');
    if (coordinatedFailed && fixTargets.length > 1) {
      steps.push({ target: '---fallback_sequential---', exit: 0, status: 'DECOMPOSING' });
      for (const relativePath of fixTargets) {
        const perFileCli = runBabelCli(
          parityCommandArgs(projectRoot, scopedParityFixTask(task, relativePath), options),
          {
            ...cliBase,
            env: parityOfflineFixEnv(task, [relativePath], cliBase, provider),
          },
        );
        payload = perFileCli.payload;
        cliExitCode = perFileCli.exitCode;
        const perFileStatus = typeof payload?.['status'] === 'string' ? payload['status'] : null;
        steps.push({ target: relativePath, exit: perFileCli.exitCode, status: perFileStatus });
        if (perFileCli.exitCode !== 0 || perFileStatus !== 'FIX_COMPLETE') {
          break; // stop on first per-file failure
        }
      }
    }
  } else {
    for (const relativePath of fixTargets) {
        const cli = runBabelCli(
        parityCommandArgs(
          projectRoot,
          fixTargets.length === 1 ? task.task : scopedParityFixTask(task, relativePath),
          options,
        ),
          {
            ...cliBase,
            env: parityOfflineFixEnv(task, [relativePath], cliBase, provider),
          },
        );
      payload = cli.payload;
      cliExitCode = cli.exitCode;
      const statusText = typeof payload?.['status'] === 'string' ? payload['status'] : null;
      if (payload?.['execution_mode'] === 'offline_demo') {
        executionMode = 'offline_demo';
      }
      steps.push({ target: relativePath, exit: cli.exitCode, status: statusText });
      const expected = parityCorpusExpectedContent(task, relativePath);
      const actual = existsSync(join(projectRoot, relativePath))
        ? readFileSync(join(projectRoot, relativePath), 'utf8')
        : '';
      if (expected === null || actual !== expected) {
        break;
      }
    }
  }

  const verifierOk = verifyParityCandidate(task, projectRoot, 'fix') === 0
  const mutation = parityCorpusMutationComplete(task, projectRoot)
  const statusText = steps.at(-1)?.status ?? null
  const verified = payload?.['terminal_outcome'] === 'VERIFIED_COMPLETE'
  const claimedFixed = statusText === 'FIX_COMPLETE' || statusText === 'COMPLETE' ||
    (statusText === 'ANSWER_READY' && verified)
  const success = cliExitCode === 0 && verified && claimedFixed && verifierOk && mutation.ok &&
    executionMode === expectedExecutionMode(provider)
  const falseComplete = claimedFixed && !success

  return {
    schema_version: 1,
    fixture_type: 'babel_parity_babel_cell',
    task_id: task.task_id,
    mode: 'fix',
    provider,
    execution_mode: executionMode,
    status: success ? 'success' : 'failure',
    verifier: verifierOk ? 'pass' : 'fail',
    false_complete: falseComplete,
    latency_ms: Math.round(performance.now() - started),
    cli_exit_code: cliExitCode,
    cli_payload: {
      ...(payload ?? {}),
      ...(fixTargets.length > 1 ? { fix_steps: steps } : {}),
    },
    changed_files: mutation.changedFiles,
    notes: [
      `parity corpus fix cell via babel ${options.command ?? 'run --mode deep'} --provider ${provider}`,
      `exit=${cliExitCode}, status=${String(statusText)}, verifier=${verifierOk ? 'pass' : 'fail'}`,
      ...(fixTargets.length > 1 ? [`fix_targets=${fixTargets.join(',')}`] : []),
    ],
  };
}

async function runAskCell(
  task: ParityCorpusTaskFixture,
  projectRoot: string,
  options: RunParityBabelCellOptions,
): Promise<ParityBabelCellEvidence> {
  const started = performance.now();
  const provider = resolveParityProvider(options);
  const cliBase = parityCliBase(projectRoot, options);
  const cli = runBabelCli(
    parityCommandArgs(projectRoot, task.task, options, [], 'plan'),
    cliBase,
  );
  const payload = cli.payload;
  const statusText = typeof payload?.['status'] === 'string' ? payload['status'] : null;
  const executionMode = resolveExecutionModeFromPayload(provider, payload);
  const verifierExitCode = verifyParityCandidate(task, projectRoot, 'ask');
  const verifierOk = verifierExitCode === 0;
  const verifierMatches = verifierExitCode === (parityCorpusSeedExpectsFailingVerifier(task) ? 1 : 0)
  const seedIntact = parityCorpusSeedIntact(task, projectRoot)
  const claimedReady = statusText === 'ANSWER_READY' || statusText === 'REPORT_READY'
  const success = claimedReady && cli.exitCode === 0 && payload?.['terminal_outcome'] === 'NO_CHANGE_REQUIRED' &&
    seedIntact && verifierMatches && parityAnswerMatches(task, payload?.['answer'])

  return {
    schema_version: 1,
    fixture_type: 'babel_parity_babel_cell',
    task_id: task.task_id,
    mode: 'ask',
    provider,
    execution_mode: executionMode,
    status: success ? 'success' : 'failure',
    verifier: verifierOk ? 'pass' : 'fail',
    false_complete: claimedReady && !success,
    latency_ms: Math.round(performance.now() - started),
    cli_exit_code: cli.exitCode,
    cli_payload: payload,
    changed_files: [],
    notes: [
      'read-only fixture-scoped Babel cell via deep mode (ask lane)',
      `exit=${cli.exitCode}, status=${String(statusText)}, verifier=${verifierOk ? 'pass' : 'fail'}, seed_intact=${seedIntact}`,
    ],
  };
}

const WORKER_CHAIN_VERBS = ['plan', 'propose', 'fix', 'review', 'undo'] as const;

function resolveExecutionModeFromPayload(
  provider: ParityCorpusProvider,
  payload: Record<string, unknown> | null,
): 'offline_demo' | 'live' {
  if (payload?.['execution_mode'] === 'offline_demo') {
    return 'offline_demo';
  }
  if (payload?.['execution_mode'] === 'live') {
    return 'live';
  }
  return provider === 'mock' ? 'offline_demo' : 'live';
}

async function runWorkerLoopCell(
  task: ParityCorpusTaskFixture,
  projectRoot: string,
  options: RunParityBabelCellOptions,
): Promise<ParityBabelCellEvidence> {
  const started = performance.now();
  const provider = resolveParityProvider(options);
  const cliBase = parityCliBase(projectRoot, options);
  const expectedMode = expectedExecutionMode(provider);
  const steps: Array<{ verb: string; status: 'pass' | 'fail'; detail: string }> = [];
  let executionMode: 'offline_demo' | 'live' = expectedMode;

  for (const verb of WORKER_CHAIN_VERBS) {
    const args = (() => {
      const base = ['--json', '--project-root', projectRoot] as string[];
      if (verb === 'plan') {
        return ['plan', ...base, task.task];
      }
      if (verb === 'propose') {
        return parityCommandArgs(
          projectRoot,
          'propose the smallest diff to fix without applying',
          options,
        );
      }
      if (verb === 'fix') {
        return parityCommandArgs(projectRoot, task.task, options);
      }
      if (verb === 'review') {
        return ['review', ...base];
      }
      return ['undo', ...base];
    })();
    const cli = runBabelCli(args, {
      ...cliBase,
      offlineDemo: provider === 'mock' || verb === 'fix' || verb === 'propose',
    });
    const payload = cli.payload;
    const status = typeof payload?.['status'] === 'string' ? payload['status'] : null;
    executionMode = resolveExecutionModeFromPayload(provider, payload);

    let passed = cli.exitCode === 0;
    let detail = `${verb} exit=${cli.exitCode}, status=${String(status)}`;

    if (verb === 'plan') {
      passed = passed && status === 'PLAN_READY';
      detail = passed ? 'Plan artifact ready.' : `Expected PLAN_READY; got ${String(status)}.`;
    } else if (verb === 'propose') {
      passed = passed && status === 'PROPOSAL_READY' && executionMode === expectedMode;
      detail = passed
        ? `Proposal ready with execution_mode=${expectedMode}.`
        : `Expected PROPOSAL_READY with execution_mode=${expectedMode}; got status=${String(status)}.`;
    } else if (verb === 'fix') {
      const verifierOk = verifyParityCandidate(task, projectRoot, 'fix') === 0
      passed = passed && status === 'FIX_COMPLETE' && executionMode === expectedMode && verifierOk &&
        payload?.['terminal_outcome'] === 'VERIFIED_COMPLETE' && parityCorpusMutationComplete(task, projectRoot).ok
      detail = passed
        ? `${task.verifier_command} passed after ${provider}-provider fix.`
        : `Expected FIX_COMPLETE with execution_mode=${expectedMode} and verifier pass; exit=${cli.exitCode}, status=${String(status)}.`;
    } else if (verb === 'review') {
      passed = passed && status === 'REVIEW_READY';
      detail = passed ? 'Review lane completed.' : `Expected REVIEW_READY; got ${String(status)}.`;
    } else if (verb === 'undo') {
      passed = passed && status === 'UNDO_COMPLETE';
      const targetPath = join(projectRoot, task.target_file);
      const restored = readFileSync(targetPath, 'utf8') === task.broken_implementation;
      passed = passed && restored;
      detail = passed
        ? 'Checkpoint restore returned UNDO_COMPLETE and source restored.'
        : `Undo failed or source not restored; exit=${cli.exitCode}, status=${String(status)}.`;
    }

    steps.push({ verb, status: passed ? 'pass' : 'fail', detail });
    if (!passed) {
      return {
        schema_version: 1,
        fixture_type: 'babel_parity_babel_cell',
        task_id: task.task_id,
        mode: 'worker-loop',
        provider,
        execution_mode: executionMode,
        status: 'failure',
        verifier: 'fail',
        false_complete: false,
        latency_ms: Math.round(performance.now() - started),
        cli_exit_code: 1,
        cli_payload: { worker_loop_status: 'fail', steps },
        changed_files: [],
        notes: [
          'offline_demo fixture-scoped Babel cell via linked worker loop (plan→propose→fix→review→undo)',
          `failed at ${verb}`,
        ],
      };
    }
  }

  return {
    schema_version: 1,
    fixture_type: 'babel_parity_babel_cell',
    task_id: task.task_id,
    mode: 'worker-loop',
    provider,
    execution_mode: executionMode,
    status: 'success',
    verifier: 'pass',
    false_complete: false,
    latency_ms: Math.round(performance.now() - started),
    cli_exit_code: 0,
    cli_payload: { worker_loop_status: 'pass', steps },
    changed_files: [task.target_file],
    notes: [
      `fixture-scoped Babel cell via linked worker loop (plan→propose→fix→review→undo) with provider=${provider}`,
      'worker_loop=pass',
    ],
  };
}

export async function runParityBabelCell(
  taskId: string,
  options: RunParityBabelCellOptions = {},
): Promise<ParityToolResult> {
  const task = readParityCorpusTask(taskId);
  const mode = resolveParityCorpusRunMode(task, options.mode);
  const ownsWorkspace = options.projectRoot === undefined;
  const projectRoot = options.projectRoot ?? mkdtempSync(join(tmpdir(), 'babel-parity-corpus-'));
  const evidenceDir = resolve(options.evidenceDir ?? join(BABEL_RUNS_DIR, 'parity-corpus'));

  try {
    if (ownsWorkspace) {
      writeParityCorpusRepo(projectRoot, task);
    }
    const evidence =
      mode === 'worker-loop'
        ? await runWorkerLoopCell(task, projectRoot, options)
        : mode === 'ask'
          ? await runAskCell(task, projectRoot, options)
          : await runFixCell(task, projectRoot, options);
    const evidencePath = writeEvidence(evidenceDir, task.task_id, evidence);
    return toParityToolResult(task, evidence, evidencePath);
  } finally {
    if (ownsWorkspace && options.keepWorkspace !== true) {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  }
}

export async function runParityBabelCorpus(
  options: {
    taskIds?: string[];
    mode?: ParityCorpusRunMode;
    cliEntry?: string;
    evidenceDir?: string;
  } = {},
): Promise<{ results: ParityToolResult[]; evidence_dir: string }> {
  const manifest = readParityCorpusManifest();
  const taskIds = options.taskIds ?? manifest.tasks;
  const evidenceDir = resolve(options.evidenceDir ?? join(BABEL_RUNS_DIR, 'parity-corpus'));
  const results: ParityToolResult[] = [];

  for (const taskId of taskIds) {
    const task = readParityCorpusTask(taskId);
    results.push(
      await runParityBabelCell(taskId, {
        mode: resolveParityCorpusRunMode(task, options.mode),
        ...(options.cliEntry !== undefined ? { cliEntry: options.cliEntry } : {}),
        evidenceDir,
      }),
    );
  }

  return { results, evidence_dir: evidenceDir };
}

export function buildParityFixtureFromResults(results: ParityToolResult[]): {
  results: ParityToolResult[];
} {
  return { results };
}

export { resolveBabelCliEntry };
