import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  estimateProviderUsageCost,
  getModelPricingByModelId,
} from './modelPricingRegistry.js';
import type { CostPrecision } from './modelPricingRegistry.js';
import { getGlobalTokenHistoryDb } from './tokenHistoryDb.js';

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  costUSD: number;
  /** Known subtotal; a nonzero unknown count makes the full cost unavailable. */
  unknownChargeCount?: number;
  completeCostUSD?: number | null;
  estimatedCostUSD?: number;
  costEstimates?: CostEstimateSource[];
  /** P-3.1: DeepSeek context cache hit tokens (KV cache reuse across turns). */
  promptCacheHitTokens?: number;
  /** P-3.1: DeepSeek context cache miss tokens (new encoding required). */
  promptCacheMissTokens?: number;
}

export interface ProjectStats {
  totalCostUSD: number;
  knownCostUSD?: number;
  usageComplete?: boolean;
  completeCostUSD?: number | null;
  actualCostUSD?: number | null;
  estimatedCostUSD?: number;
  costEstimates?: CostEstimateSource[];
  estimateComplete?: boolean;
  reportedCostUSD?: number;
  costComplete?: boolean;
  unknownChargeCount?: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  lastSessionId?: string;
  modelBreakdown: Record<string, ModelUsage>;
  sessionSnapshots?: Record<string, SessionUsageSummary>;
  /** Exact receipts behind each session's project-local snapshot. */
  sessionReceipts?: Record<string, ChargeReceipt[]>;
  /** A temporary checkpoint ordering gap can clear after receipt coverage is proven. */
  projectionPending?: boolean;
  pendingSessionIds?: string[];
  /** Old aggregate-only snapshots lack the identity needed for reconciliation. */
  projectionUnverifiable?: boolean;
  /** A legacy aggregate cannot be disaggregated into idempotent session receipts. */
  projectionComplete?: boolean;
}

/** This-turn billed usage from two session snapshots. Never negative. */
export function usageDelta(
  before: Pick<SessionUsageSummary, 'totalCostUSD' | 'totalTokens'>,
  after: Pick<SessionUsageSummary, 'totalCostUSD' | 'totalTokens'>,
): { costUsd: number; tokens: number } {
  return {
    costUsd: Math.max(0, after.totalCostUSD - before.totalCostUSD),
    tokens: Math.max(0, after.totalTokens - before.totalTokens),
  };
}

/** Capture the current global total as the start of an independent task. */
export function captureCostBaselineUsd(): number {
  return globalCostTracker.getSessionSummary().totalCostUSD;
}

/**
 * Return spend attributable to a task that started at `baselineUsd`.
 * Global tracker totals remain the accounting truth; this delta is the
 * enforcement truth for one task/run and is never negative after restore.
 */
export function costSpentSinceBaselineUsd(baselineUsd: number): number {
  return Math.max(
    0,
    globalCostTracker.getSessionSummary().totalCostUSD - baselineUsd,
  );
}

export interface SessionUsageSummary {
  totalCostUSD: number;
  /** Full cost remains null while any provider charge lacks a known price. */
  completeCostUSD?: number | null;
  knownCostUSD?: number;
  unknownChargeCount?: number;
  costComplete?: boolean;
  /** Usage-equivalent allowance accounting is separate from an observed invoice. */
  estimatedCostUSD?: number;
  actualCostUSD?: number | null;
  estimateComplete?: boolean;
  costEstimates?: CostEstimateSource[];
  /** False when any receipt still carries unknown-token placeholders. */
  usageComplete?: boolean;
  /** Sum of provider-reported subtotals; separate from allowance (totalCostUSD). */
  reportedCostUSD?: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  /** P-3.1: Total prompt cache hit tokens across all models. */
  totalCacheHitTokens?: number;
  /** P-3.1: Total prompt cache miss tokens across all models. */
  totalCacheMissTokens?: number;
  modelBreakdown: Record<string, ModelUsage>;
  projectionComplete?: boolean;
}

/** Stable task attribution for one provider-billed usage charge. */
export interface UsageAttribution {
  /** Immutable owner of the task that initiated this provider boundary. */
  taskOwnerId: string;
  /** Stable provider request/attempt identity used for idempotent replay. */
  chargeId: string;
  /** Optional delegating task. Child usage is charged to this owner once. */
  parentTaskOwnerId?: string;
  accountingEpoch?: string;
  turnId?: string;
  requestId?: string;
  attemptId?: string;
  /** Captured at dispatch so late receipts retain their original project. */
  projectRoot?: string;
  /** Version 1 means projectRoot was resolved physically before dispatch. */
  projectRootVersion?: 1;
}

/** Compare stable identity fields without relying on serialized property order. */
function sameUsageAttribution(
  a: UsageAttribution | undefined,
  b: UsageAttribution | undefined,
): boolean {
  if (!a || !b) return a === b;
  return (
    [
      'taskOwnerId',
      'chargeId',
      'parentTaskOwnerId',
      'accountingEpoch',
      'turnId',
      'requestId',
      'attemptId',
      'projectRoot',
      'projectRootVersion',
    ] as const
  ).every((key) => a[key] === b[key]);
}

/** Accepted settlement delta, or a replay/conflict with no projection. */
export type ChargeUpdate =
  | { kind: 'inserted' | 'refined'; knownCostDelta: number; unknownDelta: number }
  | { kind: 'duplicate' }
  | { kind: 'conflict'; reason: string };

/** Durable observation of one provider attempt, scoped to its immutable owner. */
export interface ChargeReceipt {
  attribution: UsageAttribution;
  modelId: string;
  /** Exact transport identity when observed; legacy receipts may omit it. */
  provider?: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  knownCostUSD: number | null;
  /** Go's published peak rates bound usage; they are not a reported charge. */
  estimatedCostUSD?: number | null;
  costEstimate?: CostEstimateSource;
  /** Provider-reported charge subtotal; never folded into allowance when a registry estimate exists. */
  reportedCostUSD?: number | null;
  reportedCostBasis?: ReportedCostBasis;
  /** When false, zero token counts are placeholders rather than measured usage. */
  usageComplete?: boolean;
  usageKnown?: boolean;
  /** Durable allowance provenance; legacy receipts may omit this field. */
  costBasis?: CostBasis;
}

export type CostBasis = 'published_usage_estimate' | 'provider_reported';

export type ReportedCostBasis = 'provider_reported';

export interface CostEstimateSource {
  basis: 'published_usage_estimate';
  precision: CostPrecision;
  pricingSourceUrl: string | null;
  pricingVerifiedAt: string | null;
}

function validEstimateSource(source: CostEstimateSource): boolean {
  return !!source && source.basis === 'published_usage_estimate' &&
    ['exact', 'conservative', 'unknown'].includes(source.precision) &&
    (source.pricingSourceUrl === null || typeof source.pricingSourceUrl === 'string') &&
    (source.pricingVerifiedAt === null || typeof source.pricingVerifiedAt === 'string');
}

/** Preserve legacy accounting values without reinterpreting them as Go/CC invoices. */
function receiptAllowanceCost(receipt: ChargeReceipt): number | null {
  return receipt.costEstimate ? receipt.estimatedCostUSD ?? null : receipt.knownCostUSD;
}

/** Require durable totals to be substantiated by the receipts' selected allowance ledger. */
export function chargeReceiptsMatchTotals(
  receipts: readonly ChargeReceipt[],
  totalCostUSD: number,
  unknownChargeCount: number,
): boolean {
  const knownTotal = receipts.reduce((sum, receipt) => sum + (receiptAllowanceCost(receipt) ?? 0), 0);
  const unknownTotal = receipts.filter((receipt) => receiptAllowanceCost(receipt) === null).length;
  return Math.abs(knownTotal - totalCostUSD) <= 1e-9 && unknownTotal === unknownChargeCount;
}

function providerUsesEstimateAllowance(provider: string | null | undefined): boolean {
  return provider === 'opencode-go' || provider === 'command-code';
}

function registrySettlementUsesEstimateBasis(_provider: string | null | undefined): boolean {
  return true;
}

function receiptUsesEstimateProjection(receipt: ChargeReceipt): boolean {
  if (receipt.costBasis === 'published_usage_estimate') return true;
  if (receipt.costBasis === 'provider_reported') return false;
  return true; // Missing provenance never establishes a provider invoice.
}

function parseReportedSubtotal(reportedCostUsd: number | null | undefined): number | null {
  if (reportedCostUsd === undefined) return null;
  if (typeof reportedCostUsd === 'number' && Number.isFinite(reportedCostUsd) && reportedCostUsd >= 0) {
    return reportedCostUsd;
  }
  return null;
}

function sessionUsageCompleteFromReceipts(receipts: readonly ChargeReceipt[]): boolean | undefined {
  if (receipts.length === 0) return undefined;
  return receipts.every((receipt) => receipt.usageComplete !== false && receipt.usageKnown !== false);
}

function validReceiptCost(receipt: ChargeReceipt): boolean {
  const validCost = (value: unknown) => value === null ||
    (typeof value === 'number' && Number.isFinite(value) && value >= 0);
  if (!validCost(receipt.knownCostUSD)) return false;
  if (receipt.reportedCostUSD !== undefined && !validCost(receipt.reportedCostUSD)) return false;
  if (receipt.reportedCostBasis !== undefined && receipt.reportedCostBasis !== 'provider_reported') {
    return false;
  }
  if (receipt.usageKnown !== undefined && typeof receipt.usageKnown !== 'boolean') return false;
  if (receipt.usageComplete !== undefined && typeof receipt.usageComplete !== 'boolean') return false;
  if (receipt.usageKnown !== undefined && receipt.usageComplete !== undefined &&
      receipt.usageKnown !== receipt.usageComplete) return false;
  if (receipt.costBasis !== undefined &&
      receipt.costBasis !== 'published_usage_estimate' && receipt.costBasis !== 'provider_reported') {
    return false;
  }
  if (receipt.costBasis === 'provider_reported' &&
      (receipt.costEstimate || typeof receipt.reportedCostUSD !== 'number' ||
       receipt.reportedCostBasis !== 'provider_reported' || receipt.knownCostUSD !== receipt.reportedCostUSD)) return false;
  if (receipt.costBasis === 'published_usage_estimate' && !receipt.costEstimate) return false;
  if (receipt.costBasis === 'published_usage_estimate' && receipt.costEstimate && receipt.knownCostUSD !== null) {
    return false;
  }
  if (!receipt.costEstimate) return receipt.estimatedCostUSD === undefined;
  const source = receipt.costEstimate;
  const estimateAllowance = receipt.costBasis === 'published_usage_estimate' ||
    (receipt.costBasis === undefined && (providerUsesEstimateAllowance(receipt.provider) ||
      registrySettlementUsesEstimateBasis(receipt.provider)));
  return estimateAllowance && receipt.knownCostUSD === null &&
    validCost(receipt.estimatedCostUSD) && validEstimateSource(source) &&
    (receipt.estimatedCostUSD === null ? source.precision === 'unknown' : source.precision !== 'unknown');
}

