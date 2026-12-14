import { deepVerifierResultDigest, type DeepVerifierRevision } from '../authority/deepVerifier.js'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { capturePhysicalWorkspace } from '../evidence/revisionBoundReceipt.js'
import { getTrustedHostShellInvocation } from '../sandbox.js'
import { hasHostCheckToolchain, withHostCheck, type HostCheck } from '../sandboxHostCheck.js'
import { analyzeVerifierIdentity } from '../services/verifierIdentity.js'
import { foregroundTaskClauses, formatArgvAsCommand, parseCommandArgv } from '../utils/commandArgv.js'
import { parseProcessObservationRequest } from '../utils/processObservationRequest.js'
import type { EvidenceBundle } from '../evidence.js';
import type { ToolCallRequest, ToolResult, ToolContext } from '../localTools.js';
import type { ToolCallLog } from '../schemas/agentContracts.js';
import { isVerifierCommand } from '../services/terminalStatus.js';
import { canonicalizeExecutorTargetForLog, getTarget } from '../stages/executorHelpers.js';
import { BABEL_ROOT } from './paths.js';
import { createExecutorKernel, getKernelToolMutationEvidence, type ExecutorKernel } from '../executor/kernel.js';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { assertPlannerPathsAllowed, scopedHandoffPath } from '../agent/planHandoff.js';
import { isLocalVerificationCommand } from '../agent/verificationTask.js';
import { VerificationAssetScope } from '../agent/verificationAssetScope.js';
import { readLocalNodeCheck } from '../agent/safe-node-check.js';
import { matchesNativeNodeTapCases } from '../agent/nativeTestResultCounts.js';
import { inferFreshTaskAcceptance } from '../agent/taskAcceptanceMeaning.js';
import { taskEditDenial } from '../agent/task-edit-constraints.js';
import { taskProhibitsDirectTestEdit } from '../agent/requestedLocalExecution.js';
import { chatProcessRestrictions, foregroundRestrictionProse, matchesForegroundCommandLimit, prohibitsForegroundCommand } from '../agent/chatForegroundCommitment.js';
import type { ChatToolAction } from '../agent/chatToolDefinitions.js';

