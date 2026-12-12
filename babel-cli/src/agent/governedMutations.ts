import { captureRecoveryPatchSnapshot, recoveryPatchSnapshotMatches, recoveryPatchFileFact, captureCompletedRecoveryPatchFact, recoveryPatchSnapshotKey } from './codingLoop/recoveryPatchSnapshot.js';
/**
 * Every file mutation, including exact string replace, uses one
 * governed policy / checkpoint / integrity / cache path.
 *
 * str_replace is implemented as: read → replace → executeActionWithPolicy(write_file).
 * Callers must not bypass this with direct writeFile.
 */

import { existsSync } from 'node:fs';
import { assessMutationEffect, type MutationEffectAssessment } from './mutationTools.js';
import { pinProjectRootEnv } from './projectRootPin.js';
import { getExecutionContext } from './executionContext.js';
import { readFile } from 'node:fs/promises';
import { compensatePatchWrites, type PatchRollbackOutcome } from './patchCompensation.js';
import type { EffectLedgerRecord } from '../executor/effectLedger.js';
import { captureEffectParentIdentity, type EffectParentIdentity } from '../executor/effectPathIdentity.js';
import { isAbsolute, resolve } from 'node:path';
import { getTrustedFileCreationEvidence, creationOwnershipFromTrustedEvidence, matchesTrustedCreationPath } from '../sandbox.js';

import { workbookTextWriteError } from '../sandboxFileWrites.js'
import { FileWriteMutex, canonicalizeLockPath, type FileLockHandle } from '../services/editReliability.js';
import { applyUniqueEdit, formatEditObservation } from './codingLoop/editApply.js';
import { applyPatchInMemory, parseUnifiedDiff } from './codingLoop/patchApply.js';
import type { ToolContext, ToolResult } from '../localTools.js';
import type { CreatedFileOwnership, MutationBatchReceipt } from '../services/workspaceTransactions.js';
import type { AgentAction } from './actions.js';
import {
  executeActionWithPolicy,
  type PolicyGatedExecutionResult,
  type ToolExecutionBudget,
  type ToolExecutor,
} from './toolExecutor.js';
import type { PermissionPreset } from './policy.js';
import type { AuthoritySessionContext } from '../authority/sessionContext.js';
import type { AutonomyLease } from '../authority/lease.js';
import type { BaselineManifest } from '../authority/integrity.js';

export interface StrReplaceInput {
  file_path: string;
  old_str: string;
  new_str: string;
}

export interface GovernedStrReplaceResult extends Pick<PolicyGatedExecutionResult, 'stopRequest' | 'notStarted'> {
  observation: string;
  exit_code: number;
  error?: string;
  policyBlocked: boolean;
  /** Terminal circuit-breaker or finish — loop must stop. */
  terminal: boolean;
  lineNumber?: number;
  absolutePath: string;
  policyDecision?: string;
  mutationPaths?: string[] | undefined;
  preBatchHash?: Record<string, string> | undefined;
  postBatchHash?: Record<string, string> | undefined;
  mutationReceipt?: MutationBatchReceipt | undefined;
  effectTransaction?: PolicyGatedExecutionResult['effectTransaction'];
  /** Exact edit validation failed before any executor dispatch. */
  preDispatchNoEffect?: boolean;
  /** Fuzzy assist auto-applied this write (similarity >= 0.90, unique candidate). */
  fuzzyAssisted?: true | undefined;
  /** Similarity of the fuzzy-assisted match, when fuzzyAssisted. */
  fuzzySimilarity?: number | undefined;
}

function resolveProjectPath(projectRoot: string, filePath: string): string {
  if (isAbsolute(filePath)) return filePath;
  return resolve(projectRoot, filePath);
}

function matchesCreatedTargetPath(evidencePath: string, targetPath: string): boolean {
  return matchesTrustedCreationPath(evidencePath, targetPath);
}

function governedControl(result: PolicyGatedExecutionResult | null | undefined, whollyUnstarted = true): Pick<PolicyGatedExecutionResult, 'stopRequest' | 'notStarted'> {
  return { ...(result?.stopRequest ? { stopRequest: result.stopRequest } : {}),
    ...(whollyUnstarted && result?.notStarted ? { notStarted: result.notStarted } : {}),
  };
}

/**
 * Apply exact string replacement through the central policy gate.
 * Uses write_file AgentAction so checkpoint, integrity, and cache invalidation
 * share the same path as other mutations.
 */
