import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { renameSync, writeFileSync } from "node:fs";
import {
  captureCostBaselineUsd,
  globalCostTracker,
} from "../services/costTracker.js";
import type {
  ChatEngineLimits,
  ChatRunLimiter,
} from "../config/chatEngineLimits.js";
import { CHAT_WALL_CEILING_MS, describeWallAllowance, effectiveTaskWallCapMs } from "../config/chatEngineLimits.js";
import {
  deriveChildAllowance,
  taskOwnerAllowanceAccountingComplete,
  type ChildBudgetLimiter,
  type InheritedChildAllowance,
} from "./childBudget.js";
import type {
  ChatTaskAllowanceSnapshot,
  ChatAllowanceCostCap,
  ChatAllowanceGrant,
} from "./chatEngineContracts.js";
import type { TurnRuntimeSnapshot } from "./turnRuntime.js";
import { OpenCodeGoBudget, OpenCodeGoBudgetError } from "../runners/openCodeGoBudget.js";
import {
  handleOwnerChargePersistFailure,
  ownerAccountingFaultBlocksRuntime,
} from "./ownerChargePersistPolicy.js";
import type { OpenCodeGoRunnerOptions } from "../runners/openCodeGoApi.js";
import {
  parseOwnerAccountingFaults,
  type OwnerAccountingFault,
  type ChatEngineOwnerAccounting,
} from "./chatEngineOwnerAccounting.js";

export interface ChatTaskAllowanceHost {
  readonly engineRunDir: string;
  limits: ChatEngineLimits;
  taskAllowance: ChatTaskAllowanceSnapshot | null;
  taskCostBaselineUsd: number;
  taskCostScopeUnavailable: boolean;
  activeExecutionCheckpointMs: number | null;
  lastTurnRuntime: TurnRuntimeSnapshot | null;
  criticRepairCostCapUsd: number | null;
  postWriteRepairWallCapMs: number | null;
  postWriteRepairRestrict: boolean;
  budgetExceeded: boolean;
  budgetLastChanceDone: boolean;
  terminatingLimiter: ChatRunLimiter | null;
  terminalLimiterReason: string | null;
  readonly ownerAccountingFaults: Map<string, OwnerAccountingFault[]>;
  readonly ownerAccounting: ChatEngineOwnerAccounting;
}

export function allowanceCostCap(costCapUsd: number): ChatAllowanceCostCap {
  return Number.isFinite(costCapUsd)
    ? { kind: "finite", usd: costCapUsd }
    : { kind: "unlimited" };
}

export function allowanceCostCapUsd(costCap: ChatAllowanceCostCap): number {
  return costCap.kind === "finite" ? costCap.usd : Infinity;
}

export class ChatEngineTaskAllowance {
  private goReservation: { taskOwnerId: string; budget: OpenCodeGoBudget } | null = null;
  constructor(private readonly host: ChatTaskAllowanceHost) {}

  /** Bind every Go phase to the existing durable task grant and reservation owner. */
  resolveGoRunnerOptions(): OpenCodeGoRunnerOptions {
    const allowance = this.host.taskAllowance;
    if (!allowance || this.host.taskCostScopeUnavailable) throw new OpenCodeGoBudgetError();
    const taskOwnerId = allowance.taskOwnerId;
    if (this.goReservation?.taskOwnerId !== taskOwnerId) {
      const limitUsd = allowanceCostCapUsd(allowance.grant.costCap);
      this.goReservation = {
        taskOwnerId,
        budget: new OpenCodeGoBudget({
          statePath: join(this.host.engineRunDir, `go-budget-${createHash("sha256").update(taskOwnerId).digest("hex")}.json`),
          jobId: taskOwnerId,
          limitUsd,
          currentGrant: () => {
            const current = this.host.taskAllowance;
            if (this.host.taskCostScopeUnavailable || current?.taskOwnerId !== taskOwnerId) throw new OpenCodeGoBudgetError();
            return { grantId: current.grant.grantId, revision: current.grant.revision ?? 0,
              limitUsd: allowanceCostCapUsd(current.grant.costCap) };
          },
          requireExistingState: allowance.goReservationRequired === true || allowance.accountedChargeIds.length > 0,
          currentLimitUsd: () => {
            if (this.host.taskCostScopeUnavailable || this.host.taskAllowance?.taskOwnerId !== taskOwnerId) {
              throw new OpenCodeGoBudgetError();
            }
            return this.effectiveCostCapUsd();
          },
        }),
      };
      // Persist before any possible reservation/dispatch. A crash or denied
      // first attempt may conservatively block resume when state is absent.
      allowance.goReservationRequired = true;
      this.persistTaskAllowance();
      if (this.host.taskCostScopeUnavailable) throw new OpenCodeGoBudgetError();
    }
    return { budget: this.goReservation.budget, sessionId: taskOwnerId };
  }

