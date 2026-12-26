import { authorizeWorkspaceExecution, assertWorkspaceExecutionTrust } from '../config/workspaceTrust.js';
/**
 * Session helpers extracted from ChatEngine (architectural file-size ratchet).
 */

import { resolvePythonInterpreter } from '../services/pythonInterpreter.js';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import type {
  BlockedReport,
  TerminalReasonCauseClass,
  TerminalReasonCode,
} from '../schemas/agentContracts.js';
import type { ToolCallRequest, ToolContext, ToolResult } from '../localTools.js';
import {
  formatChatToolObservation,
  mapChatLspActionToToolRequest,
  ChatToolActionSchema,
  type ChatMessage,
  type ChatToolAction,
} from './chatToolDefinitions.js';
import { isConfirmedMutation, type MutationEffectScope, type MutationEffectStatus } from './mutationTools.js';
import { normalizeModelToolName, normalizeNativeToolArguments } from './canonicalToolMapping.js';
import { invalidateReadCacheForPath } from './codingLoop/index.js';
import type { ChatEngineActionExecutorHost } from './chatEngineContracts.js';

export { summarizeDroppedTurns } from './compactionSummary.js';

/** Drop read evidence for observed paths, or all reads for an unknown shell footprint. */
export function invalidateChatPathReads(
  host: Pick<ChatEngineActionExecutorHost, 'readCache' | 'fullReadCounts' | 'readCacheKey'>,
  paths: readonly string[],
): void {
  if (paths.length === 0) {
    host.readCache.clear();
    host.fullReadCounts.clear();
    return;
  }
  for (const path of paths) {
    const key = host.readCacheKey(path);
    invalidateReadCacheForPath(host.readCache, key);
    host.fullReadCounts.delete(key);
  }
}

/**
 * Pin BABEL_PROJECT_ROOT for the duration of a tool action (P2.4).
 * SafeExecutor / localTools resolve paths via BABEL_PROJECT_ROOT || cwd.
 */
export { pinProjectRootEnv } from './projectRootPin.js';

/**
 * Invalidate active verifier ledger receipts and lastVerifierReceipt staleness
 * without modifying writeCount or mutation metrics.
 */
export function invalidateVerifierLedger(
  engine: {
    lastVerifierReceipt: { stale?: boolean; staleReason?: string } | null;
    executedVerifierLedger?: { stale?: boolean; staleReason?: string }[];
  },
  reason?: string,
): void {
  const defaultReason = reason ?? 'workspace state changed after verifier receipt';
  if (engine.lastVerifierReceipt) {
    engine.lastVerifierReceipt.stale = true;
    engine.lastVerifierReceipt.staleReason = engine.lastVerifierReceipt.staleReason ?? defaultReason;
  }
  if (engine.executedVerifierLedger) {
    for (const item of engine.executedVerifierLedger) {
      item.stale = true;
      item.staleReason = item.staleReason ?? defaultReason;
    }
  }
}

/**
 * After a confirmed workspace mutation: bump write counter and mark active verifier ledger stale.
 */
export function noteChatWorkspaceMutation(engine: {
  writeCount: number;
  consecutiveReadOnlyTools: number;
  lastVerifierReceipt: { stale?: boolean; staleReason?: string } | null;
  executedVerifierLedger?: { stale?: boolean; staleReason?: string }[];
}): void {
  engine.writeCount += 1;
  engine.consecutiveReadOnlyTools = 0;
  invalidateVerifierLedger(engine, 'workspace mutated after verifier receipt');
}

/** Map a native tool-use event into a ChatToolAction for policy-gated execution. */
export function nativeToolUseToChatAction(
  name: string,
  input: Record<string, unknown>,
): ChatToolAction {
  const canonicalName = normalizeModelToolName(name);
  if (canonicalName === 'finish') {
    return { type: 'finish' };
  }
  // The provider's advertised tool name owns identity. Known provider field
  // aliases are translated, but incomplete arguments still fail before dispatch.
  return ChatToolActionSchema.parse({
    ...normalizeNativeToolArguments(canonicalName, input),
    type: canonicalName,
  });
}

