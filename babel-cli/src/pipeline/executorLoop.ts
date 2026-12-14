import { evictFileReadCache } from './executorLoopCache.js';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import { compileContext } from '../compiler.js';
import { buildToolCapabilityPromptLines } from '../config/toolCapabilities.js';
import { resolveExecutionProfile } from '../config/executionProfiles.js';
import type { WorkspaceExecutionOwner } from '../config/workspaceTrust.js';
import { EvidenceBundle } from '../evidence.js';
import { runWithFallback, type TargetModel } from '../execute.js';
import {
  canPromptForToolApproval,
  DRY_RUN,
  promptUserJit,
  shouldJitApprove,
  ToolCallRequestSchema,
  type ToolCallRequest,
  type ToolResult,
} from '../localTools.js';
import { type RuntimeHookTraceEvent } from '../runtime/hooks.js';
import type { ChatEngineServices } from '../agent/chatEngineServices.js';
import { createExecutorKernel, type ExecutorKernel } from '../executor/kernel.js';
import { applyPreToolUseHooks } from './executorPreToolHooks.js';
import {
  IncrementalToolDetector,
  computeFingerprint,
  JitDenialError,
  PolicyBlockedDuplicateError,
} from '../ui/incrementalToolDetector.js';
import {
  InputCoordinator,
  promptPermissionDialog,
  type PermissionAction,
} from '../ui/inputCoordinator.js';
import { getActiveRenderer } from '../ui/waterfall.js';
import { autoCompactIfNeeded, createCompactionCircuitState } from '../services/compaction.js';
import { verifyAndRepairFileWrite } from './executorPostWriteVerification.js';
import type {
  AutonomousRepairProofAttemptEvidence,
  AutonomousRepairProofTimeline,
  CompletionGuardEvidence,
  RepairProofFileHash,
} from '../services/autonomousRepairProofEvidence.js';
import {
  buildFailureCapsule,
  formatFailureCapsuleForPrompt,
  maxAttemptsForRepairMode,
  validateRepairCapsuleChain,
} from '../services/repairGovernance.js';
import { writeExecutorSessionContext } from '../services/sessionContext.js';
import {
  buildAttemptSafetySummary,
  buildTerminalStatusSummary,
  isVerifierCommand,
  type RollbackMode,
  type TerminalStatus,
} from '../services/terminalStatus.js';
import {
  WorktreeSafetyController,
  createWorktreeSafetyController,
  type WorktreeRollbackStatus,
  type WorktreeRollbackSummary,
} from '../services/worktreeSafety.js';
import {
  ExecutorTurnSchema,
  type HaltTag,
  type SwePlan,
  type ToolCallLog,
} from '../schemas/agentContracts.js';
import {
  buildBenchmarkVerificationPromptLines,
  type BenchmarkVerificationResult,
} from '../stages/benchmarkVerification.js';
import {
  assertExecutorGate,
  buildExecutorRepairPrompt,
  buildExecutorTask,
  buildExecutorTurnPromptLegacy,
  buildHaltReport,
  buildTerminalReport,
  canonicalizeExecutorTargetForLog,
  classifyRunnerExhaustionHaltTag,
  collectTerminalContext,
  formatHistoryEntry,
  getExecutorProjectRoot,
  getTarget,
  isReliabilityRepairProofEnabled,
  isSameRecoverableCommandRetry,
  isWithinProjectRootPath,
  getReliabilityRepairProofMaxFailures,
  hashProjectFileForEvidence,
  readJsonArtifact,
  snapshotProjectFilesForSafety,
  RELIABILITY_REPAIR_PROOF_MARKER,
  resolveStepTargetPath,
  saveSessionState,
  summarizeVerifierStreamForEvidence,
  shouldForceRecoverableCommandRerun,
  type PendingRecoverableCommandRetry,
} from '../stages/executorHelpers.js';
import { guardedSafetySnapshot } from '../stages/guardedSafetySnapshot.js';
import {
  createRepairState,
  formatFailureFingerprint,
  recordRepairFailure,
  type RepairState,
} from '../stages/executorRepairState.js';
import {
  AMBIGUOUS_LITERAL_BINDING_STATUS,
  EXACT_INSTRUCTION_DRIFT_STATUS,
} from '../stages/exactInvariants.js';
import { runGodotArtifactRepairLoop } from '../stages/godotArtifactRepair.js';
import { seedGodotMobileScaffold } from '../stages/godotScaffoldSeeder.js';
import { evaluatePreCompleteGuards } from '../stages/preCompleteGuards.js';
import {
  evaluateRunnableArtifactGate,
  runnableArtifactGateBlocksCompletion,
  runnableArtifactGateHaltDecision,
} from '../stages/runnableArtifactGate.js';
import { runRuntimeVerification } from '../stages/runtimeVerificationRunner.js';
import {
  getDeterministicSimpleRepairWrite,
  getDirectBoundedWritePlan,
  getNextDeterministicSimpleWrite,
} from '../stages/simpleArtifactFallback.js';
import {
  getBoundedExecutorContractLines,
  getRequestedTargetContract,
  isAndroidWarningCleanupRequest,
  isWriteReportTarget,
  normalizePathForComparison,
  normalizeRequestedFileTargetsForBoundedContract,
} from '../stages/taskShape.js';
import {
  maybeHandleNewFilePreflightFastPath,
  normalizePlanTargetsAgainstRequestedOutputs,
  verifyBoundedTaskArtifacts,
  verifySuccessfulTextWriteTarget,
} from '../stages/verification.js';
import { getBenchmarkRuntimeInventoryLines } from './benchmarkRuntime.js';
import {
  BABEL_ROOT,
  BENCHMARK_INSTALL_RECOVERY_TAG,
  EXECUTOR_PATHS,
  MAX_EXECUTOR_TURNS,
  abs,
} from './paths.js';
import {
  getBenchmarkInstallRecoveryBlockReason,
  getExternalRepairRerunLimit,
  isBenchmarkDependencyInstallCommand,
  isExternalBenchmarkTask,
  shouldHaltExternalRepairRerun,
} from './benchmarkTasks.js';
import {
  buildEvidenceRequestCompletionCondition,
  buildExternalPostconditionFeedback,
  buildMaxTurnsExceededCondition,
  buildMissingPlannedFileWritesCondition,
  getMissingSuccessfulPlannedFileWrites as getCanonicalMissingSuccessfulPlannedFileWrites,
  shouldCompleteBoundedWriteTask,
} from './executorCompletionGates.js';
import {
  buildBlockedExecutorToolCallEntry,
  buildExecutorToolCallEntry,
  buildNonRecoverableToolFailureCondition,
  buildTruncationArtifactConditions,
  executeExecutorTool,
  scopeExecutorKernel,
  scopeExecutorCommands,
  scopeVerificationExecutorKernel,
  getSuccessfulFileReadCacheEntry,
} from './executorToolDispatch.js';
import { getRunAbortSignal, throwIfRunAborted } from '../runtime/runCancellation.js';
import {
  getAllowedToolsFromEnv,
  getNpmWrongWorkingDirectoryHint,
  inferCommandOnlyNoModificationRequest,
  inferVerifierCommandFromTask,
  isExecutorCommandPlaceholder,
  isOptionalVerifierRequest,
  isShellExecutionToolAvailable,
  isVerifierNotFoundFailure,
  shouldRecoverCommandFailure,
} from './executorRecovery.js';
import { areDirectoryPagesComplete, arePlannedActionsSatisfied, hasRepeatedPlannedActions, isEvidenceRequestPlanSatisfied } from './executorEvidenceRequests.js';
import { isLocalVerificationCommand } from '../agent/verificationTask.js';
import { resolveTaskShape } from '../config/chatTaskClass.js';
import type { ExecutorLoopResult } from './executorLoopTypes.js';
import {
  isExecutorToolShapePlaceholder,
  replaceExecutorRequestTarget,
} from './executorToolShape.js';
import { writeValidatedExecutionReport } from './executionReports.js';
import { evaluateExactInstructionInvariants } from './exactInstructionGuards.js';
import { verifyExactOutputSchemaArtifacts } from './exactOutputArtifacts.js';
import { emitRuntimeEvent, log, logDetail } from './logging.js';
import { hasMeaningfulRepairDiff, type RepairProofCapsuleArtifact } from './repairProof.js';
import { TurnHistory, type TurnRecord } from './turnHistory.js';

/**
 * Stage 4: runs the CLI Executor in a stateless text-loop via `runWithFallback`.
 *
 * Each iteration compiles a fresh prompt = base context + execution history +
 * next-action instruction, calls `runWithFallback` expecting an `ExecutorTurn`
 * (either a tool call or a completion signal), executes any tool call, and
 * appends the result to `executionHistory` for the next iteration.
 *
 * No Anthropic SDK — all LLM calls go through the same waterfall as Stages 1-3.
 */

// ── Extracted helper result types ──────────────────────────────────────────

type CompletionHandlerResult =
  | { kind: 'return'; result: ExecutorLoopResult }
  | {
      kind: 'continue';
      executionHistory: string;
      externalPostconditionFailures: number;
      nextTurnPrompt: string;
      condition: string;
    }
  | { kind: 'ok' };

type ToolFailureResult =
  | { kind: 'return'; result: ExecutorLoopResult }
  | {
      kind: 'continue';
      executionHistory: string;
      nextTurnPrompt: string;
      recoverableCommandFailures: number;
      currentRepairAttemptChangedFiles: Set<string>;
      currentRepairAttemptFileHashes: Record<string, RepairProofFileHash>;
      currentRepairAttemptInputCapsule: RepairProofCapsuleArtifact | null;
      latestFailureCapsuleArtifact: RepairProofCapsuleArtifact | null;
    }
  | { kind: 'ok' };

/**
 * Evict stale file read cache entries (stale if turn - lastUsed > 5),
 * then if cache still exceeds maxBytes, evict oldest entries until under budget.
 * Mutates the Maps in place and returns the updated byte counter.
 */

/**
 * Extracted: executes a direct bounded write plan without LLM calls, if one exists.
 * Returns null if no direct bounded plan is available (normal execution path).
 */ const appendExecutorToolLog = (toolCallLog: ToolCallLog[], entry: ToolCallLog, episodeSink?: { recordExecutorToolCall(entry: ToolCallLog): void } | null): void => { toolCallLog.push(entry); episodeSink?.recordExecutorToolCall(entry); };

async function runDirectBoundedWritePlan(
  kernel: ExecutorKernel,
  reliabilityRepairProofEnabled: boolean,
  approvedPlan: SwePlan,
  rawTask: string,
  toolCallLog: ToolCallLog[],
  evidence: EvidenceBundle,
  baseContext: string,
  reportWarnings: string[],
  executionHistory: string,
  persistExecutorContext: (
    status: 'ready_for_next_turn' | 'after_tool_call' | 'terminal',
    nextTurnPrompt: string,
    details?: { terminalStatus?: string; haltTag?: string; condition?: string },
  ) => Promise<void>, episodeSink?: { recordExecutorToolCall(entry: ToolCallLog): void } | null,
): Promise<ExecutorLoopResult | null> {
  const directBoundedPlan = reliabilityRepairProofEnabled || getRequestedTargetContract(rawTask).readOnly
    ? null
    : getDirectBoundedWritePlan(approvedPlan, rawTask, getExecutorProjectRoot());
  if (!directBoundedPlan) {
    return null;
  }
  const warning = `[EXECUTOR_DIRECT_BOUNDED_WRITE] Executing without model executor turns: ${directBoundedPlan.reason}.`;
  reportWarnings.push(warning);
  logDetail(warning);

  for (const write of directBoundedPlan.writes) {
    throwIfRunAborted();
    const stepNum = toolCallLog.length + 1;
    const toolResult = await executeExecutorTool(
      {
        tool: 'file_write',
        path: write.target,
        content: write.content,
      },
      {
        agentId: 'executor',
        runId: evidence.runId,
        runDir: evidence.runDir,
        babelRoot: BABEL_ROOT,
      },
      kernel,
    );

    const entry = buildExecutorToolCallEntry({
      step: stepNum,
      req: { tool: 'file_write', path: write.target, content: write.content },
      target: canonicalizeExecutorTargetForLog(write.target, 'file_write'),
      toolResult,
    });
    appendExecutorToolLog(toolCallLog, entry, episodeSink);

    const writeVerificationFailure =
      toolResult.exit_code === 0
        ? verifySuccessfulTextWriteTarget(write.target, getExecutorProjectRoot(), rawTask)
        : `Direct bounded file_write for "${write.target}" exited with code ${toolResult.exit_code}. ` +
          `stderr: ${toolResult.stderr.slice(0, 200)}`;
    if (writeVerificationFailure) {
      const report = buildHaltReport(
        toolCallLog,
        'STEP_VERIFICATION_FAIL',
        stepNum,
        writeVerificationFailure,
      );
      await persistExecutorContext('terminal', baseContext, {
        terminalStatus: 'EXECUTION_HALTED',
        haltTag: 'STEP_VERIFICATION_FAIL',
        condition: writeVerificationFailure,
      });
      writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
      log(`  Executor: EXECUTION_HALTED [STEP_VERIFICATION_FAIL] at step ${stepNum}`);
      return {
        toolCallLog,
        terminalStatus: 'EXECUTION_HALTED',
        haltTag: 'STEP_VERIFICATION_FAIL',
        condition: writeVerificationFailure,
      };
    }

    executionHistory += (executionHistory ? '\n\n' : '') + formatHistoryEntry(entry);
  }

  const semanticFailure = verifyBoundedTaskArtifacts(
    rawTask,
    toolCallLog,
    getExecutorProjectRoot(),
  );
  if (semanticFailure) {
    const report = buildHaltReport(
      toolCallLog,
      'STEP_VERIFICATION_FAIL',
      toolCallLog.length,
      semanticFailure,
    );
    await persistExecutorContext('terminal', baseContext, {
      terminalStatus: 'EXECUTION_HALTED',
      haltTag: 'STEP_VERIFICATION_FAIL',
      condition: semanticFailure,
    });
    writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
    log(
      '  Executor: EXECUTION_HALTED [STEP_VERIFICATION_FAIL] during direct bounded write verification',
    );
    return {
      toolCallLog,
      terminalStatus: 'EXECUTION_HALTED',
      haltTag: 'STEP_VERIFICATION_FAIL',
      condition: semanticFailure,
    };
  }

  const completion = {
    type: 'completion',
    status: 'EXECUTION_COMPLETE',
  } as const;
  const report = buildTerminalReport(completion, toolCallLog, evidence);
  await persistExecutorContext('terminal', baseContext, {
    terminalStatus: 'EXECUTION_COMPLETE',
  });
  writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
  log(`  Executor: EXECUTION_COMPLETE (${toolCallLog.length} steps, direct bounded write)`);
  return {
    toolCallLog,
    terminalStatus: 'EXECUTION_COMPLETE',
  };
}

/**
 * Extracted: handles terminal completion from the executor (EXECUTION_COMPLETE, EXECUTION_HALTED,
 * PARTIAL, ACTIVATION_REFUSED). Returns a discriminated union for the caller to dispatch on.
 */
