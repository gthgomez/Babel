/**
 * chatBackgroundShell.ts — Chat-path wiring for background shell jobs.
 *
 * Kept out of chatEngine.ts to respect the architectural file-size ratchet
 * (chatEngine is already >2k lines and must not grow).
 */

import {
  awaitBackgroundShell,
  hasBackgroundShellJob,
  capObservationText,
  DEFAULT_BACKGROUND_JOB_TIMEOUT_MS,
  startBackgroundShell,
  getBackgroundShellJob,
  killBackgroundShell,
  type BackgroundShellJob,
  type AwaitBackgroundShellResult,
} from './backgroundShell.js';
import { SafeExecutor, validateExecutorShellCommand, type ToolResult } from '../sandbox.js';
import { readRuntimeMode } from '../config/runtimeMode.js';
import { isToolAllowedForExecutionProfile } from '../config/executionProfiles.js';
import { getScopedExecutionProfile } from '../config/executionPolicySelection.js';
import { evaluateGovernedIsolation, shouldUseDockerSandbox } from '../config/benchmarkContainer.js';
import { requiresDockerIsolation } from '../authority/commandSpec.js';
import { commandControlledRoots, resolveAndClassifyCommand } from '../authority/commandResolver.js';
import { childEnvForSandbox } from '../authority/unprivilegedChildEnv.js';
import { parseCommandArgv } from '../utils/commandArgv.js';
import {
  formatRegisteredToolObservation,
  type RunArtifactAccess,
} from './codingLoop/readArtifactExecutor.js';
import type { ChatToolAction } from './chatToolDefinitions.js';
import type {
  ChatCallbacks,
  ChatEngineActionExecutorHost,
} from './chatEngineContracts.js';
import { bindChatBackgroundPolicy, isChatBackgroundOwnerCurrent, prepareChatBackgroundDispatch, settleChatBackgroundVerifier } from './chatBackgroundVerifier.js';
import { defaultToolExecutor, type ToolExecutor, type PolicyGatedExecutionResult } from './toolExecutor.js';
import { isInvocationLive, refreshDryRunState } from '../localTools.js';

export interface BackgroundShellLogEntry {
  tool: string;
  target: string;
  working_directory?: string;
  preDispatchNoEffect?: true;
  processExecuted?: boolean;
  processCompleted?: boolean;
  processExitCode?: number;
  processTermination?: BackgroundShellJob['processTermination'];
  verifierExecuted?: true;
  processExecutionId?: string;
  detail?: string;
  error?: string;
  index: number;
  exit_code?: number;
  stdout?: string;
  stderr?: string;
}

export interface BackgroundShellActionCtx {
  projectRoot: string;
  tool: string;
  target: string;
  toolId: number;
  index: number;
  /** Owning engine run id — scopes turn-cancel kills to this engine's jobs. */
  ownerId?: string | undefined;
  /** Canonical tool-call id for BDNS process correlation. */
  toolCallId?: string | undefined;
  pushLog: (entry: BackgroundShellLogEntry) => void;
  onToolComplete?: ((id: number, detail?: string | undefined, error?: string | undefined, exitCode?: number | undefined) => void) | undefined;
  /** Invoked after local validation and immediately before transferring the job. */
  onBeforeQueue?: (() => void) | undefined;
  /** Revalidate a dispatch whose host supervisor has delayed the physical start. */
  authorizeLaunch?: (() => boolean) | undefined;
  /** Invoked immediately before awaiting a validated known background job. */
  onBeforeAwait?: (() => void) | undefined;
  /** Checks whether the submission still owns this suspended action. */
  isSubmissionCurrent?: (() => boolean) | undefined;
  /** Settles the action without exposing output after its owner was replaced. */
  settleStale?: (() => BackgroundShellActionResult) | undefined;
  artifactAccess?: RunArtifactAccess | undefined;
  artifactCallId?: string | undefined;
  onQueued?: ((job: BackgroundShellJob) => void) | undefined;
  onResult?: ((result: AwaitBackgroundShellResult) => Promise<{
    notes: string[];
    policyRejected?: boolean;
    verifierExecuted?: true;
  }>) | undefined;
}

export type BackgroundShellActionResult = { index: number; observation: string };