/**
 * Execute an LSP chat action via localTools and return log + observation payload.
 * Extracted from ChatEngine to keep the file-size ratchet from growing.
 */
export async function executeLspChatToolAction(args: {
  action: Extract<ChatToolAction, { type: 'lsp' }>;
  toolContext: ToolContext;
  executeTool: (req: ToolCallRequest, ctx: ToolContext) => Promise<ToolResult>;
}): Promise<{
  detail: string;
  exit_code: number | undefined;
  stdout: string | undefined;
  stderr: string | undefined;
  failed: boolean;
  observation: string;
}> {
  const lspResult = await args.executeTool(
    mapChatLspActionToToolRequest(args.action),
    args.toolContext,
  );
  const detail =
    lspResult.exit_code === 0
      ? formatResultDetail(args.action, lspResult)
      : `exit ${lspResult.exit_code ?? -1}`;
  return {
    detail,
    exit_code: lspResult.exit_code,
    stdout: lspResult.stdout,
    stderr: lspResult.stderr,
    failed: lspResult.exit_code !== 0,
    observation: formatChatToolObservation(args.action, {
      stdout: lspResult.stdout,
      stderr: lspResult.stderr,
      exitCode: lspResult.exit_code,
    }),
  };
}

/**
 * Project a settled mutation effect into a truthful one-line detail. An absent
 * or not_applicable assessment is "unverified", never "applied"; unknown stays
 * unknown instead of claiming success.
 */
export function describeDirectMutationEffect(
  effect?: { status: MutationEffectStatus; reason: string } | null,
): string {
  switch (effect?.status) {
    case 'confirmed_change':
      return 'changed';
    case 'confirmed_no_change':
      return 'no change (content already matched)';
    case 'indeterminate':
      return `effect unknown (${effect.reason})`;
    case 'not_applicable':
    case undefined:
      return 'effect unverified';
  }
}

/** Compact one-line detail for tool result logging / UI. */
export function formatResultDetail(
  action: ChatToolAction,
  result: Partial<Pick<ToolResult, 'stdout' | 'stderr' | 'exit_code' | 'glob_result' | 'simulated' | 'process_started' | 'process_termination' | 'launch_failure'>>,
  effect?: { status: MutationEffectStatus; reason: string } | null,
): string {
  const stdout = result.stdout ?? '';
  switch (action.type) {
    case 'read_file':
      return `${stdout.length} B`;
    case 'list_dir':
      return `${stdout.split('\n').filter(Boolean).length} entries`;
    case 'glob':
      if (result.glob_result && result.exit_code === 0) {
        return `${result.glob_result.returned_count} matches${result.glob_result.truncated ? ' (truncated)' : ''}`;
      }
      return result.exit_code !== 0 ? `exit ${result.exit_code ?? -1}` : 'match count unavailable';
    case 'grep':
      return `${stdout.split('\n').filter(Boolean).length} matches`;
    case 'run_command':
    case 'await_command':
    case 'test_run':
      if (result.simulated === true) return 'preview (not executed)';
      if (result.launch_failure !== undefined) return 'launch failed';
      if (result.process_started === false) return 'not executed';
      if (result.process_termination !== undefined && result.process_termination !== 'exited') return `process ${result.process_termination}`;
      return `exit ${result.exit_code ?? -1}`;
    // A mutation's user-facing detail must reflect the SETTLED effect, never
    // the process exit alone: a proposed diff or exit 0 is not proof that
    // files changed. stdout.length was previously displayed as "B written"
    // although it measures the tool runner's output, not bytes on disk.
    case 'write_file':
    case 'apply_patch':
      return describeDirectMutationEffect(effect);
    case 'semantic_search':
      return `${stdout.split('\n').filter(Boolean).length} hits`;
    case 'git_context':
      return action.format ?? 'summary';
    case 'mcp_tool_search':
    case 'mcp_request':
      return result.exit_code === 0 ? 'ok' : `exit ${result.exit_code ?? -1}`;
    case 'web_search': {
      if (result.exit_code !== 0) return `exit ${result.exit_code ?? -1}`;
      try {
        const payload = JSON.parse(stdout) as { results?: unknown[] } | null;
        if (payload === null || typeof payload !== 'object') {
          return `${stdout.length} B`;
        }
        const n = Array.isArray(payload.results) ? payload.results.length : 0;
        return `${n} results`;
      } catch {
        return `${stdout.length} B`;
      }
    }
    case 'web_fetch':
      return result.exit_code === 0 ? `${stdout.length} B` : `exit ${result.exit_code ?? -1}`;
    case 'lsp': {
      if (result.exit_code !== 0) return `exit ${result.exit_code ?? -1}`;
      try {
        const payload = JSON.parse(stdout) as { resultCount?: number; operation?: string } | null;
        if (payload && typeof payload.resultCount === 'number') {
          return `${payload.operation ?? 'lsp'}: ${payload.resultCount}`;
        }
      } catch {
        // fall through
      }
      return `${stdout.length} B`;
    }
    default:
      return 'done';
  }
}

