// ─── Chat Session Resume ────────────────────────────────────────────────────
// Shared resume path for /resume, startup SessionPicker, and tests.
// Use committed cells for display, filling a missing final answer from its
// archived terminal event. The transcript is the fallback when no cells exist.

import { existsSync } from 'node:fs';

import { ChatEngine } from '../agent/chatEngine.js';
import {readLegacyTranscriptForContext} from '../agent/chatArchiveLegacy.js';
import { chatSessionDir, openSessionAdmissionStore, transcriptPath } from '../cli/runsLayout.js';
import {
  hydrateResumedThreadToScreen,
  loadThreadCells,
  threadStoreExists,
} from '../services/threadStore/index.js';
import {
  createEngineFromThreadCells,
  createEngineFromEventLog,
  applyEventLogToChatEngine,
} from '../services/threadStore/conversationSync.js';
import { loadThreadEventLogFromDir, validateRepoIdentityOnResume } from '../agent/threadEventLog.js';
import { recoverCheckpointArtifacts } from '../agent/liveSessionBridge.js';
import { inspectSessionEventLogFromDir, SessionEventLogRestoreError } from '../agent/sessionEvents.js';
import type { SessionEvent, SessionEventLog } from '../agent/sessionEvents.js';
import type { ReplContext } from './context.js';
import { acquireSessionPolicyLease, type SessionPolicyLease } from '../config/sessionPolicyLease.js';
import { recordResumedSessionMigration, resolveResumedSessionPolicy } from '../config/sessionExecutionPolicy.js';
import { withExecutionPolicyChoice } from '../config/executionPolicySelection.js';
import {
  hydrateReplTurnsFromCells,
  hydrateReplTurnsFromChatTranscript,
  projectResumeHistoryCells,
  recoveredTerminalFromTruth,
} from './chatTranscriptHydration.js';
import { readDurableTerminalTruth, type DurableTerminalTruth } from '../services/durableTerminalTruth.js';
import type { CriterionEvidenceResultV1 } from '../evidence/evidenceGraph.js';
import { evaluateChatVerifierReceiptCurrencySync } from '../evidence/chatRevisionBinding.js';
import { isRecordedWorkspaceChange, projectRecordedVerifierChecks } from './projection/verifierCheckProjection.js';
import { redactSecrets } from '../utils/redaction.js';
import { RESUMED_VERIFIER_CUSTODY_WARNING } from '../agent/chatTerminalReason.js';
import { historicalDeliveryStatus, isDeliveryStatus, type DeliveryStatus } from '../executor/deliveryStatus.js';

export interface ResumeChatSessionResult {
  ok: true;
  sessionId: string;
  turnCount: number;
  exchangeCount: number;
  source: 'thread_store' | 'transcript';
  terminal: DurableTerminalTruth;
  /** Missing acceptance criteria admitted from one matching durable decision. */
  missingAcceptanceCriteria?: ResumedAcceptanceCriteria;
  verifierFreshness?: ResumedVerifierFreshness;
  delivery?: DeliveryStatus;
  /**
   * D04: set when the session's physical repository identity could not be
   * verified (no durable identity, or neither root resolvable). The session is
   * still resumed as inert history, but callers should surface a confirmation
   * notice rather than presenting it as safely resumed.
   */
  degraded?: boolean;
  /** D04: why the resume is degraded (present iff `degraded`). */
  degradedReason?: string;
}

export interface ResumeChatSessionFailure {
  ok: false;
  sessionId: string;
  reason: 'missing' | 'error' | 'cancelled' | 'repo_identity_mismatch' | 'repo_identity_unknown';
  message: string;
}

/** R0-3: explicit rebind when a session's durable repository identity is unknown. */
export interface ResumeChatSessionOptions {
  confirmUnknownIdentity?: boolean;
  executionProfile?: string;
}

/** D04: last durable project_root recorded in session-events.jsonl, if any. */
function savedRepoRootFromSessionEvents(log: SessionEventLog | null): string | null {
  if (!log) return null;
  for (let i = log.events.length - 1; i >= 0; i--) {
    const event = log.events[i];
    if (event && event.kind === 'user_submitted' && event.project_root) {
      return event.project_root;
    }
  }
  return null;
}

export type ResumeChatSessionOutcome = ResumeChatSessionResult | ResumeChatSessionFailure;

export interface ResumedAcceptanceCriteria {
  items: string[];
  remaining: number;
}