export async function governedStrReplace(
  input: StrReplaceInput,
  options: {
    projectRoot: string;
    context: ToolContext;
    preset?: PermissionPreset;
    executor?: ToolExecutor;
    budget?: ToolExecutionBudget;
    onAskApproval?: (action: AgentAction) => Promise<boolean>;
    onDispatchAuthorized?: () => { allowed: boolean; message?: string };
    onBeforeExecutorExecute?: () => void;
    authoritySession?: AuthoritySessionContext;
    lease?: AutonomyLease | null;
    baseline?: BaselineManifest;
    baselineRepoRoot?: string;
    protectedPaths?: readonly string[];
  },
): Promise<GovernedStrReplaceResult> {
  const preset = options.preset ?? 'workspace_write';
  const absolutePath = resolveProjectPath(options.projectRoot, input.file_path);
  const target = input.file_path;
  const error = workbookTextWriteError(absolutePath, options.projectRoot)
  if (error) return {
    observation: error, exit_code: 1, error, policyBlocked: false, terminal: false, absolutePath, preDispatchNoEffect: true,
  }

  return await FileWriteMutex.runExclusive(absolutePath, async (lockHandle) => {
    let content: string;
    try {
      content = await readFile(absolutePath, 'utf-8');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      observation: `### str_replace ${target}\nError: ${msg}`,
      exit_code: 1,
      error: msg,
      policyBlocked: false,
      terminal: false,
      absolutePath,
    };
  }

    const applied = applyUniqueEdit({
      content,
      oldStr: input.old_str,
      newStr: input.new_str,
    });
    if (!applied.ok) {
      // editApply already surfaces the scored near-miss suggestion
      // (did-you-mean lines X-Y with similarity) in the failure message.
      return {
        observation: formatEditObservation(target, applied),
        exit_code: 1,
        error: applied.message,
        policyBlocked: false,
        terminal: false,
        absolutePath,
        preDispatchNoEffect: true,
      };
    }
    const newContent = applied.content;
    const lineNumber = applied.startLine;
    const fuzzyAssisted = applied.matchKind === 'fuzzy_assist';
    const fuzzySimilarity = fuzzyAssisted ? (applied.fuzzySimilarity ?? 0) : undefined;
    const baseObservation = formatEditObservation(target, applied);
    const observation = fuzzyAssisted
      ? `${baseObservation}\nfuzzy_assist: similarity ${fuzzySimilarity?.toFixed(2)} — fuzzy-assisted write recorded in mutation receipt`
      : baseObservation;

    const action: AgentAction = {
      type: 'write_file',
      path: input.file_path,
      content: newContent,
    };

  // SafeExecutor resolves paths via BABEL_PROJECT_ROOT (same pin as ChatEngine).
  // Honor BABEL_DRY_RUN — never clear it here (safety harness / dry-run must stick).
  const restoreRoot = pinProjectRootEnv(options.projectRoot);

  let result: PolicyGatedExecutionResult;
  try {
    result = await executeActionWithPolicy(
      action,
      preset,
      options.context,
      {
        mutationRoot: options.projectRoot,
        lockContext: lockHandle,
        ...(options.executor ? { executor: options.executor } : {}),
        ...(options.budget ? { budget: options.budget } : {}),
        ...(options.onAskApproval ? { onAskApproval: options.onAskApproval } : {}),
        ...(options.onDispatchAuthorized ? { onDispatchAuthorized: options.onDispatchAuthorized } : {}),
        ...(options.onBeforeExecutorExecute ? { onBeforeExecutorExecute: options.onBeforeExecutorExecute } : {}),
        ...(options.authoritySession ? { authoritySession: options.authoritySession } : {}),
        ...(options.lease !== undefined ? { lease: options.lease } : {}),
        ...(options.baseline && options.baselineRepoRoot
          ? { baseline: options.baseline, baselineRepoRoot: options.baselineRepoRoot }
          : {}),
        ...(options.protectedPaths?.length ? { protectedPaths: options.protectedPaths } : {}),
      },
    );
  } finally {
    restoreRoot();
  }

  if (result.policyBlocked) {
    const stderr = result.results[0]?.stderr ?? 'policy blocked';
    return {
      observation: `### str_replace ${target}\nError: ${stderr}`,
      exit_code: 1,
      error: 'blocked',
      policyBlocked: true,
      terminal: result.terminal === true,
      ...governedControl(result),
      absolutePath,
      policyDecision: result.policyDecision,
      ...(result.mutationPaths ? { mutationPaths: result.mutationPaths } : {}),
      ...(result.preBatchHash ? { preBatchHash: result.preBatchHash } : {}),
      ...(result.postBatchHash ? { postBatchHash: result.postBatchHash } : {}),
      ...(result.mutationReceipt ? { mutationReceipt: result.mutationReceipt } : {}),
      ...(result.effectTransaction ? { effectTransaction: result.effectTransaction } : {}),
    };
  }

  const last = result.results[result.results.length - 1];
  const exitCode = last?.exit_code ?? 1;
  if (exitCode !== 0) {
    return {
      observation: `### str_replace ${target}\nError: ${last?.stderr ?? 'write failed'}`,
      exit_code: exitCode,
      error: last?.stderr ?? 'write failed',
      policyBlocked: false,
      terminal: result.terminal === true,
      ...governedControl(result),
      absolutePath,
      ...(result.mutationPaths ? { mutationPaths: result.mutationPaths } : {}),
      ...(result.preBatchHash ? { preBatchHash: result.preBatchHash } : {}),
      ...(result.postBatchHash ? { postBatchHash: result.postBatchHash } : {}),
      ...(result.mutationReceipt ? { mutationReceipt: result.mutationReceipt } : {}),
      ...(result.effectTransaction ? { effectTransaction: result.effectTransaction } : {}),
    };
  }

    return {
      observation,
      exit_code: 0,
      policyBlocked: false,
      terminal: result.terminal === true,
      ...governedControl(result),
      lineNumber,
      absolutePath,
      policyDecision: result.policyDecision,
      mutationPaths: result.mutationPaths,
      preBatchHash: result.preBatchHash,
      postBatchHash: result.postBatchHash,
      mutationReceipt: result.mutationReceipt,
      ...(fuzzyAssisted ? { fuzzyAssisted: true, fuzzySimilarity } : {}),
      ...(result.effectTransaction ? { effectTransaction: result.effectTransaction } : {}),
    };
  });
}

