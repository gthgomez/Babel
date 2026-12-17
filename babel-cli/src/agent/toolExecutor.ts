import {getExecutionContext} from './executionContext.js';
import { getRunAbortSignal } from '../runtime/runCancellation.js';
import { dispatchRunOperation, RunStoppedError } from '../runtime/run-control.js';
import { resolveIsolationBrokerFlags } from './chatEngineIsolationFlags.js';
/**
 * Tool executor lane — maps normalized `AgentAction` values to `executeTool` calls.
 *
 * AgentAction → executeTool mapping (stable Wave 1 contract):
 *
 * | AgentAction.type | executeTool                         | Notes |
 * |------------------|-------------------------------------|-------|
 * | read_file        | file_read                           | read-only |
 * | list_dir         | directory_list                      | read-only |
 * | search           | semantic_search                     | read-only repo index |
 * | grep             | grep                                | read-only content search |
 * | glob             | glob                                | read-only path glob |
 * | write_file       | file_write                          | mutating |
 * | apply_patch      | file_write + shell_exec             | writes `.babel-lite/apply.patch`, then `git apply` |
 * | run_command      | shell_exec or test_run              | `test_run` when command looks like a test invocation |
 * | finish           | (none)                              | terminal — loop should verify + checkpoint |
 * | ask_approval     | (none)                              | terminal — loop should pause for user approval |
 */

import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { getActiveExecutionPolicyChoice } from '../config/executionPolicySelection.js';
import { captureWorkspaceExecutionGrant, isWorkspaceExecutionGrantCurrent, withWorkspaceExecutionGrant,
  WorkspaceExecutionChangedError, type WorkspaceExecutionGrant, type WorkspaceExecutionOwner } from '../config/workspaceTrust.js';
import { type FileLockContext } from '../services/editReliability.js';
import { WorkspaceTransactionManager, type MutationBatchReceipt, type MutationBatchTransaction } from '../services/workspaceTransactions.js';
import { classifyToolEffect } from '../executor/contracts.js';
import { recordEffectIntent, recordEffectTerminal, classifyIntendedWriteOutcome } from '../executor/effectLedger.js';
import { captureEffectParentIdentity } from '../executor/effectPathIdentity.js';
import {
  beginEffectTransaction,
  captureWorkspaceRevisionIdentity,
  checkToolCapability,
  commitEffectTransaction,
  reconcileEffectTransaction,
  rollbackEffectTransaction,
  type EffectTransactionRecord,
} from './capabilityBroker.js';

import {
  executeTool,
  runWithLiveExecution,
  runWithProjectRoot,
  type ToolCallRequest,
  type ToolContext,
  type ToolResult,
} from '../localTools.js';
import { resolveExecutorDryRun } from '../config/dryRun.js';
import { awaitPendingProcessTerminations, getTrustedFileCreationEvidence, getTrustedHostShellInvocation,
  creationOwnershipFromTrustedEvidence, type ForegroundOutputCapture } from '../sandbox.js';
import { isAuthoritativeVerifierCommand } from './completionGatePolicy.js';
import { isLocalVerificationCommand } from './verificationTask.js';
import { isPathInside } from '../services/targetResolver.js';
import type { AgentAction } from './actions.js';
import { modelToolNameToExecutor } from './canonicalToolMapping.js';
import { emitAgentEvent } from './events.js';
import { decideAction, type PermissionDecision, type PermissionPreset } from './policy.js';
import { commandTextForAction, isCredentialTargetPath } from './autonomyEnforcement.js';
import { workbookTextWriteError } from '../sandboxFileWrites.js'
// Shared patch-target parser — one extractor for path-jail validation here
// and governance integrity checking in authority/wire.ts.
import { extractPatchRawTargets, extractPatchTargets } from '../authority/patchTargets.js';
import { loadLeaseFromEnv, type AutonomyLease } from '../authority/lease.js';
import { decideWithLease, invalidateLease, type LeaseContext } from '../authority/wire.js';
import type { BaselineManifest } from '../authority/integrity.js';
import { markSessionInvalidated, type AuthoritySessionContext } from '../authority/sessionContext.js';
import type { ReasonCode } from '../authority/reasonCodes.js';
import { actionRequestFromAction } from '../authority/actionRequest.js';
import { CAPABILITY_KINDS, requestRequiresIsolation } from '../authority/capabilities.js';
import {
  ProtectedInspectError,
  reconcileGovernanceAfterEffect,
  snapshotGovernanceBytes,
} from '../authority/governanceReconcile.js';
import { runWithUnprivilegedChildEnv } from '../authority/unprivilegedChildEnv.js';
import { classifyAutonomyAction } from '../config/autonomyPolicy.js';
import { decodeCommand } from '../authority/commandDecoder.js';

/**
 * Active lease, cached for the process lifetime. A broken lease env fails
 * LOUD at the first decision (fail-closed) rather than silently degrading.
 */
let cachedLease: AutonomyLease | null | undefined;
function activeLease(): AutonomyLease | null {
  if (cachedLease !== undefined) return cachedLease;
  cachedLease = loadLeaseFromEnv();
  return cachedLease;
}

const APPLY_PATCH_RELATIVE_PATH = '.babel-lite/apply.patch';

// ─── Budget & resource limits ────────────────────────────────────────────

export interface ToolExecutionBudget {
  perToolTimeoutMs: number;
  maxIterations: number;
}

export const DEFAULT_TOOL_BUDGET: ToolExecutionBudget = {
  perToolTimeoutMs: 120_000,
  maxIterations: 25,
};

export class ToolExecutionTimeoutError extends Error {
  constructor(tool: string, timeoutMs: number) {
    super(`Tool "${tool}" exceeded timeout of ${timeoutMs}ms`);
    this.name = 'ToolExecutionTimeoutError';
  }
}

export class ToolExecutionCancelledError extends Error {
  constructor(tool: string) {
    super(`Tool "${tool}" was cancelled`);
    this.name = 'AbortError';
  }
}

export class ToolExecutionCapacityError extends Error {
  constructor(actionType: string, maxIterations: number, actual: number) {
    super(
      `Action "${actionType}" maps to ${actual} tool calls, exceeding limit of ${maxIterations}`,
    );
    this.name = 'ToolExecutionCapacityError';
  }
}

// ─── Patch validation constants ──────────────────────────────────────────

const MAX_PATCH_SIZE_BYTES = 1_048_576; // 1 MB
const MAX_PATCH_HUNKS = 100;

// ─── Circuit-breaker (per-session, keyed by runId) ──────────────────────

const sessionBlocks = new Map<string, number>();

function getCircuitBreakerLimit(): number {
  const env = process.env['BABEL_CIRCUIT_BREAKER_LIMIT'];
  return env?.trim() ? Math.max(1, parseInt(env, 10) || 5) : 5;
}

function incrementBlocks(runId: string): number {
  const current = (sessionBlocks.get(runId) ?? 0) + 1;
  sessionBlocks.set(runId, current);
  return current;
}

function resetBlocks(runId: string): void {
  sessionBlocks.delete(runId);
}

/**
 * Dispatch epochs keep a retired task from publishing mutation ownership or
 * acquiring invocation-live execution after its authority was replaced.
 */
const liveCertificationEpochs = new Map<string, symbol>();

function certificationEpochForRun(runId: string): symbol {
  let epoch = liveCertificationEpochs.get(runId);
  if (!epoch) {
    epoch = Symbol(runId);
    liveCertificationEpochs.set(runId, epoch);
  }
  return epoch;
}

export function resetCircuitBreaker(): void {
  sessionBlocks.clear();
  liveCertificationEpochs.clear();
}

export function resetCircuitBreakerForRun(runId: string): void {
  sessionBlocks.delete(runId);
}

/**
 * Retire the task's dispatch epoch when a fresh task starts or its run is
 * disposed. Breaker resets do not retire active execution ownership.
 *
 * @param runId - engine/run identity whose task dispatch epoch is retired
 */
export function retireLiveCertificationForRun(runId: string): void {
  liveCertificationEpochs.delete(runId);
}

export function getCircuitBreakerState(runId?: string): {
  consecutiveBlocks: number;
  tripped: boolean;
} {
  const limit = getCircuitBreakerLimit();
  const blocks = runId ? (sessionBlocks.get(runId) ?? 0) : 0;
  return { consecutiveBlocks: blocks, tripped: blocks >= limit };
}

export type TerminalAgentAction = Extract<AgentAction, { type: 'finish' | 'ask_approval' }>;

export type MappedToolCall =
  | { kind: 'execute'; request: ToolCallRequest }
  | { kind: 'terminal'; action: TerminalAgentAction };

export interface ToolExecutionResult {
  /** Trusted executor control, separate from rendered tool output. */
  stopRequest?: import('../runtime/run-control.js').StopRequest;
  /** Trusted dispatcher observation that its executor callback was not entered. */
  notStarted?: import('../runtime/run-control.js').DispatchRequest;
  action: AgentAction;
  terminal: boolean;
  results: ToolResult[];
}

export interface PolicyGatedExecutionResult extends ToolExecutionResult {
  /** Host proves its executor was never dispatched; absence means unknown. */
  preDispatchNoEffect?: true;
  policyDecision: PermissionDecision;
  policyBlocked: boolean;
  /** Authority reason when decideWithLease influenced the decision. */
  reasonCode?: ReasonCode | '';
  mutationPaths?: string[] | undefined;
  preBatchHash?: Record<string, string> | undefined;
  postBatchHash?: Record<string, string> | undefined;
  mutationReceipt?: MutationBatchReceipt | undefined;
  /** H4: revision-linked effect transaction record when a reconcilable mutation ran. */
  effectTransaction?: EffectTransactionRecord | undefined;
  /** Durable original effect identity for a containing patch's compensation. */
  effectLedgerRecord?: import('../executor/effectLedger.js').EffectLedgerRecord;
}

