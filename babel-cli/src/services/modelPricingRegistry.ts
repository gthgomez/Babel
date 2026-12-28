export type PricingProvider = 'deepinfra' | 'deepseek' | 'openrouter' | 'opencode-go' | 'command-code';
export type CostPrecision = 'exact' | 'conservative' | 'unknown';

export interface ModelPricingEntry {
  provider: PricingProvider;
  modelId: string;
  inputCostPer1M: number;
  outputCostPer1M: number;
  sourceUrl: string;
  verifiedAt: string;
  inputCacheHitCostPer1M?: number;
  inputCacheMissCostPer1M?: number;
  cacheInputDiscountAvailable?: boolean;
  /** A published ceiling for usage accounting, not an observed billing-window rate. */
  conservativeWarning?: string;
}

export interface UsageCostInput {
  provider: string | null | undefined;
  modelId: string | null | undefined;
  promptTokens?: number | null | undefined;
  completionTokens?: number | null | undefined;
  promptCacheHitTokens?: number | null | undefined;
  promptCacheMissTokens?: number | null | undefined;
}

export interface UsageCostEstimate {
  estimatedCostUsd: number | null;
  inputCostUsd: number | null;
  outputCostUsd: number | null;
  precision: CostPrecision;
  pricingSourceUrl: string | null;
  pricingVerifiedAt: string | null;
  inputCostPer1M: number | null;
  outputCostPer1M: number | null;
  inputCacheHitCostPer1M: number | null;
  inputCacheMissCostPer1M: number | null;
  warning: string | null;
}

export const DEEPSEEK_PRICING_SOURCE_URL = 'https://api-docs.deepseek.com/quick_start/pricing/';
export const DEEPINFRA_PRICING_SOURCE_URL =
  'https://docs.deepinfra.com/api-reference/models/models-list';
export const OPENROUTER_PRICING_SOURCE_URL = 'https://openrouter.ai/api/v1/models';
export const MODEL_PRICING_VERIFIED_AT = '2026-06-04';

export const DEEPSEEK_SUPPORTED_MODELS = ['deepseek-v4-flash', 'deepseek-v4-pro'] as const;
export type DeepSeekModelId = (typeof DEEPSEEK_SUPPORTED_MODELS)[number];

