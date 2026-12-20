import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { SESSION_EVENTS_FILENAME } from '../agent/sessionEventSchema.js';
import { THREAD_EVENT_LOG_FILENAME } from '../agent/threadEventLog.js';
import { BABEL_RUNS_DIR } from '../cli/constants.js';
import { chatSessionsDir } from '../cli/runsLayout.js';
import { findLatestRunPointer, runMatchesProjectScope } from '../pipeline/runPointers.js';
import { inspectSessionEventLogFromDir } from '../agent/sessionEvents.js';
import { loadThreadEventLogFromDir, resolveSavedRepoRootFromLog, validateRepoIdentityOnResume, resolveRepoIdentityOnResume } from '../agent/threadEventLog.js';
import { resolveAgentTarget } from './targetResolver.js';
import type { TerminalOutcome } from '../schemas/agentContracts.js';
import type { UserFacingStatus } from '../cli/userFacingStatus.js';
import { readDurableTerminalTruth } from './durableTerminalTruth.js';
import {
  SCHEMA_FAILURE_LEDGER_FILENAME,
  SCHEMA_LEARNING_DIR,
  SCHEMA_SHADOW_HINTS_FILENAME,
} from './schemaFailureLedger.js';

export type RecoveryClassification =
  | 'retry_same_command'
  | 'retry_with_schema_repair'
  | 'continue_from_plan'
  | 'rerun_verifier'
  | 'requires_user_decision';

export interface RecoverySummary {
  status: 'CONTINUE_READY' | 'NO_LATEST_RUN' | 'RUN_NOT_FOUND';
  run_dir: string | null;
  classification: RecoveryClassification | null;
  retryable: boolean;
  reason: string;
  next_command: string | null;
  available_artifacts: Record<string, string>;
  missing_artifacts: string[];
  evidence: {
    terminal_status: string | null;
    execution_status: string | null;
    failure_capsule_id: string | null;
  };
  terminal_outcome: TerminalOutcome | null;
  user_status: UserFacingStatus | 'ready';
  exit_code: number | null;
  next: string[];
}

export interface RecoveryArtifactRef {
  key: string;
  filename: string;
  path: string;
}

export interface MissingRecoveryArtifactRef {
  key: string;
  filename: string;
}

export interface RecoveryAssessment {
  status: 'CONTINUE_READY' | 'NO_LATEST_RUN' | 'RUN_NOT_FOUND';
  run_dir: string | null;
  resolved_from: 'latest' | 'run_dir' | 'run' | 'none';
  classification: RecoveryClassification | null;
  retryable: boolean;
  reason: string;
  next_action: string;
  next_command: string | null;
  available_artifacts: RecoveryArtifactRef[];
  missing_artifacts: MissingRecoveryArtifactRef[];
  terminal_status_summary: Record<string, unknown> | null;
  execution_report: Record<string, unknown> | null;
  failure_capsule: Record<string, unknown> | null;
  failure_code: string | null;
  failed_command: string | null;
  /** Canonical durable terminal outcome shared by CLI/inspect/TUI surfaces. */
  terminal_outcome: TerminalOutcome | null;
  user_status: UserFacingStatus | 'ready';
  exit_code: number | null;
}

export interface RecoveryAssessmentOptions {
  run?: string;
  runDir?: string;
  run_dir?: string;
  runsDir?: string;
  project?: string;
  projectRoot?: string;
}

function readJson(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) {
    return null;
  }
  try {
    // Lightweight integrity check: reject empty or trivially small files
    // as corrupt rather than silently consuming them.
    if (statSync(path).size < 10) {
      return null;
    }
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function unwrapFailureCapsule(
  capsule: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!capsule) {
    return null;
  }
  const nested = capsule['capsule'];
  if (nested !== null && typeof nested === 'object' && !Array.isArray(nested)) {
    return {
      ...capsule,
      ...(nested as Record<string, unknown>),
    };
  }
  return capsule;
}

interface LatestRunCandidate {
  runDir: string;
  activityMs: number;
}

function chatRunMatchesProjectRoot(runDir: string, projectRoot: string): boolean {
  let bound = false;
  const session = inspectSessionEventLogFromDir(runDir);
  if (session.kind === 'valid') {
    const submitted = [...session.log.events].reverse().find(event => event.kind === 'user_submitted');
    if (submitted?.kind === 'user_submitted' && submitted.project_root !== undefined) {
      if (!resolveRepoIdentityOnResume(submitted.project_root, projectRoot).ok) return false;
      bound = true;
    }
  }
  try {
    const thread = loadThreadEventLogFromDir(runDir);
    if (thread) {
      const savedRoot = resolveSavedRepoRootFromLog(thread);
      if (savedRoot !== null) {
        if (!validateRepoIdentityOnResume(thread, projectRoot).ok) return false;
        bound = true;
      } else if (thread.events.some(event => event.kind === 'turn_started')) return false;
    }
  } catch {
    // Another valid journal can establish which project must inspect this
    // corrupt run. Durable terminal truth still reports the corruption.
  }
  return bound;
}