type ResumedVerifierFreshness = 'stale' | 'unconfirmed' | 'custody_unavailable';

/** Revalidate presentation against the current workspace without changing settled evidence. */
function resumedVerifierFreshness(
  terminal: DurableTerminalTruth,
  turnEvents: readonly SessionEvent[],
  projectRoot: string | null,
): ResumedVerifierFreshness | undefined {
  const check = projectRecordedVerifierChecks(turnEvents).at(-1);
  if (check?.historical && check.exit_code === 0) return 'stale';
  if (terminal.outcome !== 'VERIFIED_COMPLETE') return undefined;

  const [ended, duplicateEnd] = turnEvents.filter(event => event.kind === 'turn_ended');
  if (!projectRoot || !ended || duplicateEnd || ended.outcome !== terminal.outcome) return 'unconfirmed';

  const successfulTools = new Set<string>();
  const attempts = new Map<string, Extract<SessionEvent, { kind: 'verifier_attempt' }>>();
  let latestMutation = -1;
  for (const event of turnEvents) {
    if (isRecordedWorkspaceChange(event)) latestMutation = event.seq;
    if (event.seq >= ended.seq) continue;
    if (event.kind === 'tool_completed' && event.exit_code === 0 && !event.preDispatchNoEffect) {
      successfulTools.add(event.tool_call_id);
    } else if (event.kind === 'verifier_attempt' && event.authoritative) {
      attempts.set(event.command_preview, event);
    }
  }
  if (!attempts.size) return 'unconfirmed';

  let unconfirmed = false;
  for (const attempt of attempts.values()) {
    const receipt = attempt.receipt;
    if (attempt.exit_code !== 0 || !attempt.tool_call_id || !successfulTools.has(attempt.tool_call_id) ||
        receipt?.authority !== true ||
        receipt.exit_code !== 0 || receipt.command !== attempt.command_preview) {
      unconfirmed = true;
      continue;
    }
    if (attempt.seq < latestMutation) return 'stale';
    try {
      const currency = evaluateChatVerifierReceiptCurrencySync(projectRoot, receipt);
      if (currency?.stale) return 'stale';
      if (!currency) unconfirmed = true;
    } catch {
      unconfirmed = true;
    }
  }
  return unconfirmed ? 'unconfirmed' : undefined;
}

/** Display the archived latest turn consistently across resume entry points. */
export function formatResumedTerminalNotice(
  terminal: DurableTerminalTruth,
  missingAcceptanceCriteria: ResumedAcceptanceCriteria | null = null,
  verifierFreshness?: ResumedVerifierFreshness,
  delivery?: DeliveryStatus,
): string {
  if (verifierFreshness === 'custody_unavailable') {
    return `${formatResumedTerminalNotice(terminal, missingAcceptanceCriteria, 'unconfirmed', delivery)} ${RESUMED_VERIFIER_CUSTODY_WARNING}`;
  }
  if (terminal.outcome === 'CANCELLED') return 'Latest turn was cancelled. Task completion is unverified.';
  if (terminal.turn_state === 'active') return 'Latest turn was interrupted. Task completion is unverified.';
  if (terminal.turn_state === 'submitted') return 'Latest submission has no admitted terminal outcome.';
  const outcome = terminal.outcome ?? terminal.status;
  const reason = terminal.reason_code ? ` (${terminal.reason_code})` : '';
  const verification = terminal.user_status === 'not_verified' ? ' Task completion is unverified.' : '';
  const criteria = terminal.outcome === 'UNVERIFIED_PATCH' && missingAcceptanceCriteria?.items.length
    ? ` Missing acceptance evidence: ${formatMissingCriteria(missingAcceptanceCriteria)}.`
    : '';
  const historical = verifierFreshness === 'stale'
    ? '\n! Recheck needed  ·  Previous check passed (exit 0). Its result is stale for the current files.\n  Inspect with /diff before requesting another check.'
    : verifierFreshness === 'unconfirmed'
      ? '\n! Verification is archived. Current-file freshness could not be established.\n  Inspect with /diff before requesting another check.'
      : '';
  const axes = delivery ? ' Ready for review: not established. Behavior verified: not established. Historical delivery facts require revalidation.' : '';
  return outcome ? `Latest turn: ${outcome}${reason}.${verification}${criteria}${historical}${axes}` : 'No durable outcome recorded for the latest turn.';
}

