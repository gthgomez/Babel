/**
 * In-process protocol host — maps JSON-RPC methods to ChatEngine + threadStore.
 * D2 stub; future babel-app-server will reuse these handlers.
 */

import { ChatEngine, type ChatEngineOptions, type ChatEvent } from '../../agent/chatEngine.js';
import { mkdirSync } from 'node:fs';
import { historicalDeliveryStatus, isDeliveryStatus } from '../../executor/deliveryStatus.js';
import { persistRequiredExecutionPolicyRecord, type ExecutionPolicyChoice } from '../../config/executionPolicySelection.js';
import { recordNewSessionPolicy } from '../../config/sessionExecutionPolicy.js';
import { chatSessionDir, openSessionAdmissionStore } from '../../cli/runsLayout.js';
import type { AdmissionStore } from '../../runtime/admission.js';
import type { BabelMode, SessionDescriptor } from '../../executor/contracts.js';
import {
  buildPreparedTurn,
  resolveModeCapability,
  type RestoreReport,
} from '../../executor/modeAdapters.js';
import {
  createRuntimeCoordinator,
  isRuntimeCoordinatorEnabled,
} from '../../runtime/coordinator.js';
import type { RuntimeCoordinator, RuntimeExecution } from '../../runtime/contracts.js';
import type { RepoIdentityResumeResult } from '../../agent/threadEventLog.js';
import {
  hydrateEngineFromRestore,
  inspectSessionRestoreState,
  inspectThreadRepoIdentityOnHydration,
  RepoIdentityMismatchError,
} from '../../services/threadStore/sessionHydration.js';
import { restoreEngineWithRetainedAuthority } from '../../services/threadStore/conversationSync.js';
import {
  commandCodeNativeOwnershipViolation,
  openCodeNativeOwnershipViolation,
  withSerializedCommandCodeNativeBinding,
  withSerializedOpenCodeNativeBinding,
} from '../../bridge/remoteCatalog.js';
import { probeCommandCodeInstallation } from '../../bridge/commandCodeCliDiscovery.js';
import { probeOpenCodeInstallation } from '../../bridge/openCodeCliDiscovery.js';
import { admitClaudeCodeSession } from '../../bridge/claudeCodeSessionAdmission.js';
import {
  resolveClaudeCodeTrustedLaunchFields,
  type ClaudeCodeHostLaunchRegistry,
} from '../../bridge/claudeCodeHostLaunchRegistry.js';
import { ensureClaudeCodeThreadAdmissionBound } from '../../bridge/claudeCodeHostBinding.js';
import type { ClaudeCodeAgentRuntimeRegistry } from '../../bridge/claudeCodeAgentRuntime.js';
import type { ClaudeCodeSessionAdmissionDeps } from '../../bridge/claudeCodeSessionAdmission.js';
import {
  allocateThreadId,
  ensureThread,
  loadSessionDescriptor,
  loadThreadCells,
  collapseHistoryCellsById,
  loadTurnTerminalRecord,
  persistTurnTerminalRecord,
  resolveLatestTurnIdFromThreadStore,
  reserveAdmittedTurnId,
  resolveNextTurnId,
  writeSessionDescriptor,
  threadStoreExists,
} from '../../services/threadStore/index.js';
import type { JsonRpcRequest, JsonRpcResponse } from '../jsonRpc.js';
import { isJsonRpcErrorResponse } from '../jsonRpc.js';
import type { BabelProtocolRequest } from '../messages.js';
import { mapChatEventToTurnStreamEvent } from '../mapChatEvent.js';
import { hashUserMessage, type MessageIntegrity } from '../messageIntegrity.js';
import type { ThreadCreateParams } from '../types.js';
import { BabelProtocolErrorCode } from '../types.js';
import type {
  CellCommittedParams,
  HistoryLookupResult,
  ThreadCreateResult,
  ThreadResumeResult,
  TurnCancelResult,
  TurnEventParams,
  TurnSubmitResult,
  ApprovalDecideResult,
  ApprovalLookupResult,
  WorkspaceChangesResult,
  VerificationLookupResult,
} from '../types.js';
import { RemoteApprovalBroker, runOnRemoteSurface } from '../../bridge/remoteApproval.js';
import { collectWorkspaceChanges } from '../../bridge/workspaceChanges.js';
import {
  mapVerificationEvidence,
  type VerificationEvidence,
} from '../../bridge/verificationMap.js';

/**
 * Ownership record for one in-flight protocol launch.
 *
 * `generation` is a per-thread monotonically increasing identity. A launch may
 * release ownership only while this exact record still owns the thread, so an
 * obsolete finalizer can never clear a successor's ownership.
 */
export interface ActiveLaunch {
  turnId: number;
  generation: number;
  /** Cancellation has been requested; the launch may still be settling. */
  cancelRequested: boolean;
  /** A host runner was actually scheduled for this launch. */
  scheduled: boolean;
  /** The launch reached a terminal path and may release ownership. */
  settled: boolean;
}

export interface ProtocolHostState {
  /** Trusted server configuration, never copied from client request parameters. */
  nativeExecutionPolicy?: Readonly<ExecutionPolicyChoice>;
  engines: Map<string, ChatEngine>;
  activeTurns: Map<string, ActiveLaunch>;
  /** Per-thread monotonic generation counter for active launches. */
  launchCounters: Map<string, number>;
  descriptors: Map<string, SessionDescriptor>;
  engineFactory: (descriptor: SessionDescriptor, retained?: boolean) => ChatEngine;
  executeWithoutNotifications: boolean;
  /** Optional authorization handle — not a sandbox. */
  projectRootGuard?: (projectRoot: string) => string;
  /** command_id → { messageSha256, response } */
  idempotency: Map<string, { messageSha256: string; response: JsonRpcResponse }>;
  /** thread:turn → integrity of the message passed into ChatEngine.submitMessageStream */
  lastMessageIntegrity: Map<string, MessageIntegrity>;
  /** Remote V1: bind ChatEngine tool/MCP authority to the loopback surface. */
  remoteSurface: boolean;
  approvalBroker: RemoteApprovalBroker;
  verificationByThread: Map<string, VerificationEvidence>;
  /** Durable-state restore outcome recorded at thread.resume time. */
  restoreReports: Map<string, RestoreReport>;
  /** Authoritative terminal records keyed by `${thread_id}:${turn_id}`. */
  turnTerminals: Map<string, import('../types.js').TurnTerminalRecord>;
  /** P03: shared lifecycle facade that owns controller dispatch per turn. */
  coordinator: RuntimeCoordinator;
  /**
   * P05/P11 (A4): session-scoped durable admission stores owned by the host
   * state, keyed by threadId. Opened lazily at engine materialization; closed
   * by `closeProtocolHostState`.
   */
  admissionStores: Map<string, AdmissionStore>;
  /** Optional canonical Chat controller for an owner that provides its own transport. */
  runCanonicalChatTurn?: (input: {
    engine: ChatEngine; descriptor: SessionDescriptor; task: string; turnId: number;
    isCancelled: () => boolean; emit: (event: ChatEvent) => void;
  }) => Promise<void>;
  /** Test-only: overrides OpenCode PATH probe for thread.create (constructor injection). */
  openCodeInstallProbe?: () => Promise<import('../../bridge/openCodeCliDiscovery.js').OpenCodeInstallProbe>;
  claudeCodeRegistry?: ClaudeCodeAgentRuntimeRegistry;
  claudeCodeAdmissionDeps?: ClaudeCodeSessionAdmissionDeps;
  claudeCodeHostLaunchRegistry?: ClaudeCodeHostLaunchRegistry;
}