function uniqueEstimateSources(sources: CostEstimateSource[]): CostEstimateSource[] {
  return [...new Map(sources.map((source) => [JSON.stringify([
    source.basis, source.precision, source.pricingSourceUrl, source.pricingVerifiedAt,
  ]), { ...source }])).values()];
}

/** Projection only: budgets still use totalCostUSD and missing-usage counts. */
/** Canonical invoice/estimate projection shared by session accounting and run ledgers. */
export function projectGoEstimates(summary: SessionUsageSummary, receipts: readonly ChargeReceipt[]): SessionUsageSummary {
  summary = { ...summary };
  delete summary.reportedCostUSD; // Recompute only from positive report evidence.
  const allowanceReceipts = receipts.filter((receipt) => receiptUsesEstimateProjection(receipt));
  const modelSources = Object.values(summary.modelBreakdown).flatMap((model) => model.costEstimates ?? []);
  const modelEstimate = Object.values(summary.modelBreakdown).reduce((sum, model) => sum + (model.estimatedCostUSD ?? 0), 0);
  const reportedSubtotal = receipts.reduce(
    (sum, receipt) => sum + (receipt.costBasis === 'provider_reported' &&
      typeof receipt.reportedCostUSD === 'number' ? receipt.reportedCostUSD : 0),
    0,
  );
  const usageComplete = sessionUsageCompleteFromReceipts(receipts);
  const receiptAllowance = receipts.reduce((sum, receipt) => sum + (receiptAllowanceCost(receipt) ?? 0), 0);
  const residualEstimate = Math.max(0, summary.totalCostUSD - receiptAllowance - modelEstimate);
  const allowanceComplete = summary.projectionComplete !== false &&
    (summary.estimateComplete ?? summary.costComplete ?? false);
  const allKnownInvoices = allowanceComplete && receipts.length > 0 &&
    modelEstimate === 0 && modelSources.length === 0 && residualEstimate <= 1e-9 &&
    Math.abs(reportedSubtotal - summary.totalCostUSD) <= 1e-9 && (summary.unknownChargeCount ?? 0) === 0 &&
    receipts.every((receipt) => receipt.costBasis === 'provider_reported' &&
      typeof receipt.reportedCostUSD === 'number' && receipt.knownCostUSD !== null &&
      !receipt.costEstimate && !receiptUsesEstimateProjection(receipt));
  if (allKnownInvoices) {
    return {
      ...summary,
      knownCostUSD: summary.totalCostUSD,
      estimatedCostUSD: 0,
      costEstimates: [],
      actualCostUSD: reportedSubtotal,
      estimateComplete: allowanceComplete,
      costComplete: true,
      completeCostUSD: summary.totalCostUSD,
      ...(usageComplete !== undefined ? { usageComplete } : {}),
      ...(receipts.some((receipt) => typeof receipt.reportedCostUSD === 'number')
        ? { reportedCostUSD: reportedSubtotal } : {}),
    };
  }
  if (receipts.length === 0 && Object.keys(summary.modelBreakdown).length === 0 &&
      summary.totalCostUSD === 0 && (summary.unknownChargeCount ?? 0) === 0) {
    const actualCostUSD = summary.actualCostUSD ?? null;
    return { ...summary, actualCostUSD, estimateComplete: allowanceComplete };
  }
  const unknownSource: CostEstimateSource = { basis: 'published_usage_estimate', precision: 'unknown',
    pricingSourceUrl: null, pricingVerifiedAt: null };
  const sources = uniqueEstimateSources([...modelSources, ...(residualEstimate > 1e-9 ? [unknownSource] : []),
    ...allowanceReceipts.map((receipt) => receipt.costEstimate ?? {
    basis: 'published_usage_estimate' as const, precision: 'unknown' as const,
    pricingSourceUrl: null, pricingVerifiedAt: null,
  })]);
  const receiptEstimate = allowanceReceipts.reduce((sum, receipt) => sum + (receiptAllowanceCost(receipt) ?? 0), 0);
  // Model evidence covers only unattributed calls; receipts cover owned calls.
  const estimate = receiptEstimate + modelEstimate + residualEstimate;
  for (const [modelId, model] of Object.entries(summary.modelBreakdown)) {
    if (residualEstimate > 1e-9 || (model.estimatedCostUSD ?? 0) > 0 || model.costEstimates?.length ||
        allowanceReceipts.some((receipt) => receipt.modelId === modelId) ||
        (modelId === '__restored__' && allowanceReceipts.length > 0)) {
      model.completeCostUSD = null;
    }
  }
  return {
    ...summary,
    knownCostUSD: reportedSubtotal,
    estimatedCostUSD: estimate,
    actualCostUSD: null,
    costEstimates: sources,
    estimateComplete: allowanceComplete,
    ...(receipts.some((receipt) => typeof receipt.reportedCostUSD === 'number')
      ? { reportedCostUSD: reportedSubtotal } : {}),
    ...(usageComplete !== undefined ? { usageComplete } : {}),
    completeCostUSD: null,
    costComplete: false,
  };
}

/** Compare durable receipt values without relying on serialized key order. */
function sameChargeReceipt(a: ChargeReceipt, b: ChargeReceipt): boolean {
  return a.modelId === b.modelId && a.provider === b.provider && sameUsageAttribution(a.attribution, b.attribution) &&
    a.inputTokens === b.inputTokens && a.outputTokens === b.outputTokens &&
    a.cacheHitTokens === b.cacheHitTokens && a.cacheMissTokens === b.cacheMissTokens &&
    a.knownCostUSD === b.knownCostUSD && a.estimatedCostUSD === b.estimatedCostUSD &&
    a.reportedCostUSD === b.reportedCostUSD && a.reportedCostBasis === b.reportedCostBasis &&
    a.usageComplete === b.usageComplete && a.usageKnown === b.usageKnown &&
    a.costBasis === b.costBasis &&
    a.costEstimate?.basis === b.costEstimate?.basis && a.costEstimate?.precision === b.costEstimate?.precision &&
    a.costEstimate?.pricingSourceUrl === b.costEstimate?.pricingSourceUrl &&
    a.costEstimate?.pricingVerifiedAt === b.costEstimate?.pricingVerifiedAt;
}

/** Usage confirmation may arrive independently of the identical charge amount. */
function confirmsReceiptUsage(prior: ChargeReceipt, current: ChargeReceipt): boolean {
  return prior.usageComplete !== true && prior.usageKnown !== true &&
    current.usageComplete === true && current.usageKnown === true &&
    sameChargeReceipt({ ...prior, usageComplete: true, usageKnown: true }, current);
}

interface ChargeObservation extends ChargeReceipt {
  projectedInSession: boolean;
  restoredInSession?: boolean;
}

export class CostTracker {
  private readonly accountingEpoch = randomUUID();
  private projectSessionId: string = randomUUID();
  private sessionUsage: Record<string, ModelUsage> = {};
  private sessionTotalCost = 0;
  private sessionUnknownCharges = 0;
  private taskUsage = new Map<string, Record<string, ModelUsage>>();
  private taskTotalCost = new Map<string, number>();
  private taskUnknownCharges = new Map<string, number>();
  private taskChargeIds = new Map<string, Set<string>>();
  private recordedChargeIds = new Set<string>();
  private chargeObservations = new Map<string, ChargeObservation>();
  private restoredSessionChargeIds: Set<string> | null = null;
  private restoredSessionObservations: Map<string, ChargeReceipt> | null = null;
  private sessionProjectionComplete = true;
  private projectStatsPath: string;

  constructor(projectRoot?: string) {
    this.projectStatsPath = projectRoot
      ? join(projectRoot, 'project_stats.json')
      : join(process.cwd(), 'project_stats.json');
  }

  public trackUsage(
    modelId: string,
    inputTokens: number,
    outputTokens: number,
    cacheHitTokens?: number | null,
    cacheMissTokens?: number | null,
    attribution?: UsageAttribution,
    usageKnown = true,
    provider?: string | null,
    reportedCostUsd?: number | null,
  ): number | null {
    const update = this.settleUsage(modelId, inputTokens, outputTokens, cacheHitTokens,
      cacheMissTokens, attribution, usageKnown, provider, reportedCostUsd);
    if (update.kind === 'duplicate' || update.kind === 'conflict') return 0;
    return update.unknownDelta > 0 ? null : update.knownCostDelta;
  }

