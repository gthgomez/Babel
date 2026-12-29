import type { ChatLlmRunner } from '../runners/base.js'
import type { FailureCapsuleV1, TaskContractV1 } from './taskContract.js'

import type {ChatExecutionScope} from './chatExecutionScope.js'
import type {
  RecoveryCandidateBinding,
  ReadInjectionCache,
} from './codingLoop/index.js'
import type { LiveSessionV1 } from './liveSession.js'
import type { IsolationBrokerFlags } from './chatEngineIsolationFlags.js'
import type { ChatToolAction, ChatTurn } from './chatToolDefinitions.js'
import type { ProviderMessage, RunnerCallbacks } from '../runners/base.js'
import type { ChatRunLimiter } from '../config/chatEngineLimits.js'
import type { ChatTaskClass, RequestedTaskOperation } from '../config/chatTaskClass.js'
import type { ChatCompiledStack } from './chatStackCompile.js'
import type { WorkingState } from './codingLoop/index.js'
import type { ChatEngineServices } from './chatEngineServices.js'
import type { BoundChatVerifierReceipt } from '../evidence/chatRevisionBinding.js'
import type { ParityRuntime } from './chatEngineParityBridge.js'
import type {
  ContextCheckpointPreparationResult,
  LiveOperationalSourcesV1,
} from '../runtime/contextCheckpoints.js'
import type { ContextDeliveryMode } from './contextManifest.js'
import type { ModelRouteStage } from './modelRouteReceipt.js'
import type { ChatUsageScope } from './chatEngineProviderAccounting.js'
import type { StallState, StallIntervention } from './stallDetector.js'
import type { ProgressController } from './progressController.js'
import type { ChatPhase } from './chatPhaseNudge.js'
import type { ChatTurnTelemetryCollector } from './chatTurnTelemetry.js'
import type { ExploreFuseResult } from './chatZeroWritePolicy.js'
import type { PolicyEventLog } from './policyEventLog.js'
import type { TerminalReason } from './chatTerminalReason.js'
import type { ObservabilityHandles } from './chatEngineObservability.js'
import type { ChatStreamDoneExtra } from './chatEngineTerminalRuntime.js'

import type { RepetitionDetector } from './repetitionDetector.js'
/** Public chat submission, event, and result contracts. */
import type { ResolvedModelPolicy } from '../modelPolicy.js'
import type { SessionUsageSummary } from '../services/costTracker.js'
import type {
  ChatOperatorMode,
  ChatPlanExecuteHandoff,
} from './planExecuteMode.js'
import type {
  BlockedReport,
  TerminalOutcome,
  TerminalReasonCode,
} from '../schemas/agentContracts.js'
import type {
  ChatEngineLimits,
  ChatEngineRunAllowanceReport,
  ChatWallAllowance,
} from '../config/chatEngineLimits.js'
import type { ChatStatus } from './chatFailureClassification.js'
import type { VerificationPolicy } from '../config/chatTaskClass.js'
import type { ChatMessage, ChatRuntimeMode } from './chatToolDefinitions.js'
import type { ChatExecutionProfile } from './chatEngineServices.js'
import type { AdmissionStore } from '../runtime/admission.js'
import type { RuntimeInvariantMode } from './runtimeInvariants.js'
import type { OwnerAccountingFault } from './chatEngineOwnerAccounting.js'
import type { MutationEffectStatus } from './mutationTools.js'
import type { ChatTurnTelemetryRecord } from './chatTurnTelemetry.js'
import type { DiffCriticVerdict } from './diffCritic.js'
import type { PolicyEvent } from './policyEventLog.js'
import type { TurnRoutingReceipt } from './turnRoutingReceipt.js'
import type { PromptFingerprint } from './chatEngineObservability.js'
import type { TurnRuntimeSnapshot } from './turnRuntime.js'

// ─── Types ────────────────────────────────────────────────────────────────

/** Host settlement metadata; never populated from model arguments or tool text. */
export interface ChatActionResult {
  stopRequest?: import('../runtime/run-control.js').StopRequest
  index: number
  observation: string
  stop?: boolean
  /** Only successful project reads that passed path admission may set this. */
  admittedProjectRead?: true
  /** Path admission returned a diagnostic without opening the requested file. */
  projectReadDeniedBeforeDispatch?: true
}

/** Classifies the user's intent for a chat turn.
 *  'execute' = user wants code changes → gate active in headless mode
 *  'explain' = user wants information → gate bypassed */
export type TaskIntent = 'execute' | 'explain'

export type ChatAllowanceCostCap =
  | { kind: 'finite'; usd: number }
  | { kind: 'unlimited' }

export interface ChatAllowanceGrant {
  grantId: string
  provenance: string
  costCapUsd: number
  wallCapMs: number
  turnCap: number
}