/** Extract primary target path from an AgentAction for capability checks. */
export function targetPathFromAction(action: AgentAction): string | undefined {
  if (action.type === 'write_file' || action.type === 'read_file' || action.type === 'list_dir') {
    return action.path;
  }
  if (action.type === 'grep' && action.path) return action.path;
  if (action.type === 'git_context' && action.path) return action.path;
  return undefined;
}

/** Stable idempotency key for a mutating action when caller does not supply one. */
export function defaultIdempotencyKeyForAction(action: AgentAction): string | undefined {
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  if (action.type === 'write_file') {
    return `write_file:v3:${digest(JSON.stringify([action.path, action.content, action.createOnly === true]))}`;
  }
  if (action.type === 'apply_patch') return `apply_patch:v2:${digest(action.patch)}`;
  if (action.type === 'run_command') return `run_command:v2:${digest(action.command)}`;
  if (action.type === 'test_run') return `test_run:v2:${digest(action.command)}`;
  return undefined;
}

export interface ToolExecutor {
  /** Canonical local handlers report final dispatch after their own JIT approval. */
  readonly tracksPhysicalDispatch?: true;
  mapAction(action: AgentAction): MappedToolCall[];
  execute(
    action: AgentAction,
    context: ToolContext,
    budget?: ToolExecutionBudget,
  ): Promise<ToolExecutionResult>;
}

function looksLikeTestCommand(command: string): boolean {
  return /\b(npm\s+test|pnpm\s+test|yarn\s+test|pytest|jest|vitest|cargo\s+test|go\s+test|dotnet\s+test)\b/i.test(
    command,
  );
}

// ─── Patch target extraction (shared utility: authority/patchTargets.ts) ──

/**
 * Validate patch content before application.
 * Returns violations array — empty means safe to apply.
 */
export function validatePatchContent(patchContent: string, projectRoot: string): string[] {
  const violations: string[] = [];

  if (Buffer.byteLength(patchContent, 'utf8') > MAX_PATCH_SIZE_BYTES) {
    violations.push(
      `Patch size ${patchContent.length} exceeds limit of ${MAX_PATCH_SIZE_BYTES} bytes`,
    );
  }

  const hunkCount = (patchContent.match(/^@@\s+-?\d+(?:,\d+)?\s+\+?\d+(?:,\d+)?\s+@@/gm) ?? [])
    .length;
  if (hunkCount > MAX_PATCH_HUNKS) {
    violations.push(`Patch hunk count ${hunkCount} exceeds limit of ${MAX_PATCH_HUNKS}`);
  }

  if (hunkCount === 0) {
    violations.push('Patch contains no recognizable diff hunks');
  }

  const targetPaths = extractPatchTargets(patchContent, projectRoot);
  for (const target of targetPaths) {
    if (!isPathInside(projectRoot, target)) {
      violations.push(`Patch target outside project_root: ${target}`);
    }
  }

  return violations;
}

// ─── Timeout helper ──────────────────────────────────────────────────────

/**
 * Signal a timed-out or cancelled tool, but keep ownership until its promise
 * settles. The signal is not proof that a physical effect has stopped.
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  toolName: string,
  externalSignal?: AbortSignal,
  onAbort?: () => void,
): Promise<T> {
  if (timeoutMs <= 0 && !externalSignal) return promise;

  const controller = new AbortController();
  let interruption: 'timeout' | 'cancelled' | null = null;
  const interrupt = (reason: 'timeout' | 'cancelled') => {
    if (interruption !== null) return;
    interruption = reason;
    controller.abort();
  };
  const timer = timeoutMs > 0 ? setTimeout(() => interrupt('timeout'), timeoutMs) : undefined;
  const interruptionError = () => interruption === 'cancelled'
    ? new ToolExecutionCancelledError(toolName)
    : new ToolExecutionTimeoutError(toolName, timeoutMs);

  // Link external signal so external cancellation also aborts the tool.
  const onExternalAbort = () => interrupt('cancelled');
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      onAbort?.();
      await promise.catch(() => undefined);
      throw new ToolExecutionCancelledError(toolName);
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    const result = await Promise.race([
      promise.then((r) => {
        if (interruption !== null) throw interruptionError();
        return r;
      }),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener(
          'abort',
          () => {
            onAbort?.();
            reject(interruptionError());
          },
          { once: true },
        );
      }),
    ]);
    return result;
  } catch (error) {
    if (interruption !== null) await promise.catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

function runCommandToolRequest(
  action: Extract<AgentAction, { type: 'run_command' }>,
): ToolCallRequest {
  const base = {
    command: action.command,
    ...(action.cwd ? { working_directory: action.cwd } : {}),
  };

  // M9: Always dispatch as `shell_exec` — the sandbox's shellExec method
  // already applies the same execution profile checks regardless of tool name
  // (see checkExecutionProfileToolDenialWithTestRun). Routing through test_run
  // here was a bypass risk when the profile only disallowed shell_exec.
  return { tool: 'shell_exec', ...base };
}

/** Map one agent action to zero or more executor tool calls (terminal actions map to none). */
export function mapAgentActionToToolCalls(action: AgentAction): MappedToolCall[] {
  const executorName = modelToolNameToExecutor(action.type);
  switch (action.type) {
    case 'read_file':
      return [{ kind: 'execute', request: { tool: (executorName ?? 'file_read') as 'file_read', path: action.path } }];
    case 'list_dir':
      return [{ kind: 'execute', request: { tool: (executorName ?? 'directory_list') as 'directory_list', path: action.path, ...(action.after !== undefined ? { after: action.after } : {}), ...(action.revision !== undefined ? { revision: action.revision } : {}) } }];
    case 'search':
      return [{ kind: 'execute', request: { tool: (executorName ?? 'semantic_search') as 'semantic_search', query: action.query } }];
    case 'grep':
      return [
        {
          kind: 'execute',
          request: {
            tool: (executorName ?? 'grep') as 'grep',
            pattern: action.pattern,
            ...(action.path !== undefined ? { path: action.path } : {}),
          },
        },
      ];
    case 'glob':
      return [{ kind: 'execute', request: { tool: (executorName ?? 'glob') as 'glob', pattern: action.pattern } }];
    case 'write_file':
      return [
        {
          kind: 'execute',
          request: {
            tool: (executorName ?? 'file_write') as 'file_write',
            path: action.path,
            content: action.content,
            ...(action.createOnly ? { createOnly: true as const } : {}),
          },
        },
      ];
    case 'apply_patch':
      return [
        {
          kind: 'execute',
          request: {
            tool: 'file_write',
            path: APPLY_PATCH_RELATIVE_PATH,
            content: action.patch,
          },
        },
        {
          kind: 'execute',
          request: {
            tool: 'shell_exec',
            command: `git apply ${APPLY_PATCH_RELATIVE_PATH}`,
          },
        },
      ];
    case 'run_command':
      return [{ kind: 'execute', request: runCommandToolRequest(action) }];
    case 'git_context':
      return [
        {
          kind: 'execute',
          request: {
            tool: (executorName ?? 'git_context') as 'git_context',
            ...(action.format !== undefined ? { format: action.format } : {}),
            ...(action.path !== undefined ? { path: action.path } : {}),
            ...(action.max_lines !== undefined ? { max_lines: action.max_lines } : {}),
          },
        },
      ];
    case 'test_run':
      return [
        {
          kind: 'execute',
          request: {
            tool: (executorName ?? 'test_run') as 'test_run',
            command: action.command,
            ...(action.cwd ? { working_directory: action.cwd } : {}),
            ...(action.timeout_seconds !== undefined
              ? { timeout_seconds: action.timeout_seconds }
              : {}),
          },
        },
      ];
    case 'workspace_map':
      return [
        {
          kind: 'execute',
          request: {
            tool: (executorName ?? 'workspace_map') as 'workspace_map',
            ...(action.max_depth !== undefined ? { max_depth: action.max_depth } : {}),
            ...(action.max_files !== undefined ? { max_files: action.max_files } : {}),
          },
        },
      ];
    case 'finish':
    case 'ask_approval':
      return [{ kind: 'terminal', action }];
    default: {
      const exhaustive: never = action;
      return exhaustive;
    }
  }
}

export function isTerminalAgentAction(action: AgentAction): action is TerminalAgentAction {
  return action.type === 'finish' || action.type === 'ask_approval';
}

// Check both the policy path and the raw patch executor. A failed write
// must not trigger a rollback from a lossy UTF-8 transaction snapshot.
function workbookMutationError(action: AgentAction, root?: string): string | undefined {
  if (action.type === 'write_file') return workbookTextWriteError(action.path, root)
  if (action.type === 'apply_patch') {
    for (const path of extractPatchRawTargets(action.patch)) {
      const error = workbookTextWriteError(path, root)
      if (error) return error
    }
  }
}