export const MODEL_PRICING_REGISTRY: Record<string, ModelPricingEntry> = {
  'command-code:deepseek/deepseek-v4.1-flash': {
    provider: 'command-code',
    modelId: 'deepseek/deepseek-v4.1-flash',
    inputCostPer1M: 0.30,
    outputCostPer1M: 1.20,
    inputCacheHitCostPer1M: 0.006,
    inputCacheMissCostPer1M: 0.30,
    cacheInputDiscountAvailable: true,
    sourceUrl: 'https://commandcode.ai/models/deepseek-v4-1-flash',
    verifiedAt: '2026-12-28',
    conservativeWarning: 'Published peak rates bound usage estimates; billing-window rates and plan discounts are not observed charges.',
  },
  'opencode-go:deepseek-v4.1-flash': {
    provider: 'opencode-go',
    modelId: 'deepseek-v4.1-flash',
    inputCostPer1M: 0.30,
    outputCostPer1M: 1.20,
    inputCacheHitCostPer1M: 0.006,
    inputCacheMissCostPer1M: 0.30,
    cacheInputDiscountAvailable: true,
    sourceUrl: 'https://opencode.ai/zen/go/v1/models',
    verifiedAt: '2026-12-28',
    conservativeWarning: 'Peak usage rates are a conservative estimate; the billing window and actual charge are unobserved.',
  },
  'deepinfra:meta-llama/Llama-4-Scout-17B-16E-Instruct': {
    provider: 'deepinfra',
    modelId: 'meta-llama/Llama-4-Scout-17B-16E-Instruct',
    inputCostPer1M: 0.08,
    outputCostPer1M: 0.3,
    sourceUrl: DEEPINFRA_PRICING_SOURCE_URL,
    verifiedAt: MODEL_PRICING_VERIFIED_AT,
  },
  'deepinfra:Qwen/Qwen3-235B-A22B-Instruct-2507': {
    provider: 'deepinfra',
    modelId: 'Qwen/Qwen3-235B-A22B-Instruct-2507',
    inputCostPer1M: 0.071,
    outputCostPer1M: 0.1,
    sourceUrl: DEEPINFRA_PRICING_SOURCE_URL,
    verifiedAt: MODEL_PRICING_VERIFIED_AT,
  },
  'deepinfra:stepfun-ai/Step-3.5-Flash': {
    provider: 'deepinfra',
    modelId: 'stepfun-ai/Step-3.5-Flash',
    inputCostPer1M: 0.09,
    outputCostPer1M: 0.3,
    sourceUrl: DEEPINFRA_PRICING_SOURCE_URL,
    verifiedAt: MODEL_PRICING_VERIFIED_AT,
    cacheInputDiscountAvailable: true,
  },
  'deepinfra:nvidia/NVIDIA-Nemotron-3-Super-120B-A12B': {
    provider: 'deepinfra',
    modelId: 'nvidia/NVIDIA-Nemotron-3-Super-120B-A12B',
    inputCostPer1M: 0.1,
    outputCostPer1M: 0.5,
    sourceUrl: DEEPINFRA_PRICING_SOURCE_URL,
    verifiedAt: MODEL_PRICING_VERIFIED_AT,
  },
  'deepinfra:deepseek-ai/DeepSeek-V3-0324': {
    provider: 'deepinfra',
    modelId: 'deepseek-ai/DeepSeek-V3-0324',
    inputCostPer1M: 0.2,
    outputCostPer1M: 0.77,
    sourceUrl: DEEPINFRA_PRICING_SOURCE_URL,
    verifiedAt: MODEL_PRICING_VERIFIED_AT,
    cacheInputDiscountAvailable: true,
  },
  'deepinfra:Qwen/Qwen3-32B': {
    provider: 'deepinfra',
    modelId: 'Qwen/Qwen3-32B',
    inputCostPer1M: 0.08,
    outputCostPer1M: 0.28,
    sourceUrl: DEEPINFRA_PRICING_SOURCE_URL,
    verifiedAt: MODEL_PRICING_VERIFIED_AT,
  },
  'deepseek:deepseek-v4-flash': {
    provider: 'deepseek',
    modelId: 'deepseek-v4-flash',
    inputCostPer1M: 0.3,
    outputCostPer1M: 1.2,
    inputCacheHitCostPer1M: 0.006,
    inputCacheMissCostPer1M: 0.3,
    sourceUrl: DEEPSEEK_PRICING_SOURCE_URL,
    verifiedAt: '2026-12-28',
    cacheInputDiscountAvailable: true,
    conservativeWarning: 'Uses documented peak rates; the billing window and actual charge are unobserved.',
  },
  'deepseek:deepseek-v4-pro': {
    provider: 'deepseek',
    modelId: 'deepseek-v4-pro',
    inputCostPer1M: 1.32,
    outputCostPer1M: 3.96,
    inputCacheHitCostPer1M: 0.044,
    inputCacheMissCostPer1M: 1.32,
    sourceUrl: DEEPSEEK_PRICING_SOURCE_URL,
    verifiedAt: '2026-11-07',
    cacheInputDiscountAvailable: true,
    conservativeWarning: 'Uses documented peak rates; the billing window and actual charge are unobserved.',
  },
  'openrouter:z-ai/glm-5.3-flash': {
    provider: 'openrouter',
    modelId: 'z-ai/glm-5.3-flash',
    inputCostPer1M: 0.075,
    outputCostPer1M: 0.25,
    sourceUrl: OPENROUTER_PRICING_SOURCE_URL,
    verifiedAt: '2026-08-26',
  },
  'openrouter:deepseek/deepseek-v4-flash-0731': {
    provider: 'openrouter',
    modelId: 'deepseek/deepseek-v4-flash-0731',
    inputCostPer1M: 0.14,
    outputCostPer1M: 0.28,
    sourceUrl: OPENROUTER_PRICING_SOURCE_URL,
    verifiedAt: MODEL_PRICING_VERIFIED_AT,
    cacheInputDiscountAvailable: true,
  },
  'openrouter:deepseek/deepseek-v4.1-flash-1017': {
    provider: 'openrouter',
    modelId: 'deepseek/deepseek-v4.1-flash-1017',
    // OpenRouter's displayed model rate is the cheapest route. Use the highest
    // provider rates listed on the model page as a dated conservative ceiling;
    // the selected endpoint and invoice may differ as routing/prices change.
    inputCostPer1M: 0.33,
    outputCostPer1M: 1.32,
    cacheInputDiscountAvailable: true,
    sourceUrl: 'https://openrouter.ai/deepseek/deepseek-v4.1-flash-1017',
    verifiedAt: '2026-10-30',
    conservativeWarning: 'Uses the highest listed OpenRouter endpoint rates observed on 2026-10-30; routing and prices may change, and this is not an invoice charge.',
  },
  'openrouter:deepseek/deepseek-v4.1-flash-1214': {
    provider: 'openrouter',
    modelId: 'deepseek/deepseek-v4.1-flash-1214',
    // The catalog's $0.02/$0.10 rate is the cheapest endpoint, not a ceiling.
    inputCostPer1M: 0.9,
    outputCostPer1M: 3.65,
    cacheInputDiscountAvailable: true,
    sourceUrl: 'https://openrouter.ai/api/v1/models/deepseek/deepseek-v4.1-flash-1214/endpoints',
    verifiedAt: '2026-12-28',
    conservativeWarning: 'Uses the highest listed OpenRouter endpoint rates observed on 2026-12-28; routing and prices may change, and this is not an invoice charge.',
  },
};