export function countPatchStats(patch: string): { adds: number; dels: number } {
  let adds = 0;
  let dels = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) adds++;
    if (line.startsWith('-') && !line.startsWith('---')) dels++;
  }
  return { adds, dels };
}

export function primaryPatchPath(patch: string): string {
  const match = patch.match(/^\+\+\+ [ab]?\/?(.+)/m);
  return match?.[1]?.trim() ?? 'patch';
}

/**
 * R3a: Fast post-edit static check (tsc / node --check / Python compile).
 * Returns null when no checker applies. Never throws.
 */
export async function runPostEditStaticCheck(
  filePath: string,
  projectRoot: string,
): Promise<string | null> {
  const ext = filePath.split('.').pop()?.toLowerCase();
  if (!ext || !['ts', 'tsx', 'js', 'py'].includes(ext)) return null;
  projectRoot = resolve(projectRoot);

  try {
    await authorizeWorkspaceExecution(projectRoot);
    assertWorkspaceExecutionTrust(projectRoot);
  } catch {
    return 'static_check_unavailable: workspace execution trust is required; no process started';
  }

  try {
    const tscTimeout = 5_000;
    const fastCheckTimeout = 2_000;

    if (ext === 'ts' || ext === 'tsx') {
      if (existsSync(join(projectRoot, 'node_modules', 'typescript'))) {
        try {
          const out = execFileSync(
            'npx',
            ['tsc', '--noEmit', '--pretty', 'false', filePath],
            {
              cwd: projectRoot,
              timeout: tscTimeout,
              encoding: 'utf-8',
              maxBuffer: 1024 * 64,
            },
          );
          return `exit_code: 0\n${out}`;
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          return `exit_code: 1\n${msg}`;
        }
      }
      return null;
    }

    if (ext === 'js') {
      try {
        const out = execFileSync('node', ['--check', filePath], {
          cwd: projectRoot,
          timeout: fastCheckTimeout,
          encoding: 'utf-8',
          maxBuffer: 1024 * 32,
        });
        return `exit_code: 0\n${out}`;
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        return `exit_code: 1\n${msg}`;
      }
    }

    if (ext === 'py') {
      const { interpreter, tried } = resolvePythonInterpreter();
      if (!interpreter) {
        // No interpreter on this host: the edit itself is not known to be
        // broken, so report the check as unavailable (no exit_code) instead of
        // a failure that would trigger repair turns.
        return `static_check_unavailable: python interpreter not found (tried: ${tried.join(', ')}); syntax check skipped, edit not evaluated`;
      }
      try {
        // Compile source bytes to an in-memory code object. `py_compile`
        // writes `__pycache__` beside the edited project file, which makes a
        // host-owned syntax check look like external workspace drift. Passing
        // bytes preserves Python's BOM/encoding-cookie handling; compile()
        // validates syntax without importing or executing the target module.
        const out = execFileSync(
          interpreter.bin,
          [
            ...interpreter.prefixArgs,
            // Do not let project or user Python startup hooks run in the Babel host process.
            '-I',
            '-S',
            '-c',
            'import sys\nwith open(sys.argv[1], "rb") as source:\n    compile(source.read(), sys.argv[1], "exec")',
            filePath,
          ],
          {
            cwd: projectRoot,
            // Python launcher startup on busy Windows runners can exceed two seconds.
            timeout: 10_000,
            encoding: 'utf-8',
            maxBuffer: 1024 * 32,
          },
        );
        return `exit_code: 0\n${out}`;
      } catch (e: unknown) {
        if ((e as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
          return `static_check_unavailable: python interpreter '${interpreter.label}' could not be spawned; syntax check skipped, edit not evaluated`;
        }
        const msg = e instanceof Error ? e.message : String(e);
        return `exit_code: 1\n${msg}`;
      }
    }

    return null;
  } catch {
    return null;
  }
}

export type BlockedToolLogEntry = {
  tool: string;
  target: string;
  /** Host-observed working directory for command identity; never model supplied. */
  working_directory?: string;
  processExecuted?: boolean;
  processCompleted?: boolean;
  /** Host-owned background job identity, repeated on its later await receipt. */
  processExecutionId?: string;
  exit_code?: number;
  error?: string;
  stdout?: string;
  stderr?: string;
};

/** Host-recorded tool evidence retained by ChatEngine across turns. */
export type ChatEngineToolCallLogEntry = BlockedToolLogEntry & {
  simulated?: boolean;
  toolCallId?: string;
  detail?: string;
  index: number;
  verified?: boolean;
  verifierExecuted?: boolean;
  verifierReceiptReused?: true
  verifierSemanticSignature?: string;
  delegatedSourceReads?: ReadonlyArray<{ path: string; digest: string }>;
  preDispatchNoEffect?: true;
  mutation_paths?: string[];
  effect_status?: MutationEffectStatus;
  effect_scope?: MutationEffectScope;
};

/**
 * R0-5: typed, controller-established blocking origins.
 *
 * A failed action is evidence of FAILURE, not authority that the task cannot
 * continue. A generic non-zero exit, a compiler error, a lint failure, a test
 * failure, a grep miss, a wrong file, or a wrong hypothesis must drive
 * repair/recovery — never terminal blocking. Only evidence that semantically
 * establishes inability to continue (a denial the agent cannot grant itself, an
 * unsupported operation, an unreachable external dependency, a provider
 * failure, an exhausted budget) may authorize a terminal block.
 *
 * The vocabulary reuses the closed terminal-reason taxonomy so a UI can branch
 * on the same codes everywhere. `verification_failed`, `recovery_exhausted`,
 * `cancelled` and `unknown` are intentionally NOT tool-log origins: they are
 * established by the controller at a later seam.
 */
export type BlockingOrigin = Extract<
  TerminalReasonCode,
  | 'permission_denied'
  | 'unsupported_operation'
  | 'external_dependency'
  | 'provider_failure'
  | 'budget_exhausted'
>;

// Errno / structured markers are strong: they appear only in genuine OS or
// network failures, not in ordinary test, lint, or compiler prose.
const ERRNO_PERMISSION_RE = /\b(?:EACCES|EPERM)\b/;
const ERRNO_UNSUPPORTED_RE = /\b(?:ENOTSUP|EOPNOTSUPP)\b/;
const ERRNO_EXTERNAL_RE =
  /\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT)\b/;