export interface ChatTaskAllowanceSnapshot {
  schemaVersion: 2
  taskOwnerId: string
  acceptedTaskId?: string
  accountingEpoch: string
  grant: {
    grantId: string
    /** Monotonic revision within this task owner; older grants cannot overwrite renewal. */
    revision?: number
    provenance: string
    costCap: ChatAllowanceCostCap
    wallCapMs: number
    /** Explicit wire meaning when unlimited arithmetic serializes as null. Absent on historical finite records. */
    wallAllowance?: ChatWallAllowance
    turnCap: number
  }
  consumed: {
    costUsd: number
    unknownChargeCount?: number
    activeWallMs: number
    turns: number
  }
  repair: {
    criticRepairCostCapUsd: number | null
    postWriteRepairWallCapMs: number | null
    postWriteRepairRestrict: boolean
  }
  accountedChargeIds: string[]
  /** Go reservation ownership was checkpointed; resume must not create missing state. */
  goReservationRequired?: boolean
  activeExecution: boolean
  taskCostBaselineUsd: number
  /** Owner-scoped faults mirrored when an owner-receipt write fails. */
  accountingFaults?: OwnerAccountingFault[]
  lastTurnRuntime?: TurnRuntimeSnapshot
}

/** Options for a single user submission (W0.3 TurnRuntime). */
export interface SubmitMessageOptions {
  /**
   * Explicit continuation linkage: preserve write/gate counters from the
   * prior submission. Default false — isolate so prior writes cannot satisfy
   * a new task's completion gate.
   */
  continueTask?: boolean
  /**
   * Internal: the submission generation already assigned by the caller
   * (`submitMessage`). The stream body adopts it instead of incrementing so
   * the non-streaming presentation guards and the ownership guards agree on
   * one generation. Not part of the public contract.
   */
  submissionGeneration?: number
}

/**
 * P05: this engine's admitted command claim. `settled` flips at command
 * settlement (terminal stream, cancellation, replacement, or session close);
 * a live (unsettled) claim matching the durable owner row is the ONLY
 * authority under which this engine may install a P11 checkpoint.
 */

export interface ChatEngineOptions {
  /** Trusted host policy selection; separate from the Chat/Plan/Deep mode. */
  executionPolicy?: import('../config/executionPolicySelection.js').ExecutionPolicyChoice
  /** Trusted external session adapter owns inference; Babel native dispatch stays disabled. */
  inferenceOwner?: 'external-harness'
  /** Caller-selected intent only; never grants effects or bypasses admission. */
  operation?: RequestedTaskOperation
  /** Exact repository context selected by preparation; compiled locally when omitted. */
  compiledChatStack?: ChatCompiledStack
  instructionRoot?: string
  /** Trusted embedding seam: pins all inference phases to one observed runner. */
  providerRunner?: ChatLlmRunner
  /** Immutable policy for a trusted embedded provider, never model-supplied. */
  providerPolicy?: ResolvedModelPolicy
  task: string
  projectRoot: string | null
  /** Host-selected Git metadata restoration scope; never sourced from task or repository config. */
  trustedGitCommonDir?: string
  executionScope?: ChatExecutionScope
  runId?: string
  /** Existing P05 durable owner/fencing authority supplied by the host. */
  admissionStore?: AdmissionStore
  /** Native pilot campaign budget gate for routed API providers. */
  campaignDispatchGate?: import('../runners/campaignDispatchGate.js').CampaignDispatchGate | null
  resumeExisting?: boolean
  /** Retained sources exist even when a legacy session has no saved authority.
   * Requires source reconciliation before a mode checkpoint; grants no effects. */
  retainedHistory?: boolean
  systemContext?: string
  /** Appended system prompt fragments (plugins, skills, project memory).
   *  Injected after the base system prompt for layered context assembly. */
  appendSystemPrompt?: string
  /** Pre-flight context injected into the system prompt (git state, session info, etc.).
   *  Gathered once per engine session and appended after appendSystemPrompt. */
  preflightContext?: string
  model?: string
  modelTier?: string
  provider?: string
  maxTurns?: number
  maxConversationMessages?: number
  maxEstimatedTokens?: number
  /** R11: Per-round token ceiling — a single turn exceeding this with zero
   *  tool calls is force-BLOCKED. Default 200_000. */
  maxTokensPerRound?: number
  /** Explicit wall-budget request. Still clamped by the resolver's ceiling
   *  (one hour, or LONG_TASK ceiling when BABEL_CHAT_LONG_TASK is authorized);
   *  requested vs effective stays observable via limits.wallBudget. */
  maxWallMs?: number
  /** Explicit cost-budget request. Marks costBudget.explicitCostCeiling. */
  maxCostUsd?: number
  allowExpensive?: boolean
  workspaceRoot?: string | null
  /** Operator-declared project-relative paths the engine must never write. */
  lockedFiles?: readonly string[]
  fallbackModel?: string
  /** C1: Structured intent plan user message injected at session start
   *  for execute tasks when the intent compiler is enabled. */
  intentPlanUserMessage?: string
  /**
   * Implementor W1.3: hard plan mode — block all mutations until /execute-plan.
   * Also implied by operatorMode === 'hard_plan'.
   */
  hardPlanMode?: boolean
  /**
   * @internal Test-only deterministic tool-executor injection for governed
   * dispatch. Never parsed from the CLI, the environment or persisted
   * configuration; production leaves it undefined and dispatch uses the shared
   * `defaultToolExecutor`. Policy, admission, cancellation and receipts are
   * unchanged because the executor is still driven through
   * `executeActionWithPolicy`.
   */
  toolExecutorForTesting?: import('./toolExecutor.js').ToolExecutor | undefined
  /** Implementor W1.4 operator policy (orthogonal to chat/plan/deep ValidMode). */
  operatorMode?: import('./planExecuteMode.js').ChatOperatorMode
  /** Implementor W1.3: plan→execute handoff injected at first user turn. */
  planHandoff?: import('./planExecuteMode.js').ChatPlanExecuteHandoff
  /** Shared kernel profile. Plan is read-only; deep retains governed writes. */
  executionProfile?: ChatExecutionProfile
  /** Externally supplied required verifier commands for completion gate scope. */
  requiredVerifierCommands?: readonly string[] | null
  /** C1/B7 rollout: enforce in development/CI, shadow in production by default. */
  runtimeInvariantMode?: RuntimeInvariantMode
  /** Test-only: explicit live workspace revision hash for gate freshness tests. */
  testWorkspaceRevisionHash?: string | null
  /**
   * Test-only: deterministic overrides threaded into the child sub-agent
   * lanes so lifecycle races can be driven through the real child
   * dispatch/completion/application seam without a live provider. Production
   * callers never set this.
   */
  testChildLaneOverrides?: {
    useDeterministicMock?: boolean
    actionResolver?: (
      prompt: string,
      round: number,
    ) => Promise<import('./actions.js').AgentAction[]>
    executor?: import('./toolExecutor.js').ToolExecutor
  }
  /** Truthful delivery surface for the model-visible runtime metadata. */
  runtimeMode?: ChatRuntimeMode
}