async function handleExecutorCompletion(
  executorTurn: z.infer<typeof ExecutorTurnSchema>,
  rawTask: string,
  toolCallLog: ToolCallLog[],
  baseContext: string,
  executionHistory: string,
  fileReadCache: Map<string, string>,
  turnPrompt: string,
  evidence: EvidenceBundle,
  reportWarnings: string[],
  externalPostconditionFailures: number,
  finalCompletionGuardResult: { current: CompletionGuardEvidence },
  requestedTargetContract: ReturnType<typeof getRequestedTargetContract>,
  preCompleteVerificationTrace: BenchmarkVerificationResult[],
  runtimeHookTraceEvents: RuntimeHookTraceEvent[],
  repairAttemptTimeline: AutonomousRepairProofAttemptEvidence[],
  reliabilityRepairProofEnabled: boolean,
  totalJitLatencyMs: number,
  totalStreamPauseDurationMs: number,
  totalLockWaitMs: number,
  peakBufferBytes: number,
  getMissingSuccessfulPlannedFileWrites: () => string[],
  haltForIncompletePlan: (
    nextTurnPrompt: string,
    condition: string,
  ) => Promise<ExecutorLoopResult>,
  persistExecutorContext: (
    status: 'ready_for_next_turn' | 'after_tool_call' | 'terminal',
    nextTurnPrompt: string,
    details?: { terminalStatus?: string; haltTag?: string; condition?: string },
  ) => Promise<void>,
  writeRepairAttemptTimeline: (finalStatus?: string | null) => Promise<void>,
): Promise<CompletionHandlerResult> {
  // ── Terminal completion ──────────────────────────────────────────────────
  if (executorTurn.type === 'completion') {
    if (executorTurn.status === 'EXECUTION_COMPLETE') {
      const missingPlannedFileWrites = getMissingSuccessfulPlannedFileWrites();
      if (missingPlannedFileWrites.length > 0) {
        return {
          kind: 'return',
          result: await haltForIncompletePlan(turnPrompt, buildMissingPlannedFileWritesCondition(missingPlannedFileWrites)),
        };
      }

      const preCompleteGuards = evaluatePreCompleteGuards({
        rawTask,
        toolCallLog,
        projectRoot: getExecutorProjectRoot(),
        exactOutputSchemaFailure: verifyExactOutputSchemaArtifacts(
          rawTask,
          getExecutorProjectRoot(),
        ),
        exactInvariantFailure: evaluateExactInstructionInvariants(
          requestedTargetContract.exactInvariants,
          getExecutorProjectRoot(),
          toolCallLog,
        ),
      });
      runtimeHookTraceEvents.push(...preCompleteGuards.runtimeHookTraceEvents);
      if (preCompleteGuards.benchmarkVerification) {
        preCompleteVerificationTrace.push(preCompleteGuards.benchmarkVerification);
        emitRuntimeEvent('verification.decision', {
          hook_id: 'benchmark_verification.before_complete',
          contract_id: preCompleteGuards.benchmarkVerification.contractId,
          passed: preCompleteGuards.benchmarkVerification.passed,
          message: preCompleteGuards.benchmarkVerification.message,
        });
      }

      const semanticFailure = preCompleteGuards.semanticFailure;
      finalCompletionGuardResult.current = {
        status: semanticFailure ? 'fail' : 'pass',
        semantic_failure: semanticFailure,
        runtime_hook_event_count: preCompleteGuards.runtimeHookTraceEvents.length,
        benchmark_verification_status: preCompleteGuards.benchmarkVerification
          ? preCompleteGuards.benchmarkVerification.passed
            ? 'pass'
            : 'fail'
          : null,
      };
      if (semanticFailure) {
        if (isExternalBenchmarkTask(rawTask) && externalPostconditionFailures < 2) {
          externalPostconditionFailures += 1;
          const feedback = [
            `[Postcondition ${externalPostconditionFailures}] external_benchmark_verification -> requested output artifact`,
            'Exit code: 1',
            'Stdout: (empty)',
            `Stderr: ${semanticFailure}`,
            'Verification: FAILED',
          ].join('\n');
          executionHistory += (executionHistory ? '\n\n' : '') + feedback;
          const nextTurnAfterPostcondition = buildExecutorTurnPromptLegacy(
            baseContext,
            executionHistory,
            toolCallLog.length,
            fileReadCache,
          );
          log('  Executor: postcondition failed — continuing for autonomous repair');
          logDetail(semanticFailure);
          return {
            kind: 'continue',
            executionHistory,
            externalPostconditionFailures,
            nextTurnPrompt: nextTurnAfterPostcondition,
            condition: semanticFailure,
          };
        }

        const report = buildHaltReport(
          toolCallLog,
          'STEP_VERIFICATION_FAIL',
          toolCallLog.length,
          semanticFailure,
        );
        await persistExecutorContext('terminal', turnPrompt, {
          terminalStatus: 'EXECUTION_HALTED',
          haltTag: 'STEP_VERIFICATION_FAIL',
          condition: semanticFailure,
        });
        writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
        await writeRepairAttemptTimeline('EXECUTOR_HALTED');
        log(
          '  Executor: EXECUTION_HALTED [STEP_VERIFICATION_FAIL] after post-write semantic verification',
        );
        logDetail(semanticFailure);
        return {
          kind: 'return',
          result: {
            toolCallLog,
            terminalStatus: 'EXECUTION_HALTED',
            haltTag: 'STEP_VERIFICATION_FAIL',
            condition: semanticFailure,
          },
        };
      }

      const runtimeVerification = runRuntimeVerification({
        rawTask,
        toolCallLog,
        projectRoot: getExecutorProjectRoot(),
        babelRoot: BABEL_ROOT,
      });
      evidence.writeDebugFile(
        '10_runtime_verification.json',
        `${JSON.stringify(runtimeVerification, null, 2)}\n`,
      );

      const runnableArtifactGate = evaluateRunnableArtifactGate({
        rawTask,
        toolCallLog,
        projectRoot: getExecutorProjectRoot(),
        runtimeVerification,
      });
      evidence.writeDebugFile(
        '11_runnable_artifact_gate.json',
        `${JSON.stringify(runnableArtifactGate, null, 2)}\n`,
      );
      if (runnableArtifactGateBlocksCompletion(runnableArtifactGate)) {
        const repairLoop = runGodotArtifactRepairLoop({
          rawTask,
          toolCallLog,
          projectRoot: getExecutorProjectRoot(),
          initialGate: runnableArtifactGate,
          babelRoot: BABEL_ROOT,
          maxRepairAttempts: 2,
        });
        repairLoop.attempts.forEach((attemptEvidence, index) => {
          evidence.writeDebugFile(
            `${12 + index}_artifact_repair_attempt_${index + 1}.json`,
            `${JSON.stringify(attemptEvidence, null, 2)}\n`,
          );
        });
        if (repairLoop.status === 'REPAIRED_AND_COMPLETE') {
          const completion = {
            type: 'completion',
            status: 'EXECUTION_COMPLETE',
          } as const;
          const report = {
            ...buildTerminalReport(completion, toolCallLog, evidence),
            stage_status: 'REPAIRED_AND_COMPLETE',
            pipeline_completion_note:
              'Godot artifact repair completed only after fresh Babel-owned runtime verification and Runnable Artifact Gate PASS.',
            artifact_gate: repairLoop.finalGate,
          };
          await persistExecutorContext('terminal', turnPrompt, {
            terminalStatus: 'EXECUTION_COMPLETE',
            condition: repairLoop.reason,
          });
          writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
          await writeRepairAttemptTimeline('COMPLETE');
          log(
            `  Executor: REPAIRED_AND_COMPLETE (${toolCallLog.length} steps, Godot artifact repaired)`,
          );
          logDetail(repairLoop.reason);
          return {
            kind: 'return',
            result: {
              toolCallLog,
              terminalStatus: 'EXECUTION_COMPLETE',
            },
          };
        }

        const finalGate = repairLoop.finalGate ?? runnableArtifactGate;
        const haltDecision =
          repairLoop.status === 'EXECUTION_HALTED_REPAIR_BUDGET_EXCEEDED'
            ? {
                haltTag: 'REPAIR_BUDGET_EXCEEDED' as const,
                condition: [
                  'EXECUTION_HALTED_REPAIR_BUDGET_EXCEEDED',
                  `Runnable Artifact Gate status: ${finalGate.status}`,
                  `Target type: ${finalGate.target_type}`,
                  `Repair attempts: ${repairLoop.attempts.length}/2`,
                  `Reason: ${repairLoop.reason}`,
                  `Verification command: ${finalGate.verification_command ?? 'NO_RUNTIME_VERIFICATION'}`,
                  'Failed artifact checks:',
                  ...(finalGate.failed_artifact_checks.length > 0
                    ? finalGate.failed_artifact_checks.map(
                        (check) => `- ${check.id}: ${check.message}`,
                      )
                    : ['- None']),
                  `Next repair action: ${finalGate.next_repair_action ?? 'Manual repair required before completion.'}`,
                ].join('\n'),
              }
            : runnableArtifactGateHaltDecision(finalGate);
        const report = {
          ...buildHaltReport(
            toolCallLog,
            haltDecision.haltTag,
            Math.max(1, toolCallLog.length),
            haltDecision.condition,
          ),
          artifact_gate: finalGate,
        };
        await persistExecutorContext('terminal', turnPrompt, {
          terminalStatus: 'EXECUTION_HALTED',
          haltTag: haltDecision.haltTag,
          condition: haltDecision.condition,
        });
        writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
        await writeRepairAttemptTimeline('EXECUTOR_HALTED');
        log(`  Executor: EXECUTION_HALTED [${haltDecision.haltTag}] after runnable artifact gate`);
        logDetail(haltDecision.condition);
        return {
          kind: 'return',
          result: {
            toolCallLog,
            terminalStatus: 'EXECUTION_HALTED',
            haltTag: haltDecision.haltTag,
            condition: haltDecision.condition,
          },
        };
      }
    }

    const report = buildTerminalReport(executorTurn, toolCallLog, evidence);
    await persistExecutorContext('terminal', turnPrompt, {
      terminalStatus: executorTurn.status,
      ...(executorTurn.status === 'EXECUTION_HALTED'
        ? { haltTag: executorTurn.halt_tag, condition: executorTurn.condition }
        : {}),
      ...(executorTurn.status === 'ACTIVATION_REFUSED'
        ? { haltTag: 'ACTIVATION_GATE_FAIL', condition: executorTurn.reason }
        : {}),
    });
    writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
    await writeRepairAttemptTimeline(
      executorTurn.status === 'EXECUTION_COMPLETE' ? 'COMPLETE' : 'EXECUTOR_HALTED',
    );

    if (executorTurn.status === 'EXECUTION_COMPLETE') {
      log(`  Executor: EXECUTION_COMPLETE (${toolCallLog.length} steps)`);
      return {
        kind: 'return',
        result: {
          toolCallLog,
          terminalStatus: 'EXECUTION_COMPLETE',
          jitLatencyMs: totalJitLatencyMs,
          streamPauseDurationMs: totalStreamPauseDurationMs,
          lockWaitMs: totalLockWaitMs,
          bufferPeakBytes: peakBufferBytes,
        },
      };
    }
    if (executorTurn.status === 'EXECUTION_HALTED') {
      log(`  Executor: EXECUTION_HALTED [${executorTurn.halt_tag}]`);
      logDetail(executorTurn.condition);
      return {
        kind: 'return',
        result: {
          toolCallLog,
          terminalStatus: 'EXECUTION_HALTED',
          haltTag: executorTurn.halt_tag,
          condition: executorTurn.condition,
        },
      };
    }
    if (executorTurn.status === 'PARTIAL') {
      log(`  Executor: PARTIAL (repaired but not verified)`);
      return {
        kind: 'return',
        result: {
          toolCallLog,
          terminalStatus: 'PARTIAL',
        },
      };
    }
    log(`  Executor: ACTIVATION_REFUSED — ${executorTurn.reason}`);
    return {
      kind: 'return',
      result: {
        toolCallLog,
        terminalStatus: 'ACTIVATION_REFUSED',
        condition: executorTurn.reason,
      },
    };
  }
  return { kind: 'ok' };
}

/**
 * Extracted: handles tool failure (exit_code !== 0) with recoverable failure repair loops,
 * non-recoverable halts, and rollback. Returns a discriminated union for the caller.
 */