  checkpointActiveWall(nowMs = Date.now()): void {
    const allowance = this.host.taskAllowance;
    if (!allowance || this.host.activeExecutionCheckpointMs === null) return;
    allowance.consumed.activeWallMs += Math.max(
      0,
      nowMs - this.host.activeExecutionCheckpointMs,
    );
    this.host.activeExecutionCheckpointMs = nowMs;
  }

  persistTaskAllowance(): void {
    const allowance = this.host.taskAllowance;
    if (!allowance) return;
    if (this.host.taskCostScopeUnavailable) return;
    this.checkpointActiveWall();
    allowance.accountingEpoch = globalCostTracker.getAccountingEpoch();
    allowance.consumed.costUsd = this.currentTaskCostUsd();
    allowance.consumed.unknownChargeCount =
      globalCostTracker.getTaskSummary(allowance.taskOwnerId)
        .unknownChargeCount ?? 0;
    const chargeIds = globalCostTracker.getTaskChargeIds(allowance.taskOwnerId);
    allowance.accountedChargeIds = this.hasUnpersistedFinancialJournal()
      ? [...new Set([...allowance.accountedChargeIds, ...chargeIds])]
      : chargeIds;
    allowance.activeExecution =
      this.host.activeExecutionCheckpointMs !== null;
    allowance.repair = {
      criticRepairCostCapUsd: this.host.criticRepairCostCapUsd,
      postWriteRepairWallCapMs: this.host.postWriteRepairWallCapMs,
      postWriteRepairRestrict: this.host.postWriteRepairRestrict,
    };
    if (this.host.lastTurnRuntime)
      allowance.lastTurnRuntime = this.host.lastTurnRuntime;
    const ownerFaults = [...this.host.ownerAccountingFaults.values()].flat();
    if (ownerFaults.length > 0) allowance.accountingFaults = ownerFaults;
    else delete allowance.accountingFaults;
    const finiteCost = allowance.grant.costCap.kind === "finite";
    try {
      this.host.ownerAccounting.persistOwnerCharges(allowance.taskOwnerId);
    } catch (error) {
      const faultScope: import("./chatEngineProviderAccounting.js").ChatUsageScope = {
        taskOwnerId: allowance.taskOwnerId,
        accountingEpoch: allowance.accountingEpoch,
        chargeId: null,
        turnId: null,
      };
      if (allowance.grant.revision !== undefined) {
        faultScope.ownerGeneration = allowance.grant.revision;
      }
      const blocks = handleOwnerChargePersistFailure(
        {
          taskAllowance: this.host.taskAllowance,
          recordOwnerAccountingFault: this.host.ownerAccounting.recordOwnerAccountingFault.bind(
            this.host.ownerAccounting,
          ),
        },
        faultScope,
        error,
        true,
      );
      if (blocks) {
        this.host.taskCostScopeUnavailable = true;
        return;
      }
    }
    try {
      const path = join(this.host.engineRunDir, "task-budget.json");
      const tmpPath = `${path}.tmp-${process.pid}`;
      writeFileSync(tmpPath, JSON.stringify(allowance), "utf8");
      renameSync(tmpPath, path);
    } catch {
      this.host.taskCostScopeUnavailable = true;
    }
  }