  /** Settle one attempt without projecting duplicate or conflicting telemetry. */
  public settleUsage(
    modelId: string,
    inputTokens: number,
    outputTokens: number,
    cacheHitTokens?: number | null,
    cacheMissTokens?: number | null,
    attribution?: UsageAttribution,
    usageKnown = true,
    provider?: string | null,
    reportedCostUsd?: number | null,
  ): ChargeUpdate {
    if (attribution?.accountingEpoch && attribution.accountingEpoch !== this.accountingEpoch) {
      throw new Error('Usage attribution belongs to a different accounting epoch');
    }
    if ([inputTokens, outputTokens, cacheHitTokens ?? 0, cacheMissTokens ?? 0]
      .some((value) => !Number.isSafeInteger(value) || value < 0)) {
      return { kind: 'conflict', reason: 'Invalid provider token usage' };
    }
    const pricingEntry = getModelPricingByModelId(modelId);
    const estimate = estimateProviderUsageCost({
      provider: provider === undefined
        ? pricingEntry?.provider === 'opencode-go' ? null : pricingEntry?.provider ?? null
        : provider,
      modelId,
      promptTokens: inputTokens,
      completionTokens: outputTokens,
      promptCacheHitTokens: cacheHitTokens,
      promptCacheMissTokens: cacheMissTokens,
    });
    const reportedSubtotal = parseReportedSubtotal(reportedCostUsd);
    const hasValidReport = reportedSubtotal !== null;
    const authoritativeReport = reportedSubtotal;
    const explicitReportWithheld = reportedCostUsd !== undefined && !hasValidReport;
    const registryCost = reportedCostUsd === undefined && usageKnown ? estimate.estimatedCostUsd : null;
    let allowanceCost: number | null = null;
    let estimateSource: CostEstimateSource | undefined;
    let settledCostBasis: CostBasis | undefined;
    if (explicitReportWithheld) {
      allowanceCost = null;
    } else if (hasValidReport) {
      allowanceCost = authoritativeReport;
      settledCostBasis = 'provider_reported';
    } else if (registryCost !== null) {
      allowanceCost = registryCost;
      if (registrySettlementUsesEstimateBasis(provider ?? pricingEntry?.provider ?? null) ||
          providerUsesEstimateAllowance(provider)) {
        estimateSource = {
          basis: 'published_usage_estimate',
          precision: estimate.precision,
          pricingSourceUrl: estimate.pricingSourceUrl,
          pricingVerifiedAt: estimate.pricingVerifiedAt,
        };
        settledCostBasis = 'published_usage_estimate';
      }
    } else {
      allowanceCost = null;
    }
    const cost = allowanceCost;
    if (cost !== null && (!Number.isFinite(cost) || cost < 0)) {
      return { kind: 'conflict', reason: 'Invalid provider cost estimate' };
    }
    const previous = attribution ? this.chargeObservations.get(attribution.chargeId) : undefined;
    let settledInputTokens = inputTokens;
    let settledOutputTokens = outputTokens;
    let settledCacheHitTokens = cacheHitTokens ?? 0;
    let settledCacheMissTokens = cacheMissTokens ?? 0;
    if (previous && !usageKnown) {
      settledInputTokens = previous.inputTokens;
      settledOutputTokens = previous.outputTokens;
      settledCacheHitTokens = previous.cacheHitTokens;
      settledCacheMissTokens = previous.cacheMissTokens;
    }
    let settledUsageKnown = usageKnown;
    let settledUsageComplete = usageKnown;
    if (previous) {
      const tokensUnchanged = settledInputTokens === previous.inputTokens &&
        settledOutputTokens === previous.outputTokens &&
        settledCacheHitTokens === previous.cacheHitTokens &&
        settledCacheMissTokens === previous.cacheMissTokens;
      if (tokensUnchanged && previous.usageKnown === true && !usageKnown) {
        settledUsageKnown = true;
        if (previous.usageComplete === true) settledUsageComplete = true;
      }
    }
    const usageComplete = settledUsageComplete;
    if (attribution && this.recordedChargeIds.has(attribution.chargeId) && !previous) {
      return { kind: 'duplicate' }; // Restored legacy receipt lacks refinement evidence.
    }
    if (previous) {
      const sameAttribution = sameUsageAttribution(previous.attribution, attribution);
      const sameIdentity = previous.modelId === modelId && previous.provider === provider && sameAttribution;
      // A zero-token dispatch placeholder may adopt the billed provider.
      // A confirmed receipt that changes provider stays a conflict.
      const unresolvedPlaceholder = receiptAllowanceCost(previous) === null &&
        previous.usageKnown !== true && previous.usageComplete !== true &&
        previous.inputTokens === 0 && previous.outputTokens === 0 &&
        previous.cacheHitTokens === 0 && previous.cacheMissTokens === 0;
      const adoptsObservedRoute = !sameIdentity && unresolvedPlaceholder && sameAttribution &&
        previous.modelId === modelId;
      if (!sameIdentity && !adoptsObservedRoute) {
        return { kind: 'conflict', reason: 'Charge identity differs from the recorded attempt' };
      }
      if (receiptAllowanceCost(previous) !== null) {
        if (cost === null) return { kind: 'duplicate' }; // Stale unknown cannot downgrade priced telemetry.
        if (receiptAllowanceCost(previous) !== cost || previous.inputTokens !== settledInputTokens ||
          previous.outputTokens !== settledOutputTokens || previous.cacheHitTokens !== settledCacheHitTokens ||
          previous.cacheMissTokens !== settledCacheMissTokens) {
          return { kind: 'conflict', reason: 'Confirmed charge telemetry changed' };
        }
        if (usageComplete && previous.usageComplete !== true) {
          previous.usageComplete = true;
          previous.usageKnown = true;
          return { kind: 'refined', knownCostDelta: 0, unknownDelta: 0 };
        }
        return { kind: 'duplicate' };
      }
      if (cost === null) {
        const confirmsUsage = usageComplete && previous.usageComplete !== true;
        if (settledInputTokens === previous.inputTokens && settledOutputTokens === previous.outputTokens &&
            settledCacheHitTokens === previous.cacheHitTokens &&
            settledCacheMissTokens === previous.cacheMissTokens && !confirmsUsage) return { kind: 'duplicate' };
        if (settledInputTokens < previous.inputTokens || settledOutputTokens < previous.outputTokens ||
            settledCacheHitTokens < previous.cacheHitTokens ||
            settledCacheMissTokens < previous.cacheMissTokens) {
          return { kind: 'conflict', reason: 'Unresolved charge telemetry regressed' };
        }
      }
      if (settledInputTokens < previous.inputTokens || settledOutputTokens < previous.outputTokens ||
          settledCacheHitTokens < previous.cacheHitTokens ||
          settledCacheMissTokens < previous.cacheMissTokens) {
        return { kind: 'conflict', reason: 'Refinement lost previously observed tokens' };
      }
    }
    const knownCostDelta = cost ?? 0;
    const unknownDelta = cost === null ? previous ? 0 : 1 : previous ? -1 : 0;
    const inputDelta = settledInputTokens - (previous?.inputTokens ?? 0);
    const outputDelta = settledOutputTokens - (previous?.outputTokens ?? 0);
    const cacheHitDelta = settledCacheHitTokens - (previous?.cacheHitTokens ?? 0);
    const cacheMissDelta = settledCacheMissTokens - (previous?.cacheMissTokens ?? 0);
    if (!this.sessionUsage[modelId]) {
      this.sessionUsage[modelId] = { inputTokens: 0, outputTokens: 0, costUSD: 0 };
    }
    const model = this.sessionUsage[modelId];
    // A cold-restored owner was not necessarily included in this process's
    // session projection. Do not subtract its unknown count or replay tokens.
    const priorSessionProjected = previous?.projectedInSession ?? true;
    if (previous?.restoredInSession) {
      const restored = this.sessionUsage['__restored__'];
      if (!restored) return { kind: 'conflict', reason: 'Restored session projection is missing' };
      restored.inputTokens -= previous.inputTokens;
      restored.outputTokens -= previous.outputTokens;
      restored.promptCacheHitTokens = (restored.promptCacheHitTokens ?? 0) - previous.cacheHitTokens;
      restored.promptCacheMissTokens = (restored.promptCacheMissTokens ?? 0) - previous.cacheMissTokens;
      restored.unknownChargeCount = (restored.unknownChargeCount ?? 0) - 1;
      restored.completeCostUSD = restored.unknownChargeCount === 0 ? restored.costUSD : null;
    }
    model.inputTokens += previous?.restoredInSession ? settledInputTokens
      : priorSessionProjected ? inputDelta : settledInputTokens;
    model.outputTokens += previous?.restoredInSession ? settledOutputTokens
      : priorSessionProjected ? outputDelta : settledOutputTokens;
    model.costUSD += knownCostDelta;
    if (estimateSource && !attribution) {
      model.estimatedCostUSD = (model.estimatedCostUSD ?? 0) + knownCostDelta;
      model.costEstimates = uniqueEstimateSources([...(model.costEstimates ?? []), estimateSource]);
    }
    const sessionUnknownDelta = priorSessionProjected ? unknownDelta : cost === null ? 1 : 0;
    model.unknownChargeCount = (model.unknownChargeCount ?? 0) +
      (previous?.restoredInSession ? cost === null ? 1 : 0 : sessionUnknownDelta);
    model.completeCostUSD = model.unknownChargeCount === 0 ? model.costUSD : null;
    model.promptCacheHitTokens = (model.promptCacheHitTokens ?? 0) +
      (previous?.restoredInSession ? settledCacheHitTokens : priorSessionProjected ? cacheHitDelta : settledCacheHitTokens);
    model.promptCacheMissTokens = (model.promptCacheMissTokens ?? 0) +
      (previous?.restoredInSession ? settledCacheMissTokens : priorSessionProjected ? cacheMissDelta : settledCacheMissTokens);
    this.sessionTotalCost += knownCostDelta;
    this.sessionUnknownCharges += sessionUnknownDelta;
    if (attribution) {
      this.recordedChargeIds.add(attribution.chargeId);
      this.chargeObservations.set(attribution.chargeId, {
        attribution: { ...attribution }, modelId,
        inputTokens: settledInputTokens, outputTokens: settledOutputTokens,
        ...(provider !== undefined ? { provider } : {}),
        cacheHitTokens: settledCacheHitTokens, cacheMissTokens: settledCacheMissTokens,
        knownCostUSD: estimateSource ? null : cost,
        ...(estimateSource ? { estimatedCostUSD: cost, costEstimate: estimateSource } : {}),
        ...(hasValidReport && authoritativeReport !== null
          ? { reportedCostUSD: authoritativeReport, reportedCostBasis: 'provider_reported' as const }
          : {}),
        usageComplete,
        usageKnown: settledUsageKnown,
        ...(settledCostBasis ? { costBasis: settledCostBasis } : {}),
        projectedInSession: true,
      });
      const owners = new Set([
        attribution.taskOwnerId,
        ...(attribution.parentTaskOwnerId ? [attribution.parentTaskOwnerId] : []),
      ]);
      for (const ownerId of owners) {
        this.recordTaskUsage(
          ownerId,
          attribution.chargeId,
          modelId,
          inputDelta,
          outputDelta,
          knownCostDelta,
          unknownDelta,
          cacheHitDelta,
          cacheMissDelta,
        );
      }
    }
    return { kind: previous ? 'refined' : 'inserted', knownCostDelta, unknownDelta };
  }