// OS-level phrases. Deliberately narrow: generic words that routinely appear in
// test/lint/compiler output ("forbidden", "unauthorized", "not supported",
// "not implemented", "connection refused", bare "429") are NOT blocking
// signals. A red test asserting a denial must not become terminal authority.
const OS_PERMISSION_RE = /\bpermission denied\b/i;
const OS_UNSUPPORTED_RE = /\bunsupported operation\b|\boperation not supported\b|\bnot supported by (?:this|the) runtime\b/i;
// External dependency is ONLY genuine network/host unreachability. A missing
// executable ("command not found") is repairable (install/locate) and must not
// become terminal authority, so it is deliberately excluded.
const OS_EXTERNAL_RE =
  /\bnetwork is unreachable\b|\btemporary failure in name resolution\b|\bcertificate verify failed\b|\bself[- ]signed certificate\b/i;
const PROVIDER_FAILURE_RE =
  /\b(?:insufficient_quota|invalid_api_key|authentication_error|rate_limit_exceeded|overloaded_error)\b|\bprovider stream error\b|\binvalid api key\b|\bauthentication failed\b/i;
const BUDGET_EXHAUSTED_RE =
  /\b(?:budget exhausted|quota exceeded|out of credit|insufficient credit)\b/i;

/**
 * Ordinary test/lint/compiler output. A red test that *asserts* a denial must
 * not type the run as blocked, so prose classification is skipped entirely when
 * the failure channels look like a test/lint/compiler report.
 */
