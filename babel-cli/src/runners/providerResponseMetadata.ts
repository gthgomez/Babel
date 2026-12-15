import { type RunnerInvocationMetadata } from './base.js';
import { estimateProviderUsageCost } from '../services/modelPricingRegistry.js';
import type { ProviderId } from './providerRegistry.js';
import { hashCanonical } from '../intelligence/hash.js';
import { normalizeBabelFinishReason } from '../intelligence/attribution.js';
import { safeProviderDiagnosticId } from './providerFailureReceipt.js';


// ─── Response shape (OpenAI-compatible subset) ────────────────────────────────

interface ChatChoice {
  message?: { content?: string | null };
  finish_reason?: string | null;
}


export interface ChatResponse {
  model?: string;
  /** OpenRouter may expose the concrete upstream provider in this field. */
  provider?: string;
  openrouter_metadata?: OpenRouterResponseMetadata;
  choices?: ChatChoice[];
  usage?: {
    /** OpenRouter's charged account cost; validate at the metadata boundary. */
    cost?: unknown;
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_cache_hit_tokens?: number
    prompt_cache_miss_tokens?: number
    reasoning_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
  };
}

export interface OpenRouterResponseMetadata {
  endpoints?: {
    available?: Array<{
      provider?: string;
      model?: string;
      selected?: boolean;
      endpoint?: string;
    }>;
  };
  attempts?: Array<{ provider?: string; model?: string; status?: number; endpoint?: string }>;
  context_transformation?: boolean;
  route?: unknown;
  pipeline?: unknown;
}

/** The two supported reasoning spellings describe the same counter in a usage frame. */
export function hasConflictingOpenRouterReasoningCounts(usage: NonNullable<ChatResponse['usage']>): boolean {
  const top = normalizeTokenCount(usage.reasoning_tokens);
  const nested = normalizeTokenCount(usage.completion_tokens_details?.reasoning_tokens);
  return top !== null && nested !== null && top !== nested;
}

/**
 * Usage frames report counters, not increments. A sparse OpenRouter frame
 * replaces only explicitly reported fields (including zero or explicit null).
 * Treat the two supported reasoning count spellings as one observation.
 */
export function mergeOpenRouterUsage(
  previous: ChatResponse['usage'] | null,
  update: NonNullable<ChatResponse['usage']>,
): NonNullable<ChatResponse['usage']> {
  const { reasoning_tokens: top, completion_tokens_details: details, ...fields } = update;
  if (top === undefined && details?.reasoning_tokens === undefined) return { ...previous, ...fields };
  const { reasoning_tokens: _priorTop, completion_tokens_details: _priorDetails, ...prior } = previous ?? {};
  return {
    ...prior, ...fields,
    ...(top !== undefined ? { reasoning_tokens: top } : {}),
    ...(details?.reasoning_tokens !== undefined ? { completion_tokens_details: { reasoning_tokens: details.reasoning_tokens } } : {}),
  };
}

interface RouterMetadataProvenance {
  hash: string;
  attemptCount: number;
  fallbackOccurred: boolean;
  selectedEndpoint: string | null;
  contextTransformationOccurred: boolean;
}

/** Keep only recognized protocol status values in durable diagnostics. */
export function safeProviderFinishReason(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const reason = value.trim().toLowerCase();
  return ['stop', 'end_turn', 'completed', 'tool_calls', 'function_call', 'length',
    'max_tokens', 'max_output_tokens', 'content_filter', 'safety', 'recitation', 'error'].includes(reason)
    ? reason : null;
}

export function routerMetadataProvenance(metadata: OpenRouterResponseMetadata | null | undefined): RouterMetadataProvenance | null {
  if (!metadata) return null;
  const attempts = metadata.attempts ?? [];
  const selected = metadata.endpoints?.available?.find((endpoint) => endpoint.selected === true);
  return {
    hash: hashCanonical({
      endpoints: metadata.endpoints?.available ?? [],
      attempts,
      context_transformation: metadata.context_transformation ?? false,
      route: metadata.route,
      pipeline: metadata.pipeline,
    }),
    attemptCount: attempts.length,
    fallbackOccurred: attempts.length > 1 || attempts.some((attempt) => attempt.status !== undefined && attempt.status !== 200),
    selectedEndpoint: safeProviderDiagnosticId(selected?.endpoint),
    contextTransformationOccurred: metadata.context_transformation === true,
  };
}