async function handleToolFailure(
  toolResult: ToolResult,
  req: ToolCallRequest,
  stepNum: number,
  entry: ToolCallLog,
  toolCallLog: ToolCallLog[],
  repairState: { current: RepairState },
  repairAttemptTimeline: AutonomousRepairProofAttemptEvidence[],
  currentRepairAttemptChangedFiles: Set<string>,
  currentRepairAttemptFileHashes: Record<string, RepairProofFileHash>,
  latestFailureCapsuleArtifact: RepairProofCapsuleArtifact | null,
  currentRepairAttemptInputCapsule: RepairProofCapsuleArtifact | null,
  pendingRecoverableCommandRetryState: { value: PendingRecoverableCommandRetry | null },
  maxRecoverableCommandFailures: number,
  recoverableCommandFailures: number,
  evidence: EvidenceBundle,
  turnPrompt: string,
  executionHistory: string,
  baseContext: string,
  fileReadCache: Map<string, string>,
  reportWarnings: string[],
  repairProofNotes: string[],
  reliabilityRepairProofEnabled: boolean,
  rawTask: string,
  approvedPlan: SwePlan,
  persistExecutorContext: (
    status: 'ready_for_next_turn' | 'after_tool_call' | 'terminal',
    nextTurnPrompt: string,
    details?: { terminalStatus?: string; haltTag?: string; condition?: string },
  ) => Promise<void>,
  writeRepairAttemptTimeline: (finalStatus?: string | null) => Promise<void>,
  rollbackTouchedFilesForFailure: (
    underlyingStatus: TerminalStatus,
    reason: string,
  ) => {
    summary: WorktreeRollbackSummary;
    terminalStatus: TerminalStatus;
    conditionPrefix: string;
  },
  markInputCapsuleConsumed: (capsule: RepairProofCapsuleArtifact | null) => void,
): Promise<ToolFailureResult> {
  // Command failures are often recoverable during autonomous work: the
  // executor can inspect stderr, patch a helper script, and retry. Policy
  // denials and integration lifecycle failures still halt immediately.
  if (!DRY_RUN && toolResult.exit_code !== 0) {
    const taskContract = getRequestedTargetContract(rawTask);
    if ((taskContract.verification || taskContract.verificationOnly) &&
        (req.tool === 'shell_exec' || req.tool === 'test_run') &&
        isLocalVerificationCommand(req.command) && !toolResult.denial && !toolResult.simulated &&
        !toolResult.launch_failure && toolResult.process_started === true && toolResult.process_termination === 'exited') {
      // Checking existing behavior does not authorize repairing the implementation.
      // Keep the red observation and let the model inspect its diagnostic or
      // report the result; normal command-repair rollback/retry machinery must
      // not invent an implementation obligation here.
      executionHistory += (executionHistory ? '\n\n' : '') + formatHistoryEntry(entry) +
        '\n\nThe local check completed with a failing result. This is a verification-only task: preserve the implementation and existing tests. ' +
        'Inspect the observed failure, correct only authorized task-owned verification assets, or report the result and its coverage limits. Do not repair implementation code without a new request.';
      return { kind: 'continue', executionHistory, recoverableCommandFailures,
        currentRepairAttemptChangedFiles, currentRepairAttemptFileHashes,
        currentRepairAttemptInputCapsule, latestFailureCapsuleArtifact,
        nextTurnPrompt: buildExecutorTurnPromptLegacy(baseContext, executionHistory, toolCallLog.length, fileReadCache) };
    }
    const denialSummary = toolResult.denial
      ? `${toolResult.denial.category}/${toolResult.denial.reason_code}: ${toolResult.denial.message}`
      : null;
    const mcpLifecycleSummary = toolResult.mcp_lifecycle
      ? `${toolResult.mcp_lifecycle.phase}/${toolResult.mcp_lifecycle.outcome}${toolResult.mcp_lifecycle.reason_code ? ` (${toolResult.mcp_lifecycle.reason_code})` : ''}`
      : null;
    if (
      (req.tool === 'shell_exec' || req.tool === 'test_run') &&
      !toolResult.denial &&
      !toolResult.mcp_lifecycle &&
      shouldRecoverCommandFailure(req.command, rawTask)
    ) {
      recoverableCommandFailures += 1;
      const repairDecision = recordRepairFailure(repairState.current, entry);
      repairState.current = repairDecision.state;
      const inputCapsule = currentRepairAttemptInputCapsule;
      markInputCapsuleConsumed(inputCapsule);
      const failureCapsule = buildFailureCapsule({
        attempt: repairState.current.failures.length,
        verifierStatus: 'fail',
        failedCommand: req.command,
        stdout: toolResult.stdout,
        stderr: toolResult.stderr,
        changedFiles: [...currentRepairAttemptChangedFiles],
      });
      const failureCapsuleId = `repair_failure_capsule_attempt_${failureCapsule.attempt}`;
      const failureCapsuleFilename = `12_${failureCapsuleId}.json`;
      const failureCapsulePath = join(evidence.runDir, failureCapsuleFilename);
      evidence.writeDebugFile(
        failureCapsuleFilename,
        `${JSON.stringify(
          {
            id: failureCapsuleId,
            source: 'executor_recoverable_command_failure',
            source_tool_call: entry,
            capsule: failureCapsule,
          },
          null,
          2,
        )}\n`,
      );
      latestFailureCapsuleArtifact = {
        id: failureCapsuleId,
        path: failureCapsulePath,
        capsule: failureCapsule,
      };
      const previousFailedAttempt =
        repairAttemptTimeline
          .filter((attempt) => attempt.status === 'REPAIR_ATTEMPT_FAILED')
          .at(-1) ?? null;
      const meaningfulDiffSincePreviousAttempt = hasMeaningfulRepairDiff(
        previousFailedAttempt,
        currentRepairAttemptFileHashes,
      );
      const repeatedFailureSignature =
        repairDecision.state.status === 'same_failure_repeated' ||
        repairDecision.state.status === 'strategy_exhausted'
          ? formatFailureFingerprint(repairDecision.state.lastFingerprint!)
          : null;
      repairAttemptTimeline.push({
        attempt: failureCapsule.attempt,
        kind: reliabilityRepairProofEnabled ? 'deterministic_stub' : 'live_cli',
        status: 'REPAIR_ATTEMPT_FAILED',
        changed_files: [...currentRepairAttemptChangedFiles].sort(),
        verifier_command: req.command,
        verifier_cwd: req.working_directory ?? null,
        verifier_exit_code: toolResult.exit_code,
        verifier_stdout_summary: summarizeVerifierStreamForEvidence(toolResult.stdout),
        verifier_stderr_summary: summarizeVerifierStreamForEvidence(toolResult.stderr),
        failure_capsule_id: failureCapsuleId,
        failure_capsule_path: failureCapsulePath,
        failure_capsule: failureCapsule,
        input_capsule_id: inputCapsule?.id ?? null,
        input_capsule_path: inputCapsule?.path ?? null,
        input_capsule_consumed: inputCapsule !== null,
        next_attempt_consumed_capsule: false,
        repeated_failure_signature: repeatedFailureSignature,
        meaningful_diff_since_previous_attempt: meaningfulDiffSincePreviousAttempt,
        file_hashes: currentRepairAttemptFileHashes,
      });
      currentRepairAttemptChangedFiles = new Set<string>();
      currentRepairAttemptFileHashes = {};
      currentRepairAttemptInputCapsule = latestFailureCapsuleArtifact;
      await writeRepairAttemptTimeline('IN_PROGRESS');
      const wrongWorkingDirectoryHint = getNpmWrongWorkingDirectoryHint(
        req.command,
        toolResult.stdout,
        toolResult.stderr,
        getExecutorProjectRoot(),
      );
      const verifierNotFound =
        isVerifierNotFoundFailure(req.command, toolResult.stdout, toolResult.stderr) &&
        wrongWorkingDirectoryHint === null;
      const repeatedVerifierFailure = repairDecision.state.status === 'same_failure_repeated';
      const repairBudgetExhausted = recoverableCommandFailures >= maxRecoverableCommandFailures;
      const underlyingFailureStatus: TerminalStatus = verifierNotFound
        ? 'VERIFIER_NOT_FOUND'
        : repeatedVerifierFailure
          ? 'REPAIR_REPEATED_FAILURE'
          : repairBudgetExhausted
            ? 'REPAIR_MAX_ATTEMPTS_REACHED'
            : 'VERIFIER_FAILED';
      const rollbackOutcome = rollbackTouchedFilesForFailure(
        underlyingFailureStatus,
        `Verifier command "${req.command}" failed on repair attempt ${failureCapsule.attempt}.`,
      );
      const rollbackFeedback = [
        '--- WORKTREE ROLLBACK ---',
        `Rollback status: ${rollbackOutcome.summary.status}`,
        `Restored files: ${rollbackOutcome.summary.restored_files.join(', ') || '(none)'}`,
        `Removed files: ${rollbackOutcome.summary.removed_files.join(', ') || '(none)'}`,
        `Failed files: ${rollbackOutcome.summary.failed_files.map((file) => file.path).join(', ') || '(none)'}`,
      ].join('\n');
      if (rollbackOutcome.terminalStatus === 'ROLLBACK_FAILED') {
        const condition = [
          rollbackOutcome.conditionPrefix,
          `[${underlyingFailureStatus}] Verifier command "${req.command}" failed before rollback completed.`,
          `Failed rollback files: ${rollbackOutcome.summary.failed_files.map((file) => `${file.path}: ${file.error}`).join('; ') || '(none)'}.`,
        ].join(' ');
        reportWarnings.push(condition);
        const report = buildHaltReport(toolCallLog, 'REPAIR_BUDGET_EXCEEDED', stepNum, condition);
        await persistExecutorContext('terminal', turnPrompt, {
          terminalStatus: 'EXECUTION_HALTED',
          haltTag: 'REPAIR_BUDGET_EXCEEDED',
          condition,
        });
        writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
        await writeRepairAttemptTimeline('ROLLBACK_FAILED');
        log(`  Executor: EXECUTION_HALTED [ROLLBACK_FAILED] at step ${stepNum}`);
        return {
          kind: 'return',
          result: {
            toolCallLog,
            terminalStatus: 'EXECUTION_HALTED',
            haltTag: 'REPAIR_BUDGET_EXCEEDED',
            condition,
          },
        };
      }
      if (verifierNotFound) {
        const underlyingCondition = [
          `[VERIFIER_NOT_FOUND] Verifier command "${req.command}" is missing or unavailable.`,
          `stdout: ${summarizeVerifierStreamForEvidence(toolResult.stdout) ?? '(empty)'}.`,
          `stderr: ${summarizeVerifierStreamForEvidence(toolResult.stderr) ?? '(empty)'}.`,
          'Recommended next action: define a runnable verifier or choose a task that can be verified with available commands.',
        ].join(' ');
        const finalStatus = rollbackOutcome.terminalStatus;
        const condition =
          finalStatus === 'VERIFIER_NOT_FOUND'
            ? underlyingCondition
            : `${rollbackOutcome.conditionPrefix} Underlying failure: ${underlyingCondition}`;
        reportWarnings.push(condition);
        const report = buildHaltReport(toolCallLog, 'STEP_VERIFICATION_FAIL', stepNum, condition);
        await persistExecutorContext('terminal', turnPrompt, {
          terminalStatus: 'EXECUTION_HALTED',
          haltTag: 'STEP_VERIFICATION_FAIL',
          condition,
        });
        writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
        await writeRepairAttemptTimeline(finalStatus);
        log(`  Executor: EXECUTION_HALTED [${finalStatus}] at step ${stepNum}`);
        return {
          kind: 'return',
          result: {
            toolCallLog,
            terminalStatus: 'EXECUTION_HALTED',
            haltTag: 'STEP_VERIFICATION_FAIL',
            condition,
          },
        };
      }
      if (repeatedVerifierFailure) {
        const underlyingCondition = [
          '[REPAIR_REPEATED_FAILURE] Same verifier failure repeated after a repair attempt.',
          `Repeated failure signature: ${repeatedFailureSignature ?? '(unknown)'}.`,
          `Meaningful diff since previous attempt: ${meaningfulDiffSincePreviousAttempt === null ? 'unknown' : String(meaningfulDiffSincePreviousAttempt)}.`,
          'Recommended next action: inspect the failure capsule and change repair strategy instead of repeating the same verifier failure.',
        ].join(' ');
        const finalStatus = rollbackOutcome.terminalStatus;
        const condition =
          finalStatus === 'REPAIR_REPEATED_FAILURE'
            ? underlyingCondition
            : `${rollbackOutcome.conditionPrefix} Underlying failure: ${underlyingCondition}`;
        reportWarnings.push(condition);
        const report = buildHaltReport(toolCallLog, 'REPAIR_BUDGET_EXCEEDED', stepNum, condition);
        await persistExecutorContext('terminal', turnPrompt, {
          terminalStatus: 'EXECUTION_HALTED',
          haltTag: 'REPAIR_BUDGET_EXCEEDED',
          condition,
        });
        writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
        await writeRepairAttemptTimeline(finalStatus);
        log(`  Executor: EXECUTION_HALTED [${finalStatus}] at step ${stepNum}`);
        return {
          kind: 'return',
          result: {
            toolCallLog,
            terminalStatus: 'EXECUTION_HALTED',
            haltTag: 'REPAIR_BUDGET_EXCEEDED',
            condition,
          },
        };
      }
      pendingRecoverableCommandRetryState.value = {
        tool: req.tool,
        command: req.command,
        workingDirectory: req.working_directory,
        timeoutSeconds: req.timeout_seconds,
        failedStep: stepNum,
        patchedTargetKeys: new Set(),
      };
      if (repairBudgetExhausted) {
        const underlyingCondition = [
          `[REPAIR_MAX_ATTEMPTS_REACHED] Recoverable command failure budget exceeded at step ${stepNum}.`,
          repairDecision.condition ??
            `Last fingerprint: ${formatFailureFingerprint(repairDecision.state.lastFingerprint!)}.`,
        ].join(' ');
        const finalStatus = rollbackOutcome.terminalStatus;
        const condition =
          finalStatus === 'REPAIR_MAX_ATTEMPTS_REACHED'
            ? underlyingCondition
            : `${rollbackOutcome.conditionPrefix} Underlying failure: ${underlyingCondition}`;
        reportWarnings.push(condition);
        const report = buildHaltReport(toolCallLog, 'REPAIR_BUDGET_EXCEEDED', stepNum, condition);
        await persistExecutorContext('terminal', turnPrompt, {
          terminalStatus: 'EXECUTION_HALTED',
          haltTag: 'REPAIR_BUDGET_EXCEEDED',
          condition,
        });
        writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
        await writeRepairAttemptTimeline(finalStatus);
        log(`  Executor: EXECUTION_HALTED [${finalStatus}] at step ${stepNum}`);
        return {
          kind: 'return',
          result: {
            toolCallLog,
            terminalStatus: 'EXECUTION_HALTED',
            haltTag: 'REPAIR_BUDGET_EXCEEDED',
            condition,
          },
        };
      }

      const warning =
        `[EXECUTOR_RECOVERABLE_COMMAND_FAILURE] Step ${stepNum} ${req.tool} exited with code ` +
        `${toolResult.exit_code}; repair attempt ${Math.min(recoverableCommandFailures, maxRecoverableCommandFailures)}/${maxRecoverableCommandFailures}. ` +
        `Fingerprint: ${formatFailureFingerprint(repairDecision.state.lastFingerprint ?? repairDecision.state.failures[repairDecision.state.failures.length - 1]!.fingerprint)}.` +
        `${wrongWorkingDirectoryHint ? ` ${wrongWorkingDirectoryHint}` : ''}`;
      reportWarnings.push(warning);
      if (repairDecision.shouldReplan && repairDecision.condition) {
        reportWarnings.push(repairDecision.condition);
        logDetail(repairDecision.condition);
      }
      logDetail(warning);
      executionHistory +=
        (executionHistory ? '\n\n' : '') +
        formatHistoryEntry(entry) +
        '\n\n--- COMMAND FAILURE REPAIR REQUIRED ---\n' +
        'Patch the helper/source artifact that caused this command failure, then retry the same shell_exec/test_run command before advancing. Do not emit EXECUTION_COMPLETE until the command succeeds and requested artifacts pass postcondition checks.' +
        '\n\n--- FAILURE CAPSULE ---\n' +
        `Failure capsule id: ${failureCapsuleId}\n` +
        `Failure capsule path: ${failureCapsulePath}\n` +
        formatFailureCapsuleForPrompt(failureCapsule) +
        `\n\n${rollbackFeedback}` +
        (wrongWorkingDirectoryHint ? `\n${wrongWorkingDirectoryHint}` : '') +
        (repairDecision.shouldReplan && repairDecision.condition
          ? `\n${repairDecision.condition}\nThe same failure appears to be repeating. Change strategy or halt with STEP_VERIFICATION_FAIL instead of applying another equivalent patch.`
          : '');
      return {
        kind: 'continue',
        executionHistory,
        recoverableCommandFailures,
        currentRepairAttemptChangedFiles,
        currentRepairAttemptFileHashes,
        currentRepairAttemptInputCapsule,
        latestFailureCapsuleArtifact,
        nextTurnPrompt: buildExecutorTurnPromptLegacy(
          baseContext,
          executionHistory,
          toolCallLog.length,
          fileReadCache,
        ),
      };
    }

    const nonRecoverableCondition =
      `${toolResult.denial && (req.tool === 'shell_exec' || req.tool === 'test_run') ? '[SHELL_COMMAND_DENIED] ' : ''}` +
      `${!toolResult.denial && (req.tool === 'shell_exec' || req.tool === 'test_run') && isVerifierCommand(req.command) ? '[VERIFIER_FAILED] ' : ''}` +
      `${!toolResult.denial && (req.tool === 'shell_exec' || req.tool === 'test_run') && !isVerifierCommand(req.command) ? '[SHELL_COMMAND_FAILED] ' : ''}` +
      `Tool ${req.tool} on "${getTarget(req)}" exited with code ${toolResult.exit_code}. ` +
      `stderr: ${toolResult.stderr.slice(0, 200)}` +
      `${denialSummary ? ` denial: ${denialSummary}` : ''}` +
      `${mcpLifecycleSummary ? ` mcp_lifecycle: ${mcpLifecycleSummary}` : ''}`;
    const report = buildHaltReport(
      toolCallLog,
      'STEP_VERIFICATION_FAIL',
      stepNum,
      nonRecoverableCondition,
    );
    await persistExecutorContext('terminal', turnPrompt, {
      terminalStatus: 'EXECUTION_HALTED',
      haltTag: 'STEP_VERIFICATION_FAIL',
      condition: nonRecoverableCondition,
    });
    writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
    log(`  Executor: EXECUTION_HALTED [STEP_VERIFICATION_FAIL] at step ${stepNum}`);
    return {
      kind: 'return',
      result: {
        toolCallLog,
        terminalStatus: 'EXECUTION_HALTED',
        haltTag: 'STEP_VERIFICATION_FAIL',
        condition: nonRecoverableCondition,
      },
    };
  }
  return { kind: 'ok' };
}