/** Reuse the accepted verification facet at every staged execution boundary. */
export function scopeVerificationExecutorKernel(kernel: ExecutorKernel, scope: {
  projectRoot: string | null;
  task: string;
  allowNewFiles: boolean;
  commands?: readonly string[];
  isCurrent: () => boolean;
}): ExecutorKernel & { requestedCheckCount: number; hasCompletedNewAsset(requireCheck: boolean): boolean } {
  const prose = foregroundRestrictionProse(scope.task);
  const restrictions = chatProcessRestrictions(prose);
  const ownerProse = inferFreshTaskAcceptance(scope.task).activeProse;
  const requestedChecks = foregroundTaskClauses(ownerProse, true, 'keep-prefix').flatMap(clause => {
    const argv = parseProcessObservationRequest(clause);
    return argv ? [formatArgvAsCommand(argv)] : [];
  });
  const assets = scope.projectRoot && scope.allowNewFiles
    ? new VerificationAssetScope(scope.projectRoot, scope.isCurrent) : undefined;
  const checkedAssets = new Map<string, string>();
  return { ...kernel, requestedCheckCount: requestedChecks.length, hasCompletedNewAsset(requireCheck) {
    return !!assets && (requireCheck
      ? [...checkedAssets].some(([path, content]) => assets.matchesCreation(path, content))
      : assets.hasCurrentCreation());
  }, tools: { async execute(req, context) {
    const denied = (reason: string): ToolResult => ({ exit_code: 126, stdout: '',
      stderr: '[VERIFICATION_TASK_SCOPE] ' + reason,
      denial: { category: 'executor_policy', reason_code: 'verification_task_scope', message: reason,
        tool: req.tool, active_mode: kernel.policy.mode, required_mode: null, evidence: [] } });
    if (!scope.isCurrent()) return denied('The accepted verification task is no longer current. Nothing started.');
    if (req.tool === 'file_write' || req.tool === 'shell_exec' || req.tool === 'test_run') {
      const root = scope.projectRoot;
      if (!root) return denied('The physical project root is unavailable. Nothing started.');
      let action: ChatToolAction;
      if (req.tool === 'file_write') {
        if (!assets?.canWrite(req.path))
          return denied('Only new verification assets and their unchanged task-owned creations may be written. Pre-existing implementation and tests must remain unchanged.');
        action = { type: 'write_file', path: req.path, content: req.content };
        if (taskProhibitsDirectTestEdit(prose, action, root, 'verification-asset')) return denied('The task prohibits editing test files.');
      } else {
        action = { type: req.tool === 'shell_exec' ? 'run_command' : 'test_run', command: req.command,
          ...(req.working_directory ? { cwd: req.working_directory } : {}) };
        if (!isLocalVerificationCommand(req.command)) return denied('This task permits local verifier commands, not arbitrary code or external effects.');
        if (scope.commands && !scope.commands.some(command => matchesForegroundCommandLimit(command, req.command, root, req.working_directory)))
          return denied('Only the exact requested foreground checks may execute. No process started.');
        if (prohibitsForegroundCommand(prose, restrictions, req.command, root, req.working_directory))
          return denied('The task prohibits this command. No process started.');
      }
      const constraint = taskEditDenial(prose, action, root, () => false, true);
      let hostCheck: HostCheck | undefined;
      let checkedInputs: string[] = [];
      let expectedTestNames: string[] = [];
      if (constraint?.detail === 'task-path-limit' && req.tool === 'test_run' &&
          requestedChecks.includes(req.command) && matchesForegroundCommandLimit(req.command, req.command, root, req.working_directory)) {
        try {
          const physicalRoot = realpathSync.native(root);
          const capture = () => readLocalNodeCheck(physicalRoot, req.command, { pathLimited: true });
          const input = capture();
          if (input && hasHostCheckToolchain(physicalRoot, req.command)) {
            checkedInputs = input.tests.filter(path => assets?.matchesCreation(path, input.files.get(path)));
            expectedTestNames = input.testCaseNames;
            hostCheck = { root: physicalRoot, command: req.command, id: context.toolCallId ?? randomUUID(), files: input.files, tap: true,
              current: () => {
                try { return scope.isCurrent() && realpathSync.native(root) === physicalRoot && isDeepStrictEqual(capture(), input); }
                catch { return false; }
              } };
          }
        } catch { return denied(constraint.observation); }
      }
      if (constraint && (!hostCheck || withHostCheck(hostCheck,
        () => taskEditDenial(prose, action, hostCheck!.root, () => false, true)))) {
        return denied(constraint.observation);
      }
      const ownedContext: ToolContext = { ...context, projectRoot: root, onBeforeDispatch() {
        context.onBeforeDispatch?.();
        if (!scope.isCurrent()) throw new Error('VERIFICATION_TASK_RETIRED: No operation may start for an expired verification task.');
      } };
      if (req.tool !== 'file_write') {
        const check = hostCheck;
        if (!check) return kernel.tools.execute(req, ownedContext);
        const result = await withHostCheck(check, () => kernel.tools.execute(req, { ...ownedContext, toolCallId: check.id }));
        if (getTrustedHostShellInvocation(result)) {
          result.stderr = ['[verification] Executed in a private snapshot of the admitted Node inputs.', result.stderr].filter(Boolean).join('\n');
          if (matchesNativeNodeTapCases(result.stdout, expectedTestNames) &&
              !result.denial && !result.launch_failure && result.process_termination === 'exited' && check.current()) {
            for (const path of checkedInputs) checkedAssets.set(path, check.files.get(path)!);
            if (checkedInputs.length) result.stderr += '\n[verification] Included new test files: ' + checkedInputs.join(', ');
          }
        }
        return result;
      }
      const runDir = context.runDir;
      if (!runDir) return denied('The evidence run directory is unavailable. No verification file was written.');
      try {
        const result = await assets!.execute(req.path, req.content, runDir,
          () => kernel.tools.execute({ ...req, createOnly: true }, ownedContext));
        assets!.record(req.path, req.content, [result], getKernelToolMutationEvidence(result)?.writeCommitted === true);
        return result;
      } catch (error) { return denied(error instanceof Error ? error.message : 'The verification asset could not be safely written.'); }
    }
    if (!['file_read', 'directory_list', 'grep', 'glob', 'workspace_map', 'git_context'].includes(req.tool))
      return denied('This task permits inspection, local checks and authorized new verification assets.');
    return kernel.tools.execute(req, context);
  } } };
}

/** A mutating Deep task keeps the operator's separate command restrictions. */
export function scopeExecutorCommands(kernel: ExecutorKernel, task: string, projectRoot: string | null): ExecutorKernel {
  const prose = foregroundRestrictionProse(task);
  const restrictions = chatProcessRestrictions(prose);
  return { ...kernel, tools: { async execute(req, context) {
    const root = projectRoot ?? context.projectRoot;
    if ((req.tool === 'shell_exec' || req.tool === 'test_run') &&
        (!root || prohibitsForegroundCommand(prose, restrictions, req.command, root, req.working_directory))) {
      const reason = root ? 'The task prohibits this command. No process started.'
        : 'The project root is unavailable. No process started.';
      return { exit_code: 126, stdout: '', stderr: reason, denial: {
        category: 'executor_policy', reason_code: 'task_command_scope', message: reason,
        tool: req.tool, active_mode: kernel.policy.mode, required_mode: null, evidence: [],
      } };
    }
    return kernel.tools.execute(req, context);
  } } };
}

