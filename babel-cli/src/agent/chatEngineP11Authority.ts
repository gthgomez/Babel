import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { getActiveExecutionPolicyChoice } from '../config/executionPolicySelection.js';
import { existsSync, readFileSync } from 'node:fs';
import {
  captureApprovedObservation,
  deriveObservationId,
  hasStoredObservationReference,
  resolveObservation,
  type ObservationRefV1,
} from '../evidence/observationStore.js';
import { ContextPreparationError } from './chatContextFailure.js';
import { evaluateChatVerifierReceiptCurrencySync } from '../evidence/chatRevisionBinding.js';
import { canonicalizeContained } from '../bridge/workspaceBound.js';
import type { ChatEngineOptions, ChatTaskAllowanceSnapshot } from './chatEngine.js';
import type { ChatActionResult } from './chatEngineContracts.js';
import type { ChatExecutionProfile } from './chatEngineServices.js';
import type { ChatTaskClass } from '../config/chatTaskClass.js';
import type { BoundChatVerifierReceipt } from '../evidence/chatRevisionBinding.js';
import type { ChatToolAction } from './chatToolDefinitions.js';
import { chatActionToolName } from './chatToolDefinitions.js';
import {
  installContextCheckpoint,
  prepareConversationCheckpoint,
  validateContextCheckpoint,
  type ContextCheckpointLineageEvidenceV1,
  type ContextCheckpoint,
  type ContextCheckpointInstalledLineageV1,
  type ContextCheckpointOwnerV1,
  type ContextCheckpointPreparationInputV1,
  type ContextCheckpointPreparationResult,
  type LiveOperationalSourcesV1,
} from '../runtime/contextCheckpoints.js';
import type { AdmissionStore } from '../runtime/admission.js';
import { ADMISSION_REASONS } from '../runtime/admissionContracts.js';
import type { ParityRuntime, PersistenceReceipt } from './chatEngineParityBridge.js';
import { interruptedToolRecoveries, type SessionEventLog } from './sessionEvents.js';
import { checkpointParityEventLogStrict } from './chatEngineParityBridge.js';
import { loadLiveObservationMembership } from './liveSessionBridge.js';
import { recordWorkingStateSnapshot } from './sessionEvents.js';
import type { WorkingState } from './codingLoop/workingState.js';
import type { RecoveryCandidateBinding } from './codingLoop/index.js';
import { repoRootFingerprint } from './threadEventLog.js';
import { recoveryBindingUnavailableReason, recoveryWorkspaceRevision } from './codingLoop/recoveryIdentity.js';
import { validateDockerIsolationArgs } from '../config/dockerIsolationArgs.js';
import { resolveExecutorDryRun } from '../config/dryRun.js';
import { readRuntimeMode } from '../config/runtimeMode.js';
import { chatAttemptCommandId, committedChatSubmission } from './chatEngineAdmissionState.js';

const CHAT_ADMISSION_TOOL_SCHEMA_VERSION = 'chat-tools-v1';
const PENDING_COMPILED_REQUEST_IDENTITY = 'pending-compiled-request-identity';

export interface ChatEngineAdmissionClaim {
  threadId: string;
  commandId: string;
  generation: number;
  token: string;
  submissionGeneration: number;
  settled: boolean;
}

export interface ChatEngineP11Host {
  readonly _cancelled: boolean;
  readonly physicalSettlementUnknown?: boolean;
  readonly _turnIndex: number;
  activeAdmissionClaim: ChatEngineAdmissionClaim | null;
  readonly activeSubmissionGeneration: number;
  readonly admissionEpoch: string;
  admissionLease: { generation: number; token: string } | null;
  readonly engineRunDir: string;
  readonly engineRunId: string;
  readonly executionProfile: ChatExecutionProfile;
  readonly lastVerifierReceipt: BoundChatVerifierReceipt | null;
  readonly options: ChatEngineOptions;
  p11InstallBlock: { code: string; details: string[] } | null;
  p11ObservationCaptureIssues: string[];
  p11ObservationRefs: ObservationRefV1[];
  readonly parity: ParityRuntime;
  readonly taskAllowance: ChatTaskAllowanceSnapshot | null;
  readonly taskClass: ChatTaskClass;
  readonly toolCallLog: ReadonlyArray<{ index: number; tool: string; exit_code?: number; toolCallId?: string; preDispatchNoEffect?: true }>;
  readonly workingState: WorkingState;
  isSubmissionCurrent(generation: number): boolean;
  shouldUseTextTools(): boolean;
  buildP11Sources(routeOverride?: NonNullable<LiveOperationalSourcesV1['route']>): LiveOperationalSourcesV1 | null;
}

export class ChatEngineP11Authority {
  /**
   * Test seam: the strict authority-bearing persistence port. Defaults to the
   * production `checkpointParityEventLogStrict`; tests inject a stub to
   * reproduce transient/persistent commit failures without real file systems.
   */
  strictCheckpointPort: typeof checkpointParityEventLogStrict | null = null;

  constructor(private readonly host: ChatEngineP11Host) {}

  currentP11Owner(): ContextCheckpointOwnerV1 | null {
    try {
      const store = this.host.parity.admissionStore;
      const claim = this.host.activeAdmissionClaim;
      // A live admitted claim is required: install authority is bounded to an
      // admitted command in flight, never to a settled owner row alone.
      if (!store || !claim || claim.settled) return null;
      // The reference is this engine's OWN admitted identity (from
      // admitCommand), verified against the durable owner row — not a fresh
      // read validated against itself (A5 self-referential fence).
      const durable = store.readOwner(claim.threadId);
      if (!durable) return null;
      if (durable.generation !== claim.generation || durable.token !== claim.token) return null;
      return {
        threadId: durable.threadId,
        generation: durable.generation,
        token: durable.token,
      };
    } catch {
      // A1: owner reads fail closed to null, never out of the install path.
      return null;
    }
  }