export function upstreamProviderFromResponse(value: {
  provider?: string;
  openrouter_metadata?: OpenRouterResponseMetadata;
}): string | null {
  if (typeof value.provider === 'string' && value.provider.length > 0) return value.provider;
  const selected = value.openrouter_metadata?.endpoints?.available?.find(
    (endpoint) => endpoint.selected === true && typeof endpoint.provider === 'string',
  );
  if (selected?.provider) return selected.provider;
  const successful = value.openrouter_metadata?.attempts?.find(
    (attempt) => attempt.status === 200 && typeof attempt.provider === 'string',
  );
  return successful?.provider ?? null;
}

function normalizeTokenCount(value: unknown): number | null {
  // Provider telemetry is advisory. Negative, fractional, or non-finite
  // counters are invalid observations and must remain UNKNOWN rather than
  // entering totals/cost calculations.
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}


/** Bounded phase detail for observed SSE usage. Counters keep their wire
 * provenance: comparison with a sent cap does not establish common units. */
export function describeOpenRouterSseUsage(
  usage: ChatResponse['usage'] | null,
  sentOutputBudget: number | null,
  conflict: 'generation' | 'reasoning' | null,
): string {
  const completion = conflict === 'generation' ? null : normalizeTokenCount(usage?.completion_tokens);
  const top = normalizeTokenCount(usage?.reasoning_tokens);
  const details = normalizeTokenCount(usage?.completion_tokens_details?.reasoning_tokens);
  const reasoning = conflict ? null : top ?? details;
  const source = conflict === 'generation' ? 'generation_conflict' : conflict === 'reasoning' ? 'conflict'
    : top !== null ? details !== null ? 'both' : 'top_level' : details !== null ? 'details'
    : usage?.reasoning_tokens === undefined && usage?.completion_tokens_details?.reasoning_tokens === undefined
      ? 'absent' : 'unusable';
  const match = completion === null || sentOutputBudget === null ? 'unknown'
    : completion === sentOutputBudget ? 'yes' : 'no';
  return `sse_completion_tokens=${completion ?? 'unknown'} sse_reasoning_tokens=${reasoning ?? 'unknown'} ` +
    `reasoning_source=${source} sent_cap_numeric_match=${match}`;
}


type UsageState = 'complete' | 'partial' | 'unknown' | 'invalid'
export type ProviderTokenUsageObservation = { tokens: number | null; usage_state: UsageState }

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Validate observed input, output and total counters together. */
export function observeProviderTokenUsage(raw: unknown): ProviderTokenUsageObservation {
  if (raw == null) return { tokens: null, usage_state: 'unknown' }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { tokens: null, usage_state: 'invalid' }
  const { total_tokens: total, prompt_tokens: input, completion_tokens: output } = raw as Record<string, unknown>
  const fields = [total, input, output].filter(value => value !== undefined)
  if (fields.some(value => !isTokenCount(value))) return { tokens: null, usage_state: 'invalid' }
  if (isTokenCount(input) && isTokenCount(output)) {
    const sum = input + output
    return isTokenCount(sum) && (total === undefined || total === sum)
      ? { tokens: sum, usage_state: 'complete' }
      : { tokens: null, usage_state: 'invalid' }
  }
  if (isTokenCount(total)) {
    if ((isTokenCount(input) && input > total) || (isTokenCount(output) && output > total)) {
      return { tokens: null, usage_state: 'invalid' }
    }
    return { tokens: total, usage_state: 'complete' }
  }
  return { tokens: null, usage_state: fields.length ? 'partial' : 'unknown' }
}