  /** A paid request with missing usage cannot be priced as a zero-token call. */
  public recordUnknownCharge(modelId: string, attribution?: UsageAttribution): void {
    this.trackUsage(modelId, 0, 0, null, null, attribution, false);
  }

  /** Retract only a zero-token pending attempt proven to have stopped before inference. */
  public clearUnstartedCharge(attribution: UsageAttribution): boolean {
    const prior = this.chargeObservations.get(attribution.chargeId);
    if (!prior || prior.usageKnown === true || prior.usageComplete === true ||
        receiptAllowanceCost(prior) !== null || prior.inputTokens !== 0 ||
        prior.outputTokens !== 0 || prior.cacheHitTokens !== 0 || prior.cacheMissTokens !== 0 ||
        !sameUsageAttribution(prior.attribution, attribution)) return false;
    if (prior.projectedInSession) {
      const model = this.sessionUsage[prior.modelId];
      if (prior.restoredInSession) {
        if (this.sessionUsage['__restored__']) {
          this.sessionUsage['__restored__'].unknownChargeCount =
            (this.sessionUsage['__restored__'].unknownChargeCount ?? 0) - 1;
          const restored = this.sessionUsage['__restored__'];
          restored.completeCostUSD = restored.unknownChargeCount === 0 ? restored.costUSD : null;
        }
      } else if (model) {
        model.unknownChargeCount = (model.unknownChargeCount ?? 0) - 1;
        model.completeCostUSD = model.unknownChargeCount === 0 ? model.costUSD : null;
      }
      this.sessionUnknownCharges--;
    }
    for (const owner of new Set([attribution.taskOwnerId,
      ...(attribution.parentTaskOwnerId ? [attribution.parentTaskOwnerId] : [])])) {
      const model = this.taskUsage.get(owner)?.[prior.modelId];
      if (model) {
        model.unknownChargeCount = (model.unknownChargeCount ?? 0) - 1;
        model.completeCostUSD = model.unknownChargeCount === 0 ? model.costUSD : null;
      }
      this.taskUnknownCharges.set(owner, (this.taskUnknownCharges.get(owner) ?? 0) - 1);
      this.taskChargeIds.get(owner)?.delete(attribution.chargeId);
    }
    this.chargeObservations.delete(attribution.chargeId);
    this.recordedChargeIds.delete(attribution.chargeId);
    this.restoredSessionChargeIds?.delete(attribution.chargeId);
    this.restoredSessionObservations?.delete(attribution.chargeId);
    return true;
  }

  private recordTaskUsage(
    taskOwnerId: string,
    chargeId: string,
    modelId: string,
    inputTokens: number,
    outputTokens: number,
    costUSD: number,
    unknownDelta: number,
    cacheHitTokens: number,
    cacheMissTokens: number,
  ): void {
    const usage = this.taskUsage.get(taskOwnerId) ?? {};
    const model = usage[modelId] ?? { inputTokens: 0, outputTokens: 0, costUSD: 0 };
    model.inputTokens += inputTokens;
    model.outputTokens += outputTokens;
    model.costUSD += costUSD;
    model.unknownChargeCount = (model.unknownChargeCount ?? 0) + unknownDelta;
    model.completeCostUSD = model.unknownChargeCount === 0 ? model.costUSD : null;
    this.taskUnknownCharges.set(taskOwnerId, (this.taskUnknownCharges.get(taskOwnerId) ?? 0) + unknownDelta);
    this.taskTotalCost.set(taskOwnerId, (this.taskTotalCost.get(taskOwnerId) ?? 0) + costUSD);
    model.promptCacheHitTokens = (model.promptCacheHitTokens ?? 0) + cacheHitTokens;
    model.promptCacheMissTokens = (model.promptCacheMissTokens ?? 0) + cacheMissTokens;
    usage[modelId] = model;
    this.taskUsage.set(taskOwnerId, usage);
    const charges = this.taskChargeIds.get(taskOwnerId) ?? new Set<string>();
    charges.add(chargeId);
    this.taskChargeIds.set(taskOwnerId, charges);
  }

  public resetSession(): void {
    this.projectSessionId = randomUUID();
    this.sessionUsage = {};
    this.sessionTotalCost = 0;
    this.sessionUnknownCharges = 0;
    this.taskUsage.clear();
    this.taskTotalCost.clear();
    this.taskUnknownCharges.clear();
    this.taskChargeIds.clear();
    this.recordedChargeIds.clear();
    this.chargeObservations.clear();
    this.restoredSessionChargeIds = null;
    this.restoredSessionObservations = null;
    this.sessionProjectionComplete = true;
  }

  /** Identifies the in-process accounting epoch for durable task scoping. */
  public getAccountingEpoch(): string {
    return this.accountingEpoch;
  }

  public getProjectSessionId(): string {
    return this.projectSessionId;
  }

  /** Restore cost state from a saved session (resume). */
  public restoreSessionCost(totals: {
    totalCostUSD: number;
    knownCostUSD?: number;
    estimatedCostUSD?: number;
    costEstimates?: CostEstimateSource[];
    totalInputTokens: number;
    totalOutputTokens: number;
    totalTokens: number;
    totalCacheHitTokens?: number;
    totalCacheMissTokens?: number;
    modelBreakdown?: Record<string, ModelUsage>;
    unknownChargeCount?: number;
    accountedChargeIds?: string[];
    chargeObservations?: ChargeReceipt[];
    projectSessionId?: string;
  }): void {
    // A persisted snapshot cannot supersede receipts already seen in this process.
    if (Object.keys(this.sessionUsage).length > 0 || this.sessionTotalCost !== 0 ||
        this.sessionUnknownCharges !== 0) return;
    if (totals.estimatedCostUSD !== undefined &&
        (!Number.isFinite(totals.estimatedCostUSD) || totals.estimatedCostUSD < 0 ||
         totals.estimatedCostUSD - totals.totalCostUSD > 1e-9 ||
         (totals.knownCostUSD !== undefined && (!Number.isFinite(totals.knownCostUSD) || totals.knownCostUSD < 0 ||
          Math.abs(totals.knownCostUSD + totals.estimatedCostUSD - totals.totalCostUSD) > 1e-9)))) {
      throw new Error('Invalid saved session estimate decomposition');
    }
    if (totals.costEstimates !== undefined && (!Array.isArray(totals.costEstimates) || !totals.costEstimates.every(validEstimateSource))) {
      throw new Error('Invalid saved session estimate provenance');
    }
    const chargeIds = totals.accountedChargeIds;
    const restoredIds = Array.isArray(chargeIds) &&
      chargeIds.every((id) => typeof id === 'string' && id.length > 0) &&
      new Set(chargeIds).size === chargeIds.length
      ? new Set(chargeIds) : null;
    const observations = totals.chargeObservations;
    const restoredObservations = restoredIds && Array.isArray(observations) &&
      observations.length === restoredIds.size &&
      observations.every((receipt) => receipt?.attribution &&
        restoredIds.has(receipt.attribution.chargeId) &&
        typeof receipt.modelId === 'string' && receipt.modelId.length > 0 &&
        (receipt.provider === undefined || receipt.provider === null ||
          (typeof receipt.provider === 'string' && receipt.provider.length > 0)) &&
        [receipt.inputTokens, receipt.outputTokens, receipt.cacheHitTokens, receipt.cacheMissTokens]
          .every((value) => Number.isSafeInteger(value) && value >= 0) &&
        validReceiptCost(receipt)) &&
      new Set(observations.map((receipt) => receipt.attribution.chargeId)).size === observations.length
      ? new Map(observations.map((receipt) => [receipt.attribution.chargeId, receipt])) : null;
    const receiptEstimate = [...(restoredObservations?.values() ?? [])].reduce((sum, receipt) =>
      sum + (receiptUsesEstimateProjection(receipt) ? receiptAllowanceCost(receipt) ?? 0 : 0), 0);
    const residualEstimate = totals.estimatedCostUSD === undefined ? undefined : totals.estimatedCostUSD - receiptEstimate;
    if (residualEstimate !== undefined && residualEstimate < -1e-9) throw new Error('Saved session estimate disagrees with receipts');
    const models = totals.modelBreakdown === undefined ? undefined : Object.values(totals.modelBreakdown);
    const validCount = (value: number) => Number.isSafeInteger(value) && value >= 0;
    if (models && (models.some((model) => !model ||
        !validCount(model.inputTokens) || !validCount(model.outputTokens) ||
        !validCount(model.unknownChargeCount ?? 0) ||
        !validCount(model.promptCacheHitTokens ?? 0) || !validCount(model.promptCacheMissTokens ?? 0) ||
        !Number.isFinite(model.costUSD) || model.costUSD < 0 ||
        !Number.isFinite(model.estimatedCostUSD ?? 0) || (model.estimatedCostUSD ?? 0) < 0 ||
        (model.estimatedCostUSD ?? 0) > model.costUSD + 1e-9 ||
        (model.costEstimates !== undefined && (!Array.isArray(model.costEstimates) || !model.costEstimates.every(validEstimateSource)))) ||
        Math.abs(models.reduce((sum, model) => sum + model.costUSD, 0) - totals.totalCostUSD) > 1e-9 ||
        models.reduce((sum, model) => sum + model.inputTokens, 0) !== totals.totalInputTokens ||
        models.reduce((sum, model) => sum + model.outputTokens, 0) !== totals.totalOutputTokens ||
        models.reduce((sum, model) => sum + (model.unknownChargeCount ?? 0), 0) !== (totals.unknownChargeCount ?? 0))) {
      throw new Error('Saved session model decomposition disagrees with totals');
    }
    // Existing model metadata identifies unowned estimates, including zero amounts.
    // Old union-only snapshots cannot prove which sources belonged to receipts.
    const modelEstimate = models?.reduce((sum, model) => sum + (model.estimatedCostUSD ?? 0), 0);
    const residualSources = models && Math.abs((modelEstimate ?? 0) - (residualEstimate ?? 0)) <= 1e-9
      ? models.flatMap((model) => model.costEstimates ?? []) : totals.costEstimates ?? [];
    const ownedCacheHits = [...(restoredObservations?.values() ?? [])].reduce((sum, receipt) => sum + receipt.cacheHitTokens, 0);
    const ownedCacheMisses = [...(restoredObservations?.values() ?? [])].reduce((sum, receipt) => sum + receipt.cacheMissTokens, 0);
    const cacheHits = totals.totalCacheHitTokens ?? models?.reduce((sum, model) => sum + (model.promptCacheHitTokens ?? 0), 0) ?? ownedCacheHits;
    const cacheMisses = totals.totalCacheMissTokens ?? models?.reduce((sum, model) => sum + (model.promptCacheMissTokens ?? 0), 0) ?? ownedCacheMisses;
    if (!validCount(cacheHits) || !validCount(cacheMisses) || cacheHits < ownedCacheHits || cacheMisses < ownedCacheMisses) {
      throw new Error('Saved session cache usage disagrees with receipts');
    }
    this.sessionTotalCost = totals.totalCostUSD;
    if (typeof totals.projectSessionId === 'string' && totals.projectSessionId.length > 0) this.projectSessionId = totals.projectSessionId;
    this.sessionUnknownCharges = totals.unknownChargeCount ?? 0;
    this.restoredSessionChargeIds = restoredIds;
    this.restoredSessionObservations = restoredObservations;
    this.sessionProjectionComplete = this.restoredSessionObservations !== null;
    // Best-effort: reconstruct a synthetic usage entry so getSessionSummary() returns non-zero
    if (totals.totalTokens > 0 || totals.totalCostUSD > 0 || this.sessionUnknownCharges > 0) {
      this.sessionUsage['__restored__'] = {
        inputTokens: totals.totalInputTokens,
        outputTokens: totals.totalOutputTokens,
        costUSD: totals.totalCostUSD,
        ...(residualEstimate !== undefined ? { estimatedCostUSD: Math.max(0, residualEstimate) } : {}),
        ...(residualSources.length > 0 ? { costEstimates: uniqueEstimateSources(residualSources) } : {}),
        unknownChargeCount: this.sessionUnknownCharges,
        completeCostUSD: this.sessionUnknownCharges === 0 ? totals.totalCostUSD : null,
        promptCacheHitTokens: cacheHits,
        promptCacheMissTokens: cacheMisses,
      };
    }
  }