export function createProtocolHostState(options: {
  nativeExecutionPolicy?: Readonly<ExecutionPolicyChoice>;
  engineFactory?: (descriptor: SessionDescriptor) => ChatEngine;
  executeWithoutNotifications?: boolean;
  projectRootGuard?: (projectRoot: string) => string;
  remoteSurface?: boolean;
  coordinator?: RuntimeCoordinator;
  openCodeInstallProbe?: () => Promise<import('../../bridge/openCodeCliDiscovery.js').OpenCodeInstallProbe>;
  claudeCodeRegistry?: ClaudeCodeAgentRuntimeRegistry;
  claudeCodeAdmissionDeps?: ClaudeCodeSessionAdmissionDeps;
  claudeCodeHostLaunchRegistry?: ClaudeCodeHostLaunchRegistry;
} = {}): ProtocolHostState {
  return {
    ...(options.nativeExecutionPolicy ? { nativeExecutionPolicy: Object.freeze({ ...options.nativeExecutionPolicy }) } : {}),
    engines: new Map(),
    activeTurns: new Map(),
    launchCounters: new Map(),
    descriptors: new Map(),
    engineFactory: options.engineFactory ?? createNativeProtocolEngine,
    executeWithoutNotifications: options.executeWithoutNotifications ?? false,
    ...(options.projectRootGuard ? { projectRootGuard: options.projectRootGuard } : {}),
    ...(options.openCodeInstallProbe ? { openCodeInstallProbe: options.openCodeInstallProbe } : {}),
    ...(options.claudeCodeRegistry ? { claudeCodeRegistry: options.claudeCodeRegistry } : {}),
    ...(options.claudeCodeAdmissionDeps
      ? { claudeCodeAdmissionDeps: options.claudeCodeAdmissionDeps }
      : {}),
    ...(options.claudeCodeHostLaunchRegistry
      ? { claudeCodeHostLaunchRegistry: options.claudeCodeHostLaunchRegistry }
      : {}),
    idempotency: new Map(),
    lastMessageIntegrity: new Map(),
    remoteSurface: options.remoteSurface === true,
    approvalBroker: new RemoteApprovalBroker(),
    verificationByThread: new Map(),
    restoreReports: new Map(),
    turnTerminals: new Map(),
    coordinator: options.coordinator ?? createRuntimeCoordinator(),
    admissionStores: new Map(),
  };
}

function turnTerminalStorageKey(threadId: string, turnId: number): string {
  return `${threadId}:${turnId}`;
}

function recordTurnTerminalFromChatEvent(
  state: ProtocolHostState,
  threadId: string,
  turnId: number,
  event: ChatEvent,
): void {
  const recorded_at = new Date().toISOString();
  const key = turnTerminalStorageKey(threadId, turnId);
  let record: import('../types.js').TurnTerminalRecord | null = null;
  if (event.type === 'done') {
    record = {
      turn_id: turnId,
      event_type: 'done',
      answer: event.answer,
      ...(event.delivery ? { delivery: event.delivery } : {}),
      ...(event.status !== undefined ? { status: event.status } : {}),
      ...(event.outcome !== undefined ? { outcome: event.outcome } : {}),
      ...(event.reason_code !== undefined ? { reason_code: event.reason_code } : {}),
      ...(event.cause_class !== undefined ? { cause_class: event.cause_class } : {}),
      ...(event.fixture_execution === true ? { fixture_execution: true } : {}),
      ...(typeof event.fixture_kind === 'string' ? { fixture_kind: event.fixture_kind } : {}),
      usage: event.usage,
      recorded_at,
    };
  } else if (event.type === 'failed') {
    record = {
      turn_id: turnId,
      event_type: 'failed',
      error: event.error,
      ...(event.status !== undefined ? { status: event.status } : {}),
      ...(event.outcome !== undefined ? { outcome: event.outcome } : {}),
      ...(event.reason_code !== undefined ? { reason_code: event.reason_code } : {}),
      ...(event.cause_class !== undefined ? { cause_class: event.cause_class } : {}),
      recorded_at,
    };
  } else if (event.type === 'cancelled') {
    record = {
      turn_id: turnId,
      event_type: 'cancelled',
      outcome: event.outcome ?? 'CANCELLED',
      ...(event.status !== undefined ? { status: event.status } : {}),
      recorded_at,
    };
  }
  if (!record) return;
  state.turnTerminals.set(key, record);
  try {
    persistTurnTerminalRecord(threadId, record);
  } catch {
    record.durable_persist_failed = true;
    state.turnTerminals.set(key, record);
  }
}

function resolveTurnTerminalRecord(
  state: ProtocolHostState,
  threadId: string,
  turnId: number,
): import('../types.js').TurnTerminalRecord | null {
  const key = turnTerminalStorageKey(threadId, turnId);
  const cached = state.turnTerminals.get(key);
  if (cached) return cached;
  const durable = loadTurnTerminalRecord(threadId, turnId);
  if (durable && isDeliveryStatus(durable.delivery)) {
    durable.delivery = historicalDeliveryStatus(durable.delivery);
  }
  if (durable) state.turnTerminals.set(key, durable);
  return durable ?? null;
}

function modeExecutionProfile(mode: BabelMode): 'chat' | 'plan' | 'deep' {
  return mode;
}

