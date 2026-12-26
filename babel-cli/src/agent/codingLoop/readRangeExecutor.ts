import {requireProjectRoot} from '../chatExecutionScope.js';
/**
 * read_range executor path — extracted from chatEngineActionExecutor.ts to
 * stay under the repo's 2,000-line file-size ratchet (same pattern as the
 * background-shell handlers in chatBackgroundShell.ts).
 */
import { createHash } from "node:crypto";
import { observeLiteral } from './inspectionLiteral.js'

import { resolveChatRangePath } from "../chatReadOnly.js";
import {
  decideReadInjection,
  formatReadObservation,
  readFileWindow,
  rememberReadInjection,
} from "./readWindow.js";
import {
  applyWorkingStateEvent,
  formatRecoveryReadReference,
  recordControllerRecoveryStrategy,
} from "./workingState.js";
import { isDiscriminatingInspectionEvidence } from "../chatEngineHelpers.js";
import { recoveryTargetIdentity } from "./recoveryIdentity.js";
import { hashFinalRevisionFile } from '../../authority/finalRevision.js';
import type { ChatEngineActionExecutorHost } from "../chatEngineContracts.js";
import type { ChatToolAction } from "../chatToolDefinitions.js";
import type { ChatActionResult, ChatCallbacks } from "../chatEngineContracts.js";

export interface ReadRangeActionContext {
  host: ChatEngineActionExecutorHost;
  action: Extract<ChatToolAction, { type: "read_range" }>;
  tool: string;
  target: string;
  toolId: number;
  meta: { index: number; idempotencyKey?: string };
  ownerGeneration: number;
  callbacks: ChatCallbacks;
  signal?: AbortSignal;
}

/** Execute a read_range action: windowed read with cache + recovery evidence. */
export async function executeReadRangeAction(
  ctx: ReadRangeActionContext,
): Promise<ChatActionResult> {
  const { host, action, tool, target, toolId, meta } = ctx;
  const rPath = resolveChatRangePath(requireProjectRoot(host.options), action.file_path);
  host.persistToolStartedAtExecutorDispatch(action, meta);
  const bindingBefore = host.workingState.recoveryGate ? host.currentRecoveryBinding() : null;
  const targetBefore = recoveryTargetIdentity(requireProjectRoot(host.options), action.file_path);
  const revisionHash = hashFinalRevisionFile(requireProjectRoot(host.options), action.file_path);
  const streamed = await readFileWindow(rPath, {
    kind: "range",
    startLine: action.start_line,
    endLine: action.end_line,
  }, { ...(ctx.signal ? { signal: ctx.signal } : {}) });
  // R0-8: the read is a suspension point; a superseded submission must not
  // append its result for the new task.
  if (!host.isSubmissionCurrent(ctx.ownerGeneration)) {
    return host.settleStaleActionResult(
      tool,
      target,
      meta.index,
      "parent submission superseded before the action settled",
    );
  }
  const rHash = streamed.fileHash;
  const rKey = host.readCacheKey(rPath);
  const evaluated = {
    decision: decideReadInjection({
      pathKey: rKey,
      fileHash: rHash,
      request: {
        kind: "range" as const,
        startLine: action.start_line,
        endLine: action.end_line,
      },
      cache: host.readCache,
      contextEpoch: host.readContextEpoch,
    }),
    window: streamed.window,
  };
  if (!evaluated.decision.skip) {
    rememberReadInjection(host.readCache, evaluated.decision.cacheKey, rHash);
  }
  // read_range does not bump fullReadCounts (line windows allowed)
  host.noteToolForReadThrash(tool);
  if (
    evaluated.window.lines.length === 0 &&
    (action.start_line > Math.max(1, evaluated.window.totalLines))
  ) {
    host.toolCallLog.push({
      tool,
      target,
      detail: "error",
      error: "start_line out of range",
      index: meta.index,
      exit_code: 1,
    });
    ctx.callbacks?.onToolComplete?.(toolId, "error", "start_line out of range", 1);
    return {
      index: meta.index,
      observation: `### read_range ${target}\nError: start_line (${action.start_line}) exceeds file length (${evaluated.window.totalLines})`,
    };
  }
  const readCoverage = {
    startLine: evaluated.window.startLine, endLine: evaluated.window.endLine,
    totalLines: evaluated.window.totalLines, byteTruncated: evaluated.window.byteTruncated === true,
    reachesEnd: !evaluated.window.byteTruncated && evaluated.window.endLine === evaluated.window.totalLines,
    completeFile: !evaluated.window.byteTruncated && evaluated.window.startLine === 1 &&
      evaluated.window.endLine === evaluated.window.totalLines,
  }
  observeLiteral(host.options.task, readCoverage, evaluated.window.lines)
  host.toolCallLog.push({
    tool,
    target,
    detail: `${evaluated.window.lines.length} lines`,
    index: meta.index,
    exit_code: 0,
    ...(revisionHash === rHash ? { read_revision_hash: revisionHash } : {}),
    readCoverage,
  });
  ctx.callbacks?.onToolComplete?.(
    toolId,
    `${evaluated.window.lines.length} lines`,
    undefined,
    0,
  );
  let reference = "";
  if (host.isSubmissionCurrent(ctx.ownerGeneration)) {
    const evidence = `${action.type}:${target}`;
    const discrimination = isDiscriminatingInspectionEvidence(
      host.workingState,
      action,
      targetBefore === recoveryTargetIdentity(requireProjectRoot(host.options), action.file_path) ? targetBefore : null,
      host.workingState.recoveryGate ? host.currentRecoveryBinding() : null,
      createHash("sha256").update(evaluated.window.lines.join("\n")).digest("hex"),
      { startLine: evaluated.window.startLine, endLine: evaluated.window.endLine, totalLines: evaluated.window.totalLines,
        completeFile: !evaluated.window.truncated && !evaluated.window.byteTruncated && evaluated.window.startLine === 1 && evaluated.window.endLine === evaluated.window.totalLines,
        byteTruncated: evaluated.window.byteTruncated === true },
      bindingBefore,
    );
    host.workingState = applyWorkingStateEvent(host.workingState, {
      type: "add_evidence",
      evidence,
      file: action.file_path,
      discriminating: discrimination.discriminating,
      ...(discrimination.provenance ? { provenance: discrimination.provenance } : {}),
    });
    if (discrimination.provenance) {
      reference = formatRecoveryReadReference(host.workingState, discrimination.provenance);
      host.persistRecoveryWorkingState();
    }
    if (discrimination.discriminating) {
      host.workingState = recordControllerRecoveryStrategy(host.workingState, {
        target,
        evidence,
      });
      host.persistRecoveryWorkingState();
    }
    host.finishRecoveryLocalizationInspection({
      tool: "read_range",
      rawTarget: action.file_path,
      content: evaluated.window.lines.join("\n"),
      succeeded: true,
      startLine: evaluated.window.startLine,
    });
  }
  return {
    index: meta.index,
    observation: [formatReadObservation("read_range", target, evaluated.window), reference].filter(Boolean).join("\n"),
    admittedProjectRead: true,
  };
}