  createTaskAllowance(limits=this.host.limits): ChatTaskAllowanceSnapshot {
    return {
      schemaVersion: 2,
      taskOwnerId: randomUUID(),
      accountingEpoch: globalCostTracker.getAccountingEpoch(),
      grant: {
        grantId: randomUUID(),
        revision: 0,
        provenance: "chat-engine-initial",
        costCap: allowanceCostCap(limits.maxCostUsd),
        wallCapMs: limits.maxWallMs,
        wallAllowance: describeWallAllowance(limits.maxWallMs),
        turnCap: limits.maxTurns,
      },
      consumed: {
        costUsd: 0,
        unknownChargeCount: 0,
        activeWallMs: 0,
        turns: 0,
      },
      repair: {
        criticRepairCostCapUsd: null,
        postWriteRepairWallCapMs: null,
        postWriteRepairRestrict: false,
      },
      accountedChargeIds: [],
      activeExecution: false,
      taskCostBaselineUsd: captureCostBaselineUsd(),
    };
  }

  startIndependentTaskCostScope(): void {
    this.host.taskCostScopeUnavailable = false;
    this.host.taskAllowance = this.createTaskAllowance();
    this.host.taskCostBaselineUsd = this.host.taskAllowance.taskCostBaselineUsd;
    this.host.activeExecutionCheckpointMs = null;
    this.persistTaskAllowance();
  }

  currentTaskCostUsd(): number {
    const allowance = this.host.taskAllowance;
    if (!allowance) return 0;
    const summary = globalCostTracker.getTaskSummary(allowance.taskOwnerId);
    // A stale journal cannot erase the runtime checkpoint's known lower bound.
    // Missing receipts remain unknown; no invoice or per-charge usage is invented.
    return this.hasUnpersistedFinancialJournal() && !summary.estimateComplete
      ? Math.max(allowance.consumed.costUsd, summary.totalCostUSD)
      : summary.totalCostUSD;
  }

  private hasUnpersistedFinancialJournal(): boolean {
    const allowance = this.host.taskAllowance;
    return allowance?.grant.costCap.kind === 'unlimited' &&
      this.host.ownerAccountingFaults.get(allowance.taskOwnerId)?.some(
        fault => fault.kind === 'persistence-failure' && fault.persistenceFailureClass === 'financial-journal-io',
      ) === true;
  }

  currentTaskActiveWallMs(nowMs = Date.now()): number {
    const allowance = this.host.taskAllowance;
    if (!allowance) return 0;
    return (
      allowance.consumed.activeWallMs +
      (this.host.activeExecutionCheckpointMs === null
        ? 0
        : Math.max(0, nowMs - this.host.activeExecutionCheckpointMs))
    );
  }

