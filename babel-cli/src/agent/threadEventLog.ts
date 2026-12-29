/**
 * Durable versioned event log and exact resume.
 *
 * Persist all agent events with thread_id, turn_id, item_id, and tool_call_id.
 * Resume rebuilds ProviderMessage[] from typed events + compaction capsules
 * so no tool result is dropped and tools are not re-executed for lost history.
 */

import { createHash, randomUUID } from 'node:crypto';
import {normalizeChatExecutionScope} from './chatExecutionScope.js';
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { checkedFileBytes } from '../utils/checkedFileRead.js'
import { readCheckedJournalText } from './journalRead.js';
import { join, resolve } from 'node:path';
import type { ProviderMessage, ProviderToolCall } from '../runners/base.js';
import { withoutPrivateProviderThought } from '../runners/providerMessages.js';
import type { ContextCheckpoint } from '../runtime/contextCheckpoints.js';
import type { TerminalOutcome } from '../schemas/agentContracts.js';
import { writeCheckpointFileSync } from '../utils/atomicCheckpointFile.js';
import {assertTaskAttemptBinding,type TaskAttemptBinding} from './taskObjectiveLifecycle.js';
import {isTaskAcceptanceDescriptor,type TaskAcceptanceDescriptorV1} from './taskAcceptanceRevision.js';
import {sha256Canonical} from '../acceptance/canonical.js';
import { isDirectedArtifactDestination } from '../utils/relative-edit-scope.js';
import {isVerificationDecisionReply,type VerificationDecisionReplyV1} from './verificationDecisionApproval.js';

export const THREAD_EVENT_LOG_VERSION = 1 as const;

export interface ThreadDecisionContext {
  question: string;
  options: readonly string[];
  impact: string;
}

/** Completed answers replay verbatim. Pending choices replay only their structured context. */
export type ThreadTerminalResponse =
  | { kind: 'answer'; content: string; decision_context?: ThreadDecisionContext }
  | { kind: 'error'; content: string };

/** A present-but-invalid durable log must never be downgraded to legacy resume. */
export class ThreadEventLogRestoreError extends Error {
  readonly code = 'THREAD_EVENT_LOG_INVALID' as const;