const TEST_OR_LINT_OUTPUT_RE =
  /\bAssertionError\b|\berror TS\d+\b|\btypescript-eslint\b|\beslint\b|\b\d+ (?:passed|failed|failing|skipped)\b|\bFAIL\b|\b(?:expect(?:ed)?|assert)\b[^\n]*\b(?:to (?:equal|be|throw|match)|==|===)\b/i;

/**
 * Only the failure channels are trusted. A successful command's `stdout` may
 * legitimately contain errno names or denial prose (grep results, source code,
 * test fixtures), so `stdout` is never a blocking signal.
 */
function failureChannelText(entry: BlockedToolLogEntry): string {
  return [entry.error, entry.stderr]
    .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
    .join('\n');
}

/**
 * Classify a tool-log entry into a blocking origin, or null when the entry is
 * only generic failure evidence. Never infers from `exit_code` alone, never
 * from `stdout`, and never from generic prose that ordinary test/lint/compiler
 * output also produces.
 */
export function classifyBlockingOrigin(entry: BlockedToolLogEntry): BlockingOrigin | null {
  // A running command can emit diagnostics before it has settled. A timeout
  // from await_command is not proof that this process can no longer progress.
  if (entry.processExecuted === true && entry.processCompleted !== true) return null;
  const text = failureChannelText(entry);
  if (text === '') return null;
  // Errno markers are the strongest signal; still require a failure channel.
  if (ERRNO_PERMISSION_RE.test(text)) return 'permission_denied';
  if (ERRNO_UNSUPPORTED_RE.test(text)) return 'unsupported_operation';
  if (ERRNO_EXTERNAL_RE.test(text)) return 'external_dependency';
  // Prose is only trusted when the failure does not look like test/lint output.
  if (TEST_OR_LINT_OUTPUT_RE.test(text)) return null;
  if (OS_PERMISSION_RE.test(text)) return 'permission_denied';
  if (OS_UNSUPPORTED_RE.test(text)) return 'unsupported_operation';
  if (PROVIDER_FAILURE_RE.test(text)) return 'provider_failure';
  if (BUDGET_EXHAUSTED_RE.test(text)) return 'budget_exhausted';
  if (OS_EXTERNAL_RE.test(text)) return 'external_dependency';
  return null;
}

/** Cause axis for a tool-log blocking origin. */
export function blockingOriginCauseClass(origin: BlockingOrigin): TerminalReasonCauseClass {
  switch (origin) {
    case 'permission_denied':
    case 'external_dependency':
      return 'environment';
    case 'provider_failure':
      return 'provider';
    case 'unsupported_operation':
    case 'budget_exhausted':
      return 'harness';
  }
}

