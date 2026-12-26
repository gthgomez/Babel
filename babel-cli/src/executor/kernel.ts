import { randomUUID } from "node:crypto";
import { deriveDeliveryStatus } from './deliveryStatus.js'
import { assessMutationEffect, hasUnresolvedOperationEffect, type MutationEffectStatus } from '../agent/mutationTools.js'
import { evaluateCriterionCompletionV1, isForegroundOnlyAcceptance } from '../authority/criterionCompletion.js';
import { verifierExecutionFingerprint } from '../services/verifierIdentity.js'
import type {
  ToolCallRequest,
  ToolContext,
  ToolResult,
} from "../localTools.js";
import { executeActionWithPolicy } from "../agent/toolExecutor.js";
import { evaluateGovernedIsolation } from '../config/benchmarkContainer.js';
import { getScopedExecutionProfile } from '../config/executionPolicySelection.js';
import type { WorkspaceExecutionOwner } from '../config/workspaceTrust.js';
import type { AgentAction } from "../agent/actions.js";

import {
  createChatEngineServices,
  type ChatEngineServices,
} from "../agent/chatEngineServices.js";
import {
  evaluateExecuteCompletionHonesty,
  selectCompletionProof,
  type CompletionProofSelection,
  type CompletionGateRejectReason,
} from "../agent/completionGatePolicy.js";
import type { TerminalOutcome } from "../schemas/agentContracts.js";
import {
  evaluateCompletionEvidence,
  evaluateCompletionEvidenceSync,
  type CompletionEvidenceEvaluation,
} from "../evidence/completionEvidence.js";
import type { AcceptanceContract } from "../evidence/acceptanceContracts.js";
import type { EvidenceGraph } from "../evidence/evidenceGraph.js";
import {
  EXECUTOR_CONTRACT_VERSION,
  EXECUTOR_KERNEL_VERSION,
  type BabelMode,
  type CompletionDecision,
  type ExecutorCompletionInput,
  type ExecutorVerifierReceipt,
  type ModePolicy,
  modePolicyFor,
} from "./contracts.js";
import {
  FINAL_REVISION_CONTRACT_VERSION,
  type FinalRevisionWitnessV1,
} from "../authority/finalRevision.js";

export type { ExecutorCompletionInput };

interface KernelToolMutationEvidence {
  status: MutationEffectStatus;
  paths: readonly string[];
  /** A real receipt/transaction must not be replaced by weaker inference. */
  hasEffectReceipt: boolean;
  /** Host-confirmed file transaction; never inferred from successful output. */
  writeCommitted: boolean;
}
const kernelToolMutationEvidence = new WeakMap<object, KernelToolMutationEvidence>();

/** Host transaction evidence survives ToolResult projection without trusting tool-supplied fields. */
export function getKernelToolMutationEvidence(result: ToolResult): KernelToolMutationEvidence | undefined {
  return kernelToolMutationEvidence.get(result);
}

/** Kernel input for the shared final-revision (`final-revision-v1`) decision. */
export interface FinalRevisionCompletionInput {
  /** True when the turn claims the final tree is verified. */
  verifiedClaim: boolean;
  finalRevision: FinalRevisionWitnessV1;
}

/** Shared execution substrate consumed by Chat, Plan, Deep, and protocol adapters. */
export interface ExecutorKernel {
  readonly version: typeof EXECUTOR_KERNEL_VERSION;
  readonly contractVersion: typeof EXECUTOR_CONTRACT_VERSION;
  readonly policy: ModePolicy;
  readonly services: ChatEngineServices;
  readonly completion: {
    decide(input: ExecutorCompletionInput): CompletionDecision;
    /**
     * Shared final-revision authority for Chat and Deep. Never promotes a
     * stale witness to success and never edits or deletes user bytes.
     */
    decideFinalRevision(input: FinalRevisionCompletionInput): CompletionDecision;
    evaluateEvidence(input: {
      contract: AcceptanceContract;
      graph: EvidenceGraph;
      projectRoot: string;
    }): Promise<CompletionEvidenceEvaluation>;
    /** Sync twin for Chat finalize (same authority as evaluateEvidence). */
    evaluateEvidenceSync(input: {
      contract: AcceptanceContract;
      graph: EvidenceGraph;
      projectRoot: string;
    }): CompletionEvidenceEvaluation;
  };
  readonly tools: {
    execute(
      request: ToolCallRequest,
      context: ToolContext,
    ): Promise<ToolResult>;
  };
  readonly ids: {
    operation(): string;
    mutationBatch(): string;
  };
}