  restorePersistedTaskBudget(
    persisted: ChatTaskAllowanceSnapshot | null,
  ): void {
    if (persisted?.lastTurnRuntime?.verificationApproval) {
      // The budget checkpoint is a cache, not the canonical decision journal.
      // Reopening may restore this projection only after validating the bound
      // user reply against its original pending task and exact condition.
      const { verificationApproval: _cachedApproval, ...pending } = persisted.lastTurnRuntime;
      persisted = { ...persisted, lastTurnRuntime: { ...pending,
        ...(pending.taskShape?.verification ? { taskShape: { ...pending.taskShape,
          verification: { allowNewFiles: false } } } : {}),
      } };
    }
    for (const fault of persisted?.accountingFaults ?? []) {
      const faults =
        this.host.ownerAccountingFaults.get(fault.taskOwnerId) ?? [];
      if (
        !faults.some(
          (existing) => JSON.stringify(existing) === JSON.stringify(fault),
        )
      )
        faults.push(fault);
      this.host.ownerAccountingFaults.set(fault.taskOwnerId, faults);
    }
    const persistedFaults =
      this.host.ownerAccountingFaults.get(persisted?.taskOwnerId ?? "") ?? [];
    const blockingFaults =
      persisted === null
        ? []
        : persistedFaults.filter((fault) =>
            ownerAccountingFaultBlocksRuntime(fault, persisted.grant.costCap),
          );
    this.host.taskCostScopeUnavailable =
      persisted === null ||
      persisted.lastTurnRuntime === undefined ||
      blockingFaults.length > 0;
    this.host.activeExecutionCheckpointMs = null;
    if (!persisted) {
      this.host.taskAllowance = null;
      this.host.taskCostBaselineUsd = captureCostBaselineUsd();
      this.host.lastTurnRuntime = null;
      return;
    }
    this.host.taskAllowance = persisted;
    this.host.taskCostBaselineUsd = persisted.taskCostBaselineUsd;
    this.host.lastTurnRuntime = persisted.lastTurnRuntime ?? null;
    this.host.criticRepairCostCapUsd = persisted.repair.criticRepairCostCapUsd;
    // Parsing has validated the explicit unlimited marker. Older checkpoints
    // may still carry a finite deadline derived by the repair-window policy.
    if (persisted.grant.wallCapMs === Infinity) {
      persisted.repair.postWriteRepairWallCapMs = null;
    }
    this.host.postWriteRepairWallCapMs =
      persisted.repair.postWriteRepairWallCapMs;
    this.host.postWriteRepairRestrict =
      persisted.repair.postWriteRepairRestrict;
    globalCostTracker.restoreTaskUsage(persisted.taskOwnerId, {
      totalCostUSD: persisted.consumed.costUsd,
      chargeIds: persisted.accountedChargeIds,
      unknownChargeCount: this.hasUnpersistedFinancialJournal()
        ? Math.max(persisted.consumed.unknownChargeCount ?? 1,
            persisted.accountedChargeIds.length - globalCostTracker.getTaskChargeObservations(persisted.taskOwnerId).length)
        : persisted.consumed.unknownChargeCount ?? 1,
    });
    if (!this.host.taskCostScopeUnavailable && this.hasUnpersistedFinancialJournal()) {
      globalCostTracker.retainUnjournaledTaskCheckpoint(persisted.taskOwnerId, {
        totalCostUSD: persisted.consumed.costUsd,
        chargeIds: persisted.accountedChargeIds,
      });
    }
    this.host.limits = {
      ...this.host.limits,
      maxCostUsd: allowanceCostCapUsd(persisted.grant.costCap),
      maxWallMs: persisted.grant.wallCapMs,
      maxTurns: persisted.grant.turnCap,
      wallBudget: {
        requestedMs: persisted.grant.wallCapMs,
        effectiveMs: persisted.grant.wallCapMs,
        ceilingMs: this.host.limits.wallBudget?.ceilingMs ?? CHAT_WALL_CEILING_MS,
        longTaskProfile: this.host.limits.wallBudget?.longTaskProfile ?? false,
        allowance: describeWallAllowance(persisted.grant.wallCapMs),
      },
    };
  }

  getTaskAllowanceSnapshot(): ChatTaskAllowanceSnapshot | null {
    const allowance = this.host.taskAllowance;
    if (!allowance) return null;
    return structuredClone({
      ...allowance,
      consumed: {
        ...allowance.consumed,
        costUsd: this.currentTaskCostUsd(),
        activeWallMs: this.currentTaskActiveWallMs(),
      },
      activeExecution: this.host.activeExecutionCheckpointMs !== null,
    });
  }

