/**
 * contractEnforcement.ts — Bounded contract enforcement, lock checks, and scope validation
 *
 * Extracted from pipeline.ts (Phase 1B pipeline decomposition).
 */

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';

import {
  SwePlanSchema,
  type SwePlan,
  type QaVerdictReject,
  type PipelineMode,
} from '../schemas/agentContracts.js';
import { getRequestedTargetContract, normalizePathForComparison } from '../stages/taskShape.js';
import { isVerificationAssetPath, isLocalVerificationCommand } from '../agent/verificationTask.js';
import { commandsMatchForExecutableBinding } from '../agent/taskAcceptanceExecutableBinding.js';
import {
  AMBIGUOUS_LITERAL_BINDING_STATUS,
  EXACT_INSTRUCTION_DRIFT_STATUS,
  type ExactInvariantRegistry,
} from '../stages/exactInvariants.js';
import {
  summarizeExactInvariantFailure,
  verifyExactInvariants,
} from '../stages/exactInvariants.js';
import { getWorkspaceLockPath, readLock, isLockActive } from '../utils/locking.js';
import {
  isExternalBenchmarkTask,
  shouldEnforceBoundedPlanActivationContract,
} from '../pipeline/benchmarkTasks.js';
import type { ToolCallLog } from '../schemas/agentContracts.js';

// ─── Gate functions ──────────────────────────────────────────────────────────

export function shouldHaltWithoutApprovedPlan(
  mode: PipelineMode | string,
  approvedPlan: SwePlan | null,
): boolean {
  return mode === 'deep' && approvedPlan === null;
}

export function shouldRefuseWriteRequestForMode(
  mode: PipelineMode | string,
  requestedTargetCount: number,
): boolean {
  // 'chat' and 'plan' modes are read-only — refuse all file writes
  if (requestedTargetCount === 0) return false;
  return mode === 'chat' || mode === 'plan';
}

export function resolveCompletionStatusAfterExactInvariantCheck(
  exactInvariantFailure: string | null,
): 'COMPLETE' | 'EXACT_INSTRUCTION_DRIFT' | 'AMBIGUOUS_LITERAL_BINDING' {
  if (!exactInvariantFailure) {
    return 'COMPLETE';
  }
  return exactInvariantFailure.includes(`[${AMBIGUOUS_LITERAL_BINDING_STATUS}]`)
    ? AMBIGUOUS_LITERAL_BINDING_STATUS
    : EXACT_INSTRUCTION_DRIFT_STATUS;
}

export function evaluateExactInstructionInvariants(
  registry: ExactInvariantRegistry,
  projectRoot: string | null,
  toolCallLog: readonly ToolCallLog[] = [],
): string | null {
  return summarizeExactInvariantFailure(
    verifyExactInvariants({
      registry,
      projectRoot,
      toolCallLog,
    }),
  );
}

export function isReadOnlyEvidenceRequestPlan(approvedPlan: SwePlan): boolean {
  if (approvedPlan.plan_type !== 'EVIDENCE_REQUEST') {
    return false;
  }
  const readOnlyTools = new Set([
    'directory_list',
    'file_read',
    'semantic_search',
    'web_search',
    'web_fetch',
    'mcp_resource_list',
    'mcp_resource_read',
  ]);
  return (
    approvedPlan.minimal_action_set.length > 0 &&
    approvedPlan.minimal_action_set.every((step) => readOnlyTools.has(String(step.tool ?? '')))
  );
}

// ─── Workspace locks ─────────────────────────────────────────────────────────

export async function checkWorkspaceLocks(
  plan: z.infer<typeof SwePlanSchema>,
  babelRoot: string,
): Promise<{ halted: boolean; reason?: string }> {
  for (const step of plan.minimal_action_set) {
    if (step.tool === 'file_write' || step.tool === 'shell_exec') {
      const lockPath = getWorkspaceLockPath(step.target, babelRoot);
      const lock = readLock(lockPath);

      if (lock && isLockActive(lock)) {
        return {
          halted: true,
          reason: `Workspace lock conflict: "${step.target}" is locked by ${lock.agent_id} (Run: ${lock.run_id}) until ${lock.expires_at}.`,
        };
      }
    }
  }

  return { halted: false };
}