/** Shared TUI/headless/direct preparation applied to a live or reused engine. */
export interface ChatEngineTurnPreparation {
  task: string
  operation?: RequestedTaskOperation | undefined
  compiledChatStack?: ChatCompiledStack | undefined
  projectRoot?: string | null | undefined
  executionScope?: ChatExecutionScope | undefined
  instructionRoot?: string | undefined
  systemContext?: string | undefined
  appendSystemPrompt?: string | undefined
  preflightContext?: string | undefined
  model?: string | undefined
  intentPlanUserMessage?: string | undefined
  limits?: ChatEngineLimits
  executionProfile?: ChatExecutionProfile
  runtimeMode?: ChatRuntimeMode
}

export interface ContextCompactedInfo {
  mode: 'llm' | 'heuristic'
  beforeMessages: number
  afterMessages: number
  message: string
}

export interface ChatCallbacks {
  onAnswerChunk?: (chunk: string) => void
  onToolStart?: (tool: string, target: string) => number
  onToolComplete?: (
    id: number,
    detail?: string,
    error?: string,
    exitCode?: number,
  ) => void
  onFileChanged?: (
    path: string,
    additions: number,
    deletions: number,
    content?: string,
  ) => void
  onThought?: (thought: string) => void
  /**
   * A new model generation is starting (engine 'thinking' event). Consumers
   * must commit any in-flight streamed answer instead of concatenating onto
   * it — keeps streaming and non-streaming presentation semantically equal.
   */
  onGenerationBoundary?: () => void
  onContextCompacted?: (info: ContextCompactedInfo) => void
  onSubAgentStart?: (info: {
    id: string
    label: string
    model?: string
  }) => void
  onSubAgentComplete?: (info: {
    id: string
    summary: string
    tokens?: number
  }) => void
  onSubAgentFailed?: (info: { id: string; error: string }) => void
}

// ─── #5 Typed streaming events ───────────────────────────────────────────

/** Events yielded by executeRawStream() — the runner layer. */
export type StreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'thought_delta'; text: string }
  | {
      type: 'tool_use'
      id: string
      name: string
      input: Record<string, unknown>
    }
  | { type: 'done'; finishReason: string }
  | { type: 'error'; message: string }