  /**
   * P05: admit the authorized command this submission is about to execute —
   * the production admission site, introduced before any P11 checkpoint
   * installation can succeed (installs run inside the stream loop this
   * wrapper precedes).
   *
   * Owner origin: the durable owner row is written ONLY by real command
   * admission — generation 1 with a fresh random lease token on a thread's
   * first command, the durable owner of record recovered on resume/restart,
   * or exactly one generation up (proving the token this engine still holds)
   * when this submission replaces an in-flight one. Never turn numbers, run
   * ids, or session-dir existence.
   *
   * Fails closed: any rejection (stale/foreign owner, corrupt state) leaves no
   * live claim and drops the lease, so `currentP11Owner` resolves null and no
   * checkpoint can install. Admission is a record, never a permission gate —
   * a rejected admission does not block execution itself.
   *
   * Returns the claim THIS admission created (or null) so the submission
   * wrapper can settle exactly that claim at exit.
   */
  admitCurrentSubmission(
    submissionGeneration: number,
    userInput: string,
    objective?: {taskId:string;taskClass:ChatTaskClass;attemptId:string},
  ): ChatEngineAdmissionClaim | null {
    const store = this.host.parity.admissionStore;
    if (!store) return null;
    try {
      const threadId = this.host.parity.eventLog.thread_id;
      const commandId = objective ? chatAttemptCommandId(objective.attemptId) : `${this.host.admissionEpoch}:s${submissionGeneration}`;
      const prior = this.host.activeAdmissionClaim;
      let ownerGeneration: number;
      let ownerToken: string;
      let previousOwnerToken: string | undefined;
      if (prior && !prior.settled) {
        // Task replacement: the in-flight claim is settled as aborted first,
        // then ownership advances by exactly one generation with the old token
        // presented as proof — a stale holder can never prove takeover.
        this.settleAdmissionClaim(prior, 'aborted', { finalOutcome: 'SUPERSEDED_BY_SUBMISSION' });
        ownerGeneration = prior.generation + 1;
        previousOwnerToken = prior.token;
        ownerToken = randomUUID();
      } else if (this.host.admissionLease) {
        ownerGeneration = this.host.admissionLease.generation;
        ownerToken = this.host.admissionLease.token;
      } else {
        // Resume/crash restart: recover the durable owner of record; only a
        // thread with no owner row ever mints generation 1.
        const durable = store.readOwner(threadId);
        if (durable) {
          ownerGeneration = durable.generation;
          ownerToken = durable.token;
        } else {
          ownerGeneration = 1;
          ownerToken = randomUUID();
        }
      }
      const decision = store.admitCommand({
        digestInput: {
          threadId,
          taskId: objective?.taskId ?? this.host.parity.liveAuthority?.taskContract.task_id ?? this.host.engineRunId,
          commandId,
          mode: this.host.executionProfile,
          resolvedOperationPolicy: {
            taskClass: objective?.taskClass ?? this.host.taskClass,
            executionProfile: this.host.executionProfile,
            hardPlanMode: this.host.options.hardPlanMode === true,
          },
          taskShapeClass: objective?.taskClass ?? this.host.taskClass,
          targetRoot: this.host.options.projectRoot,
          offeredToolSchemaVersion: CHAT_ADMISSION_TOOL_SCHEMA_VERSION,
          contextSnapshotId: commandId,
          payload: {
            kind: 'chat_submission',
            input_sha256: createHash('sha256').update(userInput).digest('hex'),
          },
        },
        ownerGeneration,
        ownerToken,
        ...(previousOwnerToken !== undefined ? { previousOwnerToken } : {}),
        leaseId: this.host.admissionEpoch,
        // A chat command's durable effect is its thread/session event-log
        // append — reconcilable after a crash, never silently replayed as ok.
        effectClass: 'reconcilable_mutation',
        operationId: `chat-submission:${threadId}:${commandId}`,
      });
      if (decision.kind === 'admitted' || decision.kind === 'pending') {
        this.host.admissionLease = { generation: ownerGeneration, token: ownerToken };
        const claim: ChatEngineAdmissionClaim = {
          threadId,
          commandId,
          generation: ownerGeneration,
          token: ownerToken,
          submissionGeneration,
          settled: false,
        };
        this.host.activeAdmissionClaim = claim;
        return claim;
      }
      // Rejected or replayed: fail closed — no live claim, and a rejected
      // admission means this engine is not the durable owner.
      this.host.activeAdmissionClaim = null;
      if (decision.kind === 'rejected') this.host.admissionLease = null;
      return null;
    } catch {
      // Record-only: never break execution, but never keep claim state that
      // admission did not durably prove.
      this.host.activeAdmissionClaim = null;
      this.host.admissionLease = null;
      return null;
    }
  }

  /** Settle an admitted claim at command settlement (terminal/replacement/close). */
  settleAdmissionClaim(
    claim: ChatEngineAdmissionClaim,
    state: 'settled' | 'aborted' | 'indeterminate',
    outcome: unknown,
  ): void {
    if (claim.settled) return;
    try {
      const store = this.host.parity.admissionStore;
      if (store) {
        // The staged parity generation is installed only after the canonical
        // submission, attempt and authority companion were saved together.
        const attempt = this.host.parity.eventLog.thread_id === claim.threadId
          ? this.host.parity.liveAuthority?.taskObjectiveLifecycle?.attempts.find(
              candidate => chatAttemptCommandId(candidate.attempt_id) === claim.commandId,
            )
          : undefined;
        const input = {
          threadId: claim.threadId,
          commandId: claim.commandId,
          ownerGeneration: claim.generation,
          ownerToken: claim.token,
          state,
          outcome,
          ...(attempt ? { outbox: committedChatSubmission(attempt) } : {}),
        } as const;
        const decision = store.settleAdmission(input);
        // A1: a gen-N command superseded before settlement can no longer
        // prove success under current authority — record it as indeterminate
        // instead of leaving it 'claimed' forever.
        if (
          !decision.settled &&
          state === 'settled' &&
          decision.reasonCode === ADMISSION_REASONS.STALE_OWNER
        ) {
          store.settleAdmission({ ...input, state: 'indeterminate' });
        }
      }
    } catch {
      // Record-only: a failed settle leaves the claim 'claimed' for recovery
      // (fail-closed manual review) and never blocks the caller.
    } finally {
      claim.settled = true;
    }
  }