export function buildInvocationMetadata(
  provider: ProviderId,
  model: string,
  latencyMs: number,
  usage?: ChatResponse['usage'],
  ttftMs?: number | null,
  generationMs?: number | null,
  validationMs?: number | null,
  observedModelId?: string | null,
  upstreamProvider?: string | null,
  routerMetadata?: OpenRouterResponseMetadata | null,
  finishReason?: string | null,
  configuredOutputBudget?: number | null,
): RunnerInvocationMetadata {
  const tokenObservation = observeProviderTokenUsage(usage)
  const tokenUsage = tokenObservation.usage_state === 'invalid' ? undefined : usage;
  const promptTokens = normalizeTokenCount(tokenUsage?.prompt_tokens);
  const completionTokens = normalizeTokenCount(tokenUsage?.completion_tokens);
  const promptCacheHitTokens = normalizeTokenCount(tokenUsage?.prompt_cache_hit_tokens)
  const promptCacheMissTokens = normalizeTokenCount(tokenUsage?.prompt_cache_miss_tokens)
  const totalTokens =
    normalizeTokenCount(tokenUsage?.total_tokens) ??
    (promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null);
  const estimate = estimateProviderUsageCost({
    provider,
    modelId: model,
    promptTokens,
    completionTokens,
    ...(provider === 'deepseek' ? { promptCacheHitTokens, promptCacheMissTokens } : {}),
  });
  const router = routerMetadataProvenance(routerMetadata);
  // https://openrouter.ai/docs/cookbook/administration/usage-accounting
  // OpenRouter documents usage.cost as the actual charge. Preserve missing
  // costs as estimates/unknown; explicit null or malformed reported costs cannot
  // downgrade to a seemingly complete estimate. Other provider contracts are unchanged.
  const hasReportedCost = provider === 'openrouter' && usage?.cost !== undefined;
  const reportedCost = typeof usage?.cost === 'number' && Number.isFinite(usage.cost) && usage.cost >= 0
    ? usage.cost : null;
  const reasoningTokens =
    normalizeTokenCount(tokenUsage?.reasoning_tokens) ??
    normalizeTokenCount(tokenUsage?.completion_tokens_details?.reasoning_tokens);
  const finish =
    finishReason === undefined
      ? null
      : normalizeBabelFinishReason({
          raw: finishReason,
           // A length finish does not establish that our sent cap was reached.
           configuredOutputBudget: completionTokens === null ? null : configuredOutputBudget ?? null,
          actualCompletionTokens: completionTokens,
        });

  return {
    provider,
    provider_model_id: model,
    requested_model_id: model,
    normalized_model_id: model,
    sent_model_id: model,
    observed_model_id: observedModelId ?? null,
    upstream_provider: upstreamProvider ?? null,
    ...(finish === null
      ? {}
      : {
          normalized_finish_reason: finish.normalized,
          failure_attribution: finish.attribution.kind,
          provider_finish_reason: safeProviderFinishReason(finishReason),
        }),
    ...(router === null ? {} : {
      router_metadata_hash: router.hash,
      openrouter_router_attempt: routerMetadata?.attempts ? router.attemptCount : null,
      actual_endpoint_id: router.selectedEndpoint,
      fallback_status: !routerMetadata?.attempts ? 'unknown' : router.fallbackOccurred ? 'occurred' : 'none',
      context_transformation_occurred: router.contextTransformationOccurred,
    }),
    latency_ms: latencyMs,
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
    token_usage_observation: tokenObservation,
    ...(provider === 'deepseek' ? {
      prompt_cache_hit_tokens: promptCacheHitTokens,
      prompt_cache_miss_tokens: promptCacheMissTokens,
    } : {}),
    actual_reasoning_tokens: reasoningTokens,
    estimated_cost_usd: hasReportedCost ? reportedCost : estimate.estimatedCostUsd,
    cost_precision: hasReportedCost ? reportedCost === null ? 'unknown' : 'exact' : estimate.precision,
    ...(hasReportedCost ? { provider_reported_total_charge_usd: reportedCost } : {}),
    pricing_source_url: estimate.pricingSourceUrl,
    pricing_verified_at: estimate.pricingVerifiedAt,
    input_cost_per_1m: estimate.inputCostPer1M,
    output_cost_per_1m: estimate.outputCostPer1M,
    input_cache_hit_cost_per_1m: estimate.inputCacheHitCostPer1M,
    input_cache_miss_cost_per_1m: estimate.inputCacheMissCostPer1M,
    ttft_ms: ttftMs ?? null,
    generation_ms: generationMs ?? null,
    validation_ms: validationMs ?? null,
  };
}