/**
 * Extracted: replaces placeholder tool-call targets with approved plan targets
 * and normalizes file_write paths against bounded contract targets.
 * Mutates reportWarnings in place and returns the (possibly modified) request.
 */
function canonicalizeRequestTargets(
  req: ToolCallRequest,
  approvedPlan: SwePlan,
  stepNum: number,
  rawTask: string,
  reportWarnings: string[],
): { req: ToolCallRequest } {
  const approvedStep = approvedPlan.minimal_action_set[stepNum - 1];
  if (
    approvedStep?.tool === req.tool &&
    isExecutorToolShapePlaceholder(getTarget(req)) &&
    String(approvedStep.target ?? '').trim().length > 0
  ) {
    const warning =
      `[EXECUTOR_PLAN_TARGET_CANONICALIZED] Step ${stepNum} ${req.tool} target replaced ` +
      `tool-shape placeholder "${getTarget(req)}" with approved plan target "${approvedStep.target}".`;
    reportWarnings.push(warning);
    logDetail(warning);
    req = replaceExecutorRequestTarget(req, String(approvedStep.target));
  }

  if (req.tool === 'file_write' && approvedStep?.tool === 'file_write' && !process.env['BABEL_PARITY_OFFLINE_FIX_MAP']?.trim() &&
    normalizeRequestedFileTargetsForBoundedContract(rawTask).includes(
      normalizePathForComparison(approvedStep.target),
    )
  ) {
    const emittedTarget = normalizePathForComparison(String(req.path ?? ''));
    const approvedTarget = normalizePathForComparison(approvedStep.target);
    if (emittedTarget !== approvedTarget) {
      const warning =
        `[EXECUTOR_PLAN_TARGET_CANONICALIZED] Step ${stepNum} file_write target normalized ` +
        `from "${String(req.path ?? '')}" to approved bounded target "${approvedStep.target}".`;
      reportWarnings.push(warning);
      logDetail(warning);
      req = { ...req, path: approvedStep.target };
    }
  }

  return { req };
}

/**
 * Extracted: applies worktree safety snapshot before a file_write tool call.
 * Returns { kind: 'ok' } for fall-through (snapshot ok), or { kind: 'return' }
 * with a terminal ExecutorLoopResult for the halt path.
 * The caller must have already ensured !DRY_RUN && req.tool === 'file_write'.
 */
async function applyWorktreeSafetySnapshot(
  req: Extract<ToolCallRequest, { tool: 'file_write' }>,
  stepNum: number,
  turnPrompt: string,
  repairState: { current: RepairState },
  toolCallLog: ToolCallLog[],
  reportWarnings: string[],
  evidence: EvidenceBundle,
  worktreeSafety: WorktreeSafetyController,
  writeWSSummary: () => void,
  writeRBSummary: (summary: WorktreeRollbackSummary) => void,
  persistExecutorContext: (
    status: 'ready_for_next_turn' | 'after_tool_call' | 'terminal',
    nextTurnPrompt: string,
    details?: { terminalStatus?: string; haltTag?: string; condition?: string },
  ) => Promise<void>, episodeSink?: { recordExecutorToolCall(entry: ToolCallLog): void } | null,
): Promise<{ kind: 'ok' } | { kind: 'return'; result: ExecutorLoopResult }> {
  const snapshotResult = worktreeSafety.snapshotBeforeWrite(
    String(req.path ?? ''),
    repairState.current.failures.length + 1,
  );
  writeWSSummary();
  if (!snapshotResult.ok) {
    const condition = `[WORKTREE_DIRTY_UNSAFE] ${snapshotResult.reason ?? 'Unsafe worktree write refused.'}`;
    const entry: ToolCallLog = {
      step: stepNum,
      tool: req.tool,
      target: canonicalizeExecutorTargetForLog(String(req.path ?? ''), 'file_write'),
      exit_code: 126,
      stdout: '(blocked before execution)',
      stderr: condition,
      verified: false,
    };
    appendExecutorToolLog(toolCallLog, entry, episodeSink);
    const rollbackSummary = worktreeSafety.rollbackTouchedFiles(condition);
    writeRBSummary(rollbackSummary);
    const report = buildHaltReport(toolCallLog, 'SCOPE_VIOLATION', stepNum, condition);
    await persistExecutorContext('terminal', turnPrompt, {
      terminalStatus: 'EXECUTION_HALTED',
      haltTag: 'SCOPE_VIOLATION',
      condition,
    });
    writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
    log(`  Executor: EXECUTION_HALTED [WORKTREE_DIRTY_UNSAFE] at step ${stepNum}`);
    return {
      kind: 'return',
      result: {
        toolCallLog,
        terminalStatus: 'EXECUTION_HALTED',
        haltTag: 'SCOPE_VIOLATION',
        condition,
      },
    };
  }
  return { kind: 'ok' };
}

/**
 * Extracted: handles benchmark dependency install command recovery blocks.
 * When a benchmark dependency install command is blocked, creates a ToolCallLog entry
 * (exit_code: 126), increments the recovery counter, appends to execution history,
 * and either continues the loop (if under the limit) or returns a terminal halt result.
 */
async function handleBenchmarkInstallRecovery(
  req: ToolCallRequest,
  rawTask: string,
  approvedPlan: SwePlan,
  stepNum: number,
  turnPrompt: string,
  baseContext: string,
  executionHistory: string,
  fileReadCache: Map<string, string>,
  toolCallLog: ToolCallLog[],
  reportWarnings: string[],
  blockedBenchmarkInstallRecoveryCount: number,
  maxBenchmarkInstallRecoveryBlocks: number,
  evidence: EvidenceBundle,
  persistExecutorContext: (
    status: 'ready_for_next_turn' | 'after_tool_call' | 'terminal',
    prompt: string,
    details?: { terminalStatus?: string; haltTag?: string; condition?: string },
  ) => void, episodeSink?: { recordExecutorToolCall(entry: ToolCallLog): void } | null,
): Promise<
  | { kind: 'continue'; executionHistory: string; blockedBenchmarkInstallRecoveryCount: number }
  | { kind: 'return'; result: ExecutorLoopResult }
  | { kind: 'ok' }
> {
  const benchmarkInstallBlockReason =
    isExternalBenchmarkTask(rawTask) && (req.tool === 'shell_exec' || req.tool === 'test_run')
      ? getBenchmarkInstallRecoveryBlockReason(approvedPlan, rawTask, req.command)
      : null;
  if (!benchmarkInstallBlockReason) {
    return { kind: 'ok' };
  }

  blockedBenchmarkInstallRecoveryCount += 1;
  const entry: ToolCallLog = {
    step: stepNum,
    tool: req.tool,
    target: getTarget(req),
    exit_code: 126,
    stdout: '(blocked before execution)',
    stderr: benchmarkInstallBlockReason,
    verified: false,
  };
  appendExecutorToolLog(toolCallLog, entry, episodeSink);

  const warning =
    `[${BENCHMARK_INSTALL_RECOVERY_TAG}] Step ${stepNum} ${req.tool} blocked before execution; ` +
    `attempt ${blockedBenchmarkInstallRecoveryCount}/${maxBenchmarkInstallRecoveryBlocks}.`;
  reportWarnings.push(warning);
  logDetail(warning);

  executionHistory +=
    (executionHistory ? '\n\n' : '') +
    formatHistoryEntry(entry) +
    '\n\n--- BENCHMARK INSTALL RECOVERY BLOCKED ---\n' +
    'Do not retry package installation with alternate syntax. Use existing container tools, ' +
    'patch/write self-contained source artifacts, or halt with STEP_VERIFICATION_FAIL if the task ' +
    'cannot be solved without the missing dependency.';

  if (blockedBenchmarkInstallRecoveryCount > maxBenchmarkInstallRecoveryBlocks) {
    const report = buildHaltReport(
      toolCallLog,
      'STEP_VERIFICATION_FAIL',
      stepNum,
      benchmarkInstallBlockReason,
    );
    await persistExecutorContext('terminal', turnPrompt, {
      terminalStatus: 'EXECUTION_HALTED',
      haltTag: 'STEP_VERIFICATION_FAIL',
      condition: benchmarkInstallBlockReason,
    });
    writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
    log(`  Executor: EXECUTION_HALTED [${BENCHMARK_INSTALL_RECOVERY_TAG}] at step ${stepNum}`);
    return {
      kind: 'return',
      result: {
        toolCallLog,
        terminalStatus: 'EXECUTION_HALTED',
        haltTag: 'STEP_VERIFICATION_FAIL',
        condition: benchmarkInstallBlockReason,
      },
    };
  }

  await persistExecutorContext(
    'after_tool_call',
    buildExecutorTurnPromptLegacy(baseContext, executionHistory, toolCallLog.length, fileReadCache),
  );
  return {
    kind: 'continue',
    executionHistory,
    blockedBenchmarkInstallRecoveryCount,
  };
}

export async function runExecutorLoop(
  approvedPlan: SwePlan,
  evidence: EvidenceBundle,
  targetModel: TargetModel,
  reportWarnings: string[] = [],
  initialToolCallLog: ToolCallLog[] = [],
  rawTask: string = '',
  pruningStubs?: Map<string, string>,
  services?: ChatEngineServices, episodeSink?: { recordExecutorToolCall(entry: ToolCallLog): void } | null,
  planScope?: { projectRoot: string; allowedPaths: string[] },
): Promise<ExecutorLoopResult> {
  const root = getExecutorProjectRoot();
  const signal = getRunAbortSignal();
  let current = true;
  const localCodeTask = root ? {
    taskId: evidence.runId,
    root,
    isCurrent: () => current && !signal?.aborted && getExecutorProjectRoot() === root,
  } : undefined;
  try {
    return await runAdmittedExecutorLoop(approvedPlan, evidence, targetModel, reportWarnings,
      initialToolCallLog, rawTask, pruningStubs, services, episodeSink, planScope, localCodeTask);
  } finally { current = false; }
}

