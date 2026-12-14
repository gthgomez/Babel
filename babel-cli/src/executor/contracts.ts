import type { TerminalOutcome } from '../schemas/agentContracts.js'
import type { CriterionCompletionRequestV1 } from '../authority/criterionCompletion.js'
import type { CriterionEvidenceResultV1 } from '../evidence/evidenceGraph.js'

/** Version of the shared executor contracts persisted in session metadata. */
export const EXECUTOR_CONTRACT_VERSION = 'executor-contract-v1' as const

/** Version of the canonical event stream consumed by executor controllers. */
export const EXECUTOR_EVENT_SCHEMA_VERSION = 1 as const

/** Version of the shared executor-kernel dependency boundary. */
export const EXECUTOR_KERNEL_VERSION = 'executor-kernel-v1' as const

/** Product execution modes with intentionally different controllers. */
export type BabelMode = 'chat' | 'plan' | 'deep'

/** Policy owned by a mode controller and enforced by the shared substrate. */
export interface ModePolicy {
  mode: BabelMode
  mutationPolicy: 'normal' | 'read_only' | 'governed'
  approvalPolicy: 'interactive' | 'handoff_required' | 'stage_gated'
  completionPolicy: 'executor' | 'plan_artifact' | 'proof_carrying'
}

/** External harness adapter bound to a protocol-host thread (own-CLI ACP path). */
export type HarnessAdapterBinding =
  | 'babel-native'
  | 'command-code'
  | 'opencode'
  | 'claude-code'

/** Durable descriptor sufficient to reconstruct a server-owned session. */
export interface SessionDescriptor {
  schemaVersion: number
  threadId: string
  projectRoot: string
  mode: BabelMode
  provider: string
  model: string
  policyProfile: string
  createdAt: string
  kernelVersion: string
  contractVersion: string
  task?: string
  /** When set, turns execute through the named harness adapter instead of native ChatEngine. */
  harness_adapter_id?: HarnessAdapterBinding
  /** Vendor-native session id (ACP sessionId for Command Code). */
  harness_native_session_id?: string
  /** Owned child-process generation for fencing stale controller epochs. */
  harness_process_generation?: number
  /** Effective provider/model profile pinned for this harness run. */
  harness_provider_profile?: string
  harness_model_profile?: string
  /** User-owned Claude config root (frozen at admission). */
  harness_config_root?: string
  harness_project_policy_root?: string
  /** Opaque credential reference (resolved only after admission). */
  harness_credential_ref?: string
  /** Frozen admission tuple digest for resume compatibility. */
  harness_admission_digest?: string
}

/** In-process conversation descriptor; legacy project protocol stays unchanged. */
export type ExecutionSessionDescriptor = SessionDescriptor | (Omit<SessionDescriptor, 'projectRoot'> & {
  projectRoot: null
  executionScope: {kind:'conversation'}
})

/** Classification used to decide whether an interrupted effect is safe to reconcile. */
export type ToolEffectClass =
  | 'read_only'
  | 'idempotent'
  | 'reconcilable_mutation'
  | 'non_idempotent_local_effect'
  | 'external_side_effect'

/** Identity of the workspace state to which evidence is bound. */
export interface WorkspaceRevisionIdentity {
  gitCommitHash: string | null
  compositeTreeHash: string
  fileHashes: Record<string, string>
  capturedAt: number
  /** False when the snapshot hit a file cap or omitted unreadable paths. */
  snapshotComplete?: boolean
}

/** Runtime-authoritative sources that may grant verifier authority. */
export const VERIFIER_AUTHORITY_SOURCES = [
  'project_discovery',
  'dataset_contract',
  'explicit_user_command',
  'built_in_runner',
] as const

/** Source that granted verifier authority. */
export type VerifierAuthoritySource = (typeof VERIFIER_AUTHORITY_SOURCES)[number]

/** Unresolved provenance used before authority has been established. */
export type UnresolvedVerifierAuthoritySource = VerifierAuthoritySource | 'unknown'