  constructor(path: string, cause: unknown) {
    super(`Cannot restore thread event log at ${path}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'ThreadEventLogRestoreError';
  }
}

export type ThreadEventKind =
  | 'task_acceptance_amended'
  | 'task_attempt_admitted'
  | 'turn_started'
  | 'user_message'
  | 'assistant_message'
  | 'assistant_tool_calls'
  | 'tool_result'
  | 'compaction_capsule'
  | 'compaction_summary'
  | 'policy_decision'
  | 'approval'
  | 'progress'
  | 'turn_ended'
  | 'repo_identity';

export interface ThreadEventBase {
  schema_version: typeof THREAD_EVENT_LOG_VERSION;
  event_id: string;
  thread_id: string;
  turn_id: string;
  item_id: string;
  seq: number;
  ts: string;
  kind: ThreadEventKind;
  /** Compaction reconstruction copy; the original archive event remains retained. */
  context_copy?: true;
}

export type ThreadEvent =
  | (ThreadEventBase & TaskAttemptBinding & {kind:'task_acceptance_amended';submission_event_id:string;admission_event_id:string;input_digest:string;result_contract_id:string;result_contract_hash:string;descriptor_digest:string;descriptor:TaskAcceptanceDescriptorV1})
  | (ThreadEventBase & TaskAttemptBinding & {kind:'task_attempt_admitted';submission_event_id:string;input_digest:string})
  | (ThreadEventBase & {
      kind: 'turn_started';
      task: string;
      model: string;
      provider: string;
      projectRoot: string | null;
      executionScope?: import('./chatExecutionScope.js').ChatExecutionScope;
      policyPreset: string;
      verifier?: string;
      /** P0-C: effective chat task class for this submission (budgets / gates). */
      taskClass?: string;
      /** P0-C: verification policy for this submission. */
      gatePolicy?: string;
      /** P0-C: submission index within the thread. */
      submissionIndex?: number;
      /** P0-C: whether counters continued from prior task. */
      continuedTask?: boolean;
      /** Accepted host inputs, distinct from derived status/counter policy. */
      requestedOperation?: import('../config/chatTaskClass.js').RequestedTaskOperation;
      /** Accepted objective operation; status presentation may be narrower. */
      objectiveOperation?: import('../config/chatTaskClass.js').TaskOperation;
      /** Named artifact ceiling, or null for the explicit path ceiling in the owner request. */
      objectiveDirectedArtifact?: string | string[] | null;
      /** This admission used Default Chat's product-selection interpretation. */
      scopeAppSelection?: true;
      objectiveVerificationFiles?: boolean
      requestedTaskIntent?: import('./turnRuntime.js').TurnTaskIntent;
      requestedContinueTask?: boolean;
      verificationDecisionReply?: VerificationDecisionReplyV1;
      task_id?:string;
      contract_id?:string;
      contract_hash?:string;
      attempt_id?:string;
      /** Durable ownership generation used to fence stale compaction. */
      ownership_generation?: number;
    })
  | (ThreadEventBase & { kind: 'user_message'; content: string; name?: string; provenance?: 'controller' | 'model' | 'mixed'; authoritative?: boolean })
  | (ThreadEventBase & {
      kind: 'assistant_message';
      content: string;
      name?: string;
      provenance?: 'controller' | 'model' | 'mixed';
      authoritative?: boolean;
    })
  | (ThreadEventBase & {
      kind: 'assistant_tool_calls';
      content: string;
      tool_calls: ProviderToolCall[];
    })
  | (ThreadEventBase & {
      kind: 'tool_result';
      tool_call_id: string;
      tool_name: string;
      content: string;
      exit_code?: number;
    })
  | (ThreadEventBase & {
      kind: 'compaction_capsule';
      content: string;
      preserved_tool_call_ids: string[];
      raw_observation_refs?: string[];
      /** Compactions from an older owner are ignored on cold resume. */
      ownership_generation?: number;
    })
  | (ThreadEventBase & {
      kind: 'compaction_summary';
      content: string;
      provenance: 'model';
      authoritative: false;
      /** Summary belongs to the same durable owner generation as its capsule. */
      ownership_generation?: number;
    })
  | (ThreadEventBase & {
      kind: 'policy_decision';
      source: string;
      action: string;
      message: string;
    })
  | (ThreadEventBase & {
      kind: 'approval';
      request_id: string;
      decision: 'deny' | 'allow_once' | 'allow_session' | 'narrow_rule';
      scope?: string;
    })
  | (ThreadEventBase & {
      kind: 'progress';
      hasDelta: boolean;
      deltas: string[];
    })
  | (ThreadEventBase & {
      kind: 'turn_ended';
      /** Omitted when the cause is not established. */
      outcome?: TerminalOutcome;
      status: string;
      /** D03: structured terminal reason survives thread-log persistence/replay. */
      reason_code?: string;
      reason_detail?: string;
      cause_class?: string | null;
      response?: ThreadTerminalResponse;
    })
  | (ThreadEventBase & {
      kind: 'repo_identity';
      projectRoot: string;
      gitHead?: string;
      /**
       * R0-4: advisory filesystem fingerprint of the repository root directory,
       * when the platform exposes one. A DIFFERENCE is strong evidence of a
       * different directory and fails closed; a MATCH is not proof of the same
       * physical repository, because filesystems may reuse an inode after a
       * delete/recreate. The authoritative claim remains canonical-root
       * continuity, not physical identity.
       */
      rootDevice?: number | string;
      rootInode?: number | string;
    });

export interface TurnSnapshot {
  turn_id: string;
  model: string;
  provider: string;
  projectRoot: string | null;
  executionScope?: import('./chatExecutionScope.js').ChatExecutionScope;
  policyPreset: string;
  verifier?: string;
  outcome?: TerminalOutcome;
  approvals: string[];
}

export interface ThreadEventLog {
  schema_version: typeof THREAD_EVENT_LOG_VERSION;
  thread_id: string;
  events: ThreadEvent[];
  nextSeq: number;
}

export function createThreadEventLog(threadId?: string): ThreadEventLog {
  return {
    schema_version: THREAD_EVENT_LOG_VERSION,
    thread_id: threadId ?? randomUUID(),
    events: [],
    nextSeq: 0,
  };
}

function baseFields(
  log: ThreadEventLog,
  turnId: string,
  kind: ThreadEventKind,
): ThreadEventBase {
  const seq = log.nextSeq++;
  return {
    schema_version: THREAD_EVENT_LOG_VERSION,
    event_id: randomUUID(),
    thread_id: log.thread_id,
    turn_id: turnId,
    item_id: `${turnId}:${seq}`,
    seq,
    ts: new Date().toISOString(),
    kind,
  };
}

/**
 * Payload for append — callers pass kind-specific fields + turn_id.
 * (Discriminated-union Omit collapses poorly under exactOptionalPropertyTypes.)
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function appendThreadEvent(
  log: ThreadEventLog,
  event: { turn_id: string; kind: ThreadEventKind } & Record<string, unknown>,
): ThreadEvent {
  const base = baseFields(log, event.turn_id, event.kind);
  const full = { ...event, ...base, kind: event.kind } as ThreadEvent;
  log.events.push(full);
  return full;
}

export function startTurn(
  log: ThreadEventLog,
  input: {
    task: string;
    model: string;
    provider: string;
    projectRoot: string | null;
    executionScope?: import('./chatExecutionScope.js').ChatExecutionScope;
    policyPreset: string;
    verifier?: string;
    taskClass?: string;
    gatePolicy?: string;
    submissionIndex?: number;
    continuedTask?: boolean;
    requestedOperation?: import('../config/chatTaskClass.js').RequestedTaskOperation;
    objectiveOperation?: import('../config/chatTaskClass.js').TaskOperation;
    objectiveDirectedArtifact?: string | string[] | null;
    scopeAppSelection?: true;
    objectiveVerificationFiles?: boolean
    requestedTaskIntent?: import('./turnRuntime.js').TurnTaskIntent;
    requestedContinueTask?: boolean;
    verificationDecisionReply?: VerificationDecisionReplyV1;
    task_id?:string;
    contract_id?:string;
    contract_hash?:string;
    attempt_id?:string;
  },
): string {
  assertTaskAttemptBinding(input);
  if(input.projectRoot===null||input.executionScope)normalizeChatExecutionScope(input);
  const turnId = randomUUID();
  const priorGenerations = log.events
    .filter((event): event is Extract<ThreadEvent, { kind: 'turn_started' }> => event.kind === 'turn_started')
    .map((event) => event.ownership_generation ?? 0);
  const ownershipGeneration = Math.max(0, ...priorGenerations) + 1;
  appendThreadEvent(log, {
    kind: 'turn_started',
    turn_id: turnId,
    task: input.task,
    model: input.model,
    provider: input.provider,
    projectRoot: input.projectRoot,
    ...(input.executionScope?{executionScope:input.executionScope}:{}),
    policyPreset: input.policyPreset,
    ...(input.verifier !== undefined ? { verifier: input.verifier } : {}),
    ...(input.taskClass !== undefined ? { taskClass: input.taskClass } : {}),
    ...(input.gatePolicy !== undefined ? { gatePolicy: input.gatePolicy } : {}),
    ...(input.submissionIndex !== undefined ? { submissionIndex: input.submissionIndex } : {}),
    ...(input.continuedTask !== undefined ? { continuedTask: input.continuedTask } : {}),
    ...(input.requestedOperation !== undefined ? { requestedOperation: input.requestedOperation } : {}),
    ...(input.objectiveOperation !== undefined ? { objectiveOperation: input.objectiveOperation } : {}),
    ...(input.objectiveDirectedArtifact !== undefined ? { objectiveDirectedArtifact: input.objectiveDirectedArtifact } : {}),
    ...(input.scopeAppSelection ? { scopeAppSelection: true as const } : {}),
    ...(input.objectiveVerificationFiles !== undefined ? { objectiveVerificationFiles: input.objectiveVerificationFiles } : {}),
    ...(input.requestedTaskIntent !== undefined ? { requestedTaskIntent: input.requestedTaskIntent } : {}),
    ...(input.requestedContinueTask !== undefined ? { requestedContinueTask: input.requestedContinueTask } : {}),
    ...(input.verificationDecisionReply ? { verificationDecisionReply: input.verificationDecisionReply } : {}),
    ...(input.task_id!==undefined?{task_id:input.task_id,contract_id:input.contract_id!,contract_hash:input.contract_hash!,attempt_id:input.attempt_id!}:{}),
    ownership_generation: ownershipGeneration,
  });
  if(input.projectRoot!==null){
  const rootFingerprint = repoRootFingerprint(input.projectRoot);
  appendThreadEvent(log, {
    kind: 'repo_identity',
    turn_id: turnId,
    projectRoot: input.projectRoot,
    ...(rootFingerprint !== null
      ? { rootDevice: rootFingerprint.device, rootInode: rootFingerprint.inode }
      : {}),
  });
  }
  appendThreadEvent(log, {
    kind: 'user_message',
    turn_id: turnId,
    content: input.task,
    name: 'user_input',
  });
  return turnId;
}

export function endTurn(
  log: ThreadEventLog,
  turnId: string,
  outcome: TerminalOutcome | undefined,
  status: string,
  reason?: { code: string; cause_class: string | null; detail?: string },
  response?: ThreadTerminalResponse,
): void {
  appendThreadEvent(log, {
    kind: 'turn_ended',
    turn_id: turnId,
    ...(outcome !== undefined ? { outcome } : {}),
    status,
    ...(response !== undefined ? { response } : {}),
    ...(reason !== undefined
      ? { reason_code: reason.code, cause_class: reason.cause_class, ...(reason.detail !== undefined ? { reason_detail: reason.detail } : {}) }
      : {}),
  });
}

/** Correct the latest thread turn_ended when terminal settlement could not durably commit. */
export function amendLatestTurnEndedForTurn(
  log: ThreadEventLog,
  turnId: string,
  input: {
    outcome: TerminalOutcome;
    status: string;
    reason: { code: string; cause_class: string | null; detail?: string };
  },
): boolean {
  for (let i = log.events.length - 1; i >= 0; i -= 1) {
    const event = log.events[i];
    if (event?.kind === 'turn_ended' && event.turn_id === turnId) {
      event.outcome = input.outcome;
      if (input.outcome !== 'NEEDS_HUMAN_DECISION' && event.response?.kind === 'answer') delete event.response.decision_context;
      event.status = input.status;
      event.reason_code = input.reason.code;
      if (input.reason.detail !== undefined) event.reason_detail = input.reason.detail;
      else delete event.reason_detail;
      event.cause_class = input.reason.cause_class;
      return true;
    }
  }
  return false;
}

export function recordAssistantToolCalls(
  log: ThreadEventLog,
  turnId: string,
  content: string,
  toolCalls: ProviderToolCall[],
): void {
  appendThreadEvent(log, {
    kind: 'assistant_tool_calls',
    turn_id: turnId,
    content,
    tool_calls: toolCalls.map(withoutPrivateProviderThought),
  });
}

export function recordAssistantMessage(
  log: ThreadEventLog,
  turnId: string,
  content: string,
  options: {
    name?: string;
    provenance?: 'controller' | 'model' | 'mixed';
    authoritative?: boolean;
  } = {},
): void {
  appendThreadEvent(log, {
    kind: 'assistant_message',
    turn_id: turnId,
    content,
    ...(options.name !== undefined ? { name: options.name } : {}),
    ...(options.provenance !== undefined ? { provenance: options.provenance } : {}),
    ...(options.authoritative !== undefined ? { authoritative: options.authoritative } : {}),
  });
}

export function recordUserMessage(
  log: ThreadEventLog,
  turnId: string,
  content: string,
  options: { name?: string; provenance?: 'controller' | 'model' | 'mixed'; authoritative?: boolean } = {},
): void {
  appendThreadEvent(log, {
    kind: 'user_message',
    turn_id: turnId,
    content,
    ...(options.name !== undefined ? {name:options.name} : {}),
    ...(options.provenance !== undefined ? {provenance:options.provenance} : {}),
    ...(options.authoritative !== undefined ? {authoritative:options.authoritative} : {}),
  });
}

export function recordToolResult(
  log: ThreadEventLog,
  turnId: string,
  input: {
    tool_call_id: string;
    tool_name: string;
    content: string;
    exit_code?: number;
  },
): void {
  appendThreadEvent(log, {
    kind: 'tool_result',
    turn_id: turnId,
    tool_call_id: input.tool_call_id,
    tool_name: input.tool_name,
    content: input.content,
    ...(input.exit_code !== undefined ? { exit_code: input.exit_code } : {}),
  });
}

/**
 * Rebuild provider-neutral messages from the durable event log.
 * Compaction capsules replace prior history when present (after the capsule),
 * while complete retained tool cycles that were not re-appended after the
 * capsule are projected from their original durable identities.
 */
export function rebuildProviderMessagesFromEvents(
  log: ThreadEventLog,
  options: {
    systemPrompt?: string;
    upToSeq?: number;
    /** null means no installed root; omission preserves legacy reconstruction. */
    installedContextCheckpoint?: ContextCheckpoint | null;
  } = {},
): ProviderMessage[] {
  const events =
    options.upToSeq === undefined
      ? log.events
      : log.events.filter((e) => e.seq <= options.upToSeq!);

  // Find the latest durable ownership generation. A capsule from an older
  // owner may remain on disk after a failed compensating checkpoint, but it
  // must not regain authority during cold resume.
  const currentOwnershipGeneration = Math.max(
    -1,
    ...events
      .filter((event): event is Extract<ThreadEvent, { kind: 'turn_started' }> => event.kind === 'turn_started')
      .map((event) => event.ownership_generation ?? -1),
  );
  const currentOwnerTurnId = [...events]
    .reverse()
    .find(
      (event): event is Extract<ThreadEvent, { kind: 'turn_started' }> =>
        event.kind === 'turn_started' &&
        (event.ownership_generation ?? -1) === currentOwnershipGeneration,
    )?.turn_id;

  // Find last non-stale compaction capsule — history before it is replaced by capsule content.
  let startIdx = 0;
  let capsuleContent: string | null = null;
  let summaryContent: string | null = null;
  let lastCapsuleEvent: Extract<ThreadEvent, { kind: 'compaction_capsule' }> | null = null;
  let lastCapsuleIdx = -1;
  for (let i = 0; i < events.length; i++) {
    if (
      events[i]!.kind === 'compaction_capsule' &&
      isCurrentCompactionGeneration(
        events[i] as Extract<ThreadEvent, { kind: 'compaction_capsule' }>,
        currentOwnershipGeneration,
        currentOwnerTurnId,
        options.installedContextCheckpoint,
      )
    ) {
      startIdx = i + 1;
      lastCapsuleIdx = i;
      lastCapsuleEvent = events[i] as Extract<ThreadEvent, { kind: 'compaction_capsule' }>;
      capsuleContent = lastCapsuleEvent.content;
    }
  }

  // New logs carry the summary as a sibling advisory event. Legacy logs may
  // contain the old combined marker; split it into assistant context so old
  // model text is never re-promoted to system authority on resume.
  let summaryEvent: Extract<ThreadEvent, { kind: 'compaction_summary' }> | undefined;
  if (options.installedContextCheckpoint !== undefined) {
    const sibling = events[lastCapsuleIdx + 1];
    if (lastCapsuleEvent && sibling?.kind === 'compaction_summary' &&
        sibling.turn_id === lastCapsuleEvent.turn_id &&
        sibling.ownership_generation === lastCapsuleEvent.ownership_generation) {
      summaryEvent = sibling;
    }
  } else {
    summaryEvent = events.slice(lastCapsuleIdx + 1)
      .find((event): event is Extract<ThreadEvent, { kind: 'compaction_summary' }> =>
        event.kind === 'compaction_summary' &&
        (lastCapsuleIdx >= 0
          ? event.ownership_generation === undefined ||
            event.ownership_generation === lastCapsuleEvent?.ownership_generation
          : event.ownership_generation === currentOwnershipGeneration),
      );
  }
  if (summaryEvent) {
    summaryContent = summaryEvent.content;
  } else if (capsuleContent?.includes('\n\n--- compaction_summary ---\n')) {
    const marker = '\n\n--- compaction_summary ---\n';
    const splitAt = capsuleContent.indexOf(marker);
    summaryContent = capsuleContent.slice(splitAt + marker.length);
    capsuleContent = capsuleContent.slice(0, splitAt);
  }

  const messages: ProviderMessage[] = [];
  if (options.systemPrompt) {
    messages.push({ role: 'system', content: options.systemPrompt });
  }
  if (capsuleContent) {
    messages.push({
      role: 'system',
      content: capsuleContent,
      name: 'compaction_capsule',
      provenance: 'controller',
      authoritative: true,
    });
  }
  if (summaryContent) {
    messages.push({
      role: 'assistant',
      content: summaryContent,
      name: 'compaction_summary',
      provenance: 'model',
      authoritative: false,
    });
  }

  // Legacy logs may record preserved_tool_call_ids without re-appending the
  // kept cycles after the capsule. Project those cycles from before the
  // capsule using each assistant's own tool_calls — never the remaining suffix.
  if (lastCapsuleEvent && lastCapsuleIdx >= 0) {
    const postCapsuleToolIds = new Set<string>();
    for (let i = startIdx; i < events.length; i++) {
      const event = events[i]!;
      if (event.kind === 'tool_result' && event.tool_call_id) {
        postCapsuleToolIds.add(event.tool_call_id);
      }
    }
    const missingPreservedIds = new Set(
      (lastCapsuleEvent.preserved_tool_call_ids ?? []).filter((id) => !postCapsuleToolIds.has(id)),
    );
    if (missingPreservedIds.size > 0) {
      const preCapsuleEvents = events.slice(0, lastCapsuleIdx);
      for (const event of preCapsuleEvents) {
        if (event.kind === 'assistant_tool_calls') {
          const matchingCalls = event.tool_calls.filter((call) => missingPreservedIds.has(call.id));
          if (matchingCalls.length > 0) {
            messages.push({
              role: 'assistant',
              content: event.content || 'Using tools…',
              name: 'tool_calls',
              tool_calls: matchingCalls,
            });
          }
        } else if (event.kind === 'tool_result' && missingPreservedIds.has(event.tool_call_id)) {
          messages.push({
            role: 'tool',
            content: event.content,
            tool_call_id: event.tool_call_id,
            name: event.tool_name,
          });
        }
      }
    }
  }

  // WorkingState is a replaceable advisory snapshot. Keep every revision in
  // the durable log for auditability, but project only the latest revision so
  // a live request and a cold reconstruction name the same model-visible
  // snapshot rather than accumulating stale copies.
  let latestWorkingStateIndex = -1;
  for (let i = startIdx; i < events.length; i++) {
    const event = events[i]!;
    if (event.kind === 'assistant_message' && event.name === 'working_state') {
      latestWorkingStateIndex = i;
    }
  }

  // Older sessions recorded proposals before assessment. A settled response
  // supersedes every unnamed draft in that turn, including failed retries.
  const settled = new Set(events.flatMap(event =>
    event.kind === 'turn_ended' && event.response ? [event.turn_id] : []))
  for (let i = startIdx; i < events.length; i++) {
    const e = events[i]!;
    switch (e.kind) {
      case 'user_message':
        messages.push({ role: 'user', content: e.content,
          ...(e.name !== undefined ? { name: e.name } : {}),
          ...(e.provenance !== undefined ? { provenance: e.provenance } : {}),
          ...(e.authoritative !== undefined ? { authoritative: e.authoritative } : {}),
        });
        break;
      case 'assistant_message':
        if (!e.name && settled.has(e.turn_id)) break;
        if (e.name === 'working_state' && i !== latestWorkingStateIndex) break;
        messages.push({
          role: 'assistant',
          content: e.content,
          ...(e.name !== undefined ? { name: e.name } : {}),
          ...(e.provenance !== undefined ? { provenance: e.provenance } : {}),
          ...(e.authoritative !== undefined ? { authoritative: e.authoritative } : {}),
        });
        break;
      case 'assistant_tool_calls': {
        const msg: ProviderMessage = {
          role: 'assistant',
          content: e.content || 'Using tools…',
          name: 'tool_calls',
        };
        if (e.tool_calls.length > 0) msg.tool_calls = e.tool_calls;
        messages.push(msg);
        break;
      }
      case 'tool_result':
        messages.push({
          role: 'tool',
          content: e.content,
          tool_call_id: e.tool_call_id,
          name: e.tool_name,
        });
        break;
      case 'turn_ended': {
        const decision = e.outcome === 'NEEDS_HUMAN_DECISION' && e.response?.kind === 'answer'
          ? e.response.decision_context : undefined;
        if (!decision && e.status === 'completed' && e.response?.kind === 'answer' && e.response.content) {
          messages.push({ role: 'assistant', content: e.response.content });
        }
        if (decision) messages.push({
          role: 'assistant',
          content: [decision.question, ...decision.options.map(option => `- ${option}`), decision.impact].join('\n'),
        });
        break;
      }
      default:
        break;
    }
  }

  // This replaceable advisory is context, not a model reply to continue.
  // A trailing assistant snapshot can become a native completion prefill.
  // Keep its existing role/provenance without interleaving a tool-call cycle.
  const workingStateIndex = messages.findIndex((message) => message.name === 'working_state');
  if (workingStateIndex >= 0) {
    const [workingState] = messages.splice(workingStateIndex, 1);
    const historyStart = messages.findIndex((message) => message.role !== 'system');
    messages.splice(historyStart < 0 ? messages.length : historyStart, 0, workingState!);
  }
  return messages;
}

function isCurrentCompactionGeneration(
  event: Extract<ThreadEvent, { kind: 'compaction_capsule' }>,
  currentOwnershipGeneration: number,
  currentOwnerTurnId: string | undefined,
  installedContextCheckpoint?: ContextCheckpoint | null,
): boolean {
  if (installedContextCheckpoint === null) return false;
  if (installedContextCheckpoint !== undefined) {
    const lineage = installedContextCheckpoint.installed_lineage;
    if (!lineage || lineage.checkpoint_id !== installedContextCheckpoint.checkpointId) return false;
    if (lineage.compaction_event_id !== event.event_id) return false;
    if (lineage.compaction_digest !== createHash('sha256').update(event.content).digest('hex')) return false;
    if (
      lineage.thread_event_boundary_seq !== null &&
      lineage.thread_event_boundary_seq !== event.seq
    ) return false;
    return true;
  }
  return (
    currentOwnershipGeneration < 0 ||
    (event.ownership_generation !== undefined
      ? event.ownership_generation <= currentOwnershipGeneration
      : event.turn_id === currentOwnerTurnId)
  );
}

interface RepoRootFingerprint {
  device: number | string;
  inode: number | string;
}

// Keep the original numeric representation wherever it is lossless. Windows
// file IDs can exceed the exact integer range of a JSON number.
function fileIdPart(value: bigint): number | string {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : value.toString();
}

/**
 * Physical identity of a repository root, or `null` when it cannot be
 * established (missing, dangling symlink, permission error, race).
 */
function physicalRootIdentity(path: string): string | null {
  const resolved = resolve(path);
  if (!existsSync(resolved)) return null;
  try {
    return realpathSync.native(resolved);
  } catch {
    return null;
  }
}

/**
 * R0-4: filesystem fingerprint of the repository root directory.
 *
 * Returns the device and file ID of the resolved directory when available.
 * A missing file ID leaves only canonical-path continuity.
 */
export function repoRootFingerprint(
  path: string,
): RepoRootFingerprint | null {
  const resolved = resolve(path);
  if (!existsSync(resolved)) return null;
  try {
    const stat = statSync(realpathSync.native(resolved), { bigint: true });
    if (!stat.isDirectory() || stat.ino === 0n) return null;
    return { device: fileIdPart(stat.dev), inode: fileIdPart(stat.ino) };
  } catch {
    return null;
  }
}

/**
 * D04 resume-identity outcome.
 *
 * - `verified`: the saved and current roots resolve to the same canonical root
 *   (and, when a durable filesystem fingerprint exists, it matches). This is
 *   canonical-root CONTINUITY, not proof of the same physical repository — an
 *   inode can be reused after a delete/recreate.
 * - `mismatch`: a durable identity exists and provably points at a different
 *   repository (or only one side resolves); callers must fail closed.
 * - `unknown`: no durable identity was recorded, or neither root could be
 *   resolved physically. Identity is NOT proven — never treat as verified.
 */
export type RepoIdentityResumeResult =
  | { ok: true; status: 'verified' }
  | { ok: false; status: 'mismatch'; reason: string; savedRoot: string }
  | { ok: false; status: 'unknown'; reason: string; savedRoot: string | null };

const IDENTITY_UNPROVEN_REASON =
  'No durable repository identity was recorded for this session; physical repository identity is unproven and resume requires confirmation';
const IDENTITY_CHANGED_REASON = 'Repository root changed since last turn; confirm before resume';
const IDENTITY_UNRESOLVABLE_REASON =
  'Repository root changed or could not be verified since last turn; physical identity cannot be established, so identity is not claimed (confirm before resume)';
const IDENTITY_REPLACED_REASON =
  'The repository at the recorded root appears to have been replaced since last turn (filesystem identity changed); confirm before resume';

/** Last durable repository root recorded in the thread event log, or null. */
export function resolveSavedRepoRootFromLog(log: ThreadEventLog | null): string | null {
  if (!log) return null;
  const last = [...log.events]
    .reverse()
    .find(
      (e): e is Extract<ThreadEvent, { kind: 'repo_identity' | 'turn_started' }> =>
        e.kind === 'repo_identity' || e.kind === 'turn_started',
    );
  return last ? last.projectRoot : null;
}

/**
 * Physical-identity check for a saved root against the current root.
 *
 * D04: compare physical identity, not case-folded strings. Two distinct
 * case-sensitive directories (`.../Repo` vs `.../repo`) are different
 * repositories. A saved root that cannot be established is never assumed
 * equal: one-sided resolution fails closed as a mismatch, and two-sided
 * non-resolution returns `unknown` rather than falling back to lexical
 * equality (which would falsely claim physical identity).
 */
export function resolveRepoIdentityOnResume(
  savedRoot: string | null,
  currentRoot: string,
  savedFingerprint: Partial<RepoRootFingerprint> | null = null,
): RepoIdentityResumeResult {
  if (savedRoot === null) {
    return { ok: false, status: 'unknown', reason: IDENTITY_UNPROVEN_REASON, savedRoot: null };
  }
  const savedIdentity = physicalRootIdentity(savedRoot);
  const currentIdentity = physicalRootIdentity(currentRoot);
  if (savedIdentity !== null && currentIdentity !== null) {
    if (savedIdentity !== currentIdentity) {
      return {
        ok: false,
        status: 'mismatch',
        reason: IDENTITY_CHANGED_REASON,
        savedRoot,
      };
    }
    // R0-4: the canonical path matches. When a durable filesystem fingerprint
    // was recorded, a DIFFERENCE fails closed (a different directory). A match
    // is only advisory: an inode can be reused after delete/recreate, so the
    // `verified` status here means canonical-root continuity, NOT proven
    // physical-repository identity.
    if (
      savedFingerprint &&
      (savedFingerprint.device !== undefined || savedFingerprint.inode !== undefined)
    ) {
      const currentFingerprint = repoRootFingerprint(currentRoot);
      // A legacy number outside the exact range may already have been rounded.
      // It proves neither continuity nor a replacement.
      const imprecise = [savedFingerprint.device, savedFingerprint.inode]
        .some(part => typeof part === 'number' && !Number.isSafeInteger(part));
      if (currentFingerprint === null || imprecise) {
        return {
          ok: false,
          status: 'unknown',
          reason: IDENTITY_UNRESOLVABLE_REASON,
          savedRoot,
        };
      }
      if (
        currentFingerprint.device !== savedFingerprint.device ||
        currentFingerprint.inode !== savedFingerprint.inode
      ) {
        return {
          ok: false,
          status: 'mismatch',
          reason: IDENTITY_REPLACED_REASON,
          savedRoot,
        };
      }
    }
    return { ok: true, status: 'verified' };
  }
  if (savedIdentity === null && currentIdentity === null) {
    return {
      ok: false,
      status: 'unknown',
      reason: IDENTITY_UNRESOLVABLE_REASON,
      savedRoot,
    };
  }
  // Exactly one side resolved: identity cannot be established -> fail closed.
  return {
    ok: false,
    status: 'mismatch',
    reason: IDENTITY_CHANGED_REASON,
    savedRoot,
  };
}

/**
 * Validate repository identity on resume. The saved root is read from the
 * durable thread event log, falling back to a caller-supplied root (e.g.
 * `session-events.jsonl` `user_submitted.project_root`) for cells-only or
 * legacy transcript sessions whose event log is absent.
 */
export function validateRepoIdentityOnResume(
  log: ThreadEventLog | null,
  currentRoot: string,
  fallbackSavedRoot: string | null = null,
): RepoIdentityResumeResult {
  const savedRoot = resolveSavedRepoRootFromLog(log) ?? fallbackSavedRoot;
  return resolveRepoIdentityOnResume(savedRoot, currentRoot, resolveSavedRepoFingerprintFromLog(log));
}

/**
 * R0-4: last durable filesystem fingerprint recorded in the thread event log,
 * or null when none was recorded (legacy session / platform without one).
 */
export function resolveSavedRepoFingerprintFromLog(
  log: ThreadEventLog | null,
): Partial<RepoRootFingerprint> | null {
  if (!log) return null;
  const last = [...log.events]
    .reverse()
    .find(
      (e): e is Extract<ThreadEvent, { kind: 'repo_identity' }> =>
        e.kind === 'repo_identity',
    );
  if (!last) return null;
  if (last.rootDevice === undefined && last.rootInode === undefined) return null;
  return {
    ...(last.rootDevice !== undefined ? { device: last.rootDevice } : {}),
    ...(last.rootInode !== undefined ? { inode: last.rootInode } : {}),
  };
}

export function latestTurnSnapshot(log: ThreadEventLog): TurnSnapshot | null {
  const started = [...log.events]
    .reverse()
    .find((e): e is Extract<ThreadEvent, { kind: 'turn_started' }> => e.kind === 'turn_started');
  if (!started) return null;
  const ended = log.events.find(
    (e): e is Extract<ThreadEvent, { kind: 'turn_ended' }> =>
      e.kind === 'turn_ended' && e.turn_id === started.turn_id,
  );
  const approvals = log.events
    .filter(
      (e): e is Extract<ThreadEvent, { kind: 'approval' }> =>
        e.kind === 'approval' && e.turn_id === started.turn_id,
    )
    .map((e) => e.decision);
  return {
    turn_id: started.turn_id,
    model: started.model,
    provider: started.provider,
    projectRoot: started.projectRoot,
    ...(started.executionScope?{executionScope:started.executionScope}:{}),
    policyPreset: started.policyPreset,
    ...(started.verifier !== undefined ? { verifier: started.verifier } : {}),
    ...(ended ? { outcome: ended.outcome } : {}),
    approvals,
  };
}

/** Canonical filename under chat session dir. */
export const THREAD_EVENT_LOG_FILENAME = 'thread_events.json';

/** Serialize for persistence (JSON-friendly). */
export function serializeThreadEventLog(log: ThreadEventLog): string {
  return JSON.stringify(
    {
      schema_version: log.schema_version,
      thread_id: log.thread_id,
      events: log.events,
      nextSeq: log.nextSeq,
    },
    null,
    2,
  );
}

export function parseThreadEventLog(raw: string): ThreadEventLog {
  const data = JSON.parse(raw) as unknown;
  assertThreadEventLog(data);
  for (const event of data.events) {
    if (event.kind === 'assistant_tool_calls') event.tool_calls = event.tool_calls.map(withoutPrivateProviderThought);
  }
  return data;
}

/** Fail closed before a persisted transcript can rebuild model-visible context. */
function assertThreadEventLog(data: unknown): asserts data is ThreadEventLog {
  const log = requireRecord(data, 'Thread event log');
  if (log['schema_version'] !== THREAD_EVENT_LOG_VERSION) {
    throw new Error(
      `Unsupported thread event log version: ${String(log['schema_version'])} (expected ${THREAD_EVENT_LOG_VERSION})`,
    );
  }
  const threadId = requireNonEmptyString(log, 'thread_id', 'Thread event log');
  if (!Array.isArray(log['events'])) throw new Error('Thread event log events must be an array');
  const events = log['events'];
  if (!Number.isInteger(log['nextSeq']) || log['nextSeq'] !== events.length) {
    throw new Error('Thread event log nextSeq must equal the next contiguous sequence');
  }

  const eventIds = new Set<string>();
  for (let index = 0; index < events.length; index++) {
    const event = requireRecord(events[index], `Thread event ${index}`);
    if (event['schema_version'] !== THREAD_EVENT_LOG_VERSION) {
      throw new Error(`Thread event ${index} has an unsupported schema version`);
    }
    const eventId = requireNonEmptyString(event, 'event_id', `Thread event ${index}`);
    if (eventIds.has(eventId)) throw new Error(`Thread event ${index} duplicates event_id`);
    eventIds.add(eventId);
    if (requireNonEmptyString(event, 'thread_id', `Thread event ${index}`) !== threadId) {
      throw new Error(`Thread event ${index} has inconsistent thread_id`);
    }
    const turnId = requireNonEmptyString(event, 'turn_id', `Thread event ${index}`);
    if (requireNonEmptyString(event, 'item_id', `Thread event ${index}`) !== `${turnId}:${index}`) {
      throw new Error(`Thread event ${index} has inconsistent item_id`);
    }
    if (event['seq'] !== index) throw new Error(`Thread event ${index} sequence is not contiguous`);
    const timestamp = requireNonEmptyString(event, 'ts', `Thread event ${index}`);
    if (!Number.isFinite(Date.parse(timestamp))) throw new Error(`Thread event ${index} has invalid timestamp`);
    const kind = requireNonEmptyString(event, 'kind', `Thread event ${index}`);
    if (event['context_copy'] !== undefined && event['context_copy'] !== true) throw new Error(`Thread event ${index} has invalid context-copy provenance`);
    assertThreadEventPayload(event, kind, index);
  }
}

function assertThreadEventPayload(event: Record<string, unknown>, kind: string, index: number): void {
  const context = `Thread event ${index}`;
  switch (kind) {
    case 'task_acceptance_amended':
      assertTaskAttemptBinding(event);
      for(const key of ['task_id','contract_id','contract_hash','attempt_id','submission_event_id','admission_event_id','input_digest','result_contract_id','result_contract_hash','descriptor_digest'])requireNonEmptyString(event,key,context);
      if(!/^[0-9a-f]{32,64}$/.test(String(event['result_contract_hash'])))throw new Error(`${context} has invalid acceptance result`);
      if(!isTaskAcceptanceDescriptor(event['descriptor'])||event['descriptor_digest']!==sha256Canonical(event['descriptor']))throw new Error(`${context} has invalid acceptance descriptor`);
      return;
    case 'task_attempt_admitted':
      assertTaskAttemptBinding(event);
      for(const key of ['task_id','contract_id','contract_hash','attempt_id','submission_event_id','input_digest'])requireNonEmptyString(event,key,context);
      if(!/^[0-9a-f]{64}$/.test(String(event['input_digest']))||event['context_copy'])throw new Error(`${context} has invalid task attempt admission`);
      return;
    case 'turn_started':
      assertTaskAttemptBinding(event);
      for (const key of ['task', 'model', 'provider', 'policyPreset']) {
        requireString(event, key, context);
      }
      if(event['projectRoot']!==null)requireString(event,'projectRoot',context);
      else if(!event['executionScope']||typeof event['executionScope']!=='object'||(event['executionScope'] as {kind?:unknown}).kind!=='conversation')throw new Error(`${context} requires explicit conversation scope`);
      for (const key of ['verifier', 'taskClass', 'gatePolicy']) requireOptionalString(event, key, context);
      requireOptionalInteger(event, 'submissionIndex', context);
      requireOptionalBoolean(event, 'continuedTask', context);
      if(event['requestedOperation']!==undefined&&!['AUTO','READ_ONLY','CHANGE'].includes(event['requestedOperation'] as string))throw new Error(`${context} has invalid requestedOperation`);
      if(event['objectiveOperation']!==undefined&&!['READ_ONLY','MUTATING','HYBRID'].includes(event['objectiveOperation'] as string))throw new Error(`${context} has invalid objectiveOperation`);
      if(event['scopeAppSelection']!==undefined&&event['scopeAppSelection']!==true)throw new Error(`${context} has invalid scopeAppSelection`);
      if (event['objectiveDirectedArtifact'] !== undefined) {
        const destination = event['objectiveDirectedArtifact'];
        const validPath = destination === null || isDirectedArtifactDestination(destination) ||
          (Array.isArray(destination) && destination.length > 1 && new Set(destination).size === destination.length &&
            destination.every(isDirectedArtifactDestination));
        if (!validPath || !event['projectRoot'] ||
            (event['executionScope'] as { kind?: unknown } | undefined)?.kind === 'conversation' ||
            !['HYBRID', 'MUTATING'].includes(String(event['objectiveOperation']))) {
          throw new Error(`${context} has invalid objectiveDirectedArtifact`);
        }
      }
      requireOptionalBoolean(event, 'objectiveVerificationFiles', context);
      if(event['requestedTaskIntent']!==undefined&&!['execute','explain'].includes(event['requestedTaskIntent'] as string))throw new Error(`${context} has invalid requestedTaskIntent`);
      requireOptionalBoolean(event, 'requestedContinueTask', context);
      if(event['verificationDecisionReply']!==undefined&&!isVerificationDecisionReply(event['verificationDecisionReply']))throw new Error(`${context} has invalid verification decision reply`);
      requireOptionalInteger(event, 'ownership_generation', context);
      return;
    case 'user_message':
    case 'assistant_message':
      requireString(event, 'content', context);
      requireOptionalString(event, 'name', context);
      requireOptionalString(event, 'provenance', context);
      requireOptionalBoolean(event, 'authoritative', context);
      return;
    case 'assistant_tool_calls':
      requireString(event, 'content', context);
      if (!Array.isArray(event['tool_calls'])) throw new Error(`${context} tool_calls must be an array`);
      event['tool_calls'].forEach((rawCall, callIndex) => {
        const call = requireRecord(rawCall, `${context} tool_call ${callIndex}`);
        requireNonEmptyString(call, 'id', `${context} tool_call ${callIndex}`);
        if (call['type'] !== 'function') throw new Error(`${context} tool_call ${callIndex} has invalid type`);
        const fn = requireRecord(call['function'], `${context} tool_call ${callIndex} function`);
        requireNonEmptyString(fn, 'name', `${context} tool_call ${callIndex} function`);
        requireString(fn, 'arguments', `${context} tool_call ${callIndex} function`);
      });
      return;
    case 'tool_result':
      for (const key of ['tool_call_id', 'tool_name', 'content']) requireString(event, key, context);
      requireOptionalFiniteNumber(event, 'exit_code', context);
      return;
    case 'compaction_capsule':
      requireString(event, 'content', context);
      if (!Array.isArray(event['preserved_tool_call_ids']) || !event['preserved_tool_call_ids'].every((id) => typeof id === 'string')) {
        throw new Error(`${context} preserved_tool_call_ids must be a string array`);
      }
      if (event['raw_observation_refs'] !== undefined &&
        (!Array.isArray(event['raw_observation_refs']) || !event['raw_observation_refs'].every((ref) => typeof ref === 'string'))) {
        throw new Error(`${context} raw_observation_refs must be a string array`);
      }
      requireOptionalInteger(event, 'ownership_generation', context);
      return;
    case 'compaction_summary':
      requireString(event, 'content', context);
      if (event['provenance'] !== 'model' || event['authoritative'] !== false) {
        throw new Error(`${context} model summary must remain non-authoritative`);
      }
      requireOptionalInteger(event, 'ownership_generation', context);
      return;
    case 'policy_decision':
      for (const key of ['source', 'action', 'message']) requireString(event, key, context);
      return;
    case 'approval':
      requireString(event, 'request_id', context);
      if (!['deny', 'allow_once', 'allow_session', 'narrow_rule'].includes(String(event['decision']))) {
        throw new Error(`${context} has invalid approval decision`);
      }
      requireOptionalString(event, 'scope', context);
      return;
    case 'progress':
      if (typeof event['hasDelta'] !== 'boolean' || !Array.isArray(event['deltas']) || !event['deltas'].every((delta) => typeof delta === 'string')) {
        throw new Error(`${context} has invalid progress payload`);
      }
      return;
    case 'turn_ended':
      if (event['response'] !== undefined) {
        const response = requireRecord(event['response'], `${context} response`);
        if (response['kind'] !== 'answer' && response['kind'] !== 'error') throw new Error(`${context} has invalid response kind`);
        requireString(response, 'content', `${context} response`);
        if (response['decision_context'] !== undefined) {
          const decision = requireRecord(response['decision_context'], `${context} decision context`);
          const validText = (value: unknown, limit: number) => typeof value === 'string' &&
            value.length > 0 && value.length <= limit && value === value.trim();
          if (event['outcome'] !== 'NEEDS_HUMAN_DECISION' || response['kind'] !== 'answer' ||
              !validText(decision['question'], 1000) || !validText(decision['impact'], 1000) ||
              !Array.isArray(decision['options']) || decision['options'].length < 2 || decision['options'].length > 6 ||
              !decision['options'].every(choice => validText(choice, 300))) {
            throw new Error(`${context} has invalid decision context`);
          }
        }
      }
      if (event['outcome'] !== undefined) {
        if (typeof event['outcome'] !== 'string' || !TERMINAL_OUTCOMES.has(event['outcome'] as TerminalOutcome)) {
          throw new Error(`${context} has invalid terminal outcome`);
        }
      }
      requireString(event, 'status', context);
      return;
    case 'repo_identity':
      requireString(event, 'projectRoot', context);
      requireOptionalString(event, 'gitHead', context);
      return;
    default:
      throw new Error(`${context} has unknown kind ${kind}`);
  }
}

const TERMINAL_OUTCOMES = new Set<TerminalOutcome>([
  'VERIFIED_COMPLETE', 'UNVERIFIED_PATCH', 'BLOCKED_EXTERNAL', 'BLOCKED_POLICY',
  'BUDGET_EXHAUSTED', 'CANCELLED', 'INFRA_FAILURE', 'AGENT_FAILURE',
  'NO_CHANGE_REQUIRED', 'INVALID_TASK', 'NEEDS_HUMAN_DECISION',
]);

function requireRecord(value: unknown, context: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${context} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requireString(record: Record<string, unknown>, key: string, context: string): string {
  if (typeof record[key] !== 'string') throw new Error(`${context} ${key} must be a string`);
  return record[key] as string;
}

function requireNonEmptyString(record: Record<string, unknown>, key: string, context: string): string {
  const value = requireString(record, key, context);
  if (!value) throw new Error(`${context} ${key} must be nonempty`);
  return value;
}

function requireOptionalString(record: Record<string, unknown>, key: string, context: string): void {
  if (record[key] !== undefined) requireString(record, key, context);
}

function requireOptionalInteger(record: Record<string, unknown>, key: string, context: string): void {
  if (record[key] !== undefined && !Number.isInteger(record[key])) throw new Error(`${context} ${key} must be an integer`);
}

function requireOptionalBoolean(record: Record<string, unknown>, key: string, context: string): void {
  if (record[key] !== undefined && typeof record[key] !== 'boolean') throw new Error(`${context} ${key} must be a boolean`);
}

function requireOptionalFiniteNumber(record: Record<string, unknown>, key: string, context: string): void {
  if (record[key] !== undefined && (typeof record[key] !== 'number' || !Number.isFinite(record[key]))) {
    throw new Error(`${context} ${key} must be a finite number`);
  }
}

// A provider phase changes the session ledger but often leaves the thread
// unchanged. Only reuse a file this log successfully flushed in this process.
const lastProviderWrite = new WeakMap<ThreadEventLog, {
  path: string
  dev: bigint
  ino: bigint
  mtimeNs: bigint
  ctimeNs: bigint
}>()

function sameProviderWrite(log: ThreadEventLog, path: string, contents: string): boolean {
  const prior = lastProviderWrite.get(log)
  if (!prior || prior.path !== path) return false
  const matches = (): boolean => {
    const file = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    return !!file && file.isFile() && file.dev === prior.dev && file.ino === prior.ino &&
      file.mtimeNs === prior.mtimeNs && file.ctimeNs === prior.ctimeNs
  }
  const bytes = Buffer.from(contents)
  return matches() && checkedFileBytes(path, bytes.length, matches, undefined, prior)?.equals(bytes) === true && matches()
}

/** Persist event log next to transcript for kill/restart resume. */
export async function persistThreadEventLog(
  runDir: string,
  log: ThreadEventLog,
  source?: 'provider',
): Promise<string> {
  const path = join(runDir, THREAD_EVENT_LOG_FILENAME);
  // Complete before returning the Promise: strict multi-artifact checkpoints
  // must never race an outstanding async writer holding this primary open.
  const contents = serializeThreadEventLog(log)
  if (source) {
    try {
      if (sameProviderWrite(log, path, contents)) return path
    } catch {
      // A failed identity probe cannot replace the normal atomic write.
    }
  }
  lastProviderWrite.delete(log)
  writeCheckpointFileSync(path, contents)
  if (source) {
    try {
      const { dev, ino, mtimeNs, ctimeNs } = lstatSync(path, { bigint: true })
      lastProviderWrite.set(log, { path, dev, ino, mtimeNs, ctimeNs })
    } catch {
      // The write succeeded. Leave reuse disabled if identity is unavailable.
    }
  }
  return path;
}

/** Load a persisted event log; null only when it is genuinely absent. */
export function loadThreadEventLogFromDir(runDir: string): ThreadEventLog | null {
  const path = join(runDir, THREAD_EVENT_LOG_FILENAME);
  try {
    const text = readCheckedJournalText(runDir, THREAD_EVENT_LOG_FILENAME);
    return text === null ? null : parseThreadEventLog(text);
  } catch (error) {
    throw new ThreadEventLogRestoreError(path, error);
  }
}

/** Stable hash of event ids for migration / integrity checks. */
export function eventLogIntegrityHash(log: ThreadEventLog): string {
  const h = createHash('sha256');
  for (const e of log.events) {
    h.update(e.event_id);
    h.update(e.kind);
    h.update(String(e.seq));
  }
  return h.digest('hex').slice(0, 16);
}