/** Shared native construction keeps resumed authority and the final run identity. */
export function createNativeProtocolEngine(
  descriptor: SessionDescriptor, retained = false, executionPolicy?: ExecutionPolicyChoice,
): ChatEngine {
  const prepared = buildPreparedTurn(descriptor);
  const options: ChatEngineOptions = {
    task: prepared.task,
    projectRoot: prepared.projectRoot,
    runtimeMode: 'direct',
    ...(executionPolicy ? { executionPolicy } : {}),
    executionProfile: modeExecutionProfile(prepared.mode),
    hardPlanMode: prepared.mode === 'plan',
    ...(prepared.model !== 'default' ? { model: prepared.model } : {}),
    ...(prepared.provider !== 'default' ? { provider: prepared.provider } : {}),
  };
  if (retained) {
    const resumed = restoreEngineWithRetainedAuthority(descriptor.threadId, options);
    if (resumed) return resumed;
    if (executionPolicy) throw new Error('Retained shared-session authority is unavailable; start a new session.');
  }
  const engine = new ChatEngine({
    ...options,
    runId: descriptor.threadId,
  });
  if (executionPolicy && executionPolicy.source !== 'persisted') recordNewSessionPolicy(engine);
  return engine;
}

function descriptorFromCreate(threadId: string, params: ThreadCreateParams): SessionDescriptor {
  const mode = params.mode ?? 'chat';
  const harness =
    params.harness_adapter_id && params.harness_adapter_id !== 'babel-native'
      ? params.harness_adapter_id
      : undefined;
  return {
    schemaVersion: 1,
    threadId,
    projectRoot: params.project_root,
    mode,
    provider: params.provider ?? process.env['BABEL_PROVIDER'] ?? 'default',
    model: params.model ?? process.env['BABEL_MODEL'] ?? 'default',
    policyProfile: params.policy_profile ?? (mode === 'plan' ? 'read_only_audit' : 'safe_repo'),
    createdAt: new Date().toISOString(),
    kernelVersion: 'executor-kernel-v1',
    contractVersion: 'executor-contract-v1',
    ...(params.task !== undefined ? { task: params.task } : {}),
    ...(harness ? { harness_adapter_id: harness } : {}),
    ...(params.harness_native_session_id
      ? { harness_native_session_id: params.harness_native_session_id }
      : {}),
    ...(harness === 'command-code' || harness === 'opencode'
      ? {
          harness_provider_profile: params.provider ?? process.env['BABEL_PROVIDER'] ?? 'default',
          harness_model_profile: params.model ?? process.env['BABEL_MODEL'] ?? 'default',
        }
      : {}),
    ...(harness === 'claude-code'
      ? {
          harness_provider_profile: params.harness_provider_profile ?? '',
          harness_model_profile: params.harness_model_profile ?? params.model ?? 'default',
          harness_config_root: params.harness_config_root ?? '',
          harness_credential_ref: params.harness_credential_ref ?? '',
          ...(params.harness_project_policy_root
            ? { harness_project_policy_root: params.harness_project_policy_root }
            : {}),
          ...(params.harness_admission_digest
            ? { harness_admission_digest: params.harness_admission_digest }
            : {}),
        }
      : {}),
  };
}

function materializeEngine(state: ProtocolHostState, descriptor: SessionDescriptor): ChatEngine {
  const existing = state.engines.get(descriptor.threadId);
  if (existing) return existing;
  const report = state.restoreReports.get(descriptor.threadId);
  const retained = report?.resumable === true && report.source !== 'none';
  const engine = state.engineFactory(descriptor, retained);
  // P05/P11 (A4): open the session-scoped durable admission store and attach
  // it before hydration so protocol turns admit commands and fence P11
  // checkpoint installs to their own admitted identity. Test-injected stub
  // engines without the seam are left untouched (fail closed: no store → no
  // install). Owner of close: `closeProtocolHostState`.
  const attachable = engine as unknown as { attachAdmissionStore?: (store: AdmissionStore) => void };
  if (typeof attachable.attachAdmissionStore === 'function') {
    const admission = openSessionAdmissionStore(descriptor.threadId);
    if (admission.ok) {
      // I4: a prior attempt that threw during hydration recorded a store the
      // never-cached engine still references; release it before replacing so
      // the orphaned ref cannot outlive `closeProtocolHostState`.
      state.admissionStores.get(descriptor.threadId)?.close();
      state.admissionStores.set(descriptor.threadId, admission.store);
      attachable.attachAdmissionStore(admission.store);
    } else if (retained && report?.source === 'thread_event_log') {
      throw new Error(`Cannot restore thread ${descriptor.threadId}: admission store unavailable (${admission.reasonCode})`);
    }
  }
  if (report?.resumable && report.source !== 'none') {
    if (!engineSupportsHydration(engine)) {
      throw new Error(
        `Cannot restore thread ${descriptor.threadId}: engine does not support conversation hydration`,
      );
    }
    // Hydrate before publishing so a failed restore cannot leave a poisoned
    // empty engine cached for the next submit. D04: identity is enforced again
    // at the seam so a materialization cannot bypass the host-level check.
    hydrateEngineFromRestore(engine, report, {
      currentRoot: descriptor.projectRoot,
      // R0-2: a synthesized descriptor is not historical evidence.
      fallbackSavedRoot: loadSessionDescriptor(descriptor.threadId)
        ? descriptor.projectRoot
        : null,
    });
  }
  state.engines.set(descriptor.threadId, engine);
  state.descriptors.set(descriptor.threadId, descriptor);
  return engine;
}

/** Hydration needs the ChatEngine conversation surface; tests may inject stubs. */
function engineSupportsHydration(engine: ChatEngine): boolean {
  const candidate = engine as unknown as {
    restoreEventLog?: unknown;
    replaceConversation?: unknown;
    getConversation?: unknown;
  };
  return (
    typeof candidate.restoreEventLog === 'function' &&
    typeof candidate.replaceConversation === 'function' &&
    typeof candidate.getConversation === 'function'
  );
}

/**
 * P05/P11 (A4): release every durable admission handle this host state owns.
 * Idempotent. Engines keep their (now released) references and fail closed on
 * any later admit/install, so a stopped host can never mint or install
 * authority. Called from bridge/session shutdown.
 */
export function closeProtocolHostState(state: ProtocolHostState): void {
  for (const store of state.admissionStores.values()) {
    try {
      store.close();
    } catch {
      // Fail closed: a handle that cannot close is already unusable.
    }
  }
  state.admissionStores.clear();
}