/**
 * R0-5: a tool-log entry is blocking evidence only when it establishes a typed
 * blocking origin. Investigation activity, a successful inspection, or a
 * repairable failure is never proof of a block.
 */
export function isBlockingEvidence(entry: BlockedToolLogEntry): boolean {
  return classifyBlockingOrigin(entry) !== null;
}

/**
 * R1: Detect BLOCKED in model answer and build a structured report from the
 * tool log. Returns null when keyword missing or no investigate evidence.
 *
 * F4/R0-A: the report is synthesized from model prose, so it may only exist
 * when the tool log independently proves a blocking condition. A successful
 * read/grep plus a BLOCKED sentence yields null — the model's belief is not
 * blocking authority.
 */
export function detectAndBuildBlockedReport(
  answer: string,
  toolCallLog: BlockedToolLogEntry[],
): BlockedReport | null {
  // F4: only a protocol-shaped declaration (`BLOCKED` at the start of a line)
  // counts; a stray word in prose must not synthesize a blocked report.
  if (!/(?:^|\n)\s*BLOCKED\b/.test(answer)) return null;

  const reasonMatch = answer.match(/\bBLOCKED\b[:\s]+(.+?)(?:\.\s|\n|$)/);
  const reason = reasonMatch?.[1]?.trim() || 'Task is blocked and cannot be completed.';

  const missingMatch = answer.match(
    /\b(missing|absent|unavailable|doesn'?t\s+exist|not\s+found)\b[:\s]+(.+?)(?:\.\s|\n|$)/i,
  );
  const missing = missingMatch?.[2]?.trim() || reason;

  const investigateTools = new Set([
    'read_file',
    'read_range',
    'grep',
    'glob',
    'list_dir',
    'run_command',
    'shell_exec',
    'test_run',
    'await_command',
  ]);
  // A later successful retry of the exact same action resolves an earlier
  // transient block. Keep the last observed state for each tool/target pair;
  // unrelated successes do not erase evidence about a different dependency.
  const activeBlockingByAction = new Map<string, { entry: BlockedToolLogEntry; position: number }>();
  const backgroundDispatchPosition = new Map<string, number>();
  const latestDispatchPosition = new Map<string, number>();
  const cwdSensitiveTools = new Set(['run_command', 'shell_exec', 'test_run', 'await_command']);
  for (const [index, entry] of toolCallLog.entries()) {
    if (!investigateTools.has(entry.tool) || !entry.target) continue;
    if (entry.tool === 'run_command' && entry.processExecutionId && entry.processCompleted !== true) {
      backgroundDispatchPosition.set(entry.processExecutionId, index);
    }
    // A shell command's display target is not its full identity. If the host
    // did not capture cwd, isolate this event so it cannot clear another
    // command occurrence under an unknown directory.
    const cwd = entry.working_directory;
    const identityTool = entry.tool === 'await_command' ? 'run_command' : entry.tool;
    const key = cwdSensitiveTools.has(entry.tool) && !cwd
      ? `${identityTool}\0${entry.target}\0unknown-cwd\0${index}`
      : `${identityTool}\0${entry.target}\0${cwd ?? ''}`;
    if (classifyBlockingOrigin(entry)) {
      const dispatchIndex = entry.tool === 'await_command' && entry.processExecutionId
        ? backgroundDispatchPosition.get(entry.processExecutionId)
        : index;
      const latestDispatch = latestDispatchPosition.get(key);
      // Await results may arrive out of order. Once a newer execution result
      // has been observed, older successes and failures are historical.
      if (dispatchIndex !== undefined && latestDispatch !== undefined && dispatchIndex < latestDispatch) continue;
      if (dispatchIndex !== undefined) latestDispatchPosition.set(key, dispatchIndex);
      // Map.set on an existing key does not move its insertion order. Reinsert
      // so the bounded report window reflects the chronology of the latest
      // blocking observations.
      activeBlockingByAction.delete(key);
      // For an await receipt, chronology belongs to the execution's dispatch,
      // not to the later event that collected its result.
      activeBlockingByAction.set(key, { entry, position: dispatchIndex ?? index });
    } else if (entry.exit_code === 0 && !entry.error &&
      (!cwdSensitiveTools.has(entry.tool) || (entry.processExecuted === true && entry.processCompleted === true))) {
      const blocking = activeBlockingByAction.get(key);
      const dispatchIndex = entry.tool === 'await_command' && entry.processExecutionId
        ? backgroundDispatchPosition.get(entry.processExecutionId)
        : index;
      const latestDispatch = latestDispatchPosition.get(key);
      if (dispatchIndex !== undefined && latestDispatch !== undefined && dispatchIndex < latestDispatch) continue;
      if (dispatchIndex !== undefined) latestDispatchPosition.set(key, dispatchIndex);
      // A completed await is only recovery evidence when it belongs to a
      // process dispatched after the matching failure. Re-awaiting an older
      // successful job cannot erase a newer failure with the same command.
      if (blocking && dispatchIndex !== undefined && dispatchIndex > blocking.position) {
        activeBlockingByAction.delete(key);
      }
    }
  }
  const classified = [...activeBlockingByAction.values()]
    .map(({ entry: tc }) => {
      try {
        if (!investigateTools.has(tc.tool) || !tc.target) return null;
        const origin = classifyBlockingOrigin(tc);
        return origin ? { tc, origin } : null;
      } catch {
        return null;
      }
    })
    .filter((x): x is { tc: BlockedToolLogEntry & { target: string }; origin: BlockingOrigin } => x !== null)
    .slice(-15)
    .map(({ tc, origin }) => {
      // Only failure evidence reaches here; surface the failure text, not a
      // possibly-stale stdout from a partial run.
      const failureText = tc.error?.trim() || tc.stderr?.trim() || '';
      const finding =
        failureText !== ''
          ? `Error: ${failureText.slice(0, 200)}`
          : tc.stdout
            ? tc.stdout.length > 200
              ? tc.stdout.slice(0, 200) + '…'
              : tc.stdout
            : 'Investigated — see tool call log for details.';
      return { action: tc.tool, target: tc.target, finding, origin };
    });

  if (classified.length === 0) return null;

  // The controller-established origin is the authority; the model's prose is
  // narrative only. Use the most recent typed origin when several are present.
  const origin = classified[classified.length - 1]!.origin;
  const checked = classified.map(({ action, target, finding }) => ({ action, target, finding }));

  return {
    schema_version: 1,
    status: 'BLOCKED' as const,
    reason_code: origin,
    cause_class: blockingOriginCauseClass(origin),
    reason,
    missing,
    checked,
    next_steps: [
      'Review the blocked report and provide the missing dependencies before retrying.',
    ],
  };
}

export type CompactConversationState = {
  conversation: ChatMessage[];
  toolCallLog: Array<{
    tool: string;
    error?: string;
    effect_status?: MutationEffectStatus;
    effect_scope?: import('./mutationTools.js').MutationEffectScope;
    mutation_paths?: string[];
  }>;
  lastVerifierReceipt: { command: string; exit_code: number } | null;
  todosSize: number;
  lastPhase: string | null;
  apiTokenCount: number;
  maxConversationMessages: number;
  maxEstimatedTokens: number;
  compactionConsecutiveFailures: number;
  maxCompactionFailures: number;
  summarizeDroppedTurns: (
    dropped: ChatMessage[],
    options?: import('./compactionSummary.js').DroppedTurnSummaryOptions,
  ) => string;
};

/** Heuristic conversation compaction. Mutates state fields in place. */
export function compactHeuristicConversation(state: CompactConversationState): void {
  if (state.conversation.length <= state.maxConversationMessages) {
    const totalChars = state.conversation.reduce((sum, m) => sum + m.content.length, 0);
    const estimatedTokens =
      state.apiTokenCount > 0 ? state.apiTokenCount : Math.ceil(totalChars / 3);
    if (estimatedTokens <= state.maxEstimatedTokens) return;
  }

  if (state.compactionConsecutiveFailures >= state.maxCompactionFailures) {
    console.warn('[chatEngine] Compaction circuit breaker tripped — skipping compaction');
    return;
  }

  const b3WriteCount = state.toolCallLog.filter((e) => isConfirmedMutation({
    tool: e.tool,
    error: e.error,
    effectStatus: e.effect_status,
    effectScope: e.effect_scope,
    mutationPaths: e.mutation_paths,
  })).length;
  const b3VerifierInfo = state.lastVerifierReceipt
    ? `${state.lastVerifierReceipt.command} (exit ${state.lastVerifierReceipt.exit_code})`
    : 'none';
  const b3TodoInfo = state.todosSize > 0 ? `${state.todosSize} active` : 'none';
  const b3PhaseInfo = state.lastPhase ?? 'unknown';

  try {
    const oldLen = state.conversation.length;
    const systemIdx = state.conversation.findIndex((m) => m.role === 'system');
    const systemMsg = systemIdx >= 0 ? state.conversation[systemIdx]! : undefined;
    const keepCount = Math.max(
      4,
      state.maxConversationMessages - (systemMsg ? 1 : 0) - 2,
    );

    let startIdx = state.conversation.length - keepCount;
    if (startIdx > 0) {
      const firstKept = state.conversation[startIdx];
      if (firstKept && firstKept.role === 'tool') {
        for (let i = startIdx - 1; i >= 0; i--) {
          const m = state.conversation[i];
          if (m && m.role === 'assistant' && m.name === 'tool_calls') {
            startIdx = i;
            break;
          }
        }
      }
    }

    const finalRecent = state.conversation.slice(startIdx);
    const dropped = state.conversation.slice(
      systemIdx >= 0 ? systemIdx + 1 : 0,
      state.conversation.length - finalRecent.length,
    );

    state.conversation = systemMsg ? [systemMsg, ...finalRecent] : finalRecent;

    const skippedCount = oldLen - state.conversation.length;
    if (skippedCount > 0) {
      const droppedChars = dropped.reduce((sum, message) => sum + message.content.length, 0);
      // Never suppress a summary that represents dropped user turns. The budget
      // trims tool noise first and reduces user text only with an explicit
      // head+tail marker. A compact emergency window may therefore produce a
      // summary that is not smaller than the dropped text; the commit path then
      // fails closed and keeps the original conversation instead of losing it.
      const summary = state.summarizeDroppedTurns(dropped, {
        maxChars: Math.max(256, droppedChars),
      });
      const compactPreamble = `[Session state: ${b3WriteCount} writes made, last verifier: ${b3VerifierInfo}, active todos: ${b3TodoInfo}, phase: ${b3PhaseInfo}]`;
      let lastUserIdx = -1;
      for (let i = state.conversation.length - 1; i >= 0; i--) {
        if (state.conversation[i]!.role === 'user') {
          lastUserIdx = i;
          break;
        }
      }
      if (lastUserIdx >= 0) {
        const existing = state.conversation[lastUserIdx]!;
        state.conversation[lastUserIdx] = {
          ...existing,
          content: summary + '\n' + compactPreamble + '\n\n' + existing.content,
        };
      } else {
        // No retained user turn: keep the dropped constraints as a visible
        // user-side context block instead of discarding the summary.
        state.conversation.push({
          role: 'user',
          content: summary + '\n' + compactPreamble,
        });
      }
    }
    state.apiTokenCount = 0;
    state.compactionConsecutiveFailures = 0;
    console.log('[chatEngine] Compaction succeeded — circuit breaker reset');
  } catch (err) {
    state.compactionConsecutiveFailures++;
    console.warn(
      `[chatEngine] Compaction failed (${state.compactionConsecutiveFailures} consecutive failures)`,
    );
  }
}