function rejectionReason(reason: CompletionGateRejectReason): string {
  return reason === null ? "accepted" : reason;
}

function requestToAgentAction(request: ToolCallRequest): AgentAction {
  switch (request.tool) {
    case "file_read":
      return { type: "read_file", path: String(request.path ?? "") };
    case "directory_list":
      return { type: "list_dir", path: String(request.path ?? "."), ...(request.after !== undefined ? { after: request.after } : {}), ...(request.revision !== undefined ? { revision: request.revision } : {}) };
    case "grep":
      return {
        type: "grep",
        pattern: String(request.pattern ?? ""),
        ...(request.path ? { path: request.path } : {}),
      };
    case "glob":
      return { type: "glob", pattern: String(request.pattern ?? "") };
    case "file_write":
      return {
        type: "write_file",
        path: String(request.path ?? ""),
        content: String(request.content ?? ""),
        ...(request.createOnly ? { createOnly: true as const } : {}),
      };
    case "shell_exec":
      return {
        type: "run_command",
        command: String(request.command ?? ""),
        ...(request.working_directory
          ? { cwd: request.working_directory }
          : {}),
      };
    case "test_run":
      return {
        type: "test_run",
        command: String(request.command ?? ""),
        ...(request.working_directory
          ? { cwd: request.working_directory }
          : {}),
        ...(request.timeout_seconds !== undefined
          ? { timeout_seconds: request.timeout_seconds }
          : {}),
      };
    case "workspace_map":
      return {
        type: "workspace_map",
        ...(request.max_depth !== undefined
          ? { max_depth: request.max_depth }
          : {}),
        ...(request.max_files !== undefined
          ? { max_files: request.max_files }
          : {}),
      };
    case "git_context":
      return {
        type: "git_context",
        ...(request.format ? { format: request.format } : {}),
        ...(request.path ? { path: request.path } : {}),
        ...(request.max_lines !== undefined
          ? { max_lines: request.max_lines }
          : {}),
      };
    default:
      throw new Error(
        `Kernel cannot execute unsupported tool request: ${request.tool}`,
      );
  }
}

function isCurrentRedReceipt(receipt: ExecutorVerifierReceipt | null | undefined): boolean {
  return receipt != null && receipt.stale !== true &&
    Number.isInteger(receipt.exitCode) && receipt.exitCode !== 0
}

/**
 * A required check that is currently red vetoes every success class, including
 * a no-change conclusion. The model's own choice to run an unrelated optional
 * command does not veto when a required-command set is declared.
 */
function knownRedRequiredVerifier(
  input: ExecutorCompletionInput, selection?: CompletionProofSelection,
): ExecutorVerifierReceipt | undefined {
  // The display receipt is not an ordering authority. Use the same owned,
  // current attempts as the gate when the host supplies a verifier plan.
  if (selection) {
    return selection.unresolvedRelevantFailures
      .filter((receipt): receipt is ExecutorVerifierReceipt => !('exit_code' in receipt))
      .filter(isCurrentRedReceipt).at(-1)
  }
  const required = new Set(input.requiredVerifierCommands?.map(verifierExecutionFingerprint))
  // Without a declared required set there is no basis to say an arbitrary red
  // exploratory command invalidates the no-change conclusion.
  if (required.size === 0) return undefined
  const latest = new Map<string, ExecutorVerifierReceipt>()
  for (const receipt of input.executedVerifierLedger ?? []) latest.set(verifierExecutionFingerprint(receipt.command), receipt)
  if (input.lastVerifierReceipt) latest.set(verifierExecutionFingerprint(input.lastVerifierReceipt.command), input.lastVerifierReceipt)
  for (const [key, receipt] of latest) {
    if (required.has(key) && isCurrentRedReceipt(receipt)) return receipt
  }
  return undefined
}