/** Runtime guard for canonical verifier authority provenance. */
export function isVerifierAuthoritySource(value: unknown): value is VerifierAuthoritySource {
  return typeof value === 'string' &&
    (VERIFIER_AUTHORITY_SOURCES as readonly string[]).includes(value)
}

/** Structured verifier command after authority resolution. */
export interface StructuredVerifierCommand {
  verifierId: string
  executable: string
  args: string[]
  authoritySource: UnresolvedVerifierAuthoritySource
  displayCommand: string
}

/** Frozen host execution facts. Environment values themselves must never be persisted. */
export interface VerifierExecutionContext {
  workspaceRoot: string
  taskId: string
  contractHash: string
  workingDirectory: string
  environmentFingerprint: string
  targetSelectors: readonly string[]
  resolvedExecutable?: string
}

/** Durable host event order, independent of wall time and ledger position. */
export interface VerifierEventOrder {
  sessionId: string
  seq: number
}

/** Current host owner of completion evidence. */
export interface VerifierEvidenceOwner {
  workspaceRoot: string
  taskId: string
  contractHash: string
  sessionId: string
}

/** An explicit verifier obligation, bound by the host rather than its receipt. */
export interface RequiredVerifierRecord {
  command: string
  executionContext: VerifierExecutionContext
  requiredScope: 'full_suite' | 'targeted'
  greenRequired: boolean
}

/** Revision-bound verifier evidence used by completion decisions. */
export interface ExecutorVerifierReceipt {
  /** Captured evidence retained independently of selected green proof. */
  summary?: string
  executionContext?: VerifierExecutionContext
  order?: VerifierEventOrder
  argv?: string[]
  working_directory?: string
  environment_policy?: string
  target?: string
  receiptId: string
  verifierId?: string
  command: string
  exitCode: number
  authority: boolean
  authoritySource: VerifierAuthoritySource
  boundRevision: WorkspaceRevisionIdentity
  capturedAt: number
  stale: boolean
  staleReason?: string
  scope?: 'full_suite' | 'targeted' | 'smoke' | 'property' | 'security'
  tests_total?: number
  tests_passed?: number
  tests_failed?: number
  tests_skipped?: number
}

/** Input used by the shared completion authority. */
export interface ExecutorCompletionInput {
  mode: BabelMode
  requestedOutcome: TerminalOutcome | 'PLAN_COMPLETE'
  hasWrite: boolean
  verificationPolicy: 'none' | 'required' | 'strict'
  requiredVerifiers?: readonly RequiredVerifierRecord[]
  verifierOwner?: VerifierEvidenceOwner
  /** Live host recheck, distinct from historical workspaceRevision metadata. */
  currentReceiptRevisionHashes?: Readonly<Record<string, string>>
  currentWorkspaceRevisionHash?: string
  lastVerifierReceipt?: ExecutorVerifierReceipt | null
  requiredVerifierCommands?: readonly string[] | null
  executedVerifierLedger?: readonly ExecutorVerifierReceipt[] | null
  verifierEvidenceErrors?: readonly string[] | null
  /**
   * Host final-revision witness (`final-revision-v1`). A stale or unproven
   * witness forbids a verified or no-change success; it never deletes user bytes.
   */
  finalRevision?: import('../authority/finalRevision.js').FinalRevisionWitnessV1 | null
  /**
   * Host declaration that a project-scoped NO_CHANGE conclusion must carry a
   * current byte witness. Defaults to true; only an ambient read-only answer
   * that makes no worktree claim may set false explicitly.
   */
  finalRevisionRequired?: boolean
  /** Require governed acceptance for an already-satisfied implementation. Defaults
   * to true with a task contract. An advisory answer makes no such claim. */
  requireNoChangeAcceptance?: boolean
  toolCallLog: {
    tool: string
    target: string
    error?: string
    exit_code?: number
    stale?: boolean
    mutation_paths?: string[]
    effect_status?: import('../agent/mutationTools.js').MutationEffectStatus
    effect_scope?: import('../agent/mutationTools.js').MutationEffectScope
    retry_forbidden?: boolean
    preDispatchNoEffect?: true
    read_revision_hash?: string
    verifierExecuted?: boolean
    processExecuted?: boolean
    processCompleted?: boolean
    simulated?: boolean
  }[]
  proof?: { compliant: boolean; errors?: string[] }
  /** Opaque per-engine authority plus the current accepted task/run/project. */
  acceptance?: CriterionCompletionRequestV1 | undefined
  workspaceRevision?: WorkspaceRevisionIdentity
  evidenceRefs?: string[]
}