// ─── Bounded contract enforcement ────────────────────────────────────────────

export function extractWindowsAbsolutePaths(value: string): string[] {
  const quotedMatches = Array.from(
    value.matchAll(/["']([A-Za-z]:\\[^"']+)["']/g),
    (match) => match[1] ?? '',
  );
  const bareMatches = Array.from(
    value.matchAll(/\b([A-Za-z]:\\[^\s"'|;&]+)/g),
    (match) => match[1] ?? '',
  );
  return [...new Set([...quotedMatches, ...bareMatches])].filter(
    (match) => match.length > 0 && existsSync(match),
  );
}

export function collectBoundedContractViolations(
  swePlan: SwePlan,
  rawTask: string,
): QaVerdictReject | null {
  // Previously returned null for benchmark tasks, skipping bounded contract
  // enforcement entirely. Benchmark tasks now receive the same contract checks
  // as all other tasks — the external validation assumption was too permissive.
  const contract = getRequestedTargetContract(rawTask);
  if (contract.verification || contract.verificationOnly) {
    const firstWrite = swePlan.minimal_action_set.findIndex(step => step.tool === 'file_write');
    const failures = swePlan.minimal_action_set.flatMap(step => {
      const allowed = step.tool === 'file_write'
        ? contract.verification?.allowNewFiles === true && isVerificationAssetPath(String(step.target ?? ''))
        : step.tool === 'shell_exec' || step.tool === 'test_run'
          ? isLocalVerificationCommand(String(step.target ?? '')) && (!contract.verificationOnly ||
            contract.verificationOnly.some(command => commandsMatchForExecutableBinding(command, String(step.target ?? ''))))
          : ['file_read', 'directory_list', 'grep', 'glob', 'workspace_map', 'git_context'].includes(step.tool);
      return allowed ? [] : [{ tag: 'SFDIPOT-P' as const,
        condition: `[VERIFICATION_TASK_SCOPE] Step ${step.step} exceeds behavioral checking: ${step.tool} ${step.target}.`,
        confidence: 5, fix_hint: 'Keep the implementation and existing tests unchanged; use permitted local checks and only authorized new verification assets.' }];
    });
    const requiredAsset = contract.verification?.requiredAsset;
    if (requiredAsset && (firstWrite < 0 || (requiredAsset === 'checked' &&
        !swePlan.minimal_action_set.slice(firstWrite + 1).some(step => step.tool === 'test_run')))) {
      failures.push({ tag: 'SFDIPOT-P', condition: '[VERIFICATION_TASK_SCOPE] The plan must include the requested new test file.',
        confidence: 5, fix_hint: requiredAsset === 'checked'
          ? 'Plan a new test file followed by test_run with the requested command.' : 'Plan the separate new test file.' });
    }
    return failures.length ? { verdict: 'REJECT', failure_count: failures.length, failures, overall_confidence: 5,
      proposed_fix_strategy: 'Limit the plan to the requested behavioral verification. Preserve existing files and all task constraints.' } : null;
  }
  if (contract.requestedTargets.length === 0 && !contract.readOnly) {
    return null;
  }

  const failures: QaVerdictReject['failures'] = [];
  const fileWriteTargets = swePlan.minimal_action_set
    .filter((step) => step.tool === 'file_write')
    .map((step) => ({
      step: step.step,
      target: normalizePathForComparison(String(step.target ?? '')),
    }))
    .filter((entry) => entry.target.length > 0);
  const fileWriteSet = new Set(fileWriteTargets.map((entry) => entry.target.toLowerCase()));
  const requestedTargetSet = new Set(
    contract.requestedTargets.map((target) => target.toLowerCase()),
  );

  // Bounded contract: every requested target must have an exact file_write step.
  if (contract.bounded) {
    for (const requestedTarget of contract.requestedTargets) {
      if (!fileWriteSet.has(requestedTarget.toLowerCase())) {
        failures.push({
          tag: 'INCOMPLETE_SUBMISSION',
          condition: `[BOUNDED_CONTRACT] Plan does not include an exact file_write step for requested output: ${requestedTarget}`,
          confidence: 5,
          fix_hint: 'Add an exact file_write step for every requested output path.',
        });
      }
    }
  }

  // Scope creep: detect writes to files not mentioned in the task.
  for (const fileWriteTarget of fileWriteTargets) {
    if (!requestedTargetSet.has(fileWriteTarget.target.toLowerCase())) {
      failures.push({
        tag: 'SFDIPOT-P',
        condition: `[SCOPE_CREEP] Step ${fileWriteTarget.step} writes a file not mentioned in the task: ${fileWriteTarget.target}. Task targets: ${contract.requestedTargets.join(', ')}`,
        confidence: contract.bounded ? 5 : 3,
        fix_hint: contract.readOnly ? 'Remove file_write steps: the owner task is read-only.' :
          'Remove file_write steps for files not mentioned in the task, or justify them explicitly in the plan rationale.',
      });
    }
  }

  if (failures.length === 0) {
    return null;
  }

  return {
    verdict: 'REJECT',
    failure_count: failures.length,
    failures,
    overall_confidence: 5,
    proposed_fix_strategy: contract.bounded
      ? 'Regenerate the plan so bounded tasks preserve the exact requested output path set with one file_write per requested file.'
      : 'Regenerate the plan so file_write targets stay within the files mentioned in the task.',
  };
}

export function parseLockedFilesEnv(raw: string | undefined): string[] {
  if (!raw?.trim()) {
    return [];
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.map((value) => String(value ?? '').trim()).filter((value) => value.length > 0);
    }
  } catch {
    // Fall through to comma-delimited compatibility parsing.
  }

  return raw
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

export function mergeLockedFiles(...groups: readonly string[][]): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const group of groups) {
    for (const file of group) {
      const normalized = normalizePathForComparison(file).replace(/^\.\//, '');
      const key = normalized.toLowerCase();
      if (!key || seen.has(key)) {
        continue;
      }
      seen.add(key);
      merged.push(normalized);
    }
  }
  return merged;
}

// Compatibility export: one artifact validator owns these postconditions.
export { verifyExactOutputSchemaArtifacts } from './exactOutputArtifacts.js';

// ─── Pre-executor activation gate ────────────────────────────────────────────

export function assertBoundedPlanActivationContract(
  approvedPlan: SwePlan,
  rawTask: string,
): string | null {
  if (!shouldEnforceBoundedPlanActivationContract(rawTask)) {
    return null;
  }

  const contract = getRequestedTargetContract(rawTask);
  if (contract.verification || contract.verificationOnly) {
    return collectBoundedContractViolations(approvedPlan, rawTask)?.failures.map(failure => failure.condition).join(' ') ?? null;
  }
  if(contract.readOnly && approvedPlan.minimal_action_set.some(step=>step.tool==='file_write'))return '[READ_ONLY_TASK] A read-only task cannot activate file_write steps.';
  if (!contract.bounded || contract.requestedTargets.length === 0) {
    return null;
  }

  const fileWriteTargets = approvedPlan.minimal_action_set
    .filter((step) => step.tool === 'file_write')
    .map((step) => normalizePathForComparison(String(step.target ?? '')))
    .filter((target) => target.length > 0);
  const fileWriteSet = new Set(fileWriteTargets.map((t) => t.toLowerCase()));
  const requestedTargetSet = new Set(contract.requestedTargets.map((t) => t.toLowerCase()));

  const missing = contract.requestedTargets.filter((t) => !fileWriteSet.has(t.toLowerCase()));
  const extra = fileWriteTargets.filter((t) => !requestedTargetSet.has(t.toLowerCase()));

  if (missing.length === 0 && extra.length === 0) {
    return null;
  }

  const parts: string[] = [];
  if (missing.length > 0) {
    parts.push(`missing required write targets: ${missing.join(', ')}`);
  }
  if (extra.length > 0) {
    parts.push(`unrequested write targets: ${extra.join(', ')}`);
  }
  return `[BOUNDED_CONTRACT_ACTIVATION_GATE] Approved plan failed pre-executor target check — ${parts.join('; ')}. Requested set: ${contract.requestedTargets.join(', ')}.`;
}