  renewAllowance(grant: ChatAllowanceGrant): void {
    const allowance = this.host.taskAllowance;
    if (this.host.taskCostScopeUnavailable || !allowance) {
      throw new Error(
        "Cannot renew allowance without a valid durable task scope",
      );
    }
    if (!grant.grantId || !grant.provenance) {
      throw new Error(
        "Allowance renewal requires grant identity and provenance",
      );
    }
    const currentCostCap = allowanceCostCapUsd(allowance.grant.costCap);
    const doesNotDecrease =
      grant.costCapUsd >= currentCostCap &&
      grant.wallCapMs >= allowance.grant.wallCapMs &&
      grant.turnCap >= allowance.grant.turnCap;
    const increases =
      grant.costCapUsd > currentCostCap ||
      grant.wallCapMs > allowance.grant.wallCapMs ||
      grant.turnCap > allowance.grant.turnCap;
    if (!doesNotDecrease || !increases) {
      throw new Error(
        "Allowance renewal must increase at least one cap without decreasing another",
      );
    }
    const revision = (allowance.grant.revision ?? 0) + 1;
    if (!Number.isSafeInteger(revision)) throw new Error("Allowance grant revision exhausted");
    allowance.grant = {
      grantId: grant.grantId,
      revision,
      provenance: grant.provenance,
      costCap: allowanceCostCap(grant.costCapUsd),
      wallCapMs: grant.wallCapMs,
      wallAllowance: describeWallAllowance(grant.wallCapMs),
      turnCap: grant.turnCap,
    };
    this.host.limits.maxCostUsd = grant.costCapUsd;
    this.host.limits.maxWallMs = grant.wallCapMs;
    if (this.host.limits.wallBudget) {
      this.host.limits.wallBudget.requestedMs = grant.wallCapMs;
      this.host.limits.wallBudget.effectiveMs = grant.wallCapMs;
      this.host.limits.wallBudget.allowance = describeWallAllowance(grant.wallCapMs);
    }
    this.host.limits.maxTurns = grant.turnCap;
    this.persistTaskAllowance();
  }

  beginActiveExecution(): void {
    if (this.host.activeExecutionCheckpointMs !== null) return;
    this.host.activeExecutionCheckpointMs = Date.now();
    this.persistTaskAllowance();
  }

  pauseActiveExecution(): void {
    if (this.host.activeExecutionCheckpointMs === null) return;
    this.checkpointActiveWall();
    this.host.activeExecutionCheckpointMs = null;
    this.persistTaskAllowance();
  }

  settleActiveExecutionForTerminal(): void {
    this.pauseActiveExecution();
  }

  consumeTaskTurn(): void {
    const allowance = this.host.taskAllowance;
    if (!allowance) return;
    allowance.consumed.turns += 1;
    this.persistTaskAllowance();
  }

  effectiveCostCapUsd(): number {
    const allowance = this.host.taskAllowance;
    const granted = allowance
      ? allowanceCostCapUsd(allowance.grant.costCap)
      : this.host.limits.maxCostUsd;
    if (!Number.isFinite(granted)) return granted;
    return this.host.criticRepairCostCapUsd == null
      ? granted
      : Math.min(granted, this.host.criticRepairCostCapUsd);
  }

  effectiveWallCapMs(): number {
    const granted = this.host.taskAllowance?.grant.wallCapMs ?? this.host.limits.maxWallMs;
    return effectiveTaskWallCapMs(granted, this.host.postWriteRepairWallCapMs);
  }

  deriveChildAllowance(maxRounds: number): InheritedChildAllowance {
    const allowance = this.host.taskAllowance;
    if (!allowance)
      throw new Error("Cannot delegate without a durable task allowance");
    const capMs = this.effectiveWallCapMs();
    const parentDeadlineAtMs = Number.isFinite(capMs)
      ? Date.now() + Math.max(0, capMs - this.currentTaskActiveWallMs())
      : null;
    return deriveChildAllowance({
      parentTaskOwnerId: allowance.taskOwnerId,
      parentTaskBaselineUsd: this.host.taskCostBaselineUsd,
      parentEffectiveCostCapUsd: this.effectiveCostCapUsd(),
      parentDeadlineAtMs,
      childMaxRounds: maxRounds,
    });
  }

  markChildBudgetExhausted(limiter: ChildBudgetLimiter, reason: string): void {
    const owner = this.host.taskAllowance?.taskOwnerId;
    if (limiter === 'cost' && owner && !taskOwnerAllowanceAccountingComplete(owner)) {
      reason = 'COST_ACCOUNTING_INCOMPLETE: spending stopped because settled usage or pricing is incomplete; the cap is not proven exhausted';
    }
    this.host.budgetExceeded = true;
    this.host.budgetLastChanceDone = true;
    this.host.terminatingLimiter = "child_exhaustion";
    this.host.terminalLimiterReason = reason.startsWith('COST_ACCOUNTING_INCOMPLETE:')
      ? reason : `Inherited child ${limiter} allowance exhausted: ${reason}`;
  }
}