function decideCompletion(input: ExecutorCompletionInput): CompletionDecision {
  const evidenceRefs = input.evidenceRefs ?? [];
  const finalRevision = input.finalRevision ?? undefined;

  if (input.mode === "plan" || input.requestedOutcome === "PLAN_COMPLETE") {
    const planCompletion =
      input.mode === "plan" && input.requestedOutcome === "PLAN_COMPLETE";
    const rejectedExecutorCompletion =
      input.mode === "plan" &&
      (input.requestedOutcome === "VERIFIED_COMPLETE" ||
        input.requestedOutcome === "UNVERIFIED_PATCH");
    return {
      requestedOutcome: input.requestedOutcome,
      finalOutcome:
        planCompletion || rejectedExecutorCompletion
          ? "PLAN_COMPLETE"
          : input.requestedOutcome,
      allowed: planCompletion,
      reason: planCompletion
        ? "plan_artifact_complete"
        : rejectedExecutorCompletion
          ? "executor_plan_mismatch"
          : "plan_terminal_preserved",
      ...(input.workspaceRevision
        ? { workspaceRevision: input.workspaceRevision }
        : {}),
      evidenceRefs,
      policyVersion: EXECUTOR_CONTRACT_VERSION,
    };
  }

  const noChangeRequested = input.requestedOutcome === 'NO_CHANGE_REQUIRED'
  const requireNoChangeAcceptance = noChangeRequested &&
    (input.requireNoChangeAcceptance ?? input.acceptance !== undefined)
  const requiresAcceptance = input.requestedOutcome === 'VERIFIED_COMPLETE' || requireNoChangeAcceptance
  // A missing pass can demote a check to unverified before it reaches the
  // kernel. A current, ordered failure still explains what actually happened.
  const unverifiedCheck = input.mode === 'chat' && !input.hasWrite && input.requestedOutcome === 'UNVERIFIED_PATCH'
  const ownedRequiredSelection = input.verifierOwner && input.requiredVerifiers?.length
    ? selectCompletionProof({
        owner: input.verifierOwner,
        requiredVerifiers: input.requiredVerifiers,
        currentRevisionHash: input.currentWorkspaceRevisionHash ?? '',
        ...(input.currentReceiptRevisionHashes !== undefined ? { currentReceiptRevisionHashes: input.currentReceiptRevisionHashes } : {}),
        receipts: input.executedVerifierLedger ?? (input.lastVerifierReceipt ? [input.lastVerifierReceipt] : []),
      })
    : undefined
  const acceptance = requiresAcceptance
    ? evaluateCriterionCompletionV1(input.acceptance) : undefined;
  const gate = evaluateExecuteCompletionHonesty({
    verifiedForegroundCheck: input.requestedOutcome === 'VERIFIED_COMPLETE' && !input.hasWrite &&
      acceptance?.verified === true && isForegroundOnlyAcceptance(input.acceptance?.contract) &&
      ownedRequiredSelection?.selectedCoveringReceipts.length === 1 &&
      input.requiredVerifierCommands?.length === 1 && input.requiredVerifiers?.length === 1,
    ...(ownedRequiredSelection ? { proofSelection: ownedRequiredSelection } : {}),
    hasWrite: input.hasWrite,
    // A checked no-change conclusion is valid evidence only when it is not
    // claiming a patch; inspectable completion never certifies a mutation.
    ...(input.requestedOutcome !== 'VERIFIED_COMPLETE' ? { allowInspectedNoChange: true } : {}),
    policy: requiresAcceptance ? 'strict' : input.verificationPolicy,
    ...(requiresAcceptance || input.requiredVerifiers !== undefined
      ? { requiredVerifiers: input.requiredVerifiers ?? [] } : {}),
    ...(input.verifierOwner ? { verifierOwner: input.verifierOwner } : {}),
    currentWorkspaceRevisionHash: input.currentWorkspaceRevisionHash ?? null,
    ...(input.currentReceiptRevisionHashes !== undefined ? { currentReceiptRevisionHashes: input.currentReceiptRevisionHashes } : {}),
    lastVerifierReceipt: input.lastVerifierReceipt ?? null,
    toolCallLog: input.toolCallLog,
    requiredVerifierCommands: input.requiredVerifierCommands ?? null,
    executedVerifierLedger: input.executedVerifierLedger ?? null,
    verifierEvidenceErrors: input.verifierEvidenceErrors ?? null,
  });
  const finalRevisionStale = finalRevision?.status === 'stale';
  const effectUnproven = finalRevision?.reason?.startsWith('effect_unproven') === true;
  const unresolvedEffects = input.toolCallLog.some(hasUnresolvedOperationEffect);
  const noChangeProofRequired = noChangeRequested && (requireNoChangeAcceptance || input.finalRevisionRequired !== false)
  const noChangeUnproven = noChangeProofRequired && finalRevision?.status !== 'verified';
  // A current required red check vetoes no-change too: the task's own
  // acceptance is not satisfied even though no bytes were edited.
  const currentCheck = unverifiedCheck && ownedRequiredSelection && !input.verifierEvidenceErrors?.length &&
    !ownedRequiredSelection.evidenceErrors.length && !ownedRequiredSelection.integrityFindings.length
  const requiredFailure = knownRedRequiredVerifier(input, ownedRequiredSelection)
  const redRequiredVerifier = noChangeRequested || currentCheck ? requiredFailure : undefined
  const noChangeRedVeto = redRequiredVerifier !== undefined
  const requiredVerifierFailure = !input.hasWrite && redRequiredVerifier?.authority === true &&
    redRequiredVerifier.stale === false
    ? { command: redRequiredVerifier.command, exitCode: redRequiredVerifier.exitCode }
    : undefined
  // Inspecting stable bytes proves currency. A repair already satisfied by those
  // bytes also needs the same current verifier and criterion evidence as a patch.
  const noChangeAcceptanceFailure = noChangeRequested && (input.hasWrite ||
    (requireNoChangeAcceptance && (!gate.allow || !acceptance?.verified)))
  const noChangeRejected = noChangeUnproven || noChangeRedVeto || noChangeAcceptanceFailure || (noChangeRequested && unresolvedEffects)
  const directForegroundProof = acceptance?.verified === true && isForegroundOnlyAcceptance(input.acceptance?.contract) &&
    (input.requiredVerifierCommands?.length ?? 0) === 0 && (input.requiredVerifiers?.length ?? 0) === 0 &&
    (input.verifierEvidenceErrors?.length ?? 0) === 0 && !input.lastVerifierReceipt &&
    (input.executedVerifierLedger?.length ?? 0) === 0 &&
    (gate.reason === 'no_writes' || gate.reason === 'verifier_missing' || gate.reason === 'verifier_receipt_invalid');
  // A foreground-only run proves its own execution without making a file claim.
  const missingRevision = input.requestedOutcome === 'VERIFIED_COMPLETE' && !directForegroundProof &&
    (input.finalRevisionRequired === true || finalRevision != null) && finalRevision?.status !== 'verified'
  const verified = input.requestedOutcome === 'VERIFIED_COMPLETE' &&
    input.proof?.compliant === true && (gate.allow || directForegroundProof) && acceptance?.verified === true &&
    !missingRevision && !finalRevisionStale && !effectUnproven && !unresolvedEffects && !noChangeRejected;
  const finalOutcome: TerminalOutcome =
    input.requestedOutcome === "VERIFIED_COMPLETE" && verified
      ? "VERIFIED_COMPLETE"
      : input.requestedOutcome === "VERIFIED_COMPLETE"
        ? "UNVERIFIED_PATCH"
        : requiredVerifierFailure
          ? "AGENT_FAILURE"
          : noChangeRejected
            ? "UNVERIFIED_PATCH"
            : input.requestedOutcome;
  const finalRevisionReason = noChangeUnproven || (missingRevision && !finalRevisionStale)
    ? `final_revision_${finalRevision?.status ?? 'unavailable'}:${finalRevision?.reason ?? 'no_current_bytes_proof'}`
    : "final_revision_stale";

  const decision: CompletionDecision = {
    requestedOutcome: input.requestedOutcome,
    finalOutcome,
    allowed: noChangeRejected || finalRevisionStale
      ? false
      : input.requestedOutcome !== "VERIFIED_COMPLETE" || verified,
    reason: verified
      ? "proof_carrying_completion_accepted"
      : unresolvedEffects
        ? 'completion_downgraded:unresolved_operation_effect'
      : effectUnproven
        ? finalRevision?.reason ?? 'effect_unproven:config_capable_git'
      : noChangeRedVeto
        ? "no_change_rejected:required_check_red"
      : noChangeUnproven || missingRevision || finalRevisionStale
        ? finalRevisionReason
      : noChangeAcceptanceFailure
        ? `no_change_rejected:${input.hasWrite ? 'mutation' : !gate.allow ? rejectionReason(gate.reason) : `acceptance_${acceptance?.status.toLowerCase() ?? 'unknown'}`}`
        : input.requestedOutcome === "VERIFIED_COMPLETE"
        ? `completion_downgraded:${input.proof && !input.proof.compliant ? "evidence_incomplete" : !gate.allow ? rejectionReason(gate.reason) : `acceptance_${acceptance?.status.toLowerCase() ?? 'unknown'}`}`
        : "non_verified_terminal_preserved",
    ...(requiredVerifierFailure ? { requiredVerifierFailure } : {}),
    ...(input.workspaceRevision
      ? { workspaceRevision: input.workspaceRevision }
      : {}),
    ...(finalRevision ? { finalRevision } : {}),
    ...(finalRevision?.stale_paths.length ? { stalePaths: [...finalRevision.stale_paths] } : {}),
    evidenceRefs,
    policyVersion: finalRevision
      ? `${EXECUTOR_CONTRACT_VERSION}+${FINAL_REVISION_CONTRACT_VERSION}`
      : EXECUTOR_CONTRACT_VERSION,
  };
  decision.delivery = deriveDeliveryStatus({
    outcome: finalOutcome, hasChanges: input.hasWrite, finalRevision,
    reason: decision.reason,
    integrityErrors: Boolean(input.verifierEvidenceErrors?.length),
    failedRequiredCheck: requiredFailure !== undefined,
    unresolvedEffects,
  })
  return decision
}