  public getSessionSummary(): SessionUsageSummary {
    const modelBreakdown = Object.fromEntries(
      Object.entries(this.sessionUsage).map(([modelId, usage]) => [modelId, { ...usage }]),
    );
    const totalInputTokens = Object.values(modelBreakdown).reduce(
      (sum, usage) => sum + usage.inputTokens,
      0,
    );
    const totalOutputTokens = Object.values(modelBreakdown).reduce(
      (sum, usage) => sum + usage.outputTokens,
      0,
    );

    const totalCacheHitTokens = Object.values(modelBreakdown).reduce(
      (sum, usage) => sum + (usage.promptCacheHitTokens ?? 0),
      0,
    );
    const totalCacheMissTokens = Object.values(modelBreakdown).reduce(
      (sum, usage) => sum + (usage.promptCacheMissTokens ?? 0),
      0,
    );

    const summary: SessionUsageSummary = {
      totalCostUSD: this.sessionTotalCost,
      knownCostUSD: this.sessionTotalCost,
      completeCostUSD: this.sessionUnknownCharges === 0 && this.sessionProjectionComplete ? this.sessionTotalCost : null,
      unknownChargeCount: this.sessionUnknownCharges,
      costComplete: this.sessionUnknownCharges === 0 && this.sessionProjectionComplete,
      totalInputTokens,
      totalOutputTokens,
      totalTokens: totalInputTokens + totalOutputTokens,
      modelBreakdown,
      projectionComplete: this.sessionProjectionComplete,
    };
    if (totalCacheHitTokens > 0) {
      summary.totalCacheHitTokens = totalCacheHitTokens;
    }
    if (totalCacheMissTokens > 0) {
      summary.totalCacheMissTokens = totalCacheMissTokens;
    }
    return projectGoEstimates(summary, this.getSessionChargeObservations());
  }

  /** Return usage attributed to one immutable task owner. */
  public getTaskSummary(taskOwnerId: string): SessionUsageSummary {
    const modelBreakdown = Object.fromEntries(
      Object.entries(this.taskUsage.get(taskOwnerId) ?? {}).map(([modelId, usage]) => [
        modelId,
        { ...usage },
      ]),
    );
    const totalInputTokens = Object.values(modelBreakdown).reduce(
      (sum, usage) => sum + usage.inputTokens,
      0,
    );
    const totalOutputTokens = Object.values(modelBreakdown).reduce(
      (sum, usage) => sum + usage.outputTokens,
      0,
    );
    const totalCacheHitTokens = Object.values(modelBreakdown).reduce(
      (sum, usage) => sum + (usage.promptCacheHitTokens ?? 0),
      0,
    );
    const totalCacheMissTokens = Object.values(modelBreakdown).reduce(
      (sum, usage) => sum + (usage.promptCacheMissTokens ?? 0),
      0,
    );
    return projectGoEstimates({
      totalCostUSD: this.taskTotalCost.get(taskOwnerId) ?? 0,
      knownCostUSD: this.taskTotalCost.get(taskOwnerId) ?? 0,
      completeCostUSD: (this.taskUnknownCharges.get(taskOwnerId) ?? 0) === 0
        ? (this.taskTotalCost.get(taskOwnerId) ?? 0) : null,
      unknownChargeCount: this.taskUnknownCharges.get(taskOwnerId) ?? 0,
      costComplete: (this.taskUnknownCharges.get(taskOwnerId) ?? 0) === 0,
      totalInputTokens,
      totalOutputTokens,
      totalTokens: totalInputTokens + totalOutputTokens,
      modelBreakdown,
      ...(totalCacheHitTokens > 0 ? { totalCacheHitTokens } : {}),
      ...(totalCacheMissTokens > 0 ? { totalCacheMissTokens } : {}),
    }, this.getTaskChargeObservations(taskOwnerId));
  }

  /** Stable charge identities already applied to one task owner. */
  public getTaskChargeIds(taskOwnerId: string): string[] {
    return [...(this.taskChargeIds.get(taskOwnerId) ?? new Set<string>())];
  }

  public getSessionChargeIds(): string[] {
    return [...new Set([
      ...(this.restoredSessionChargeIds ?? []),
      ...[...this.chargeObservations.values()]
        .filter((receipt) => receipt.projectedInSession)
        .map((receipt) => receipt.attribution.chargeId),
    ])];
  }

  public getSessionChargeObservations(): ChargeReceipt[] {
    const observations = new Map(this.restoredSessionObservations ?? []);
    for (const receipt of this.chargeObservations.values()) {
      if (receipt.projectedInSession) {
        const { projectedInSession: _projectedInSession, restoredInSession: _restoredInSession, ...portable } = receipt;
        observations.set(receipt.attribution.chargeId, {
          ...portable, attribution: { ...portable.attribution },
        });
      }
    }
    return [...observations.values()];
  }

  public isSessionProjectionComplete(): boolean {
    return this.sessionProjectionComplete;
  }

  /** Export bounded attempt receipts for owner-specific durable storage. */
  public getTaskChargeObservations(taskOwnerId: string): ChargeReceipt[] {
    return [...this.chargeObservations.values()]
      .filter((receipt) => receipt.attribution.taskOwnerId === taskOwnerId ||
        receipt.attribution.parentTaskOwnerId === taskOwnerId)
      .map(({ projectedInSession: _projectedInSession, restoredInSession: _restoredInSession, ...receipt }) => ({
        ...receipt,
        attribution: { ...receipt.attribution },
      }));
  }

  /** Reconcile a newer owner receipt against the exact older REPL snapshot. */
  private reconcileRestoredSessionReceipt(saved: ChargeReceipt, current: ChargeReceipt): boolean {
    if (sameChargeReceipt(saved, current) || confirmsReceiptUsage(saved, current)) return false;
    const monotone = saved.modelId === current.modelId && saved.provider === current.provider && receiptAllowanceCost(saved) === null &&
      sameUsageAttribution(saved.attribution, current.attribution) &&
      current.inputTokens >= saved.inputTokens && current.outputTokens >= saved.outputTokens &&
      current.cacheHitTokens >= saved.cacheHitTokens && current.cacheMissTokens >= saved.cacheMissTokens;
    const aggregate = this.sessionUsage['__restored__'];
    if (!monotone || !aggregate || (aggregate.unknownChargeCount ?? 0) < 1) {
      this.sessionProjectionComplete = false;
      return false;
    }
    aggregate.inputTokens -= saved.inputTokens;
    aggregate.outputTokens -= saved.outputTokens;
    aggregate.promptCacheHitTokens = (aggregate.promptCacheHitTokens ?? 0) - saved.cacheHitTokens;
    aggregate.promptCacheMissTokens = (aggregate.promptCacheMissTokens ?? 0) - saved.cacheMissTokens;
    aggregate.unknownChargeCount = (aggregate.unknownChargeCount ?? 0) - 1;
    aggregate.completeCostUSD = aggregate.unknownChargeCount === 0 ? aggregate.costUSD : null;
    const model = this.sessionUsage[current.modelId] ?? { inputTokens: 0, outputTokens: 0, costUSD: 0 };
    model.inputTokens += current.inputTokens;
    model.outputTokens += current.outputTokens;
    model.costUSD += receiptAllowanceCost(current) ?? 0;
    model.unknownChargeCount = (model.unknownChargeCount ?? 0) + (receiptAllowanceCost(current) === null ? 1 : 0);
    model.completeCostUSD = model.unknownChargeCount === 0 ? model.costUSD : null;
    model.promptCacheHitTokens = (model.promptCacheHitTokens ?? 0) + current.cacheHitTokens;
    model.promptCacheMissTokens = (model.promptCacheMissTokens ?? 0) + current.cacheMissTokens;
    this.sessionUsage[current.modelId] = model;
    this.sessionTotalCost += receiptAllowanceCost(current) ?? 0;
    this.sessionUnknownCharges += receiptAllowanceCost(current) === null ? 0 : -1;
    return true;
  }