async function runAdmittedExecutorLoop(
  approvedPlan: SwePlan,
  evidence: EvidenceBundle,
  targetModel: TargetModel,
  reportWarnings: string[],
  initialToolCallLog: ToolCallLog[],
  rawTask: string,
  pruningStubs: Map<string, string> | undefined,
  services: ChatEngineServices | undefined,
  episodeSink: { recordExecutorToolCall(entry: ToolCallLog): void } | null | undefined,
  planScope: { projectRoot: string; allowedPaths: string[] } | undefined,
  localCodeTask: WorkspaceExecutionOwner | undefined,
): Promise<ExecutorLoopResult> {
  throwIfRunAborted();
  assertExecutorGate(evidence.runDir);

  let totalJitLatencyMs = 0;
  let totalStreamPauseDurationMs = 0;
  let totalLockWaitMs = 0;
  let peakBufferBytes = 0;
  // One governed executor run owns its compaction breaker. A sibling session's
  // failures must not disable pruning here, or vice versa.
  const compactionCircuitState = createCompactionCircuitState();

  const reliabilityRepairProofEnabled = isReliabilityRepairProofEnabled(rawTask);
  const requestedTargetContract = getRequestedTargetContract(rawTask);
  const verification = requestedTargetContract.verification ??
    (requestedTargetContract.verificationOnly ? { allowNewFiles: false } : undefined);
  const taskShape = resolveTaskShape(rawTask);
  const baseKernel = createExecutorKernel(requestedTargetContract.readOnly && !verification ? 'plan' : 'deep', services,
    verification || taskShape.operation === 'READ_ONLY' || taskShape.verificationOnly ? undefined : localCodeTask);
  const verificationKernel = verification ? scopeVerificationExecutorKernel(baseKernel, {
    projectRoot: getExecutorProjectRoot(), task: rawTask, allowNewFiles: verification.allowNewFiles,
    ...(requestedTargetContract.verificationOnly ? { commands: requestedTargetContract.verificationOnly } : {}),
    isCurrent: () => localCodeTask?.isCurrent() === true,
  }) : undefined;
  const taskKernel = verificationKernel ?? scopeExecutorCommands(baseKernel, rawTask, getExecutorProjectRoot());
  const kernel = planScope ? scopeExecutorKernel(taskKernel, planScope) : taskKernel;
  const compactFileOnlyExecutor =
    !isExternalBenchmarkTask(rawTask) &&
    requestedTargetContract.bounded &&
    requestedTargetContract.requestedTargets.length > 0 &&
    approvedPlan.minimal_action_set.every((step) =>
      ['directory_list', 'file_read', 'file_write'].includes(String(step.tool)),
    );

  // ── Compile base context once ────────────────────────────────────────────
  const executorRuntimeLines = [
    ...(reliabilityRepairProofEnabled
      ? [`Reliability repair proof marker: ${RELIABILITY_REPAIR_PROOF_MARKER}`]
      : []),
    ...getBoundedExecutorContractLines(rawTask),
    ...getBenchmarkRuntimeInventoryLines(
      resolveExecutionProfile(process.env['BABEL_EXECUTION_PROFILE']).name,
      false,
    ),
    ...buildToolCapabilityPromptLines(
      resolveExecutionProfile(process.env['BABEL_EXECUTION_PROFILE']).name,
    ),
    ...buildBenchmarkVerificationPromptLines(rawTask),
  ];
  const baseContext = await compileContext(
    abs(EXECUTOR_PATHS),
    buildExecutorTask(approvedPlan, rawTask, executorRuntimeLines, {
      compactFileOnly: compactFileOnlyExecutor,
      allowCommandRecovery: !verification,
    }),
    undefined,
    pruningStubs,
  );
  evidence.writeCompiledContext('executor', baseContext);

  const normalizedInitialToolCallLog: ToolCallLog[] = initialToolCallLog.map((entry) => ({
    ...entry,
    ...(services
      ? { tool: services.tools.normalizeExecutorName(entry.tool) as ToolCallLog['tool'] }
      : {}),
    target: canonicalizeExecutorTargetForLog(entry.target, entry.tool),
  }));

  for (const entry of normalizedInitialToolCallLog) episodeSink?.recordExecutorToolCall(entry); let executionHistory = normalizedInitialToolCallLog.map(formatHistoryEntry).join('\n\n');
  const toolCallLog: ToolCallLog[] = [...normalizedInitialToolCallLog];

  // FILE_READ_CACHE: stores the complete, untruncated content of every
  // file_read result keyed by the resolved file path. Injected verbatim into
  // every executor turn prompt so the LLM never reconstructs file content from
  // memory when writing. This is the primary defence against the truncation bug
  // where the executor wrote the "... [N chars truncated] ..." history marker
  // into the file content of a file_write.
  const fileReadCache = new Map<string, string>();
  const fileReadCacheUsedTurn = new Map<string, number>();
  /** Running total of UTF-16 char count of all cached file contents (≈ byte estimate). */
  let fileReadCacheTotalBytes = 0;
  const FILE_READ_CACHE_MAX_BYTES = 10 * 1024 * 1024; // 10 MB soft ceiling
  let externalPostconditionFailures = 0;
  let externalRepairRerunCount = 0;
  let recoverableCommandFailures = 0;
  const pendingRecoverableCommandRetryState: { value: PendingRecoverableCommandRetry | null } = {
    value: null,
  };
  let blockedBenchmarkInstallRecoveryCount = 0;
  let blockedToolCapabilityRecoveryCount = 0;
  const maxRecoverableCommandFailures = reliabilityRepairProofEnabled
    ? getReliabilityRepairProofMaxFailures()
    : maxAttemptsForRepairMode('deep');
  const repairState: { current: RepairState } = {
    current: createRepairState(maxRecoverableCommandFailures),
  };
  let latestFailureCapsuleArtifact: RepairProofCapsuleArtifact | null = null;
  let currentRepairAttemptInputCapsule: RepairProofCapsuleArtifact | null = null;
  let currentRepairAttemptChangedFiles = new Set<string>();
  let currentRepairAttemptFileHashes: Record<string, RepairProofFileHash> = {};
  const repairAttemptTimeline: AutonomousRepairProofAttemptEvidence[] = [];
  const snapshotStart = performance.now();
  const attemptSafetyInitialSnapshot = await guardedSafetySnapshot(getExecutorProjectRoot(), getRunAbortSignal());
  const snapshotTiming: { initial_ms: number; final_ms: number | null } = { initial_ms: performance.now() - snapshotStart, final_ms: null };
  const writeSnapshotTiming = (): void => evidence.writeDebugFile('safety_snapshot_timings.json', `${JSON.stringify({ schema_version: 1, ...snapshotTiming })}\n`);
  writeSnapshotTiming();
  const worktreeSafety = createWorktreeSafetyController({
    projectRoot: getExecutorProjectRoot(),
    runDir: evidence.runDir,
  });
  let latestRollbackSummary: WorktreeRollbackSummary | null = null;
  let latestRollbackMode: RollbackMode = 'snapshot_only';
  const repairProofNotes: string[] = reliabilityRepairProofEnabled
    ? [
        'Deterministic model-boundary response provider enabled for live fail-then-pass reliability proof; file writes, verifier runs, failure capsules, retries, and completion guards still execute through the normal autonomous pipeline.',
      ]
    : [];
  const finalCompletionGuardResult: { current: CompletionGuardEvidence } = {
    current: {
      status: 'not_run',
      semantic_failure: null,
      runtime_hook_event_count: 0,
      benchmark_verification_status: null,
    },
  };
  const markInputCapsuleConsumed = (capsule: RepairProofCapsuleArtifact | null): void => {
    if (!capsule) {
      return;
    }
    const sourceAttempt = repairAttemptTimeline.find(
      (attempt) =>
        attempt.failure_capsule_id === capsule.id || attempt.failure_capsule_path === capsule.path,
    );
    if (sourceAttempt) {
      sourceAttempt.next_attempt_consumed_capsule = true;
    }
  };
  const maxBenchmarkInstallRecoveryBlocks = 1;
  const maxBlockedToolCapabilityRecoveries = 1;
  const runtimeHookTraceEvents: RuntimeHookTraceEvent[] = [];
  const preCompleteVerificationTrace: BenchmarkVerificationResult[] = [];

  const writeWorktreeSafetySummary = (): void => {
    evidence.writeDebugFile(
      'worktree_safety_summary.json',
      `${JSON.stringify(worktreeSafety.buildSummary(), null, 2)}\n`,
    );
  };

  const shouldReplaceEffectiveRollbackSummary = (
    current: WorktreeRollbackSummary | null,
    candidate: WorktreeRollbackSummary,
  ): boolean => {
    if (!current) {
      return true;
    }
    const priority: Record<WorktreeRollbackStatus, number> = {
      rollback_failed: 4,
      rollback_skipped_user_dirty_target: 3,
      rollback_applied: 2,
      rollback_not_needed: 1,
    };
    return priority[candidate.status] >= priority[current.status];
  };

  const effectiveRollbackStatusFor = (status: WorktreeRollbackStatus): WorktreeRollbackStatus => {
    if (status === 'rollback_not_needed' && latestRollbackSummary?.status === 'rollback_applied') {
      return 'rollback_applied';
    }
    return status;
  };

  const writeRollbackSummary = (summary: WorktreeRollbackSummary): void => {
    if (shouldReplaceEffectiveRollbackSummary(latestRollbackSummary, summary)) {
      latestRollbackSummary = summary;
      latestRollbackMode = summary.status;
    }
    const rollbackSummaryPath = join(evidence.runDir, 'rollback_summary.json');
    worktreeSafety.setRollbackSummaryPath(rollbackSummaryPath);
    evidence.writeDebugFile(
      'rollback_summary.json',
      `${JSON.stringify(latestRollbackSummary ?? summary, null, 2)}\n`,
    );
    writeWorktreeSafetySummary();
  };

  const rollbackStatusToTerminalStatus = (
    rollbackStatus: WorktreeRollbackStatus,
    fallbackStatus: TerminalStatus,
  ): TerminalStatus => {
    if (rollbackStatus === 'rollback_failed') {
      return 'ROLLBACK_FAILED';
    }
    if (rollbackStatus === 'rollback_applied') {
      return 'ROLLBACK_APPLIED';
    }
    if (rollbackStatus === 'rollback_skipped_user_dirty_target') {
      return 'WORKTREE_DIRTY_UNSAFE';
    }
    return fallbackStatus;
  };

  const rollbackTouchedFilesForFailure = (
    underlyingStatus: TerminalStatus,
    reason: string,
  ): {
    summary: WorktreeRollbackSummary;
    terminalStatus: TerminalStatus;
    conditionPrefix: string;
  } => {
    const summary = worktreeSafety.rollbackTouchedFiles(reason);
    writeRollbackSummary(summary);
    const effectiveRollbackStatus = effectiveRollbackStatusFor(summary.status);
    const terminalStatus = rollbackStatusToTerminalStatus(
      effectiveRollbackStatus,
      underlyingStatus,
    );
    const conditionPrefix =
      effectiveRollbackStatus === 'rollback_applied'
        ? `[ROLLBACK_APPLIED] Rolled back touched files during this failed repair run.`
        : effectiveRollbackStatus === 'rollback_failed'
          ? `[ROLLBACK_FAILED] Automatic rollback failed after failed repair.`
          : effectiveRollbackStatus === 'rollback_skipped_user_dirty_target'
            ? `[WORKTREE_DIRTY_UNSAFE] Rollback skipped because target files were dirty before the run.`
            : `[${underlyingStatus}] No rollback changes were needed.`;
    return { summary, terminalStatus, conditionPrefix };
  };

  writeWorktreeSafetySummary();

  const writeRepairAttemptTimeline = async (finalStatus: string | null = null): Promise<void> => {
    if (repairAttemptTimeline.length === 0 && !reliabilityRepairProofEnabled) {
      return;
    }
    const timeline: AutonomousRepairProofTimeline = {
      schema_version: 1,
      proof_id: reliabilityRepairProofEnabled
        ? 'autonomous_live_fail_then_pass_repair'
        : 'autonomous_repair_attempt_timeline',
      proof_kind: reliabilityRepairProofEnabled
        ? 'deterministic_model_boundary_assisted'
        : 'fully_autonomous',
      deterministic_test_double: reliabilityRepairProofEnabled,
      max_attempts: maxRecoverableCommandFailures,
      attempt_count: repairAttemptTimeline.length,
      attempts: repairAttemptTimeline,
      final_status: finalStatus,
      final_completion_guard_result: finalCompletionGuardResult.current,
      changed_files: [
        ...new Set(repairAttemptTimeline.flatMap((attempt) => attempt.changed_files)),
      ].sort(),
      verifier_command_log: repairAttemptTimeline.map((attempt) => ({
        attempt: attempt.attempt,
        command: attempt.verifier_command,
        cwd: attempt.verifier_cwd,
        exit_code: attempt.verifier_exit_code,
      })),
      notes: repairProofNotes,
    };
    evidence.writeDebugFile(
      '12_repair_attempt_timeline.json',
      `${JSON.stringify(timeline, null, 2)}\n`,
    );
    evidence.writeDebugFile(
      'repair_attempt_timeline.json',
      `${JSON.stringify(timeline, null, 2)}\n`,
    );
    if (finalStatus !== null) {
      const finalSnapshotStart = performance.now();
      const finalSnapshot = getRunAbortSignal()?.aborted
        ? snapshotProjectFilesForSafety(getExecutorProjectRoot())
        : await guardedSafetySnapshot(getExecutorProjectRoot(), getRunAbortSignal()).catch(error => {
            if (getRunAbortSignal()?.aborted) return snapshotProjectFilesForSafety(getExecutorProjectRoot());
            throw error;
          });
      snapshotTiming.final_ms = performance.now() - finalSnapshotStart;
      writeSnapshotTiming();
      const attemptSafetySummary = buildAttemptSafetySummary({
        timeline,
        initialSnapshot: attemptSafetyInitialSnapshot,
        finalSnapshot,
        rollbackMode: latestRollbackMode,
        rollbackStatus: latestRollbackSummary?.status ?? latestRollbackMode,
        rollbackSummaryPath: latestRollbackSummary
          ? join(evidence.runDir, 'rollback_summary.json')
          : null,
        worktreeSafetySummaryPath: join(evidence.runDir, 'worktree_safety_summary.json'),
        restoredFiles: latestRollbackSummary?.restored_files ?? [],
        dirtyFilesPreserved: latestRollbackSummary?.dirty_files_preserved ?? [],
        targetDirtyConflicts:
          latestRollbackSummary?.target_dirty_conflicts ??
          worktreeSafety.buildSummary().target_dirty_conflicts,
      });
      evidence.writeDebugFile(
        'attempt_safety_summary.json',
        `${JSON.stringify(attemptSafetySummary, null, 2)}\n`,
      );
      evidence.writeDebugFile(
        'repair_final_status.json',
        `${JSON.stringify(
          {
            schema_version: 1,
            status: finalStatus,
            proof_kind: timeline.proof_kind,
            deterministic_test_double: timeline.deterministic_test_double,
            attempt_count: timeline.attempt_count,
            changed_files: timeline.changed_files,
            verifier_command_log: timeline.verifier_command_log,
            final_completion_guard_result: timeline.final_completion_guard_result,
            repair_attempt_timeline_path: join(evidence.runDir, 'repair_attempt_timeline.json'),
            attempt_safety_summary_path: join(evidence.runDir, 'attempt_safety_summary.json'),
            worktree_safety_summary_path: join(evidence.runDir, 'worktree_safety_summary.json'),
            rollback_summary_path: latestRollbackSummary
              ? join(evidence.runDir, 'rollback_summary.json')
              : null,
          },
          null,
          2,
        )}\n`,
      );
    }
  };

  const writeExecutorGateTrace = (): void => {
    try {
      const warningCounts: Record<string, number> = {};
      for (const warning of reportWarnings) {
        const tag = /^\[([^\]]+)\]/.exec(warning)?.[1] ?? 'UNTAGGED_WARNING';
        warningCounts[tag] = (warningCounts[tag] ?? 0) + 1;
      }
      evidence.writeDebugFile(
        '09_executor_gate_trace.json',
        JSON.stringify(
          {
            runtime_hook_events: runtimeHookTraceEvents,
            pre_complete_verifications: preCompleteVerificationTrace,
            repair_attempt_timeline: {
              artifact: '12_repair_attempt_timeline.json',
              attempt_count: repairAttemptTimeline.length,
              proof_enabled: reliabilityRepairProofEnabled,
            },
            repair_state: {
              status: repairState.current.status,
              max_failures: repairState.current.maxFailures,
              failure_count: repairState.current.failures.length,
              last_fingerprint: repairState.current.lastFingerprint,
              failures: repairState.current.failures,
            },
            warning_counts: warningCounts,
          },
          null,
          2,
        ),
      );
    } catch (err) {
      reportWarnings.push(
        `[EXECUTOR_GATE_TRACE_WRITE_FAILED] ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  // Seed the cache from any initial tool call log (resumed runs).
  for (const entry of normalizedInitialToolCallLog) {
    if (entry.tool === 'file_read' && entry.exit_code === 0 && entry.stdout) {
      fileReadCacheTotalBytes += Buffer.byteLength(entry.stdout, 'utf8');
      fileReadCache.set(entry.target, entry.stdout);
      fileReadCacheUsedTurn.set(entry.target, 0);
    }
  }

  const persistExecutorContext = async (
    status: 'ready_for_next_turn' | 'after_tool_call' | 'terminal',
    nextTurnPrompt: string,
    details: { terminalStatus?: string; haltTag?: string; condition?: string } = {},
  ): Promise<void> => {
    try {
      if (status === 'terminal') {
        writeExecutorGateTrace();
      }
      await writeExecutorSessionContext({
        evidence,
        status,
        baseContext,
        executionHistory,
        nextTurnPrompt,
        fileReadCache,
        toolCallLog,
        ...(details.terminalStatus ? { terminalStatus: details.terminalStatus } : {}),
        ...(details.haltTag ? { haltTag: details.haltTag } : {}),
        ...(details.condition ? { condition: details.condition } : {}),
      });
    } catch (err) {
      reportWarnings.push(
        `[SESSION_CONTEXT_WRITE_FAILED] ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const getMissingSuccessfulPlannedFileWrites = (): string[] => getCanonicalMissingSuccessfulPlannedFileWrites({
    approvedPlan, toolCallLog, projectRoot: getExecutorProjectRoot(),
  });

  const haltForIncompletePlan = async (
    nextTurnPrompt: string,
    condition: string,
  ): Promise<ExecutorLoopResult> => {
    const report = buildHaltReport(
      toolCallLog,
      'STEP_VERIFICATION_FAIL',
      Math.max(1, toolCallLog.length),
      condition,
    );
    await persistExecutorContext('terminal', nextTurnPrompt, {
      terminalStatus: 'EXECUTION_HALTED',
      haltTag: 'STEP_VERIFICATION_FAIL',
      condition,
    });
    writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
    log('  Executor: EXECUTION_HALTED [STEP_VERIFICATION_FAIL] after incomplete planned work');
    logDetail(condition);
    return {
      toolCallLog,
      terminalStatus: 'EXECUTION_HALTED',
      haltTag: 'STEP_VERIFICATION_FAIL',
      condition,
    };
  };

  const maybeCompleteBoundedWriteTask = async (nextTurnPrompt: string): Promise<ExecutorLoopResult | null> => {
    if (isExternalBenchmarkTask(rawTask)) {
      return null;
    }

    const contract = getRequestedTargetContract(rawTask);
    if (!contract.bounded || contract.requestedTargets.length === 0) {
      return null;
    }

    const planTools = approvedPlan.minimal_action_set.map((step) => step.tool);
    if (!planTools.every((tool) => ['directory_list', 'file_read', 'file_write'].includes(tool))) {
      return null;
    }

    const successfulWrites = new Set(
      toolCallLog
        .filter((entry) => entry.tool === 'file_write' && entry.exit_code === 0)
        .map((entry) => normalizePathForComparison(String(entry.target ?? '')).toLowerCase()),
    );
    const allRequestedTargetsWritten = contract.requestedTargets.every((target) =>
      successfulWrites.has(normalizePathForComparison(target).toLowerCase()),
    );
    if (!allRequestedTargetsWritten) {
      return null;
    }

    const semanticFailure = verifyBoundedTaskArtifacts(
      rawTask,
      toolCallLog,
      getExecutorProjectRoot(),
    );
    if (semanticFailure) {
      return null;
    }

    const completion = {
      type: 'completion',
      status: 'EXECUTION_COMPLETE',
    } as const;
    const report = buildTerminalReport(completion, toolCallLog, evidence);
    await persistExecutorContext('terminal', nextTurnPrompt, {
      terminalStatus: 'EXECUTION_COMPLETE',
    });
    writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
    log(`  Executor: EXECUTION_COMPLETE (${toolCallLog.length} steps, bounded artifact verified)`);
    return {
      toolCallLog,
      terminalStatus: 'EXECUTION_COMPLETE',
    };
  };

  const completeRecordedPlan = async (nextTurnPrompt: string): Promise<ExecutorLoopResult> => {
    const completion = {
      type: 'completion',
      status: 'EXECUTION_COMPLETE',
    } as const;
    const report = buildTerminalReport(completion, toolCallLog, evidence);
    await persistExecutorContext('terminal', nextTurnPrompt, {
      terminalStatus: 'EXECUTION_COMPLETE',
      condition: `${approvedPlan.plan_type} minimal_action_set satisfied.`,
    });
    writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
    log(`  Executor: EXECUTION_COMPLETE (${toolCallLog.length} steps, planned evidence satisfied)`);
    return {
      toolCallLog,
      terminalStatus: 'EXECUTION_COMPLETE',
    };
  };

  const verificationAttempted = (): boolean => toolCallLog.some(entry =>
    entry.processExecuted === true && entry.processCompleted === true && entry.simulated !== true &&
    !entry.denial && isLocalVerificationCommand(entry.target));
  // A red process has performed a checking step; it has not passed the check.
  // Keep the original row red and leave all criterion/proof decisions downstream.
  const requiredAsset = requestedTargetContract.verification?.requiredAsset;
  const plannedAssetWrites = approvedPlan.minimal_action_set.filter(step => step.tool === 'file_write');
  const plannedProcesses = approvedPlan.minimal_action_set.filter(step => step.tool === 'test_run' || step.tool === 'shell_exec');
  const automaticAssetCompletion = requiredAsset !== undefined && !hasRepeatedPlannedActions(approvedPlan) &&
    plannedAssetWrites.length === 1 &&
    (requiredAsset === 'created' ? plannedProcesses.length === 0
      : plannedProcesses.length === 1 && plannedProcesses[0]?.tool === 'test_run' && verificationKernel?.requestedCheckCount === 1);
  const missingNewAsset = (): boolean => !!requiredAsset && verificationKernel?.hasCompletedNewAsset(requiredAsset === 'checked') !== true;
  const verificationPlanSatisfied = (): boolean => !missingNewAsset() &&
    (requiredAsset === 'created' || verificationAttempted()) && arePlannedActionsSatisfied(approvedPlan,
    toolCallLog.map(entry => entry.processExecuted === true && entry.processCompleted === true &&
      entry.simulated !== true && !entry.denial && isLocalVerificationCommand(entry.target)
      ? { ...entry, verified: true } : entry));

  const maybeCompleteVerificationOrEvidencePlan = async (nextTurnPrompt: string): Promise<ExecutorLoopResult | null> => {
    if (verification && !verificationPlanSatisfied()) return null;
    if (!areDirectoryPagesComplete(toolCallLog)) return null;
    // Multiple writes or checks still need the normal execution loop. A red
    // assertion from the single requested case run can finish a new-test task.
    if (requiredAsset) {
      if (!automaticAssetCompletion) return null;
      const actualWrites = toolCallLog.filter(row => row.tool === 'file_write' && row.effect_status === 'confirmed_change' &&
        row.simulated !== true && !row.denial);
      if (actualWrites.length !== 1 || !arePlannedActionsSatisfied({ ...approvedPlan, minimal_action_set: plannedAssetWrites }, actualWrites)) return null;
    } else if (!isEvidenceRequestPlanSatisfied(approvedPlan, toolCallLog)) return null;
    return completeRecordedPlan(nextTurnPrompt);
  };

  const directBoundedResult = await runDirectBoundedWritePlan(
    kernel,
    reliabilityRepairProofEnabled,
    approvedPlan,
    rawTask,
    toolCallLog,
    evidence,
    baseContext,
    reportWarnings,
    executionHistory,
    persistExecutorContext, episodeSink,
  );
  if (directBoundedResult) {
    return directBoundedResult;
  }

  const deniedFingerprints = (() => {
    const map = new Map<string, { count: number; turn: number }>();
    const sessionStatePath = join(evidence.runDir, 'session_state.json');
    if (existsSync(sessionStatePath)) {
      try {
        const data = JSON.parse(readFileSync(sessionStatePath, 'utf8'));
        if (data && Array.isArray(data.deniedFingerprints)) {
          for (const entry of data.deniedFingerprints) {
            map.set(entry.fingerprint, { count: entry.count, turn: entry.turn });
          }
        }
      } catch (err) {
        logDetail(`Failed to load session state from ${sessionStatePath}: ${err}`);
      }
    }
    return map;
  })();

  // Structured TurnHistory is recorded in parallel with legacy executionHistory;
  // executor turn prompts are still built from executionHistory until migration completes.
  const turnHistory = new TurnHistory();

  for (let turn = 1; turn <= MAX_EXECUTOR_TURNS; turn++) {
    throwIfRunAborted();
    logDetail(`Executor turn ${turn}/${MAX_EXECUTOR_TURNS}...`);

    // Instruction-stack limits are enforced by the resolver/compiler admission
    // path. Cumulative model consumption is accounting, not stack capacity.
    // Keep executor turns and repair limits authoritative for this controller.
    // Evict stale file read cache entries (stale if turn - lastUsed > 5)
    const evictionResult = evictFileReadCache(
      turn,
      fileReadCache,
      fileReadCacheUsedTurn,
      fileReadCacheTotalBytes,
      FILE_READ_CACHE_MAX_BYTES,
    );
    fileReadCacheTotalBytes = evictionResult.fileReadCacheTotalBytes;

    // ── Context Compaction ───────────────────────────────────────────────────
    const compactionResult = await autoCompactIfNeeded(
      executionHistory,
      turn,
      toolCallLog,
      evidence,
      undefined,
      compactionCircuitState,
    );
    if (compactionResult.compacted) {
      executionHistory = compactionResult.newHistory;
    }

    if (turn > 5) {
      turnHistory.compact({ keepRecent: 5, maxFullTurns: 20 });
    }

    // ── Call runWithFallback with the history-enriched prompt ───────────────
    let turnPrompt = buildExecutorTurnPromptLegacy(
      baseContext,
      executionHistory,
      toolCallLog.length,
      fileReadCache,
    );

    if (deniedFingerprints.size > 0) {
      const reminders: string[] = [];
      const listStr = Array.from(deniedFingerprints.keys()).join(', ');
      for (const [fp, val] of deniedFingerprints.entries()) {
        reminders.push(`- Fingerprint: ${fp} ( Vetoed ${val.count} time(s) )`);
      }
      turnPrompt += `\n\nactive_denials: [${listStr}]`;
      turnPrompt +=
        '\n\n### ACTIVE VETOED FINGERPRINTS RULES:\nThe following tool executions have been VETOED by the human operator. Repeating them is a hard policy violation. Propose alternative paths instead:\n' +
        reminders.join('\n');
    }

    await persistExecutorContext('ready_for_next_turn', turnPrompt);

    const detector = new IncrementalToolDetector(async (intent) => {
      throwIfRunAborted();
      const fingerprint = computeFingerprint(intent.tool, intent.target, intent.args);
      const denied = deniedFingerprints.get(fingerprint);
      if (denied) {
        throw new PolicyBlockedDuplicateError(intent.tool, intent.target, fingerprint);
      }
      // A streamed proposal can pause an interactive preview. The validated
      // dispatcher still owns the actual approval and execution decision.
      if (!canPromptForToolApproval()) return 'approve';
      const preview = ToolCallRequestSchema.safeParse(intent.args);
      if (!preview.success || !shouldJitApprove(preview.data)) return 'approve';
      // Build a PermissionAction from the intent for the dialog-based permission flow.
      let action: PermissionAction | null = null;
      if (intent.tool === 'file_write' && typeof intent.args?.content === 'string') {
        action = {
          type: 'write_file' as const,
          path: intent.target,
          content: intent.args.content,
        };
      } else if (intent.tool === 'apply_patch' && typeof intent.args?.patch === 'string') {
        action = {
          type: 'apply_patch' as const,
          patch: intent.args.patch,
        };
      } else if (
        (intent.tool === 'shell_exec' || intent.tool === 'test_run') &&
        typeof intent.args?.command === 'string'
      ) {
        action = {
          type: 'shell_exec' as const,
          command: intent.args.command,
        };
      } else if (intent.tool === 'delete_file' || intent.tool === 'file_delete') {
        action = {
          type: 'delete_file' as const,
          path: intent.target,
        };
      } else if (intent.tool.startsWith('mcp_')) {
        action = {
          type: 'mcp_call' as const,
          toolName: intent.args?.server ?? intent.target,
          arguments: JSON.stringify(intent.args ?? {}, null, 2),
        };
      } else {
        // Generic fallback for any unrecognized tool
        action = {
          type: 'generic' as const,
          description: `Tool "${intent.tool}" on target "${intent.target}"`,
        };
      }

      const lockStart = Date.now();
      const coordinator = InputCoordinator.getInstance();

      const approved = await coordinator.withLock('jit', async () => {
        const lockWait = Date.now() - lockStart;
        totalLockWaitMs += lockWait;

        const pauseStart = Date.now();
        const renderer = getActiveRenderer();
        renderer?.pauseTicks();
        coordinator.startBuffering();
        try {
          return await promptPermissionDialog(action!);
        } finally {
          const flushed = coordinator.stopBuffering();
          if (flushed) {
            process.stdout.write(flushed);
          }
          renderer?.resumeTicks();
          totalStreamPauseDurationMs += Date.now() - pauseStart;
        }
      });

      throwIfRunAborted();
      totalJitLatencyMs += detector.jitLatencyMs;
      peakBufferBytes = Math.max(peakBufferBytes, detector.peakBufferBytes);

      return approved ? 'approve' : 'deny';
    });

    let executorTurn: z.infer<typeof ExecutorTurnSchema>;
    try {
      executorTurn = await runWithFallback(turnPrompt, ExecutorTurnSchema, {
        evidence,
        stage: 'executor',
        schemaName: 'ExecutorTurnSchema',
        onChunk: async (chunk) => {
          await detector.feed(chunk);
        },
      });
    } catch (err) {
      throwIfRunAborted();
      if (err instanceof JitDenialError) {
        const fingerprint = computeFingerprint(err.tool, err.target, err.args);
        const val = deniedFingerprints.get(fingerprint) || { count: 0, turn };
        val.count++;
        val.turn = turn;
        deniedFingerprints.set(fingerprint, val);
        await saveSessionState(evidence.runDir, deniedFingerprints);

        if (val.count >= 2) {
          log('  Executor: EXECUTION_HALTED [STEP_VERIFICATION_FAIL] due to double-veto');
          return {
            toolCallLog,
            terminalStatus: 'EXECUTION_HALTED',
            haltTag: 'STEP_VERIFICATION_FAIL',
            condition: `Operator vetoed operation twice: tool=${err.tool}, target=${err.target}. Clarification required.`,
          };
        }

        const stepNum = toolCallLog.length + 1;
        const entry: ToolCallLog = {
          step: stepNum,
          tool: err.tool as ToolCallLog['tool'],
          target: err.target,
          exit_code: 1,
          stdout: '',
          stderr: 'Tool execution denied by operator.',
          verified: false,
          status: 'HUMAN_REJECTED',
          fingerprint,
          retry_forbidden: true,
        };
        appendExecutorToolLog(toolCallLog, entry, episodeSink);
        executionHistory += (executionHistory ? '\n\n' : '') + formatHistoryEntry(entry);
        continue;
      }

      if (err instanceof PolicyBlockedDuplicateError) {
        const stepNum = toolCallLog.length + 1;
        const entry: ToolCallLog = {
          step: stepNum,
          tool: err.tool as ToolCallLog['tool'],
          target: err.target,
          exit_code: 1,
          stdout: 'Operation blocked by session denial registry ([POLICY_BLOCKED_DUPLICATE]).',
          stderr: '',
          verified: false,
          status: 'HUMAN_REJECTED',
          fingerprint: err.fingerprint,
          retry_forbidden: true,
        };
        appendExecutorToolLog(toolCallLog, entry, episodeSink);
        executionHistory += (executionHistory ? '\n\n' : '') + formatHistoryEntry(entry);
        continue;
      }

      const deterministicWrite = getNextDeterministicSimpleWrite(
        approvedPlan,
        rawTask,
        toolCallLog,
      );
      const projectRoot = getExecutorProjectRoot();
      if (deterministicWrite && projectRoot) {
        const stepNum = toolCallLog.length + 1;
        const warning =
          `[EXECUTOR_DETERMINISTIC_SIMPLE_WRITE] Recovered after executor model failure: ` +
          `${deterministicWrite.reason}; target=${deterministicWrite.target}.`;
        reportWarnings.push(warning);
        logDetail(warning);

        const toolResult = await executeExecutorTool(
          {
            tool: 'file_write',
            path: deterministicWrite.target,
            content: deterministicWrite.content,
          },
          {
            agentId: 'executor',
            runId: evidence.runId,
            runDir: evidence.runDir,
            babelRoot: BABEL_ROOT,
          },
          kernel,
        );

        const entry: ToolCallLog = {
          step: stepNum,
          tool: 'file_write',
          target: canonicalizeExecutorTargetForLog(deterministicWrite.target, 'file_write'),
          exit_code: toolResult.exit_code,
          stdout: toolResult.stdout,
          stderr: toolResult.stderr,
          ...(toolResult.denial ? { denial: toolResult.denial } : {}),
          ...(toolResult.mcp_lifecycle ? { mcp_lifecycle: toolResult.mcp_lifecycle } : {}),
          ...(toolResult.checkpoint_ids ? { checkpoint_ids: toolResult.checkpoint_ids } : {}),
          verified: toolResult.exit_code === 0,
        };
        appendExecutorToolLog(toolCallLog, entry, episodeSink);

        if (!DRY_RUN && toolResult.exit_code !== 0) {
          const report = buildHaltReport(
            toolCallLog,
            'STEP_VERIFICATION_FAIL',
            stepNum,
            `Deterministic fallback file_write for "${deterministicWrite.target}" exited with code ${toolResult.exit_code}. ` +
              `stderr: ${toolResult.stderr.slice(0, 200)}`,
          );
          await persistExecutorContext('terminal', turnPrompt, {
            terminalStatus: 'EXECUTION_HALTED',
            haltTag: 'STEP_VERIFICATION_FAIL',
            condition:
              `Deterministic fallback file_write for "${deterministicWrite.target}" exited with code ${toolResult.exit_code}. ` +
              `stderr: ${toolResult.stderr.slice(0, 200)}`,
          });
          writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
          log(`  Executor: EXECUTION_HALTED [STEP_VERIFICATION_FAIL] at step ${stepNum}`);
          return {
            toolCallLog,
            terminalStatus: 'EXECUTION_HALTED',
            haltTag: 'STEP_VERIFICATION_FAIL',
            condition:
              `Deterministic fallback file_write for "${deterministicWrite.target}" exited with code ${toolResult.exit_code}. ` +
              `stderr: ${toolResult.stderr.slice(0, 200)}`,
          };
        }

        if (!DRY_RUN) {
          const writeVerificationFailure = verifySuccessfulTextWriteTarget(
            deterministicWrite.target,
            projectRoot,
            rawTask,
          );
          if (writeVerificationFailure) {
            const report = buildHaltReport(
              toolCallLog,
              'STEP_VERIFICATION_FAIL',
              stepNum,
              writeVerificationFailure,
            );
            await persistExecutorContext('terminal', turnPrompt, {
              terminalStatus: 'EXECUTION_HALTED',
              haltTag: 'STEP_VERIFICATION_FAIL',
              condition: writeVerificationFailure,
            });
            writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
            log(`  Executor: EXECUTION_HALTED [STEP_VERIFICATION_FAIL] at step ${stepNum}`);
            return {
              toolCallLog,
              terminalStatus: 'EXECUTION_HALTED',
              haltTag: 'STEP_VERIFICATION_FAIL',
              condition: writeVerificationFailure,
            };
          }
        }

        executionHistory += (executionHistory ? '\n\n' : '') + formatHistoryEntry(entry);
        const nextTurnAfterFallback = buildExecutorTurnPromptLegacy(
          baseContext,
          executionHistory,
          toolCallLog.length,
          fileReadCache,
        );
        await persistExecutorContext('after_tool_call', nextTurnAfterFallback);

        const deterministicCompletion = await maybeCompleteBoundedWriteTask(nextTurnAfterFallback);
        if (deterministicCompletion) {
          return deterministicCompletion;
        }
        continue;
      }

      const exhaustedReason =
        `All runner tiers failed to produce a valid executor turn. ` +
        `Last error: ${err instanceof Error ? err.message : String(err)}`;
      const exhaustedHaltTag = classifyRunnerExhaustionHaltTag(exhaustedReason);
      const report = buildHaltReport(
        toolCallLog,
        exhaustedHaltTag,
        toolCallLog.length + 1,
        exhaustedReason,
      );
      await persistExecutorContext('terminal', turnPrompt, {
        terminalStatus: 'EXECUTION_HALTED',
        haltTag: exhaustedHaltTag,
        condition: exhaustedReason,
      });
      writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
      const exhaustedRollbackSummary = latestRollbackSummary as WorktreeRollbackSummary | null;
      const exhaustedRollbackStatus = exhaustedRollbackSummary?.status ?? null;
      const exhaustedFinalStatus =
        exhaustedRollbackStatus === 'rollback_failed'
          ? 'ROLLBACK_FAILED'
          : exhaustedRollbackStatus === 'rollback_skipped_user_dirty_target'
            ? 'WORKTREE_DIRTY_UNSAFE'
            : exhaustedRollbackStatus === 'rollback_applied'
              ? 'ROLLBACK_APPLIED'
              : 'EXECUTOR_HALTED';
      await writeRepairAttemptTimeline(exhaustedFinalStatus);
      log(`  Executor: EXECUTION_HALTED [${exhaustedHaltTag}]`);
      return {
        toolCallLog,
        terminalStatus: 'EXECUTION_HALTED',
        haltTag: exhaustedHaltTag,
        condition: exhaustedReason,
      };
    }

    // Phase 5: record structured turn for completion signal
    turnHistory.append({
      turn,
      startedAt: new Date().toISOString(),
      response: executorTurn,
      toolResult: null,
    });

    if (requestedTargetContract.readOnly && executorTurn.type === 'completion' && executorTurn.status === 'EXECUTION_COMPLETE') {
      if (verification) {
        if (verificationPlanSatisfied()) return completeRecordedPlan(turnPrompt);
        if (missingNewAsset()) return haltForIncompletePlan(turnPrompt, requiredAsset === 'checked'
          ? 'No completed requested check exercised a current task-created verification file.'
          : 'The requested new verification file was not created.');
        return haltForIncompletePlan(turnPrompt, 'Requested behavioral verification has no completed relevant local check, or planned inspection/setup remains incomplete. No implementation repair is authorized.');
      }
      if (arePlannedActionsSatisfied(approvedPlan, toolCallLog)) return completeRecordedPlan(turnPrompt);
      return haltForIncompletePlan(turnPrompt, `Executor reported EXECUTION_COMPLETE before satisfying the ${approvedPlan.plan_type} minimal_action_set.`);
    }

    const completionResult = await handleExecutorCompletion(
      executorTurn,
      rawTask,
      toolCallLog,
      baseContext,
      executionHistory,
      fileReadCache,
      turnPrompt,
      evidence,
      reportWarnings,
      externalPostconditionFailures,
      finalCompletionGuardResult,
      requestedTargetContract,
      preCompleteVerificationTrace,
      runtimeHookTraceEvents,
      repairAttemptTimeline,
      reliabilityRepairProofEnabled,
      totalJitLatencyMs,
      totalStreamPauseDurationMs,
      totalLockWaitMs,
      peakBufferBytes,
      getMissingSuccessfulPlannedFileWrites,
      haltForIncompletePlan,
      persistExecutorContext,
      writeRepairAttemptTimeline,
    );
    if (completionResult.kind === 'continue') {
      executionHistory = completionResult.executionHistory;
      externalPostconditionFailures = completionResult.externalPostconditionFailures;
      await persistExecutorContext('after_tool_call', completionResult.nextTurnPrompt, {
        condition: completionResult.condition,
      });
      continue;
    }
    if (completionResult.kind === 'return') {
      return completionResult.result;
    }
    // kind === 'ok' — fall through to tool call handler

    // ── Tool call ───────────────────────────────────────────────────────    // ── Tool call ────────────────────────────────────────────────────────────
    // Re-validate with strict ToolCallRequestSchema (enforces per-tool required fields).
    const { type: _type, ...toolArgs } = executorTurn;
    let parsedReq = ToolCallRequestSchema.safeParse(toolArgs);

    if (!parsedReq.success) {
      // ── Repair mode: one retry with a targeted fix prompt ────────────────
      log('  Executor: tool call failed strict validation — attempting schema repair');
      const repairPrompt = buildExecutorRepairPrompt(
        turnPrompt,
        toolArgs,
        parsedReq.error.issues.map(
          (issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`,
        ),
      );
      try {
        const repairedTurn = await runWithFallback(repairPrompt, ExecutorTurnSchema, {
          evidence,
          stage: 'executor',
          schemaName: 'ExecutorTurnSchema',
        });
        if (repairedTurn.type === 'tool_call') {
          const { type: _rt, ...repairedArgs } = repairedTurn;
          const repairedParse = ToolCallRequestSchema.safeParse(repairedArgs);
          if (repairedParse.success) {
            log('  Executor: schema repair succeeded — continuing execution');
            parsedReq = repairedParse;
          }
        }
      } catch {
        // repair attempt exhausted all tiers — fall through to AMBIGUOUS_PLAN halt
      }
    }

    if (!parsedReq.success) {
      const report = buildHaltReport(
        toolCallLog,
        'AMBIGUOUS_PLAN',
        toolCallLog.length + 1,
        `Executor tool call failed strict validation (repair attempted and failed). ` +
          `Zod error: ${parsedReq.error.toString().slice(0, 200)}`,
      );
      await persistExecutorContext('terminal', turnPrompt, {
        terminalStatus: 'EXECUTION_HALTED',
        haltTag: 'AMBIGUOUS_PLAN',
        condition:
          `Executor tool call failed strict validation (repair attempted and failed). ` +
          `Zod error: ${parsedReq.error.toString().slice(0, 200)}`,
      });
      writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
      log('  Executor: EXECUTION_HALTED [AMBIGUOUS_PLAN]');
      return {
        toolCallLog,
        terminalStatus: 'EXECUTION_HALTED',
        haltTag: 'AMBIGUOUS_PLAN',
        condition:
          `Executor tool call failed strict validation (repair attempted and failed). ` +
          `Zod error: ${parsedReq.error.toString().slice(0, 200)}`,
      };
    }

    let req = parsedReq.data;
    const stepNum = toolCallLog.length + 1;

    // Fence before snapshots, target hashing, fast paths or other pre-dispatch
    // helpers can observe or act on an unqualified tool request.
    if (planScope && req.tool !== 'file_read') {
      return await haltForIncompletePlan(turnPrompt, '[PLAN_HANDOFF_GUARD] This Plan-bound tool is unavailable until its effects are scoped.');
    }

    const canonicalized = canonicalizeRequestTargets(
      req,
      approvedPlan,
      stepNum,
      rawTask,
      reportWarnings,
    );
    req = canonicalized.req;

    if (
      isExternalBenchmarkTask(rawTask) &&
      externalPostconditionFailures > 0 &&
      req.tool === 'file_write'
    ) {
      const previousEntry = toolCallLog[toolCallLog.length - 1];
      const currentTarget = canonicalizeExecutorTargetForLog(String(req.path ?? ''), 'file_write');
      const previousTarget = previousEntry
        ? canonicalizeExecutorTargetForLog(String(previousEntry.target ?? ''), previousEntry.tool)
        : '';
      const lastShellCommand = [...toolCallLog]
        .reverse()
        .find((entry) => entry.tool === 'shell_exec' || entry.tool === 'test_run');
      if (
        previousEntry?.tool === 'file_write' &&
        normalizePathForComparison(previousTarget).toLowerCase() ===
          normalizePathForComparison(currentTarget).toLowerCase() &&
        lastShellCommand
      ) {
        externalRepairRerunCount += 1;
        if (shouldHaltExternalRepairRerun(rawTask, externalRepairRerunCount)) {
          const limit = getExternalRepairRerunLimit(rawTask);
          const condition =
            `[EXECUTOR_EXTERNAL_REPAIR_LOOP] Repeated postcondition repair reruns exceeded ` +
            `${limit} attempt(s) for "${currentTarget}". Last verifier command was ` +
            `"${lastShellCommand.target}". Stop the canary and inspect the failing strategy instead ` +
            `of spending the full benchmark timeout.`;
          const warning = `[EXECUTOR_EXTERNAL_REPAIR_LOOP_HALTED] ${condition}`;
          reportWarnings.push(warning);
          logDetail(warning);
          const report = buildHaltReport(toolCallLog, 'STEP_VERIFICATION_FAIL', stepNum, condition);
          await persistExecutorContext('terminal', turnPrompt, {
            terminalStatus: 'EXECUTION_HALTED',
            haltTag: 'STEP_VERIFICATION_FAIL',
            condition,
          });
          writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
          log(`  Executor: EXECUTION_HALTED [EXECUTOR_EXTERNAL_REPAIR_LOOP] at step ${stepNum}`);
          return {
            toolCallLog,
            terminalStatus: 'EXECUTION_HALTED',
            haltTag: 'STEP_VERIFICATION_FAIL',
            condition,
          };
        }

        const warning =
          `[EXECUTOR_EXTERNAL_REPAIR_RERUN] Repeated helper write for "${currentTarget}" after ` +
          `postcondition failure; rerunning "${lastShellCommand.target}" instead ` +
          `(attempt ${externalRepairRerunCount}/${getExternalRepairRerunLimit(rawTask)}).`;
        reportWarnings.push(warning);
        logDetail(warning);
        req = {
          tool: 'shell_exec',
          command: lastShellCommand.target,
          working_directory: '.',
          timeout_seconds: 120,
        };
      }
    }

    const recoverableNextTargetKey =
      req.tool === 'file_write'
        ? normalizePathForComparison(
            canonicalizeExecutorTargetForLog(String(req.path ?? ''), 'file_write'),
          ).toLowerCase()
        : null;
    const recoverableRerunDecision = shouldForceRecoverableCommandRerun(
      pendingRecoverableCommandRetryState.value,
      req,
      recoverableNextTargetKey,
    );
    const pendingRecoverableCommandRetry = pendingRecoverableCommandRetryState.value;
    if (recoverableRerunDecision.force && pendingRecoverableCommandRetry) {
      const warning =
        `[EXECUTOR_RECOVERABLE_COMMAND_RERUN] Step ${stepNum} redirected to failed verifier command: ` +
        `${recoverableRerunDecision.reason}`;
      reportWarnings.push(warning);
      logDetail(warning);
      emitRuntimeEvent('policy.decision', {
        hook_id: 'recoverable_command.rerun',
        decision: 'rewrite',
        original_tool: req.tool,
        original_target: getTarget(req),
        replacement_tool: pendingRecoverableCommandRetry.tool,
        replacement_command: pendingRecoverableCommandRetry.command,
        reason: recoverableRerunDecision.reason,
      });
      req =
        pendingRecoverableCommandRetry.tool === 'test_run'
          ? {
              tool: 'test_run',
              command: pendingRecoverableCommandRetry.command,
              working_directory: pendingRecoverableCommandRetry.workingDirectory,
              timeout_seconds: pendingRecoverableCommandRetry.timeoutSeconds ?? 300,
            }
          : {
              tool: 'shell_exec',
              command: pendingRecoverableCommandRetry.command,
              working_directory: pendingRecoverableCommandRetry.workingDirectory,
              timeout_seconds: pendingRecoverableCommandRetry.timeoutSeconds ?? 120,
            };
    }

    if (
      (req.tool === 'shell_exec' || req.tool === 'test_run') &&
      isExecutorCommandPlaceholder(req.command)
    ) {
      const inferredVerifierCommand = inferVerifierCommandFromTask(rawTask);
      if (inferredVerifierCommand) {
        const warning =
          `[EXECUTOR_PLACEHOLDER_COMMAND_REWRITE] Replaced placeholder verifier command ` +
          `"${req.command}" with "${inferredVerifierCommand}" inferred from the task.`;
        reportWarnings.push(warning);
        logDetail(warning);
        req = {
          ...req,
          command: inferredVerifierCommand,
        };
      }
    }

    const hookResult = applyPreToolUseHooks(
      req, stepNum, rawTask, executionHistory, baseContext, fileReadCache,
      toolCallLog, reportWarnings, runtimeHookTraceEvents,
      blockedToolCapabilityRecoveryCount, maxBlockedToolCapabilityRecoveries,
      evidence, turnPrompt, persistExecutorContext,
    );
    if (hookResult.kind === 'return') return hookResult.result;
    if (hookResult.kind === 'continue') {
      executionHistory = hookResult.executionHistory;
      blockedToolCapabilityRecoveryCount = hookResult.blockedToolCapabilityRecoveryCount;
      await persistExecutorContext(
        'after_tool_call',
        buildExecutorTurnPromptLegacy(baseContext, executionHistory, toolCallLog.length, fileReadCache),
      );
      continue;
    }
    // kind === 'ok' — req may have been rewritten
    req = hookResult.req;
    if (planScope && req.tool !== 'file_read') {
      return await haltForIncompletePlan(turnPrompt, '[PLAN_HANDOFF_GUARD] The rewritten Plan-bound tool is unavailable until its effects are scoped.');
    }

    logDetail(
      `  Step ${stepNum}: ${req.tool} → ${canonicalizeExecutorTargetForLog(getTarget(req), req.tool)}`,
    );

    // ── Truncation artifact guard ─────────────────────────────────────────────
    // If the executor is about to write a file whose content contains the
    // truncation marker from formatHistoryEntry, it has copied from the
    // execution history instead of the FILE_READ_CACHE. Halt before writing
    // corrupted content to disk.
    if (req.tool === 'file_write' && 'content' in req) {
      const TRUNCATION_MARKER = /\.\.\. \[\d+ chars truncated\] \.\.\./;
      if (TRUNCATION_MARKER.test(req.content)) {
        const report = buildHaltReport(
          toolCallLog,
          'STEP_VERIFICATION_FAIL',
          stepNum,
          `[TRUNCATION_ARTIFACT] file_write for "${req.path}" contains the ` +
            `"... [N chars truncated] ..." history marker in its content. ` +
            `The executor copied truncated execution history instead of the FILE_READ_CACHE. ` +
            `Re-read the file from FILE_READ_CACHE and apply only the plan-specified changes.`,
        );
        await persistExecutorContext('terminal', turnPrompt, {
          terminalStatus: 'EXECUTION_HALTED',
          haltTag: 'STEP_VERIFICATION_FAIL',
          condition:
            `[TRUNCATION_ARTIFACT] file_write for "${req.path}" contains truncation ` +
            `marker from execution history. Use FILE_READ_CACHE instead.`,
        });
        writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
        log(`  Executor: EXECUTION_HALTED [TRUNCATION_ARTIFACT] at step ${stepNum}`);
        return {
          toolCallLog,
          terminalStatus: 'EXECUTION_HALTED',
          haltTag: 'STEP_VERIFICATION_FAIL',
          condition:
            `[TRUNCATION_ARTIFACT] file_write for "${req.path}" contains truncation ` +
            `marker from execution history. Use FILE_READ_CACHE instead.`,
        };
      }
    }

    const benchmarkRecoveryResult = await handleBenchmarkInstallRecovery(
      req,
      rawTask,
      approvedPlan,
      stepNum,
      turnPrompt,
      baseContext,
      executionHistory,
      fileReadCache,
      toolCallLog,
      reportWarnings,
      blockedBenchmarkInstallRecoveryCount,
      maxBenchmarkInstallRecoveryBlocks,
      evidence,
      persistExecutorContext, episodeSink,
    );
    if (benchmarkRecoveryResult.kind === 'continue') {
      executionHistory = benchmarkRecoveryResult.executionHistory;
      blockedBenchmarkInstallRecoveryCount =
        benchmarkRecoveryResult.blockedBenchmarkInstallRecoveryCount;
      continue;
    }
    if (benchmarkRecoveryResult.kind === 'return') {
      return benchmarkRecoveryResult.result;
    }
    // kind === 'ok' — fall through to normal tool execution

    if (!DRY_RUN && req.tool === 'file_write') {
      const wssResult = await applyWorktreeSafetySnapshot(
        req,
        stepNum,
        turnPrompt,
        repairState,
        toolCallLog,
        reportWarnings,
        evidence,
        worktreeSafety,
        writeWorktreeSafetySummary,
        writeRollbackSummary,
        persistExecutorContext, episodeSink,
      );
      if (wssResult.kind === 'return') {
        return wssResult.result;
      }
    }

    const fileWriteProofHashBefore = req.tool === 'file_write' ? hashProjectFileForEvidence(getExecutorProjectRoot(), String(req.path ?? '')) : null;
    throwIfRunAborted();
    const fastPathToolResult = maybeHandleNewFilePreflightFastPath(req, approvedPlan);
    if (fastPathToolResult) {
      logDetail(`  Executor fast path: ${fastPathToolResult.stdout}`);
    }
    const toolResult =
      fastPathToolResult ??
      (await executeExecutorTool(req, {
        agentId: 'executor', // Default for single-agent runs
        runId: evidence.runId,
        runDir: evidence.runDir,
        babelRoot: BABEL_ROOT,
      }, kernel));

    const entry: ToolCallLog = {
      ...buildExecutorToolCallEntry({ step: stepNum, req, toolResult }),
      ...(req.tool === 'file_read' ? { read_revision_hash: hashProjectFileForEvidence(getExecutorProjectRoot(), String(req.path ?? '')) ?? '' } : {}),
    };
    appendExecutorToolLog(toolCallLog, entry, episodeSink);

    if (!DRY_RUN && req.tool === 'file_write' && toolResult.exit_code === 0) {
      const changedTarget = canonicalizeExecutorTargetForLog(String(req.path ?? ''), 'file_write');
      currentRepairAttemptChangedFiles.add(changedTarget);
      currentRepairAttemptFileHashes[changedTarget] = {
        before: fileWriteProofHashBefore,
        after: hashProjectFileForEvidence(getExecutorProjectRoot(), String(req.path ?? '')),
      };
    }

    const activeRecoverableRetryForPatch: PendingRecoverableCommandRetry | null =
      pendingRecoverableCommandRetryState.value;
    if (
      !DRY_RUN &&
      toolResult.exit_code === 0 &&
      activeRecoverableRetryForPatch &&
      req.tool === 'file_write'
    ) {
      const patchedTargetKey = normalizePathForComparison(
        canonicalizeExecutorTargetForLog(String(req.path ?? ''), 'file_write'),
      ).toLowerCase();
      pendingRecoverableCommandRetryState.value = {
        ...activeRecoverableRetryForPatch,
        patchedTargetKeys: new Set([
          ...activeRecoverableRetryForPatch.patchedTargetKeys,
          patchedTargetKey,
        ]),
      };
    }

    const activeRecoverableRetryForSuccess: PendingRecoverableCommandRetry | null =
      pendingRecoverableCommandRetryState.value;
    if (
      !DRY_RUN &&
      toolResult.exit_code === 0 &&
      activeRecoverableRetryForSuccess &&
      (req.tool === 'shell_exec' || req.tool === 'test_run') &&
      isSameRecoverableCommandRetry(req, activeRecoverableRetryForSuccess)
    ) {
      const inputCapsule = currentRepairAttemptInputCapsule ?? latestFailureCapsuleArtifact;
      markInputCapsuleConsumed(inputCapsule);
      repairAttemptTimeline.push({
        attempt: repairState.current.failures.length + 1,
        kind: reliabilityRepairProofEnabled ? 'deterministic_stub' : 'live_cli',
        status: 'REPAIR_ATTEMPT_PASSED',
        changed_files: [...currentRepairAttemptChangedFiles].sort(),
        verifier_command: req.command,
        verifier_cwd: req.working_directory ?? null,
        verifier_exit_code: toolResult.exit_code,
        verifier_stdout_summary: summarizeVerifierStreamForEvidence(toolResult.stdout),
        verifier_stderr_summary: summarizeVerifierStreamForEvidence(toolResult.stderr),
        failure_capsule_id: null,
        failure_capsule_path: null,
        failure_capsule: null,
        input_capsule_id: inputCapsule?.id ?? null,
        input_capsule_path: inputCapsule?.path ?? null,
        input_capsule_consumed: inputCapsule !== null,
        next_attempt_consumed_capsule: null,
        repeated_failure_signature: null,
        meaningful_diff_since_previous_attempt: hasMeaningfulRepairDiff(
          repairAttemptTimeline
            .filter((attempt) => attempt.status === 'REPAIR_ATTEMPT_FAILED')
            .at(-1) ?? null,
          currentRepairAttemptFileHashes,
        ),
        file_hashes: currentRepairAttemptFileHashes,
      });
      currentRepairAttemptChangedFiles = new Set<string>();
      currentRepairAttemptFileHashes = {};
      currentRepairAttemptInputCapsule = null;
      pendingRecoverableCommandRetryState.value = null;
      await writeRepairAttemptTimeline('IN_PROGRESS');
    }

    const failureResult = await handleToolFailure(
      toolResult,
      req,
      stepNum,
      entry,
      toolCallLog,
      repairState,
      repairAttemptTimeline,
      currentRepairAttemptChangedFiles,
      currentRepairAttemptFileHashes,
      latestFailureCapsuleArtifact,
      currentRepairAttemptInputCapsule,
      pendingRecoverableCommandRetryState,
      maxRecoverableCommandFailures,
      recoverableCommandFailures,
      evidence,
      turnPrompt,
      executionHistory,
      baseContext,
      fileReadCache,
      reportWarnings,
      repairProofNotes,
      reliabilityRepairProofEnabled,
      rawTask,
      approvedPlan,
      persistExecutorContext,
      writeRepairAttemptTimeline,
      rollbackTouchedFilesForFailure,
      markInputCapsuleConsumed,
    );
    if (failureResult.kind === 'continue') {
      executionHistory = failureResult.executionHistory;
      recoverableCommandFailures = failureResult.recoverableCommandFailures;
      currentRepairAttemptChangedFiles = failureResult.currentRepairAttemptChangedFiles;
      currentRepairAttemptFileHashes = failureResult.currentRepairAttemptFileHashes;
      currentRepairAttemptInputCapsule = failureResult.currentRepairAttemptInputCapsule;
      latestFailureCapsuleArtifact = failureResult.latestFailureCapsuleArtifact;
      await persistExecutorContext('after_tool_call', failureResult.nextTurnPrompt);
      if (automaticAssetCompletion) {
        const recorded = await maybeCompleteVerificationOrEvidencePlan(failureResult.nextTurnPrompt);
        if (recorded) return recorded;
      }
      continue;
    }
    if (failureResult.kind === 'return') {
      return failureResult.result;
    }
    // kind === "ok" — continue normally
    const writeResult = await verifyAndRepairFileWrite(
      req, entry, stepNum, approvedPlan, rawTask, toolCallLog,
      reportWarnings, turnPrompt, evidence, executionHistory, baseContext,
      fileReadCache, persistExecutorContext, maybeCompleteBoundedWriteTask,
    );
    if (writeResult.kind === 'return') return writeResult.result;
    if (writeResult.kind === 'continue') {
      executionHistory = writeResult.executionHistory;
      continue;
    }

    // Populate the FILE_READ_CACHE so subsequent turns have the full verbatim
    // content available for file_write without relying on the truncated history.
    if (req.tool === 'file_read' && toolResult.exit_code === 0 && toolResult.stdout) {
      const canonicalTarget = canonicalizeExecutorTargetForLog(String(req.path ?? ''), req.tool);
      fileReadCacheTotalBytes += Buffer.byteLength(toolResult.stdout, 'utf8');
      fileReadCache.set(canonicalTarget, toolResult.stdout);
      fileReadCacheUsedTurn.set(canonicalTarget, turn);
    }

    // Append result to history so the next turn has full context.
    executionHistory += (executionHistory ? '\n\n' : '') + formatHistoryEntry(entry);

    // Phase 5: dual-write structured turn record for future prompt building / compaction
    turnHistory.append({
      turn,
      startedAt: new Date().toISOString(),
      response: executorTurn,
      toolResult: entry,
      promptTokens: undefined, // token counts not available at this layer
      completionTokens: undefined,
    });

    await persistExecutorContext(
      'after_tool_call',
      buildExecutorTurnPromptLegacy(
        baseContext,
        executionHistory,
        toolCallLog.length,
        fileReadCache,
      ),
    );

    const nextTurnAfterTool = buildExecutorTurnPromptLegacy(
      baseContext,
      executionHistory,
      toolCallLog.length,
      fileReadCache,
    );
    const evidenceRequestCompletion = await maybeCompleteVerificationOrEvidencePlan(nextTurnAfterTool);
    if (evidenceRequestCompletion) {
      return evidenceRequestCompletion;
    }

    if (req.tool === 'file_write' && toolResult.exit_code === 0) {
      const deterministicCompletion = await maybeCompleteBoundedWriteTask(nextTurnAfterTool);
      if (deterministicCompletion) {
        return deterministicCompletion;
      }
    }
  }

  const report = buildHaltReport(
    toolCallLog,
    'TOOL_CALL_ERROR',
    toolCallLog.length,
    `Executor exceeded the maximum of ${MAX_EXECUTOR_TURNS} turns without a terminal signal.`,
  );
  await persistExecutorContext(
    'terminal',
    buildExecutorTurnPromptLegacy(baseContext, executionHistory, toolCallLog.length, fileReadCache),
    {
      terminalStatus: 'EXECUTION_HALTED',
      haltTag: 'TOOL_CALL_ERROR',
      condition: `Executor exceeded the maximum of ${MAX_EXECUTOR_TURNS} turns without a terminal signal.`,
    },
  );
  writeValidatedExecutionReport(evidence, report, toolCallLog, reportWarnings);
  log(`  Executor: EXECUTION_HALTED — exceeded ${MAX_EXECUTOR_TURNS} turns`);
  return {
    toolCallLog,
    terminalStatus: 'EXECUTION_HALTED',
    haltTag: 'TOOL_CALL_ERROR',
    condition: `Executor exceeded the maximum of ${MAX_EXECUTOR_TURNS} turns without a terminal signal.`,
  };
}

// Report builders, verification, and preflight fast-path moved to stages/verification.ts
// ─── Main pipeline ────────────────────────────────────────────────────────────

/**
 * Runs the full Babel pipeline for a given task string.
 *
 * @param task    - Raw task description from the user.
 * @param options - Optional overrides for project and pipeline mode.
 * @returns       `PipelineResult` with the run directory and final state.
 */