export function createToolExecutor(
  deps: {
    executeTool?: typeof executeTool;
    /** Leave Chat's line windows to its observation formatter. */
    rawFileReads?: boolean;
  } = {},
): ToolExecutor {
  const runTool = deps.executeTool ?? executeTool;

  return {
    ...(deps.executeTool ? {} : { tracksPhysicalDispatch: true as const }),
    mapAction(action: AgentAction): MappedToolCall[] {
      return mapAgentActionToToolCalls(action);
    },

    async execute(
      action: AgentAction,
      context: ToolContext,
      budget?: ToolExecutionBudget,
    ): Promise<ToolExecutionResult> {
      const error = workbookMutationError(action, context.projectRoot ?? undefined)
      if (error) return { action, terminal: false, results: [{ exit_code: 1, stdout: '', stderr: error }] }
      const mapped = mapAgentActionToToolCalls(action);
      const terminal = mapped.find(
        (entry): entry is Extract<MappedToolCall, { kind: 'terminal' }> =>
          entry.kind === 'terminal',
      );

      if (terminal) {
        return {
          action,
          terminal: true,
          results: [],
        };
      }

      const execEntries = mapped.filter(
        (entry): entry is Extract<MappedToolCall, { kind: 'execute' }> => entry.kind === 'execute',
      );

      // ── Iteration cap ──────────────────────────────────────────────
      if (budget && execEntries.length > budget.maxIterations) {
        throw new ToolExecutionCapacityError(action.type, budget.maxIterations, execEntries.length);
      }

      const effectiveTimeout = budget?.perToolTimeoutMs ?? 0;

      const results: ToolResult[] = [];
      for (const entry of execEntries) {
        const toolName = entry.request.tool;
        const toolController = new AbortController();
        const onParentAbort = () => toolController.abort();
        if (context.signal?.aborted) toolController.abort();
        else context.signal?.addEventListener('abort', onParentAbort, { once: true });
        try {
          const executionContext: ToolContext = {
            ...context,
            signal: toolController.signal,
          };
          const request = deps.rawFileReads && entry.request.tool === 'file_read'
            ? { ...entry.request, raw: true }
            : entry.request;
          const promise = executionContext.projectRoot
            ? runWithProjectRoot(executionContext.projectRoot, () =>
                runTool(request, executionContext),
              )
            : runTool(request, executionContext);
          const result =
            effectiveTimeout > 0
              ? await withTimeout(promise, effectiveTimeout, toolName, context.signal, () =>
                  toolController.abort(),
                )
              : context.signal
                ? await withTimeout(promise, 0, toolName, context.signal, () => toolController.abort())
                : await promise;
          results.push(result);
        } catch (error) {
          if (error instanceof ToolExecutionTimeoutError || error instanceof ToolExecutionCancelledError) {
            await awaitPendingProcessTerminations(context.sessionId ?? context.runId);
          }
          if (error instanceof ToolExecutionTimeoutError) {
            emitAgentEvent({
              type: 'tool_timeout',
              action: action.type,
              tool: toolName,
              timeoutMs: effectiveTimeout,
            });
          }
          throw error;
        } finally {
          context.signal?.removeEventListener('abort', onParentAbort);
        }
      }

      return {
        action,
        terminal: false,
        results,
      };
    },
  };
}

export const defaultToolExecutor = createToolExecutor();

function policyBlockedToolResult(
  action: AgentAction,
  decision: PermissionDecision,
  reason?: string,
): ToolResult {
  const message =
    reason ??
    (decision === 'deny'
      ? `Policy denied ${action.type}`
      : `Policy requires approval before ${action.type}`);
  const testSyntaxDenied = reason?.includes('DENY_MISSING_AUTHORITY') &&
    (action.type === 'run_command' || action.type === 'test_run') &&
    /(?:^|\s)--test(?:\s|$)/.test(action.command) &&
    decodeCommand(action.command).capability === 'run_arbitrary_code';
  const arbitraryCodeSyntaxDenied = reason?.includes('DENY_MISSING_AUTHORITY') &&
    (action.type === 'run_command' || action.type === 'test_run') &&
    decodeCommand(action.command).capability === 'run_arbitrary_code';
  const guidance = testSyntaxDenied
    ? '\nNot executed: this command form is classified as arbitrary code and requires authority. ' +
      'run_command and test_run use the same authority policy. Do not retry the unchanged command under another tool name. ' +
      'Recognized Node test forms include node --test <test-file> and node --import tsx --test <test-file>. ' +
      'Preserve the intended test files and required imports; these forms still require isolation and all policy checks.'
    : arbitraryCodeSyntaxDenied
      ? '\nNot executed: this command form is classified as arbitrary code and requires authority. ' +
        'run_command and test_run use the same authority policy. Do not retry the unchanged command or move it to the other tool. ' +
        'Use an existing test command declared by project metadata or an existing test file only if isolation and policy allow it; do not use a version probe as a test. ' +
        'If no project test suite is available, read back the changed file and state that no tests ran; do not report this denial as a test failure.'
    : '';
  return {
    exit_code: 1,
    stdout: '',
    stderr: message + guidance,
  };
}

function mutationWorkspaceRoot(context: ToolContext, mutationRoot?: string): string {
  const scoped = context as ToolContext & { projectRoot?: string; cwd?: string };
  const raw =
    mutationRoot ??
    scoped.projectRoot ??
    scoped.cwd ??
    process.env['BABEL_PROJECT_ROOT'] ??
    process.cwd();
  return resolve(raw);
}

function resolveWriteFileMutationPath(actionPath: string, workspaceRoot: string): string {
  return isAbsolute(actionPath) ? resolve(actionPath) : resolve(workspaceRoot, actionPath);
}

function projectRootForScope(preset: PermissionPreset, context?: ToolContext): string | null {
  const raw = context?.projectRoot ?? process.env['BABEL_PROJECT_ROOT'];
  if (raw?.trim()) return resolve(raw);

  // Fail-closed for read_only: use cwd as scope boundary when
  // BABEL_PROJECT_ROOT is not explicitly configured. This ensures
  // scope checks are always active for read-only sessions rather
  // than silently skipped.
  if (preset === 'read_only') {
    emitAgentEvent({
      type: 'malformed_config',
      source: 'projectRootForScope',
      detail:
        'BABEL_PROJECT_ROOT not set — using process.cwd() as scope boundary for read_only preset',
      severity: 'warn',
    });
    return resolve(process.cwd());
  }

  return null;
}

function pathsFromAgentAction(action: AgentAction, projectRoot = process.cwd()): string[] {
  switch (action.type) {
    case 'read_file':
    case 'list_dir':
    case 'write_file':
      return [action.path];
    case 'grep':
      return action.path !== undefined ? [action.path] : [];
    case 'glob':
      // Resolve relative patterns to detect traversal attempts
      return [isAbsolute(action.pattern) ? action.pattern : resolve(projectRoot, action.pattern)];
    case 'apply_patch':
      return extractPatchRawTargets(action.patch);
    default:
      return [];
  }
}

function resolveScopedPath(projectRoot: string, rawPath: string): string {
  return isAbsolute(rawPath) ? resolve(rawPath) : resolve(projectRoot, rawPath);
}

function findOutOfScopeTarget(action: AgentAction, projectRoot: string): string | null {
  for (const rawPath of pathsFromAgentAction(action, projectRoot)) {
    const resolved = resolveScopedPath(projectRoot, rawPath);
    if (!isPathInside(projectRoot, resolved)) {
      return resolved;
    }
  }
  return null;
}

function readOnlyScopeViolation(action: AgentAction, preset: PermissionPreset, context: ToolContext): string | null {
  if (preset !== 'read_only') {
    return null;
  }
  const projectRoot = projectRootForScope(preset, context);
  if (!projectRoot) {
    return null;
  }
  const violation = findOutOfScopeTarget(action, projectRoot);
  if (!violation) {
    return null;
  }
  return `Policy denied ${action.type}: tool target outside project_root (${violation})`;
}

function readOnlyEffectViolation(action: AgentAction, preset: PermissionPreset): string | null {
  if (preset !== 'read_only') return null;
  // The model-facing `search` action is normalized to the executor's
  // `semantic_search` tool. Classify the canonical tool here too, otherwise
  // the read-only lane incorrectly rejects its own search capability as an
  // unknown external side effect.
  const effectClass = classifyToolEffect(action.type === 'search' ? 'semantic_search' : action.type);
  return effectClass === 'read_only'
    ? null
    : `Plan/read-only policy denied ${action.type}: effect class ${effectClass} is not read-only`;
}

/**
 * Execute one agent action after `decideAction()` — central policy gate for tool calls.
 * Deny and ask decisions block execution; allow proceeds through the tool executor.
 *
 * Includes circuit-breaker: consecutive policy blocks trip the breaker, causing all
 * further actions to return a terminal circuit-breaker result until reset.
 */
/**
 * Roll back a mutation batch and map the verified undo result — never assume
 * the restore succeeded.
 */
async function rollbackBatchTx(
  batchTx: MutationBatchTransaction,
  lockContext: FileLockContext | undefined,
  runDir: string | undefined,
): Promise<'success' | 'failed' | 'partial'> {
  try {
    const undo = await WorkspaceTransactionManager.undoLastMutationBatch(batchTx, { lockContext, runDir });
    return undo.verification ? 'success' : 'partial';
  } catch {
    return 'failed';
  }
}

/**
 * True when the process is in the DEFAULT dry-run state (no explicit operator
 * choice via BABEL_DRY_RUN/BABEL_LIVE/persisted flags) and no shadow capture
 * is active. Only in that state does a governed mutation carry an
 * invocation-scoped live decision; explicit operator settings are untouched.
 */
function resolveInvocationLiveDefault(): boolean {
  if (process.env['BABEL_SHADOW_ROOT'] !== undefined) return false;
  return resolveExecutorDryRun().source === 'default';
}

function isCertificationCommand(action: AgentAction): boolean {
  if (action.type !== 'run_command' && action.type !== 'test_run') return false;
  return isAuthoritativeVerifierCommand(action.command);
}