  /** Retain an admitted unlimited checkpoint after journal loss, without inventing receipts or bills. */
  public retainUnjournaledTaskCheckpoint(
    taskOwnerId: string,
    input: { totalCostUSD: number; chargeIds: readonly string[] },
  ): void {
    if (!taskOwnerId || !Number.isFinite(input.totalCostUSD) || input.totalCostUSD < 0 ||
        input.chargeIds.some(id => typeof id !== 'string' || id.length === 0)) {
      throw new Error('Invalid task checkpoint accounting');
    }
    const charges = this.taskChargeIds.get(taskOwnerId) ?? new Set<string>();
    for (const id of input.chargeIds) {
      const receipt = this.chargeObservations.get(id);
      if (receipt ? receipt.attribution.taskOwnerId !== taskOwnerId &&
          receipt.attribution.parentTaskOwnerId !== taskOwnerId :
          this.recordedChargeIds.has(id) && !charges.has(id)) {
        throw new Error('Task checkpoint charge identity conflict');
      }
    }
    const missingIds = [...new Set(input.chargeIds)].filter(id => !charges.has(id));
    const currentCost = this.taskTotalCost.get(taskOwnerId) ?? 0;
    const delta = Math.max(0, input.totalCostUSD - currentCost);
    if (delta === 0 && missingIds.length === 0) return;
    const usage = this.taskUsage.get(taskOwnerId) ?? {};
    const restored = usage['__restored__'] ?? { inputTokens: 0, outputTokens: 0, costUSD: 0 };
    usage['__restored__'] = { ...restored, costUSD: restored.costUSD + delta,
      unknownChargeCount: (restored.unknownChargeCount ?? 0) + missingIds.length };
    this.taskUsage.set(taskOwnerId, usage);
    this.taskTotalCost.set(taskOwnerId, currentCost + delta);
    this.taskUnknownCharges.set(taskOwnerId, (this.taskUnknownCharges.get(taskOwnerId) ?? 0) + missingIds.length);
    for (const id of missingIds) {
      charges.add(id);
      this.recordedChargeIds.add(id);
    }
    this.taskChargeIds.set(taskOwnerId, charges);
  }

  /**
   * Seed durable task spend after cold resume without adding it to this
   * process's global aggregate. Existing in-process task usage wins.
   */
  public restoreTaskUsage(
    taskOwnerId: string,
    input: { totalCostUSD: number; chargeIds: readonly string[]; unknownChargeCount?: number; chargeObservations?: readonly ChargeReceipt[] },
  ): void {
    // A live owner may have only unresolved charges and no known-cost entry.
    // Its newer receipts take precedence over a stale persisted snapshot.
    if (this.taskUsage.has(taskOwnerId) || this.taskChargeIds.has(taskOwnerId) ||
        this.taskUnknownCharges.has(taskOwnerId) || this.taskTotalCost.has(taskOwnerId)) return;
    if (input.chargeObservations) {
      const declaredIds = new Set(input.chargeIds);
      const receipts = input.chargeObservations;
      const validTokens = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
      const validOptionalId = (value: unknown) => value === undefined ||
        (typeof value === 'string' && value.length > 0);
      if (!Number.isFinite(input.totalCostUSD) || input.totalCostUSD < 0 ||
          !validTokens(input.unknownChargeCount ?? 0) ||
          input.chargeIds.some((id) => typeof id !== 'string' || id.length === 0) ||
          receipts.length !== declaredIds.size ||
          new Set(receipts.map((receipt) => receipt?.attribution?.chargeId)).size !== receipts.length ||
          receipts.some((receipt) => !receipt || !receipt.attribution ||
            typeof receipt.modelId !== 'string' || receipt.modelId.length === 0 ||
            (receipt.provider !== undefined && receipt.provider !== null &&
              (typeof receipt.provider !== 'string' || receipt.provider.length === 0)) ||
            ['__proto__', 'prototype', 'constructor'].includes(receipt.modelId) ||
            typeof receipt.attribution.taskOwnerId !== 'string' ||
            receipt.attribution.taskOwnerId.length === 0 ||
            typeof receipt.attribution.chargeId !== 'string' ||
            receipt.attribution.chargeId.length === 0 ||
            !validOptionalId(receipt.attribution.parentTaskOwnerId) ||
            !validOptionalId(receipt.attribution.accountingEpoch) ||
            !validOptionalId(receipt.attribution.turnId) ||
            !validOptionalId(receipt.attribution.requestId) ||
            !validOptionalId(receipt.attribution.attemptId) ||
            !validTokens(receipt.inputTokens) || !validTokens(receipt.outputTokens) ||
            !validTokens(receipt.cacheHitTokens) || !validTokens(receipt.cacheMissTokens) ||
            !validReceiptCost(receipt))) {
        throw new Error('Invalid durable charge observation');
      }
      if (receipts.some((receipt) => !declaredIds.has(receipt.attribution.chargeId) ||
          (receipt.attribution.taskOwnerId !== taskOwnerId &&
           receipt.attribution.parentTaskOwnerId !== taskOwnerId))) {
        throw new Error('Durable charge observations do not match the task owner snapshot');
      }
      if (!chargeReceiptsMatchTotals(receipts, input.totalCostUSD, input.unknownChargeCount ?? 0)) {
        throw new Error('Durable charge observations disagree with the task totals');
      }
      // Either durable file can be the newer checkpoint. Prefer a confirmed
      // session receipt over an older pending owner receipt, before mutating
      // any owner or session state.
      const effectiveReceipts = receipts.map((receipt) => {
        const saved = this.restoredSessionObservations?.get(receipt.attribution.chargeId);
        if (!saved || sameChargeReceipt(saved, receipt) || confirmsReceiptUsage(saved, receipt)) return receipt;
        if (confirmsReceiptUsage(receipt, saved)) return saved;
        const sameIdentity = saved.modelId === receipt.modelId && saved.provider === receipt.provider &&
          sameUsageAttribution(saved.attribution, receipt.attribution);
        if (sameIdentity && receiptAllowanceCost(saved) !== null && receiptAllowanceCost(receipt) === null &&
            saved.inputTokens >= receipt.inputTokens && saved.outputTokens >= receipt.outputTokens &&
            saved.cacheHitTokens >= receipt.cacheHitTokens && saved.cacheMissTokens >= receipt.cacheMissTokens) {
          return saved;
        }
        if (sameIdentity && receiptAllowanceCost(saved) === null &&
            receipt.inputTokens >= saved.inputTokens && receipt.outputTokens >= saved.outputTokens &&
            receipt.cacheHitTokens >= saved.cacheHitTokens && receipt.cacheMissTokens >= saved.cacheMissTokens) {
          return receipt;
        }
        throw new Error('Conflicting durable charge checkpoints');
      });
      for (const receipt of effectiveReceipts) {
        const previous = this.chargeObservations.get(receipt.attribution.chargeId);
        if (previous && !sameChargeReceipt(previous, receipt)) {
          throw new Error('Conflicting durable charge observation');
        }
      }
      for (const receipt of effectiveReceipts) {
        const previous = this.chargeObservations.get(receipt.attribution.chargeId);
        const saved = this.restoredSessionObservations?.get(receipt.attribution.chargeId);
        const reconciled = !previous && saved
          ? this.reconcileRestoredSessionReceipt(saved, receipt) : false;
        if (!previous) this.chargeObservations.set(receipt.attribution.chargeId, {
          ...receipt, attribution: { ...receipt.attribution },
          projectedInSession: this.restoredSessionChargeIds?.has(receipt.attribution.chargeId) ?? false,
          restoredInSession: (this.restoredSessionChargeIds?.has(receipt.attribution.chargeId) ?? false) && !reconciled,
        });
        if (saved) this.restoredSessionObservations?.set(receipt.attribution.chargeId, receipt);
        this.recordedChargeIds.add(receipt.attribution.chargeId);
        this.recordTaskUsage(taskOwnerId, receipt.attribution.chargeId, receipt.modelId,
          receipt.inputTokens, receipt.outputTokens, receiptAllowanceCost(receipt) ?? 0,
          receiptAllowanceCost(receipt) === null ? 1 : 0, receipt.cacheHitTokens, receipt.cacheMissTokens);
      }
      if (receipts.length === 0) {
        this.taskUsage.set(taskOwnerId, {});
        this.taskChargeIds.set(taskOwnerId, new Set());
      }
      return;
    }
    this.taskTotalCost.set(taskOwnerId, input.totalCostUSD);
    this.taskUnknownCharges.set(taskOwnerId, input.unknownChargeCount ?? 0);
    this.taskUsage.set(
      taskOwnerId,
      input.totalCostUSD > 0
        ? {
            __restored__: {
              inputTokens: 0,
              outputTokens: 0,
              costUSD: input.totalCostUSD,
            },
          }
        : {},
    );
    const charges = this.taskChargeIds.get(taskOwnerId) ?? new Set<string>();
    for (const chargeId of input.chargeIds) {
      charges.add(chargeId);
      this.recordedChargeIds.add(chargeId);
    }
    this.taskChargeIds.set(taskOwnerId, charges);
  }