/**
 * Release ownership only if `launch` is still the current owner of `threadId`.
 *
 * This is the guard that makes cancellation safe: a launch whose generation has
 * been superseded cannot delete the successor's active-turn record. Returns
 * true when this call actually released ownership.
 */
export function releaseLaunchOwnership(
  state: ProtocolHostState,
  threadId: string,
  launch: ActiveLaunch,
): boolean {
  // Only a settled launch may release ownership; an in-flight launch must not
  // be released by anything other than its own terminal path.
  if (!launch.settled) {
    return false;
  }
  const current = state.activeTurns.get(threadId);
  if (!current || current.generation !== launch.generation) {
    return false;
  }
  state.activeTurns.delete(threadId);
  return true;
}

function errorResponse(id: string | number | null, code: number, message: string): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message },
  };
}

/**
 * D04: fail-closed response for a provable physical repository mismatch.
 *
 * Mirrors the REPL seam's `repo_identity_mismatch` refusal so a moved or
 * replaced repository cannot be resumed/admitted on the protocol surface.
 */
function repoIdentityMismatchResponse(
  id: string | number | null,
  threadId: string,
  reason: string,
  savedRoot: string | null,
  currentRoot: string,
): JsonRpcResponse {
  return errorResponse(
    id,
    BabelProtocolErrorCode.PROJECT_ROOT_MISMATCH,
    `repo_identity_mismatch: ${reason} ` +
      `(thread: ${threadId}; saved repository root: ${savedRoot ?? 'unknown'}; current root: ${currentRoot})`,
  );
}