/** Validate the durable allowance checkpoint without restoring a crashed active marker. */
function isPersistedTurnRuntime(value: unknown): value is TurnRuntimeSnapshot {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  const numericKeys = [
    "submissionIndex",
    "writeCount",
    "gateStrikes",
    "criticStrikes",
    "turnsWithoutWrite",
    "consecutiveReadOnlyTools",
    "consecutiveNonMutatingShells",
    "toolsWithoutWrite",
  ];
  if (
    numericKeys.some(
      (key) =>
        typeof candidate[key] !== "number" || !Number.isFinite(candidate[key]),
    )
  ) {
    return false;
  }
  const booleanKeys = [
    "midLoopCriticFired",
    "budgetExceeded",
    "budgetLastChanceDone",
    "restrictToolsNextTurn",
    "continuedTask",
  ];
  if (booleanKeys.some((key) => typeof candidate[key] !== "boolean"))
    return false;
  if (
    typeof candidate.taskText !== "string" ||
    (candidate.taskIntent !== "execute" &&
      candidate.taskIntent !== "explain") ||
    typeof candidate.taskClass !== "string" ||
    (typeof candidate.projectRoot !== "string" && !(candidate.projectRoot===null&&typeof candidate.executionScope==='object'&&candidate.executionScope!==null&&'kind' in candidate.executionScope&&candidate.executionScope.kind==='conversation')) ||
    (candidate.stickyIntent !== null &&
      candidate.stickyIntent !== "execute" &&
      candidate.stickyIntent !== "explain") ||
    (candidate.gatePolicy !== null &&
      candidate.gatePolicy !== "none" &&
      candidate.gatePolicy !== "required" &&
      candidate.gatePolicy !== "strict")
  ) {
    return false;
  }
  return true;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function parseTaskAllowance(
  value: unknown,
): ChatTaskAllowanceSnapshot | null {
  if (value === null || typeof value !== "object") return null;
  const candidate = value as Record<string, unknown>;
  if (candidate["schemaVersion"] !== 2) return null;
  if(candidate['acceptedTaskId']!==undefined&&(typeof candidate['acceptedTaskId']!=='string'||!candidate['acceptedTaskId']))return null;
  if (
    typeof candidate["taskOwnerId"] !== "string" ||
    candidate["taskOwnerId"].length === 0 ||
    typeof candidate["accountingEpoch"] !== "string"
  )
    return null;
  const grant = candidate["grant"];
  const consumed = candidate["consumed"];
  const repair = candidate["repair"];
  if (
    grant === null ||
    typeof grant !== "object" ||
    consumed === null ||
    typeof consumed !== "object" ||
    repair === null ||
    typeof repair !== "object"
  )
    return null;
  const grantRecord = grant as Record<string, unknown>;
  const rawWall = grantRecord['wallAllowance'];
  const wall = rawWall !== null && typeof rawWall === 'object' ? rawWall as Record<string, unknown> : null;
  const unlimitedWall = wall?.['kind'] === 'unlimited';
  if (unlimitedWall) {
    if (wall && Object.hasOwn(wall, 'ms')) return null;
    if (grantRecord['wallCapMs'] !== null && grantRecord['wallCapMs'] !== Infinity) return null;
  } else {
    if (!isNonNegativeFinite(grantRecord['wallCapMs'])) return null;
    if (rawWall !== undefined && (wall?.['kind'] !== 'finite' || wall['ms'] !== grantRecord['wallCapMs'])) return null;
  }
  const consumedRecord = consumed as Record<string, unknown>;
  const repairRecord = repair as Record<string, unknown>;
  const rawCostCap = grantRecord["costCap"];
  if (rawCostCap === null || typeof rawCostCap !== "object") return null;
  const costCapRecord = rawCostCap as Record<string, unknown>;
  const costCap: ChatAllowanceCostCap | null =
    costCapRecord["kind"] === "unlimited"
      ? { kind: "unlimited" }
      : costCapRecord["kind"] === "finite" &&
          isNonNegativeFinite(costCapRecord["usd"])
        ? { kind: "finite", usd: costCapRecord["usd"] }
        : null;
  if (
    costCap === null ||
    typeof grantRecord["grantId"] !== "string" ||
    grantRecord["grantId"].length === 0 ||
    (grantRecord["revision"] !== undefined && (!Number.isSafeInteger(grantRecord["revision"]) || (grantRecord["revision"] as number) < 0)) ||
    typeof grantRecord["provenance"] !== "string" ||
    grantRecord["provenance"].length === 0 ||
    !Number.isInteger(grantRecord["turnCap"]) ||
    (grantRecord["turnCap"] as number) < 1 ||
    !isNonNegativeFinite(consumedRecord["costUsd"]) ||
    !isNonNegativeFinite(consumedRecord["activeWallMs"]) ||
    !Number.isInteger(consumedRecord["turns"]) ||
    (consumedRecord["turns"] as number) < 0 ||
    (repairRecord["criticRepairCostCapUsd"] !== null &&
      !isNonNegativeFinite(repairRecord["criticRepairCostCapUsd"])) ||
    (repairRecord["postWriteRepairWallCapMs"] !== null &&
      !isNonNegativeFinite(repairRecord["postWriteRepairWallCapMs"])) ||
    typeof repairRecord["postWriteRepairRestrict"] !== "boolean" ||
    !Array.isArray(candidate["accountedChargeIds"]) ||
    !(candidate["accountedChargeIds"] as unknown[]).every(
      (id) => typeof id === "string",
    ) ||
    typeof candidate["activeExecution"] !== "boolean" ||
    (candidate["goReservationRequired"] !== undefined && typeof candidate["goReservationRequired"] !== "boolean") ||
    !isNonNegativeFinite(candidate["taskCostBaselineUsd"])
  )
    return null;
  const accountingFaults =
    candidate["accountingFaults"] === undefined
      ? []
      : parseOwnerAccountingFaults(candidate["accountingFaults"]);
  if (accountingFaults === null) return null;
  const parsed: ChatTaskAllowanceSnapshot = {
    schemaVersion: 2,
    ...(candidate['acceptedTaskId']!==undefined?{acceptedTaskId:candidate['acceptedTaskId'] as string}:{}),
    taskOwnerId: candidate["taskOwnerId"],
    accountingEpoch: candidate["accountingEpoch"],
    grant: {
      grantId: grantRecord["grantId"],
      ...(grantRecord["revision"] !== undefined ? { revision: grantRecord["revision"] as number } : {}),
      provenance: grantRecord["provenance"],
      costCap,
      wallCapMs: unlimitedWall ? Infinity : grantRecord["wallCapMs"] as number,
      wallAllowance: describeWallAllowance(unlimitedWall ? Infinity : grantRecord['wallCapMs'] as number),
      turnCap: grantRecord["turnCap"] as number,
    },
    consumed: {
      costUsd: consumedRecord["costUsd"],
      unknownChargeCount: isNonNegativeFinite(
        consumedRecord["unknownChargeCount"],
      )
        ? consumedRecord["unknownChargeCount"]
        : 1,
      activeWallMs: consumedRecord["activeWallMs"],
      turns: consumedRecord["turns"] as number,
    },
    repair: {
      criticRepairCostCapUsd: repairRecord["criticRepairCostCapUsd"] as
        | number
        | null,
      postWriteRepairWallCapMs: repairRecord["postWriteRepairWallCapMs"] as
        | number
        | null,
      postWriteRepairRestrict: repairRecord["postWriteRepairRestrict"],
    },
    accountedChargeIds: [...(candidate["accountedChargeIds"] as string[])],
    ...(candidate["goReservationRequired"] !== undefined ? { goReservationRequired: candidate["goReservationRequired"] as boolean } : {}),
    // A crashed active marker is cleared on restore; downtime is not execution.
    activeExecution: false,
    taskCostBaselineUsd: candidate["taskCostBaselineUsd"],
    ...(accountingFaults.length > 0 ? { accountingFaults } : {}),
    ...(isPersistedTurnRuntime(candidate["lastTurnRuntime"])
      ? { lastTurnRuntime: candidate["lastTurnRuntime"] }
      : {}),
  };
  return parsed;
}
