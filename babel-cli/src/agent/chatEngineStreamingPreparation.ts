import { publicationApprovalDecision, publicationApprovalReply, requiresPublicationApproval } from './chatPublicationApproval.js'
import { isSocialTurn } from './chatEngineTaskIntent.js'
import type {
  ChatEvent,
  ChatEngineStreamingLoopHost,
  SubmitMessageOptions,
  TaskIntent,
} from "./chatEngine.js";
import type { TaskOperation } from "../config/chatTaskClass.js";
import { formatPlanHandoffUserMessage } from "./planExecuteMode.js";
import { recordUserMessage } from "./threadEventLog.js";
import { ChatTurnTelemetryCollector } from "./chatTurnTelemetry.js";
import { resetGateRejectedCompletionCapture } from "./preservedUnverifiedTerminal.js";
import { readOnlyExecutionConflictReport } from './chatToolScopeAdmission.js';

// More than one refresh can overlap around cancellation or an edit. Only the
// newest refresh for this engine may publish repository context.
const repositoryRefreshes = new WeakMap<ChatEngineStreamingLoopHost, number>();

function promptMode(host: ChatEngineStreamingLoopHost): 'native' | 'text' | 'legacy' {
  return host.shouldUseNativeTools(host.resolveDeliberationRunner())
    ? 'native' : host.shouldUseTextTools() ? 'text' : 'legacy'
}

/** Revalidate repository context for each submission without publishing stale work. */
export async function ensureRepositoryContext(
  host: ChatEngineStreamingLoopHost,
  submissionGeneration: number,
  runtime: import('./turnRuntime.js').TurnRuntimeSnapshot,
  mode = promptMode(host),
): Promise<void> {
  if(host.options.executionScope?.kind==='conversation')return;
  const signal = host.abortController.signal;
  if (signal.aborted) return;
  const refresh = (repositoryRefreshes.get(host) ?? 0) + 1;
  repositoryRefreshes.set(host, refresh);
  // Clear before the scan so a write during generation re-arms a refresh.
  host.repoMapInvalidated = false;
  if (mode === 'text' || isSocialTurn(runtime)) {
    host.repoMapCache = null
    return
  }
  const canInstall = () => repositoryRefreshes.get(host) === refresh &&
    !signal.aborted && !host.repoMapInvalidated && host.isSubmissionCurrent(submissionGeneration);
  try {
    const map = await host.generateRepoMap();
    if (canInstall()) host.repoMapCache = map || null;
  } catch {
    // An old map is not a safe fallback after an unvalidated external edit.
    if (canInstall()) host.repoMapCache = null;
  }
}