/** await_command — collect a background shell job. */
export async function executeAwaitCommandAction(
  action: { task_id: string; timeout_seconds?: number | undefined },
  ctx: BackgroundShellActionCtx,
): Promise<BackgroundShellActionResult> {
  const timeoutMs = (action.timeout_seconds ?? 120) * 1000;
  // Unknown ids are local validation failures, not an external await effect.
  if (hasBackgroundShellJob(action.task_id)) ctx.onBeforeAwait?.();
  const result = await awaitBackgroundShell(action.task_id, timeoutMs);
  if (ctx.isSubmissionCurrent && !ctx.isSubmissionCurrent()) {
    return ctx.settleStale?.() ?? { index: ctx.index, observation: '' };
  }
  const settlement = await ctx.onResult?.(result) ?? { notes: [] };
  if (ctx.isSubmissionCurrent && !ctx.isSubmissionCurrent()) {
    return ctx.settleStale?.() ?? { index: ctx.index, observation: '' };
  }
  // Null describes a running process. An unknown job is a local tool failure,
  // not a still-running verifier with a fabricated process status.
  const exitCode = settlement.policyRejected ? 1 : result.status === 'running' ? null : result.exit_code ?? 1;
  const detail = settlement.policyRejected ? 'background execution denied after process settlement' : result.timed_out
    ? 'timed_out (still running)'
    : `exit ${result.exit_code ?? -1} (${result.status})`;
  const job = getBackgroundShellJob(action.task_id);
  ctx.pushLog({
    tool: ctx.tool,
    target: job?.command ?? action.task_id,
    ...(job?.cwd ? { working_directory: job.cwd } : {}),
    ...(job?.preDispatchNoEffect ? { preDispatchNoEffect: true } : {}),
    ...(job?.processStarted === true ? { processExecuted: true } : {}),
    // Lifecycle completion is independent of the child exit status: nonzero
    // exits and host-recorded kills can still carry authoritative stderr.
    // A direct-child close never substitutes for owned process-tree settlement.
    processCompleted: job?.processCompleted === true && job.processStarted === true,
    ...(job?.processExitCode !== undefined ? { processExitCode: job.processExitCode } : {}),
    ...(job?.processTermination ? { processTermination: job.processTermination } : {}),
    ...(settlement.verifierExecuted ? { verifierExecuted: true as const } : {}),
    ...(job ? { processExecutionId: job.id } : {}),
    detail,
    index: ctx.index,
    exit_code: exitCode ?? 1,
    stdout: result.stdout.slice(0, 2000),
    stderr: result.stderr.slice(0, 1000),
  });
  ctx.onToolComplete?.(
    ctx.toolId,
    detail,
    result.timed_out || (exitCode !== null && exitCode !== 0) ? (result.stderr || detail) : undefined,
    exitCode ?? (result.timed_out ? 1 : 0),
  );
  const resultHeader = [
    `task_id: ${result.id}`,
    `command: ${result.command || '(unknown)'}`,
    `status: ${settlement.policyRejected ? 'policy_rejected' : result.status}`,
    `timed_out: ${result.timed_out}`,
    `elapsed_ms: ${result.elapsed_ms}`,
    `exit_code: ${exitCode ?? 'null'}`,
    ...(settlement.policyRejected ? [`process_exit_code: ${result.exit_code ?? 'null'}`] : []),
  ].join('\n');
  const actionForObservation: ChatToolAction = {
    type: 'await_command',
    task_id: action.task_id,
  };
  const observation = ctx.artifactAccess
    ? formatRegisteredToolObservation(
        actionForObservation,
        {
          exit_code: exitCode ?? -1,
          stdout: `${resultHeader}\n--- stdout ---\n${result.stdout || '(empty)'}`,
          stderr: result.stderr || '',
        },
        ctx.artifactAccess,
        ctx.artifactCallId ?? String(ctx.toolId),
        exitCode,
      )
    : [
        `### await_command ${action.task_id}`,
        `exit_code: ${exitCode ?? 'null'}`,
        '```',
        resultHeader,
        '--- stdout ---',
        capObservationText(result.stdout || '(empty)'),
        '--- stderr ---',
        capObservationText(result.stderr || '(empty)'),
        '```',
      ].join('\n');
  return {
    index: ctx.index,
    observation: [observation, ...settlement.notes].join('\n'),
  };
}