function registryKey(
  provider: string | null | undefined,
  modelId: string | null | undefined,
): string | null {
  if (!provider || !modelId) {
    return null;
  }
  return `${provider}:${modelId}`;
}

function normalizeTokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function getModelPricing(
  provider: string | null | undefined,
  modelId: string | null | undefined,
): ModelPricingEntry | null {
  const key = registryKey(provider, modelId);
  return key ? (MODEL_PRICING_REGISTRY[key] ?? null) : null;
}

export function getModelPricingByModelId(modelId: string): ModelPricingEntry | null {
  return Object.values(MODEL_PRICING_REGISTRY).find((entry) => entry.modelId === modelId) ?? null;
}

export function getDeepInfraPricingEntries(): ModelPricingEntry[] {
  return Object.values(MODEL_PRICING_REGISTRY).filter((entry) => entry.provider === 'deepinfra');
}

export function isSupportedDeepSeekModel(model: string): model is DeepSeekModelId {
  return (DEEPSEEK_SUPPORTED_MODELS as readonly string[]).includes(model);
}

export function supportedDeepSeekModelsText(): string {
  return DEEPSEEK_SUPPORTED_MODELS.join(', ');
}

export function assertSupportedDeepSeekModel(model: string): DeepSeekModelId {
  if (isSupportedDeepSeekModel(model)) {
    return model;
  }
  throw new Error(
    `Unsupported DeepSeek model "${model}". Supported direct DeepSeek models: ${supportedDeepSeekModelsText()}.`,
  );
}