/** Events yielded by submitMessageStream() — the ChatEngine layer. */
export type ChatEvent =
  | { type: 'thinking' }
  | { type: 'answer_chunk'; text: string }
  | { type: 'tool_start'; toolCallId?: string; tool: string; target: string }
  | {
      type: 'tool_complete'
      toolCallId?: string
      tool: string
      target: string
      detail?: string
      error?: string
      exitCode?: number
      effect_status?: MutationEffectStatus
      effect_scope?: import('./mutationTools.js').MutationEffectScope
      mutation_paths?: string[]
    }
  | {
      type: 'tool_failed'
      toolCallId?: string
      tool: string
      target: string
      detail?: string
      error?: string
      exitCode?: number
      effect_status?: MutationEffectStatus
      effect_scope?: import('./mutationTools.js').MutationEffectScope
      mutation_paths?: string[]
    }
  | { type: 'thought'; text: string }
  | {
      type: 'context_compacted'
      mode: 'llm' | 'heuristic'
      beforeMessages: number
      afterMessages: number
      message: string
    }
  | { type: 'sub_agent_start'; id: string; label: string; model?: string }
  | { type: 'sub_agent_complete'; id: string; summary: string; tokens?: number }
  | { type: 'sub_agent_failed'; id: string; error: string }
  | {
      type: 'file_changed'
      path: string
      additions: number
      deletions: number
      content?: string
    }
  | {
      type: 'done'
      answer: string
      usage: SessionUsageSummary
      /** Canonical legacy status derived from outcome when known. */
      status?: ChatStatus
      /** Authoritative terminal outcome from the engine (P0-D lossless). */
      outcome?: TerminalOutcome
      planOutcome?: 'PLAN_COMPLETE'
      foregroundExecutionObserved?: true
      focusedVerificationNeeded?: true
      delivery?: import('../executor/deliveryStatus.js').DeliveryStatus
      budgetExceeded?: boolean
      toolCalls?: Array<{
        toolCallId?: string
        tool: string
        target: string
        detail?: string
        error?: string
        exit_code?: number
        processExecuted?: boolean
        processCompleted?: boolean
        processUnsettled?: true
        effect_status?: MutationEffectStatus
        effect_scope?: import('./mutationTools.js').MutationEffectScope
        mutation_paths?: string[]
      }>
      toolCallAggregates?: import('./toolCallExport.js').ToolCallAggregates
      dedupeHitCount?: number
      runDir?: string
      verifierReceipt?: BoundChatVerifierReceipt | null
      blockedReport?: BlockedReport | null
      /** R9: Whether the agent modified a verifier dependency file. */
      verifierTampered?: boolean
      /** Idea 14: asymmetric diff critic receipt. */
      criticReceipt?: DiffCriticVerdict | null
      policyEvents?: PolicyEvent[]
      turnRouting?: TurnRoutingReceipt[]
      observationTails?: Array<{
        tool: string
        target: string
        exit_code?: number
        tail: string
      }>
      blockedAttempts?: import('./blockedAttemptLedger.js').BlockedAttempt[]
      turnTelemetry?: ChatTurnTelemetryRecord
      /** Financial journal uncertainty; never an execution-authority grant. */
  accountingWarnings?: string[]
  costBudget?: ChatEngineLimits['costBudget']
      runAllowance?: ChatEngineRunAllowanceReport
      /** Test-owned acceptance bridge marks fixture execution (not production verified). */
      fixture_execution?: boolean
      fixture_kind?: string
      /** D03: structured terminal reason code (additive; outcome unchanged). */
      reason_code?: TerminalReasonCode
      reason_detail?: string
      cause_class?:
        | 'model'
        | 'provider'
        | 'environment'
        | 'harness'
        | 'verification'
        | null
      gatePolicy?: VerificationPolicy
    }
  | {
      type: 'failed'
      error: string
      status?: ChatStatus
      /** Present when tools ran before failure (turn-limit / stall kill / etc.). */
      toolCalls?: Array<{
        toolCallId?: string
        tool: string
        target: string
        detail?: string
        error?: string
        exit_code?: number
        processExecuted?: boolean
        processCompleted?: boolean
        processUnsettled?: true
        effect_status?: MutationEffectStatus
        effect_scope?: import('./mutationTools.js').MutationEffectScope
        mutation_paths?: string[]
      }>
      toolCallAggregates?: import('./toolCallExport.js').ToolCallAggregates
      runDir?: string
      /** Preserve INFRA_FAILURE vs AGENT_FAILURE when the engine already classified. */
      outcome?: import('../schemas/agentContracts.js').TerminalOutcome
      turnTelemetry?: ChatTurnTelemetryRecord
      /** Financial journal uncertainty; never an execution-authority grant. */
  accountingWarnings?: string[]
  costBudget?: ChatEngineLimits['costBudget']
      runAllowance?: ChatEngineRunAllowanceReport
      /** D03: structured terminal reason code. */
      reason_code?: TerminalReasonCode
      reason_detail?: string
      cause_class?:
        | 'model'
        | 'provider'
        | 'environment'
        | 'harness'
        | 'verification'
        | null
    }
  | {
      type: 'cancelled'
      status?: ChatStatus
      outcome?: 'CANCELLED'
      turnTelemetry?: ChatTurnTelemetryRecord
      /** D03: cancelled is a structured terminal reason too. */
      reason_code?: TerminalReasonCode
      reason_detail?: string
      cause_class?:
        | 'model'
        | 'provider'
        | 'environment'
        | 'harness'
        | 'verification'
        | null
    }
  | {
      type: 'progress_recovery'
      intervention: import('./progressController.js').ProgressInterventionLevel
      source: string
      score: number
      message?: string
    }

