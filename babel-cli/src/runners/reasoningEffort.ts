/**
 * Reasoning-effort normalization and capability resolution.
 *
 * The user-facing levels are provider-neutral. A provider value is sent only
 * when the selected model advertises it; otherwise the request is omitted and
 * the resolution is reported as unknown/unsupported. Capability entries carry
 * the exact source and observation date so they cannot be mistaken for
 * behavioral proof.
 */

export const REASONING_EFFORT_LEVELS = [
  'default',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'none',
] as const;

export type ReasoningEffortLevel = (typeof REASONING_EFFORT_LEVELS)[number];

export interface ReasoningEffortCapability {
  supported: readonly string[];
  defaultEffort?: string;
  mandatory: boolean;
  source: 'provider_api';
  sourceUrl: string;
  observedAt: string;
  /** Capability evidence must be refreshed after this date; expired entries are unknown. */
  expiresAt: string;
}

export interface ResolvedReasoningEffort {
  requested: ReasoningEffortLevel | null;
  normalized: string | null;
  resolution: 'omitted' | 'pass' | 'translated' | 'unsupported' | 'unknown';
  wireValue?: string;
  reason?: string;
}

/**
 * OpenRouter catalog evidence observed 2026-12-02:
 * GET https://openrouter.ai/api/v1/models
 * reasoning.supported_efforts = ["max","high","low","none"]
 * reasoning.default_effort = "high"
 * reasoning.mandatory = false
 */
const DEEPSEEK_V41_FLASH_CAPABILITY: ReasoningEffortCapability = {
  supported: ['low', 'high', 'max', 'none'],
  defaultEffort: 'high',
  mandatory: false,
  source: 'provider_api',
  sourceUrl: 'https://openrouter.ai/api/v1/models',
  observedAt: '2026-12-02',
  expiresAt: '2027-03-02',
};

/** Exact 1214 catalog entry reverified from the same public API on 2026-12-28. */
const DEEPSEEK_V41_FLASH_1214_CAPABILITY: ReasoningEffortCapability = {
  ...DEEPSEEK_V41_FLASH_CAPABILITY,
  observedAt: '2026-12-28',
  expiresAt: '2027-03-28',
};

const OPENROUTER_CAPABILITIES: Readonly<Record<string, ReasoningEffortCapability>> = {
  'deepseek/deepseek-v4.1-flash-1214': DEEPSEEK_V41_FLASH_1214_CAPABILITY,
  'deepseek/deepseek-v4.1-flash-1017': DEEPSEEK_V41_FLASH_CAPABILITY,
  'deepseek/deepseek-v4.1-flash': DEEPSEEK_V41_FLASH_CAPABILITY,
  // Babel's OpenRouter alias and bare family selector resolve to the same route.
  'deepseek-v4.1-flash-openrouter': DEEPSEEK_V41_FLASH_1214_CAPABILITY,
  'deepseek-v4.1-flash': DEEPSEEK_V41_FLASH_CAPABILITY,
};

/** Parse an operator value without inventing aliases the provider never saw. */
export function normalizeReasoningEffort(value: string | null | undefined): ReasoningEffortLevel | null {
  if (value === null || value === undefined) return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === '' || normalized === 'auto') return 'default';
  if (normalized === 'extra-high' || normalized === 'extra_high' || normalized === 'extrahigh') return 'xhigh';
  return (REASONING_EFFORT_LEVELS as readonly string[]).includes(normalized)
    ? (normalized as ReasoningEffortLevel)
    : null;
}

/** Resolve the provider capability for an exact route, or report unknown. */
export function reasoningEffortCapability(
  provider: string,
  modelId: string,
  now: number = Date.now(),
): ReasoningEffortCapability | null {
  if (provider !== 'openrouter') return null;
  const capability = OPENROUTER_CAPABILITIES[modelId];
  if (!capability) return null;
  const expiresAt = Date.parse(capability.expiresAt);
  return Number.isFinite(expiresAt) && now <= expiresAt ? capability : null;
}

/**
 * Resolve a normalized request against the route capability. `default`
 * (or an absent request) omits the wire field so the provider default applies.
 */
export function resolveReasoningEffort(
  requestedValue: string | null | undefined,
  capability: ReasoningEffortCapability | null,
): ResolvedReasoningEffort {
  if (requestedValue === null || requestedValue === undefined || requestedValue.trim() === '') {
    return { requested: null, normalized: null, resolution: 'omitted' };
  }
  const requested = normalizeReasoningEffort(requestedValue);
  if (requested === null) {
    return {
      requested: null,
      normalized: null,
      resolution: 'unsupported',
      reason: `Unknown reasoning effort "${String(requestedValue)}"; use ${REASONING_EFFORT_LEVELS.join(', ')}.`,
    };
  }
  if (requested === 'default') {
    return { requested, normalized: null, resolution: 'omitted' };
  }
  if (capability === null) {
    return {
      requested,
      normalized: null,
      resolution: 'unknown',
      reason: 'This provider/model route has no verified reasoning-effort capability metadata.',
    };
  }
  const supported = capability.supported;
  const direct = requested === 'max' && supported.includes('max') ? 'max'
    : requested === 'none' && supported.includes('none') ? 'none'
      : requested;
  if (supported.includes(direct)) {
    return {
      requested,
      normalized: direct,
      resolution: direct === requested ? 'pass' : 'translated',
      wireValue: direct,
    };
  }
  // OpenRouter's DeepSeek route has no "medium"; medium is the normal
  // provider-neutral midpoint and maps to the nearest advertised tier.
  if (requested === 'medium' && supported.includes('high')) {
    return {
      requested,
      normalized: 'high',
      resolution: 'translated',
      wireValue: 'high',
      reason: 'The provider does not advertise "medium"; the nearest supported tier "high" was sent.',
    };
  }
  if ((requested === 'xhigh' || requested === 'max') && supported.includes('max')) {
    return {
      requested,
      normalized: 'max',
      resolution: requested === 'max' ? 'pass' : 'translated',
      wireValue: 'max',
    };
  }
  return {
    requested,
    normalized: null,
    resolution: 'unsupported',
    reason: `The provider does not advertise "${requested}"; supported values are ${supported.join(', ')}.`,
  };
}

/** Record the resolved values and the effort present in the sealed provider body. */
export function reasoningEffortReceiptFields(
  resolved: { requested: string | null; normalized: string | null },
  sent: string | null,
): {
  requested_reasoning_effort: string | null;
  normalized_reasoning_effort: string | null;
  sent_reasoning_effort: string | null;
  observed_reasoning_effort: null;
} {
  return {
    requested_reasoning_effort: resolved.requested,
    normalized_reasoning_effort: resolved.normalized,
    sent_reasoning_effort: sent,
    observed_reasoning_effort: null,
  };
}