/**
 * Revision-only decision for a host that has already derived the verifier
 * obligation. Deep finalization consumes it; Chat no-change publication uses
 * `decide()` with the same witness. A verified claim needs a verified witness;
 * every other claim remains explicitly `UNVERIFIED_PATCH` (never certified).
 */
function decideFinalRevisionCompletion(
  input: FinalRevisionCompletionInput,
): CompletionDecision {
  const stale = input.finalRevision.status === 'stale';
  const effectUnproven = input.finalRevision.reason?.startsWith('effect_unproven') === true;
  const verified = input.finalRevision.status === 'verified';
  const requestedOutcome: TerminalOutcome = input.verifiedClaim ? 'VERIFIED_COMPLETE' : 'UNVERIFIED_PATCH';
  const finalOutcome: TerminalOutcome =
    requestedOutcome === 'VERIFIED_COMPLETE' && verified && !stale
      ? 'VERIFIED_COMPLETE'
      : requestedOutcome === 'VERIFIED_COMPLETE'
        ? 'UNVERIFIED_PATCH'
        : requestedOutcome;
  const reason = verified && !stale
    ? 'final_revision_verified'
    : effectUnproven
      ? input.finalRevision.reason ?? 'effect_unproven:config_capable_git'
      : stale
        ? `final_revision_stale:${input.finalRevision.reason ?? 'changed_bytes'}`
        : `final_revision_${input.finalRevision.status}:${input.finalRevision.reason ?? 'unproven'}`;
  return {
    requestedOutcome,
    finalOutcome,
    allowed: requestedOutcome !== 'VERIFIED_COMPLETE' || (verified && !stale) || effectUnproven,
    reason,
    finalRevision: input.finalRevision,
    ...(input.finalRevision.stale_paths.length ? { stalePaths: [...input.finalRevision.stale_paths] } : {}),
    evidenceRefs: [],
    policyVersion: `${EXECUTOR_CONTRACT_VERSION}+${FINAL_REVISION_CONTRACT_VERSION}`,
  };
}