/** Map a ToolResult-shaped object for callers that expect executeTool shape. */
export function governedResultToToolResult(
  result: GovernedStrReplaceResult,
): ToolResult {
  return {
    exit_code: result.exit_code,
    stdout: result.exit_code === 0 ? result.observation : '',
    stderr: result.exit_code !== 0 ? result.error ?? result.observation : '',
  };
}

// ── apply_patch: governed unified-diff application ─────────────────────────

export interface GovernedApplyPatchResult extends Pick<PolicyGatedExecutionResult, 'stopRequest' | 'notStarted'> {
  observation: string;
  exit_code: number;
  error?: string;
  policyBlocked: boolean;
  /** Terminal circuit-breaker or finish — loop must stop. */
  terminal: boolean;
  absolutePaths: string[];
  policyDecision?: string;
  mutationPaths?: string[];
  preBatchHash?: Record<string, string>;
  postBatchHash?: Record<string, string>;
  mutationReceipt?: MutationBatchReceipt;
  effectTransaction?: PolicyGatedExecutionResult['effectTransaction'];
  /** Patch parse/validation/apply failed before any executor dispatch. */
  preDispatchNoEffect?: boolean;
  /** Original per-file evidence for a fully completed governed patch. */
  fileMutationEvidence?: Array<Pick<PolicyGatedExecutionResult, 'mutationReceipt' | 'effectTransaction'>>;
}

/** Summarize successful file dispatches without manufacturing a batch receipt. */
export function assessGovernedApplyPatchEffect(result: GovernedApplyPatchResult): MutationEffectAssessment {
  if (result.exit_code === 0 && result.fileMutationEvidence?.length) {
    const effects = result.fileMutationEvidence.map(evidence => assessMutationEffect({ tool: 'write_file', ...evidence }));
    if (effects.some(effect => effect.status === 'indeterminate' || effect.status === 'not_applicable')) {
      return { status: 'indeterminate', reason: 'a patch file has incomplete or conflicting mutation evidence' };
    }
    return effects.some(effect => effect.status === 'confirmed_change')
      ? { status: 'confirmed_change', reason: 'constituent file receipts prove a changed patch' }
      : { status: 'confirmed_no_change', reason: 'all constituent file receipts prove no change' };
  }
  return assessMutationEffect({ tool: 'apply_patch', error: result.error, exitCode: result.exit_code,
    policyBlocked: result.policyBlocked, mutationReceipt: result.mutationReceipt,
    effectTransaction: result.effectTransaction, preDispatchNoEffect: result.preDispatchNoEffect });
}

export interface ApplyPatchInput {
  patch: string;
}

/** Report a rollback truthfully: restored paths and paths deliberately left in place. */
function formatRollbackOutcome(rollback: PatchRollbackOutcome): string {
  const sections: string[] = [];
  if (rollback.rolledBack.length > 0) {
    sections.push(
      `Rolled back ${rollback.rolledBack.length} file(s): ${rollback.rolledBack.join(', ')}`,
    );
  }
  if (rollback.failures.length > 0) {
    sections.push(`Not restored: ${rollback.failures.join('; ')}`);
  }
  return sections.map((section) => `\n\n${section}`).join('');
}