function findLatestChatRun(runsDir: string, projectRoot?: string): LatestRunCandidate | null {
  const chatRoot = chatSessionsDir(runsDir);
  try {
    if (!lstatSync(chatRoot, { throwIfNoEntry: false })?.isDirectory()) return null;
    const candidates: LatestRunCandidate[] = [];
    for (const entry of readdirSync(chatRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const runDir = join(chatRoot, entry.name);
      let activityMs = 0;
      for (const name of [SESSION_EVENTS_FILENAME, THREAD_EVENT_LOG_FILENAME]) {
        const journal = lstatSync(join(runDir, name), { throwIfNoEntry: false });
        if (journal && (!journal.isFile() || journal.size > 0)) activityMs = Math.max(activityMs, journal.mtimeMs);
      }
      if (activityMs > 0) candidates.push({ runDir, activityMs });
    }
    candidates.sort((a, b) => b.activityMs - a.activityMs || a.runDir.localeCompare(b.runDir));
    // An empty valid journal can exist before the first task (e.g. a branch).
    // Corrupt journals still carry fail-closed truth and must not expose an
    // older success merely because the newest journal is unreadable.
    return candidates.find(({ runDir }) => (!projectRoot || chatRunMatchesProjectRoot(runDir, projectRoot)) &&
      readDurableTerminalTruth(runDir).turn_state !== 'none') ?? null;
  } catch {
    return null;
  }
}

function resolveLatestByMtime(runsDir: string, projectRoot?: string): LatestRunCandidate | null {
  if (!existsSync(runsDir)) return null;
  const candidates = readdirSync(runsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(runsDir, entry.name))
    .filter((path) => ['01_manifest.json', '04_execution_report.json',
      'terminal_status_summary.json', SESSION_EVENTS_FILENAME, THREAD_EVENT_LOG_FILENAME]
      .some((name) => existsSync(join(path, name))))
    .map(runDir => ({ runDir, activityMs: statSync(runDir).mtimeMs }))
    .sort((a, b) => b.activityMs - a.activityMs || a.runDir.localeCompare(b.runDir));
  return candidates.find(({runDir}) => !projectRoot || runMatchesProjectScope(runDir, undefined, projectRoot)) ?? null;
}

/** Resolve the current workspace target for project-scoped recovery. */
export function resolveRecoveryProjectRoot(project?: string, projectRoot?: string): string | undefined {
  const root = projectRoot ?? process.env['BABEL_PROJECT_ROOT'];
  return root !== undefined ? resolve(root) : project ? resolveAgentTarget({ project, recoveryByName: true }).targetRoot : undefined;
}

/** Select the canonical evidence run and its durable activity time. */
export function latestEvidenceRun(runsDir = BABEL_RUNS_DIR, project?: string, projectRoot?: string): LatestRunCandidate | null {
  const retained = findLatestRunPointer(runsDir, project, projectRoot);
  const pointer = retained ? { runDir: retained.pointer.run_dir, activityMs: retained.activityMs } : null;
  // A Chat journal on disk does not establish the caller's named project.
  if (project) return pointer;
  const chat = findLatestChatRun(runsDir, projectRoot);
  if (chat && (!pointer || chat.activityMs >= pointer.activityMs)) return chat;
  return pointer ?? resolveLatestByMtime(runsDir, projectRoot);
}

export function resolveLatestEvidenceRunDir(runsDir: string, project?: string, projectRoot?: string): string | null {
  return latestEvidenceRun(runsDir, project, projectRoot)?.runDir ?? null;
}

export interface RecoveryRunReferenceOptions {
  /** Restrict `latest` resolution to one project's pointer; never cross-project. */
  project?: string;
  /** Physical project scope selected by the caller, when known. */
  projectRoot?: string;
  /** Runs directory to read pointers from (defaults to BABEL_RUNS_DIR). */
  runsDir?: string;
}

export function resolveRecoveryRunDir(
  reference: string,
  options: RecoveryRunReferenceOptions = {},
): string | null {
  if (reference === 'latest') {
    const runsDir = options.runsDir ?? BABEL_RUNS_DIR;
    return resolveLatestEvidenceRunDir(runsDir, options.project, options.projectRoot);
  }
  return isAbsolute(reference) ? reference : resolve(reference);
}

function loadRecoveryEvidence(runDir: string) {
  const truth = readDurableTerminalTruth(runDir);
  const legacy = truth.turn_state === 'none';
  const belongsToTurn = (artifact: Record<string, unknown> | null): boolean =>
    legacy || (truth.finished && truth.turn_id !== null && artifact?.['turn_id'] === truth.turn_id);
  const terminalRecord = readJson(join(runDir, 'terminal_status_summary.json'));
  const terminal = belongsToTurn(terminalRecord) ? terminalRecord : null;
  const executionRecord = readJson(join(runDir, '04_execution_report.json'));
  const execution = belongsToTurn(executionRecord) ? executionRecord : null;
  const explicitPath = typeof terminal?.['failure_capsule_path'] === 'string'
    ? terminal['failure_capsule_path']
    : null;
  const candidates = new Set([
    ...(explicitPath ? [explicitPath] : []),
    join(runDir, '12_pre_execution_failure_capsule.json'),
    join(runDir, '12_repair_failure_capsule_attempt_1.json'),
    ...readdirSync(runDir)
      .filter((name) => /failure_capsule.*\.json$/i.test(name))
      .map((name) => join(runDir, name)),
  ]);
  for (const path of candidates) {
    const capsule = unwrapFailureCapsule(readJson(path));
    if (capsule && (belongsToTurn(capsule) ||
      (path === explicitPath && capsule['turn_id'] === undefined))) {
      return { truth, terminal, execution, capsulePath: path, capsule };
    }
  }
  return { truth, terminal, execution, capsulePath: null, capsule: null };
}

function sanitizeTerminalSummary(
  terminal: Record<string, unknown> | null,
  availableCapsulePath: string | null,
): Record<string, unknown> | null {
  if (!terminal) {
    return null;
  }
  return {
    ...terminal,
    failure_capsule_path: availableCapsulePath,
  };
}

function classifyRecovery(input: {
  terminal: Record<string, unknown> | null;
  execution: Record<string, unknown> | null;
  capsule: Record<string, unknown> | null;
  hasManualPlan: boolean;
}): {
  classification: RecoveryClassification;
  reason: string;
  retryable: boolean;
  nextCommand: string;
} {
  const terminalStatus = String(input.terminal?.['status'] ?? '');
  const executionStatus = String(input.execution?.['status'] ?? '');
  const capsuleCategory = String(
    input.capsule?.['category'] ?? input.capsule?.['reason_category'] ?? '',
  );
  const capsuleFailureCode = String(input.capsule?.['failure_code'] ?? '');
  const terminalReason = String(
    input.terminal?.['reason_category'] ?? input.terminal?.['condition_summary'] ?? '',
  );
  const executionCondition = JSON.stringify(input.execution?.['pipeline_error'] ?? '');
  const capsuleRetryable =
    typeof input.capsule?.['retryable'] === 'boolean'
      ? (input.capsule['retryable'] as boolean)
      : null;
  // Match patterns against specific structured fields instead of a
  // concatenated blob. Narrow regexes prevent false positives where
  // unrelated fields coincidentally contain substrings like "test" or
  // "manual" (e.g., in serialized error messages or stack traces).
  const fieldHas = (pattern: RegExp, ...fs: (string | undefined | null)[]): boolean =>
    fs.some((f) => typeof f === 'string' && pattern.test(f));

  if (fieldHas(/repository root changed|repository identity|physical identity cannot be established/i,
    terminalReason, executionCondition, String(input.terminal?.['error'] ?? ''))) {
    return { classification: 'requires_user_decision', retryable: false,
      reason: 'Open the session in its original repository or start a new session in this repository.',
      nextCommand: 'babel run "<task>" --mode chat' };
  }

  if (capsuleCategory === 'opencode_go_read_terminal' && capsuleRetryable === false) {
    const action = input.capsule?.['next_recommended_operator_action'];
    return {
      classification: 'requires_user_decision',
      retryable: false,
      reason: typeof action === 'string' ? action : 'Inspect the retained OpenCode Go run before starting a new request.',
      nextCommand: 'babel continue "<run_dir>" --inspect-only',
    };
  }

  // (1) User-decision checks — approval, permission, ambiguous contracts
  if (
    fieldHas(
      /APPROVAL_REQUIRED|permission|blocked|requires_user|AMBIGUOUS|exact_contract_failure|dependency installation requires explicit approval/i,
      terminalStatus,
      terminalReason,
      capsuleCategory,
      capsuleFailureCode,
      executionStatus,
    )
  ) {
    return {
      classification: 'requires_user_decision',
      reason:
        'The next step needs a user decision such as approval, credentials, or a policy choice.',
      retryable: false,
      nextCommand: fieldHas(
        /approval|dependency installation/i,
        terminalStatus,
        terminalReason,
        capsuleFailureCode,
      )
        ? 'babel approvals list --status pending'
        : 'babel continue latest',
    };
  }
  // (2) Schema/provider failures — Zod, JSON, invalid schema
  if (
    fieldHas(
      /schema|PROVIDER_SCHEMA_INVALID|invalid json|zod/i,
      terminalStatus,
      capsuleFailureCode,
      executionStatus,
    )
  ) {
    return {
      classification: 'retry_with_schema_repair',
      reason: 'Provider output failed a structured schema before the task could finish.',
      retryable: capsuleRetryable ?? true,
      nextCommand: 'babel continue "<run_dir>" --inspect-only',
    };
  }
  // (3) Network/provider timeouts and transient errors — keep narrow
  if (
    fieldHas(
      /provider_timeout|request timeout|network error|fetch failed|HTTP 408|HTTP 429|HTTP 5\d\d/i,
      capsuleFailureCode,
      executionCondition,
    )
  ) {
    return {
      classification: 'retry_same_command',
      reason:
        'The provider or network failed before the task could finish; retry the same command or choose another model tier.',
      retryable: capsuleRetryable ?? true,
      nextCommand: 'babel continue "<run_dir>" --inspect-only',
    };
  }
  // (4) Manual bridge / plan continuation — match only terminal/manual fields
  if (
    fieldHas(/MANUAL_BRIDGE_REQUIRED|manual/i, terminalStatus, executionStatus) ||
    input.hasManualPlan
  ) {
    return {
      classification: 'continue_from_plan',
      reason: 'A plan artifact is available or the run paused for plan continuation.',
      retryable: true,
      nextCommand: 'babel continue "<run_dir>" --inspect-only',
    };
  }
  // (5) Verifier failure — match verifier-specific fields only, not generic "test"
  if (
    fieldHas(
      /VERIFIER_FAILED|REQUIRED_VERIFIER|verifier/i,
      terminalStatus,
      terminalReason,
      capsuleFailureCode,
    )
  ) {
    return {
      classification: 'rerun_verifier',
      reason: 'The run reached verification and needs the verifier result addressed or rerun.',
      retryable: capsuleRetryable ?? true,
      nextCommand: 'babel continue "<run_dir>" --inspect-only',
    };
  }
  return {
    classification: 'retry_same_command',
    reason:
      'No specialized recovery path was detected; retrying the same user command is the safest next action.',
    retryable: capsuleRetryable ?? true,
    nextCommand: 'babel continue "<run_dir>" --inspect-only',
  };
}

function addArtifact(
  available: RecoveryArtifactRef[],
  missing: MissingRecoveryArtifactRef[],
  key: string,
  path: string,
): boolean {
  const filename = path.split(/[\\/]/).pop() ?? path;
  if (existsSync(path)) {
    available.push({ key, filename, path });
    return true;
  }
  missing.push({ key, filename });
  return false;
}

function addOptionalArtifact(available: RecoveryArtifactRef[], key: string, path: string): boolean {
  if (!existsSync(path)) {
    return false;
  }
  const filename = path.split(/[\\/]/).pop() ?? path;
  available.push({ key, filename, path });
  return true;
}

function resolveAssessmentRunDir(options: RecoveryAssessmentOptions): {
  runDir: string | null;
  resolvedFrom: RecoveryAssessment['resolved_from'];
} {
  const direct = options.runDir ?? options.run_dir;
  if (direct) {
    return { runDir: isAbsolute(direct) ? direct : resolve(direct), resolvedFrom: 'run_dir' };
  }
  if (options.run && options.run !== 'latest') {
    return {
      runDir: isAbsolute(options.run) ? options.run : resolve(options.run),
      resolvedFrom: 'run',
    };
  }
  const latest = resolveRecoveryRunDir('latest', options);
  return { runDir: latest, resolvedFrom: latest ? 'latest' : 'none' };
}

export function buildRecoveryAssessment(
  options: RecoveryAssessmentOptions = {},
): RecoveryAssessment {
  const { runDir, resolvedFrom } = resolveAssessmentRunDir(options);
  return assessRecoveryRun(runDir, resolvedFrom);
}

/** Assess a run whose identity has already been selected. */
export function assessRecoveryRun(runDir: string | null, resolvedFrom: RecoveryAssessment['resolved_from']): RecoveryAssessment {
  if (!runDir) {
    return {
      status: 'NO_LATEST_RUN',
      run_dir: null,
      resolved_from: 'none',
      classification: null,
      retryable: false,
      reason: 'No latest Babel run pointer or run directory was found.',
      next_action: 'Run a Babel command first, then retry continue latest.',
      next_command: null,
      available_artifacts: [],
      missing_artifacts: [
        { key: 'terminal_status_summary', filename: 'terminal_status_summary.json' },
        { key: 'execution_report', filename: '04_execution_report.json' },
      ],
      terminal_status_summary: null,
      execution_report: null,
      failure_capsule: null,
      failure_code: null,
      failed_command: null,
      terminal_outcome: null,
      user_status: 'ready',
      exit_code: null,
    };
  }
  if (!existsSync(runDir)) {
    return {
      status: 'RUN_NOT_FOUND',
      run_dir: runDir,
      resolved_from: resolvedFrom,
      classification: null,
      retryable: false,
      reason: 'The requested run directory does not exist.',
      next_action: 'Check the run path or use continue latest.',
      next_command: null,
      available_artifacts: [],
      missing_artifacts: [{ key: 'run_dir', filename: runDir }],
      terminal_status_summary: null,
      execution_report: null,
      failure_capsule: null,
      failure_code: null,
      failed_command: null,
      terminal_outcome: null,
      user_status: 'ready',
      exit_code: null,
    };
  }

  const available: RecoveryArtifactRef[] = [];
  const missing: MissingRecoveryArtifactRef[] = [];
  const terminalPath = join(runDir, 'terminal_status_summary.json');
  const executionPath = join(runDir, '04_execution_report.json');
  const planPath = join(runDir, '02_swe_plan.json');
  const manualPlanPath = join(runDir, 'manual', 'plan.json');
  addArtifact(available, missing, 'terminal_status_summary', terminalPath);
  addArtifact(available, missing, 'execution_report', executionPath);
  const schemaFailureLedgerPath = join(runDir, SCHEMA_FAILURE_LEDGER_FILENAME);
  const shadowHintsPath = join(dirname(runDir), SCHEMA_LEARNING_DIR, SCHEMA_SHADOW_HINTS_FILENAME);
  addOptionalArtifact(available, 'schema_failure_ledger', schemaFailureLedgerPath);
  addOptionalArtifact(available, 'schema_shadow_hints', shadowHintsPath);
  const { truth: terminalTruth, terminal, execution, capsulePath, capsule } =
    loadRecoveryEvidence(runDir);
  // The durable turn journal is authoritative for the current turn. A stale
  // summary or telemetry file may describe an earlier turn; it must not close
  // a newer admitted turn that has no terminal record (BL-14).
  const truthEstablishesTurn = terminalTruth.turn_state !== 'none';
  const effectiveTerminal = truthEstablishesTurn
    ? {
        ...terminal,
        status: terminalTruth.outcome ?? terminalTruth.status ?? 'UNKNOWN',
        ...(terminalTruth.outcome !== null
          ? { terminal_outcome: terminalTruth.outcome }
          : {}),
        ...(terminalTruth.reason_code !== null
          ? { reason_category: terminalTruth.reason_code }
          : {}),
      }
    : terminal ??
      (terminalTruth.status !== null || terminalTruth.outcome !== null
        ? {
            status: terminalTruth.status ?? terminalTruth.outcome ?? 'UNKNOWN',
            ...(terminalTruth.outcome !== null
              ? { terminal_outcome: terminalTruth.outcome }
              : {}),
            ...(terminalTruth.reason_code !== null
              ? { reason_category: terminalTruth.reason_code }
              : {}),
          }
        : null);
  if (truthEstablishesTurn && !terminalTruth.finished) {
    const inspectCommand = `babel continue "${runDir}" --inspect-only`;
    const unknownState = terminalTruth.turn_state === 'unknown';
    const activeState = terminalTruth.turn_state === 'active';
    return {
      status: 'CONTINUE_READY',
      run_dir: runDir,
      resolved_from: resolvedFrom,
      classification: unknownState || activeState ? 'requires_user_decision' : 'retry_same_command',
      retryable: !unknownState && !activeState,
      reason: unknownState
        ? 'The durable turn state could not be read; the latest outcome is unknown.'
        : terminalTruth.turn_state === 'submitted'
          ? 'The newest turn was submitted but never admitted; no terminal outcome was recorded.'
          : 'The newest turn started but has no terminal record; it may still be active. Wait for it to settle or inspect the retained state before continuing.',
      next_action: `Inspect the retained state before continuing: ${inspectCommand}`,
      next_command: inspectCommand,
      available_artifacts: available,
      missing_artifacts: missing,
      terminal_status_summary: null,
      execution_report: execution,
      failure_capsule: null,
      failure_code: null,
      failed_command: null,
      terminal_outcome: null,
      user_status: terminalTruth.user_status,
      exit_code: null,
    };
  }
  if (capsulePath && capsule) {
    available.push({
      key: 'failure_capsule',
      filename: capsulePath.split(/[\\/]/).pop() ?? capsulePath,
      path: capsulePath,
    });
  } else if (
    (effectiveTerminal !== null || execution !== null) &&
    effectiveTerminal?.['status'] !== 'COMPLETE' &&
    effectiveTerminal?.['status'] !== 'COMPLETE_NO_MODIFICATION' &&
    effectiveTerminal?.['status'] !== 'READ_ONLY_NO_MODIFICATION' &&
    effectiveTerminal?.['status'] !== 'ANSWER_READY' &&
    effectiveTerminal?.['status'] !== 'SMALL_FIX_COMPLETE'
  ) {
    missing.push({ key: 'failure_capsule', filename: 'failure capsule' });
  }
  const hasPlan = existsSync(planPath) || existsSync(manualPlanPath);
  if (existsSync(planPath)) {
    available.push({ key: 'swe_plan', filename: '02_swe_plan.json', path: planPath });
  }
  if (existsSync(manualPlanPath)) {
    available.push({ key: 'manual_plan', filename: 'plan.json', path: manualPlanPath });
  }

  const recovery = classifyRecovery({
    terminal: effectiveTerminal,
    execution,
    capsule,
    hasManualPlan: hasPlan,
  });
  const failureCode =
    typeof capsule?.['failure_code'] === 'string' ? capsule['failure_code'] : null;
  const failedCommand =
    typeof terminal?.['failed_command'] === 'string'
      ? terminal['failed_command']
      : typeof capsule?.['failed_command'] === 'string'
        ? capsule['failed_command']
        : null;
  // A retained Plan can be inspected without replaying it or authorizing Apply.
  const litePlanPath = join(runDir, 'plan.md');
  const liteManifest = execution?.['stage_status'] === 'PLAN_COMPLETE' && !capsule
    ? readJson(join(runDir, 'manifest.json')) : null;
  const retainedPlan = !truthEstablishesTurn && !terminal && execution?.['status'] === 'PLAN_READY' &&
    liteManifest?.['command'] === 'plan' && liteManifest['status'] === 'PLAN_READY' &&
    liteManifest['run_id'] === basename(runDir) && existsSync(litePlanPath);
  if (terminalTruth.success || retainedPlan) {
    if (retainedPlan) addOptionalArtifact(available, 'lite_plan', litePlanPath);
    return {
      status: 'CONTINUE_READY',
      run_dir: runDir,
      resolved_from: resolvedFrom,
      classification: null,
      retryable: false,
      reason: retainedPlan ? 'The selected Plan has a retained result.' : 'The latest run already completed successfully.',
      next_action: retainedPlan ? 'Inspect the retained plan.md.' : 'No continuation needed.',
      next_command: null,
      available_artifacts: available,
      missing_artifacts: missing,
      terminal_status_summary: sanitizeTerminalSummary(effectiveTerminal, null),
      execution_report: execution,
      failure_capsule: null,
      failure_code: null,
      failed_command: null,
      terminal_outcome: terminalTruth.outcome,
      user_status: retainedPlan ? 'success' : terminalTruth.user_status,
      exit_code: retainedPlan ? 0 : terminalTruth.exit_code,
    };
  }
  if (
    terminalTruth.outcome === 'UNVERIFIED_PATCH' &&
    recovery.classification === 'retry_same_command' &&
    capsule === null &&
    failureCode === null &&
    failedCommand === null
  ) {
    const inspectCommand = `babel continue "${runDir}" --inspect-only`;
    return {
      status: 'CONTINUE_READY',
      run_dir: runDir,
      resolved_from: resolvedFrom,
      classification: null,
      retryable: false,
      reason: 'The latest run ended without authoritative verification.',
      next_action: `Review the retained patch and verification evidence: ${inspectCommand}`,
      next_command: inspectCommand,
      available_artifacts: available,
      missing_artifacts: missing,
      terminal_status_summary: sanitizeTerminalSummary(effectiveTerminal, capsulePath && capsule ? capsulePath : null),
      execution_report: execution,
      failure_capsule: capsule,
      failure_code: failureCode,
      failed_command: failedCommand,
      terminal_outcome: terminalTruth.outcome,
      user_status: terminalTruth.user_status,
      exit_code: terminalTruth.exit_code,
    };
  }
  const nextCommand = recovery.nextCommand.replace('<run_dir>', runDir);

  return {
    status: 'CONTINUE_READY',
    run_dir: runDir,
    resolved_from: resolvedFrom,
    classification: recovery.classification,
    retryable: recovery.retryable,
    reason: recovery.reason,
    next_action:
      recovery.classification === 'requires_user_decision'
        ? 'operator review required before continuing'
        : nextCommand,
    next_command: nextCommand,
    available_artifacts: available,
    missing_artifacts: missing,
    terminal_status_summary: sanitizeTerminalSummary(
      effectiveTerminal,
      capsulePath && capsule ? capsulePath : null,
    ),
    execution_report: execution,
    failure_capsule: capsule,
    failure_code: failureCode,
    failed_command: failedCommand,
    terminal_outcome: terminalTruth.outcome,
    user_status: terminalTruth.user_status,
    exit_code: terminalTruth.exit_code,
  };
}

/**
 * Recovery block for run-command failure payload cards (RT-09/RT-10).
 *
 * Owns the W03 additions that used to live inline in
 * `commands/workflowCommands.ts`: a project-scoped `latest` resolution
 * (UX-09 — a scoped request never adopts another project's run) and the one
 * durable terminal truth on the card (`terminal_outcome`, `user_status`,
 * `exit_code`). Extracted so the over-budget run-command file does not grow.
 */
export function buildRunFailureRecoveryPayload(
  options: RecoveryRunReferenceOptions & { runDir?: string } = {},
): {
  assessment: RecoveryAssessment;
  block: Record<string, unknown>;
} {
  // Pipeline failure cards report pipeline recovery even if a Chat journal
  // was updated while this command was running.
  const retained = options.runDir ? null : findLatestRunPointer(options.runsDir ?? BABEL_RUNS_DIR, options.project, options.projectRoot);
  const runDir = options.runDir ?? retained?.pointer.run_dir ?? (!options.project && !options.runsDir ? resolveLatestByMtime(BABEL_RUNS_DIR)?.runDir ?? null : null);
  const assessment = assessRecoveryRun(runDir, options.runDir ? 'run_dir' : runDir ? 'latest' : 'none');
  const block: Record<string, unknown> = {
    status: assessment.status,
    classification: assessment.classification,
    retryable: assessment.retryable,
    reason: assessment.reason,
    next_action: assessment.next_action,
    next_command: assessment.next_command,
    run_dir: assessment.run_dir,
    available_artifacts: assessment.available_artifacts,
    missing_artifacts: assessment.missing_artifacts,
    terminal_outcome: assessment.terminal_outcome ?? null,
    user_status: assessment.user_status,
    exit_code: assessment.exit_code,
  };
  return { assessment, block };
}

export function formatRecoveryAssessmentHuman(assessment: RecoveryAssessment): string {
  const lines = ['Babel Continue', `Status: ${assessment.status}`];
  if (assessment.run_dir) {
    lines.push(`Run: ${assessment.run_dir}`);
  }
  if (assessment.classification) {
    lines.push(`Recovery: ${assessment.classification}`);
  }
  lines.push(`Reason: ${assessment.reason}`);
  lines.push(`Next: ${assessment.next_action}`);
  lines.push('');
  lines.push('Available evidence:');
  if (assessment.available_artifacts.length === 0) {
    lines.push('- none');
  } else {
    for (const artifact of assessment.available_artifacts) {
      lines.push(`- ${artifact.key}: ${artifact.path}`);
    }
  }
  if (assessment.missing_artifacts.length > 0) {
    lines.push('');
    lines.push('Missing artifacts:');
    for (const artifact of assessment.missing_artifacts) {
      lines.push(`- ${artifact.filename}`);
    }
  }
  return lines.join('\n');
}

export function buildRecoverySummary(
  reference = 'latest',
  options: RecoveryRunReferenceOptions = {},
): RecoverySummary {
  const runDir = resolveRecoveryRunDir(reference, options);
  if (!runDir) {
    return {
      status: 'NO_LATEST_RUN',
      run_dir: null,
      classification: null,
      retryable: false,
      reason: 'No latest Babel run pointer or run directory was found.',
      next_command: null,
      available_artifacts: {},
      missing_artifacts: [
        'terminal_status_summary.json',
        '04_execution_report.json',
        'failure capsule',
      ],
      evidence: { terminal_status: null, execution_status: null, failure_capsule_id: null },
      terminal_outcome: null,
      user_status: 'ready',
      exit_code: null,
      next: ['Run babel "<task>" or babel plan first, then retry babel continue latest.'],
    };
  }
  if (!existsSync(runDir)) {
    return {
      status: 'RUN_NOT_FOUND',
      run_dir: runDir,
      classification: null,
      retryable: false,
      reason: 'The requested run directory does not exist.',
      next_command: null,
      available_artifacts: {},
      missing_artifacts: [runDir],
      evidence: { terminal_status: null, execution_status: null, failure_capsule_id: null },
      terminal_outcome: null,
      user_status: 'ready',
      exit_code: null,
      next: ['Check the run path or use babel continue latest.'],
    };
  }

  const terminalPath = join(runDir, 'terminal_status_summary.json');
  const executionPath = join(runDir, '04_execution_report.json');
  const manualPlanPath = join(runDir, 'manual', 'plan.json');
  const { truth: terminalTruth, terminal, execution, capsulePath, capsule } =
    loadRecoveryEvidence(runDir);
  const availableArtifacts: Record<string, string> = {};
  const missingArtifacts: string[] = [];

  if (terminal) {
    availableArtifacts['terminal_status_summary'] = terminalPath;
  } else {
    missingArtifacts.push('terminal_status_summary.json');
  }
  if (execution) {
    availableArtifacts['execution_report'] = executionPath;
  } else {
    missingArtifacts.push('04_execution_report.json');
  }
  if (capsulePath && capsule) {
    availableArtifacts['failure_capsule'] = capsulePath;
  } else {
    missingArtifacts.push('failure capsule');
  }
  if (existsSync(manualPlanPath)) {
    availableArtifacts['manual_plan'] = manualPlanPath;
  }

  const recovery = classifyRecovery({
    terminal,
    execution,
    capsule,
    hasManualPlan: existsSync(manualPlanPath),
  });
  const nextCommand = recovery.nextCommand.replace('<run_dir>', runDir);

  return {
    status: 'CONTINUE_READY',
    run_dir: runDir,
    classification: recovery.classification,
    retryable: recovery.retryable,
    reason: recovery.reason,
    next_command: nextCommand,
    available_artifacts: availableArtifacts,
    missing_artifacts: missingArtifacts,
    evidence: {
      terminal_status: typeof terminal?.['status'] === 'string' ? terminal['status'] : null,
      execution_status: typeof execution?.['status'] === 'string' ? execution['status'] : null,
      failure_capsule_id:
        typeof capsule?.['failure_capsule_id'] === 'string'
          ? capsule['failure_capsule_id']
          : typeof capsule?.['capsule_id'] === 'string'
            ? capsule['capsule_id']
            : null,
    },
    terminal_outcome: terminalTruth.outcome,
    user_status: terminalTruth.user_status,
    exit_code: terminalTruth.exit_code,
    next: [
      nextCommand,
      missingArtifacts.length > 0
        ? `Missing artifacts: ${missingArtifacts.join(', ')}. Use available artifacts above as fallback evidence.`
        : 'All expected recovery artifacts are present.',
    ],
  };
}

export function formatRecoverySummaryHuman(summary: RecoverySummary): string {
  const lines = ['Babel Continue', `Status: ${summary.status}`];
  if (summary.run_dir) {
    lines.push(`Run: ${summary.run_dir}`);
  }
  if (summary.classification) {
    lines.push(`Recovery: ${summary.classification}`);
  }
  lines.push(`Reason: ${summary.reason}`);
  if (summary.next_command) {
    lines.push(`Next command: ${summary.next_command}`);
  }
  lines.push('');
  lines.push('Available evidence:');
  const available = Object.entries(summary.available_artifacts);
  if (available.length === 0) {
    lines.push('- none');
  } else {
    for (const [name, path] of available) {
      lines.push(`- ${name}: ${path}`);
    }
  }
  if (summary.missing_artifacts.length > 0) {
    lines.push('');
    lines.push('Missing artifacts:');
    for (const artifact of summary.missing_artifacts) {
      lines.push(`- ${artifact}`);
    }
  }
  return lines.join('\n');
}