export function estimateProviderUsageCost(input: UsageCostInput): UsageCostEstimate {
  const pricing = getModelPricing(input.provider, input.modelId);
  if (!pricing) {
    return {
      estimatedCostUsd: null,
      inputCostUsd: null,
      outputCostUsd: null,
      precision: 'unknown',
      pricingSourceUrl: null,
      pricingVerifiedAt: null,
      inputCostPer1M: null,
      outputCostPer1M: null,
      inputCacheHitCostPer1M: null,
      inputCacheMissCostPer1M: null,
      warning: input.modelId
        ? `No pinned pricing is registered for ${input.provider ?? 'unknown'}:${input.modelId}.`
        : 'No model id was provided for pricing.',
    };
  }

  const promptTokens = normalizeTokenCount(input.promptTokens);
  const completionTokens = normalizeTokenCount(input.completionTokens);
  const cacheHitTokens = normalizeTokenCount(input.promptCacheHitTokens);
  const cacheMissTokens = normalizeTokenCount(input.promptCacheMissTokens);
  let inputCostUsd: number | null = null;
  let outputCostUsd: number | null = null;
  let precision: CostPrecision = 'exact';
  let warning: string | null = null;
  let inputCoverageUnknown = false;

  if (cacheHitTokens !== null || cacheMissTokens !== null) {
    if (promptTokens === null) {
      inputCoverageUnknown = true;
      precision = 'unknown';
      warning = 'Cache token counts were reported without a total prompt token count; total input cost is unknown.';
    } else {
      const splitTotal = (cacheHitTokens ?? 0) + (cacheMissTokens ?? 0);
      const splitComplete = splitTotal === promptTokens;
      const hitTokens = cacheHitTokens ?? (splitComplete ? promptTokens - (cacheMissTokens ?? 0) : 0);
      const missTokens = cacheMissTokens ?? (splitComplete ? promptTokens - hitTokens : 0);
      if (!splitComplete) {
        // Incomplete or contradictory splits cannot justify a discounted rate.
        // Price the complete prompt at the undiscounted input rate instead.
        inputCostUsd = (promptTokens / 1_000_000) * pricing.inputCostPer1M;
        precision = 'conservative';
        warning = 'Cache token counts do not cover the total prompt; the full prompt is priced at the undiscounted input rate.';
      } else {
        const hitRate = pricing.inputCacheHitCostPer1M ?? pricing.inputCostPer1M;
        const missRate = pricing.inputCacheMissCostPer1M ?? pricing.inputCostPer1M;
        inputCostUsd = (hitTokens / 1_000_000) * hitRate + (missTokens / 1_000_000) * missRate;
        if (pricing.cacheInputDiscountAvailable && hitTokens > 0 && pricing.inputCacheHitCostPer1M === undefined) {
          precision = 'conservative';
          warning = 'Input cache discounts may apply, but no verified cache-hit price is available.';
        }
      }
    }
  } else if (promptTokens !== null) {
    inputCostUsd = (promptTokens / 1_000_000) * pricing.inputCostPer1M;
    if (pricing.cacheInputDiscountAvailable) {
      precision = 'conservative';
      warning =
        'Input cache discounts may apply, but cache-hit/cache-miss token counts were not available.';
    }
  }

  if (completionTokens !== null) {
    outputCostUsd = (completionTokens / 1_000_000) * pricing.outputCostPer1M;
  }

  const estimatedCostUsd =
    !inputCoverageUnknown && (inputCostUsd !== null || outputCostUsd !== null)
      ? (inputCostUsd ?? 0) + (outputCostUsd ?? 0)
      : null;

  if (estimatedCostUsd !== null && pricing.conservativeWarning) {
    precision = 'conservative';
    warning = [pricing.conservativeWarning, warning].filter(Boolean).join(' ');
  }

  return {
    estimatedCostUsd,
    inputCostUsd,
    outputCostUsd,
    precision: estimatedCostUsd === null ? 'unknown' : precision,
    pricingSourceUrl: pricing.sourceUrl,
    pricingVerifiedAt: pricing.verifiedAt,
    inputCostPer1M: pricing.inputCostPer1M,
    outputCostPer1M: pricing.outputCostPer1M,
    inputCacheHitCostPer1M: pricing.inputCacheHitCostPer1M ?? null,
    inputCacheMissCostPer1M: pricing.inputCacheMissCostPer1M ?? null,
    warning,
  };
}