/** Binds await_command to the submission that dispatched it in Chat. */
export function executeChatAwaitCommandAction(
  action: Extract<ChatToolAction, { type: 'await_command' }>,
  ctx: {
    host: ChatEngineActionExecutorHost;
    projectRoot: string;
    tool: string;
    target: string;
    toolId: number;
    index: number;
    ownerGeneration: number;
    meta: { index: number; idempotencyKey?: string };
    callbacks: ChatCallbacks;
    artifactAccess?: RunArtifactAccess | undefined;
  },
): Promise<BackgroundShellActionResult> {
  const { host, ownerGeneration } = ctx;
  const job = getBackgroundShellJob(action.task_id);
  const awaitCallId = ctx.meta.idempotencyKey ??
    host._streamNativeToolCallIds[ctx.index] ?? `tool_call_${host._turnIndex}_${ctx.index}`;
  const isCurrent = () => host.isSubmissionCurrent(ownerGeneration) &&
    (!job || isChatBackgroundOwnerCurrent(host, job, ownerGeneration));
  const settleStale = () => host.settleStaleActionResult(ctx.tool, ctx.target, ctx.index,
    'background command does not belong to the current submission');
  if (!isCurrent()) return Promise.resolve(settleStale());
  return executeAwaitCommandAction(action, {
    projectRoot: ctx.projectRoot,
    tool: ctx.tool,
    target: ctx.target,
    toolId: ctx.toolId,
    index: ctx.index,
    pushLog: entry => {
      if (isCurrent()) host.toolCallLog.push(entry);
    },
    onToolComplete: ctx.callbacks.onToolComplete,
    onBeforeAwait: () => host.persistToolStartedAtExecutorDispatch(action, ctx.meta),
    isSubmissionCurrent: isCurrent,
    settleStale,
    artifactAccess: ctx.artifactAccess,
    artifactCallId: String(ctx.meta.idempotencyKey ?? ctx.toolId),
    onResult: result => settleChatBackgroundVerifier({
      host, job: getBackgroundShellJob(action.task_id), result, awaitCallId,
      generation: ownerGeneration, index: ctx.index,
    }),
  });
}
/** Bind background dispatch provenance and invalidation to the submitting Chat task. */
export function createChatBackgroundExecutor(
  action: Extract<ChatToolAction, { type: 'run_command' }>,
  ctx: Parameters<typeof executeChatAwaitCommandAction>[1],
): { executor: ToolExecutor; confirmedNotStarted: () => boolean; waitForQueue: (completion: Promise<PolicyGatedExecutionResult>) => Promise<BackgroundShellActionResult | null> } {
  const { host, ownerGeneration } = ctx;
  let queuedJob: BackgroundShellJob | undefined;
  const notStarted = (reasonCode: string, message: string): ToolResult => ({
    exit_code: 1, stdout: '', stderr: message,
    denial: {
      category: 'executor_policy', reason_code: reasonCode, message,
      tool: 'shell_exec', active_mode: null, required_mode: null, evidence: null,
    },
  });
  let announceQueue!: (result: BackgroundShellActionResult) => void;
  const queued = new Promise<BackgroundShellActionResult>(resolve => { announceQueue = resolve; });
  const executor: ToolExecutor = {
    mapAction: defaultToolExecutor.mapAction,
    async execute(agentAction, context, budget) {
      refreshDryRunState();
      if (!isInvocationLive() || process.env['BABEL_SHADOW_ROOT'] || host.options.toolExecutorForTesting) {
        return (host.options.toolExecutorForTesting ?? defaultToolExecutor).execute(agentAction, context, budget);
      }
      if (context.signal?.aborted || !host.isSubmissionCurrent(ownerGeneration)) {
        return { action: agentAction, terminal: false, results: [notStarted('BACKGROUND_DISPATCH_CANCELLED', 'Background dispatch cancelled before spawn.')] };
      }
      try {
        const { authorizeWorkspaceExecution } = await import('../config/workspaceTrust.js');
        await authorizeWorkspaceExecution(ctx.projectRoot);
      } catch (error) {
        return { action: agentAction, terminal: false, results: [notStarted('WORKSPACE_TRUST_REQUIRED', String(error instanceof Error ? error.message : error))] };
      }
      const queueResult = startChatBackgroundCommand(action, ctx, job => { queuedJob = job; },
        context.signal, context.authorizeCommandRelease);
      const job = queuedJob;
      // No child ran: preserve denial metadata so the governed caller cannot
      // promote this dispatch failure into an executed red verifier receipt.
      if (!job) return { action: agentAction, terminal: false, results: [notStarted('BACKGROUND_DISPATCH_NOT_STARTED', queueResult.observation)] };
      const onAbort = () => { if (!action.detached) killBackgroundShell(job.id); };
      context.signal?.addEventListener('abort', onAbort, { once: true });
      if (context.signal?.aborted) onAbort();
      announceQueue(queueResult);
      try {
        await job.done;
        if (job.preDispatchNoEffect) {
          return { action: agentAction, terminal: false, results: [
            notStarted('BACKGROUND_DISPATCH_NOT_STARTED', job.error ?? 'The background command was never released to run.'),
          ] };
        }
        const completed = await awaitBackgroundShell(job.id, 1);
        return { action: agentAction, terminal: false, results: [{
          exit_code: completed.exit_code ?? 1, stdout: completed.stdout, stderr: completed.stderr,
        }] };
      } finally { context.signal?.removeEventListener('abort', onAbort); }
    },
  };
  return {
    executor,
    confirmedNotStarted: () => queuedJob?.preDispatchNoEffect === true,
    async waitForQueue(completion) {
      // Attach rejection handling immediately: a caller may await the job much later.
      const settled = completion.then(() => null, () => null);
      const result = await Promise.race([queued, settled]);
      if (queuedJob) bindChatBackgroundPolicy(queuedJob, completion);
      return result;
    },
  };
}