/**
 * A failure result may only carry effect-transaction evidence that covers the
 * whole patch. A per-file dispatch transaction proves nothing about the other
 * targets, and presenting it as batch evidence let a patch that left a file
 * modified classify as `confirmed_no_change`. An unresolved effect is kept: it
 * can never be read as "no change", and withholding it would hide a partial
 * rollback from the caller. Note such a transaction is still scoped to the one
 * dispatched target — it is evidence of an unknown effect, not batch coverage.
 */
function batchScopedEffectTransaction(
  dispatch: PolicyGatedExecutionResult | null | undefined,
  batchPaths: string[],
): PolicyGatedExecutionResult['effectTransaction'] {
  const transaction = dispatch?.effectTransaction;
  if (!transaction) return undefined;
  if (transaction.status === 'rollback_failed' || transaction.status === 'reconcile_needed') {
    return transaction;
  }
  if (batchPaths.length === 0) return undefined;
  const covered = new Set(transaction.paths.map((path) => resolve(path)));
  return batchPaths.every((path) => covered.has(resolve(path))) ? transaction : undefined;
}

async function runExclusivePaths<T>(
  paths: string[],
  fn: (handles: FileLockHandle[]) => Promise<T>,
): Promise<T> {
  const ordered = [...new Set(paths.map((path) => canonicalizeLockPath(path)))].sort();
  const acquire = async (index: number, handles: FileLockHandle[]): Promise<T> => {
    if (index >= ordered.length) return fn(handles);
    const canonical = ordered[index];
    const path = paths.find((candidate) => canonicalizeLockPath(candidate) === canonical);
    if (!path) {
      throw new Error(`patch lock path missing: ${canonical}`);
    }
    return FileWriteMutex.runExclusive(
      path,
      async (handle) => acquire(index + 1, [...handles, handle]),
      { lockContext: handles },
    );
  };
  return acquire(0, []);
}

/**
 * Apply a unified diff through the central policy gate, identically to
 * str_replace: each target file's new content is written via a write_file
 * AgentAction so checkpoint, integrity, and cache invalidation share the same
 * path as other mutations. Whole-patch semantics are transactional: hunks are
 * applied in memory first; any failed hunk means nothing is written.
 */