export interface ChatResult {
  status: ChatStatus
  /** Honest terminal outcome — semantically precise, never conflated.
   *  Optional for backward compatibility with test fixtures that omit it. */
  outcome?: TerminalOutcome
  /** Separate plan-mode completion result; never an executor terminal. */
  planOutcome?: 'PLAN_COMPLETE'
  foregroundExecutionObserved?: true
  focusedVerificationNeeded?: true
  delivery?: import('../executor/deliveryStatus.js').DeliveryStatus
  answer: string
  usage: SessionUsageSummary
  conversation: ChatMessage[]
  toolCalls?: Array<{
    toolCallId?: string
    tool: string
    target: string
    detail?: string
    error?: string
    exit_code?: number
    processExecuted?: boolean
    processCompleted?: boolean
    processUnsettled?: true
    effect_status?: MutationEffectStatus
    effect_scope?: import('./mutationTools.js').MutationEffectScope
    mutation_paths?: string[]
  }>
  runDir?: string
  verifierReceipt?: BoundChatVerifierReceipt | null
  blockedReport?: BlockedReport | null
  dedupeHitCount?: number
  verifierTampered?: boolean
  criticReceipt?: DiffCriticVerdict | null
  budgetExceeded?: boolean
  gatePolicy?: VerificationPolicy
  /** Tier A2: Policy events emitted during the session. */
  policyEvents?: PolicyEvent[]
  /** Tier A3: Per-turn routing receipts. */
  turnRouting?: TurnRoutingReceipt[]
  /** Tier A5: Last-N tool observation tails. */
  observationTails?: Array<{
    tool: string
    target: string
    exit_code?: number
    tail: string
  }>
  /** Tier A1: Aggregate counts derived from the tool call log. */
  toolCallAggregates?: {
    tool_call_count: number
    write_count: number
    /** Backward-compatible verifier-tool invocation count; includes pre-dispatch denials. */
    verifier_attempt_count: number
    /** Host-attested authoritative verifier processes that actually started. */
    verifier_execution_count: number
  }
  promptFingerprint?: PromptFingerprint
  /** Active input prompt tokens from latest single model invocation */
  lastRequestPromptTokens?: number | null
  /** Active completion output tokens from latest single model invocation */
  lastRequestCompletionTokens?: number | null
  /** Structured active context telemetry from latest provider invocation */
  activeContext?: {
    tokens: number
    modelId: string
    source: 'provider_prompt_tokens' | 'estimated' | 'unknown'
  } | null
  turnTelemetry?: ChatTurnTelemetryRecord
  /** Financial journal uncertainty; never an execution-authority grant. */
  accountingWarnings?: string[]
  /** Enumerable cost-budget provenance — survives JSON / spreads / manifests. */
  costBudget?: ChatEngineLimits['costBudget']
  /** Enumerable declared vs effective run allowance + terminating limiter. */
  runAllowance?: ChatEngineRunAllowanceReport
  /** D03: structured terminal reason code; survives engine → payload → clients. */
  reason_code?: TerminalReasonCode
  reason_detail?: string
  /** D03: separate model-vs-harness cause axis; null = not established. */
  cause_class?:
    | 'model'
    | 'provider'
    | 'environment'
    | 'harness'
    | 'verification'
    | null
}

