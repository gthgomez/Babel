import { lstatSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { activeHostCheck, pinHostCheckRoot, withHostCheck } from '../sandboxHostCheck.js'
import { readLocalNodeCheck } from './safe-node-check.js'
import { isSocialTurn } from './chatEngineTaskIntent.js'
import { activeDestinations, currentSourcePaths } from './chatDeliveryEvidence.js'
import { taskEditDenial } from './task-edit-constraints.js'
import { VerificationAssetScope } from './verificationAssetScope.js'
import { chatProcessRestrictions, matchesCompletedForegroundCommand, matchesForegroundCommandLimit } from './chatForegroundCommitment.js';
import { resolve } from 'node:path';
import { resolveSandboxProjectPath } from '../utils/projectPath.js';
import { inspectChatVerifierCandidate, describeChatVerifierBindingFailure, chatVerifierCandidateCurrent, type ChatVerifierBindingFailure } from './chatVerifierContext.js';
import { verifierSemanticProgress } from './verifierSemanticProgress.js';
import { failedVerifierContextKey } from './codingLoop/failedVerifierExecution.js';
import { attestedFailedVerifierExecution, matchesFailedVerifierReplay } from './codingLoop/failedVerifierExecution.js';
import { formatRecoveryReadReference } from './codingLoop/workingState.js';
import { resolveClassCGateDecision } from "./autonomyEnforcement.js";
import { hashFinalRevisionFile } from '../authority/finalRevision.js';
import {requireProjectRoot,denyConversationAction} from './chatToolScopeAdmission.js';
import { evaluatePlanThenExecuteGate } from "./planThenExecute.js";
import { evaluateHardPlanModeGate } from "./planExecuteMode.js";
import { evaluatePhaseToolGate } from "./phaseToolPolicy.js";
import { getChatTaskTune } from "../config/chatTaskClass.js";
import { getScopedExecutionProfile } from '../config/executionPolicySelection.js';
import { appendPatchRecovery } from "./patchRecovery.js";
import { buildFullRereadSkipObservation, shouldSkipFullReread } from "./readThrashPolicy.js";
import {
  applyWorkingStateEvent,
  decideReadInjection,
  formatReadFailureObservation,
  projectFileRead,
  invalidateReadCacheForPath,
  recordControllerRecoveryStrategy,
  sameRecoveryBinding,
} from "./codingLoop/index.js";
import {
  rememberFullReadWindow,
} from "./codingLoop/chatBindings.js";
import {
  EditReflectionTracker,
  EDIT_REFLECTION_CAP_MARKER,
  formatEditReflectionCapSurface,
  formatEditReflectionNote,
} from "./codingLoop/reflection.js";
import type { EditFormatId } from "./codingLoop/editFormatPolicy.js";
import { recoveryTargetIdentity } from "./codingLoop/recoveryIdentity.js";
import {
  bindCapabilityRecoveryScope,
  bindIsolationPrerequisiteScope,
  shellBlockedByIsolation,
} from "./capabilityRecoveryScope.js";
import { actualRecoveryEdit } from './codingLoop/recoveryPlan.js'
import { currentConditionalRepair, observeConditionalFailure, type ConditionalRepair } from './codingLoop/conditionalRepair.js'
import { prepareRecoveryAction } from './codingLoop/recoveryAction.js'
import {
  mapChatActionToAgentAction,
  isMcpChatAction,
  mapChatMcpActionToToolRequest,
  formatChatToolObservation,
  mapChatWebActionToToolRequest,
  chatActionToolName,
  chatActionTarget,
  type ChatToolAction,
} from "./chatToolDefinitions.js";
import {
  executeActionWithPolicy,
  defaultToolExecutor,
  type PolicyGatedExecutionResult,
} from "./toolExecutor.js";
import { settleChatVerifierResult } from "./chatVerifierSettlement.js";
import { isAuthoritativeVerifierCommand } from "./completionGatePolicy.js";
import { acceptToolStop, settlePreventedChatAction } from './chatEngineRunControl.js';
import { actionRequestFromAction } from '../authority/actionRequest.js';
import { inferFreshTaskAcceptance } from './taskAcceptanceMeaning.js';
import { hasSettledLocalJobSetup, isReadOnlyForegroundQuery, requestedProcessScope, requiredLocalExecutionDenialMarker,
  requiredLocalExecutionScope, substitutesRequestedProcessOutput, taskProhibitsCopyEdit, taskProhibitsDirectTestEdit, taskProhibitsRequestedCommand } from './requestedLocalExecution.js';
import { canPublishForegroundOutput, foregroundStarted, prepareForegroundEffect, settleForegroundEffect } from './foregroundEffectReceipt.js';
import { recoverCurrentTaskMutationPaths } from './recoveredMutationWitness.js';
import { commandsMatchForExecutableBinding } from './taskAcceptanceExecutableBinding.js';
import { RunStoppedError } from '../runtime/run-control.js';
import { ProcessTerminationError } from '../sandbox.js';
import { paritySettleInterruptedOnResume } from './chatEngineParityBridge.js';
import { chatReadToolExecutor } from "./chatReadExecutor.js";
import { governedStrReplace } from "./governedMutations.js";
import { executeGovernedApplyPatchAction } from "./codingLoop/applyPatchExecutor.js";
import { executeReadRangeAction } from "./codingLoop/readRangeExecutor.js";
import { executeTodoWriteAction } from "./codingLoop/todoWriteExecutor.js";
import { recordMutationBatch, operationFingerprint } from "./sessionEvents.js";
import {
  remoteMcpFailClosedObservation,
  remoteMcpIsFailClosed,
} from "../bridge/remoteApproval.js";
import { createHash } from "node:crypto";
import {
  executeChatAwaitCommandAction,
  createChatBackgroundExecutor,
} from "./chatBackgroundShell.js";
import {
  executeSubAgentAction,
  type ChatEngineChildExecutionHost,
} from "./chatEngineChildExecution.js";
import { executeTool, isInvocationLive, refreshDryRunState, renderGitDiff, type ToolContext } from "../localTools.js";
import { classifyShellCapability } from "./progressController.js";
import { executeChatLspAction } from "./chatEngineLspAction.js";
import { assessMutationEffect } from "./mutationTools.js";
import {
  pinProjectRootEnv,
  invalidateChatPathReads,
  noteChatWorkspaceMutation,
  invalidateVerifierLedger,
  formatResultDetail,
  countPatchStats,
  primaryPatchPath,
} from "./chatEngineSupport.js";
import {
  isFatalWindowsProcessExit,
  logPlatformUnusableResult,
} from "./verifierFailFast.js";
import {
  resolveVerifierCacheIdentity,
  shouldReuseCachedVerifierReceipt,
} from "./chatEngineVerifierAdapter.js";
import {
  admitProjectContentRead,
  deniesReadOnlyChatAction,
  deniesReadOnlyTaskAction,
  isReadOnlyChat,
  resolveChatRangePath,
} from "./chatReadOnly.js";
import {
  isDiscriminatingInspectionEvidence,
  wrapPresentationCallbacks,
} from "./chatEngineHelpers.js";
import type { ChatActionResult, ChatCallbacks, ChatEngineActionExecutorHost } from "./chatEngineContracts.js";
import { captureRunArtifactAccess, executeReadArtifactAction, formatRegisteredToolObservation } from './codingLoop/readArtifactExecutor.js';
export type { ChatEngineActionExecutorHost } from "./chatEngineContracts.js";

function countFragmentLines(fragment: string): number {
  const lines = fragment.split(/\r\n?|\n/);
  return lines.length - Number(lines.at(-1) === "");
}

export class ChatEngineActionExecutor {
  /** Bounded reflection counter on failed edits — per file per turn (C2). */
  private readonly editReflection = new EditReflectionTracker();
  /** Packet D2: whether any edit-format outcome has been observed this session. */
  private editFormatSawOutcome = false;
  private conditionalRepair: ConditionalRepair | undefined
  private verifierBindingGeneration: number | undefined
  private readonly unboundVerifierAttempts = new Map<string, { reason: ChatVerifierBindingFailure; exitCode: number }>()
  private verificationAssets: { generation: number; contractId: string | undefined; contractHash: string | undefined; scope: VerificationAssetScope } | undefined

  constructor(private readonly host: ChatEngineActionExecutorHost) {}

  /**
   * Packet D2: feed one edit-format outcome into the per-session tracker and
   * record the active format in the policy event log. A policy block is a
   * gate decision, never format evidence. Demotion/promotion events and the
   * first observed outcome each assert the active format in telemetry.
   */
  private recordEditFormatOutcome(
    format: EditFormatId,
    effect: { status: string },
    policyBlocked: boolean,
  ): void {
    const session = this.host.editFormatSession;
    if (!session) return;
    const isFirstOutcome = !this.editFormatSawOutcome;
    this.editFormatSawOutcome = true;
    const applied = effect.status === "confirmed_change";
    const events = session.recordOutcome(format, { applied, policyBlocked });
    const detail =
      `format=${format} applied=${applied} ` +
      `active=${session.activeFormat()} family=${session.getFamily()}`;
    if (isFirstOutcome || events.demotedNow || events.promotedNow) {
      this.host.policyEventLog.record({
        at_turn: this.host._turnIndex,
        kind: "edit_format",
        detail: events.demotedNow
          ? `${detail} demoted=${events.demotedNow}`
          : events.promotedNow
            ? `${detail} promoted=${events.promotedNow}`
            : detail,
        tool: format,
      });
    }
  }

  async executeOneAction(
    action: ChatToolAction,
    toolContext: ToolContext,
    callbacks: ChatCallbacks,
    meta: { index: number; idempotencyKey?: string; ownerGeneration?: number },
  ): Promise<ChatActionResult> {
    // R0-10: a throwing presentation callback must not unwind settlement or
    // duplicate execution truth. All callbacks below are the safe wrappers.
    callbacks = wrapPresentationCallbacks(callbacks);
    if(this.host.options.executionScope?.kind==='conversation')return denyConversationAction(this.host,action,callbacks,meta.index,meta.ownerGeneration);
    // R0-7/R0-8: the submission that owns this action. Captured once, before
    // any await, so a tool/child that settles after the engine is superseded
    // is recognised as stale instead of being applied to the new task.
    const ownerGeneration =
      meta.ownerGeneration ?? this.host.activeSubmissionGeneration;
    const ownerRunDir = this.host.engineRunDir;
    const turnRuntime = this.host.getTurnRuntimeSnapshot();
    if (isSocialTurn(turnRuntime)) return denyConversationAction(
      this.host, action, callbacks, meta.index, ownerGeneration,
      'This message only requested a reply. No project tool was run.',
    )
    const acceptedOperation = turnRuntime?.effectiveOperation;
    const taskContract = this.host.parity.liveAuthority?.taskContract;
    const taskContractHash = taskContract?.contract_hash;
    const projectRoot = requireProjectRoot(this.host.options);
    const foregroundBinding = !turnRuntime?.presentationOnly && (action.type === 'run_command' || action.type === 'test_run')
      ? this.host.getForegroundBinding(action.command) : undefined;
    const foregroundEffect = foregroundBinding?.commitment;
    const checks = turnRuntime?.taskShape?.verificationOnly
    const verification = !checks && !turnRuntime?.presentationOnly ? turnRuntime?.taskShape?.verification : undefined
    if (verification?.allowNewFiles && (!this.verificationAssets ||
        this.verificationAssets.generation !== ownerGeneration || this.verificationAssets.contractId !== taskContract?.contract_id ||
        this.verificationAssets.contractHash !== taskContract?.contract_hash)) {
      const contractId = taskContract?.contract_id
      const contractHash = taskContract?.contract_hash
      const isCurrent = () => this.host.isSubmissionCurrent(ownerGeneration) &&
          this.host.parity.liveAuthority?.taskContract.contract_id === contractId &&
          this.host.parity.liveAuthority?.taskContract.contract_hash === contractHash &&
          this.host.getTurnRuntimeSnapshot()?.taskShape?.verification?.allowNewFiles === true &&
          !this.host.getTurnRuntimeSnapshot()?.presentationOnly &&
          !toolContext.signal?.aborted && !toolContext.runControl?.stop()
      const previous = this.verificationAssets
      const retainedTask = contractId !== undefined && contractHash !== undefined &&
        previous?.contractId === contractId && previous.contractHash === contractHash && previous.scope.root === projectRoot
      this.verificationAssets = { generation: ownerGeneration, contractId, contractHash,
        scope: retainedTask ? previous.scope.continueWith(isCurrent) : new VerificationAssetScope(projectRoot, isCurrent) }
    }
    const verificationAssets = verification?.allowNewFiles ? this.verificationAssets?.scope : undefined
    const createsVerificationAsset = verification?.allowNewFiles === true && action.type === 'write_file' &&
      verificationAssets?.canWrite(action.path) === true
    const verifierScope = (checks || acceptedOperation === 'READ_ONLY') ? this.host.getResolvedRequiredVerifiers() : []
    const taskReadOnlyDenied = ((checks || verification) && action.type === 'sub_agent' && action.mutation) ||
      deniesReadOnlyTaskAction(action, checks || verification ? 'READ_ONLY' : acceptedOperation,
        checks ? verifierScope.filter(command => checks.includes(command)) : verifierScope,
        foregroundEffect !== undefined && (!checks || checks.includes(foregroundEffect.command)),
        verification, createsVerificationAsset);
    // R0-7: the parent turn at dispatch time. Child mutation evidence must be
    // attributed to the turn that produced it, never to whatever turn is live
    // when the child finally resolves.
    const dispatchTurnId = this.host.parity.turnId;
    const toolCallId = meta.idempotencyKey ?? this.host._streamNativeToolCallIds[meta.index] ??
      `tool_call_${this.host._turnIndex}_${meta.index}`;
    // An explicit check may coexist with an edit-only scope. Keep the original
    // tool, identity and permission path, but require a private, closed tree.
    // If we cannot confine the process, the normal path denial still applies.
    if (!activeHostCheck() && !this.host.options.toolExecutorForTesting && turnRuntime &&
        (action.type === 'test_run' || (action.type === 'run_command' && !action.background && !action.detached)) &&
        taskContract?.frozen && taskContract.verifier_requirements.includes(action.command) &&
        taskContract.provenance.records.some(row => row.ref.startsWith('babel:edit-preservation:v1:')) &&
        matchesForegroundCommandLimit(action.command, action.command, projectRoot, action.cwd) &&
        taskEditDenial(this.host.getForegroundRestrictionProse(), action, projectRoot, () => false)?.detail === 'task-path-limit') {
      const pinned = pinHostCheckRoot(projectRoot)
      const capture = () => pinned && readLocalNodeCheck(pinned.root, action.command, { pathLimited: true })
      const inputs = capture()
      if (pinned && inputs) {
        const current = () => this.host.isSubmissionCurrent(ownerGeneration) && pinned.current() &&
          this.host.parity.liveAuthority?.taskContract.contract_hash === taskContractHash &&
          isDeepStrictEqual(inputs, capture())
        return withHostCheck({ id: toolCallId, root: pinned.root, requestedRoot: projectRoot, command: action.command,
          files: inputs.files, current, requestedTool: action.type }, () =>
          this.executeOneAction(action, toolContext, callbacks, { ...meta, ownerGeneration }))
      }
    }
    toolContext = { ...toolContext, toolCallId };
    // R0-10: indices restart each round. Match this invocation's index only
    // in rows appended to its dispatch log after this baseline.
    const toolCallLog = this.host.toolCallLog;
    const toolCallLogStart = toolCallLog.length;
    const turnTelemetry = this.host.currentTurnTelemetry;
    const tool = chatActionToolName(action);
    const target = chatActionTarget(action);
    const toolId = callbacks.onToolStart?.(tool, target) ?? -1;
    const artifactAccess = captureRunArtifactAccess(this.host, ownerGeneration, String(meta.idempotencyKey ?? toolId), tool);
    const restoreProjectRoot = pinProjectRootEnv(requireProjectRoot(this.host.options));
    const toolStart = performance.now();
    let observedToolExecution = false;
    let conditional: ConditionalRepair | undefined

    try {
    const activeProse = turnRuntime && ['run_command', 'test_run', 'write_file', 'str_replace', 'apply_patch', 'await_command', 'sub_agent', 'mcp_request'].includes(action.type)
      ? this.host.getForegroundRestrictionProse() : [];
    const destinations = activeDestinations(turnRuntime)
    // Held outputs are creations. Recheck at dispatch, including another
    // action in this same tool batch or a user edit since admission.
    const writable = turnRuntime?.outputStage?.released && Array.isArray(destinations)
      ? destinations.filter(path => !lstatSync(resolve(projectRoot, path), { throwIfNoEntry: false }))
      : destinations
    const editDenial = taskEditDenial(activeProse, action, projectRoot, command => {
      if (!this.conditionalRepair || !currentConditionalRepair(this.host, projectRoot, command,
        this.conditionalRepair, this.host.currentRecoveryBinding())) return false
      conditional = this.conditionalRepair
      return true
    }, checks !== undefined || verification !== undefined,
    this.host.executionProfile === 'chat' ? command => toolCallLog.slice(this.host.submissionToolCallLogStart).some(entry =>
      (entry.tool === 'run_command' || entry.tool === 'test_run') &&
      entry.processExecuted === true && entry.processCompleted === true && !entry.simulated &&
      matchesCompletedForegroundCommand(command, entry.target, projectRoot, entry.working_directory)) : undefined,
    writable,
    turnRuntime?.modelLedAuto ? destinations => !!currentSourcePaths(projectRoot, turnRuntime.taskText, destinations,
      toolCallLog.slice(this.host.submissionToolCallLogStart, this.host._turnToolCallLogStart)) : undefined)
    if (editDenial) {
      const { detail, observation } = editDenial
      this.host.toolCallLog.push({ tool, target, detail, error: 'blocked', index: meta.index, exit_code: 1, preDispatchNoEffect: true })
      callbacks.onToolComplete?.(toolId, detail, 'blocked', 1)
      return { index: meta.index, observation }
    }
    const { onlyCommand, commands } = chatProcessRestrictions(activeProse);
    const attemptsCommand = action.type === 'run_command' || action.type === 'test_run';
    const outsideExactLimit = onlyCommand !== undefined && (action.type === 'await_command' ||
      (attemptsCommand && (!matchesForegroundCommandLimit(onlyCommand, action.command, projectRoot, action.cwd) ||
        (action.type === 'run_command' && (action.background || action.detached)))));
    const unscopedChild = action.type === 'sub_agent' && action.mutation && (commands || onlyCommand !== undefined);
    if (outsideExactLimit || unscopedChild) {
      const detail = 'operator-command-scope-mismatch';
      this.host.toolCallLog.push({ tool, target, detail, error: 'blocked', index: meta.index, exit_code: 1, preDispatchNoEffect: true });
      callbacks.onToolComplete?.(toolId, detail, 'blocked', 1);
      return { index: meta.index, observation: 'The proposed process is outside the operator’s command scope. No process started. Continue permitted work within the current limit.' };
    }
    if (taskContract?.frozen && action.type === 'run_command' && (action.background || action.detached) &&
        requestedProcessScope(taskContract.provenance.records, action, projectRoot)) {
      const detail = 'required_foreground_run_command';
      this.host.toolCallLog.push({ tool, target, detail, error: 'blocked', index: meta.index, exit_code: 1, preDispatchNoEffect: true });
      callbacks.onToolComplete?.(toolId, detail, 'blocked', 1);
      return { index: meta.index, observation: 'This required process must run in the foreground. No process started.' };
    }
    if ((action.type === 'write_file' || action.type === 'str_replace' || action.type === 'apply_patch') && turnRuntime) {
      const requests = [taskContract?.user_request ?? turnRuntime.durableObjective ?? turnRuntime.taskText,
        ...this.host.getFrozenForegroundAmendments()];
      const restrictions = [activeProse, ...requests.map(request => inferFreshTaskAcceptance(request).activeProse)]
      const testsProtected = restrictions.some(prose => taskProhibitsDirectTestEdit(prose, action, projectRoot,
        createsVerificationAsset ? 'verification-asset' : 'ordinary'))
      const copyProtected = restrictions.some(prose => taskProhibitsCopyEdit(prose, action, projectRoot))
      if (testsProtected || copyProtected || substitutesRequestedProcessOutput(taskContract?.provenance.records ?? [], requests, action, projectRoot, activeProse)) {
        const detail = testsProtected ? 'test-edit-prohibited' : copyProtected ? 'copy-edit-prohibited' : 'requested-process-output'
        this.host.toolCallLog.push({ tool, target, detail, error: 'blocked', index: meta.index, exit_code: 1, preDispatchNoEffect: true });
        callbacks.onToolComplete?.(toolId, detail, 'blocked', 1);
        const observation = testsProtected
          ? 'The task prohibits editing test files. No files were changed by this action. Continue permitted source work or report the unavailable verification.'
          : copyProtected
          ? 'This edit conflicts with the source or output restrictions for the requested copy. No files were changed by this action.'
          : 'The task restricts direct edits to this output file. Leave it untouched and report what could be verified within the current limits.';
        return { index: meta.index, observation };
      }
    }
    if ((action.type === 'run_command' || action.type === 'test_run') && turnRuntime &&
      taskProhibitsRequestedCommand(activeProse, action.command, projectRoot, action.cwd)) {
      const detail = 'task-command-prohibited';
      this.host.toolCallLog.push({ tool, target, detail, error: 'blocked', index: meta.index, exit_code: 1, preDispatchNoEffect: true });
      callbacks.onToolComplete?.(toolId, detail, 'blocked', 1);
      return { index: meta.index, observation: 'The task restricts this command or the output it would generate. No process started. Continue permitted work or ask the user to resolve any remaining ambiguity.' };
    }
    if (foregroundBinding && (action.type === 'run_command' || action.type === 'test_run')) {
      const cwdMatches = resolveSandboxProjectPath(projectRoot, action.cwd ?? '.', true) === resolve(projectRoot);
      if (!foregroundEffect || !cwdMatches) {
        const detail = !cwdMatches ? 'foreground_directory_mismatch' : foregroundBinding.requested.outputPath
          ? 'foreground_output_owner_unavailable' : 'foreground_owner_unavailable';
        this.host.toolCallLog.push({ tool, target, detail, error: 'blocked', index: meta.index, exit_code: 1, preDispatchNoEffect: true });
        callbacks.onToolComplete?.(toolId, detail, 'blocked', 1);
        return { index: meta.index, observation: !cwdMatches
          ? 'Use the project root for the requested foreground command. No process started.'
          : 'The requested process needs a current execution owner. No process started; reopen the task before running it.' };
      }
    }
    if (this.verifierBindingGeneration !== ownerGeneration) {
      this.unboundVerifierAttempts.clear()
      this.verifierBindingGeneration = ownerGeneration
    }
    const frozenVerifierDispatch = action.type === 'run_command' || action.type === 'test_run' ? {
      owner: this.host.currentVerifierOwner(), candidate: this.host.currentRecoveryBinding(),
      proofInspection: inspectChatVerifierCandidate(requireProjectRoot(this.host.options)),
      identity: resolveVerifierCacheIdentity({ projectRoot: requireProjectRoot(this.host.options), command: target,
        ...(action.cwd !== undefined ? { cwd: action.cwd } : {}) }),
      foreground: action.type === 'test_run' || action.background !== true, signal: toolContext.signal,
    } : undefined;
    const failedReplay = frozenVerifierDispatch?.foreground === true && !!frozenVerifierDispatch.candidate &&
      attestedFailedVerifierExecution(this.host.parity.sessionEvents, this.host.workingState.settledFailedVerifier) &&
      matchesFailedVerifierReplay(this.host.workingState.settledFailedVerifier, { command: target,
        owner: frozenVerifierDispatch.owner, cwd: frozenVerifierDispatch.identity.cwd, environmentFingerprint: frozenVerifierDispatch.identity.envKey });

      // Plan-then-execute + optional phase tool gates (before side effects)
      const isMutationSubAgent =
        action.type === "sub_agent" &&
        (action as { mutation?: boolean }).mutation === true;
      // Implementor W1.3: hard plan mode (mutations blocked until /execute-plan).
      const hardPlanGate = deniesReadOnlyChatAction(action.type) || taskReadOnlyDenied
        ? {
            blocked: true,
            observation:
              "Read-only chat policy denied this tool; use inspection or the task's declared foreground verifier within its execution policy.",
          }
        : evaluateHardPlanModeGate({
            toolName: tool,
            hardPlanMode: this.host.hardPlanMode,
            isMutationSubAgent,
          });
      if (hardPlanGate.blocked) {
        this.host.policyEventLog.record({
          at_turn: this.host._turnIndex,
          kind: "plan_gate_block",
          detail: "hard-plan-mode",
          tool,
        });
        this.host.toolCallLog.push({
          tool,
          target,
          detail: "hard-plan-mode",
          error: "blocked",
          index: meta.index,
          exit_code: 1,
          preDispatchNoEffect: true,
        });
        callbacks?.onToolComplete?.(toolId, "hard-plan-mode", "blocked", 1);
        return {
          index: meta.index,
          observation: hardPlanGate.observation ?? "",
        };
      }
      const planGate = evaluatePlanThenExecuteGate({
        toolName: tool,
        requirePlan: this.host.requireTodoBeforeMutate,
        todoCount: this.host.todos.size,
        isMutationSubAgent,
      });
      if (planGate.blocked) {
        this.host.toolCallLog.push({
          tool,
          target,
          detail: "plan-gate",
          error: "blocked",
          index: meta.index,
          exit_code: 1,
          preDispatchNoEffect: true,
        });
        callbacks?.onToolComplete?.(toolId, "plan-gate", "blocked", 1);
        return { index: meta.index, observation: planGate.observation ?? "" };
      }
      const phaseGate = evaluatePhaseToolGate({
        toolName: tool,
        phase: this.host._lastPhase,
        modelLed: this.host.getTurnRuntimeSnapshot()?.modelLedAuto === true,
        isMutationSubAgent,
        repairInvestigation: this.host.lastVerifierFailed,
      });
      if (phaseGate.blocked) {
        this.host.policyEventLog.record({
          at_turn: this.host._turnIndex,
          kind: "phase_gate_block",
          detail: `phase=${this.host._lastPhase ?? "null"}`,
          tool,
        });
        this.host.toolCallLog.push({
          tool,
          target,
          detail: "phase-gate",
          error: "blocked",
          index: meta.index,
          exit_code: 1,
          preDispatchNoEffect: true,
        });
        callbacks?.onToolComplete?.(toolId, "phase-gate", "blocked", 1);
        return { index: meta.index, observation: phaseGate.observation ?? "" };
      }

      const recovery = prepareRecoveryAction(this.host, action, projectRoot, ownerGeneration, failedReplay, conditional)
      const { proposedEdit, admittedThisAction, recoveryDispatchAuthorization, driftedCandidate } = recovery
      const recoveryGate = this.host.workingState.recoveryGate
      if (recovery.denied) {
        const detail = recovery.denied
        this.host.toolCallLog.push({
          tool,
          target,
          detail,
          error: "blocked",
          index: meta.index,
          exit_code: 1,
          preDispatchNoEffect: true,
        });
        callbacks?.onToolComplete?.(
          toolId,
          "recovery-evidence-required",
          "blocked",
          1,
        );
        return {
          index: meta.index,
          observation: `### ${tool} ${target}\nexit_code: 1\n${detail}`,
        };
      }
      if (
        this.host.recoveryStatePersistenceUnavailable &&
        recovery.requiresRecovery
      ) {
        const detail =
          "[RECOVERY_STATE_PERSISTENCE_UNAVAILABLE] Recovery state could not be saved before mutation.";
        this.host.toolCallLog.push({
          tool,
          target,
          detail,
          error: "blocked",
          index: meta.index,
          exit_code: 1,
          preDispatchNoEffect: true,
        });
        callbacks?.onToolComplete?.(
          toolId,
          "recovery-state-persistence-unavailable",
          "blocked",
          1,
        );
        return {
          index: meta.index,
          observation: `### ${tool} ${target}\nexit_code: 1\n${detail}`,
        };
      }

      const localizationInspection =
        action.type === "read_file" ||
        action.type === "read_range" ||
        action.type === "grep" ||
        action.type === "glob" ||
        action.type === "list_dir" ||
        action.type === "semantic_search";
      if (localizationInspection) {
        const inspectionTarget =
          "file_path" in action && typeof action.file_path === "string"
            ? action.file_path
            : "path" in action && typeof action.path === "string"
              ? action.path
              : "";
        this.host.beginRecoveryLocalizationInspection(action.type, inspectionTarget);
      }

      const recoveredAuthorization =
        this.host.recoveredOperationDispatchAuthorization(action);
      if (!recoveredAuthorization.allowed) {
        const detail = `[RECOVERY_RECONCILIATION_REQUIRED] ${recoveredAuthorization.message ?? "Reconcile the prior unknown effect before retrying"}`;
        this.host.toolCallLog.push({
          tool,
          target,
          detail,
          error: "blocked",
          index: meta.index,
          exit_code: 1,
          preDispatchNoEffect: true,
        });
        callbacks?.onToolComplete?.(
          toolId,
          "reconciliation-required",
          "blocked",
          1,
        );
        return {
          index: meta.index,
          observation: `### ${tool} ${target}\nexit_code: 1\n\`\`\`\n${detail}\n\`\`\``,
        };
      }

      if (action.type === "sub_agent") {
        const result = await executeSubAgentAction({
          host: this.host as unknown as ChatEngineChildExecutionHost,
          action,
          toolContext,
          callbacks,
          meta,
          ownerGeneration,
          ownerRunDir,
          dispatchTurnId,
          tool,
          target,
          toolId,
        });
        if (action.mutation && dispatchTurnId && this.host.isSubmissionCurrent(ownerGeneration) &&
            toolCallLog.slice(toolCallLogStart).some(row => row.index === meta.index &&
              row.tool === tool && row.effect_status === 'indeterminate' && !row.preDispatchNoEffect)) {
          // A failed child can already have changed the parent workspace or
          // invoked an external process. Its diagnostic exit is not a receipt.
          paritySettleInterruptedOnResume(this.host.parity, ownerRunDir, 'child_effect_unknown',
            { turnId: dispatchTurnId, toolCallId, toolName: tool });
        }
        return result;
      }

      if (isMcpChatAction(action)) {
        if (remoteMcpIsFailClosed()) {
          const detail = remoteMcpFailClosedObservation(action.server);
          this.host.toolCallLog.push({
            tool,
            target,
            detail,
            index: meta.index,
            exit_code: 1,
            preDispatchNoEffect: true,
          });
          callbacks?.onToolComplete?.(toolId, detail, detail, 1);
          return {
            index: meta.index,
            observation: formatChatToolObservation(action, {
              stdout: "",
              stderr: detail,
              exitCode: 1,
            }),
          };
        }
        // Local TUI: MCP calls execute without approval prompts in chat mode.
        // Safety is provided by the execution sandbox and circuit breaker,
        // not by blocking the model mid-flow. Remote does not inherit this bypass.
        const mcpResult = await executeTool(
          mapChatMcpActionToToolRequest(action),
          {
            ...toolContext,
            onBeforeDispatch: () =>
              this.host.persistToolStartedAtExecutorDispatch(action, meta),
          },
        );
        // R0-8: an MCP call is a suspension point; a superseded submission must
        // not append its result to the current task's tool log.
        if (!this.host.isSubmissionCurrent(ownerGeneration)) {
          return this.host.settleStaleActionResult(
            tool,
            target,
            meta.index,
            "parent submission superseded before the action settled",
          );
        }
        const detail =
          mcpResult.exit_code === 0
            ? "ok"
            : `exit ${mcpResult.exit_code ?? -1}`;
        this.host.toolCallLog.push({
          tool,
          target,
          detail,
          index: meta.index,
          exit_code: mcpResult.exit_code,
          stdout: mcpResult.stdout,
          stderr: mcpResult.stderr,
        });
        callbacks?.onToolComplete?.(
          toolId,
          detail,
          mcpResult.exit_code === 0 ? undefined : mcpResult.stderr || detail,
          mcpResult.exit_code ?? 0,
        );
        return {
          index: meta.index,
          observation: formatChatToolObservation(action, {
            stdout: mcpResult.stdout,
            stderr: mcpResult.stderr,
            exitCode: mcpResult.exit_code,
          }),
        };
      }

      if (action.type === "web_search" || action.type === "web_fetch") {
        const webResult = await executeTool(
          mapChatWebActionToToolRequest(action),
          {
            ...toolContext,
            onBeforeDispatch: () =>
              this.host.persistToolStartedAtExecutorDispatch(action, meta),
          },
        );
        // R0-8: a web call is a suspension point; a superseded submission must
        // not append its result to the current task's tool log.
        if (!this.host.isSubmissionCurrent(ownerGeneration)) {
          return this.host.settleStaleActionResult(
            tool,
            target,
            meta.index,
            "parent submission superseded before the action settled",
          );
        }
        const detail =
          webResult.exit_code === 0
            ? formatResultDetail(action, webResult)
            : `exit ${webResult.exit_code ?? -1}`;
        this.host.toolCallLog.push({
          tool,
          target,
          detail,
          index: meta.index,
          exit_code: webResult.exit_code,
          ...(webResult.exit_code !== 0 ? { error: "failed" as const } : {}),
        });
        callbacks?.onToolComplete?.(
          toolId,
          detail,
          webResult.exit_code === 0 ? undefined : webResult.stderr || detail,
          webResult.exit_code ?? 0,
        );
        return {
          index: meta.index,
          observation: formatChatToolObservation(action, {
            stdout: webResult.stdout,
            stderr: webResult.stderr,
            exitCode: webResult.exit_code,
          }),
        };
      }

      // Gap-1: LSP tool — read-only code intelligence via localTools executor.
      if (action.type === "lsp") {
        return await executeChatLspAction({
          host: this.host, action, toolContext, callbacks, meta,
          ownerGeneration, tool, target, toolId,
          ...(acceptedOperation !== undefined ? { acceptedOperation } : {}),
        });
      }

      if (action.type === "finish") {
        this.host.toolCallLog.push({
          tool,
          target,
          detail: "done",
          index: meta.index,
          exit_code: 0,
        });
        callbacks?.onToolComplete?.(toolId, "done", undefined, 0);
        return { index: meta.index, observation: "" };
      }

      // ── B2: Read dedupe cache — skip read_file if file unchanged ─────
      // Path-normalized keys so absolute/relative variants share one slot.
      // Admission runs before the cache hash so a denied path is never opened.
      const recoveryReadBindingBefore = action.type === 'read_file' && this.host.workingState.recoveryGate
        ? this.host.currentRecoveryBinding() : null;
      const recoveryReadTarget = action.type === 'read_file' ? recoveryTargetIdentity(requireProjectRoot(this.host.options), action.path) : null;
      const refreshRecoveryRead = action.type === 'read_file' && recoveryReadBindingBefore &&
        this.host.workingState.recoveryGate?.binding && sameRecoveryBinding(recoveryReadBindingBefore, this.host.workingState.recoveryGate.binding) &&
        !this.host.workingState.recoveryGate.readRecords?.slice(-8).some(record => record.tool === 'read_file' && record.target === recoveryReadTarget);
      let fileReadCacheHash: string | undefined;
      /** Bytes the model was shown for a read-only inspection (`final-revision-v1`). */
      let readRevisionHash: string | undefined;
      if (action.type === "read_file" || action.type === "read_range") {
        const requestedPath =
          action.type === "read_file" ? action.path : action.file_path;
        const admitted = admitProjectContentRead(
          requireProjectRoot(this.host.options),
          requestedPath,
        );
        if (!admitted.ok) {
          const detail = `${admitted.code}: ${admitted.message}`;
          this.host.toolCallLog.push({
            tool,
            target,
            detail: "denied",
            error: admitted.code,
            index: meta.index,
            exit_code: 1,
            preDispatchNoEffect: true,
          });
          callbacks?.onToolComplete?.(toolId, "denied", admitted.code, 1);
          return {
            index: meta.index,
            observation: `### ${tool} ${target}\nexit_code: 1\n\`\`\`\n${detail}\n\`\`\``,
            projectReadDeniedBeforeDispatch: true,
          };
        }
      }
      if (action.type === "read_file") {
        if (isReadOnlyChat())
          resolveChatRangePath(requireProjectRoot(this.host.options), action.path);
        const pathKey = this.host.readCacheKey(action.path);
        const maxFull = getChatTaskTune(
          this.host.taskClass,
        ).maxFullReadsPerFile;
        const priorFull = this.host.fullReadCounts.get(pathKey) ?? 0;
        if (
          !refreshRecoveryRead && shouldSkipFullReread({
            fullReadCount: priorFull,
            maxFullReads: maxFull,
          })
        ) {
          this.host.dedupeHitCount++;
          this.host.noteToolForReadThrash(tool);
          this.host.toolCallLog.push({
            tool,
            target,
            detail: "read_limit",
            index: meta.index,
            exit_code: 0,
          });
          callbacks?.onToolComplete?.(toolId, "read_limit", undefined, 0);
          return {
            index: meta.index,
            observation: buildFullRereadSkipObservation(
              target,
              priorFull,
              maxFull,
            ),
            admittedProjectRead: true,
          };
        }
        fileReadCacheHash = await this.host.hashFilePath(action.path);
        // The published witness binds raw bytes, not the cache's text digest.
        readRevisionHash = hashFinalRevisionFile(requireProjectRoot(this.host.options), action.path) ?? undefined;
        // R0-8: hashing is a suspension point; a superseded submission must not
        // append its read result (or advance its caches) for the new task.
        if (!this.host.isSubmissionCurrent(ownerGeneration)) {
          return this.host.settleStaleActionResult(
            tool,
            target,
            meta.index,
            "parent submission superseded before the action settled",
          );
        }
        const fullDecision = decideReadInjection({
          pathKey,
          fileHash: fileReadCacheHash,
          request: { kind: "full" },
          cache: this.host.readCache,
          contextEpoch: this.host.readContextEpoch,
        });
        if (fullDecision.skip && !refreshRecoveryRead) {
          const cached = this.host.readCache.get(fullDecision.cacheKey);
          const secs = cached
            ? Math.round((Date.now() - cached.timestamp) / 1000)
            : 0;
          this.host.dedupeHitCount++;
          this.host.noteToolForReadThrash(tool);
          this.host.toolCallLog.push({
            tool,
            target,
            detail: "cached",
            index: meta.index,
            exit_code: 0,
          });
          callbacks?.onToolComplete?.(toolId, "cached", undefined, 0);
          return {
            index: meta.index,
            observation:
              `### ${tool} ${target}\nexit_code: 0\n\`\`\`\n` +
              `File ${target} unchanged since last identical full read (${secs}s ago). Skipping re-injection.\n\`\`\``,
            admittedProjectRead: true,
          };
        }
      }

      // ── str_replace via governed mutation path (policy/checkpoint/cache) ──
      if (action.type === "str_replace") {
        const classC = resolveClassCGateDecision({
          executionProfile: this.host.executionProfile,
        });
        const gov = await governedStrReplace(
          {
            file_path: action.file_path,
            old_str: action.old_str,
            new_str: action.new_str,
          },
          {
            projectRoot: requireProjectRoot(this.host.options),
            context: toolContext,
            preset: "workspace_write",
            executor: this.host.options.toolExecutorForTesting ?? defaultToolExecutor,
           onDispatchAuthorized: recoveryDispatchAuthorization,
            onBeforeExecutorExecute: () =>
              this.host.persistToolStartedAtExecutorDispatch(action, meta),
            ...(this.host.parity.authoritySession
              ? { authoritySession: this.host.parity.authoritySession }
              : {}),
            ...(this.host.parity.liveAuthority?.taskContract.protected_paths
              ? {
                  protectedPaths:
                    this.host.parity.liveAuthority.taskContract.protected_paths,
                }
              : {}),
            ...(classC === "allow" ? { onAskApproval: async () => true } : {}),
          },
        );

        // R0-7/R0-8: governedStrReplace is a suspension point; a superseded
        // submission must not record a mutation batch from it.
        acceptToolStop(toolContext.runControl, gov);
        if (!this.host.isSubmissionCurrent(ownerGeneration)) {
          return this.host.settleStaleActionResult(
            tool,
            target,
            meta.index,
            "parent submission superseded before the action settled",
          );
        }
        const prevented = settlePreventedChatAction({ host: this.host, control: toolContext.runControl, notStarted: gov.notStarted, tool, target, toolId, meta, callbacks });
        if (prevented) return prevented;
        if (gov.mutationPaths && gov.mutationPaths.length > 0) {
          recordMutationBatch(
            this.host.parity.sessionEvents,
            dispatchTurnId ?? "unknown",
            {
              paths: gov.mutationPaths,
              pre_hash: Object.values(gov.preBatchHash ?? {}).join(","),
              post_hash: Object.values(gov.postBatchHash ?? {}).join(","),
              ...(gov.mutationReceipt
                ? {
                    batch_id: gov.mutationReceipt.batchId,
                    starting_revision: gov.mutationReceipt.startingRevision,
                    ...(gov.mutationReceipt.endingRevision
                      ? { ending_revision: gov.mutationReceipt.endingRevision }
                      : {}),
                    changed_bytes: gov.mutationReceipt.changedBytes,
                    status: gov.mutationReceipt.status,
                    pre_image_hashes: gov.mutationReceipt.preImageHashes,
                    post_image_hashes: gov.mutationReceipt.postImageHashes,
                  }
                : {}),
            },
          );
        }

        const strReplaceEffect = assessMutationEffect({
          tool: "str_replace",
          error: gov.error,
          exitCode: gov.exit_code,
          policyBlocked: gov.policyBlocked,
          mutationPaths: gov.mutationPaths,
          mutationReceipt: gov.mutationReceipt,
          effectTransaction: gov.effectTransaction,
          preDispatchNoEffect: gov.preDispatchNoEffect,
        });
        // Packet D2: outcome feeds per-model format demotion/promotion.
        this.recordEditFormatOutcome(
          "str_replace",
          strReplaceEffect,
          gov.policyBlocked === true,
        );
        if (
          admittedThisAction &&
          proposedEdit &&
          strReplaceEffect.status === "confirmed_no_change" &&
          this.host.isSubmissionCurrent(ownerGeneration)
        ) {
          this.host.workingState = applyWorkingStateEvent(
            this.host.workingState,
            {
              type: "recovery_proven_no_effect",
              fingerprint: proposedEdit.exactFingerprint,
            },
          );
          this.host.persistRecoveryWorkingState();
        }

        if (!gov.policyBlocked && strReplaceEffect.status !== "confirmed_no_change" && strReplaceEffect.status !== "not_applicable") {
          this.host.invalidateRepositoryContext(gov.mutationPaths ?? [gov.absolutePath], "governed string replacement settlement");
        }
        if (gov.exit_code !== 0) {
          // Process failure does not erase an independently proven workspace
          // effect.  Invalidate reads conservatively for every attempted target
          // and project confirmed changes while preserving the failed outcome.
          const effectPaths =
            gov.mutationPaths && gov.mutationPaths.length > 0
              ? gov.mutationPaths
              : [gov.absolutePath];
          for (const effectPath of effectPaths) {
            const effectKey = this.host.readCacheKey(effectPath);
            invalidateReadCacheForPath(this.host.readCache, effectKey);
            this.host.fullReadCounts.delete(effectKey);
          }
          if (strReplaceEffect.status === "indeterminate") {
            invalidateVerifierLedger(
              this.host as never,
              strReplaceEffect.reason,
            );
          }
          if (strReplaceEffect.status === "confirmed_change") {
            const edit = actualRecoveryEdit(
              action,
              requireProjectRoot(this.host.options),
            );
            this.host.workingState = applyWorkingStateEvent(
              this.host.workingState,
              {
                type: "mutation",
                path: gov.absolutePath,
                fingerprint:
                  edit?.exactFingerprint ??
                  operationFingerprint(chatActionToolName(action), action),
                ...(edit ? { canonicalFingerprint: edit.editFingerprint } : {}),
              },
            );
            noteChatWorkspaceMutation(this.host as never);
            callbacks?.onFileChanged?.(
              gov.absolutePath,
              countFragmentLines(action.new_str),
              countFragmentLines(action.old_str),
            );
            appendPatchRecovery(
              this.host.patchRecoveryPath ?? "",
              "str_replace",
              action.file_path,
              `old=${action.old_str.slice(0, 200)}\nnew=${action.new_str.slice(0, 200)}`,
            );
          }
          // C2: bounded reflection — the failed-edit diagnostics above already
          // flow back to the model; count the round and cap retries per file
          // per turn. A policy block is a gate decision, not an anchor
          // failure, so it does not consume a reflection round.
          let strReplaceReflectionObs = gov.observation;
          let strReplaceReflectionStop: boolean | undefined;
          if (!gov.policyBlocked) {
            const decision = this.editReflection.recordFailure(
              ownerGeneration,
              gov.absolutePath,
            );
            if (decision.capped) {
              strReplaceReflectionObs = formatEditReflectionCapSurface(
                target,
                gov.observation,
              );
              strReplaceReflectionStop = true;
              this.host.policyEventLog.record({
                at_turn: this.host._turnIndex,
                kind: "edit_reflection_cap",
                detail:
                  `rounds=${decision.round} file=${target} ` +
                  `error=${(gov.error ?? "str_replace failed").slice(0, 120)}`,
                tool,
              });
            } else {
              strReplaceReflectionObs += `\n\n${formatEditReflectionNote(decision)}`;
            }
          }
          this.host.toolCallLog.push({
            tool,
            target,
            detail: strReplaceReflectionStop
              ? EDIT_REFLECTION_CAP_MARKER
              : "error",
            error: gov.error ?? "str_replace failed",
            index: meta.index,
            exit_code: gov.exit_code,
            effect_status: strReplaceEffect.status,
            ...(gov.preDispatchNoEffect === true ? { preDispatchNoEffect: true as const } : {}),
            ...(gov.mutationPaths
              ? { mutation_paths: [...gov.mutationPaths] }
              : {}),
          });
          callbacks?.onToolComplete?.(
            toolId,
            strReplaceReflectionStop
              ? EDIT_REFLECTION_CAP_MARKER
              : gov.policyBlocked
                ? "blocked"
                : "error",
            gov.error ?? (gov.policyBlocked ? "blocked" : "error"),
            gov.exit_code,
          );
          return {
            index: meta.index,
            observation: strReplaceReflectionObs,
            ...(strReplaceReflectionStop ? { stop: true as const } : {}),
          };
        }
        // C2: a successful edit clears the file's reflection counter.
        if (gov.exit_code === 0) {
          this.editReflection.recordSuccess(ownerGeneration, gov.absolutePath);
        }
        if (strReplaceEffect.status !== "confirmed_change") {
          invalidateReadCacheForPath(
            this.host.readCache,
            this.host.readCacheKey(gov.absolutePath),
          );
          this.host.fullReadCounts.delete(
            this.host.readCacheKey(gov.absolutePath),
          );
          if (strReplaceEffect.status === "indeterminate") {
            invalidateVerifierLedger(
              this.host as never,
              strReplaceEffect.reason,
            );
          }
          this.host.toolCallLog.push({
            tool,
            target,
            detail: `effect: ${strReplaceEffect.status}`,
            index: meta.index,
            exit_code: 0,
            effect_status: strReplaceEffect.status,
            ...(gov.preDispatchNoEffect === true ? { preDispatchNoEffect: true as const } : {}),
          });
          callbacks?.onToolComplete?.(
            toolId,
            `effect: ${strReplaceEffect.status}`,
            undefined,
            0,
          );
          return {
            index: meta.index,
            observation: `${gov.observation}\n\nEffect: ${strReplaceEffect.status} (${strReplaceEffect.reason}).`,
          };
        }
        invalidateReadCacheForPath(
          this.host.readCache,
          this.host.readCacheKey(gov.absolutePath),
        );
        this.host.fullReadCounts.delete(
          this.host.readCacheKey(gov.absolutePath),
        );
        const edit = actualRecoveryEdit(action, requireProjectRoot(this.host.options));
        this.host.workingState = applyWorkingStateEvent(
          this.host.workingState,
          {
            type: "mutation",
            path: gov.absolutePath,
            confirmedCandidate: recovery.confirmedCandidate([gov.mutationReceipt]),
            fingerprint:
              edit?.exactFingerprint ??
              operationFingerprint(chatActionToolName(action), action),
            ...(edit ? { canonicalFingerprint: edit.editFingerprint } : {}),
          },
        );
        noteChatWorkspaceMutation(this.host as never);
        const lineNumber = gov.lineNumber ?? 0;
        this.host.toolCallLog.push({
          tool,
          target,
          detail: `line ${lineNumber}`,
          index: meta.index,
          exit_code: 0,
          effect_status: strReplaceEffect.status,
          ...(gov.preDispatchNoEffect === true ? { preDispatchNoEffect: true as const } : {}),
          ...(gov.mutationPaths && gov.mutationPaths.length > 0
            ? { mutation_paths: [...gov.mutationPaths] }
            : {}),
        });
        callbacks?.onToolComplete?.(toolId, `line ${lineNumber}`, undefined, 0);
        callbacks.onFileChanged?.(
          gov.absolutePath,
          countFragmentLines(action.new_str),
          countFragmentLines(action.old_str),
        );
        let strObs = gov.observation;
        const tamperWarning = this.host.checkVerifierTamper(gov.absolutePath);
        if (tamperWarning)
          strObs += `\n\n### verifier_integrity\n${tamperWarning}`;
        appendPatchRecovery(
          this.host.patchRecoveryPath ?? "",
          "str_replace",
          action.file_path,
          `old=${action.old_str.slice(0, 200)}\nnew=${action.new_str.slice(0, 200)}`,
        );
        return { index: meta.index, observation: strObs };
      }

      // ── apply_patch via governed mutation path (transactional hunk applier).
      // Hunks are applied in memory first; any failed hunk means nothing is
      // written. Each target file's new content is dispatched through the same
      // write_file policy gate as str_replace. Extracted to
      // codingLoop/applyPatchExecutor.ts to respect the file-size ratchet.
      // Deliberately NOT a narrowing `action.type ===` comparison: a
      // type-exhaustive branch here would exclude "apply_patch" from `action`
      // for the remainder of this method and break downstream narrowing.
      const applyPatchAction = action as ChatToolAction | undefined;
      const isApplyPatch =
        applyPatchAction !== undefined &&
        (applyPatchAction as { type: string }).type === "apply_patch";
      if (isApplyPatch) {
        return await executeGovernedApplyPatchAction({
          host: this.host,
          action: action as Extract<ChatToolAction, { type: "apply_patch" }>,
          patchText: (action as Extract<ChatToolAction, { type: "apply_patch" }>).patch,
          toolContext,
          tool,
          target,
          toolId,
          meta,
          ownerGeneration,
          dispatchTurnId,
          recoveredAuthorization,
          ...(admittedThisAction || conditional ? { recoveryDispatchAuthorization } : {}),
          confirmedCandidate: recovery.confirmedCandidate,
          admittedThisAction,
          proposedEdit,
          callbacks,
          editReflection: this.editReflection,
        });
      }

      // ── B1: read_range — read specific lines ────────────────────────
      if (action.type === 'read_artifact') {
        return executeReadArtifactAction({ host: this.host, action, access: artifactAccess,
          callbacks, meta, toolId, ownerGeneration, ...(toolContext.signal ? { signal: toolContext.signal } : {}) });
      }
      if (action.type === "read_range") {
        // Extracted to codingLoop/readRangeExecutor.ts to respect the
        // file-size ratchet (same pattern as the background-shell handlers).
        return await executeReadRangeAction({
          host: this.host,
          action,
          tool,
          target,
          toolId,
          meta,
          ownerGeneration,
          callbacks,
          ...(toolContext.signal ? { signal: toolContext.signal } : {}),
        });
      }

      // ── B1: todo_write — merge-patch task list ─────────────────────
      if (action.type === "todo_write") {
        return executeTodoWriteAction({
          host: this.host,
          action,
          tool,
          target,
          toolId,
          meta,
          callbacks,
        });
      }

      // Background shell — handlers in chatBackgroundShell.ts (size ratchet)
      if (action.type === "await_command") {
        return await executeChatAwaitCommandAction(action, {
          host: this.host,
          projectRoot: requireProjectRoot(this.host.options),
          tool,
          target,
          toolId,
          index: meta.index,
          ownerGeneration,
          meta,
          callbacks,
          artifactAccess,
        });
      }

      // Capability check: reject recursive shell enumeration if shell.recursive_enumeration is DEGRADED/UNAVAILABLE
      if ("command" in action && typeof action.command === "string") {
        const classification = classifyShellCapability(
          action.type,
          action.command,
        );
        if (classification.isRecursiveEnum) {
          const capState = this.host.progressController.getCapabilityState(
            "shell.recursive_enumeration",
          );
          if (capState === "DEGRADED" || capState === "UNAVAILABLE") {
            // One bounded probe per capability × task × trusted environment: a
            // success restores availability, a failure stays consumed.
            const probeAdmitted = this.host.progressController.admitCapabilityRecoveryProbe({
              capability: "shell.recursive_enumeration",
              ...bindCapabilityRecoveryScope(this.host),
            });
            if (!probeAdmitted) {
              const observation = `### ${tool} ${target}\nexit_code: 1\n\`\`\`\n[BABEL ADVISORY] Recursive shell command suppressed: shell.recursive_enumeration is DEGRADED due to repeated failures. Use the list_dir / directory_list tool instead for reliable filesystem inspection.\n\`\`\``;
              this.host.toolCallLog.push({
                tool,
                target,
                detail: "degraded_suppressed",
                index: meta.index,
                exit_code: 1,
                error: "capability_degraded",
                preDispatchNoEffect: true,
              });
              callbacks?.onToolComplete?.(
                toolId,
                "degraded_suppressed",
                "capability_degraded",
                1,
              );
              return { index: meta.index, observation };
            }
          }
        }
      }

      // Platform fail-fast: never re-exec a command that hard-crashed (A06 thrash).
      if (
        (action.type === "run_command" || action.type === "test_run") &&
        target &&
        this.host.platformUnusableVerifiers.has(target)
      ) {
        const prior =
          this.host.verifierReceiptCache.get(target)?.receipt.exit_code ??
          3221225794;
        return logPlatformUnusableResult({
          toolCallLog: this.host.toolCallLog,
          tool,
          target,
          exitCode: prior,
          meta,
          toolId,
          callbacks,
        });
      }

      // R8: Verifier run dedup — if the same verifier command was already run
      // in this directory and environment, and the workspace bytes its receipt
      // bound are provably unchanged, return the cached receipt instead of
      // re-executing. Write count alone is not sufficient: some shell actions
      // mark receipts stale without bumping it. Fatal Windows exits are not
      // soft-cached: mark unusable and fail-fast.
      if (
        (action.type === "run_command" || action.type === "test_run") &&
        target
      ) {
        const cacheIdentity = resolveVerifierCacheIdentity({
          projectRoot: requireProjectRoot(this.host.options),
          command: target,
          ...(action.cwd !== undefined ? { cwd: action.cwd } : {}),
        });
        const cachedVerifier = this.host.verifierReceiptCache.get(cacheIdentity.key);
        if (
          cachedVerifier && !cachedVerifier.receipt.host_check && !(failedReplay && (recoveryGate?.failureSignature === 'unbound-red-verifier' || driftedCandidate || !recoveryGate?.binding)) &&
          cachedVerifier.cwd === cacheIdentity.cwd &&
          cachedVerifier.envKey === cacheIdentity.envKey &&
          cachedVerifier.writeCountAtCache === this.host.writeCount &&
          shouldReuseCachedVerifierReceipt(
            requireProjectRoot(this.host.options),
            cachedVerifier.receipt,
          )
        ) {
          if (isFatalWindowsProcessExit(cachedVerifier.receipt.exit_code)) {
            this.host.platformUnusableVerifiers.add(target);
            return logPlatformUnusableResult({
              toolCallLog: this.host.toolCallLog,
              tool,
              target,
              exitCode: cachedVerifier.receipt.exit_code,
              meta,
              toolId,
              callbacks,
            });
          }
          this.host.dedupeHitCount++;
          this.host.toolCallLog.push({
            tool,
            target,
            detail: `cached receipt (exit ${cachedVerifier.receipt.exit_code})`,
            verifierReceiptReused: true,
            index: meta.index,
            exit_code: cachedVerifier.receipt.exit_code,
            stdout: cachedVerifier.receipt.summary,
            // Cache reuse executes no process and changes no workspace bytes.
            effect_status: 'confirmed_no_change',
          });
          callbacks?.onToolComplete?.(
            toolId,
            `cached (exit ${cachedVerifier.receipt.exit_code})`,
            cachedVerifier.receipt.exit_code === 0
              ? undefined
              : "verifier failed",
            cachedVerifier.receipt.exit_code,
          );
          return {
            index: meta.index,
            observation:
              `### ${tool} ${target}\nexit_code: ${cachedVerifier.receipt.exit_code}\n\`\`\`\n` +
              `Verifier result unchanged — command, directory, environment and bound workspace bytes are identical since the last run.\n` +
              `${cachedVerifier.receipt.summary}\n\`\`\``,
          };
        }
      }

      if (action.type === "run_command" || action.type === "test_run") {
        if (frozenVerifierDispatch?.proofInspection.candidate !== null) {
          this.unboundVerifierAttempts.delete(frozenVerifierDispatch!.identity.key)
        } else if (isAuthoritativeVerifierCommand(target)) {
          const previous = this.unboundVerifierAttempts.get(frozenVerifierDispatch.identity.key)
          if (previous?.reason === frozenVerifierDispatch.proofInspection.reason) {
            const detail = describeChatVerifierBindingFailure(previous.reason)
            this.host.toolCallLog.push({ tool, target, detail, error: 'env_blocked',
              index: meta.index, exit_code: 1, preDispatchNoEffect: true,
              processExecuted: false, processCompleted: false })
            callbacks.onToolComplete?.(toolId, detail, 'env_blocked', 1)
            return { index: meta.index, observation: `### verifier_binding_unavailable\n${detail}\nThe earlier process completed with exit code ${previous.exitCode}; its output remains an observed result without an accepted verification receipt. No repeated process started.` }
          }
        }
        const isolationFlags = this.host.isolationBrokerFlags();
        if (shellBlockedByIsolation(isolationFlags)) {
          const probeScope = bindIsolationPrerequisiteScope(this.host);
          const prerequisiteAdmitted =
            this.host.progressController.admitPrerequisiteDenialProbe(probeScope);
          if (!prerequisiteAdmitted) {
            const observation =
              `### ${tool} ${target}\nexit_code: 1\n\`\`\`\n` +
              `[BABEL ADVISORY] Shell prerequisite unchanged: isolation is still unavailable with host fallback forbidden. ` +
              `This attempt was suppressed at the execution boundary without re-running policy. ` +
              `Revise isolation prerequisites before retrying shell execution.\n\`\`\``;
            this.host.toolCallLog.push({
              tool,
              target,
              detail: "prerequisite_suppressed",
              index: meta.index,
              exit_code: 1,
              error: "prerequisite_suppressed",
              preDispatchNoEffect: true,
            });
            callbacks?.onToolComplete?.(
              toolId,
              "prerequisite_suppressed",
              "prerequisite_suppressed",
              1,
            );
            return { index: meta.index, observation };
          }
        }
      }

      // Standard tool execution via policy gate
      const mappedAction = mapChatActionToAgentAction(action);
      const agentAction = createsVerificationAsset && mappedAction.type === 'write_file'
        ? { ...mappedAction, createOnly: true as const } : mappedAction;
      const authoritySession = this.host.parity.authoritySession;
      const classC = resolveClassCGateDecision({
        executionProfile: this.host.executionProfile,
      });
      const background = action.type === 'run_command' && action.background === true
        ? createChatBackgroundExecutor(action, {
            host: this.host, projectRoot: requireProjectRoot(this.host.options),
            tool, target, toolId, index: meta.index, ownerGeneration, meta, callbacks,
          })
        : null;
      const effectRoot = frozenVerifierDispatch?.owner?.workspaceRoot;
      if (foregroundEffect && (foregroundEffect.cwd !== effectRoot ||
          foregroundEffect.cwd !== frozenVerifierDispatch?.identity.cwd)) {
        const detail = 'foreground_directory_mismatch';
        this.host.toolCallLog.push({ tool, target, detail, error: 'blocked', index: meta.index, exit_code: 1, preDispatchNoEffect: true });
        callbacks.onToolComplete?.(toolId, detail, 'blocked', 1);
        return { index: meta.index, observation: 'The physical project directory no longer matches this request. No process started.' };
      }
      const requestedEffect = !this.host.options.toolExecutorForTesting ? foregroundEffect : undefined;
      const foregroundOwnerCurrent = () => !requestedEffect ||
        this.host.getForegroundBinding(requestedEffect.command)?.commitment === requestedEffect;
      if (requestedEffect && action.type === 'test_run') {
        const detail = 'required_foreground_run_command';
        this.host.toolCallLog.push({ tool, target, detail, error: 'blocked', index: meta.index, exit_code: 1, preDispatchNoEffect: true });
        callbacks.onToolComplete?.(toolId, detail, 'blocked', 1);
        return { index: meta.index, observation: 'Use run_command for the required foreground effect so its execution and effects can be recorded. No process started.' };
      }
      const foregroundAlreadyStarted = () => requestedEffect && taskContract &&
        foregroundStarted(this.host.parity.sessionEvents, taskContract.task_id, requestedEffect.criterionId);
      if (foregroundAlreadyStarted()) {
        const detail = 'required_foreground_already_started';
        this.host.toolCallLog.push({ tool, target, detail, error: 'blocked', index: meta.index, exit_code: 1, preDispatchNoEffect: true });
        callbacks.onToolComplete?.(toolId, detail, 'blocked', 1);
        return { index: meta.index, observation: 'The required foreground operation already crossed dispatch for this task. No duplicate process started; use its settled evidence or request reconciliation.' };
      }
      let preparedEffect: ReturnType<typeof prepareForegroundEffect>;
      const foregroundFence = requestedEffect?.outputPath ? this.host.captureForegroundEffectFence() : undefined;
      if (foregroundEffect?.outputPath && !foregroundFence && !this.host.options.toolExecutorForTesting) {
        const detail = 'foreground_output_owner_unavailable';
        this.host.toolCallLog.push({ tool, target, detail, error: 'blocked', index: meta.index, exit_code: 1, preDispatchNoEffect: true });
        callbacks.onToolComplete?.(toolId, detail, 'blocked', 1);
        return { index: meta.index, observation: 'The declared file output needs a current execution owner. No process started; restore the task session before running it.' };
      }
      const executeGovernedAction = () => executeActionWithPolicy(
        agentAction,
        // Task/profile scope only narrows capability; executor authority,
        // isolation, network and approval decisions still govern dispatch.
        this.host.executionProfile === "plan" ||
          process.env["BABEL_READ_ONLY"] === "true" ||
          getScopedExecutionProfile(process.env["BABEL_EXECUTION_PROFILE"]) === "read_only_audit"
          ? "read_only"
          : "workspace_write",
        toolContext,
        {
          ...(background ? { backgroundNotStarted: background.confirmedNotStarted } : {}),
          executor: background?.executor ?? this.host.options.toolExecutorForTesting ?? chatReadToolExecutor,
          mode:
            this.host.executionProfile === "plan"
              ? "plan"
              : this.host.executionProfile === "deep"
                ? "deep"
                : "chat",
           completedIdempotencyKeys:
             this.host.getLiveSession().tools.completed_idempotency_keys,
           idempotencyKey: toolCallId,
          ...(this.host.parity.liveAuthority?.taskContract.contract_id
            ? {
                taskId: this.host.parity.liveAuthority.taskContract.contract_id,
              }
            : {}),
          ...(this.host.parity.liveAuthority?.taskContract.protected_paths
            ? {
                protectedPaths:
                  this.host.parity.liveAuthority.taskContract.protected_paths,
              }
            : {}),
           ...(authoritySession ? { authoritySession } : {}),
           ...(taskContract && dispatchTurnId && acceptedOperation !== undefined &&
               acceptedOperation !== 'READ_ONLY' && !checks ? { localCodeTask: {
             taskId: taskContract.contract_id,
             root: projectRoot,
             isCurrent: () => this.host.isSubmissionCurrent(ownerGeneration) &&
               this.host.parity.turnId === dispatchTurnId &&
               this.host.parity.liveAuthority?.taskContract.contract_id === taskContract.contract_id &&
               this.host.parity.liveAuthority?.taskContract.contract_hash === taskContractHash,
           } } : {}),
           onDispatchAuthorized: () => {
             if (!foregroundOwnerCurrent()) return { allowed: false, message: 'The foreground attempt is no longer current. No process started.' };
             return foregroundAlreadyStarted()
               ? { allowed: false, message: 'The required foreground operation already crossed dispatch for this task.' }
               : recoveryDispatchAuthorization();
           },
             ...(requestedEffect ? { requestedForegroundEffect: true as const } : {}),
             ...(requestedEffect ? { taskAuthoredForegroundExecution: { argv: requestedEffect.argv } as const } : {}),
             ...(acceptedOperation === 'READ_ONLY' && requestedEffect && isReadOnlyForegroundQuery(requestedEffect.argv)
               ? { readonlyRuntimeQuery: true as const } : {}),
             ...(requestedEffect?.outputPath && effectRoot && foregroundFence ? { foregroundOutput: {
               path: requestedEffect.outputPath,
               canStage: () => foregroundFence(() =>
                 this.host.isSubmissionCurrent(ownerGeneration) && !toolContext.runControl?.stop() &&
                   canPublishForegroundOutput(effectRoot, preparedEffect)) === true,
               release: launch => foregroundFence(() =>
                 this.host.isSubmissionCurrent(ownerGeneration) && !toolContext.runControl?.stop() &&
                   canPublishForegroundOutput(effectRoot, preparedEffect) ? launch() : undefined),
               publish: write => foregroundFence(() =>
                 this.host.isSubmissionCurrent(ownerGeneration) && !toolContext.runControl?.stop() &&
                   canPublishForegroundOutput(effectRoot, preparedEffect) ? write() : undefined),
               settle: record => foregroundFence(record),
            } } : {}),
           onBeforeExecutorExecute: () => {
             if (!foregroundOwnerCurrent()) throw new Error('The foreground attempt is no longer current. No process started.');
             if (requestedEffect) refreshDryRunState();
             const foreground = isInvocationLive() ? requestedEffect : undefined;
             if (foreground && effectRoot) preparedEffect = prepareForegroundEffect(effectRoot, foreground);
             this.host.persistToolStartedAtExecutorDispatch(action, meta, foreground?.criterionId);
           },
           ...(taskContract && dispatchTurnId && effectRoot && frozenVerifierDispatch?.foreground &&
               frozenVerifierDispatch.identity.cwd === effectRoot && !this.host.options.toolExecutorForTesting &&
               taskContract.verifier_requirements.some(command => commandsMatchForExecutableBinding(command, target))
              ? { hasRecoveredMutationWitness: () => recoverCurrentTaskMutationPaths({
                  log: this.host.parity.sessionEvents, runDir: ownerRunDir,
                  projectRoot: effectRoot, turnId: dispatchTurnId, contract: taskContract,
                  ...(this.host.parity.liveAuthority?.taskModeHistory?.schema_version === 2
                    ? { history: this.host.parity.liveAuthority.taskModeHistory } : {}),
                }).length > 0 }
             : {}),
          // Privileged ops: lease/PDP decides. Benchmark pair is the only
          // remaining auto-approve exception. TTY is not authority.
          ...this.host.isolationBrokerFlags(),
          ...(classC === "allow" ? { onAskApproval: async () => true } : {}),
        },
      );
      const pendingResult = createsVerificationAsset && action.type === 'write_file' && verificationAssets
        ? verificationAssets.execute(action.path, action.content, ownerRunDir, executeGovernedAction)
        : executeGovernedAction();
      if (background) {
        const queued = await background.waitForQueue(pendingResult);
        if (queued) return queued;
      }
      const result: PolicyGatedExecutionResult = await pendingResult;
      const control = toolContext.runControl;
      acceptToolStop(control, result);

      // R0-7/R0-8: the governed action was a suspension point; a superseded
      // submission must not record a mutation batch or write the current
      // task's tool log from it.
      if (!this.host.isSubmissionCurrent(ownerGeneration)) {
        return this.host.settleStaleActionResult(
          tool,
          target,
          meta.index,
          "parent submission superseded before the action settled",
        );
      }

      const prevented = settlePreventedChatAction({ host: this.host, control, notStarted: result.notStarted, tool, target, toolId, meta, callbacks });
      if (prevented) return prevented;
      if (createsVerificationAsset && action.type === 'write_file' && verificationAssets) {
        verificationAssets.record(action.path, action.content, result.results,
          !result.policyBlocked && result.mutationReceipt?.status === 'committed');
      }
      if (result.mutationPaths && result.mutationPaths.length > 0) {
        recordMutationBatch(
          this.host.parity.sessionEvents,
          dispatchTurnId ?? "unknown",
          {
            paths: result.mutationPaths,
            pre_hash: Object.values(result.preBatchHash ?? {}).join(","),
            post_hash: Object.values(result.postBatchHash ?? {}).join(","),
            ...(result.mutationReceipt
              ? {
                  batch_id: result.mutationReceipt.batchId,
                  starting_revision: result.mutationReceipt.startingRevision,
                  ...(result.mutationReceipt.endingRevision
                    ? { ending_revision: result.mutationReceipt.endingRevision }
                    : {}),
                  changed_bytes: result.mutationReceipt.changedBytes,
                  status: result.mutationReceipt.status,
                  pre_image_hashes: result.mutationReceipt.preImageHashes,
                  post_image_hashes: result.mutationReceipt.postImageHashes,
                }
              : {}),
          },
        );
      }

      const obsParts: string[] = [];
      let readProjection: ReturnType<typeof projectFileRead> | undefined;
      for (const r of result.results) {
        if (action.type === "read_file") {
          if (r.exit_code === 0) {
            readProjection = projectFileRead(target, r, this.host.options.task);
            obsParts.push(readProjection.observation);
          } else {
            obsParts.push(
              formatReadFailureObservation({
                tool: "read_file",
                target,
                exitCode: r.exit_code,
                stdout: r.stdout,
                stderr: r.stderr,
                toolCallId: String(toolId),
                spillDir: this.host.engineRunDir,
              }),
            );
          }
        } else {
          obsParts.push(
            formatRegisteredToolObservation(action, r, artifactAccess, String(meta.idempotencyKey ?? toolId)),
          );
        }
      }

      const lastResult = result.results[result.results.length - 1];
      observedToolExecution = lastResult !== undefined && lastResult.simulated !== true &&
        !result.policyBlocked && !result.notStarted && result.preDispatchNoEffect !== true;
      const deliveredRead = observedToolExecution && readProjection &&
        result.results.every(entry => entry.exit_code === 0 && !entry.denial && !entry.simulated)
        ? readProjection : undefined;
      if (lastResult) {
        if (
          lastResult.exit_code !== 0 ||
          (lastResult.stdout.trim() === "" && lastResult.stderr.trim() !== "")
        ) {
          const rec = this.host.progressController.recordFailure({
            tool: action.type,
            commandSnippet:
              "command" in action && typeof action.command === "string"
                ? action.command
                : undefined,
            exitCode: lastResult.exit_code,
            emptyStdout: lastResult.stdout.trim() === "",
            stderr: lastResult.stderr,
            policyBlocked: result.policyBlocked === true,
            // Trusted capability evidence comes only from the executor's typed
            // host-origin launch failure — never from child stderr, which a
            // failed command could forge.
            capabilityFailure: lastResult.launch_failure !== undefined,
          });
          if (rec.notice) {
            obsParts.push(`\n[BABEL ADVISORY] ${rec.notice}`);
          }
        } else if (lastResult.exit_code === 0) {
          this.host.progressController.recordSuccess("tool." + action.type);
          const cmd =
            "command" in action && typeof action.command === "string"
              ? action.command
              : undefined;
          const classification = classifyShellCapability(action.type, cmd);
          if (classification.isRecursiveEnum) {
            this.host.progressController.recordSuccess(
              "shell.recursive_enumeration",
            );
          }
        }
      }

      const directMutationAction =
        action.type === "write_file" || action.type === "apply_patch";
      const mutationEffect = assessMutationEffect({
        tool,
        error: lastResult && lastResult.exit_code !== 0 ? lastResult.stderr : undefined,
        exitCode: lastResult?.exit_code,
        policyBlocked: result.policyBlocked,
        mutationPaths: result.mutationPaths,
        mutationReceipt: result.mutationReceipt,
        effectTransaction: result.effectTransaction,
        preDispatchNoEffect: result.preDispatchNoEffect,
      });
      // Packet D2: outcome feeds per-model format demotion/promotion.
      if (directMutationAction) {
        this.recordEditFormatOutcome(
          action.type as EditFormatId,
          mutationEffect,
          result.policyBlocked === true,
        );
      }
      const detail = lastResult
        ? lastResult.exit_code === 0
          ? formatResultDetail(action, lastResult, mutationEffect)
          : `exit ${lastResult.exit_code}`
        : "done";

      const toolError = result.policyBlocked
        ? "blocked"
        : lastResult && lastResult.exit_code !== 0
          ? lastResult.stderr || detail
          : undefined;
      if (
        admittedThisAction &&
        proposedEdit &&
        directMutationAction &&
        mutationEffect.status === "confirmed_no_change" &&
        this.host.isSubmissionCurrent(ownerGeneration)
      ) {
        this.host.workingState = applyWorkingStateEvent(
          this.host.workingState,
          {
            type: "recovery_proven_no_effect",
            fingerprint: proposedEdit.exactFingerprint,
          },
        );
        this.host.persistRecoveryWorkingState();
      }
      const confirmedDirectMutation =
        directMutationAction && mutationEffect.status === "confirmed_change";

      // A direct mutation may have reached the executor without a confirmed
      // committed receipt (including a failed/partial effect). Refresh reads
      // conservatively, but do not count or project it as a confirmed write.
      if (directMutationAction && !result.policyBlocked && lastResult) {
        const possiblePaths =
          result.mutationPaths && result.mutationPaths.length > 0
            ? result.mutationPaths
            : [
                action.type === "write_file"
                  ? action.path
                  : primaryPatchPath(action.patch),
              ];
        invalidateChatPathReads(this.host, possiblePaths);
        if (mutationEffect.status !== "confirmed_no_change") {
          this.host.invalidateRepositoryContext(possiblePaths, "direct parent mutation settlement");
        }
        if (
          !confirmedDirectMutation &&
          mutationEffect.status !== "confirmed_no_change"
        ) {
          // A committed receipt that proves an identical post-state (byte-equal
          // pre/post image hashes, e.g. a model rewriting a file with its
          // current content) leaves the workspace revision exactly where the
          // verifier receipt bound it, so that receipt is factually current
          // and must stay authoritative. Only a real change or an
          // indeterminate effect invalidates verifier evidence.
          invalidateVerifierLedger(
            this.host as never,
            "direct mutation effect not confirmed",
          );
        }
      }

      // Keep apply_patch's user-facing projection tied to the executor's
      // actual path instead of the patch-text target summary.
      const projectedTarget =
        action.type === "apply_patch" && result.mutationPaths?.[0]
          ? result.mutationPaths[0]
          : target;
      const settledForegroundEffect = preparedEffect && requestedEffect && effectRoot && taskContract
        ? settleForegroundEffect({ root: effectRoot, command: target, contract: taskContract,
            effect: requestedEffect, prepared: preparedEffect, result, toolCallId }) : undefined;

      if (preparedEffect && !settledForegroundEffect && observedToolExecution &&
          lastResult?.process_started === true && lastResult.process_termination === 'exited' && lastResult.exit_code === 0 &&
          [result.effectTransaction?.pre_revision, result.effectTransaction?.post_revision]
            .some(revision => revision && 'snapshotComplete' in revision && revision.snapshotComplete === false)) {
        obsParts.push('The command exited 0, but Babel could not read the full workspace revision. Current proof was not recorded. Review the existing output before considering another run.');
      }

      let executionDenial: string | undefined;
      if (result.policyDecision === 'deny' && result.policyBlocked && result.preDispatchNoEffect === true &&
          result.reasonCode === 'DENY_MISSING_AUTHORITY' && (action.type === 'run_command' || action.type === 'test_run')) {
        const request = actionRequestFromAction(agentAction);
        const authority = authoritySession?.lease === null ? 'no_lease'
          : authoritySession?.lease && request && !authoritySession.lease.allowedCapabilities.includes(request.capability)
            ? 'missing_capability'
            : 'unresolved';
        obsParts.push(`[BABEL POLICY] DENY_MISSING_AUTHORITY (${authority}): no process was dispatched and no approval applied.`);
        const requiredExecution = taskContract?.frozen &&
          (foregroundEffect || (acceptedOperation !== undefined && acceptedOperation !== 'READ_ONLY'))
          ? requiredLocalExecutionScope(taskContract.provenance.records, action, requireProjectRoot(this.host.options))
          : null;
        if (requiredExecution) {
          // Additive amendments retain older provenance, but may add independent work.
          const scope = turnRuntime?.amendments?.length ? 'mixed'
            : requiredExecution === 'mixed' && foregroundEffect && taskContract &&
              hasSettledLocalJobSetup({ contract: taskContract, effect: foregroundEffect, root: projectRoot, log: toolCallLog })
              ? 'standalone' : requiredExecution;
          executionDenial = requiredLocalExecutionDenialMarker(scope, authority);
          obsParts.push('[BABEL ADVISORY] This denied command is required. Continue independent work; a substitute artifact does not establish that the command ran.');
        }
      }

      const verifierSemanticSignature = frozenVerifierDispatch?.owner && frozenVerifierDispatch.candidate &&
        !result.policyBlocked && !result.notStarted && lastResult?.process_started === true && lastResult.simulated !== true && lastResult.launch_failure === undefined
        && isAuthoritativeVerifierCommand(target)
        ? verifierSemanticProgress({ command: target, exitCode: lastResult.exit_code, stdout: lastResult.stdout, stderr: lastResult.stderr,
          executionContextKey: failedVerifierContextKey(target, frozenVerifierDispatch.owner, frozenVerifierDispatch.identity.cwd, frozenVerifierDispatch.identity.envKey),
          candidateRevision: frozenVerifierDispatch.candidate.workspaceRevision }) : undefined;
      // Log tool call for structured result metadata
      this.host.toolCallLog.push({
        tool,
        ...(result.preDispatchNoEffect === true ? { preDispatchNoEffect: true as const } : {}),
        target: projectedTarget,
        ...(frozenVerifierDispatch ? { working_directory: frozenVerifierDispatch.identity.cwd } :
          (action.type === 'run_command' || action.type === 'test_run') ? { working_directory: action.cwd ?? '.' } : {}),
        ...((action.type === 'run_command' || action.type === 'test_run') ? {
          ...(lastResult?.process_started && lastResult.launch_failure && !lastResult.simulated &&
              !result.policyBlocked && !result.notStarted ? { processUnsettled: true as const } : {}),
          ...(lastResult?.process_termination ? { processTermination: lastResult.process_termination } : {}),
          processExecuted: observedToolExecution && lastResult?.process_started === true && lastResult.launch_failure === undefined,
          processCompleted: observedToolExecution && lastResult?.process_started === true &&
            lastResult.exit_code !== undefined && lastResult.launch_failure === undefined && lastResult.process_termination === 'exited',
        } : {}),
        ...(verifierSemanticSignature ? { verifierSemanticSignature } : {}),
        ...(settledForegroundEffect ? { foregroundEffect: settledForegroundEffect } : {}),
        ...(deliveredRead && lastResult
          ? { readCoverage: deliveredRead.coverage,
            ...(lastResult.workspace_read ? { read_revision_hash: lastResult.workspace_read.digest }
              : readRevisionHash === deliveredRead.digest && deliveredRead.coverage.completeFile
                ? { read_revision_hash: readRevisionHash } : {}) }
          : {}),
        detail: executionDenial ?? detail,
        index: meta.index,
        ...((action.type === 'run_command' || action.type === 'test_run') ? {
          verifierExecuted: !result.policyBlocked && !result.notStarted &&
            lastResult?.process_started === true && lastResult.simulated !== true &&
            lastResult.launch_failure === undefined && isAuthoritativeVerifierCommand(target),
        } : {}),
        ...(lastResult
          ? {
              exit_code: lastResult.exit_code,
              stdout: lastResult.stdout,
              stderr: lastResult.stderr,
              ...(lastResult.simulated === true ? { simulated: true as const } : {}),
            }
          : {}),
        ...(toolError ? { error: toolError } : {}),
        ...(result.mutationPaths && result.mutationPaths.length > 0
          ? { mutation_paths: [...result.mutationPaths] }
          : {}),
        ...(mutationEffect.status !== "not_applicable"
          ? { effect_status: mutationEffect.status }
          : {}),
      });

      if (result.policyBlocked) {
        callbacks?.onToolComplete?.(toolId, "blocked", "blocked", 1);
      } else {
        const hasErr = lastResult && lastResult.exit_code !== 0;
        callbacks?.onToolComplete?.(
          toolId,
          detail,
          hasErr ? lastResult?.stderr || "failed" : undefined,
          lastResult?.exit_code ?? 0,
        );

        if (action.type === "write_file" && confirmedDirectMutation) {
          const diff = renderGitDiff(
            { tool: "file_write", path: action.path, content: action.content },
            toolContext,
          );
          const adds = (diff.match(/^\+[^+]/gm) ?? []).length;
          const dels = (diff.match(/^-[^-]/gm) ?? []).length;
          callbacks.onFileChanged?.(action.path, adds, dels, diff);
          this.host.fullReadCounts.delete(this.host.readCacheKey(action.path));
          const edit = actualRecoveryEdit(
            action,
            requireProjectRoot(this.host.options),
          );
          this.host.workingState = applyWorkingStateEvent(
            this.host.workingState,
            {
              type: "mutation",
              path: action.path,
              confirmedCandidate: lastResult?.exit_code === 0 ? recovery.confirmedCandidate([result.mutationReceipt]) : undefined,
              fingerprint:
                edit?.exactFingerprint ??
                operationFingerprint(chatActionToolName(action), action),
              ...(edit ? { canonicalFingerprint: edit.editFingerprint } : {}),
            },
          );
          noteChatWorkspaceMutation(this.host as never);
          // Crash-safe: persist patch to recovery log
          appendPatchRecovery(
            this.host.patchRecoveryPath ?? "",
            "write_file",
            action.path,
            action.content,
          );
        } else if (action.type === "apply_patch" && confirmedDirectMutation) {
          const { adds, dels } = countPatchStats(action.patch);
          const path = primaryPatchPath(action.patch);
          callbacks.onFileChanged?.(path, adds, dels, action.patch);
          const edit = actualRecoveryEdit(
            action,
            requireProjectRoot(this.host.options),
          );
          this.host.workingState = applyWorkingStateEvent(
            this.host.workingState,
            {
              type: "mutation",
              path,
              fingerprint:
                edit?.exactFingerprint ??
                operationFingerprint(chatActionToolName(action), action),
              ...(edit ? { canonicalFingerprint: edit.editFingerprint } : {}),
            },
          );
          noteChatWorkspaceMutation(this.host as never);
          // Crash-safe: persist patch to recovery log
          appendPatchRecovery(
            this.host.patchRecoveryPath ?? "",
            "apply_patch",
            path,
            action.patch,
          );
        }

        // A shell action that reports confirmed mutation paths is a real write and
        // must account exactly once before verifier receipt capture. A successful
        // shell action without paths is indeterminate and only invalidates prior
        // verifier evidence.
        if (
          (action.type === "run_command" || action.type === "test_run") &&
          lastResult
        ) {
          const confirmedShellMutation =
            mutationEffect.status === "confirmed_change";
          const mutationPaths = result.mutationPaths ?? [];
          if (confirmedShellMutation) {
            this.host.workingState = applyWorkingStateEvent(
              this.host.workingState,
              {
                type: "mutation",
                path: mutationPaths[0] ?? target,
                fingerprint: operationFingerprint(
                  chatActionToolName(action),
                  action,
                ),
              },
            );
            noteChatWorkspaceMutation(this.host as never);
          }

          let verifierCandidateCurrent: boolean | undefined;
          const checkVerifierCandidate = (candidate: string | null): boolean => {
            verifierCandidateCurrent = chatVerifierCandidateCurrent(
              requireProjectRoot(this.host.options),
              candidate,
            );
            return verifierCandidateCurrent;
          };
          const staleSettlement = await settleChatVerifierResult({
            host: this.host, action, result: lastResult, target, tool, meta,
            ownerGeneration, confirmedShellMutation, obsParts,
            ...(frozenVerifierDispatch ? { cacheIdentity: frozenVerifierDispatch.identity,
              verifierOwner: frozenVerifierDispatch.owner, foregroundDispatch: frozenVerifierDispatch.foreground ? frozenVerifierDispatch : undefined,
              canPublish: () => checkVerifierCandidate(frozenVerifierDispatch.proofInspection.candidate),
            } : {}),
          });
          if (staleSettlement) return staleSettlement;
          if (frozenVerifierDispatch && isAuthoritativeVerifierCommand(target) &&
              lastResult.process_started === true && lastResult.process_termination === 'exited' &&
              lastResult.launch_failure === undefined && lastResult.simulated !== true && !lastResult.denial) {
            const inspection = frozenVerifierDispatch.proofInspection;
            const bindingFailure = inspection.reason ??
              ((verifierCandidateCurrent ?? checkVerifierCandidate(inspection.candidate)) ? undefined : 'workspace_changed');
            if (bindingFailure) {
              obsParts.push(`### verifier_binding_unavailable\nThe process completed with exit code ${lastResult.exit_code}. ${describeChatVerifierBindingFailure(bindingFailure)}`)
              // A concurrent change is transient. Only a repeat of the same
              // deterministic host binding failure suppresses another process.
              if (bindingFailure !== 'workspace_changed') {
                this.unboundVerifierAttempts.set(frozenVerifierDispatch.identity.key, { reason: bindingFailure, exitCode: lastResult.exit_code })
              }
            }
          }
          this.conditionalRepair = frozenVerifierDispatch?.foreground
            ? observeConditionalFailure(this.host, ownerGeneration, toolCallId, lastResult.stdout)
            : undefined

          // A command can mutate files and then fail. Prefer the executor's
          // changed-path receipt; without one, invalidate conservatively.
          if (!result.policyBlocked && lastResult.simulated !== true) {
            if (mutationEffect.status !== "confirmed_no_change") {
              this.host.invalidateRepositoryContext(result.mutationPaths ?? [], "shell parent mutation settlement");
            }
            invalidateChatPathReads(this.host, result.mutationPaths ?? []);
          }
        }

        // B2: Update read cache after successful read_file execution
        if (
          action.type === "read_file" &&
          deliveredRead && lastResult &&
          lastResult.output_completeness?.complete !== false &&
          fileReadCacheHash
        ) {
          const pathKey = this.host.readCacheKey(action.path);
          rememberFullReadWindow(
            this.host.readCache,
            pathKey,
            lastResult.workspace_read?.digest ?? fileReadCacheHash,
            lastResult.stdout ?? "",
            this.host.readContextEpoch,
          );
          this.host.fullReadCounts.set(
            pathKey,
            (this.host.fullReadCounts.get(pathKey) ?? 0) + 1,
          );
          this.host.noteToolForReadThrash(tool);
        } else if (
          action.type === "grep" ||
          action.type === "glob" ||
          action.type === "list_dir" ||
          action.type === "semantic_search"
        ) {
          this.host.noteToolForReadThrash(tool);
        }

        // A successful inspection is the discriminating observation required
        // after a red verifier.  This is controller-owned evidence: it clears
        // the recovery gate without treating model prose as proof.
        const inspectionAction =
          action.type === "read_file" ||
          action.type === "grep" ||
          action.type === "glob" ||
          action.type === "list_dir" ||
          action.type === "semantic_search";
        if (
          inspectionAction &&
          observedToolExecution && (action.type !== "read_file" || deliveredRead) &&
          lastResult && !lastResult.denial && lastResult.simulated !== true &&
          lastResult.exit_code === 0 &&
          this.host.isSubmissionCurrent(ownerGeneration)
        ) {
          const evidence = `${action.type}:${target}`;
          const discrimination = isDiscriminatingInspectionEvidence(
            this.host.workingState,
            action,
            recoveryReadTarget === recoveryTargetIdentity(requireProjectRoot(this.host.options), action.type === 'read_file' ? action.path : '') ? recoveryReadTarget : null,
            this.host.workingState.recoveryGate
              ? this.host.currentRecoveryBinding()
              : null,
            deliveredRead?.digest ?? createHash("sha256").update(lastResult.stdout).digest("hex"),
            deliveredRead?.window,
            recoveryReadBindingBefore,
          );
          this.host.workingState = applyWorkingStateEvent(
            this.host.workingState,
            {
              type: "add_evidence",
              evidence,
              discriminating: discrimination.discriminating,
              ...(discrimination.provenance
                ? { provenance: discrimination.provenance }
                : {}),
              ...(action.type === "read_file" ? { file: action.path } : {}),
            },
          );
          if (discrimination.provenance) {
            const reference = formatRecoveryReadReference(this.host.workingState, discrimination.provenance);
            if (reference) obsParts.push(reference);
            this.host.persistRecoveryWorkingState();
          }
          if (discrimination.discriminating) {
            this.host.workingState = recordControllerRecoveryStrategy(
              this.host.workingState,
              {
                target,
                evidence,
              },
            );
            this.host.persistRecoveryWorkingState();
          }
          this.host.finishRecoveryLocalizationInspection({
            tool: action.type,
            rawTarget:
              "path" in action && typeof action.path === "string"
                ? action.path
                : "",
            content: lastResult.stdout,
            succeeded: true,
            ...(action.type === "glob" ? { pattern: action.pattern } : {}),
          });
        }
      }

      // Preserve integrity diagnostics; the model selects checks after a coherent edit batch.
      if (
        (action.type === "write_file" || action.type === "apply_patch") &&
        !result.policyBlocked &&
        lastResult?.exit_code === 0 &&
        confirmedDirectMutation
      ) {
        const editPath =
          action.type === "write_file"
            ? (action as any).path
            : primaryPatchPath((action as any).patch);
        if (editPath) {
          // R9: Check for verifier tampering — warn if a verifier dependency was modified
          const tamperWarning = this.host.checkVerifierTamper(editPath);
          if (tamperWarning) {
            obsParts.push(`### verifier_integrity\n${tamperWarning}`);
          }
        }
      }

      return { index: meta.index, observation: obsParts.join("\n"),
        ...(control?.stop() ? { stopRequest: control.stop()! } : {}),
        ...(action.type === 'read_file' && !result.policyBlocked && result.results.length > 0 &&
          result.results.every(r => r.exit_code === 0 && !r.denial) ? { admittedProjectRead: true as const } : {}),
      };
    } catch (err) {
      const terminationFailed = err instanceof ProcessTerminationError ||
        (err instanceof AggregateError && err.errors.some(error => error instanceof ProcessTerminationError));
      if (terminationFailed) this.host.markPhysicalSettlementUnknown?.();
      // R0-7/R0-8: an action that throws after its submission was superseded
      // must not append a failure row to the current task's tool log.
      if (!this.host.isSubmissionCurrent(ownerGeneration)) {
        return this.host.settleStaleActionResult(
          tool,
          target,
          meta.index,
          "parent submission superseded before the action settled",
        );
      }
      if (terminationFailed) {
        toolContext.runControl?.requestStop({
          owner: toolContext.runControl.owner, kind: 'blocked', source: 'executor',
          reasonCode: 'physical_settlement_unknown',
        });
        // The diagnostic exit below is not a physical exit. Close this call
        // with the same durable unknown outcome as an interrupted session
        // before normal batch settlement can publish a synthetic failure.
        if (dispatchTurnId) paritySettleInterruptedOnResume(
          this.host.parity, ownerRunDir, 'physical_settlement_unknown',
          { turnId: dispatchTurnId, toolCallId, toolName: tool },
        );
      }
      if (err instanceof RunStoppedError && (isMcpChatAction(action) || action.type === 'web_search' || action.type === 'web_fetch')) {
        const prevented = settlePreventedChatAction({ host: this.host, control: toolContext.runControl,
          notStarted: { owner: err.stopRequest.owner, operationId: toolContext.toolCallId ?? tool, kind: 'tool' },
          tool, target, toolId, meta, callbacks });
        if (prevented) return prevented;
      }
      // R0-10: presentation callbacks are an observational side channel. If a
      // callback threw AFTER this action already recorded its execution row,
      // appending a second row would duplicate execution truth. One action
      // settles exactly one log row; only a genuine executor fault with no
      // prior row adds a failure row here.
      const alreadySettled = toolCallLog.slice(toolCallLogStart).some(entry => entry.index === meta.index);
      if (!alreadySettled) {
        this.host.toolCallLog.push({
          tool,
          target,
          detail: "error",
          error: "error",
          index: meta.index,
          exit_code: 1,
        });
      }
      try {
        callbacks?.onToolComplete?.(
          toolId,
          "error",
          err instanceof Error ? err.message : String(err),
          1,
        );
      } catch (callbackErr) {
        console.error(
          "[chatEngine] presentation callback failed after settlement (ignored):",
          callbackErr,
        );
      }
      return {
        index: meta.index,
        observation: `### ${tool} ${target}\n${terminationFailed ? 'Process termination could not be confirmed; effect state is unknown.\n' : toolContext.signal?.aborted ? 'Cancelled request; effect state may be unknown.\n' : ''}Error: ${err instanceof Error ? err.message : String(err)}`,
        ...(terminationFailed && toolContext.runControl?.stop() ? { stopRequest: toolContext.runControl.stop()! } : {}),
      };
    } finally {
      const toolEnd = performance.now();
      const lastEntry = toolCallLog.slice(toolCallLogStart).find(entry => entry.index === meta.index);
      if (lastEntry && lastEntry.tool === tool && this.host.isSubmissionCurrent(ownerGeneration)) lastEntry.toolCallId = toolCallId;
      if (conditional && lastEntry?.effect_status === 'confirmed_no_change' && !lastEntry.preDispatchNoEffect) conditional.pending = false
      const success =
        lastEntry !== undefined && !lastEntry.error &&
        (lastEntry?.exit_code === 0 || lastEntry?.exit_code === undefined);
      turnTelemetry?.recordToolSpan(
        tool,
        target,
        Math.max(0, toolEnd - toolStart),
        success,
        toolStart,
        toolEnd,
      );
      turnTelemetry?.recordUsefulToolAction({
        action: action.type,
        succeeded: lastEntry !== undefined && !lastEntry.error && lastEntry.exit_code === 0,
        preDispatchNoEffect: lastEntry?.preDispatchNoEffect === true,
        performed: !['read_file', 'read_range', 'grep', 'glob', 'list_dir', 'semantic_search'].includes(action.type) ||
          (observedToolExecution && lastEntry?.detail !== 'cached' && lastEntry?.detail !== 'read_limit'),
        processExecuted: lastEntry?.processExecuted === true,
        processCompleted: lastEntry?.processCompleted === true,
        mutationConfirmed: lastEntry?.effect_status === 'confirmed_change',
      }, toolEnd);
      restoreProjectRoot();
    }
  }
}