const KERNEL_MUTATION_TOOLS = new Set([
  "file_write",
  "shell_exec",
  "test_run",
]);

/** Create the mode-neutral executor substrate without selecting an orchestrator. */
export function createExecutorKernel(
  mode: BabelMode = "chat",
  services: ChatEngineServices = createChatEngineServices(),
  localCodeTask?: WorkspaceExecutionOwner,
): ExecutorKernel {
  const policy = modePolicyFor(mode);
  return {
    version: EXECUTOR_KERNEL_VERSION,
    contractVersion: EXECUTOR_CONTRACT_VERSION,
    policy,
    services,
    completion: {
      decide: decideCompletion,
      decideFinalRevision: decideFinalRevisionCompletion,
      evaluateEvidence: evaluateCompletionEvidence,
      evaluateEvidenceSync: evaluateCompletionEvidenceSync,
    },
    tools: {
      async execute(request, context) {
        if (
          policy.mutationPolicy === "read_only" &&
          KERNEL_MUTATION_TOOLS.has(request.tool)
        ) {
          return {
            exit_code: 1,
            stdout: "",
            stderr: "plan_read_only: mutation tools are denied in Plan mode at the executor kernel boundary.",
          };
        }
        // The authority gate must see the same runtime boundary the sandbox
        // will enforce. Omitted facts mean unavailable, even with Docker ready.
        const isolation = evaluateGovernedIsolation(
          getScopedExecutionProfile(process.env['BABEL_EXECUTION_PROFILE']),
          process.env['BABEL_BENCHMARK_DOCKER_IMAGE'] ?? null,
        );
        const result = await executeActionWithPolicy(
          requestToAgentAction(request),
          "workspace_write",
          localCodeTask && !context.projectRoot ? { ...context, projectRoot: localCodeTask.root } : context,
          {
            mode,
            ...(localCodeTask && mode === 'deep' ? { localCodeTask } : {}),
            isolationRequired: isolation.kind !== 'host_profile',
            isolationAvailable: isolation.kind === 'docker',
            hostFallbackAllowed: isolation.kind === 'host_escalated' || isolation.kind === 'host_profile',
          },
        );
        const last = result.results[result.results.length - 1];
        // Aggregating a single Deep command discards supervisor outcomes and
        // the sandbox's private record of the argv and cwd actually started.
        const projected = (request.tool === 'file_write' ||
            (mode === 'deep' && (request.tool === 'shell_exec' || request.tool === 'test_run'))) &&
            result.results.length === 1 && last ? last : {
          exit_code: last?.exit_code ?? 1,
          stdout: result.results.map((entry) => entry.stdout).join("\n"),
          stderr: result.results
            .map((entry) => entry.stderr)
            .filter(Boolean)
            .join("\n"),
          ...(last?.directory_page ? { directory_page: last.directory_page } : {}),
        };
        const effect = assessMutationEffect({ tool: request.tool, exitCode: projected.exit_code,
          policyBlocked: result.policyBlocked, preDispatchNoEffect: result.preDispatchNoEffect,
          mutationPaths: result.mutationPaths, mutationReceipt: result.mutationReceipt,
          effectTransaction: result.effectTransaction });
        kernelToolMutationEvidence.set(projected, Object.freeze({ status: effect.status,
          hasEffectReceipt: Boolean(result.mutationReceipt || result.effectTransaction),
          writeCommitted: !result.policyBlocked && result.mutationReceipt?.status === 'committed',
          paths: Object.freeze([...(result.mutationPaths ?? [])]) }));
        return projected;
      },
    },
    ids: {
      operation: () => randomUUID(),
      mutationBatch: () => randomUUID(),
    },
  };
}