export async function handleProtocolRequest(
  request: BabelProtocolRequest,
  state: ProtocolHostState,
  onNotification?: (notification: import('../messages.js').BabelProtocolServerNotification) => void,
  scopedCreate?: { threadId: string; principalId: string; transportSessionId: string; projectId: string; projectRoot: string;
    projectGeneration: number; hostInstanceId: string; commandId: string }
): Promise<JsonRpcResponse> {
  const id = request.id;

  // Saved thread identity is authorized before any cache hydration, lease
  // admission, history lookup, or turn/approval side effect.
  const savedParams = (request as { params?: { thread_id?: unknown; project_root?: unknown } }).params;
  const savedThreadId = typeof savedParams?.thread_id === 'string' ? savedParams.thread_id : undefined;
  if (savedThreadId && request.method !== 'thread.create') {
    const persisted = loadSessionDescriptor(savedThreadId);
    if (state.projectRootGuard) {
      try {
        if (!persisted?.projectRoot) {
          return errorResponse(id, BabelProtocolErrorCode.INVALID_PARAMS, 'Saved thread is not available in this workspace.');
        }
        state.projectRootGuard(persisted.projectRoot);
        if (request.method === 'thread.resume' && typeof savedParams?.project_root === 'string') {
          state.projectRootGuard(savedParams.project_root);
        }
      } catch {
        return errorResponse(id, BabelProtocolErrorCode.INVALID_PARAMS, 'Saved thread is not available in this workspace.');
      }
    }
  }

  try {
    switch (request.method) {
      case 'thread.create': {
        let params = request.params;
        if (!params) {
          return errorResponse(id, BabelProtocolErrorCode.INVALID_PARAMS, 'Missing params');
        }
        if (state.nativeExecutionPolicy && (!params.harness_adapter_id || params.harness_adapter_id === 'babel-native')) {
          if (params.policy_profile !== undefined && params.policy_profile !== state.nativeExecutionPolicy.profile) {
            return errorResponse(id, BabelProtocolErrorCode.INVALID_PARAMS, 'The requested execution profile differs from the bridge owner selection.');
          }
          params = { ...params, policy_profile: state.nativeExecutionPolicy.profile };
        }
        if (scopedCreate && (params.project_root !== scopedCreate.projectRoot ||
            params.session_id !== scopedCreate.transportSessionId || params.harness_adapter_id !== 'babel-native' ||
            request.id !== scopedCreate.commandId)) {
          return errorResponse(id, BabelProtocolErrorCode.INVALID_PARAMS, 'Scoped native create admission mismatch');
        }
        if (params.harness_adapter_id === 'command-code') {
          const probe = await probeCommandCodeInstallation();
          if (probe.state !== 'verified') {
            return errorResponse(
              id,
              BabelProtocolErrorCode.MODE_UNSUPPORTED,
              probe.state === 'missing'
                ? 'Command Code CLI is not installed on the host.'
                : 'Command Code CLI installation could not be verified.',
            );
          }
        }
        if (params.harness_adapter_id === 'opencode') {
          const probe = state.openCodeInstallProbe
            ? await state.openCodeInstallProbe()
            : await probeOpenCodeInstallation();
          if (probe.state !== 'verified') {
            return errorResponse(
              id,
              BabelProtocolErrorCode.MODE_UNSUPPORTED,
              probe.state === 'missing'
                ? 'OpenCode CLI is not installed on the host.'
                : 'OpenCode CLI installation could not be verified.',
            );
          }
        }
        let claudeAdmitted: import('../../bridge/claudeCodeAdmission.js').ClaudeCodeAdmittedSession | undefined;
        if (params.harness_adapter_id === 'claude-code') {
          const launchRegistry = state.claudeCodeHostLaunchRegistry;
          if (!launchRegistry) {
            return errorResponse(
              id,
              BabelProtocolErrorCode.MODE_UNSUPPORTED,
              'Claude Code host launch registry is not configured',
            );
          }
          const trusted = resolveClaudeCodeTrustedLaunchFields({
            registry: launchRegistry,
            harness_provider_profile: params.harness_provider_profile ?? '',
            project_root: params.project_root,
          });
          if (!trusted.ok) {
            return errorResponse(
              id,
              BabelProtocolErrorCode.MODE_UNSUPPORTED,
              trusted.detail,
            );
          }
          const admission = await admitClaudeCodeSession(
            {
              harness_adapter_id: 'claude-code',
              harness_provider_profile: trusted.binding.profile_id,
              harness_model_profile: trusted.harness_model_profile,
              harness_credential_ref: trusted.harness_credential_ref,
              harness_config_root: trusted.harness_config_root,
              project_policy_root: trusted.project_policy_root,
              trusted_auth_host_env: trusted.binding.auth_host_env,
              trusted_auth_child_env: trusted.binding.auth_child_env,
              ...(trusted.binding.endpoint_env
                ? { endpoint_env: trusted.binding.endpoint_env }
                : {}),
              project_root: params.project_root,
              ...(params.harness_native_session_id
                ? { harness_native_session_id: params.harness_native_session_id }
                : {}),
              ...(params.harness_admission_digest
                ? { resume_expected_digest: params.harness_admission_digest }
                : {}),
            },
            state.claudeCodeAdmissionDeps,
          );
          if (admission.status === 'rejected') {
            return errorResponse(
              id,
              BabelProtocolErrorCode.MODE_UNSUPPORTED,
              `${admission.reason}: ${admission.detail}`,
            );
          }
          if (!state.claudeCodeRegistry) {
            return errorResponse(
              id,
              BabelProtocolErrorCode.MODE_UNSUPPORTED,
              'Claude Code registry is not available on this host',
            );
          }
          claudeAdmitted = admission.admitted;
          params = {
            ...params,
            harness_provider_profile: admission.admitted.harness_provider_profile,
            harness_model_profile: admission.admitted.harness_model_profile,
            harness_config_root: admission.admitted.harness_config_root,
            harness_credential_ref: admission.admitted.harness_credential_ref,
            harness_admission_digest: admission.admitted.admission_digest,
            harness_project_policy_root: admission.admitted.project_policy_root,
          };
        }
        let projectRoot = params.project_root;
        try {
          if (state.projectRootGuard) {
            projectRoot = state.projectRootGuard(params.project_root);
          }
        } catch (err) {
          return errorResponse(
            id,
            BabelProtocolErrorCode.INVALID_PARAMS,
            err instanceof Error ? err.message : String(err),
          );
        }
        const threadId = scopedCreate?.threadId ?? allocateThreadId();
        if (claudeAdmitted && state.claudeCodeRegistry) {
          state.claudeCodeRegistry.bindAdmitted(threadId, claudeAdmitted);
        }
        const descriptor = descriptorFromCreate(threadId, { ...params, project_root: projectRoot });
        const persistThread = (): JsonRpcResponse => {
          ensureThread(threadId, { project_root: descriptor.projectRoot });
          writeSessionDescriptor(descriptor);
          if (state.nativeExecutionPolicy && (!descriptor.harness_adapter_id || descriptor.harness_adapter_id === 'babel-native')) {
            mkdirSync(chatSessionDir(threadId), { recursive: true });
            persistRequiredExecutionPolicyRecord(chatSessionDir(threadId), { ...state.nativeExecutionPolicy });
          }
          state.descriptors.set(threadId, descriptor);
          const result: ThreadCreateResult = { thread_id: threadId };
          return { jsonrpc: '2.0', id, result };
        };
        if (
          descriptor.harness_adapter_id === 'command-code' &&
          descriptor.harness_native_session_id
        ) {
          return await withSerializedCommandCodeNativeBinding(
            descriptor.projectRoot,
            descriptor.harness_native_session_id,
            async () => {
              const violation = await commandCodeNativeOwnershipViolation(
                state,
                descriptor.projectRoot,
                descriptor.harness_native_session_id!,
              );
              if (violation === 'corrupt') {
                return errorResponse(
                  id,
                  BabelProtocolErrorCode.INVALID_PARAMS,
                  'Multiple persisted Babel threads own this Command Code native session',
                );
              }
              if (violation === 'conflict') {
                return errorResponse(
                  id,
                  BabelProtocolErrorCode.INVALID_PARAMS,
                  'Another Babel thread already owns this Command Code native session',
                );
              }
              return persistThread();
            },
          );
        }
        if (descriptor.harness_adapter_id === 'opencode' && descriptor.harness_native_session_id) {
          return await withSerializedOpenCodeNativeBinding(
            descriptor.projectRoot,
            descriptor.harness_native_session_id,
            async () => {
              const violation = await openCodeNativeOwnershipViolation(
                state,
                descriptor.projectRoot,
                descriptor.harness_native_session_id!,
              );
              if (violation === 'corrupt') {
                return errorResponse(
                  id,
                  BabelProtocolErrorCode.INVALID_PARAMS,
                  'Multiple persisted Babel threads own this OpenCode native session',
                );
              }
              if (violation === 'conflict') {
                return errorResponse(
                  id,
                  BabelProtocolErrorCode.INVALID_PARAMS,
                  'Another Babel thread already owns this OpenCode native session',
                );
              }
              return persistThread();
            },
          );
        }
        return persistThread();
      }
      case 'thread.resume': {
        const params = request.params;
        if (!params) {
          return errorResponse(id, BabelProtocolErrorCode.INVALID_PARAMS, 'Missing params');
        }
        const threadId = params.thread_id;
        if (!threadStoreExists(threadId)) {
          return errorResponse(id, BabelProtocolErrorCode.THREAD_NOT_FOUND, `Thread not found: ${threadId}`);
        }
        const loadedDescriptor = loadSessionDescriptor(threadId);
        const descriptor = loadedDescriptor ?? {
          schemaVersion: 1,
          threadId,
          projectRoot: params.project_root ?? process.cwd(),
          mode: 'chat' as const,
          provider: process.env['BABEL_PROVIDER'] ?? 'default',
          model: process.env['BABEL_MODEL'] ?? 'default',
          policyProfile: 'safe_repo',
          createdAt: new Date().toISOString(),
          kernelVersion: 'executor-kernel-v1',
          contractVersion: 'executor-contract-v1',
        };
        // D04: validate physical repository identity BEFORE any restore state is
        // declared resumable or an engine is admitted. The durable event log /
        // session-events identity is authoritative; the descriptor root is only
        // a fallback. Roots are never compared lexically.
        const currentRoot = params.project_root ?? descriptor.projectRoot;
        // R0-2: only a PERSISTED descriptor is historical identity evidence.
        // When none exists, the descriptor above is synthesized from the very
        // root being resumed; using it as its own "saved" root would verify
        // current B against synthetic saved B. Pass null so identity stays
        // unknown (never verified) without durable historical proof.
        const persistedRoot = loadedDescriptor ? descriptor.projectRoot : null;
        const identity = inspectThreadRepoIdentityOnHydration(
          threadId,
          currentRoot,
          persistedRoot,
        );
        if (!identity.ok && identity.status === 'mismatch') {
          return repoIdentityMismatchResponse(
            id,
            threadId,
            identity.reason,
            identity.savedRoot,
            currentRoot,
          );
        }
        // Never cement a synthesized descriptor: only persist a real one.
        if (loadedDescriptor) writeSessionDescriptor(descriptor);
        state.descriptors.set(threadId, descriptor);
        const resumeCapability = resolveModeCapability(descriptor.mode);
        const inspected = inspectSessionRestoreState(threadId, descriptor.mode, {
          currentRoot,
          fallbackSavedRoot: persistedRoot,
        });
        const report: RestoreReport = resumeCapability.resume
          ? inspected
          : {
              ...inspected,
              resumable: false,
              ...(resumeCapability.reason !== undefined ? { reason: resumeCapability.reason } : {}),
            };
        state.restoreReports.set(threadId, report);
        const result: ThreadResumeResult = {
          thread_id: threadId,
          turn_count: report.turnCount,
          restore: report,
          provider: descriptor.provider,
          model: descriptor.model,
          policy_profile: descriptor.policyProfile,
        };
        return { jsonrpc: '2.0', id, result };
      }
      case 'approval.lookup': {
        const params = request.params;
        if (!params?.thread_id) {
          return errorResponse(id, BabelProtocolErrorCode.INVALID_PARAMS, 'thread_id is required');
        }
        const pending = state.approvalBroker
          .listPending(params.thread_id)
          .filter((record) => record.state === 'pending')
          .filter((record) =>
            params.turn_id === undefined ? true : record.turn_id === params.turn_id,
          )
          .map((record) => ({
            approval_id: record.approval_id,
            thread_id: record.thread_id,
            turn_id: record.turn_id,
            operation_digest: record.digest,
            expires_at: new Date(record.expires_at).toISOString(),
            state: record.state,
            cwd: record.operation.canonical_cwd,
            reason: 'Remote consequential action requires ALLOW_ONCE or DENY',
            ...(record.operation.command ? { command: record.operation.command } : {}),
          }));
        const result: ApprovalLookupResult = { pending };
        return { jsonrpc: '2.0', id, result };
      }
      case 'turn.submit': {
        const params = request.params;
        if (!params) {
          return errorResponse(id, BabelProtocolErrorCode.INVALID_PARAMS, 'Missing params');
        }
        if (typeof params.message !== 'string') {
          return errorResponse(id, BabelProtocolErrorCode.INVALID_PARAMS, 'message must be a string');
        }
        if (!threadStoreExists(params.thread_id)) {
          return errorResponse(
            id,
            BabelProtocolErrorCode.THREAD_NOT_FOUND,
            `Thread not found: ${params.thread_id}`,
          );
        }
        const descriptor = state.descriptors.get(params.thread_id) ?? loadSessionDescriptor(params.thread_id);
        // R0-2: only a persisted descriptor is historical identity evidence.
        const persistedDescriptor = loadSessionDescriptor(params.thread_id);
        const registeredEngine = state.engines.get(params.thread_id);
        if (!descriptor && !registeredEngine) {
          return errorResponse(
            id,
            BabelProtocolErrorCode.MODE_UNSUPPORTED,
            `Cannot determine mode for thread ${params.thread_id}: no session descriptor or registered runtime`,
          );
        }
        let identityResult: RepoIdentityResumeResult | undefined;
        if (descriptor) {
          const capability = resolveModeCapability(descriptor.mode);
          if (!capability.submission) {
            return errorResponse(
              id,
              BabelProtocolErrorCode.MODE_UNSUPPORTED,
              capability.reason ?? `Mode ${descriptor.mode} is not supported on this surface`,
            );
          }
          // D04: identity is enforced before any cold restore is admitted. A
          // live registered engine was already validated when it was admitted.
          // R0-2: the cached/synthesized descriptor is not historical evidence;
          // only a persisted descriptor or durable log/session-events identity
          // may serve as the saved root.
          const identity = inspectThreadRepoIdentityOnHydration(
            params.thread_id,
            descriptor.projectRoot,
            persistedDescriptor ? persistedDescriptor.projectRoot : null,
          );
          identityResult = identity;
          if (!identity.ok && identity.status === 'mismatch') {
            return repoIdentityMismatchResponse(
              id,
              params.thread_id,
              identity.reason,
              identity.savedRoot,
              descriptor.projectRoot,
            );
          }
        }
        // Ordinary submission is self-sufficient: when no live runtime is
        // registered, inspect durable state before admitting so a cold host
        // hydrates (or refuses) instead of silently running on empty history.
        let restoreReport = state.restoreReports.get(params.thread_id);
        if (!restoreReport && !registeredEngine) {
          restoreReport = inspectSessionRestoreState(
            params.thread_id,
            descriptor?.mode ?? 'chat',
            descriptor
              ? {
                  currentRoot: descriptor.projectRoot,
                  fallbackSavedRoot: persistedDescriptor
                    ? persistedDescriptor.projectRoot
                    : null,
                }
              : undefined,
          );
          state.restoreReports.set(params.thread_id, restoreReport);
        }
        if (restoreReport && !restoreReport.resumable && !registeredEngine) {
          return errorResponse(
            id,
            BabelProtocolErrorCode.THREAD_NOT_RESUMABLE,
            restoreReport.reason ?? `Thread ${params.thread_id} has state that cannot be restored`,
          );
        }
        // R0-3: unknown repository identity may be inspected as history, but
        // executing against a thread with durable history requires an explicit
        // rebind/confirmation. A mismatch always fails closed above; unknown is
        // never silently treated as the current root's identity.
        if (
          identityResult &&
          !identityResult.ok &&
          identityResult.status === 'unknown' &&
          !registeredEngine &&
          restoreReport?.resumable &&
          restoreReport.source !== 'none' &&
          params.repo_identity_confirmed !== true
        ) {
          return errorResponse(
            id,
            BabelProtocolErrorCode.REPO_IDENTITY_UNKNOWN,
            `repo_identity_unknown: ${identityResult.reason}. Re-submit with repo_identity_confirmed=true to bind this thread to ${
              descriptor?.projectRoot ?? 'the requested root'
            }.`,
          );
        }
        const integrity = hashUserMessage(params.message);
        if (params.command_id) {
          const prior = state.idempotency.get(`${params.thread_id}:${params.command_id}`);
          if (prior) {
            if (prior.messageSha256 !== integrity.sha256) {
              return errorResponse(
                id,
                BabelProtocolErrorCode.INVALID_PARAMS,
                'command_id reused with a different message',
              );
            }
            return prior.response;
          }
        }
        if (state.activeTurns.has(params.thread_id)) {
          return errorResponse(
            id,
            BabelProtocolErrorCode.TURN_IN_PROGRESS,
            `Turn already in progress for thread: ${params.thread_id}`,
          );
        }
        const turnId = resolveNextTurnId(params.thread_id);
        reserveAdmittedTurnId(params.thread_id, turnId);
        const generation = (state.launchCounters.get(params.thread_id) ?? 0) + 1;
        state.launchCounters.set(params.thread_id, generation);
        const launch: ActiveLaunch = {
          turnId,
          generation,
          cancelRequested: false,
          scheduled: false,
          settled: false,
        };
        state.activeTurns.set(params.thread_id, launch);
        state.lastMessageIntegrity.set(`${params.thread_id}:${turnId}`, integrity);

        let engine: ChatEngine | undefined;
        try {
          if (descriptor?.harness_adapter_id === 'claude-code') {
            const bound = await ensureClaudeCodeThreadAdmissionBound(state, descriptor);
            if ('error' in bound) {
              launch.settled = true;
              releaseLaunchOwnership(state, params.thread_id, launch);
              return errorResponse(
                id,
                BabelProtocolErrorCode.MODE_UNSUPPORTED,
                bound.error,
              );
            }
          }
          engine = descriptor ? materializeEngine(state, descriptor) : state.engines.get(params.thread_id);
        } catch (err) {
          launch.settled = true;
          releaseLaunchOwnership(state, params.thread_id, launch);
          if (err instanceof RepoIdentityMismatchError) {
            return errorResponse(
              id,
              BabelProtocolErrorCode.PROJECT_ROOT_MISMATCH,
              err.message,
            );
          }
          return errorResponse(
            id,
            BabelProtocolErrorCode.INTERNAL_ERROR,
            err instanceof Error ? err.message : String(err),
          );
        }
        if (!engine) {
          launch.settled = true;
          releaseLaunchOwnership(state, params.thread_id, launch);
          return errorResponse(id, BabelProtocolErrorCode.INTERNAL_ERROR, `Unable to materialize thread runtime: ${params.thread_id}`);
        }

        if (onNotification || state.executeWithoutNotifications) {
          launch.scheduled = true;
          const launchTurn = async () => {
            let seq = 0;
            let runtimeExecution: RuntimeExecution | null = null;
            const emitEvent = (event: ChatEvent): void => {
              if (event.type === 'done' || event.type === 'failed' || event.type === 'cancelled') {
                recordTurnTerminalFromChatEvent(state, params.thread_id, turnId, event);
              }
              const mapped = mapChatEventToTurnStreamEvent(event);
              if (!mapped) return;
              try {
                onNotification?.({
                  jsonrpc: '2.0', method: 'turn.event',
                  params: { thread_id: params.thread_id, turn_id: turnId, seq: seq++, event: mapped },
                });
              } catch { /* client disconnected */ }
            };
            const emitEvents = async (events: AsyncIterable<ChatEvent>): Promise<void> => {
              for await (const event of events) emitEvent(event);
            };
            try {
              // Hash immediately before the engine call — ChatEngine boundary.
              const engineBoundary = hashUserMessage(params.message);
              state.lastMessageIntegrity.set(`${params.thread_id}:${turnId}`, engineBoundary);
              // P03: dispatch through the shared runtime facade when a durable
              // descriptor exists. The pre-P03 direct adapter remains selectable
              // via the compatibility switch for trace comparison.
              const harnessAdapterId = descriptor?.harness_adapter_id;
              const useRuntimeCoordinator =
                isRuntimeCoordinatorEnabled() &&
                descriptor != null &&
                harnessAdapterId !== 'command-code' &&
                harnessAdapterId !== 'opencode';
              if (state.runCanonicalChatTurn && descriptor?.mode === 'chat' && !harnessAdapterId) {
                await state.runCanonicalChatTurn({engine,descriptor,task:params.message,turnId,
                  isCancelled:()=>launch.cancelRequested,emit:emitEvent});
              } else if (useRuntimeCoordinator) {
                runtimeExecution = state.coordinator.beginTurn({
                  prepared: buildPreparedTurn(descriptor),
                  threadId: params.thread_id,
                  turnId: String(turnId),
                  task: params.message,
                  subject: engine,
                });
                await emitEvents(state.coordinator.submit(runtimeExecution));
              } else {
                await emitEvents(engine.submitMessageStream(params.message));
              }
            } catch (err: any) {
              if (launch.cancelRequested && err instanceof Error && err.message === 'PROTOCOL_TURN_CANCELLED_BEFORE_DISPATCH') {
                emitEvent({type:'cancelled',status:'cancelled',outcome:'CANCELLED'});
                return;
              }
              const failedEvent: ChatEvent = { type: 'failed', error: err instanceof Error ? err.message : String(err) };
              recordTurnTerminalFromChatEvent(state, params.thread_id, turnId, failedEvent);
              try {
                onNotification?.({
                  jsonrpc: '2.0',
                  method: 'turn.event',
                  params: {
                    thread_id: params.thread_id,
                    turn_id: turnId,
                    seq: seq++,
                    event: { type: 'failed', error: failedEvent.error },
                  },
                });
              } catch {
                /* ignore */
              }
            } finally {
              if (runtimeExecution !== null) state.coordinator.settle(runtimeExecution);
              launch.settled = true;
              releaseLaunchOwnership(state, params.thread_id, launch);
              try {
                onNotification?.({
                  jsonrpc: '2.0',
                  method: 'cell.committed',
                  params: {
                    thread_id: params.thread_id,
                    turn_id: turnId,
                    cells: loadThreadCells(params.thread_id),
                  }
                });
              } catch { /* ignore */ }
            }
          };
          if (state.remoteSurface) {
            const surface = {
              broker: state.approvalBroker,
              threadId: params.thread_id,
              turnId: String(turnId),
              failClosedMcp: true as const,
              cwd: descriptor?.projectRoot ?? process.cwd(),
              ...(onNotification
                ? { notify: (notification: unknown) => onNotification(notification as never) }
                : {}),
            };
            void runOnRemoteSurface(surface, () => launchTurn());
          } else {
            void launchTurn();
          }
        }

        const result: TurnSubmitResult = { thread_id: params.thread_id, turn_id: turnId };
        const success: JsonRpcResponse = { jsonrpc: '2.0', id, result };
        if (params.command_id) {
          state.idempotency.set(`${params.thread_id}:${params.command_id}`, {
            messageSha256: integrity.sha256,
            response: success,
          });
        }
        return success;
      }
      case 'turn.cancel': {
        const params = request.params;
        if (!params) {
          return errorResponse(id, BabelProtocolErrorCode.INVALID_PARAMS, 'Missing params');
        }
        const engine = state.engines.get(params.thread_id);
        if (!engine) {
          return errorResponse(
            id,
            BabelProtocolErrorCode.THREAD_NOT_FOUND,
            `Thread not found: ${params.thread_id}`,
          );
        }
        const launch = state.activeTurns.get(params.thread_id);
        if (!launch) {
          return errorResponse(
            id,
            BabelProtocolErrorCode.TURN_NOT_IN_PROGRESS,
            `No turn in progress for thread: ${params.thread_id}`,
          );
        }
        // Cancellation is a request. A scheduled launch keeps ownership until it
        // actually settles, so a successor cannot overlap this execution and a
        // stale finalizer cannot clear the next owner. A launch admitted without
        // a runner can never settle, so cancellation releases it here rather than
        // wedging the thread.
        if (!launch.cancelRequested) {
          engine.cancel();
          state.approvalBroker.cancelTurn(params.thread_id, String(launch.turnId));
          launch.cancelRequested = true;
        }
        if (!launch.scheduled) {
          launch.settled = true;
          releaseLaunchOwnership(state, params.thread_id, launch);
        }
        const result: TurnCancelResult = {
          thread_id: params.thread_id,
          turn_id: launch.turnId,
          cancelled: true,
        };
        return { jsonrpc: '2.0', id, result };
      }
      case 'history.lookup': {
        const params = request.params;
        if (!params) {
          return errorResponse(id, BabelProtocolErrorCode.INVALID_PARAMS, 'Missing params');
        }
        const cells = collapseHistoryCellsById(loadThreadCells(params.thread_id));
        let filtered = cells;
        if (params.turn_id !== undefined) {
          filtered = filtered.filter((c) => c.turn_id === params.turn_id);
        }
        // cursor-based pagination: treat cursor as a cell_id and skip past it
        if (params.cursor) {
          const cursorIdx = filtered.findIndex((c) => c.cell_id === params.cursor);
          if (cursorIdx >= 0) {
            filtered = filtered.slice(cursorIdx + 1);
          }
        }
        if (params.cell_id) {
          const idx = filtered.findIndex((c) => c.cell_id === params.cell_id);
          filtered = idx >= 0 ? filtered.slice(idx) : [];
        }
        const limit = params.limit ?? filtered.length;
        const slice = filtered.slice(0, limit);
        const result: HistoryLookupResult = {
          cells: slice,
          has_more: slice.length < filtered.length,
          latest_turn_id: resolveLatestTurnIdFromThreadStore(params.thread_id),
        };
        if (params.turn_id !== undefined) {
          result.turn_terminal = resolveTurnTerminalRecord(state, params.thread_id, params.turn_id);
        }
        // Provide the next-page cursor when there are more results
        if (result.has_more && slice.length > 0) {
          result.cursor = slice[slice.length - 1]?.cell_id ?? '';
        }
        return { jsonrpc: '2.0', id, result };
      }
      case 'approval.decide': {
        const params = request.params;
        if (!params) {
          return errorResponse(id, BabelProtocolErrorCode.INVALID_PARAMS, 'Missing params');
        }
        const decided = state.approvalBroker.decide({
          approval_id: params.approval_id,
          decision: params.decision,
          thread_id: params.thread_id,
          turn_id: params.turn_id,
          ...(params.operation_digest !== undefined
            ? { operation_digest: params.operation_digest }
            : {}),
        });
        if (!decided.ok) {
          return errorResponse(
            id,
            BabelProtocolErrorCode.INVALID_PARAMS,
            `approval.decide rejected: ${decided.error}`,
          );
        }
        const result: ApprovalDecideResult = {
          approval_id: decided.record.approval_id,
          decision: params.decision === 'deny' ? 'deny' : 'allow_once',
          consumed: decided.record.state === 'consumed' || decided.record.state === 'denied',
        };
        onNotification?.({
          jsonrpc: '2.0',
          method: 'permission.respond',
          params: {
            thread_id: params.thread_id,
            permission: decided.record.operation.action_type,
            granted: decided.record.state === 'consumed',
          },
        });
        return { jsonrpc: '2.0', id, result };
      }
      case 'workspace.changes': {
        const params = request.params;
        if (!params) {
          return errorResponse(id, BabelProtocolErrorCode.INVALID_PARAMS, 'Missing params');
        }
        if (!threadStoreExists(params.thread_id)) {
          return errorResponse(
            id,
            BabelProtocolErrorCode.THREAD_NOT_FOUND,
            `Thread not found: ${params.thread_id}`,
          );
        }
        const descriptor =
          state.descriptors.get(params.thread_id) ?? loadSessionDescriptor(params.thread_id);
        const snapshot = collectWorkspaceChanges(descriptor?.projectRoot ?? process.cwd());
        const result: WorkspaceChangesResult = {
          available: snapshot.available,
          files: snapshot.files,
          diff: snapshot.diff,
          ...(snapshot.reason !== undefined ? { reason: snapshot.reason } : {}),
        };
        return { jsonrpc: '2.0', id, result };
      }
      case 'verification.lookup': {
        const params = request.params;
        if (!params) {
          return errorResponse(id, BabelProtocolErrorCode.INVALID_PARAMS, 'Missing params');
        }
        const stored = state.verificationByThread.get(params.thread_id);
        const mapped = mapVerificationEvidence(
          stored ?? { hasMachineEvidence: false },
        );
        const result: VerificationLookupResult = mapped;
        return { jsonrpc: '2.0', id, result };
      }
      default:
        return errorResponse(id, BabelProtocolErrorCode.METHOD_NOT_FOUND, 'Unknown method');
    }
  } catch (err) {
    return errorResponse(
      id,
      BabelProtocolErrorCode.INTERNAL_ERROR,
      err instanceof Error ? err.message : String(err),
    );
  }
}

export function parseProtocolRequest(line: string): BabelProtocolRequest | null {
  try {
    const parsed = JSON.parse(line) as JsonRpcRequest;
    if (parsed.jsonrpc !== '2.0' || typeof parsed.method !== 'string') return null;
    return parsed as BabelProtocolRequest;
  } catch {
    return null;
  }
}

export function formatTurnEventNotification(params: TurnEventParams): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    method: 'turn.event',
    params,
  });
}

export function formatCellCommittedNotification(params: CellCommittedParams): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    method: 'cell.committed',
    params,
  });
}

export function assertSuccess<T>(response: JsonRpcResponse): T {
  if (isJsonRpcErrorResponse(response)) {
    throw new Error(`Protocol error ${response.error.code}: ${response.error.message}`);
  }
  return response.result as T;
}