  /**
   * Exit settlement for a CAPTURED claim — never the mutable
   * `activeAdmissionClaim`, which during task replacement already belongs to
   * the successor. A claim already settled by the replacement's admission is
   * a correct no-op here. Cancellation is derived PER CLAIM: `this.host._cancelled`
   * only describes the submission that owns `activeSubmissionGeneration`, so a
   * successor's reset of that flag can never re-label this claim.
   */
  settleClaimOnExit(claim: ChatEngineAdmissionClaim | null, abandoned = false): void {
    if (!claim || claim.settled) return;
    if (this.host.physicalSettlementUnknown) {
      this.settleAdmissionClaim(claim, 'indeterminate', {
        finalOutcome: 'PHYSICAL_SETTLEMENT_UNKNOWN',
      });
      return;
    }
    if (abandoned) {
      this.settleAdmissionClaim(claim, 'indeterminate', {
        finalOutcome: 'SUBMISSION_ABANDONED_UNSETTLED',
      });
      return;
    }
    const isCurrent =
      this.host.activeAdmissionClaim === claim ||
      claim.submissionGeneration === this.host.activeSubmissionGeneration;
    if (!isCurrent) {
      // Superseded while still live: a command that no longer executes can
      // never record success (the replacement's admission normally settled it
      // as aborted already — this covers paths that did not).
      this.settleAdmissionClaim(claim, 'indeterminate', {
        finalOutcome: 'SUPERSEDED_BY_SUBMISSION',
      });
      return;
    }
    this.settleAdmissionClaim(claim, this.host._cancelled ? 'aborted' : 'settled', {
      finalOutcome: this.host._cancelled ? 'CANCELLED' : 'CHAT_SUBMISSION_TERMINAL',
    });
  }

  /** Terminal settlement for the engine's currently-active claim. */
  settleActiveAdmissionClaim(): void {
    this.settleClaimOnExit(this.host.activeAdmissionClaim);
  }

  private currentInstalledContextLineage(
    checkpointId: string,
  ): ContextCheckpointInstalledLineageV1 {
    const committed = [...this.host.parity.sessionEvents.events]
      .reverse()
      .find((event) => event.kind === 'compaction_committed');
    if (!committed || committed.kind !== 'compaction_committed') {
      return {
        checkpoint_id: checkpointId,
        compaction_event_id: null,
        compaction_commit_event_id: null,
        compaction_digest: null,
        thread_event_boundary_seq: null,
      };
    }
    const capsule = this.host.parity.eventLog.events.find(
      (event) => event.kind === 'compaction_capsule' && event.event_id === committed.thread_event_id,
    );
    return {
      checkpoint_id: checkpointId,
      compaction_event_id: committed.thread_event_id,
      compaction_commit_event_id: committed.event_id,
      compaction_digest: committed.capsule_digest,
      thread_event_boundary_seq: capsule?.seq ?? null,
    };
  }