export async function executeActionWithPolicy(
  action: AgentAction,
  preset: PermissionPreset,
  context: ToolContext,
  deps: {
    executor?: ToolExecutor;
    decide?: typeof decideAction;
    budget?: ToolExecutionBudget;
    /**
     * Compatibility-only: honored only when the PDP/legacy composite already
     * returned `ask`. Cannot mint a capability the lease denied.
     */
    onAskApproval?: (action: AgentAction) => Promise<boolean>;
    /** H4: optional completed idempotency keys for double-mutation deny. */
    completedIdempotencyKeys?: readonly string[];
    /** H4: optional protected paths. */
    protectedPaths?: readonly string[];
    /** Execution mode for capability broker (default chat). */
    mode?: 'chat' | 'plan' | 'deep';
    /** H4: dirty working tree — refuse reconcilable mutations when true. */
    dirtyTree?: boolean;
    /** H4: isolation required for this profile. */
    isolationRequired?: boolean;
    /** H4: isolation (e.g. Docker) currently available. */
    isolationAvailable?: boolean;
    /** H4: explicit host fallback allowed (must be true to escalate). */
    hostFallbackAllowed?: boolean;
    /** H4: explicit idempotency key for this invocation (defaults from action). */
    idempotencyKey?: string;
    /** V2 authority: explicit lease override (defaults to the env lease). */
    lease?: AutonomyLease | null;
    /**
     * Frozen session authority. When present, lease + baseline come from this
     * snapshot and per-call baseline refresh is ignored.
     */
    authoritySession?: AuthoritySessionContext;
    /** V2 authority: policy-integrity baseline (tests / non-session callers). */
    baseline?: BaselineManifest;
    /** V2 authority: repo root used for baseline drift checks. */
    baselineRepoRoot?: string;
    /** Injectable clock for lease expiry. */
    now?: Date | number;
    /** Test seam: inject governance inspect/restore filesystem. */
    governanceFs?: import('../authority/governanceReconcile.js').ReconcileFs;
    /** B2: final authorization check after policy/approval but before an effect ledger intent. */
    onDispatchAuthorized?: () => { allowed: boolean; message?: string };
    /** B2: persist the tool dispatch marker before opening its effect ledger intent. */
    onBeforeExecutorExecute?: () => void;
    /** Compatibility-only: governed verifier execution no longer depends on a prior mutation. */
    hasRecoveredMutationWitness?: () => boolean;
    /** Exact frozen foreground effect, already subject to all tool policy and lease checks. */
    requestedForegroundEffect?: true;
    /** Observation from the bound background supervisor, independent of rendered output. */
    backgroundNotStarted?: () => boolean;
    /**
     * The frozen user request names this exact foreground operation. It is
     * only honored together with `requestedForegroundEffect`, which the caller
     * sets after the frozen task contract and exact argv are verified. This
     * seam cannot mint authority on its own.
     */
    taskAuthoredForegroundExecution?: { argv: readonly string[] };
    foregroundOutput?: ForegroundOutputCapture;
    readonlyRuntimeQuery?: true;
    /** H4: task / plan-step linkage for effect transaction records. */
    taskId?: string;
    /** An implementation-capable task admitted by the owning controller. */
    localCodeTask?: WorkspaceExecutionOwner;
    planStepId?: string;
    /** Canonical root for write_file transaction snapshots. */
    mutationRoot?: string;
    /**
     * Active lock context whose FileWriteMutex is already held by the caller.
     * Transaction snapshot/commit/rollback must not re-acquire these.
     */
    lockContext?: FileLockContext | undefined;
  } = {},
): Promise<PolicyGatedExecutionResult> {
  const signal = getRunAbortSignal(context.signal);
  signal?.throwIfAborted();
  if (signal) context = { ...context, signal };
  let executionStarted = false;
  const dispatchId = deps.idempotencyKey ?? context.toolCallId ?? defaultIdempotencyKeyForAction(action) ?? action.type;
  const stoppedBeforeDispatch = (decision: PermissionDecision = 'deny'): PolicyGatedExecutionResult | null => {
    const control = context.runControl;
    const stopRequest = control?.stop();
    return control && stopRequest ? { action, terminal: false, stopRequest,
      notStarted: { owner: control.owner, operationId: dispatchId, kind: 'tool' },
      results: [{ exit_code: 1, stdout: '', stderr: 'Operation was not started because its submission stopped.' }],
      policyDecision: decision, policyBlocked: false, ...(!executionStarted ? { preDispatchNoEffect: true as const } : {}),
    } : null;
  };
  const alreadyStopped = stoppedBeforeDispatch();
  if (alreadyStopped) return alreadyStopped;
  if(getExecutionContext()?.executionScope?.kind==='conversation'||getExecutionContext()?.root===null){
    return {action,terminal:true,results:[policyBlockedToolResult(action,'deny','PROJECT_REQUIRED: Conversation scope grants no tool effects')],policyDecision:'deny',policyBlocked:true,preDispatchNoEffect:true};
  }
  // Capture task identity before any asynchronous policy/approval/executor
  // suspension. A completion from a retired task cannot publish ownership
  // into a later task that reuses the same engine run id.
  const certificationEpoch = certificationEpochForRun(context.runId);
  const mutationOwnership = getExecutionContext()?.mutationOwnership;
  const ownedRoot = mutationWorkspaceRoot(context, deps.mutationRoot);
  if (mutationOwnership && !mutationOwnership.matchesRoot(ownedRoot)) {
    return {
      action, terminal: false, policyDecision: 'deny', policyBlocked: true, preDispatchNoEffect: true,
      results: [policyBlockedToolResult(action, 'deny', 'Task mutation owner was retired or its project changed')],
    };
  }
  if (mutationOwnership?.matchesRoot(ownedRoot)) {
    // Re-evaluate for every per-file dispatch, including governed replacements
    // and patches; a prior patch file may have changed the workspace.
    const flags = resolveIsolationBrokerFlags(ownedRoot);
    deps = { ...flags, ...deps, dirtyTree: flags.dirtyTree || deps.dirtyTree === true };
  }
  const executor = deps.executor ?? defaultToolExecutor;
  // V2 authority: the default decision path consults the PDP when a lease is
  // active (env or explicit override). Additive — no lease → legacy behavior.
  const session = deps.authoritySession;
  const lease = session
    ? session.lease
    : deps.lease !== undefined
      ? deps.lease
      : activeLease();
  // Session-owned snapshot wins. Per-call baseline is only for tests /
  // non-session callers — it cannot refresh a live session context.
  const baseline =
    session
      ? session.baseline
        ? { repoRoot: session.repoRoot, manifest: session.baseline }
        : undefined
      : deps.baseline !== undefined && deps.baselineRepoRoot !== undefined
        ? { repoRoot: deps.baselineRepoRoot, manifest: deps.baseline }
        : undefined;
  const leaseCtx: LeaseContext = {
    lease,
    ...(baseline ? { baseline } : {}),
    ...(session?.repoRoot || context.projectRoot || context.babelRoot
      ? { cwd: session?.repoRoot || context.projectRoot || context.babelRoot }
      : {}),
    ...(session ? { authoritySession: session } : {}),
    ...(deps.now !== undefined ? { now: deps.now } : {}),
    ...(deps.isolationAvailable !== undefined
      ? { isolationAvailable: deps.isolationAvailable }
      : {}),
    ...(deps.hostFallbackAllowed !== undefined
      ? { hostFallbackAllowed: deps.hostFallbackAllowed }
      : {}),
    // A task-authored argv is only meaningful as part of the exact frozen
    // foreground effect; a caller that sets this alone cannot mint authority.
    ...(deps.requestedForegroundEffect === true && deps.taskAuthoredForegroundExecution !== undefined
      ? { taskAuthoredForegroundExecution: deps.taskAuthoredForegroundExecution }
      : {}),
  };
  let lastReasonCode: ReasonCode | '' = '';
  const decide: typeof decideAction =
    deps.decide ??
    ((action, preset) => {
      const r = decideWithLease(action, preset, leaseCtx);
      lastReasonCode = r.reasonCode;
      return r.decision;
    });
  const budget = deps.budget ?? DEFAULT_TOOL_BUDGET;

  // ── Circuit-breaker: entry check (before the A–D layer — a tripped
  // session must terminate, not re-enter per-class denial paths) ────────
  const limit = getCircuitBreakerLimit();
  const currentBlocks = sessionBlocks.get(context.runId) ?? 0;
  if (currentBlocks >= limit) {
    emitAgentEvent({
      type: 'circuit_breaker',
      reason: `Session terminated: ${limit} consecutive policy blocks`,
      consecutiveBlocks: currentBlocks,
    });
    const control = context.runControl;
    if (control) control.requestStop({ owner: control.owner, kind: 'blocked', reasonCode: 'permission_denied', source: 'executor' });
    return {
      action,
      terminal: true,
      ...(control?.stop() ? { stopRequest: control.stop()! } : {}),
      results: [
        {
          exit_code: 1,
          stdout: '',
          stderr:
            `[CIRCUIT_BREAKER] Session terminated: ${currentBlocks} consecutive policy blocks. ` +
            'This indicates the model is persistently attempting actions that policy disallows. ' +
            'Restart the session to reset the circuit breaker.',
        },
      ],
      policyDecision: 'deny',
      policyBlocked: true, preDispatchNoEffect: true,
    };
  }

  // ── H4 capability broker: classify + authorize before policy decide ──
  // Skip non-tool terminal/control actions (finish, ask_approval).
  const toolName = action.type;
  const isControlAction = toolName === 'finish' || toolName === 'ask_approval';
  let effectClass = classifyToolEffect(
    toolName === 'search' ? 'semantic_search' : toolName,
  );
  const idempotencyKey =
    deps.idempotencyKey ?? defaultIdempotencyKeyForAction(action);
  const foregroundOutput = action.type === 'run_command' && deps.requestedForegroundEffect
    ? deps.foregroundOutput : undefined;
  const targetPath = foregroundOutput?.path ?? targetPathFromAction(action);
  if (!isControlAction) {
    const classifyName = toolName === 'search' ? 'semantic_search' : toolName;
    effectClass = classifyToolEffect(classifyName);
    const mode = deps.mode ?? 'chat';
    const cap = checkToolCapability({
      toolName: classifyName,
      effectClass,
      allowedEffects:
        mode === 'plan'
          ? ['read_only']
          : [
              'read_only',
              'idempotent',
              'reconcilable_mutation',
              'non_idempotent_local_effect',
              // Unknown tools classify as external_side_effect and are denied.
            ],
      mode,
      ...(targetPath !== undefined ? { targetPath } : {}),
      ...(deps.protectedPaths ? { protectedPaths: deps.protectedPaths } : {}),
      ...(deps.completedIdempotencyKeys
        ? { completedIdempotencyKeys: deps.completedIdempotencyKeys }
        : {}),
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
      ...(deps.dirtyTree !== undefined ? { dirtyTree: deps.dirtyTree } : {}),
      ...(deps.isolationRequired !== undefined
        ? { isolationRequired: deps.isolationRequired }
        : {}),
      ...(deps.isolationAvailable !== undefined
        ? { isolationAvailable: deps.isolationAvailable }
        : {}),
      ...(deps.hostFallbackAllowed !== undefined
        ? { hostFallbackAllowed: deps.hostFallbackAllowed }
        : {}),
    });
    if (!cap.allowed) {
      // Capability denials count toward the circuit breaker (same as policy deny).
      incrementBlocks(context.runId);
      emitAgentEvent({
        type: 'policy_decision',
        action: toolName,
        decision: 'deny',
        preset,
        runId: context.runId,
        agentId: context.agentId,
      });
      return {
        action,
        terminal: false,
        results: [
          {
            exit_code: 1,
            stdout: '',
            stderr: `[CAPABILITY_DENIED:${cap.denial ?? 'unknown'}] ${cap.message ?? 'not allowed'}`,
          },
        ],
        policyDecision: 'deny',
        policyBlocked: true, preDispatchNoEffect: true,
      };
    }
  }

  // ── Autonomy A–D classification (P0-A/C/D) ────────────────────────────
  // The capability broker above classifies by tool NAME. This layer classifies
  // by command SEMANTICS (run_command/test_run text) and by target PATH for
  // credential stores, mapping onto the canonical A–D taxonomy:
  //   Class D (credential exposure)   → deterministic deny, no approval path
  //   Class C (privileged)            → lease/PDP only. Missing membership
  //     is deny. TTY/CI is not authority.
  // Class A/B actions pass through to the authority decide path unchanged
  // (the lease-aware PDP composite below is the decision authority).
  if (!isControlAction) {
    const autonomyClass = classifyAutonomyAction(toolName, commandTextForAction(action));
    const target = targetPathFromAction(action);
    // apply_patch has no single target path — inspect the patch headers so a
    // patch touching a credential store denies like a direct write_file.
    const patchCredentialTargets =
      action.type === 'apply_patch' ? extractPatchRawTargets(action.patch) : [];
    const credentialTarget =
      (target !== undefined && isCredentialTargetPath(target)) ||
      patchCredentialTargets.some((t) => t !== undefined && isCredentialTargetPath(t));
    if (autonomyClass === 'd_forbidden' || credentialTarget) {
      incrementBlocks(context.runId);
      emitAgentEvent({
        type: 'policy_decision',
        action: toolName,
        decision: 'deny',
        preset,
        runId: context.runId,
        agentId: context.agentId,
        rule: 'AUTONOMY_CLASS_D',
      });
      return {
        action,
        terminal: isTerminalAgentAction(action),
        results: [
          {
            exit_code: 1,
            stdout: '',
            stderr:
              `[AUTONOMY_DENIED:CLASS_D] ` +
              (credentialTarget
                ? `Target path "${target}" is a credential store.`
                : 'Command semantics expose credentials.') +
              ' Class D actions require explicit exceptional operator instruction and are never auto-approved.',
          },
        ],
        policyDecision: 'deny',
        policyBlocked: true, preDispatchNoEffect: true,
      };
    }
    // Privileged (Class C) actions fall through to decideWithLease.
    // Missing lease membership is DENY_MISSING_AUTHORITY, not ASK.
  }

  // Physical trust authorizes ordinary project code within an admitted Host
  // task. Keep the decoder's risk class, every explicit lease, and all earlier
  // mode/task/path checks. A profile alone or a model tool argument is no grant.
  let localCodeGrant: WorkspaceExecutionGrant | null = null;
  const localTask = deps.localCodeTask;
  const executionPolicy = getActiveExecutionPolicyChoice();
  const localCode = action.type === 'run_command' || action.type === 'test_run'
    ? decodeCommand(action.command, { repoRoot: ownedRoot, cwd: ownedRoot }) : null;
  if (!lease && localTask && executionPolicy?.profile === 'host_native' &&
      (action.type === 'run_command' || action.type === 'test_run') &&
      localCode?.capability === 'run_arbitrary_code' && localCode.requiresSeparateAuthority !== true &&
      preset !== 'read_only' && deps.mode !== 'plan' && decideAction(action, preset) !== 'deny') {
    const taskId = localTask.taskId;
    const taskRoot = localTask.root;
    const taskIsCurrent = localTask.isCurrent;
    const admittedContext = getExecutionContext();
    const taskCurrent = (): boolean => {
      if (!taskId || !context.projectRoot || getActiveExecutionPolicyChoice()?.profile !== 'host_native' ||
          signal?.aborted || context.runControl?.stop() || process.env['BABEL_READ_ONLY'] === 'true' ||
          getExecutionContext() !== admittedContext || admittedContext?.indexWritePolicy === 'deny' ||
          admittedContext?.executionScope?.kind === 'conversation' ||
          (admittedContext?.approvalSession && (!admittedContext.approvalSession.parentScopeCeiling.includes('shell') ||
            !admittedContext.approvalSession.parentScopeCeiling.includes('write'))) || !taskIsCurrent()) return false;
      try {
        const physicalRoot = realpathSync.native(ownedRoot);
        return relative(physicalRoot, realpathSync.native(taskRoot)) === '' &&
          relative(physicalRoot, realpathSync.native(context.projectRoot)) === '' &&
          (!admittedContext?.root || relative(physicalRoot, realpathSync.native(admittedContext.root)) === '') &&
          (!mutationOwnership || mutationOwnership.matchesRoot(ownedRoot));
      } catch { return false; }
    };
    try {
      localCodeGrant = await captureWorkspaceExecutionGrant({ taskId, root: taskRoot, isCurrent: taskCurrent }, action.command);
      if (localCodeGrant) leaseCtx.localCodeGrant = localCodeGrant;
    } catch (error) {
      incrementBlocks(context.runId);
      return { action, terminal: false, policyDecision: 'deny', policyBlocked: true, preDispatchNoEffect: true,
        reasonCode: 'DENY_MISSING_AUTHORITY',
        results: [policyBlockedToolResult(action, 'deny', error instanceof Error ? error.message : String(error))] };
    }
  }

  let policyDecision = decide(action, preset);
  const policyDecisionId = randomUUID();
  let operatorApproved = false;

  if (policyDecision === 'ask' && deps.onAskApproval) {
    const approved = await deps.onAskApproval(action);
    if (approved) {
      operatorApproved = true;
      policyDecision = 'allow';
    } else {
      policyDecision = 'deny';
    }
  }
  const stoppedAfterApproval = stoppedBeforeDispatch(policyDecision);
  if (stoppedAfterApproval) return stoppedAfterApproval;

  if (policyDecision !== 'allow') {
    incrementBlocks(context.runId);
    emitAgentEvent({
      type: 'policy_decision',
      action: action.type,
      decision: policyDecision,
      preset,
      runId: context.runId,
      agentId: context.agentId,
      ...(lastReasonCode ? { rule: lastReasonCode } : {}),
    });
    return {
      action,
      terminal: ['DENY_POLICY_INTEGRITY_DRIFT'].includes(lastReasonCode) || isTerminalAgentAction(action),
      results: [
        policyBlockedToolResult(
          action,
          policyDecision,
          lastReasonCode
            ? `Policy denied ${action.type}: ${lastReasonCode}`
            : policyDecision === 'deny' && preset === 'ask_before_mutation'
              ? 'User denied approval'
              : undefined,
        ),
      ],
      policyDecision,
      policyBlocked: true, preDispatchNoEffect: true,
      ...(lastReasonCode ? { reasonCode: lastReasonCode } : {}),
    };
  }

  const scopeViolation = readOnlyScopeViolation(action, preset, context);
  const effectViolation = readOnlyEffectViolation(action, preset);
  if (scopeViolation || effectViolation) {
    incrementBlocks(context.runId);
    emitAgentEvent({
      type: 'scope_violation',
      action: action.type,
      target: scopeViolation ?? effectViolation ?? action.type,
      projectRoot: context.projectRoot ?? process.env['BABEL_PROJECT_ROOT'] ?? process.cwd(),
      preset,
    });
    return {
      action,
      terminal: isTerminalAgentAction(action),
      results: [policyBlockedToolResult(action, 'deny', scopeViolation ?? effectViolation ?? undefined)],
      policyDecision: 'deny',
      policyBlocked: true, preDispatchNoEffect: true,
    };
  }

  // ── Patch content validation (H1 hardening) ────────────────────────
  if (action.type === 'apply_patch') {
    const projectRoot = projectRootForScope(preset, context) ?? resolve(process.cwd());
    const patchViolations = validatePatchContent(action.patch, projectRoot);
    if (patchViolations.length > 0) {
      incrementBlocks(context.runId);
      const detail = patchViolations.join('; ');
      emitAgentEvent({
        type: 'scope_violation',
        action: 'apply_patch',
        target: detail,
        projectRoot,
        preset,
      });
      return {
        action,
        terminal: false,
        results: [policyBlockedToolResult(action, 'deny', `Patch rejected: ${detail}`)],
        policyDecision: 'deny',
        policyBlocked: true, preDispatchNoEffect: true,
      };
    }
  }

  const formatError = workbookMutationError(action, ownedRoot)
  if (formatError) return {
    action, terminal: false, results: [{ exit_code: 1, stdout: '', stderr: formatError }],
    policyDecision, policyBlocked: false, preDispatchNoEffect: true,
  }

  // ── Successful execution: reset circuit-breaker ────────────────────
  resetBlocks(context.runId);
  signal?.throwIfAborted();
  const dispatchAuthorization = deps.onDispatchAuthorized?.();
  if (dispatchAuthorization && !dispatchAuthorization.allowed) {
    incrementBlocks(context.runId);
    return {
      action,
      terminal: false,
      results: [{
        exit_code: 1,
        stdout: '',
        stderr: `[RECOVERY_RECONCILIATION_REQUIRED] ${dispatchAuthorization.message ?? 'Reconcile the prior unknown effect before retrying'}`,
      }],
      policyDecision: 'deny',
      policyBlocked: true, preDispatchNoEffect: true,
    };
  }

  const workspaceRoot = mutationWorkspaceRoot(context, deps.mutationRoot);
  let txPaths: string[] = [];
  if (action.type === 'write_file') {
    txPaths = [resolveWriteFileMutationPath(action.path, workspaceRoot)];
  } else if (action.type === 'apply_patch') {
    txPaths = extractPatchTargets(action.patch, projectRootForScope(preset, context) ?? workspaceRoot);
  }

  let batchTx: Awaited<ReturnType<typeof WorkspaceTransactionManager.beginBatch>> | null = null;
  const dispatchEffect: { intent?: ReturnType<typeof recordEffectIntent> } = {};
  let effectIntentInput: Parameters<typeof recordEffectIntent>[0] | null = null;
  let effectTx: EffectTransactionRecord | null = null;
  const effectOwner = {
    sessionId: context.runId,
    turnId: context.turnId ?? null,
    ...(context.toolCallId ? { toolCallId: context.toolCallId } : {}),
  };
  if (txPaths.length > 0) {
    batchTx = await WorkspaceTransactionManager.beginBatch(txPaths, {
      sessionId: context.runId,
      ...(deps.lockContext ? { lockContext: deps.lockContext } : {}),
    });
    // Policy/approval and snapshot acquisition can suspend. Recheck external
    // changes and owner retirement before opening an effect or invoking tools.
    if (mutationOwnership && (!mutationOwnership.matchesRoot(workspaceRoot)
      || resolveIsolationBrokerFlags(workspaceRoot).dirtyTree)) {
      return {
        action, terminal: false, policyDecision: 'deny', policyBlocked: true, preDispatchNoEffect: true,
        results: [policyBlockedToolResult(action, 'deny',
          'Workspace changed unexpectedly or task owner retired before mutation dispatch')],
      };
    }
    // H4: begin revision-linked effect transaction (linked to task/plan step/idempotency).
    effectTx = beginEffectTransaction({
      tool_name: action.type,
      effect_class: effectClass,
      paths: txPaths,
      policy_decision_id: policyDecisionId,
      pre_revision: { compositeTreeHash: batchTx.preRevisionHash },
      ...(deps.taskId ? { task_id: deps.taskId } : {}),
      ...(deps.planStepId ? { plan_step_id: deps.planStepId } : {}),
      ...(idempotencyKey !== undefined ? { idempotency_key: idempotencyKey } : {}),
      ...(deps.isolationRequired && deps.isolationAvailable === false && deps.hostFallbackAllowed
        ? {
            boundary_escalation: {
              kind: 'host_execution' as const,
              reason: 'isolation_unavailable_explicit_host_fallback',
              explicit: true,
            },
          }
        : {}),
    });
    if (context.runDir) {
      effectIntentInput = {
        runDir: context.runDir,
        ...effectOwner,
        mutationBatchId: batchTx.batchId,
        effectClass: classifyToolEffect(action.type),
        toolName: action.type,
        targetPaths: txPaths,
        preImageHashes: batchTx.preBatchHash,
        targetParentIdentities: Object.fromEntries(txPaths.map(path => [path, captureEffectParentIdentity(path)])),
        ...(action.type === 'write_file'
          ? { intendedContent: action.content }
          : action.type === 'apply_patch'
            ? { intendedContent: action.patch }
            : {}),
      };
    }
  } else if (
    action.type === 'test_run' ||
    effectClass === 'non_idempotent_local_effect' ||
    effectClass === 'external_side_effect'
  ) {
    // A test process can change workspace files even though its capability is
    // idempotent. Record actual pre/post state just as for other shell effects.
    const preRevision = captureWorkspaceRevisionIdentity(workspaceRoot);
    effectTx = beginEffectTransaction({
      tool_name: action.type,
      effect_class: effectClass,
      paths: [],
      shell_side: true,
      pre_revision: preRevision,
      policy_decision_id: policyDecisionId,
      ...(deps.taskId ? { task_id: deps.taskId } : {}),
      ...(deps.planStepId ? { plan_step_id: deps.planStepId } : {}),
      ...(idempotencyKey !== undefined ? { idempotency_key: idempotencyKey } : {}),
    });
    if (context.runDir) {
      effectIntentInput = {
        runDir: context.runDir,
        ...effectOwner,
        mutationBatchId: effectTx.transaction_id,
        effectClass,
        toolName: action.type,
        targetPaths: [],
        preImageHashes: { workspace: preRevision.compositeTreeHash },
      };
    }
  }

  const mayMutateViaSubprocess =
    action.type === 'run_command' || action.type === 'test_run' || action.type === 'apply_patch';
  const governanceRepoRoot = session?.repoRoot || context.projectRoot || context.babelRoot;
  let governanceSnapshot: ReturnType<typeof snapshotGovernanceBytes> | null = null;
  if (mayMutateViaSubprocess && governanceRepoRoot) {
    try {
      governanceSnapshot = snapshotGovernanceBytes(
        governanceRepoRoot,
        session?.persistPath ? [session.persistPath] : [],
        deps.governanceFs,
        session?.baseline?.trustedGitCommonDir,
      );
    } catch (err) {
      if (err instanceof ProtectedInspectError) {
        incrementBlocks(context.runId);
        if (session) markSessionInvalidated(session);
        if (session?.lease) invalidateLease(session.lease.leaseId);
        return {
          action,
          terminal: true,
          results: [
            {
              exit_code: 1,
              stdout: '',
              stderr: `[DENY_POLICY_INTEGRITY_DRIFT] Governance inspect failed (${err.path}); session invalidated.`,
            },
          ],
          policyDecision: 'deny',
          policyBlocked: true, preDispatchNoEffect: true,
          reasonCode: 'DENY_POLICY_INTEGRITY_DRIFT',
        };
      }
      throw err;
    }
  }

  const physicalDispatch = { started: false };
  try {
    const mapped = actionRequestFromAction(action);
    // An explicit host_profile/host_escalated boundary is a supported fallback
    // when Docker isolation is unavailable. The isolation broker has already
    // resolved and recorded that boundary; only fail closed when neither an
    // isolated executor nor an explicitly permitted host fallback exists.
    if (
      mapped &&
      requestRequiresIsolation(mapped) &&
      deps.isolationAvailable !== true &&
      deps.hostFallbackAllowed !== true
    ) {
      incrementBlocks(context.runId);
      return {
        action,
        terminal: false,
        results: [
          {
            exit_code: 1,
            stdout: '',
            stderr:
              mapped.capability === 'run_arbitrary_code'
                ? '[DENY_CAPABILITY_CONSTRAINT] Arbitrary interpreter/script execution requires an OS sandbox; host-user execution is denied.'
                : '[DENY_CAPABILITY_CONSTRAINT] Commands that execute repository-controlled code require an OS sandbox; host-user execution is denied.',
          },
        ],
        policyDecision: 'deny',
        policyBlocked: true, preDispatchNoEffect: true,
        reasonCode: 'DENY_CAPABILITY_CONSTRAINT',
      };
    }
    const isolateLocal =
      mapped !== null && CAPABILITY_KINDS[mapped.capability] === 'local';
    // A mutation that has passed every governed gate (policy, capability,
    // lease, scope) carries an invocation-scoped live-execution decision: the
    // DEFAULT dry-run must never silently swallow it with an exit-zero report
    // (the G01 write-drop defect — fresh environments default to dry-run, so
    // real edits vanished while the tool reported success). The decision is
    // async-local to THIS dispatch — it never flips the process-wide dry-run
    // state, so a later denial, throw, or cancellation cannot leave the
    // process "live", and concurrent sessions with different decisions stay
    // isolated. An operator's explicit choice (persisted flags, BABEL_DRY_RUN,
    // BABEL_LIVE) and shadow capture runs are unaffected.
    const defaultLive = resolveInvocationLiveDefault();
    // Baseline tests need the same execution opportunity as post-edit tests.
    // This changes only default simulation after policy, capability, lease,
    // scope and isolation gates pass; it grants no execution authority.
    // Explicit dry-run, plan mode and shadow capture remain previews/denials.
    const invocationLive = defaultLive && (
      effectClass === 'reconcilable_mutation' ||
      deps.requestedForegroundEffect === true ||
      (
        deps.mode !== 'plan' &&
        liveCertificationEpochs.get(context.runId) === certificationEpoch &&
        isCertificationCommand(action)
      )
    );
    const commandReleaseDecision = (): PermissionDecision =>
      signal?.aborted || context.runControl?.stop() ? 'deny' : decideWithLease(action, preset, leaseCtx).decision;
    const executionContext: ToolContext = {
      ...context,
      dispatchObservation: physicalDispatch,
      sessionId: context.sessionId ?? context.runId,
      ...(idempotencyKey ? { toolCallId: context.toolCallId ?? idempotencyKey } : {}),
      ...(deps.readonlyRuntimeQuery ? { readonlyRuntimeQuery: true as const } : {}),
      ...(action.type === 'run_command' || action.type === 'test_run' ? { authorizeCommandRelease: () => {
        const decision = commandReleaseDecision();
        return decision === 'allow' || (decision === 'ask' && operatorApproved);
      } } : {}),
      ...(foregroundOutput ? { foregroundOutput: {
        ...foregroundOutput,
        release: launch => foregroundOutput.release(() =>
          commandReleaseDecision() === 'allow' ? launch() : undefined),
        publish: write => foregroundOutput.publish(() =>
          decideWithLease({ type: 'write_file', path: foregroundOutput.path, content: '', createOnly: true },
            preset, leaseCtx).decision === 'allow' ? write() : undefined),
      } } : {}),
    };
    const executeInvocation = () => dispatchRunOperation(context.runControl, 'tool', dispatchId, () => {
      signal?.throwIfAborted();
      deps.onBeforeExecutorExecute?.();
      const prevented = context.runControl?.stop();
      if (prevented) throw new RunStoppedError(prevented);
      signal?.throwIfAborted();
      if (localCodeGrant && !isWorkspaceExecutionGrantCurrent(localCodeGrant, workspaceRoot)) {
        throw new WorkspaceExecutionChangedError();
      }
      if (effectIntentInput) dispatchEffect.intent = recordEffectIntent(effectIntentInput);
      const runTool = () => {
        executionStarted = true;
        return executor.execute(action, executionContext, budget);
      };
      return localCodeGrant
        ? withWorkspaceExecutionGrant(localCodeGrant, runTool)
        : runTool();
    });
    const execution = isolateLocal
      ? await runWithUnprivilegedChildEnv(() =>
          invocationLive ? runWithLiveExecution(executeInvocation) : executeInvocation(),
        )
      : await (invocationLive ? runWithLiveExecution(executeInvocation) : executeInvocation());
    let effectIntent = dispatchEffect.intent;
    if (execution.stopRequest) context.runControl?.requestStop(execution.stopRequest);
    if (batchTx && action.type === 'write_file' && action.createOnly) {
      const target = resolveWriteFileMutationPath(action.path, workspaceRoot);
      for (const result of execution.results) {
        const ownership = creationOwnershipFromTrustedEvidence(
          getTrustedFileCreationEvidence(result),
          target,
          action.content,
        );
        if (ownership && batchTx.preImages[target] === null) {
          WorkspaceTransactionManager.recordCreatedFileOwnership(batchTx, target, ownership);
          break;
        }
      }
    }

    // A lease revoked while queued persists an invalidated authority session.
    // Only when the bound supervisor proves the command never ran, that change
    // cannot be a subprocess mutation. Keep the revocation and settle the intent.
    const confirmedBackgroundRefusal = action.type === 'run_command' &&
      execution.results.length === 1 && execution.results[0]?.denial !== undefined &&
      execution.results[0].process_started !== true && deps.backgroundNotStarted?.() === true
    if (governanceSnapshot && governanceRepoRoot && !confirmedBackgroundRefusal) {
      let recon: ReturnType<typeof reconcileGovernanceAfterEffect>;
      try {
        recon = reconcileGovernanceAfterEffect({
          repoRoot: governanceRepoRoot,
          before: governanceSnapshot,
          ...(session ? { session } : {}),
          ...(deps.governanceFs ? { fs: deps.governanceFs } : {}),
        });
      } catch (err) {
        if (err instanceof ProtectedInspectError) {
          incrementBlocks(context.runId);
          if (session) markSessionInvalidated(session);
          if (session?.lease) invalidateLease(session.lease.leaseId);
          return {
            action,
            terminal: true,
            results: [
              {
                exit_code: 1,
                stdout: '',
                stderr: `[DENY_POLICY_INTEGRITY_DRIFT] Governance inspect failed (${err.path}); session invalidated.`,
              },
            ],
            policyDecision: 'deny',
            policyBlocked: true,
            reasonCode: 'DENY_POLICY_INTEGRITY_DRIFT',
          };
        }
        throw err;
      }
      if (recon.mutated) {
        incrementBlocks(context.runId);
        if (session?.lease) invalidateLease(session.lease.leaseId);
        const restoreNote =
          recon.failed.length > 0
            ? `restore failed (${recon.failed.map((f) => f.reason).join(', ')}); session invalidated`
            : 'restored and authority session invalidated';
        return {
          action,
          terminal: false,
          results: [
            {
              exit_code: 1,
              stdout: '',
              stderr:
                `[DENY_POLICY_SELF_MUTATION] Subprocess mutated governance state ` +
                `(${recon.changed.join(', ')}); ${restoreNote}.`,
            },
          ],
          policyDecision: 'deny',
          policyBlocked: true,
          reasonCode: 'DENY_POLICY_SELF_MUTATION',
        };
      }
    }

    // A sandbox denial is a blocked invocation, not an executed command's
    // failure. Preserve that boundary after reconciling any opened effects so
    // callers cannot turn a pre-spawn denial into authoritative verifier data.
    const toolDenied = execution.results.some((result) => result.denial !== undefined);
    const toolFailed = toolDenied || execution.results.some((result) => result.exit_code !== 0);
    // Tool aliases do not change whether a completed local verifier has a known
    // workspace effect. Keep compound/unknown/external command semantics out of
    // this settlement path; this is not evidence of any external effect.
    const localVerifierEffect = (action.type === 'test_run' || action.type === 'run_command') &&
      isLocalVerificationCommand(action.command);
    const verifierProcessSettled = localVerifierEffect && execution.results.length === 1 &&
      execution.results.every(result => result.process_started === true && result.simulated !== true &&
        result.launch_failure === undefined && result.process_termination === 'exited' &&
        Number.isInteger(result.exit_code)) && !toolDenied;
    const verifierWorkspaceEffectObserved = (postRevision: ReturnType<typeof captureWorkspaceRevisionIdentity>): boolean => {
      const preRevision = effectTx?.pre_revision;
      return verifierProcessSettled && preRevision !== undefined &&
        'snapshotComplete' in preRevision && preRevision.snapshotComplete === true &&
        postRevision.snapshotComplete === true;
    };

    if (toolFailed) {
      let rollbackConflicts: string[] = [];
      const deniedBeforeStart = (deps.requestedForegroundEffect === true || localCodeGrant !== null ||
        confirmedBackgroundRefusal) &&
        execution.results.length === 1 && toolDenied && execution.results[0]?.process_started !== true;
      if (effectIntent && context.runDir) {
        effectIntent = recordEffectTerminal(context.runDir, effectIntent, {
          status: deniedBeforeStart ? 'cancelled' : 'failed',
          error: toolDenied ? 'tool execution denied' : 'tool returned a nonzero exit code',
        });
      }
      if (effectTx) {
        if (batchTx) {
          let rollbackResult: 'success' | 'failed' | 'partial' = 'failed';
          try {
            const undo = await WorkspaceTransactionManager.undoLastMutationBatch(batchTx, {
              lockContext: deps.lockContext,
              runDir: context.runDir,
            });
            rollbackResult = undo.verification ? 'success' : 'partial';
            rollbackConflicts = undo.conflicts;
          } catch {
            rollbackResult = 'failed';
          }
          const rolledBack = rollbackEffectTransaction(effectTx, rollbackResult);
          effectTx = {
            ...rolledBack,
            post_revision:
              rollbackResult === 'success'
                ? { compositeTreeHash: batchTx.preRevisionHash }
                : captureWorkspaceRevisionIdentity(workspaceRoot),
          };
        } else {
          const postRevision = captureWorkspaceRevisionIdentity(workspaceRoot);
          // A completed red check stays red. Complete workspace snapshots can
          // nevertheless settle its actual changed or unchanged local state.
          // Missing capture or uncertain processes still need reconciliation;
          // an exit code alone proves none of these facts.
          effectTx = verifierWorkspaceEffectObserved(postRevision) ? commitEffectTransaction(effectTx, postRevision) : {
            ...reconcileEffectTransaction(effectTx), post_revision: postRevision,
          };
        }
      }
      return {
        ...execution,
        ...(rollbackConflicts.length > 0 ? {
          results: execution.results.map((result, index) => index === 0
            ? { ...result, stderr: `${result.stderr}\n[ROLLBACK_CONFLICT] ${rollbackConflicts.join('; ')}` }
            : result),
        } : {}),
        policyDecision: toolDenied ? 'deny' : policyDecision,
        policyBlocked: toolDenied,
        ...(deniedBeforeStart ? { preDispatchNoEffect: true as const } : {}),
        ...(effectIntent ? { effectLedgerRecord: effectIntent } : {}),
        ...(effectTx ? { effectTransaction: effectTx } : {}),
      };
    }

    if (batchTx) {
      // An exit-zero tool result does not prove the requested write landed.
      // Compare observed post-operation bytes against the requested post-image
      // before marking the effect completed.
      const expectedPostImages =
        action.type === 'write_file'
          ? { [resolveWriteFileMutationPath(action.path, workspaceRoot)]: action.content }
          : undefined;
      batchTx = await WorkspaceTransactionManager.commitBatch(batchTx, {
        lockContext: deps.lockContext,
        ...(expectedPostImages ? { expectedPostImages } : {}),
      });
      const writeOutcome =
        action.type === 'write_file' && effectIntent?.intendedDigest
          ? classifyIntendedWriteOutcome(
              effectIntent.intendedDigest,
              batchTx.preBatchHash,
              batchTx.postBatchHash,
            )
          : null;
      // apply_patch: `git apply` fails on an already-applied patch, so an
      // exit-zero result with zero byte delta on every target means the
      // requested effect did not land.
      const applyPatchNoEffect =
        action.type === 'apply_patch' &&
        txPaths.length > 0 &&
        txPaths.every((p) => batchTx!.postBatchHash[p] === batchTx!.preBatchHash[p]);

      if (
        writeOutcome === 'unverified' ||
        (batchTx.verified === false &&
          (writeOutcome === 'effect_missing' || writeOutcome === 'postimage_mismatch' || !writeOutcome))
      ) {
        const failureDetail =
          writeOutcome === 'effect_missing'
            ? 'the requested content differs from the file bytes, which are unchanged'
            : writeOutcome === 'postimage_mismatch'
              ? 'the on-disk bytes changed, but not to the requested content'
              : 'observed post-operation bytes do not match the requested post-image';
        const message =
          `[MUTATION_POSTIMAGE_NOT_CONFIRMED] ${action.type} reported success but ` +
          `${failureDetail}. The effect is not marked completed.`;
        const undone = await rollbackBatchTx(batchTx, deps.lockContext, context.runDir);
        if (effectIntent && context.runDir) {
          recordEffectTerminal(context.runDir, effectIntent, {
            status: 'failed',
            error: message,
          });
        }
        if (effectTx) {
          effectTx = {
            ...rollbackEffectTransaction(effectTx, undone),
            post_revision:
              undone === 'success'
                ? { compositeTreeHash: batchTx.preRevisionHash }
                : captureWorkspaceRevisionIdentity(workspaceRoot),
          };
        }
        return {
          action,
          terminal: false,
          results: [{ exit_code: 1, stdout: '', stderr: message }],
          policyDecision,
          policyBlocked: false,
          ...(effectTx ? { effectTransaction: effectTx } : {}),
          mutationPaths: txPaths,
          preBatchHash: batchTx.preBatchHash,
          postBatchHash: batchTx.postBatchHash,
          mutationReceipt: {
            batchId: batchTx.batchId,
            ...(batchTx.sessionId ? { sessionId: batchTx.sessionId } : {}),
            startingRevision: batchTx.preRevisionHash,
            ...(batchTx.postRevisionHash ? { endingRevision: batchTx.postRevisionHash } : {}),
            affectedFiles: [...txPaths],
            preImageHashes: { ...batchTx.preBatchHash },
            postImageHashes: { ...batchTx.postBatchHash },
            changedBytes: batchTx.changedBytes,
            status: batchTx.status,
          },
        };
      }

      if (applyPatchNoEffect) {
        const message =
          '[MUTATION_POSTIMAGE_NOT_CONFIRMED] apply_patch reported success but no target file bytes changed.';
        const undone = await rollbackBatchTx(batchTx, deps.lockContext, context.runDir);
        if (effectIntent && context.runDir) {
          recordEffectTerminal(context.runDir, effectIntent, {
            status: 'failed',
            error: message,
          });
        }
        if (effectTx) {
          effectTx = {
            ...rollbackEffectTransaction(effectTx, undone),
            post_revision:
              undone === 'success'
                ? { compositeTreeHash: batchTx.preRevisionHash }
                : captureWorkspaceRevisionIdentity(workspaceRoot),
          };
        }
        return {
          action,
          terminal: false,
          results: [{ exit_code: 1, stdout: '', stderr: message }],
          policyDecision,
          policyBlocked: false,
          ...(effectTx ? { effectTransaction: effectTx } : {}),
          mutationPaths: txPaths,
          preBatchHash: batchTx.preBatchHash,
          postBatchHash: batchTx.postBatchHash,
          mutationReceipt: {
            batchId: batchTx.batchId,
            ...(batchTx.sessionId ? { sessionId: batchTx.sessionId } : {}),
            startingRevision: batchTx.preRevisionHash,
            ...(batchTx.postRevisionHash ? { endingRevision: batchTx.postRevisionHash } : {}),
            affectedFiles: [...txPaths],
            preImageHashes: { ...batchTx.preBatchHash },
            postImageHashes: { ...batchTx.postBatchHash },
            changedBytes: batchTx.changedBytes,
            status: batchTx.status,
          },
        };
      }

      if (effectIntent && context.runDir) {
        recordEffectTerminal(context.runDir, effectIntent, {
          status: 'completed',
          postImageHashes: batchTx.postBatchHash,
        });
      }
      if (effectTx) {
        effectTx = commitEffectTransaction(effectTx, {
          compositeTreeHash: batchTx.postRevisionHash ?? batchTx.preRevisionHash,
        });
      }
      if (liveCertificationEpochs.get(context.runId) === certificationEpoch) {
        mutationOwnership?.recordCommitted(batchTx);
      }
    } else if (effectTx) {
      const postRevision = captureWorkspaceRevisionIdentity(workspaceRoot);
      const unresolvedVerifierEffect = (action.type === 'test_run' || localVerifierEffect) &&
        !verifierWorkspaceEffectObserved(postRevision);
      effectTx = unresolvedVerifierEffect
        ? { ...reconcileEffectTransaction(effectTx), post_revision: postRevision }
        : commitEffectTransaction(effectTx, postRevision);
      if (effectIntent && context.runDir) {
        const captured = execution.results.length === 1 && execution.results[0]
          ? getTrustedHostShellInvocation(execution.results[0])?.capturedOutput : undefined;
        const intent = effectIntent;
        const runDir = context.runDir;
        const recordTerminal = (): true => {
          effectIntent = recordEffectTerminal(runDir, intent, {
            status: unresolvedVerifierEffect ? 'failed' : 'completed',
            ...(unresolvedVerifierEffect ? { error: 'verifier workspace effect settlement was not confirmed' } : {}),
            postImageHashes: {
              workspace: postRevision.compositeTreeHash,
              ...(captured ? { [`output:${captured.path}`]: captured.digest,
                [`output-identity:${captured.path}`]: captured.identity } : {}),
            },
          });
          return true;
        };
        if (captured && foregroundOutput?.settle(recordTerminal) !== true) {
          return { action, terminal: false, policyDecision: 'deny', policyBlocked: true,
            results: [{ exit_code: 1, stdout: '', stderr: 'Output was written, but its owner could not settle the effect.' }] };
        }
        if (!captured) recordTerminal();
      }
    }

    return {
      ...execution,
      policyDecision,
      policyBlocked: false,
      ...(effectTx ? { effectTransaction: effectTx } : {}),
      ...(effectIntent ? { effectLedgerRecord: effectIntent } : {}),
      ...(batchTx ? {
        mutationPaths: txPaths,
        preBatchHash: batchTx.preBatchHash,
        postBatchHash: batchTx.postBatchHash,
        mutationReceipt: {
          batchId: batchTx.batchId,
          ...(batchTx.sessionId ? { sessionId: batchTx.sessionId } : {}),
          startingRevision: batchTx.preRevisionHash,
          ...(batchTx.postRevisionHash ? { endingRevision: batchTx.postRevisionHash } : {}),
          affectedFiles: [...txPaths],
          preImageHashes: { ...batchTx.preBatchHash },
          postImageHashes: { ...batchTx.postBatchHash },
          changedBytes: batchTx.changedBytes,
          status: batchTx.status,
        },
      } : {})
    };
  } catch (error) {
    const effectIntent = dispatchEffect.intent;
    let errorToThrow: unknown = error;
    let rollbackConflicts: string[] = [];
    if (effectIntent && context.runDir) {
      try {
        recordEffectTerminal(context.runDir, effectIntent, {
          status: context.signal?.aborted || error instanceof RunStoppedError ||
            (error instanceof WorkspaceExecutionChangedError && !executionStarted) ? 'cancelled' : 'failed',
          error: error instanceof Error ? error.message : String(error),
        });
      } catch (ledgerError) {
        errorToThrow = new Error(`[EFFECT_LEDGER_SETTLEMENT_UNCERTAIN] Effect evidence could not be persisted; inspect the retained run before retrying. ${ledgerError instanceof Error ? ledgerError.message : String(ledgerError)}`, { cause: error });
      }
    }
    if (errorToThrow === error && error instanceof RunStoppedError && (!executionStarted || executor.tracksPhysicalDispatch && !physicalDispatch.started)) {
      const prevented = stoppedBeforeDispatch(policyDecision);
      if (prevented) return prevented;
    }
    if (errorToThrow === error && error instanceof WorkspaceExecutionChangedError && !executionStarted) {
      return { action, terminal: false, policyDecision: 'deny', policyBlocked: true, preDispatchNoEffect: true,
        reasonCode: 'DENY_MISSING_AUTHORITY', results: [policyBlockedToolResult(action, 'deny', error.message)] };
    }
    if (effectTx) {
      // True rollback result — never assume success.
      let rollbackResult: 'success' | 'failed' | 'partial' = 'failed';
      if (batchTx) {
        try {
          const undo = await WorkspaceTransactionManager.undoLastMutationBatch(batchTx, {
            lockContext: deps.lockContext,
            runDir: context.runDir,
          });
          rollbackResult = undo.verification ? 'success' : 'partial';
          rollbackConflicts = undo.conflicts;
        } catch {
          rollbackResult = 'failed';
        }
      }
      effectTx = {
        ...rollbackEffectTransaction(effectTx, rollbackResult),
        post_revision:
          batchTx && rollbackResult === 'success'
            ? { compositeTreeHash: batchTx.preRevisionHash }
            : captureWorkspaceRevisionIdentity(workspaceRoot),
      };
    }
    if (rollbackConflicts.length > 0) {
      const conflictDetail = `[ROLLBACK_CONFLICT] ${rollbackConflicts.join('; ')}`;
      if (errorToThrow instanceof Error) {
        errorToThrow.message = `${errorToThrow.message}\n${conflictDetail}`;
      } else {
        errorToThrow = new Error(`${String(error)}\n${conflictDetail}`, { cause: error });
      }
    }
    throw errorToThrow;
  }
}