/** Plan-bound dispatch fence: only reads and writes inside the approved scope. */
export function scopeExecutorKernel(kernel: ExecutorKernel, scope: { projectRoot: string; allowedPaths: string[] }): ExecutorKernel {
  return {
    ...kernel,
    tools: {
      async execute(req, context) {
        const denied = (): ToolResult => ({ exit_code: 126, stdout: '', stderr: '[PLAN_HANDOFF_GUARD] Tool request is outside the selected Plan scope or is not yet qualified for Plan-bound execution.' });
        if (req.tool !== 'file_read' && req.tool !== 'directory_list' && req.tool !== 'file_write') return denied();
        const path = String(req.path ?? '');
        if (assertPlannerPathsAllowed([path], scope.allowedPaths).length > 0) return denied();
        try {
          const root = realpathSync(scope.projectRoot); const physical = scopedHandoffPath(root, path);
          const expected = resolve(root, path); const normalize = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
          if (!physical || normalize(physical) !== normalize(expected)) return denied();
          if (existsSync(expected)) {
            const stat = lstatSync(expected);
            if (stat.isSymbolicLink()) return denied();
            if (stat.isDirectory()) {
              // Ordinary POSIX directories have multiple links; directory_list must not
              // inherit the regular-file single-link requirement (only reads/lists here).
              if (req.tool !== 'directory_list') return denied();
            } else if (stat.isFile()) {
              if (stat.nlink !== 1 || req.tool === 'directory_list') return denied();
            } else return denied();
          } else if (req.tool !== 'file_write') {
            return denied();
          }
        } catch { return denied(); }
        return kernel.tools.execute(req, context);
      },
    },
  };
}

const revisions = new WeakMap<ToolResult, DeepVerifierRevision>()

/** Preserve physical input witnesses only for commands actually dispatched by Deep. */
export async function executeExecutorTool(
  req: ToolCallRequest,
  evidenceOrContext: EvidenceBundle | ToolContext,
  kernel: ExecutorKernel = createExecutorKernel('deep'),
): Promise<ToolResult> {
  const context: ToolContext = 'babelRoot' in evidenceOrContext
    ? evidenceOrContext
    : {
        agentId: 'executor',
        runId: evidenceOrContext.runId,
        runDir: evidenceOrContext.runDir,
        babelRoot: BABEL_ROOT,
      };
  if (kernel.policy.mode !== 'deep' || (req.tool !== 'shell_exec' && req.tool !== 'test_run') ||
      (req.tool === 'shell_exec' && !isVerifierCommand(req.command) &&
        analyzeVerifierIdentity(req.command)?.family === 'unknown')) return kernel.tools.execute(req, context)

  const root = context.projectRoot ?? process.env['BABEL_PROJECT_ROOT'] ?? process.cwd()
  let before: string | null | undefined
  const result = await kernel.tools.execute(req, {
    ...context,
    onBeforeDispatch() {
      context.onBeforeDispatch?.()
      before = capturePhysicalWorkspace(root)?.digest ?? null
    },
  })
  const invocation = getTrustedHostShellInvocation(result)
  if (before === undefined || !invocation || result.denial || result.simulated || result.launch_failure ||
      result.process_started !== true || result.process_termination !== 'exited') return result
  // Current required commands are rooted at the project. A different cwd
  // could exercise a completely unrelated package with the same command.
  try {
    if (invocation.cwd !== realpathSync.native(root) ||
        JSON.stringify(invocation.argv) !== JSON.stringify(parseCommandArgv(req.command))) return result
  } catch {
    return result
  }
  revisions.set(result, {
    schema_version: 1, before, after: capturePhysicalWorkspace(root)?.digest ?? null,
    result_digest: deepVerifierResultDigest({ ...result, target: req.command }),
  })
  return result
}