/** Prepare one user submission before its first streaming attempt. */
export async function prepareStreamingSubmission(
  host: ChatEngineStreamingLoopHost,
  userInput: string,
  taskIntent?: TaskIntent,
  submitOpts?: SubmitMessageOptions,
  objective?: import('./chatEngineObjectiveAdmission.js').PreparedObjectiveSubmission,
) {
  // R0-7/R0-8: every submission owns a distinct generation. The non-stream
  // adapter supplies the generation it already incremented; a direct
  // streaming caller gets a fresh one here (the admission wrapper above
  // pre-computes it, so this adopts rather than increments). All ownership
  // guards compare against this value, so a superseded generator can neither
  // continue the loop nor let a late async continuation write the new task's state.
  const submissionGeneration =
    submitOpts?.submissionGeneration ?? ++host.generationCounter;
  host.activeSubmissionGeneration = submissionGeneration;
  host.preparedAdmissionCompactionAttempts = 0;
  host.currentTurnTelemetry = new ChatTurnTelemetryCollector(performance.now());
  host.currentTurnTelemetry.markStarted();
  host.lastRequestPromptTokens = null;
  host.lastRequestCompletionTokens = null;
  host.lastRequestModelId = null;
  const modelName=host.modelPolicy?.providerModelId??host.options.model??host.modelPolicy?.family??'unknown';
  const providerName=host.modelPolicy?.provider??(modelName.toLowerCase().includes('deepseek')?'deepseek':modelName.toLowerCase().includes('ollama')?'ollama':'deepinfra');
  // W0.3: fresh TurnRuntime per user submission (isolate counters by default).
  const admissionSpan = host.currentTurnTelemetry.startPreparationSpan('objectiveAdmission');
  let admission: ReturnType<ChatEngineStreamingLoopHost['admitUserSubmission']>;
  try { admission = host.admitUserSubmission({
    userInput,
    ...(taskIntent !== undefined ? { taskIntent } : {}),
    ...(submitOpts?.continueTask !== undefined
      ? { continueTask: submitOpts.continueTask }
      : {}),
  },{model:modelName,provider:providerName},objective); }
  finally { admissionSpan.end(); }
  if(admission.status==='halted')return {halted:true,haltEvent:admission.haltEvent} as const;
  host.initializeSubmissionControl(submissionGeneration);
  const runtime=admission.runtime;
  // Accepted host operation (AUTO falls back to task shape) narrows tools and
  // completion behavior. It grants no execution authority; profile/lease and
  // action admission remain independent. Unknown old snapshots fail closed.
  const effectiveOperation: TaskOperation =
    runtime.effectiveOperation ?? runtime.taskShape?.operation ?? "READ_ONLY";
  const isReadOnlyInspection = effectiveOperation === "READ_ONLY";

  resetGateRejectedCompletionCapture(host);
  host.conversation.push({ role: "user", content: userInput });
  const reply = publicationApprovalReply(host.parity.eventLog.events, host.parity.turnId, userInput)
  if (reply || requiresPublicationApproval(runtime.taskText)) {
    if (reply === 'decline') {
      const answer = 'Answer delivery was declined.'
      host.conversation.push({ role: 'assistant', content: answer })
      return { halted: true, haltEvent: host.streamDone(answer, {
        reason: { code: 'permission_denied', cause_class: null, detail: answer },
      }) } as const
    }
    if (reply !== 'approve') {
      const { answer, context } = publicationApprovalDecision()
      host.conversation.push({ role: 'assistant', content: answer })
      return { halted: true, haltEvent: host.streamDone(answer, {
        needsHumanDecision: true, decisionContext: context,
      }) } as const
    }
  }
  const scopeConflict = host.options.executionScope?.kind === 'conversation' ? null : readOnlyExecutionConflictReport({
    taskText: runtime.taskText, operation: effectiveOperation,
    verification: runtime.taskShape?.verification,
    executionProfile: host.executionProfile, presentationOnly: runtime.presentationOnly === true,
    foregroundCommands: host.getReadOnlyForegroundCommands(),
  });
  if (scopeConflict) {
    host.conversation.push({ role: 'assistant', content: scopeConflict.reason });
    return { halted: true, haltEvent: host.streamDone(scopeConflict.reason, { blockedReport: scopeConflict }) } as const;
  }
  // S01/#211: harness-generated repair guidance is only ever injected for an
  // execute-like operation. A READ_ONLY submission never receives the
  // generated edit mandate, and the injected text identifies itself as
  // guidance rather than user authorization (see compileIntentPlanUserMessage).
  if (host.options.intentPlanUserMessage && !isReadOnlyInspection)
    host.conversation.push({
      role: "user",
      content: host.options.intentPlanUserMessage,
    });
  // Implementor: inject the plan→execute handoff once per session, at the first
  // executable submission. Like the intent-plan guidance above, it must never
  // reach a READ_ONLY submission: an inspection-only request and
  // controller-generated IMPLEMENT-mode guidance must not coexist. A read-only
  // first message defers (does not drop) the handoff to the next executable turn.
  if (host.planHandoff && !host.planHandoffInjected && !isReadOnlyInspection) {
    host.planHandoffInjected = true;
    host.conversation.push({
      role: "user",
      content: formatPlanHandoffUserMessage(host.planHandoff),
    });
    if (host.parity.turnId) recordUserMessage(host.parity.eventLog, host.parity.turnId,
      formatPlanHandoffUserMessage(host.planHandoff),
      { name: 'plan_handoff', provenance: 'controller', authoritative: false });
    host.policyEventLog.record({
      at_turn: host._turnIndex,
      kind: "progress_policy",
      detail: `plan_execute_handoff:${host.planHandoff.planId}`,
    });
  }
  // R11: Reset text-only turn counter for each new submitMessageStream round.
  host.stallState = { ...host.stallState, textOnlyTurns: 0 };

  const resolvedIntent = runtime.taskIntent;

  // F1/C1: finalization and loop-control consume the same effective operation
  // policy as gating/fuses/progress. The legacy text classifier can say
  // `execute` for a READ_ONLY TaskShape (bare "how to fix …", fenced evidence
  // with no directive), and such a submission must not be pressed to patch,
  // gated as an execute task, or fed a mutation-oriented critic.
  const effectiveExecutePolicy =
    resolvedIntent === "execute" && !isReadOnlyInspection;
  const effectiveIntent: TaskIntent = effectiveExecutePolicy
    ? "execute"
    : "explain";

  // Admission already committed this exact canonical turn and task/attempt binding.
  if (
    host.options.intentPlanUserMessage &&
    !isReadOnlyInspection &&
    host.parity.turnId
  ) {
    recordUserMessage(
      host.parity.eventLog,
      host.parity.turnId,
      host.options.intentPlanUserMessage,
      {name:'intent_plan',provenance:'controller',authoritative:false},
    );
  }
  // S04/#214 C1: the turn's execution context is scoped per step by
  // `submitMessageStream` (scopeAsyncGenerator), so no context survives the
  // turn and no global turn id has to be set or restored here.

  // Refresh optional repository context before either system-prompt path.
  // A retained system message must not populate the prompt cache before the
  // refreshed map is ready. Waiting later in the loop cannot repair that cache.
  const mode = promptMode(host)
  const repositorySpan = host.currentTurnTelemetry.startPreparationSpan('repositoryContext');
  try {
    await ensureRepositoryContext(host, submissionGeneration, runtime, mode)
  }
  finally { repositorySpan.end(); }
  // A superseded preparation must not install context or begin execution.
  if (!host.isSubmissionCurrent(submissionGeneration))
    return { halted: true, haltEvent: null } as const;

  const systemPromptSpan = host.currentTurnTelemetry.startPreparationSpan('systemPrompt');
  try {
    const first = host.conversation[0]
    if (host.conversation.length === 1 || first?.role !== 'system') {
      host.conversation.unshift({ role: 'system', content: host.getOrBuildSystemPrompt(mode) })
    } else if (first.name !== 'compaction_capsule') {
      first.content = host.getOrBuildSystemPrompt(mode)
    }
  } finally { systemPromptSpan.end() }

  const maxTurns = Math.max(
    0,
    (host.taskAllowance?.grant.turnCap ?? host.limits.maxTurns) -
      (host.taskAllowance?.consumed.turns ?? 0),
  );
  host._sessionStartTime = Date.now();
  host.beginActiveExecution();

  return {
    halted: false,
    haltEvent: null,
    submissionGeneration,
    runtime,
    effectiveOperation,
    isReadOnlyInspection,
    resolvedIntent,
    effectiveExecutePolicy,
    effectiveIntent,
    modelName,
    providerName,
    maxTurns,
  };
}