export async function governedApplyPatch(
  input: ApplyPatchInput,
  options: {
    projectRoot: string;
    context: ToolContext;
    preset?: PermissionPreset;
    executor?: ToolExecutor;
    budget?: ToolExecutionBudget;
    onAskApproval?: (action: AgentAction) => Promise<boolean>;
    onDispatchAuthorized?: () => { allowed: boolean; message?: string };
    onRecoveryBatchAuthorized?: () => { allowed: boolean; message?: string };
    onBeforeExecutorExecute?: () => void;
    authoritySession?: AuthoritySessionContext;
    lease?: AutonomyLease | null;
    baseline?: BaselineManifest;
    baselineRepoRoot?: string;
    protectedPaths?: readonly string[];
  },
): Promise<GovernedApplyPatchResult> {
  const preset = options.preset ?? 'workspace_write';
  const parsed = parseUnifiedDiff(input.patch);
  if (!parsed.ok) {
    return {
      observation: `### apply_patch\nError: ${parsed.message}`,
      exit_code: 1,
      error: parsed.message,
      policyBlocked: false,
      terminal: false,
      absolutePaths: [],
      preDispatchNoEffect: true,
    };
  }

  const targets = parsed.files.map((f) => f.newPath || f.oldPath || '');
  const absolutePaths = targets.map((t) => resolveProjectPath(options.projectRoot, t));
  // Check the whole patch before reading binary targets or applying siblings.
  const error = absolutePaths.map(path => workbookTextWriteError(path, options.projectRoot)).find(Boolean)
  if (error) return {
    observation: error, exit_code: 1, error, policyBlocked: false, terminal: false, absolutePaths, preDispatchNoEffect: true,
  }
  const ownership = getExecutionContext()?.mutationOwnership;
  const priorOwnership = ownership?.snapshot(absolutePaths);

  // Phase A: read all target files.
  const contents = new Map<string, string>();
  const createdPaths = new Set<string>();
  for (let i = 0; i < parsed.files.length; i++) {
    const file = parsed.files[i];
    const absolutePath = absolutePaths[i];
    if (!file || !absolutePath) continue;
    if (contents.has(absolutePath)) continue; // same file addressed twice
    if (file.createsFile) {
      if (existsSync(absolutePath)) {
        const observation = `### apply_patch ${targets[i] ?? ''}\nError: creation target already exists`;
        return {
          observation,
          exit_code: 1,
          error: observation,
          policyBlocked: false,
          terminal: false,
          absolutePaths,
          preDispatchNoEffect: true,
        };
      }
      createdPaths.add(absolutePath);
      contents.set(absolutePath, '');
      continue;
    }
    try {
      contents.set(absolutePath, await readFile(absolutePath, 'utf-8'));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const observation = `### apply_patch ${targets[i] ?? ''}\nError: cannot read patch target: ${msg}`;
      return {
        observation,
        exit_code: 1,
        error: observation,
        policyBlocked: false,
        terminal: false,
        absolutePaths,
        preDispatchNoEffect: true,
      };
    }
  }

  // Phase B: apply hunks in memory — all-or-nothing.
  const applied = applyPatchInMemory(parsed.files, (path) => {
    const absolutePath = resolveProjectPath(options.projectRoot, path);
    return contents.get(absolutePath) ?? '';
  });
  if (!applied.ok) {
    const observation =
      `### apply_patch\nError: patch failed to apply — all-or-nothing, nothing was written\n\n${applied.diagnostics}`;
    return {
      observation,
      exit_code: 1,
      error: 'patch failed to apply',
      policyBlocked: false,
      terminal: false,
      absolutePaths,
      preDispatchNoEffect: true,
    };
  }

  // Exact bytes this patch writes per target — the ownership test for rollback.
  const writtenContents = new Map<string, string>();
  for (const appliedFile of applied.results) {
    writtenContents.set(
      resolveProjectPath(options.projectRoot, appliedFile.path),
      appliedFile.content,
    );
  }

  /**
   * When executor rollback is incomplete, patch compensation must consume host
   * attestation from the failing dispatch (including exit-nonzero results).
   * Success-path ownership alone is insufficient: a partial create can land
   * before the dispatch reports failure.
   */
  const compensateFailingDispatchTarget = async (
    absolutePath: string,
    intendedContent: string,
    createsFile: boolean | undefined,
    dispatch: PolicyGatedExecutionResult,
    lastResult: ToolResult | undefined,
  ): Promise<PatchRollbackOutcome> => {
    const effects = new Map(writtenEffects);
    if (dispatch.effectLedgerRecord) {
      effects.set(absolutePath, dispatch.effectLedgerRecord);
    }
    const ownership = new Map(createdFileOwnership);
    if (createsFile && lastResult) {
      const creation = getTrustedFileCreationEvidence(lastResult);
      const ownershipRecord = creationOwnershipFromTrustedEvidence(creation, absolutePath, intendedContent);
      if (ownershipRecord) {
        ownership.set(absolutePath, ownershipRecord);
      }
    }
    if (!writtenParents.has(absolutePath)) {
      writtenParents.set(absolutePath, captureEffectParentIdentity(absolutePath));
    }
    return compensatePatchWrites(
      [absolutePath],
      contents,
      createdPaths,
      writtenContents,
      effects,
      options.context,
      writtenParents,
      ownership,
    );
  };

  /**
   * Report the failing dispatch target's own residual state. Earlier files are
   * covered by rollbackWrittenPaths; failing-target compensation runs when
   * executor rollback is incomplete. Residual text must still match disk.
   */
  const dispatchTargetResidual = async (target: string): Promise<string> => {
    const preImage = createdPaths.has(target) ? null : (contents.get(target) ?? null);
    let current: string | null;
    try {
      current = await readFile(target, 'utf-8');
    } catch {
      current = null;
    }
    if (current === preImage) return '';
    if (createdPaths.has(target) && current !== null) {
      return `\n\nCreation conflict: ${target} appeared after the transaction snapshot and was preserved`;
    }
    if (current === writtenContents.get(target)) {
      return `\n\nNot restored: ${target}: the failing dispatch's write is still on disk`;
    }
    return `\n\nState unknown: ${target}: bytes match neither the pre-image nor this patch's write`;
  };

  // Phase C: dispatch each file's new content through the write_file gate,
  // identically to str_replace writes. Each file is re-validated under its
  // write lock before dispatch.
  const restoreRoot = pinProjectRootEnv(options.projectRoot);

  const dispatchOptions = {
    mutationRoot: options.projectRoot,
    ...(options.executor ? { executor: options.executor } : {}),
    ...(options.budget ? { budget: options.budget } : {}),
    ...(options.onAskApproval ? { onAskApproval: options.onAskApproval } : {}),
    ...(options.onDispatchAuthorized ? { onDispatchAuthorized: options.onDispatchAuthorized } : {}),
    ...(options.onBeforeExecutorExecute ? { onBeforeExecutorExecute: options.onBeforeExecutorExecute } : {}),
    ...(options.authoritySession ? { authoritySession: options.authoritySession } : {}),
    ...(options.lease !== undefined ? { lease: options.lease } : {}),
    ...(options.baseline && options.baselineRepoRoot
      ? { baseline: options.baseline, baselineRepoRoot: options.baselineRepoRoot }
      : {}),
    ...(options.protectedPaths?.length ? { protectedPaths: options.protectedPaths } : {}),
  };

  const recoverySnapshot = options.onRecoveryBatchAuthorized ? captureRecoveryPatchSnapshot(options.projectRoot,targets) : null;
  const completedRecoveryFacts = new Map<string,ReturnType<typeof recoveryPatchFileFact>>();
  let recoveryBatchAuthorized = false;
  const observations: string[] = [];
  const dispatchState: {
    lastPolicyDecision?: string;
    lastResult: PolicyGatedExecutionResult | null;
  } = { lastResult: null };
  const writtenPaths: string[] = [];
  const confirmedChangedPaths = new Set<string>();
  const fileMutationEvidence: NonNullable<GovernedApplyPatchResult['fileMutationEvidence']> = [];
  const writtenEffects = new Map<string, EffectLedgerRecord>();
  const writtenParents = new Map<string, EffectParentIdentity>();
  const createdFileOwnership = new Map<string, CreatedFileOwnership>();
  const rollbackWrittenPaths = (paths: string[], originals: Map<string, string>, created: Set<string>, written: Map<string, string>) =>
    compensatePatchWrites(paths, originals, created, written, writtenEffects, options.context, writtenParents, createdFileOwnership);

  try {
    await runExclusivePaths(absolutePaths, async (lockHandles) => {
      for (const result of applied.results) {
        const absolutePath = resolveProjectPath(options.projectRoot, result.path);
        const fileSection = parsed.files.find((f) => (f.newPath || f.oldPath) === result.path);
        const hunkCount = fileSection?.hunks.length ?? 0;

        let current: string;
        if (fileSection?.createsFile && existsSync(absolutePath)) {
          const conflictObservation = `### apply_patch ${result.path}\nError: creation target already exists — not applying this file`;
          if (writtenPaths.length > 0) {
            const rollback = await rollbackWrittenPaths(writtenPaths, contents, createdPaths, writtenContents);
            throw Object.assign(new Error('patch creation target appeared concurrently'), {
              governedPatchFailure: {
                observation: conflictObservation + formatRollbackOutcome(rollback),
                exit_code: 1, error: 'patch creation target appeared concurrently',
                policyBlocked: false, terminal: false, absolutePaths, preDispatchNoEffect: false,
              } satisfies GovernedApplyPatchResult,
            });
          }
          throw Object.assign(new Error('patch creation target appeared concurrently'), {
            governedPatchFailure: {
              observation: conflictObservation,
              exit_code: 1, error: 'patch creation target appeared concurrently',
              policyBlocked: false, terminal: false, absolutePaths, preDispatchNoEffect: true,
            } satisfies GovernedApplyPatchResult,
          });
        }
        try {
          current = await readFile(absolutePath, 'utf-8');
        } catch {
          current = '';
        }
        const expected = contents.get(absolutePath) ?? '';
        if (current !== expected) {
          const conflictObservation =
            `### apply_patch ${result.path}\nError: file changed since patch was computed — not applying this file`;
          if (writtenPaths.length > 0) {
            const rollback = await rollbackWrittenPaths(
              writtenPaths,
              contents,
              createdPaths,
              writtenContents,
            );
            const observation = conflictObservation + formatRollbackOutcome(rollback);
            throw Object.assign(new Error('patch target changed concurrently'), {
              governedPatchFailure: {
                observation,
                exit_code: 1,
                error: 'patch target changed concurrently',
                policyBlocked: false,
                terminal: false,
                absolutePaths,
                preDispatchNoEffect: false,
              } satisfies GovernedApplyPatchResult,
            });
          }
          throw Object.assign(new Error('patch target changed concurrently'), {
            governedPatchFailure: {
              observation: conflictObservation,
              exit_code: 1,
              error: 'patch target changed concurrently',
              policyBlocked: false,
              terminal: false,
              absolutePaths,
              preDispatchNoEffect: true,
            } satisfies GovernedApplyPatchResult,
          });
        }

        const action: AgentAction = {
          type: 'write_file',
          path: result.path,
          content: result.content,
          ...(fileSection?.createsFile ? { createOnly: true } : {}),
        };
        let dispatch: PolicyGatedExecutionResult;
        try {
          writtenParents.set(absolutePath, captureEffectParentIdentity(absolutePath));
          dispatch = await executeActionWithPolicy(action, preset, options.context, {
            ...dispatchOptions,
            onDispatchAuthorized: () => {
              const normal = options.onDispatchAuthorized?.() ?? { allowed:true };
              if (!normal.allowed) return normal;
              if (!recoveryBatchAuthorized && options.onRecoveryBatchAuthorized) {
                const admitted = options.onRecoveryBatchAuthorized();
                if (!admitted.allowed) return admitted;
                recoveryBatchAuthorized = true;
              }
              if (recoverySnapshot && !recoveryPatchSnapshotMatches(options.projectRoot,recoverySnapshot,completedRecoveryFacts)) {
                return {allowed:false,message:'[RECOVERY_CANDIDATE_DRIFT] Patch inputs changed before dispatch.'};
              }
              return normal;
            },
            lockContext: lockHandles,
          });
        } catch (dispatchError) {
          // An executor-level throw (timeout, transport fault, unexpected
          // error) can arrive after an earlier file was already written. A
          // dispatch was attempted, so an effect may exist: never claim the
          // pre-dispatch state and never leave the caller with a bare
          // exception plus a half-applied patch. Restore what this patch owns
          // and report what was and was not restored.
          const message =
            dispatchError instanceof Error ? dispatchError.message : String(dispatchError);
          const rollback = await rollbackWrittenPaths(
            writtenPaths,
            contents,
            createdPaths,
            writtenContents,
          );
          const observation =
            `### apply_patch ${result.path}\nError: ${message}` +
            formatRollbackOutcome(rollback) +
            (await dispatchTargetResidual(absolutePath));
          // Preserve the original error identity; only attach the structured
          // governed failure the caller reads.
          const failureError = dispatchError instanceof Error ? dispatchError : new Error(message);
          throw Object.assign(failureError, {
            governedPatchFailure: {
              observation,
              exit_code: 1,
              error: message,
              policyBlocked: false,
              terminal: false,
              absolutePaths,
              preDispatchNoEffect: false,
            } satisfies GovernedApplyPatchResult,
          });
        }
        dispatchState.lastResult = dispatch;
        dispatchState.lastPolicyDecision = dispatch.policyDecision;
        if (dispatch.policyBlocked) {
          const stderr = dispatch.results[0]?.stderr ?? 'policy blocked';
          let observation = `### apply_patch ${result.path}\nError: ${stderr}`;
          if (writtenPaths.length > 0) {
            const rollback = await rollbackWrittenPaths(
              writtenPaths,
              contents,
              createdPaths,
              writtenContents,
            );
            observation += formatRollbackOutcome(rollback);
          }
          const effectTransaction = batchScopedEffectTransaction(dispatch, absolutePaths);
          throw Object.assign(new Error('blocked'), {
            governedPatchFailure: {
              observation,
              exit_code: 1,
              error: 'blocked',
              policyBlocked: true,
              terminal: dispatch.terminal === true,
              ...governedControl(dispatch, writtenPaths.length === 0),
              absolutePaths,
              policyDecision: dispatch.policyDecision,
              preDispatchNoEffect: writtenPaths.length === 0,
              ...(dispatch.mutationPaths ? { mutationPaths: dispatch.mutationPaths } : {}),
              ...(dispatch.preBatchHash ? { preBatchHash: dispatch.preBatchHash } : {}),
              ...(dispatch.postBatchHash ? { postBatchHash: dispatch.postBatchHash } : {}),
              ...(dispatch.mutationReceipt ? { mutationReceipt: dispatch.mutationReceipt } : {}),
              ...(effectTransaction ? { effectTransaction } : {}),
            } satisfies GovernedApplyPatchResult,
          });
        }
        const last = dispatch.results[dispatch.results.length - 1];
        if ((last?.exit_code ?? 1) !== 0) {
          const stderr = last?.stderr ?? 'write failed';
          let observation = `### apply_patch ${result.path}\nError: ${stderr}`;
          if (writtenPaths.length > 0) {
            const rollback = await rollbackWrittenPaths(
              writtenPaths,
              contents,
              createdPaths,
              writtenContents,
            );
            observation += formatRollbackOutcome(rollback);
          }
          const failingRollback = await compensateFailingDispatchTarget(
            absolutePath,
            result.content,
            fileSection?.createsFile,
            dispatch,
            last,
          );
          observation += formatRollbackOutcome(failingRollback);
          observation += await dispatchTargetResidual(absolutePath);
          const effectTransaction = batchScopedEffectTransaction(dispatch, absolutePaths);
          throw Object.assign(new Error(stderr), {
            governedPatchFailure: {
              observation,
              exit_code: last?.exit_code ?? 1,
              error: stderr,
              policyBlocked: false,
              terminal: dispatch.terminal === true,
              ...governedControl(dispatch, writtenPaths.length === 0),
              absolutePaths,
              // The executor ran, so an effect may exist even though this
              // dispatch reported failure — `writtenPaths` only tracks files
              // that completed. Never claim the pre-dispatch state here.
              preDispatchNoEffect: false,
              ...(dispatch.mutationPaths ? { mutationPaths: dispatch.mutationPaths } : {}),
              ...(dispatch.preBatchHash ? { preBatchHash: dispatch.preBatchHash } : {}),
              ...(dispatch.postBatchHash ? { postBatchHash: dispatch.postBatchHash } : {}),
              ...(dispatch.mutationReceipt ? { mutationReceipt: dispatch.mutationReceipt } : {}),
              ...(effectTransaction ? { effectTransaction } : {}),
            } satisfies GovernedApplyPatchResult,
          });
        }
        fileMutationEvidence.push({
          ...(dispatch.mutationReceipt ? { mutationReceipt: dispatch.mutationReceipt } : {}),
          ...(dispatch.effectTransaction ? { effectTransaction: dispatch.effectTransaction } : {}),
        });
        if (fileSection?.createsFile && last) {
          const creation = getTrustedFileCreationEvidence(last);
          const ownershipRecord = creationOwnershipFromTrustedEvidence(creation, absolutePath, result.content);
          if (ownershipRecord) {
            createdFileOwnership.set(absolutePath, ownershipRecord);
          }
        }
        if (assessMutationEffect({
          tool: 'write_file', exitCode: last?.exit_code,
          mutationReceipt: dispatch.mutationReceipt, effectTransaction: dispatch.effectTransaction,
        }).status === 'confirmed_change') {
          for (const path of dispatch.mutationPaths ?? []) confirmedChangedPaths.add(path);
        }
        if (dispatch.effectLedgerRecord) writtenEffects.set(absolutePath, dispatch.effectLedgerRecord);
        writtenPaths.push(absolutePath);
        if (recoverySnapshot) {
          try {
            const provedHash=dispatch.effectLedgerRecord?.postImageHashes?.[absolutePath] ?? dispatch.mutationReceipt?.postImageHashes?.[absolutePath];
            const fact=captureCompletedRecoveryPatchFact(options.projectRoot,result.path,result.content,provedHash);
            const key=recoveryPatchSnapshotKey(options.projectRoot,result.path,recoverySnapshot.files.keys());
            completedRecoveryFacts.set(key,fact);
          } catch {
            const rollback=await rollbackWrittenPaths(writtenPaths,contents,createdPaths,writtenContents);
            throw Object.assign(new Error('Recovery patch postimage capture failed'),{governedPatchFailure:{
              observation:`### apply_patch ${result.path}\nError: recovery postimage was unavailable or changed.`+formatRollbackOutcome(rollback),
              exit_code:1,error:'Recovery patch postimage capture failed',policyBlocked:false,terminal:false,absolutePaths,preDispatchNoEffect:false,
            } satisfies GovernedApplyPatchResult});
          }
        }
        observations.push(
          `### apply_patch ${result.path}\nApplied ${hunkCount} hunk${hunkCount === 1 ? '' : 's'} (${result.strategies.join(' → ') || 'none'}).`,
        );
      }
    });
  } catch (err) {
    if (priorOwnership) ownership?.restore(priorOwnership, absolutePaths);
    const failure = (err as { governedPatchFailure?: GovernedApplyPatchResult }).governedPatchFailure;
    if (failure) return failure;
    throw err;
  } finally {
    restoreRoot();
  }

  const completedDispatch = dispatchState.lastResult;
  return {
    observation: observations.join('\n\n'),
    exit_code: 0,
    policyBlocked: false,
    terminal: completedDispatch?.terminal === true,
    ...governedControl(completedDispatch, false),
    absolutePaths,
    fileMutationEvidence,
    ...(dispatchState.lastPolicyDecision !== undefined
      ? { policyDecision: dispatchState.lastPolicyDecision }
      : {}),
    ...(confirmedChangedPaths.size > 0 ? { mutationPaths: [...confirmedChangedPaths] } : {}),
    ...(completedDispatch?.preBatchHash ? { preBatchHash: completedDispatch.preBatchHash } : {}),
    ...(completedDispatch?.postBatchHash ? { postBatchHash: completedDispatch.postBatchHash } : {}),
    ...(completedDispatch?.mutationReceipt ? { mutationReceipt: completedDispatch.mutationReceipt } : {}),
    ...(completedDispatch?.effectTransaction ? { effectTransaction: completedDispatch.effectTransaction } : {}),
  };
}