export function buildExecutorToolCallEntry(params: {
  step: number;
  req: ToolCallRequest;
  toolResult: ToolResult;
  target?: string;
}): ToolCallLog {
  const revision = revisions.get(params.toolResult)
  const effect = getKernelToolMutationEvidence(params.toolResult)
  // A completed checker has an independently captured physical before/after
  // witness even when the executor did not open a mutation transaction. That
  // witness proves its workspace effect; exit status alone never does.
  const effectStatus = effect?.status === 'indeterminate' && !effect.hasEffectReceipt &&
      revision?.before && revision.after
    ? revision.before === revision.after ? 'confirmed_no_change' : 'confirmed_change'
    : effect?.status
  return {
    step: params.step,
    tool: params.req.tool,
    target: params.target ?? getTarget(params.req),
    exit_code: params.toolResult.exit_code,
    stdout: params.toolResult.stdout,
    stderr: params.toolResult.stderr,
    ...(params.toolResult.denial ? { denial: params.toolResult.denial } : {}),
    ...(params.toolResult.mcp_lifecycle ? { mcp_lifecycle: params.toolResult.mcp_lifecycle } : {}),
    ...(params.toolResult.checkpoint_ids
      ? { checkpoint_ids: params.toolResult.checkpoint_ids }
      : {}),
    ...(params.toolResult.directory_page ? { directory_page: params.toolResult.directory_page } : {}),
    ...(params.toolResult.glob_result ? { glob_result: params.toolResult.glob_result } : {}),
    ...(params.toolResult.simulated ? { simulated: true } : {}),
    ...(params.toolResult.process_started !== undefined ? { processExecuted: params.toolResult.process_started } : {}),
    ...(params.toolResult.process_termination !== undefined
      ? { processCompleted: params.toolResult.process_termination === 'exited' } : {}),
    ...(revision ? { verifier_revision: revision } : {}),
    ...(effect && effectStatus ? { effect_status: effectStatus, mutation_paths: [...effect.paths] } : {}),
    verified: params.toolResult.exit_code === 0,
  };
}

export function buildBlockedExecutorToolCallEntry(params: {
  step: number;
  req: ToolCallRequest;
  stderr: string;
  stdout?: string;
  target?: string;
}): ToolCallLog {
  return {
    step: params.step,
    tool: params.req.tool,
    target: params.target ?? getTarget(params.req),
    exit_code: 126,
    stdout: params.stdout ?? '(blocked before execution)',
    stderr: params.stderr,
    verified: false,
  };
}

export function formatToolDenialSummary(toolResult: ToolResult): string | null {
  return toolResult.denial
    ? `${toolResult.denial.category}/${toolResult.denial.reason_code}: ${toolResult.denial.message}`
    : null;
}

export function formatMcpLifecycleSummary(toolResult: ToolResult): string | null {
  return toolResult.mcp_lifecycle
    ? `${toolResult.mcp_lifecycle.phase}/${toolResult.mcp_lifecycle.outcome}${toolResult.mcp_lifecycle.reason_code ? ` (${toolResult.mcp_lifecycle.reason_code})` : ''}`
    : null;
}

export function buildNonRecoverableToolFailureCondition(
  req: ToolCallRequest,
  toolResult: ToolResult,
): string {
  const denialSummary = formatToolDenialSummary(toolResult);
  const mcpLifecycleSummary = formatMcpLifecycleSummary(toolResult);
  return (
    `${toolResult.denial && (req.tool === 'shell_exec' || req.tool === 'test_run') ? '[SHELL_COMMAND_DENIED] ' : ''}` +
    `${!toolResult.denial && (req.tool === 'shell_exec' || req.tool === 'test_run') && isVerifierCommand(req.command) ? '[VERIFIER_FAILED] ' : ''}` +
    `${!toolResult.denial && (req.tool === 'shell_exec' || req.tool === 'test_run') && !isVerifierCommand(req.command) ? '[SHELL_COMMAND_FAILED] ' : ''}` +
    `Tool ${req.tool} on "${getTarget(req)}" exited with code ${toolResult.exit_code}. ` +
    `stderr: ${toolResult.stderr.slice(0, 200)}` +
    `${denialSummary ? ` denial: ${denialSummary}` : ''}` +
    `${mcpLifecycleSummary ? ` mcp_lifecycle: ${mcpLifecycleSummary}` : ''}`
  );
}

export function getSuccessfulFileReadCacheEntry(
  req: ToolCallRequest,
  toolResult: ToolResult,
): { key: string; stdout: string } | null {
  if (req.tool !== 'file_read' || toolResult.exit_code !== 0 || !toolResult.stdout) {
    return null;
  }

  return {
    key: canonicalizeExecutorTargetForLog(String(req.path ?? ''), req.tool),
    stdout: toolResult.stdout,
  };
}

export function buildTruncationArtifactConditions(path: string): {
  reportCondition: string;
  resultCondition: string;
} {
  return {
    reportCondition:
      `[TRUNCATION_ARTIFACT] file_write for "${path}" contains the ` +
      `"... [N chars truncated] ..." history marker in its content. ` +
      `The executor copied truncated execution history instead of the FILE_READ_CACHE. ` +
      `Re-read the file from FILE_READ_CACHE and apply only the plan-specified changes.`,
    resultCondition:
      `[TRUNCATION_ARTIFACT] file_write for "${path}" contains truncation ` +
      `marker from execution history. Use FILE_READ_CACHE instead.`,
  };
}