function startChatBackgroundCommand(
  action: Extract<ChatToolAction, { type: 'run_command' }>,
  ctx: Parameters<typeof executeChatAwaitCommandAction>[1],
  onQueued: (job: BackgroundShellJob) => void,
  signal?: AbortSignal,
  authorizeCommandRelease?: () => boolean,
): BackgroundShellActionResult {
  const { host, ownerGeneration } = ctx;
  let register: ((job: BackgroundShellJob) => void) | undefined;
  let queuedJob: BackgroundShellJob | undefined;
  const authorityHash = host.parity.liveAuthority?.taskContract.contract_hash;
  return executeBackgroundRunCommandAction(action, {
    projectRoot: ctx.projectRoot, tool: ctx.tool, target: ctx.target,
    toolId: ctx.toolId, index: ctx.index,
    ownerId: host.engineRunId,
    toolCallId: ctx.meta.idempotencyKey,
    pushLog: entry => {
      if (queuedJob && host.isSubmissionCurrent(ownerGeneration)) host.toolCallLog.push(entry);
    },
    onToolComplete: (id, detail, error, exitCode) => {
      if (queuedJob && host.isSubmissionCurrent(ownerGeneration)) ctx.callbacks.onToolComplete?.(id, detail, error, exitCode);
    },
    onBeforeQueue: () => {
      register = prepareChatBackgroundDispatch(host, action.command, action.cwd,
        ownerGeneration, ctx.meta.idempotencyKey ?? String(ctx.toolId), signal);
    },
    authorizeLaunch: () => queuedJob !== undefined &&
      isChatBackgroundOwnerCurrent(host, queuedJob, ownerGeneration) &&
      authorityHash === host.parity.liveAuthority?.taskContract.contract_hash && isInvocationLive() &&
      authorizeCommandRelease?.() === true,
    onQueued: job => { queuedJob = job; register?.(job); onQueued(job); },
  });
}
/** run_command(background=true) — non-blocking shell with sandbox parity gates. */
export function executeBackgroundRunCommandAction(
  action: { command: string; cwd?: string | undefined; detached?: boolean | undefined },
  ctx: BackgroundShellActionCtx,
): BackgroundShellActionResult {
  const denyBg = (message: string, detail = 'denied'): BackgroundShellActionResult => {
    ctx.pushLog({
      tool: ctx.tool,
      target: ctx.target,
      detail,
      error: message,
      index: ctx.index,
      exit_code: 1,
    });
    ctx.onToolComplete?.(ctx.toolId, detail, message, 1);
    return {
      index: ctx.index,
      observation: `### run_command (background) ${ctx.target}\nexit_code: 1\n\`\`\`\n[policy] ${message}\n\`\`\``,
    };
  };

  if (readRuntimeMode() === 'plan') {
    return denyBg(
      'Planning Restricted: Cannot execute shell while in Plan Mode. Use exit_plan_mode first.',
      'plan_denied',
    );
  }

  if (!isToolAllowedForExecutionProfile(getScopedExecutionProfile(process.env['BABEL_EXECUTION_PROFILE']), 'shell_exec')) {
    return denyBg(
      'Execution profile does not allow shell_exec (background run_command blocked).',
      'profile_denied',
    );
  }

  // Docker sandbox profiles require containerized shellExec; async background
  // path is host-only — refuse rather than silently skip container isolation.
  if (shouldUseDockerSandbox(getScopedExecutionProfile(process.env['BABEL_EXECUTION_PROFILE']))) {
    return denyBg(
      'Background shell is not available under Docker sandbox profiles. Use foreground run_command.',
      'docker_sandbox_denied',
    );
  }

  const validation = validateExecutorShellCommand(
    action.command,
    process.platform,
    getScopedExecutionProfile(process.env['BABEL_EXECUTION_PROFILE']),
    { approvalQueue: true, projectRoot: ctx.projectRoot },
  );
  if (validation) {
    return denyBg(validation.message);
  }

  let safeCwd: string;
  try {
    const executor = new SafeExecutor(
      ctx.projectRoot,
      process.env['BABEL_SHADOW_ROOT'] || null,
      readRuntimeMode(),
    );
    safeCwd = executor.resolveSafe(action.cwd ?? ctx.projectRoot);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return denyBg(msg, 'cwd_denied');
  }

  let commandPolicy: ReturnType<typeof resolveAndClassifyCommand>;
  try {
    const [executable, ...args] = parseCommandArgv(action.command, process.platform);
    commandPolicy = resolveAndClassifyCommand(executable ?? '', args, {
      cwd: safeCwd,
      env: childEnvForSandbox(),
      platform: process.platform,
      repoRoot: ctx.projectRoot,
      controlledRoots: commandControlledRoots(ctx.projectRoot, process.env['BABEL_SHADOW_ROOT']),
    });
  } catch (err) {
    return denyBg(err instanceof Error ? err.message : String(err), 'command_policy_denied');
  }
  if (!commandPolicy.executable || commandPolicy.classification.executionRisk === 'forbidden') {
    return denyBg(
      `Command rejected — ${commandPolicy.classification.reason ?? 'executable could not be resolved'}: "${action.command}"`,
      'command_policy_denied',
    );
  }
  const isolation = evaluateGovernedIsolation(
    getScopedExecutionProfile(process.env['BABEL_EXECUTION_PROFILE']),
    process.env['BABEL_BENCHMARK_DOCKER_IMAGE']?.trim(),
  );
  const hostFallbackAuthorized = ['1', 'true', 'yes'].includes(
    (process.env['BABEL_ALLOW_HOST_FALLBACK'] ?? '').toLowerCase(),
  );
  const hostNativeProjectCode = isolation.kind === 'host_profile' &&
    isolation.profile === 'host_native' && commandPolicy.classification.executionRisk === 'project_code';
  if (requiresDockerIsolation(commandPolicy.classification.executionRisk) &&
      (isolation.kind === 'fail_closed' || isolation.kind === 'docker' ||
       (!hostFallbackAuthorized && !hostNativeProjectCode))) {
    return denyBg(
      `[sandbox] isolation_required: ${commandPolicy.classification.base || action.command} executes project or container-only code and is denied on the host.`,
      'isolation_required',
    );
  }

  try {
    ctx.onBeforeQueue?.();
    const job = startBackgroundShell({
      command: action.command,
      cwd: safeCwd,
      projectRoot: ctx.projectRoot,
      resolvedExecutable: commandPolicy.executable,
      timeoutMs: DEFAULT_BACKGROUND_JOB_TIMEOUT_MS,
      ...(ctx.authorizeLaunch ? { authorizeLaunch: ctx.authorizeLaunch } : {}),
      detached: action.detached === true,
      ...(ctx.ownerId !== undefined ? { ownerId: ctx.ownerId } : {}),
      ...(ctx.toolCallId !== undefined ? { toolCallId: ctx.toolCallId } : {}),
    });
    ctx.onQueued?.(job);
    ctx.pushLog({
      tool: ctx.tool,
      target: ctx.target,
      working_directory: safeCwd,
      processExecuted: job.processStarted === true,
      processCompleted: false,
      processExecutionId: job.id,
      detail: `background queued ${job.id}`,
      index: ctx.index,
      exit_code: 0,
    });
    ctx.onToolComplete?.(ctx.toolId, `queued ${job.id}`, undefined, 0);
    return {
      index: ctx.index,
      observation:
        `### run_command (background) ${ctx.target}\nexit_code: 0\n\`\`\`\n` +
        `Queued background job ${job.id} (runtime limit ${DEFAULT_BACKGROUND_JOB_TIMEOUT_MS / 1000}s after start).\n` +
        `Use await_command with task_id="${job.id}" to collect exit code and output.\n` +
        `The agent loop is free to continue while this command runs.\n` +
        `Arguments use the shared quote-aware parser; quote paths containing spaces. Shell operators and expansion are unsupported.\n\`\`\``,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    ctx.pushLog({
      tool: ctx.tool,
      target: ctx.target,
      working_directory: safeCwd,
      processExecuted: false,
      processCompleted: false,
      detail: 'error',
      error: msg,
      index: ctx.index,
      exit_code: 1,
    });
    ctx.onToolComplete?.(ctx.toolId, 'error', msg, 1);
    return {
      index: ctx.index,
      observation: `### run_command (background) ${ctx.target}\nexit_code: 1\n\`\`\`\n${msg}\n\`\`\``,
    };
  }
}