/** Archived decisions remain useful provenance, but are not current permission or proof. */
export function resumedDeliveryStatus(terminal: DurableTerminalTruth, events: readonly SessionEvent[]): DeliveryStatus | undefined {
  if (!terminal.finished || terminal.corrupt || terminal.disagreement || !terminal.turn_id) return undefined;
  const decisions = events.filter(event => event.kind === 'completion_decision' && event.turn_id === terminal.turn_id);
  const decision = decisions.length === 1 ? decisions[0] : undefined;
  return decision?.kind === 'completion_decision' && decision.final_outcome === terminal.outcome && isDeliveryStatus(decision.delivery)
    ? historicalDeliveryStatus(decision.delivery) : undefined;
}

const CRITERION_STATUSES = new Set(['satisfied', 'missing', 'unknown', 'failed', 'not_required']);
const CRITERION_PROOF_PLANS = new Set([
  'none', 'run_frozen_verifier', 'propose_focused_check', 'unsupported_witness', 'repair_failing_verifier', 'resolve_evidence_integrity',
]);

function safeEvidenceText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
}

function safeMissingCriterionDescription(value: string): string | null {
  // Apply the repository's configured redaction before any display truncation.
  const redacted = redactSecrets(value);
  // Some installations disable optional redaction or use providers whose
  // credential labels are not in the default list. Fail closed for recognizable
  // credential assignments and token-shaped values rather than echoing them.
  const credentialLike = /(?:\b[A-Z0-9_]*(?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|SECRET|PASSWORD|CREDENTIAL)\b\s*[:=]\s*\S+|\bBearer\s+\S+|\b(?:sk-[A-Za-z0-9][A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_-]{20,})\b)/iu;
  if (credentialLike.test(redacted) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(redacted)) return null;
  const normalized = redacted.replace(/\s+/gu, ' ').trim();
  return normalized ? normalized.slice(0, 160) : null;
}

function isCriterionEvidence(value: unknown): value is CriterionEvidenceResultV1 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return typeof item['requirement_id'] === 'string' && /^[A-Za-z0-9._:-]{1,120}$/u.test(item['requirement_id']) &&
    safeEvidenceText(item['description'], 1000) && typeof item['required'] === 'boolean' &&
    typeof item['status'] === 'string' && CRITERION_STATUSES.has(item['status']) &&
    Array.isArray(item['evidence_refs']) && item['evidence_refs'].length <= 100 &&
    item['evidence_refs'].every((ref) => safeEvidenceText(ref, 512)) &&
    typeof item['proof_plan'] === 'string' && CRITERION_PROOF_PLANS.has(item['proof_plan']);
}

function formatMissingCriteria(criteria: ResumedAcceptanceCriteria): string {
  return criteria.remaining > 0
    ? `${criteria.items.join('; ')}; and ${criteria.remaining} more`
    : criteria.items.join('; ');
}

/**
 * Project only the selected turn's unique, validated completion decision.
 * This reads after resume recovery, so a decision durably appended after the
 * terminal event is visible. Any ambiguity falls back to the generic notice.
 */
export function resumedMissingAcceptanceCriteria(
  sessionDir: string,
  sessionId: string,
  terminal: DurableTerminalTruth,
): ResumedAcceptanceCriteria | null {
  if (!terminal.finished || terminal.corrupt || terminal.disagreement ||
      terminal.outcome !== 'UNVERIFIED_PATCH' || !terminal.turn_id) return null;
  const loaded = inspectSessionEventLogFromDir(sessionDir, sessionId);
  if (loaded.kind !== 'valid' || loaded.log.session_id !== sessionId) return null;
  const decisions = loaded.log.events.filter(
    (event) => event.kind === 'completion_decision' && event.turn_id === terminal.turn_id,
  );
  const terminalEvents = loaded.log.events.filter(
    (event) => event.kind === 'turn_ended' && event.turn_id === terminal.turn_id,
  );
  if (terminalEvents.length !== 1 || terminalEvents[0]?.kind !== 'turn_ended' ||
      terminalEvents[0].session_id !== sessionId || terminalEvents[0].outcome !== terminal.outcome) return null;
  if (decisions.length !== 1) return null;
  const decision = decisions[0];
  if (!decision || decision.kind !== 'completion_decision' || decision.session_id !== sessionId ||
      decision.final_outcome !== terminal.outcome || !Array.isArray(decision.acceptance_evidence) ||
      decision.acceptance_evidence.length > 1000 ||
      (decision.acceptance_evidence_omitted !== undefined &&
        (!Number.isSafeInteger(decision.acceptance_evidence_omitted) || decision.acceptance_evidence_omitted !== 0))) return null;
  if (!decision.acceptance_evidence.every(isCriterionEvidence)) return null;
  const ids = decision.acceptance_evidence.map((item) => item.requirement_id);
  if (new Set(ids).size !== ids.length) return null;
  const missing = decision.acceptance_evidence
    .filter((item) => item.required && ['missing', 'unknown', 'failed'].includes(item.status))
    .map((item) => safeMissingCriterionDescription(item.description))
    .filter((description): description is string => description !== null);
  return missing.length ? { items: missing.slice(0, 3), remaining: Math.max(0, missing.length - 3) } : null;
}