  public saveToProjectStats(sessionId: string, baseline?: SessionUsageSummary, projectRoot?: string): void {
    const statsPath = projectRoot ? join(projectRoot, 'project_stats.json') : this.projectStatsPath;
    const lockPath = `${statsPath}.lock`;
    let lockFd: number;
    try {
      lockFd = openSync(lockPath, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const before = statSync(lockPath);
      if (Date.now() - before.mtimeMs < 60_000) throw error;
      let ownerPid: number | null = null;
      try {
        const parsed: unknown = JSON.parse(readFileSync(lockPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && Number.isSafeInteger((parsed as { pid?: unknown }).pid)) {
          ownerPid = (parsed as { pid: number }).pid;
        }
      } catch {
        // An interrupted lock write has no valid owner record.
      }
      if (ownerPid !== null && ownerPid > 0) {
        try {
          process.kill(ownerPid, 0);
          throw error;
        } catch (probe) {
          if ((probe as NodeJS.ErrnoException).code !== 'ESRCH') throw probe;
        }
      }
      const after = statSync(lockPath);
      if (after.ino !== before.ino || after.mtimeMs !== before.mtimeMs || after.size !== before.size) throw error;
      unlinkSync(lockPath);
      lockFd = openSync(lockPath, 'wx');
    }
    try {
      writeFileSync(lockFd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
      this.saveToProjectStatsLocked(sessionId, baseline, statsPath);
    } finally {
      closeSync(lockFd);
      unlinkSync(lockPath);
    }
  }

  /** Exact per-root session projection when every session charge has a root. */
  private projectReceiptSummary(projectRoot: string): { summary: SessionUsageSummary; receipts: ChargeReceipt[] } | null {
    if (!this.sessionProjectionComplete ||
        [...this.chargeObservations.values()].some((receipt) => !receipt.projectedInSession)) return null;
    const receipts = this.getSessionChargeObservations();
    if (receipts.length === 0 || receipts.some((receipt) => !receipt.attribution.projectRoot)) return null;
    const session = this.getSessionSummary();
    const allInput = receipts.reduce((sum, receipt) => sum + receipt.inputTokens, 0);
    const allOutput = receipts.reduce((sum, receipt) => sum + receipt.outputTokens, 0);
    const allCost = receipts.reduce((sum, receipt) => sum + (receiptAllowanceCost(receipt) ?? 0), 0);
    const allUnknown = receipts.filter((receipt) => receiptAllowanceCost(receipt) === null).length;
    if (allInput !== session.totalInputTokens || allOutput !== session.totalOutputTokens ||
        Math.abs(allCost - session.totalCostUSD) > 1e-9 ||
        allUnknown !== (session.unknownChargeCount ?? 0)) return null;
    let physicalRoot: string;
    try {
      physicalRoot = realpathSync(projectRoot);
    } catch {
      return null;
    }
    const identity = (path: string): string => process.platform === 'win32' ? path.toLowerCase() : path;
    // Roots were captured physically at dispatch. A different project's
    // worktree may have disappeared before this save; it cannot turn that
    // receipt into usage for the current project.
    const selected: ChargeReceipt[] = [];
    for (const receipt of receipts) {
      let receiptRoot = receipt.attribution.projectRoot!;
      if (receipt.attribution.projectRootVersion !== 1) {
        try {
          receiptRoot = realpathSync(receiptRoot);
        } catch {
          return null; // A legacy lexical root can no longer be attributed.
        }
      }
      if (identity(receiptRoot) === identity(physicalRoot)) selected.push(receipt);
    }
    const modelBreakdown: Record<string, ModelUsage> = {};
    let totalCostUSD = 0;
    let unknownChargeCount = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    for (const receipt of selected) {
      const model = modelBreakdown[receipt.modelId] ?? {
        inputTokens: 0, outputTokens: 0, costUSD: 0, unknownChargeCount: 0,
        promptCacheHitTokens: 0, promptCacheMissTokens: 0,
      };
      model.inputTokens += receipt.inputTokens;
      model.outputTokens += receipt.outputTokens;
      model.costUSD += receiptAllowanceCost(receipt) ?? 0;
      model.unknownChargeCount = (model.unknownChargeCount ?? 0) + (receiptAllowanceCost(receipt) === null ? 1 : 0);
      model.promptCacheHitTokens = (model.promptCacheHitTokens ?? 0) + receipt.cacheHitTokens;
      model.promptCacheMissTokens = (model.promptCacheMissTokens ?? 0) + receipt.cacheMissTokens;
      model.completeCostUSD = model.unknownChargeCount === 0 ? model.costUSD : null;
      modelBreakdown[receipt.modelId] = model;
      totalCostUSD += receiptAllowanceCost(receipt) ?? 0;
      unknownChargeCount += receiptAllowanceCost(receipt) === null ? 1 : 0;
      totalInputTokens += receipt.inputTokens;
      totalOutputTokens += receipt.outputTokens;
    }
    return { receipts: selected, summary: projectGoEstimates({
      totalCostUSD, knownCostUSD: totalCostUSD,
      completeCostUSD: unknownChargeCount === 0 ? totalCostUSD : null,
      unknownChargeCount, costComplete: unknownChargeCount === 0,
      totalInputTokens, totalOutputTokens, totalTokens: totalInputTokens + totalOutputTokens,
      modelBreakdown,
    }, selected) };
  }

  /** A newer view must contain every prior project charge, with no downgrade. */
  private receiptViewCovers(prior: readonly ChargeReceipt[], current: readonly ChargeReceipt[]): boolean {
    const byId = new Map(current.map((receipt) => [receipt.attribution.chargeId, receipt]));
    if (byId.size !== current.length) return false;
    return prior.every((saved) => {
      const latest = byId.get(saved.attribution.chargeId);
      if (!latest || latest.modelId !== saved.modelId || latest.provider !== saved.provider ||
          !sameUsageAttribution(latest.attribution, saved.attribution)) return false;
      if (sameChargeReceipt(saved, latest) || confirmsReceiptUsage(saved, latest)) return true;
      if (receiptAllowanceCost(saved) !== null || (saved.usageComplete === true && latest.usageComplete !== true)) return false;
      return latest.inputTokens >= saved.inputTokens && latest.outputTokens >= saved.outputTokens &&
        latest.cacheHitTokens >= saved.cacheHitTokens && latest.cacheMissTokens >= saved.cacheMissTokens;
    });
  }

  private receiptsMatchSummary(receipts: readonly ChargeReceipt[], summary: SessionUsageSummary): boolean {
    return receipts.reduce((sum, receipt) => sum + receipt.inputTokens, 0) === summary.totalInputTokens &&
      receipts.reduce((sum, receipt) => sum + receipt.outputTokens, 0) === summary.totalOutputTokens &&
      Math.abs(receipts.reduce((sum, receipt) => sum + (receiptAllowanceCost(receipt) ?? 0), 0) - summary.totalCostUSD) <= 1e-9 &&
      receipts.filter((receipt) => receiptAllowanceCost(receipt) === null).length === (summary.unknownChargeCount ?? 0);
  }

  private saveToProjectStatsLocked(sessionId: string, baseline: SessionUsageSummary | undefined, statsPath: string): void {
    let stats: ProjectStats = {
      totalCostUSD: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      modelBreakdown: {},
    };

    if (existsSync(statsPath)) {
      stats = JSON.parse(readFileSync(statsPath, 'utf-8')) as ProjectStats;
    }
    let overlapsLegacySession = false;
    if (!stats.sessionSnapshots) {
      const hasLegacy = stats.totalCostUSD !== 0 || stats.totalInputTokens !== 0 ||
        stats.totalOutputTokens !== 0 || (stats.unknownChargeCount ?? 0) !== 0;
      overlapsLegacySession = hasLegacy && stats.lastSessionId === sessionId;
      stats.sessionSnapshots = hasLegacy
        ? { __legacy__: {
            totalCostUSD: stats.totalCostUSD,
            totalInputTokens: stats.totalInputTokens,
            totalOutputTokens: stats.totalOutputTokens,
            totalTokens: stats.totalInputTokens + stats.totalOutputTokens,
            unknownChargeCount: stats.unknownChargeCount ?? 0,
            modelBreakdown: stats.modelBreakdown,
          } }
        : {};
      stats.projectionComplete = !hasLegacy;
    }
    // The old format has only an aggregate and last-session label; its
    // contribution from that session cannot be separated safely.
    const candidateReceiptView = this.projectReceiptSummary(dirname(statsPath));
    if (candidateReceiptView && sessionId !== this.projectSessionId) {
      throw new Error('Project receipt projection has a different session identity');
    }
    const priorSnapshot = stats.sessionSnapshots[sessionId];
    // An all-zero snapshot contains no billable receipt identity to preserve.
    const priorReceipts = stats.sessionReceipts?.[sessionId] ??
      (priorSnapshot && this.receiptsMatchSummary([], priorSnapshot) ? [] : undefined);
    const missingPriorIdentity = this.restoredSessionChargeIds !== null &&
      priorSnapshot !== undefined && !Array.isArray(priorReceipts);
    const unprovenRestore = this.restoredSessionChargeIds !== null &&
      (candidateReceiptView === null || (priorSnapshot !== undefined &&
        (!Array.isArray(priorReceipts) || !this.receiptsMatchSummary(priorReceipts, priorSnapshot) ||
         !this.receiptViewCovers(priorReceipts, candidateReceiptView.receipts))));
    // A legacy pending flag does not identify its owner. lastSessionId may
    // belong to a later save, so keep that gap incomplete after migration.
    const pendingSessions = new Set(stats.pendingSessionIds ?? []);
    const permanentFailure = stats.projectionUnverifiable === true ||
      (stats.projectionComplete === false && pendingSessions.size === 0);
    if (unprovenRestore && !missingPriorIdentity) pendingSessions.add(sessionId);
    else if (!unprovenRestore) pendingSessions.delete(sessionId);
    stats.projectionUnverifiable = permanentFailure || missingPriorIdentity || !this.sessionProjectionComplete;
    stats.pendingSessionIds = [...pendingSessions];
    stats.projectionPending = pendingSessions.size > 0;
    stats.projectionComplete = !stats.projectionUnverifiable && pendingSessions.size === 0;
    const receiptSummary = candidateReceiptView?.summary ?? null;
    if (!overlapsLegacySession && !unprovenRestore) {
      const current = this.getSessionSummary();
      const delta = receiptSummary ?? (baseline ? {
        ...current,
        totalCostUSD: current.totalCostUSD - baseline.totalCostUSD,
        totalInputTokens: current.totalInputTokens - baseline.totalInputTokens,
        totalOutputTokens: current.totalOutputTokens - baseline.totalOutputTokens,
        totalTokens: current.totalTokens - baseline.totalTokens,
        unknownChargeCount: (current.unknownChargeCount ?? 0) - (baseline.unknownChargeCount ?? 0),
        modelBreakdown: Object.fromEntries([...new Set([
          ...Object.keys(current.modelBreakdown), ...Object.keys(baseline.modelBreakdown),
        ])].map((modelId) => {
          const after = current.modelBreakdown[modelId];
          const before = baseline.modelBreakdown[modelId];
          return [modelId, {
            inputTokens: (after?.inputTokens ?? 0) - (before?.inputTokens ?? 0),
            outputTokens: (after?.outputTokens ?? 0) - (before?.outputTokens ?? 0),
            costUSD: (after?.costUSD ?? 0) - (before?.costUSD ?? 0),
            estimatedCostUSD: (after?.estimatedCostUSD ?? 0) - (before?.estimatedCostUSD ?? 0),
            ...(after?.costEstimates ? { costEstimates: after.costEstimates } : {}),
            unknownChargeCount: (after?.unknownChargeCount ?? 0) - (before?.unknownChargeCount ?? 0),
            promptCacheHitTokens: (after?.promptCacheHitTokens ?? 0) - (before?.promptCacheHitTokens ?? 0),
            promptCacheMissTokens: (after?.promptCacheMissTokens ?? 0) - (before?.promptCacheMissTokens ?? 0),
          }];
        })),
      } : current);
      const prior = baseline && receiptSummary === null ? stats.sessionSnapshots[sessionId] : undefined;
      stats.sessionSnapshots[sessionId] = prior ? {
        ...delta,
        totalCostUSD: prior.totalCostUSD + delta.totalCostUSD,
        totalInputTokens: prior.totalInputTokens + delta.totalInputTokens,
        totalOutputTokens: prior.totalOutputTokens + delta.totalOutputTokens,
        totalTokens: prior.totalTokens + delta.totalTokens,
        unknownChargeCount: (prior.unknownChargeCount ?? 0) + (delta.unknownChargeCount ?? 0),
        modelBreakdown: Object.fromEntries([...new Set([
          ...Object.keys(prior.modelBreakdown), ...Object.keys(delta.modelBreakdown),
        ])].map((modelId) => {
          const before = prior.modelBreakdown[modelId];
          const after = delta.modelBreakdown[modelId];
          return [modelId, {
            inputTokens: (before?.inputTokens ?? 0) + (after?.inputTokens ?? 0),
            outputTokens: (before?.outputTokens ?? 0) + (after?.outputTokens ?? 0),
            costUSD: (before?.costUSD ?? 0) + (after?.costUSD ?? 0),
            estimatedCostUSD: (before?.estimatedCostUSD ?? 0) + (after?.estimatedCostUSD ?? 0),
            ...((before?.costEstimates || after?.costEstimates) ? {
              costEstimates: uniqueEstimateSources([...(before?.costEstimates ?? []), ...(after?.costEstimates ?? [])]),
            } : {}),
            unknownChargeCount: (before?.unknownChargeCount ?? 0) + (after?.unknownChargeCount ?? 0),
            promptCacheHitTokens: (before?.promptCacheHitTokens ?? 0) + (after?.promptCacheHitTokens ?? 0),
            promptCacheMissTokens: (before?.promptCacheMissTokens ?? 0) + (after?.promptCacheMissTokens ?? 0),
          }];
        })),
      } : delta;
      if ((stats.sessionSnapshots[sessionId].unknownChargeCount ?? 0) < 0) {
        stats.projectionComplete = false;
      }
      if (candidateReceiptView) {
        stats.sessionReceipts ??= {};
        stats.sessionReceipts[sessionId] = candidateReceiptView.receipts;
      }
      stats.lastSessionId = sessionId;
    }
    stats.totalCostUSD = 0;
    stats.totalInputTokens = 0;
    stats.totalOutputTokens = 0;
    stats.unknownChargeCount = 0;
    stats.modelBreakdown = {};
    for (const snapshot of Object.values(stats.sessionSnapshots)) {
      stats.totalCostUSD += snapshot.totalCostUSD;
      stats.totalInputTokens += snapshot.totalInputTokens;
      stats.totalOutputTokens += snapshot.totalOutputTokens;
      stats.unknownChargeCount += snapshot.unknownChargeCount ?? 0;
      for (const [modelId, usage] of Object.entries(snapshot.modelBreakdown)) {
        const model = stats.modelBreakdown[modelId] ?? { inputTokens: 0, outputTokens: 0, costUSD: 0 };
        model.inputTokens += usage.inputTokens;
        model.outputTokens += usage.outputTokens;
        model.costUSD += usage.costUSD;
        model.estimatedCostUSD = (model.estimatedCostUSD ?? 0) + (usage.estimatedCostUSD ?? 0);
        if (usage.costEstimates) model.costEstimates = uniqueEstimateSources([...(model.costEstimates ?? []), ...usage.costEstimates]);
        model.unknownChargeCount = (model.unknownChargeCount ?? 0) + (usage.unknownChargeCount ?? 0);
        model.promptCacheHitTokens = (model.promptCacheHitTokens ?? 0) + (usage.promptCacheHitTokens ?? 0);
        model.promptCacheMissTokens = (model.promptCacheMissTokens ?? 0) + (usage.promptCacheMissTokens ?? 0);
        stats.modelBreakdown[modelId] = model;
      }
    }
    for (const model of Object.values(stats.modelBreakdown)) {
      model.completeCostUSD = (model.unknownChargeCount ?? 0) === 0 ? model.costUSD : null;
    }
    stats.completeCostUSD = stats.unknownChargeCount === 0 && stats.projectionComplete !== false
      ? stats.totalCostUSD : null;
    const projected = projectGoEstimates({ ...stats,
      totalTokens: stats.totalInputTokens + stats.totalOutputTokens,
      costComplete: stats.completeCostUSD !== null,
      estimateComplete: stats.completeCostUSD !== null,
    }, Object.values(stats.sessionReceipts ?? {}).flat());
    stats.completeCostUSD = projected.completeCostUSD ?? null;
    stats.actualCostUSD = projected.actualCostUSD ?? null;
    stats.costComplete = projected.costComplete === true;
    stats.estimateComplete = projected.estimateComplete === true;
    stats.knownCostUSD = projected.knownCostUSD ?? 0;
    if (projected.reportedCostUSD !== undefined) stats.reportedCostUSD = projected.reportedCostUSD;
    else delete stats.reportedCostUSD;
    if (projected.usageComplete !== undefined) stats.usageComplete = projected.usageComplete;
    else delete stats.usageComplete;
    stats.estimatedCostUSD = projected.estimatedCostUSD ?? 0;
    stats.costEstimates = projected.costEstimates ?? [];

    const tmpPath = `${statsPath}.tmp-${process.pid}-${randomUUID()}`;
    try {
      writeFileSync(tmpPath, JSON.stringify(stats, null, 2));
      renameSync(tmpPath, statsPath);
    } finally {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    }

    // Also upsert the session summary into SQLite for historical queries.
    // This is additive — JSON project_stats.json remains as the primary store.
    if (!overlapsLegacySession && !unprovenRestore && stats.sessionSnapshots[sessionId]) {
      const sessionReceipts = stats.sessionReceipts?.[sessionId] ?? [];
      const projectedSession = projectGoEstimates(stats.sessionSnapshots[sessionId], sessionReceipts);
      this._upsertSessionSummaryToSqlite(sessionId, projectedSession, dirname(statsPath));
    }
  }

  /**
   * Upsert the current session's usage summary into the SQLite session_summary table.
   * Best-effort — failures are caught silently.
   */
  private _upsertSessionSummaryToSqlite(sessionId: string, summary: SessionUsageSummary, projectRoot: string): void {
    try {
      const db = getGlobalTokenHistoryDb();
      const scopedSessionId = `${sessionId}:${createHash('sha256').update(projectRoot).digest('hex')}`;
      db.upsertSessionSummary(scopedSessionId, {
        startedAt: Date.now(),
        endedAt: null,
        totalInputTokens: summary.totalInputTokens,
        totalOutputTokens: summary.totalOutputTokens,
        totalCost: summary.totalCostUSD,
        unknownChargeCount: (summary.unknownChargeCount ?? 0) + (summary.actualCostUSD === null ? 1 : 0),
        turnCount: 1, // Each saveToProjectStats call counts as a batch save point
        projectRoot,
      });
    } catch {
      // Best-effort — silent if DB is unavailable
    }
  }

  /**
   * Query historical total cost for a project from SQLite.
   * Returns 0 if the database is unavailable or has no records.
   */
  public getProjectHistoricalCost(projectRoot?: string): number | null {
    try {
      const root = projectRoot ?? dirname(this.projectStatsPath);
      const statsPath = join(root, 'project_stats.json');
      const db = getGlobalTokenHistoryDb();
      const cost = db.getProjectCostSummary(root);
      if (!cost || !Number.isFinite(cost.knownCostUSD) || cost.knownCostUSD < 0 ||
          !Number.isSafeInteger(cost.unknownChargeCount) || cost.unknownChargeCount !== 0) return null;
      if (!existsSync(statsPath)) return null;
      const stats = JSON.parse(readFileSync(statsPath, 'utf-8')) as ProjectStats;
      const allowanceComplete = stats.projectionComplete === true && (stats.unknownChargeCount ?? 0) === 0;
      const summary: SessionUsageSummary = { ...stats,
        totalTokens: stats.totalInputTokens + stats.totalOutputTokens,
        costComplete: allowanceComplete, estimateComplete: allowanceComplete,
      };
      const receipts = Object.values(stats.sessionReceipts ?? {}).flat();
      if (!allowanceComplete || !receipts.every(validReceiptCost) || !this.receiptsMatchSummary(receipts, summary)) return null;
      if (receipts.length === 0) return null;
      const projected = projectGoEstimates(summary, receipts);
      if (!projected.costComplete || typeof projected.actualCostUSD !== 'number' ||
          Math.abs(cost.knownCostUSD - projected.actualCostUSD) > 1e-9) return null;
      return cost.knownCostUSD;
    } catch {
      return null;
    }
  }
}

// Singleton for easy access in CLI turns
export const globalCostTracker = new CostTracker();