export interface ChatEngineStreamingLoopHost {
  readonly getTaskContract?: () => TaskContractV1 | null
  readonly runControl?: import('../runtime/run-control.js').RunControl | null
  markProviderDispatchStarted?: () => void
  readonly captureProviderUsageScope: (ownerGeneration?: number) => ChatUsageScope
  _activeToolBatchId: string | null
  _cancelled: boolean
  _hadToolCallsThisTurn: boolean
  _lastPhase: ChatPhase | null
  _sessionStartTime: number
  _streamNativeToolCallIds: string[]
  _turnIndex: number
  _turnToolCallLogStart: number
  readonly abortController: AbortController
  activeSubmissionGeneration: number
  readonly apiTokenCount: number
  apiTokenCountAtTurnStart: number
  readonly applyCriticRepairCostBudget: () => void
  readonly applyExploreFuses: (
    executeIntent: boolean,
    readOnlyOperation: boolean,
  ) => ExploreFuseResult
  readonly applyPostWriteRepairBudget: () => void
  readonly applyTamperEscalation: () => string | null
  readonly applyUserSubmission: (input: {
    userInput: string
    taskIntent?: TaskIntent
    continueTask?: boolean
  }) => TurnRuntimeSnapshot
  readonly admitUserSubmission: (input:import('./turnRuntime.js').UserSubmissionInput,route:{model:string;provider:string},objective?:import('./chatEngineObjectiveAdmission.js').PreparedObjectiveSubmission)=>import('./chatEngineObjectiveAdmission.js').ObjectiveAdmissionResult
  readonly initializeSubmissionControl: (generation: number) => void
  readonly assertNativeRequestMatchesDurable: (
    outbound: readonly ProviderMessage[],
    systemPrompt: string,
    systemPromptOverride: string | undefined,
  ) => void
  readonly beginActiveExecution: () => void
  readonly buildCriticBlockedAnswer: (report: BlockedReport) => string
  readonly buildCriticBlockedReport: (
    verdict: DiffCriticVerdict,
  ) => BlockedReport
  readonly buildGateFeedback: () => import('./completionGatePolicy.js').GateFeedback
  readonly buildRejectionMessage: () => string
  readonly buildTamperBlockedReport: () => BlockedReport
  readonly buildTextToolResults: (startIndex: number, observationsByActionIndex?: readonly string[]) => string
  readonly buildVerifierBlockedReport: (reason: string) => BlockedReport
  readonly checkBudgets: (skipTurnLimit?: boolean) => {
    ok: boolean
    reason?: string
    limiter?: ChatRunLimiter
  }
  readonly checkPerRoundTokenCeiling: (hadToolCalls: boolean) => string | null
  readonly checkStallIntervention: (
    isReadOnlyInspection: boolean,
  ) => StallIntervention | null
  readonly compactIfNeeded: (
    callbacks?: ChatCallbacks,
    forceCompaction?: boolean,
    ownerGeneration?: number,
  ) => Promise<ContextCompactedInfo | null>
  readonly computeVerifierChanged: (
    results: ReadonlyArray<{
      tool_name: string
      content?: string
      exit_code?: number
    }>,
  ) => boolean
  consecutiveNonMutatingShells: number
  consecutiveReadOnlyTools: number
  readonly consumeTaskTurn: () => void
  conversation: ChatMessage[]
  readonly criticRepairCostCapUsd: number | null
  criticStrikes: number
  readonly currentTurnHasMutation: () => boolean
  currentTurnTelemetry: ChatTurnTelemetryCollector | null
  readonly detectAndBuildBlockedReport: (answer: string) => BlockedReport | null
  readonly emitCancelledIfOperatorAbort: (err?: unknown) => ChatEvent | null
  readonly engineRunDir: string
  readonly executionProfile: ChatExecutionProfile
  readonly evaluateCompletionGate: (
    turnResult: ChatTurn,
    taskIntent: TaskIntent,
  ) => 'allow' | 'allow_observed_foreground' | 'reject'
  readonly executeActions: (
    actions: ChatToolAction[],
    callbacks: ChatCallbacks,
    ownerGeneration?: number,
  ) => Promise<{
    observations: string
    observationList: string[]
    count: number
    stopRequest?: import('../runtime/run-control.js').StopRequest
  }>
  gatePolicy: VerificationPolicy | null
  gateStrikes: number
  readonly generateRepoMap: () => Promise<string>
  generationCounter: number
  readonly getOrBuildSystemPrompt: (
    mode?: 'native' | 'legacy' | 'text',
  ) => string
  readonly getResolvedRequiredVerifiers: () => string[]
  readonly missingCriterionVerifierCommands?: () => string[]
  readonly getReadOnlyForegroundCommands: () => string[]
  readonly getForegroundToolPolicy: () => {
    foregroundCommands: string[]
    processRestrictions: import('./chatForegroundCommitment.js').ChatProcessRestrictions
  }
  readonly isolationBrokerFlags: () => ReturnType<typeof import('./chatEngineIsolationFlags.js').resolveIsolationBrokerFlags>
  readonly handleBudgetKill: (
    reason: string,
    callbacks: ChatCallbacks,
    taskIntent: TaskIntent,
    ownerGeneration?: number,
  ) => Promise<ChatResult | null>
  readonly hasAnyWrites: () => boolean
  readonly hasTaskMutationForCompletion: () => boolean
  readonly hasPendingCompactionAuthority: () => boolean
  readonly installP11ContextCheckpoint: (
    routeOverride?: NonNullable<LiveOperationalSourcesV1['route']>,
  ) => Promise<boolean>
  /** Structured diagnostic from the most recent refused P11 install (codes only). */
  p11InstallBlock: { code: string; details: string[] } | null
  readonly p11ObservationCaptureIssues?: readonly string[]
  investigateSoftNudgeDone: boolean
  readonly isSubmissionCurrent: (ownerGeneration: number) => boolean
  readonly lastCriticReceipt: DiffCriticVerdict | null
  lastRequestCompletionTokens: number | null
  lastRequestModelId: string | null
  lastRequestPromptTokens: number | null
  readonly lastVerifierReceipt: BoundChatVerifierReceipt | null
  readonly executedVerifierLedger: BoundChatVerifierReceipt[]
  readonly limits: ChatEngineLimits
  readonly logicalTurnToolPolicy: import('./codingLoop/index.js').OneShotPolicySnapshot<
    import('./codingLoop/index.js').NextTurnToolPolicy
  >
  readonly modelPolicy: ResolvedModelPolicy | undefined
  readonly nextTurnToolPolicy: () => import('./codingLoop/index.js').NextTurnToolPolicy
  readonly obsHandles: () => ObservabilityHandles
  readonly options: ChatEngineOptions
  readonly parity: ParityRuntime
  readonly parseChatTurnLenient: (rawText: string) => ChatTurn
  readonly planHandoff: ChatPlanExecuteHandoff | null
  /** Set once the plan→execute handoff has been injected for this engine. */
  planHandoffInjected: boolean
  readonly policyEventLog: PolicyEventLog
  readonly prepareP11ContextCheckpointCandidate: (route: {
    tool_profile: string
    model_route: string
  }) => ContextCheckpointPreparationResult | null
  preparedAdmissionCompactionAttempts: number
  readonly progressController: ProgressController
  readonly providerRetryCallbacks: (context?: {
    deliveryMode?: ContextDeliveryMode
    conversationState?: unknown
    systemPolicyPrompt?: unknown
    userTaskPrompt?: unknown
    toolSchema?: unknown
    promptInputTokenCount?: number | null
    contextTruncated?: boolean | null
    expectedPriorEventIds?: readonly string[]
    deliveredPriorEventIds?: readonly string[]
    executionStage?: ModelRouteStage
    contractRef?: string
    substitutionOrFallback?: boolean
    isOwnerCurrent?: () => boolean
    usageScope?: ChatUsageScope
  }) => RunnerCallbacks
  readonly readContextEpoch: number
  readonly recoverPreparedRequestAdmission: (
    error: unknown,
    ownerGeneration?: number,
  ) => Promise<ContextCompactedInfo | null>
  readonly repetitionDetector: RepetitionDetector
  repoMapCache: string | null
  /** Set when a write drops repoMapCache; cleared once a refresh is attempted. */
  repoMapInvalidated: boolean
  readonly resolveDeliberationRunner: () =>
    ChatLlmRunner
  readonly resolveFallbackOrFail: (
    err: any,
    turn: number,
    ownerGeneration?: number,
  ) => AsyncGenerator<
    ChatEvent,
    ChatLlmRunner | null,
    undefined
  >
  readonly resolveRoutedRunner: () =>
    ChatLlmRunner
  restrictToolsNextTurn: boolean
  readonly runAsymmetricDiffCritic: (
    answer: string,
    callbacks: ChatCallbacks,
    taskIntent: TaskIntent,
    opts?: { terminal?: boolean },
  ) => Promise<'allow' | 'reject' | 'block'>
  readonly services: ChatEngineServices
  readonly shouldUseNativeTools: (
    runner: ChatLlmRunner,
  ) => boolean
  readonly shouldUseTextTools: () => boolean
  stallState: StallState
  readonly streamCancelled: () => ChatEvent
  readonly streamStopped: (stop: import('../runtime/run-control.js').StopRequest) => ChatEvent
  readonly streamDone: (
    answer: string,
    extra?: ChatStreamDoneExtra,
  ) => ChatEvent
  readonly streamFailed: (
    error: string,
    reason?: import('./chatTerminalReason.js').TerminalReason,
    presentationError?: string,
  ) => ChatEvent
  observedAlternative?: boolean
  getTurnRuntimeSnapshot?: () => TurnRuntimeSnapshot | null
  readonly reviewTranslationAnswer?: (request: string, answer: string) => Promise<string | undefined> | undefined
  readonly synthesizeAnswer: (
    toolObservations: string,
    callbacks: ChatCallbacks,
    currentRequest?: string,
  ) => Promise<string>
  readonly tamperCount: number
  tamperedThisTurn: boolean
  readonly taskAllowance: ChatTaskAllowanceSnapshot | null
  readonly taskClass: ChatTaskClass
  budgetExceeded: boolean
  terminalLimiterReason: string | null
  terminatingLimiter: ChatRunLimiter | null
  readonly toolCallLog: {
    toolCallId?: string
    tool: string
    target: string
    detail?: string
    error?: string
    index: number
    exit_code?: number
    stdout?: string
    stderr?: string
    verified?: boolean
    verifierExecuted?: boolean
    verifierReceiptReused?: true
    verifierSemanticSignature?: string
    processExecutionId?: string
    working_directory?: string
    processExecuted?: boolean
    processCompleted?: boolean
    preDispatchNoEffect?: true
    mutation_paths?: string[]
    effect_status?: MutationEffectStatus
    effect_scope?: import('./mutationTools.js').MutationEffectScope
    readCoverage?: import('../services/readDelivery.js').ReadObservationCoverage
    /** `final-revision-v1`: raw-byte hash of the content this read delivered. */
    read_revision_hash?: string
    simulated?: boolean
  }[]
  toolsWithoutWrite: number
  readonly trackRunnerUsage: (
    runner:
      ChatLlmRunner,
    usageScope?: ChatUsageScope,
  ) => void
  turnsWithoutWrite: number
  readonly updateTodoSystemMessage: () => void
  readonly hardPlanMode: boolean
  readonly getForegroundRestrictionProse: () => readonly string[]
  readonly discoveredTestCommands: readonly import('./projectTestDiscovery.js').DiscoveredTestCommand[]
  readonly verifierInputsUnfrozen: boolean
  readonly verifierDependencyHashes: ReadonlyMap<string, string>
  readonly verifierTampered: boolean
  workingState: WorkingState
}