/** Durable decision made by the shared completion authority. */
export interface CompletionDecision {
  /** Independent delivery facts; these do not change completion or permission decisions. */
  delivery?: import('./deliveryStatus.js').DeliveryStatus
  requestedOutcome: TerminalOutcome | 'PLAN_COMPLETE'
  finalOutcome: TerminalOutcome | 'PLAN_COMPLETE'
  allowed: boolean
  reason: string
  workspaceRevision?: WorkspaceRevisionIdentity
  evidenceRefs: string[]
  policyVersion: string
  /** Current authoritative required check that failed without a recorded write. */
  requiredVerifierFailure?: { command: string; exitCode: number }
  /** Host final-revision proof attached to this decision, when evaluated. */
  finalRevision?: import('../authority/finalRevision.js').FinalRevisionWitnessV1
  /** Paths changed after the accepted proof; surfaced, never deleted. */
  stalePaths?: string[]
  /** Non-authoritative per-criterion report, separate from the terminal decision. */
  acceptanceEvidence?: CriterionEvidenceResultV1[]
  acceptanceEvidenceOmitted?: number
}

/** Canonical event categories shared by controllers and transports. */
export type CanonicalEventKind =
  | 'session'
  | 'turn'
  | 'tool'
  | 'mutation'
  | 'progress'
  | 'verifier'
  | 'completion'
  | 'recovery'

/** Transport-neutral event envelope for replay, TUI, and protocol adapters. */
export interface CanonicalExecutorEvent {
  schemaVersion: typeof EXECUTOR_EVENT_SCHEMA_VERSION
  eventId: string
  sessionId: string
  turnId: string | null
  seq: number
  ts: string
  kind: CanonicalEventKind
  type: string
  payload: Record<string, unknown>
}

/** Returns the fixed mode policy for a product mode. */
export function modePolicyFor(mode: BabelMode): ModePolicy {
  if (mode === 'plan') {
    return {
      mode,
      mutationPolicy: 'read_only',
      approvalPolicy: 'handoff_required',
      completionPolicy: 'plan_artifact',
    }
  }

  if (mode === 'deep') {
    return {
      mode,
      mutationPolicy: 'governed',
      approvalPolicy: 'stage_gated',
      completionPolicy: 'proof_carrying',
    }
  }

  return {
    mode,
    mutationPolicy: 'normal',
    approvalPolicy: 'interactive',
    completionPolicy: 'executor',
  }
}

/** Classifies a tool effect before execution so recovery can be conservative. */
export function classifyToolEffect(toolName: string): ToolEffectClass {
  const normalized = toolName.trim().toLowerCase()

  if (new Set([
    'read_file',
    'file_read',
    'list_dir',
    'directory_list',
    'grep',
    'glob',
    'semantic_search',
    'git_context',
    'workspace_map',
    'read_range',
    'read_artifact',
  ]).has(normalized)) {
    return 'read_only'
  }

  if (new Set(['test_run', 'test', 'pytest']).has(normalized)) {
    return 'idempotent'
  }

  if (new Set([
    'write_file',
    'file_write',
    'apply_patch',
    'str_replace',
    'edit_file',
  ]).has(normalized)) {
    return 'reconcilable_mutation'
  }

  if (new Set(['run_command', 'shell_exec', 'await_command']).has(normalized)) {
    return 'non_idempotent_local_effect'
  }

  return 'external_side_effect'
}