  /**
   * R1/T5: id of the latest durable `compaction_committed` session event, or
   * null when this session has committed no compaction at all.
   */
  private latestDurableCompactionCommitId(): string | null {
    const events = this.host.parity.sessionEvents.events;
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index]!;
      if (event.kind === 'compaction_committed') return event.event_id;
    }
    return null;
  }

  /**
   * R1/T5: true while a durable compaction commit exists that the in-memory
   * installed context root does not name — the exact "stale root silently
   * suppresses the newer capsule" window (routed Task-4 trace). False on
   * capsule-less turns and on turns whose promoted root already names the
   * latest commit, which keeps the non-compacting path byte-identical to the
   * previous ordering.
   */
  hasPendingCompactionAuthority(): boolean {
    const latestCommit = this.latestDurableCompactionCommitId();
    if (latestCommit === null) return false;
    const installedCommit =
      this.host.parity.contextCheckpoint?.installed_lineage?.compaction_commit_event_id ?? null;
    return latestCommit !== installedCommit;
  }

  /**
   * Shared preparation input for the R1/T5 candidate prepare and the installing
   * prepare: identical checkpoint id, epoch, and lineage (derived AFTER the
   * capsule commit, so both name the same current capsule). Only
   * `sources.route.compiled_request_identity` differs between the two, and the
   * route identity is never an input to the rebuild or to the lineage — so the
   * candidate-rooted rebuild and the installed-authority rebuild are the same
   * message sequence by construction.
   */
  private p11CheckpointPreparationInput(
    owner: ContextCheckpointOwnerV1,
    sources: LiveOperationalSourcesV1,
  ): ContextCheckpointPreparationInputV1 {
    const checkpointId = `context:${this.host.parity.turnId ?? this.host._turnIndex}:${this.host.workingState.revision}`;
    return {
      checkpointId,
      sessionId: this.host.engineRunId,
      turnId: this.host.parity.turnId,
      contextEpoch: `${owner.generation}:${this.host.workingState.revision}:${sources.workspace?.capture_epoch ?? 'unknown'}`,
      owner,
      sources,
      installedLineage: this.currentInstalledContextLineage(checkpointId),
    };
  }

  /**
   * R1/T5: side-effect-free candidate of THIS turn's context checkpoint.
   * `prepareConversationCheckpoint` is detached — preparation never
   * installs — so the candidate only roots the pre-install rebuild that
   * computes this turn's compiled request identity. It never dispatches on its
   * own: only `installP11ContextCheckpoint` swaps the durable authority, and it
   * re-prepares from the live sources with the REAL identity (the candidate's
   * pending marker can therefore never become durable authority). Blocked or
   * unavailable candidate ⇒ null ⇒ the turn falls back to the in-memory root
   * and the dispatch guard refuses when authority stays pending.
   */
  prepareP11ContextCheckpointCandidate(route: {
    tool_profile: string;
    model_route: string;
  }): ContextCheckpointPreparationResult | null {
    // A5 fence (same as install): the candidate is rooted in THIS engine's own
    // admitted identity — never a synthetic owner.
    const owner = this.currentP11Owner();
    if (!owner || !this.host.parity.admissionStore) return null;
    const sources = this.host.buildP11Sources({
      ...route,
      compiled_request_identity: PENDING_COMPILED_REQUEST_IDENTITY,
    });
    if (!sources) return null;
    const prepared = prepareConversationCheckpoint(this.p11CheckpointPreparationInput(owner, sources));
    return prepared.status === 'prepared' ? prepared : null;
  }

  currentRecoveryBinding(): RecoveryCandidateBinding | null {
    if(!this.host.options.projectRoot || recoveryBindingUnavailableReason())return null;
    try {
      const root = canonicalizeContained(this.host.options.projectRoot);
      const revision = recoveryWorkspaceRevision(root);
      if (!revision) return null;
      const fingerprint = repoRootFingerprint(root);
      const ownerId = this.host.taskAllowance?.taskOwnerId ?? this.host.engineRunId;
      const sessionId = this.host.parity.sessionEvents.session_id;
      const dockerExtraArgs = validateDockerIsolationArgs();
      if (!dockerExtraArgs.ok) return null;
      const dryRun = resolveExecutorDryRun();
      const executionContextHash = createHash('sha256').update(JSON.stringify({
        kind: 'recovery-execution-context-v1',
        sessionId,
        executionProfile: this.host.executionProfile,
        runtimeMode: readRuntimeMode(),
        effectiveDryRun: dryRun.dryRun,
        dryRunSource: dryRun.source,
        configuredExecutionProfile: getActiveExecutionPolicyChoice()?.profile ?? process.env['BABEL_EXECUTION_PROFILE'] ?? null,
        benchmarkImage: process.env['BABEL_BENCHMARK_DOCKER_IMAGE'] ?? null,
        dockerExtraArgs: dockerExtraArgs.args,
        dockerDisabled: process.env['BABEL_DOCKER_DISABLE'] === 'true',
        hostFallbackEnabled: process.env['BABEL_ALLOW_HOST_FALLBACK'] === 'true',
        platform: process.platform,
        architecture: process.arch,
        node: process.versions.node,
        executionScope: this.host.options.executionScope ?? null,
      })).digest('hex');
      return {
        schemaVersion: 2,
        taskId: this.host.parity.liveAuthority?.taskContract.task_id ?? ownerId,
        contractHash: this.host.parity.liveAuthority?.taskContract.contract_hash ?? `uncontracted:${ownerId}`,
        sessionId,
        repositoryIdentity: JSON.stringify([root, fingerprint]),
        workspaceRevision: revision,
        executionContextHash,
      };
    } catch {
      return null;
    }
  }

  /** Fence compaction by admitted ownership and recovered observation authority. */
  prepareCompactionGuard(): () => boolean {
    const owner = this.currentP11Owner();
    if (!owner) throw new ContextPreparationError(this.host.options.projectRoot ?? '',
      'owner_unavailable', 'context owner unavailable', this.host.engineRunDir);
    if (!this.host.parity.authorizedObservationIds || this.host.p11ObservationCaptureIssues.length > 0) {
      throw new ContextPreparationError(this.host.options.projectRoot ?? '',
        'observation_recovery_unavailable', 'observation recovery is incomplete', this.host.engineRunDir);
    }
    return () => {
      const currentOwner = this.currentP11Owner();
      if (!currentOwner || currentOwner.generation !== owner.generation || currentOwner.token !== owner.token) return false;
      return true;
    };
  }

  captureP11Observation(
    action: ChatToolAction,
    result: ChatActionResult,
    meta: { index: number; idempotencyKey: string; ownerGeneration: number },
  ): void {
    if (!result.observation || !this.host.isSubmissionCurrent(meta.ownerGeneration)) return;
    // A host-generated admission refusal is already tool feedback. No file
    // bytes were read, so there is no observation payload to recover.
    if (result.projectReadDeniedBeforeDispatch) return;
    const taskId = this.host.parity.liveAuthority?.taskContract.task_id ?? this.host.engineRunId;
    const operationId = meta.idempotencyKey;
    const turnId = this.host.parity.turnId ?? `turn-${this.host._turnIndex}`;
    const logEntry = [...this.host.toolCallLog]
      .reverse()
      .find((entry) => entry.index === meta.index && entry.tool === chatActionToolName(action));
    if (logEntry?.preDispatchNoEffect === true && logEntry.toolCallId === operationId) {
      const lifecycle = this.host.parity.sessionEvents.events.filter(event =>
        'tool_call_id' in event && 'idempotency_key' in event &&
        (event.tool_call_id === operationId || event.idempotency_key === operationId));
      const proposed = lifecycle[0];
      if (lifecycle.length === 1 && proposed?.kind === 'tool_proposed' && proposed.turn_id === turnId &&
          proposed.tool_call_id === operationId && proposed.idempotency_key === operationId &&
          proposed.tool_name === logEntry.tool) return;
      // Missing, reused or started identities do not establish prevention.
      // Their ordinary capture and recovery checks remain authoritative.
    }
    const previousObservation = this.host.p11ObservationRefs.find(
      (observation) => observation.invocation.operation_id === operationId,
    );
    const captured = captureApprovedObservation(
      {
        invocation: {
          operation_id: operationId,
          task_id: taskId,
          run_id: this.host.engineRunId,
          turn_id: turnId,
          attempt_id: operationId,
        },
        sections: [{ channel: 'stdout', content: result.observation }],
        ...(result.admittedProjectRead === true && result.index === meta.index &&
          (action.type === 'read_file' || action.type === 'read_range')
          ? { admitted_project_read: true as const } : {}),
        execution_status: logEntry?.exit_code === 0 || logEntry?.exit_code === undefined ? 'succeeded' : 'failed',
        permitted_principals: ['agent:main'],
        data_policy: {
          approved: true,
          policy_version: 'babel-chat-model-readable-v1',
          redaction_policy_version: 'babel-chat-redaction-v1',
        },
        ...(previousObservation ? { previous_observation: previousObservation } : {}),
      },
      {
        storage_root: join(this.host.engineRunDir, 'observations'),
        clock: () => new Date().toISOString(),
        policy: { durability: 'fsync_file_and_dir' },
      },
    );
    if (captured.status === 'captured') {
      this.host.p11ObservationRefs = [
        ...this.host.p11ObservationRefs.filter(
          (observation) => observation.observation_id !== captured.observation.observation_id,
        ),
        captured.observation,
      ];
      (this.host.parity.authorizedObservationIds ??= new Set()).add(captured.observation.observation_id);
    } else {
      this.host.p11ObservationCaptureIssues.push(
        captured.status === 'blocked' ? captured.reason : captured.reason,
      );
    }
  }

  buildP11Sources(
    routeOverride?: NonNullable<LiveOperationalSourcesV1['route']>,
  ): LiveOperationalSourcesV1 | null {
    const authority = this.host.parity.liveAuthority;
    const allowance = this.host.taskAllowance;
    const latestInput = [...this.host.parity.sessionEvents.events]
      .reverse()
      .find((event) => event.kind === 'model_input_receipt');
    const route = routeOverride ?? (
      latestInput && latestInput.kind === 'model_input_receipt'
        ? {
            compiled_request_identity: latestInput.body_digest ?? latestInput.input_digest,
            tool_profile: this.host.shouldUseTextTools() ? 'text-tools' : 'native-tools',
            model_route: `${latestInput.provider}:${latestInput.sent_model_id}`,
          }
        : null
    );
    if (!authority || !allowance || !route) {
      return null;
    }
    const interrupted = interruptedToolRecoveries(this.host.parity.sessionEvents).map((item) => ({
      handle_id: item.idempotencyKey,
      kind: item.toolName.includes('sub_agent') || item.toolName.includes('child') ? 'child' as const : 'operation' as const,
      state: item.state === 'TOOL_OUTCOME_UNKNOWN' ? 'indeterminate' as const : 'pending' as const,
    }));
    const workingState = {
      current_hypothesis:
        this.host.workingState.currentHypothesis || this.host.workingState.goal || 'active chat context',
      unresolved_failures: [
        ...(this.host.workingState.failureSurface?.errorSignature
          ? [this.host.workingState.failureSurface.errorSignature]
          : []),
        ...this.host.workingState.openQuestions,
      ],
      next_experiment: this.host.workingState.nextExperiment || 'continue the current controller step',
    };
    // Staleness is re-derived from evidence, not the conservative one-way
    // flag: an unproven-but-benign tool (no-op rewrite, `cat` via run_command)
    // permanently flags the receipt stale, which would deadlock the turn at
    // this boundary (no install ⇒ no dispatch ⇒ no chance to re-verify). The
    // receipt's own bound revision scope is recomputed here; only a receipt
    // whose bound scope still matches the live workspace is treated as live.
    const verifierReceipt = this.host.lastVerifierReceipt;
    const currency = this.host.options.projectRoot ? evaluateChatVerifierReceiptCurrencySync(
      this.host.options.projectRoot,
      verifierReceipt,
    ) : null;
    const receiptStale = currency
      ? currency.stale
      : verifierReceipt?.stale === true;
    const receipts = verifierReceipt
      ? [
          {
            receipt_id: verifierReceipt.receiptId ?? `receipt:${verifierReceipt.command}`,
            identity: verifierReceipt.verifierId ?? verifierReceipt.command,
            scope: verifierReceipt.scope ?? 'unknown',
            stale: receiptStale,
            bound_revision: verifierReceipt.boundRevision?.compositeTreeHash ?? null,
            current_for_bound_scope: currency ? !currency.stale : null,
            exit_code: verifierReceipt.exit_code,
          },
        ]
      : [];
    const observations = this.host.p11ObservationRefs.map((observation) => ({
      observation_id: observation.observation_id,
      payload_sha256: observation.payloads[0]?.sha256 ?? '',
      authorized: this.host.parity.authorizedObservationIds?.has(observation.observation_id) === true,
    }));
    return {
      resumed: this.host.options.resumeExisting === true,
      task_contract: {
        goal: authority.taskContract.goal,
        acceptance_clause_ids: authority.taskContract.acceptance.map((item) => item.id),
        contract_hash: authority.taskContract.contract_hash,
      },
      working_state: workingState,
      workspace: null,
      receipts,
      budget: {
        owner: allowance.taskOwnerId,
        remaining_allowance: Math.max(0, allowance.grant.turnCap - allowance.consumed.turns),
        cancellation_owner: allowance.taskOwnerId,
      },
      pending: interrupted,
      route,
      observations,
      observation_manifest: this.host.p11ObservationRefs,
      authorized_observation_ids: [...(this.host.parity.authorizedObservationIds ?? [])],
      observation_recovery_issues: [...this.host.p11ObservationCaptureIssues],
      legacy_observation_refs: [],
    };
  }

  /**
   * Structured reason for the most recent refused context-checkpoint install.
   * Set on every install attempt, cleared on entry; reason codes only — never
   * credentials or provider payloads. The refusal boundary previously
   * collapsed every blocked path to `false`, which made captured failures
   * (e.g. chat-a3e9f0b63ef8 seq 655-663) impossible to triage after the run.
   */
  static readonly INSTALL_BLOCK_CODES = [
    'sources_unavailable',
    'owner_unavailable',
    'prepare_blocked',
    'owner_changed',
    'install_blocked',
  ] as const;

  private noteP11InstallBlock(code: string, details: string[]): void {
    this.host.p11InstallBlock = {
      code,
      details: details
        .filter((d) => d.length > 0)
        .slice(0, 8)
        .map((d) => (d.length > 200 ? `${d.slice(0, 197)}…` : d)),
    };
  }

  async installP11ContextCheckpoint(
    routeOverride?: NonNullable<LiveOperationalSourcesV1['route']>,
  ): Promise<boolean> {
    this.host.p11InstallBlock = null;
    const sources = this.host.buildP11Sources(routeOverride);
    if (!sources) {
      const missing = [
        !this.host.parity.liveAuthority ? 'live_authority' : null,
        !this.host.taskAllowance ? 'task_allowance' : null,
        !(routeOverride ?? null) ? 'route_identity' : null,
      ].filter((item): item is string => item !== null);
      this.noteP11InstallBlock('sources_unavailable', missing);
      return false;
    }
    // A5 fence: the claimed owner is THIS engine's own admitted identity
    // (admitted ∩ durable, see currentP11Owner) — never a fresh read that
    // would validate itself. A losing/superseded engine resolves null here.
    const owner = this.currentP11Owner();
    if (!owner || !this.host.parity.admissionStore) {
      const claim = this.host.activeAdmissionClaim;
      this.noteP11InstallBlock(
        'owner_unavailable',
        [
          !this.host.parity.admissionStore ? 'admission_store_missing' : null,
          !claim ? 'admission_claim_missing' : null,
          claim?.settled ? 'admission_claim_settled' : null,
        ].filter((item): item is string => item !== null),
      );
      return false;
    }
    // Same checkpoint id / epoch / lineage derivation as the R1/T5 candidate
    // prepare (p11CheckpointPreparationInput), now with the REAL compiled
    // request identity computed from this turn's rebuilt messages.
    const membership = this.host.parity.authorizedObservationIds;
    const manifest = sources.observation_manifest ?? [];
    if (!membership || manifest.length !== membership.size ||
        manifest.some(ref => !membership.has(ref.observation_id))) {
      this.noteP11InstallBlock('prepare_blocked', ['observation_manifest_incomplete']);
      return false;
    }
    const prepared = prepareConversationCheckpoint(this.p11CheckpointPreparationInput(owner, sources));
    if (prepared.status !== 'prepared') {
      this.noteP11InstallBlock('prepare_blocked', [
        ...prepared.reasons,
        ...(prepared.population?.errors ?? []),
      ]);
      return false;
    }
    const previous = this.host.parity.contextCheckpoint;
    // Durable re-read: the installer's claimed (admitted) identity must still
    // match the owner row of record before the checkpoint may install.
    const ownerNow = this.host.parity.admissionStore.readOwner(owner.threadId);
    if (!ownerNow) {
      this.noteP11InstallBlock('owner_changed', ['owner_row_missing']);
      return false;
    }
    if (ownerNow.generation !== owner.generation || ownerNow.token !== owner.token) {
      this.noteP11InstallBlock('owner_changed', [
        `generation ${ownerNow.generation} vs claimed ${owner.generation}`,
        ownerNow.token !== owner.token ? 'token_mismatch' : '',
      ]);
      return false;
    }
    const installPortErrors: string[] = [];
    const strictCheckpoint: typeof checkpointParityEventLogStrict =
      this.strictCheckpointPort ?? checkpointParityEventLogStrict;
    const committed = await installContextCheckpoint(prepared, {
      currentOwner: {
        threadId: ownerNow.threadId,
        generation: ownerNow.generation,
        token: ownerNow.token,
      },
      requireInstalledLineage: true,
      authorizedObservationIds: [...(this.host.parity.authorizedObservationIds ?? [])],
      lineageEvidence: {
        threadEvents: this.host.parity.eventLog.events,
        sessionEvents: this.host.parity.sessionEvents.events,
      },
      readCurrentOwner: () => {
        const current = this.host.parity.admissionStore?.readOwner(owner.threadId) ?? null;
        return current
          ? { threadId: current.threadId, generation: current.generation, token: current.token }
          : null;
      },
      install: async (checkpoint, _owner, assertOwnerCurrent) => {
        this.host.parity.contextCheckpoint = checkpoint;
        const attempt = async (): Promise<PersistenceReceipt> =>
          strictCheckpoint(this.host.parity, this.host.engineRunDir, {
            ...(assertOwnerCurrent ? { assertOwnerCurrent } : {}),
          });
        // One bounded re-commit: a blocked strict batch has already restored
        // the durable primaries and memory cursors, and every attempt re-runs
        // the owner fence — a transient sharing violation on one artifact must
        // not permanently strand an otherwise-valid installed authority.
        let receipt = await attempt();
        if (receipt.status !== 'committed') {
          // Attempt 2 begins with recoverCheckpointArtifacts: a blocked batch
          // (including a mid-rollback interruption) is restored to the
          // pre-batch durable state before restaging. If even the recovery is
          // blocked, this attempt fails and the install refuses honestly;
          // disk and memory authority can then only be reconciled by cold
          // resume validation, never by an in-memory overwrite.
          installPortErrors.unshift(receipt.error ?? 'checkpoint persistence blocked');
          receipt = await attempt();
        }
        if (receipt.status !== 'committed') {
          if (previous) this.host.parity.contextCheckpoint = previous;
          else delete this.host.parity.contextCheckpoint;
          installPortErrors.unshift(receipt.error ?? 'checkpoint persistence blocked');
          throw new Error(receipt.error ?? 'checkpoint persistence blocked');
        }
      },
    });
    if (committed.status !== 'installed') {
      this.noteP11InstallBlock(
        committed.reasons.includes('stale_owner') ? 'owner_changed' : 'install_blocked',
        [...installPortErrors, ...committed.reasons],
      );
      return false;
    }
    return true;
  }

  /** Load current durable membership before projecting restored session state. */
  loadObservationMembership(sessionDir: string = this.host.engineRunDir): void {
    const membership = loadLiveObservationMembership(
      sessionDir, this.host.parity.eventLog.thread_id,
    );
    if (membership) this.host.parity.authorizedObservationIds = membership;
    else delete this.host.parity.authorizedObservationIds;
  }

  private isSettledObservationForTask(observation: ObservationRefV1, taskId: string | undefined): boolean {
    const { invocation } = observation;
    if (
      invocation.run_id !== this.host.engineRunId ||
      invocation.task_id !== taskId ||
      invocation.attempt_id !== invocation.operation_id ||
      observation.observation_id !== deriveObservationId(invocation)
    ) return false;

    const events = this.host.parity.sessionEvents.events;
    const belongsToInvocation = (event: SessionEventLog['events'][number]) =>
      'tool_call_id' in event && event.turn_id === invocation.turn_id &&
      event.tool_call_id === invocation.operation_id &&
      'idempotency_key' in event && event.idempotency_key === invocation.operation_id;
    return events.some(event =>
      event.kind === 'user_submitted' && event.turn_id === invocation.turn_id && event.task_id === taskId,
    ) && events.some(event => {
      if (!belongsToInvocation(event)) return false;
      if (event.kind === 'tool_completed' || event.kind === 'tool_failed') return event.preDispatchNoEffect !== true;
      // A cached/limited read returns controller feedback without entering the
      // tool. Its durable result is recoverable context, never proof that a new
      // read or effect executed. Unknown physical outcomes still fail closed.
      return event.kind === 'tool_cancelled' && event.recovery_state === 'TOOL_NOT_STARTED' &&
        event.effect_class === 'read_only' &&
        !events.some(candidate => candidate.kind === 'tool_started' && belongsToInvocation(candidate)) &&
        this.host.parity.eventLog.events.some(result => result.kind === 'tool_result' &&
          result.turn_id === invocation.turn_id && result.tool_call_id === invocation.operation_id &&
          result.tool_name === event.tool_name && !result.context_copy);
    });
  }

  private hasUnauthorizedSettledObservation(
    sessionDir: string,
    membership: ReadonlySet<string>,
    observationGovernedHistory: boolean,
  ): boolean {
    const taskId = this.host.parity.liveAuthority?.taskContract.task_id;
    if (!taskId) return false;
    const events = this.host.parity.sessionEvents.events;
    const turns = new Set(events.flatMap(event =>
      event.kind === 'user_submitted' && event.task_id === taskId ? [event.turn_id] : [],
    ));
    const toolResults = new Set(this.host.parity.eventLog.events.flatMap(event =>
      event.kind === 'tool_result' && !event.context_copy && event.content
        ? [JSON.stringify([event.turn_id, event.tool_call_id])] : [],
    ));
    return events.some(event => {
      if ((event.kind !== 'tool_completed' && event.kind !== 'tool_failed') ||
          event.turn_id === null || !turns.has(event.turn_id) || event.preDispatchNoEffect === true) return false;
      const id = deriveObservationId({
        run_id: this.host.engineRunId,
        task_id: taskId,
        turn_id: event.turn_id,
        operation_id: event.idempotency_key,
        attempt_id: event.idempotency_key,
      });
      // Raw result text can outlive both the authorization and the ref file.
      // Do not send it during cold continuation of observation-governed history.
      return !membership.has(id) && (
        (observationGovernedHistory && toolResults.has(JSON.stringify([event.turn_id, event.tool_call_id]))) ||
        hasStoredObservationReference(join(sessionDir, 'observations'), id)
      );
    });
  }

  /**
   * Authoritative context-authority hydration — the single path used by every
   * resume/construction entrypoint. Loads `context-checkpoint.json`, requires
   * the durable owner and installed lineage to validate, independently
   * re-authorizes the observation manifest against durable session membership,
   * and only then promotes the checkpoint to provider context. A checkpoint
   * superseded by later valid evidence stays inert. An unreadable, corrupt, or
   * incompatible checkpoint blocks execution while leaving history inspectable.
   */
  hydrateInstalledContextAuthority(sessionDir: string = this.host.engineRunDir): {
    applied: boolean;
    issues: string[];
  } {
    this.loadObservationMembership(sessionDir);
    delete this.host.parity.contextCheckpoint;
    this.host.p11ObservationRefs = [];
    this.host.p11ObservationCaptureIssues = [];
    const membership = this.host.parity.authorizedObservationIds;
    const authorizedObservationIds = [...(membership ?? [])];
    const checkpointPath = join(sessionDir, "context-checkpoint.json");
    const issues: string[] = [];
    let validCheckpoint: ContextCheckpoint | undefined;
    let observationGovernedHistory = existsSync(join(sessionDir, 'observations'));
    try {
      if (existsSync(checkpointPath)) {
        const checkpoint = JSON.parse(readFileSync(checkpointPath, "utf8")) as ContextCheckpoint;
        const threadId = this.host.parity.eventLog.thread_id;
        observationGovernedHistory ||= checkpoint?.schema_version === 2 && checkpoint.threadId === threadId;
        const authority = this.host.parity.liveAuthority;
        const contract = checkpoint?.taskContractReference;
        const predecessor = authority?.taskObjectiveLifecycle?.objectives
          .flatMap(objective => objective.taskModeHistory?.revisions ?? [objective.taskContract])
          .find(revision => revision.contract_hash === contract && revision.task_id !== authority.taskContract.task_id);
        // A different, durably retained objective no longer owns the active
        // membership. Check its manifests against past physical settlements,
        // solely to recognize obsolete state; never recover those captures.
        const historicalIds = predecessor && Array.isArray(checkpoint?.observation_manifest) &&
          checkpoint.observation_manifest.every(ref => this.isSettledObservationForTask(ref, predecessor.task_id))
          ? checkpoint.observation_manifest.map(ref => ref.observation_id)
          : undefined;
        const currentOwner = this.host.parity.admissionStore?.readOwner(threadId) ?? null;
        const supersededOwner = currentOwner !== null && checkpoint?.owner?.threadId === threadId &&
          Number.isSafeInteger(checkpoint.owner.generation) && checkpoint.owner.generation < currentOwner.generation;
        const coldResume = validateContextCheckpoint(checkpoint, {
          expectedThreadId: threadId,
          currentOwner,
          requireInstalledLineage: true,
          authorizedObservationIds: historicalIds ?? authorizedObservationIds,
          lineageEvidence: {
            threadEvents: this.host.parity.eventLog.events,
            sessionEvents: this.host.parity.sessionEvents.events,
          },
        });
        if (coldResume.status !== 'valid') {
          issues.push(coldResume.reasons.join("; "));
          // The validator identifies newer committed lineage. An empty
          // checkpoint manifest can also legitimately predate a durable tool
          // capture, but the tail below must prove every newly authorized ref.
          // The newer durable owner can rebuild from settlements. Never load
          // its predecessor's payload, or tolerate a wrong same-generation token.
          const superseded = coldResume.reasons.every(reason => reason === 'lineage_superseded' ||
            (reason === 'stale_owner' && supersededOwner) ||
            (reason === 'observation_manifest_incomplete' &&
              Array.isArray(checkpoint?.observation_manifest) && checkpoint.observation_manifest.length === 0 &&
              authorizedObservationIds.length > 0));
          if (!superseded) {
            this.host.p11ObservationCaptureIssues = ['installed_context_checkpoint_invalid'];
            return { applied: false, issues };
          }
        }
        if (contract === authority?.taskContract.contract_hash) {
          if (coldResume.status === 'valid') validCheckpoint = checkpoint;
        } else if (historicalIds !== undefined || authority?.taskModeHistory?.revisions.some(revision => revision.contract_hash === contract) ||
            authority?.taskObjectiveLifecycle?.objectives.some(objective =>
              objective.taskContract.contract_hash === contract ||
              objective.taskModeHistory?.revisions.some(revision => revision.contract_hash === contract))) {
          issues.push('task_contract_superseded');
        } else {
          this.host.p11ObservationCaptureIssues = ['installed_context_checkpoint_contract_unknown'];
          return { applied: false, issues: [...issues, ...this.host.p11ObservationCaptureIssues] };
        }
      }
    } catch (err) {
      issues.push(err instanceof Error ? err.message : String(err));
      this.host.p11ObservationCaptureIssues = ['installed_context_checkpoint_unreadable'];
      return { applied: false, issues };
    }
    if (!membership ||
        this.hasUnauthorizedSettledObservation(sessionDir, membership, observationGovernedHistory)) {
      this.host.p11ObservationCaptureIssues = ['observation_membership_unavailable'];
      return { applied: false, issues: [...issues, ...this.host.p11ObservationCaptureIssues] };
    }

    // A stop can leave a newer durable tool tail or compaction commit than
    // the pre-provider checkpoint names. Recover references independently and
    // leave installation to the next live admitted owner.
    const checkpointIds = new Set(validCheckpoint?.observation_manifest.map(ref => ref.observation_id));
    const recoveryIssues: string[] = [];
    const recovered: ObservationRefV1[] = [];
    for (const observationId of authorizedObservationIds) {
      try {
        const resolved = resolveObservation(observationId, {
          principal_id: "agent:main",
          authorized_observation_ids: authorizedObservationIds,
        }, {
          storage_root: join(sessionDir, "observations"),
          clock: () => new Date().toISOString(),
          policy: { durability: "none" },
        });
        if (resolved.status !== 'resolved') {
          recoveryIssues.push(`observation ${observationId} unavailable: ${resolved.reason}`);
        } else if (!checkpointIds.has(observationId) && !this.isSettledObservationForTask(
          resolved.observation, this.host.parity.liveAuthority?.taskContract.task_id,
        )) {
          recoveryIssues.push(`observation ${observationId} has no matching durable tool settlement in the current task`);
        } else {
          recovered.push(resolved.observation);
        }
      } catch {
        recoveryIssues.push(`observation ${observationId} has an invalid durable reference`);
      }
    }
    if (recoveryIssues.length > 0) {
      this.host.p11ObservationCaptureIssues = recoveryIssues;
      return { applied: false, issues: [...issues, ...recoveryIssues] };
    }
    this.host.p11ObservationRefs = recovered;
    if (!validCheckpoint || checkpointIds.size !== membership.size) return { applied: false, issues };
    this.host.parity.contextCheckpoint = validCheckpoint;
    return { applied: true, issues };
  }

}