// ─── ChatEngine ───────────────────────────────────────────────────────────

/** @internal Host port for single-action execution lifecycle. */
export interface ChatEngineActionExecutorHost {
  readonly submissionToolCallLogStart: number
  readonly _turnToolCallLogStart: number
  readonly verifierTampered?: boolean
  _lastPhase: ChatPhase | null
  _streamNativeToolCallIds: string[]
  _turnIndex: number
  activeSubmissionGeneration: number
  beginRecoveryLocalizationInspection: (
    tool: string,
    rawTarget: string,
  ) => boolean
  checkVerifierTamper: (filePath: string) => string | null
  recordVerifierCustodyViolation: (filePath: string) => void
  consumeFailureBudget: (failure: FailureCapsuleV1) => boolean
  currentRecoveryBinding: () => RecoveryCandidateBinding | null
  currentTurnTelemetry: ChatTurnTelemetryCollector | null
  dedupeHitCount: number
  engineRunDir: string
  engineRunId: string
  /** Packet D2: per-model edit-format selection (null until model policy resolves). */
  editFormatSession: import('./codingLoop/index.js').EditFormatSession | null
  executedVerifierLedger: BoundChatVerifierReceipt[]
  executionProfile: ChatExecutionProfile
  finishRecoveryLocalizationInspection: (input: {
    tool: string
    rawTarget: string
    content?: string
    succeeded: boolean
    startLine?: number
    pattern?: string
  }) => void
  fullReadCounts: Map<string, number>
  getTurnRuntimeSnapshot: () => TurnRuntimeSnapshot | null
  getResolvedRequiredVerifiers: () => string[]
  getFrozenForegroundAmendments: () => string[]
  getForegroundRestrictionProse: () => readonly string[]
  getForegroundBinding: (command: string) => {
    requested: import('./requestedLocalExecution.js').RequestedForegroundEffect
    commitment: import('./chatForegroundCommitment.js').ForegroundCommitment | undefined
  } | undefined
  captureForegroundEffectFence: () => (<T>(effect: () => T) => T | undefined) | undefined
  recoveredTaskMutationPaths: () => string[]
  getLiveSession: (
    c?:
      | {
          turns?: number
          tokens?: number
          repair_attempts?: number
          infra_retries?: number
        }
      | undefined,
  ) => LiveSessionV1
  hardPlanMode: boolean
  hashContent: (content: string) => string
  hashFilePath: (filePath: string) => Promise<string>
  isSubmissionCurrent: (ownerGeneration: number) => boolean
  markPhysicalSettlementUnknown?: () => void
  isolationBrokerFlags: () => IsolationBrokerFlags
  currentVerifierOwner: () => import('../executor/contracts.js').VerifierEvidenceOwner | undefined
  lastVerifierFailed: boolean
  lastVerifierReceipt: BoundChatVerifierReceipt | null
  noteToolForReadThrash: (
    tool: string,
    opts?: { error?: string; detail?: string } | undefined,
  ) => void
  options: ChatEngineOptions
  parity: ParityRuntime
  patchRecoveryPath: string | null
  persistRecoveryWorkingState: () => void
  persistToolStartedAtExecutorDispatch: (
    action: ChatToolAction,
    meta: { index: number; idempotencyKey?: string },
    foregroundCriterionId?: string,
  ) => void
  platformUnusableVerifiers: Set<string>
  policyEventLog: PolicyEventLog
  progressController: ProgressController
  readCache: ReadInjectionCache
  readCacheKey: (filePath: string) => string
  readContextEpoch: number
  recoveredOperationDispatchAuthorization: (action: ChatToolAction) => {
    allowed: boolean
    message?: string
  }
  recoveryStatePersistenceUnavailable: boolean
  requireTodoBeforeMutate: boolean
  runPostEditStaticCheck: (filePath: string) => Promise<string | null>
  invalidateRepositoryContext: (paths: readonly string[], reason: string) => void
  settleStaleActionResult: (
    tool: string,
    target: string,
    index: number,
    reason: string,
  ) => { index: number; observation: string }
  readonly taskAllowance: ChatTaskAllowanceSnapshot | null
  taskClass: ChatTaskClass
  todos: Map<string, { content: string; status: string }>
  toolCallLog: {
    toolCallId?: string
    tool: string
    target: string
    detail?: string
    error?: string
    index: number
    exit_code?: number
    stdout?: string
    stderr?: string
    verified?: boolean
    verifierExecuted?: boolean
    verifierReceiptReused?: true
    verifierSemanticSignature?: string
    processExecutionId?: string
    working_directory?: string
    processExecuted?: boolean
    processCompleted?: boolean
    preDispatchNoEffect?: true
    mutation_paths?: string[]
    effect_status?: MutationEffectStatus
    effect_scope?: import('./mutationTools.js').MutationEffectScope
    readCoverage?: import('../services/readDelivery.js').ReadObservationCoverage
    /** `final-revision-v1`: raw-byte hash of the content this read delivered. */
    read_revision_hash?: string
    simulated?: boolean
  }[]
  verifierReceiptCache: Map<
    string,
    {
      receipt: BoundChatVerifierReceipt
      writeCountAtCache: number
      /** Physical working directory the cached command ran in (set by capture). */
      cwd?: string
      /** Fingerprint of the execution environment at capture time (set by capture). */
      envKey?: string
    }
  >
  workingState: WorkingState
  writeCount: number
}