export async function resumeChatSession(
  ctx: ReplContext,
  sessionId: string,
  options: ResumeChatSessionOptions = {},
): Promise<ResumeChatSessionOutcome> {
  if (!/^[\w-]{1,80}$/.test(sessionId)) return {ok:false,sessionId,reason:'error',message:'Invalid session identity.'};
  if (ctx.isRunning || ctx.preparingRun) return { ok: false, sessionId, reason: 'error', message: 'A task is active; wait for it to settle before resuming a session.' };
  if (ctx.chatEngine?.getEngineRunId?.() === sessionId) return { ok: false, sessionId, reason: 'error', message: 'This session is already active.' };
  ctx.preparingRun = true;
  let cancelled = false;
  const cancelPreparation = () => { cancelled = true; };
  ctx.cancelActiveRun = cancelPreparation;
  try {
    return await resumeChatSessionOwned(ctx, sessionId, options, () => cancelled);
  } finally {
    ctx.preparingRun = false;
    if (ctx.cancelActiveRun === cancelPreparation) delete ctx.cancelActiveRun;
  }
}

async function resumeChatSessionOwned(
  ctx: ReplContext,
  sessionId: string,
  options: ResumeChatSessionOptions,
  isCancelled: () => boolean,
): Promise<ResumeChatSessionOutcome> {
  const hasThreadStore = threadStoreExists(sessionId);
  const txPath = transcriptPath(sessionId);
  const hasTranscript = existsSync(txPath);

  if (!hasThreadStore && !hasTranscript) {
    return {
      ok: false,
      sessionId,
      reason: 'missing',
      message: `Session "${sessionId}" not found (no thread store or transcript at ${txPath})`,
    };
  }

  // P05/P11: the resume store reference below is adopted by the REPL engine
  // lifecycle ONLY when one of the `ctx.chatEngine = …` assignments completes
  // (`resumeAdmissionAdopted`). Any throw between open and assignment (e.g.
  // `ChatEngine.restore` rethrowing a non-SESSION_EVENT_LOG_MISSING error, or
  // a construction failure inside a branch) must release the reference here,
  // or it would leak for process lifetime. Hoisted so the outer catch can see it.
  let resumeAdmission: ReturnType<typeof openSessionAdmissionStore> | null = null;
  let resumeAdmissionAdopted = false;
  let resumeLease: SessionPolicyLease | undefined;
  let leaseAdopted = false;
  let candidate: ChatEngine | undefined;

  try {
    const target = ctx.resolveCurrentTarget();
    const engineOptions = {
      task: `Resumed session ${sessionId}`,
      projectRoot: target.targetRoot,
      ...(ctx.state.model !== undefined ? { model: ctx.state.model } : {}),
      workspaceRoot: target.workspaceRoot ?? null,
      runtimeMode: 'tui' as const,
    };

    // Prefer durable thread event log (preserves tool call/result IDs)
    const sessionDir = chatSessionDir(sessionId);
    // R1 durability (6b-1): recover an interrupted checkpoint batch BEFORE the
    // resume inspection reads durable state — a staged/abandoned artifact is
    // never current authority. Idempotent no-op without a journal; a malformed
    // journal fails closed here (surfaced as a failed resume).
    recoverCheckpointArtifacts(sessionDir);
    const sessionEvents = inspectSessionEventLogFromDir(sessionDir, sessionId);
    if (sessionEvents.kind === 'invalid') {
      throw new SessionEventLogRestoreError(
        'SESSION_EVENT_LOG_INVALID',
        `Cannot resume ${sessionId}: session-events.jsonl is invalid (${sessionEvents.error.message})`,
        { cause: sessionEvents.error },
      );
    }
    const eventLog = loadThreadEventLogFromDir(sessionDir);
    // D04: verify physical repository identity BEFORE any engine or execution
    // context is admitted (event-log branch) or history is hydrated as safely
    // resumed. The saved root comes from the durable thread event log first;
    // cells-only and legacy transcript sessions fall back to the session-events
    // `user_submitted.project_root`.
    const identity = validateRepoIdentityOnResume(
      eventLog,
      target.targetRoot,
      savedRepoRootFromSessionEvents(sessionEvents.kind === 'valid' ? sessionEvents.log : null),
    );
    if (!identity.ok && identity.status === 'mismatch') {
      // Fail closed: a durable identity exists and provably points elsewhere.
      return {
        ok: false,
        sessionId,
        reason: 'repo_identity_mismatch',
        message:
          `Cannot resume ${sessionId}: ${identity.reason} ` +
          `(saved repository root: ${identity.savedRoot}; current root: ${target.targetRoot})`,
      };
    }
    // status 'unknown' is not proof of identity: legacy sessions with no durable
    // repo identity (or an unresolvable current root) resume as history, but the
    // outcome is marked degraded so callers never claim verified identity.
    const degraded = !identity.ok
      ? { degraded: true as const, degradedReason: identity.reason }
      : {};

    // R0-3: unknown identity may not admit execution. Admitting the engine here
    // would let the next user message execute against a repository whose
    // historical identity is unproven. Require an explicit rebind/confirmation.
    if (!identity.ok && options.confirmUnknownIdentity !== true) {
      return {
        ok: false,
        sessionId,
        reason: 'repo_identity_unknown',
        message:
          `Cannot resume ${sessionId}: ${identity.reason}. ` +
          `Execution requires an explicit rebind — re-run ` +
          `/resume ${sessionId} --confirm-repo-identity to bind this session to ${target.targetRoot}.`,
      };
    }

    // P05/P11: reopen the durable admission store for this session — AFTER
    // the identity gates, so a refused resume never touches the store. This
    // single seam covers /resume, the in-command SessionPicker, the startup
    // picker, and BABEL_RESUME_SESSION (all converge here). Hydration inside
    // the construction paths below validates any existing checkpoint against
    // the durable owner of record BEFORE a new admission can mint a newer
    // generation. On `!admission.ok` degrade fail-closed: no store → no owner
    // → checkpoints stay inert. Owner of close: the ReplContext engine
    // lifecycle — each assignment below releases the previous engine's
    // reference first.
    resumeLease=acquireSessionPolicyLease(sessionId);
    const policy=resolveResumedSessionPolicy(sessionId,options.executionProfile);
    const admission = openSessionAdmissionStore(sessionId);
    resumeAdmission = admission;
    if(!admission.ok)throw new Error('Session admission evidence is unavailable; inspect the session before continuing.');
    const resumeOptions = {
      ...engineOptions,
      admissionStore: admission.store,
      executionPolicy: policy,
    };
    const adopt=(engine:ChatEngine):void=>{
      candidate=engine;
      if(isCancelled())throw new Error('Session restoration cancelled.');
      recordResumedSessionMigration(sessionId,policy);
      engine.attachSessionPolicyLease(resumeLease!);
      leaseAdopted=true;
      ctx.chatEngine?.closeAdmissionStore?.();
      ctx.chatEngine=engine;
      resumeAdmissionAdopted=true;
    };
    const finish = (source: ResumeChatSessionResult['source']): ResumeChatSessionResult => {
      // Select the newest turn after recovery has settled any interrupted
      // operations, so all resume surfaces see the finalized durable prefix.
      const terminal = readDurableTerminalTruth(sessionDir, sessionId);
      const missingAcceptanceCriteria = resumedMissingAcceptanceCriteria(sessionDir, sessionId, terminal);
      const turnEvents = sessionEvents.kind === 'valid' && terminal.finished && !terminal.corrupt &&
          !terminal.disagreement && terminal.turn_id
        ? sessionEvents.log.events.filter(event => event.turn_id === terminal.turn_id)
        : [];
      const verifierFreshness = ctx.chatEngine?.getVerifierCustodyWarning?.()
        ? 'custody_unavailable'
        : resumedVerifierFreshness(terminal, turnEvents, identity.ok ? target.targetRoot : null);
      const delivery = resumedDeliveryStatus(terminal, turnEvents);
      const hydration = {
        targetRoot: target.targetRoot,
        workspaceRoot: target.workspaceRoot ?? null,
        terminal: recoveredTerminalFromTruth(terminal),
      };
      const archive = identity.ok && terminal.finished && !terminal.corrupt && !terminal.disagreement &&
          terminal.turn_id && eventLog?.thread_id === sessionId
        ? { log: eventLog, turnId: terminal.turn_id }
        : undefined;
      const displayCells = source === 'thread_store'
        ? projectResumeHistoryCells(loadThreadCells(sessionId), archive)
        : undefined;
      const turns = displayCells
        ? hydrateReplTurnsFromCells(ctx, displayCells, hydration)
        : hydrateReplTurnsFromChatTranscript(ctx, { ...hydration, sessionId, transcriptPath: txPath });
      if (!terminal.finished && ctx.state.lastRunUserStatus === 'complete') {
        // An archived assistant message alone cannot establish completion.
        ctx.state.lastRunUserStatus = 'not_verified';
        ctx.lastAssistantStatus = 'not_verified';
      }
      if (threadStoreExists(sessionId)) hydrateResumedThreadToScreen(ctx, sessionId, displayCells);
      else ctx.screenManager?.getHistoryCellViewport()?.setCells([]);
      ctx.lastTargetRoot = target.targetRoot;
      ctx.lastWorkspaceRoot = target.workspaceRoot ?? null;
      ctx.lastSessionRunDir = sessionDir;
      ctx.saveSessionState();
      return {
        ok: true, sessionId, source, terminal,
        ...(missingAcceptanceCriteria ? { missingAcceptanceCriteria } : {}),
        ...(verifierFreshness ? { verifierFreshness } : {}),
        ...(delivery ? { delivery } : {}),
        ...turns, ...degraded,
      };
    };

    if (eventLog && eventLog.events.length > 0) {
      candidate = withExecutionPolicyChoice(policy,()=>createEngineFromEventLog(resumeOptions, eventLog));
      adopt(candidate);
      return finish(hasThreadStore ? 'thread_store' : 'transcript');
    }

    if (hasThreadStore) {
      const cells = loadThreadCells(sessionId);
      candidate = withExecutionPolicyChoice(policy,()=>createEngineFromThreadCells(sessionId, resumeOptions, cells));
      adopt(candidate);
      return finish('thread_store');
    }

    let engine: ChatEngine;
    try {
      engine = await withExecutionPolicyChoice(policy,()=>ChatEngine.restore(sessionId, resumeOptions));
    } catch (err) {
      // Legacy transcript-only sessions may predate session-events.jsonl.
      // They remain resumable as conversation history; the durable event log
      // is rebuilt by subsequent turns rather than invented during resume.
      if (
        !hasTranscript ||
        !(err instanceof SessionEventLogRestoreError) ||
        err.code !== 'SESSION_EVENT_LOG_MISSING'
      ) {
        throw err;
      }
      if (isCancelled()) throw new Error('Session restoration cancelled.');
      const messages = readLegacyTranscriptForContext(txPath);
      engine = withExecutionPolicyChoice(policy,()=>createEngineFromThreadCells(sessionId,resumeOptions,[]));
      engine.replaceConversation(messages);
    }
    candidate=engine;
    if (isCancelled()) {
      engine.closeAdmissionStore();
      resumeAdmissionAdopted = true;
      resumeLease!.release();
      return { ok: false, sessionId, reason: 'cancelled', message: 'Session restoration cancelled.' };
    }
    // Attach event log if it lands after transcript restore
    const lateLog = loadThreadEventLogFromDir(chatSessionDir(sessionId));
    if (lateLog && lateLog.events.length > 0) {
      applyEventLogToChatEngine(engine, lateLog);
    }
    adopt(engine);
    return finish('transcript');
  } catch (err) {
    if(candidate){
      candidate.closeAdmissionStore();
      if(ctx.chatEngine===candidate)ctx.chatEngine=undefined;
    }
    if(!leaseAdopted)resumeLease?.release();
    // I2: a throw before any assignment never handed the store to the REPL
    // lifecycle — release the reference, then surface the failure as before.
    if (resumeAdmission?.ok === true && !resumeAdmissionAdopted) {
      resumeAdmission.store.close();
    }
    return {
      ok: false,
      sessionId,
      reason: isCancelled() ? 'cancelled' : 'error',
      message: `${isCancelled() ? 'Session restoration cancelled; ' : ''}${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
