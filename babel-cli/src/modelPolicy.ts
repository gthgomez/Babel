import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { resolveRuntimeConfigPath, resolveRuntimePaths } from './config/runtimePaths.js';
import { resolveConnectionModelPolicy } from './config/connectionModelPolicy.js';

import {
  evaluateModelBackendPolicy,
  formatEnterprisePolicyDecision,
} from './config/enterprisePolicy.js';

export const MODEL_POLICY_TIERS = [
  'cheap',
  'standard',
  'triage',
  'fallback',
  'escalation',
] as const;
export type ModelPolicyTier = (typeof MODEL_POLICY_TIERS)[number];
export const MODEL_POLICY_STAGES = ['orchestrator', 'planning', 'qa', 'executor'] as const;
export type ModelPolicyStage = (typeof MODEL_POLICY_STAGES)[number];

export const LIVE_DEEPSEEK_BACKEND_KEYS = [
  'deepseek-v4-flash',
  'deepseek-v4-pro',
] as const;

/** Explicit live campaign route for the exact GLM model under test. */
export const LIVE_OPENROUTER_BACKEND_KEY = 'glm-5.3-flash' as const;
export const LIVE_OPENROUTER_MODEL_ID = 'z-ai/glm-5.3-flash' as const;

/** OpenRouter-only DeepSeek control routes. Direct DeepSeek credentials are
 * intentionally not used by live benchmark/canary entrypoints. */
export const LIVE_OPENROUTER_DEEPSEEK_BACKEND_KEYS = [
  'deepseek-v4.1-flash-openrouter',
  'deepseek-v4-pro-openrouter',
  // Keep the retired 0731 snapshot available only when explicitly selected.
  'deepseek-v4-flash-openrouter',
] as const;
export const LIVE_OPENROUTER_DEEPSEEK_MODEL_IDS = [
  'deepseek/deepseek-v4.1-flash-1214',
  'deepseek/deepseek-v4-pro',
  'deepseek/deepseek-v4-flash-0731',
] as const;
export const LIVE_OPENROUTER_API_BASE = 'https://openrouter.ai/api/v1/chat/completions' as const;

/** Map the historical DeepSeek selector to the OpenRouter-only control key. */
export function resolveOpenRouterDeepSeekBackendKey(modelId: string):
  | (typeof LIVE_OPENROUTER_DEEPSEEK_BACKEND_KEYS)[number]
  | null {
  switch (modelId.trim()) {
    case 'deepseek':
    case 'deepseek/deepseek-v4.1-flash-1214':
    case 'deepseek-v4.1-flash-openrouter':
      return 'deepseek-v4.1-flash-openrouter';
    case 'deepseek-v4-pro':
    case 'deepseek/deepseek-v4-pro':
    case 'deepseek-v4-pro-openrouter':
      return 'deepseek-v4-pro-openrouter';
    case 'deepseek-v4-flash-openrouter':
    case 'deepseek/deepseek-v4-flash-0731':
      return 'deepseek-v4-flash-openrouter';
    case 'deepseek-v4-flash':
    case 'deepseek/deepseek-v4-flash':
      return 'deepseek-v4-flash-openrouter';
    default:
      return null;
  }
}

export function resolveOpenRouterDeepSeekModelId(modelId: string): string | null {
  const backendKey = resolveOpenRouterDeepSeekBackendKey(modelId);
  if (!backendKey) return null;
  switch (backendKey) {
    case 'deepseek-v4-pro-openrouter':
      return LIVE_OPENROUTER_DEEPSEEK_MODEL_IDS[1];
    case 'deepseek-v4-flash-openrouter':
      return LIVE_OPENROUTER_DEEPSEEK_MODEL_IDS[2];
    case 'deepseek-v4.1-flash-openrouter':
      return LIVE_OPENROUTER_DEEPSEEK_MODEL_IDS[0];
  }
}

/**
 * Build the child-process environment for a live DeepSeek control. The
 * returned environment deliberately removes direct-provider credentials and
 * switches auxiliary compaction/critic calls to the same OpenRouter model.
 */
export function buildOpenRouterDeepSeekLiveEnv(
  base: NodeJS.ProcessEnv = process.env,
  model: string = LIVE_OPENROUTER_DEEPSEEK_MODEL_IDS[0],
): NodeJS.ProcessEnv {
  const routedModel = resolveOpenRouterDeepSeekModelId(model);
  if (!routedModel) {
    throw new Error(
      `[LIVE_MODEL_POLICY] OpenRouter DeepSeek live environment requires an approved selector; received "${model}".`,
    );
  }
  const env: NodeJS.ProcessEnv = {
    ...base,
    BABEL_LITE_OFFLINE: '0',
    BABEL_COMPACTION_MODEL: routedModel,
    BABEL_COMPACTION_API_BASE: LIVE_OPENROUTER_API_BASE,
    BABEL_DIFF_CRITIC_MODEL: routedModel,
  };
  if (env['OPENROUTER_API_KEY']) {
    env['BABEL_COMPACTION_API_KEY'] = env['OPENROUTER_API_KEY'];
  }
  delete env['DEEPSEEK_API_KEY'];
  delete env['BABEL_BENCHMARK_DEEPSEEK_ONLY'];
  return env;
}

export type LiveDeepSeekBackendKey = (typeof LIVE_DEEPSEEK_BACKEND_KEYS)[number];

export function isDeepSeekLiveModelId(modelId: string): boolean {
  return (LIVE_DEEPSEEK_BACKEND_KEYS as readonly string[]).includes(modelId.trim());
}

export function isOpenRouterDeepSeekLiveModelId(modelId: string): boolean {
  return resolveOpenRouterDeepSeekBackendKey(modelId) !== null;
}

/** Retired explicit snapshots keep exact attribution without rejoining live defaults. */
export function isPinnedOpenRouterDeepSeekModelId(modelId: string): boolean {
  const normalized = modelId.trim();
  return (LIVE_OPENROUTER_DEEPSEEK_MODEL_IDS as readonly string[]).includes(normalized) ||
    normalized === 'deepseek/deepseek-v4.1-flash-1017';
}

export function assertDeepSeekLiveModelId(modelId: string, context = 'live run'): void {
  if (isDeepSeekLiveModelId(modelId) || isOpenRouterDeepSeekLiveModelId(modelId)) return;
  throw new Error(
    `[LIVE_MODEL_POLICY] ${context} requires an approved DeepSeek v4 Flash/Pro route; ` +
      `received "${modelId}".`,
  );
}

export function isLiveModelId(modelId: string): boolean {
  const normalized = modelId.trim();
  return (
    isDeepSeekLiveModelId(normalized) ||
    isOpenRouterDeepSeekLiveModelId(normalized) ||
    (LIVE_OPENROUTER_DEEPSEEK_BACKEND_KEYS as readonly string[]).includes(normalized) ||
    normalized === LIVE_OPENROUTER_BACKEND_KEY ||
    normalized === LIVE_OPENROUTER_MODEL_ID
  );
}

export function assertLiveModelId(modelId: string, context = 'live run'): void {
  if (isLiveModelId(modelId)) return;
  throw new Error(
    `[LIVE_MODEL_POLICY] ${context} received an unapproved live model "${modelId}"; ` +
      `supported exact live ids are ${[
        ...LIVE_DEEPSEEK_BACKEND_KEYS,
        ...LIVE_OPENROUTER_DEEPSEEK_BACKEND_KEYS,
        ...LIVE_OPENROUTER_DEEPSEEK_MODEL_IDS,
        LIVE_OPENROUTER_BACKEND_KEY,
        LIVE_OPENROUTER_MODEL_ID,
      ].join(', ')}.`,
  );
}

export interface ModelPolicyModelEntry {
  provider: string;
  model_id: string;
  /** Public release label; never replaces the provider's wire model ID. */
  display_name?: string;
  tier: ModelPolicyTier;
  context_window?: number;
  max_output_tokens?: number;
  estimated_cost_per_1m_input?: number;
  estimated_cost_per_1m_output?: number;
  source_url?: string;
  verified_at?: string;
  expires_at?: string;
  expensive?: boolean;
  enabled?: boolean;
  experimental?: boolean;
  selection_reason?: string;
  notes?: string[];
  /** Model's native context window in tokens (e.g. 1000000 for DeepSeek v4). */
  context_limit?: number;
  /** Whether the model supports native function calling via tools/tool_choice API. */
  native_tool_use?: boolean;
  /** Discovered capability is unknown; do not infer native-tool admission. */
  native_tool_use_unverified?: boolean;
  /** Capability tags for routing decisions (e.g. coding, reasoning, fast). */
  capabilities?: string[];
}

export interface ModelPolicyTierSelection {
  selection_reason?: string;
}

export interface ModelPolicyExperimentEntry {
  backend_key: string;
  status?: string;
  selection_reason?: string;
  gates?: string[];
}

export interface ModelPolicyVendorAliasEntry {
  maps_to: string;
  notes?: string;
}

export interface ModelPolicyStageRouteEntry {
  primary_backend_key: string;
  ordered_backend_keys: string[];
  selection_reason?: string;
  notes?: string[];
}

export interface ResolvedModelPolicyEntry {
  /** Retain exact attribution when a connection normalizes a configured route. */
  requireExactModelId?: boolean;
  backendKey: string;
  provider: string;
  providerModelId: string;
  tier: ModelPolicyTier;
  contextWindow?: number;
  maxOutputTokens?: number;
  expensive: boolean;
  enabled: boolean;
  experimental: boolean;
  selectionReason?: string;
  notes?: string[];
  estimatedCostPer1MInput?: number;
  estimatedCostPer1MOutput?: number;
  sourceUrl?: string;
  verifiedAt?: string;
  expiresAt?: string;
  contextLimit?: number;
  nativeToolUse?: boolean;
  nativeToolUseUnverified?: boolean;
  capabilities?: string[];
}

export type CapabilityProvenance = 'policy' | 'provider' | 'provider_default' | 'unknown';

export interface NormalizedModelCapabilities {
  backendKey: string;
  provider: string;
  modelId: string;
  contextWindow?: number;
  contextWindowSource: CapabilityProvenance;
  maxOutputTokens?: number;
  maxOutputTokensSource: CapabilityProvenance;
  nativeToolUse?: boolean;
  nativeToolUseSource: CapabilityProvenance;
  capabilities: string[];
  estimatedCostPer1MInput?: number;
  estimatedCostPer1MOutput?: number;
}

export interface ModelMetadataFreshnessResult {
  status: 'pass' | 'fail';
  checkedAt: string;
  issues: string[];
}

export interface ResolvedModelPolicyExperiment {
  name: string;
  backendKey: string;
  status?: string;
  selectionReason?: string;
  gates?: string[];
}

export interface ResolvedModelPolicyStageRoute {
  stage: ModelPolicyStage;
  primaryBackendKey: string;
  primaryProvider: string;
  primaryProviderModelId: string;
  orderedBackends: ResolvedModelPolicyEntry[];
  selectionReason?: string;
  notes?: string[];
}

export interface ResolvedModelPolicy {
  /** Retain exact attribution when a connection normalizes a configured route. */
  requireExactModelId?: boolean;
  /** Explicit requested output budget; model capacity alone never selects it. */
  requestedOutputTokens?: number;
  /** Trusted user connection metadata; never contains a credential value. */
  connectionId?: string;
  authentication?: 'api-key' | 'none';
  apiKeyEnvVar?: string;
  baseUrl?: string;
  policyPath: string;
  family: string;
  /** Exact model or family the caller requested, before alias resolution. */
  requestedModelId?: string;
  /** Set when a vendor compatibility alias changed the transport identity. */
  aliasResolvedFrom?: string;
  aliasResolvedTo?: string;
  aliasNotice?: string;
  selectedTier: ModelPolicyTier;
  requestedStage?: ModelPolicyStage;
  tierSelectionReason?: string;
  resolvedBackendKey: string;
  provider: string;
  providerModelId: string;
  expensive: boolean;
  enabled: boolean;
  experimental: boolean;
  selectionReason?: string;
  notes?: string[];
  blockedWithoutExplicitOptIn: boolean;
  estimatedCostPer1MInput?: number;
  estimatedCostPer1MOutput?: number;
  approximateCostPerRunUsd?: number;
  approximateInputTokens: number;
  approximateOutputTokens: number;
  warnings: string[];
  waterfall: ResolvedModelPolicyEntry[];
  stagePolicies: ResolvedModelPolicyStageRoute[];
  experimentRecommendation?: ResolvedModelPolicyExperiment | null;
  contextWindow?: number;
  maxOutputTokens?: number;
  contextLimit?: number;
  nativeToolUse?: boolean;
  nativeToolUseUnverified?: boolean;
  capabilities?: string[];
}

/** OpenRouter attribution follows the policy selection, not just the wire ID. */
export function isExactOpenRouterRoute(
  route: ResolvedModelPolicy | Pick<ResolvedModelPolicyEntry, 'provider' | 'providerModelId' | 'backendKey' | 'requireExactModelId'> | undefined,
): boolean {
  if (route?.provider !== 'openrouter') return false;
  const key = 'resolvedBackendKey' in route ? route.resolvedBackendKey : route.backendKey;
  return route.requireExactModelId === true || route.providerModelId === LIVE_OPENROUTER_MODEL_ID ||
    isPinnedOpenRouterDeepSeekModelId(route.providerModelId) ||
    key?.startsWith('openrouter/') === true;
}

export function isDeepSeekLiveBackend(
  entry: Pick<ResolvedModelPolicyEntry, 'backendKey' | 'provider' | 'providerModelId'>,
): boolean {
  return (
    entry.provider === 'deepseek' &&
    ((LIVE_DEEPSEEK_BACKEND_KEYS as readonly string[]).includes(entry.backendKey) ||
      entry.backendKey === 'deepseek') &&
    (LIVE_DEEPSEEK_BACKEND_KEYS as readonly string[]).includes(entry.providerModelId)
  );
}

export function isOpenRouterDeepSeekLiveBackend(
  entry: Pick<ResolvedModelPolicyEntry, 'backendKey' | 'provider' | 'providerModelId'>,
): boolean {
  return (
    entry.provider === 'openrouter' &&
    ((entry.backendKey === 'openrouter/deepseek-v4.1-flash-exact' &&
      entry.providerModelId === LIVE_OPENROUTER_DEEPSEEK_MODEL_IDS[0]) ||
    (
      (LIVE_OPENROUTER_DEEPSEEK_BACKEND_KEYS as readonly string[]).includes(entry.backendKey) ||
      (LIVE_DEEPSEEK_BACKEND_KEYS as readonly string[]).includes(entry.backendKey) ||
      entry.backendKey === 'deepseek'
    ) &&
    (LIVE_OPENROUTER_DEEPSEEK_MODEL_IDS as readonly string[]).includes(entry.providerModelId))
  );
}

export function isLiveModelBackend(
  entry: Pick<ResolvedModelPolicyEntry, 'backendKey' | 'provider' | 'providerModelId'>,
): boolean {
  if (isDeepSeekLiveBackend(entry)) return true;
  if (isOpenRouterDeepSeekLiveBackend(entry)) return true;
  return (
    entry.provider === 'openrouter' &&
    entry.backendKey === LIVE_OPENROUTER_BACKEND_KEY &&
    entry.providerModelId === LIVE_OPENROUTER_MODEL_ID
  );
}

export function assertLiveModelBackend(
  entry: Pick<ResolvedModelPolicyEntry, 'backendKey' | 'provider' | 'providerModelId'>,
  context = 'live run',
): void {
  if (isLiveModelBackend(entry)) return;
  throw new Error(
    `[LIVE_MODEL_POLICY] ${context} received an unapproved live backend ` +
      `"${entry.backendKey}" resolving to ${entry.provider}/${entry.providerModelId}.`,
  );
}

export function assertDeepSeekLiveBackend(
  entry: Pick<ResolvedModelPolicyEntry, 'backendKey' | 'provider' | 'providerModelId'>,
  context = 'live run',
): void {
  if (isDeepSeekLiveBackend(entry) || isOpenRouterDeepSeekLiveBackend(entry)) return;
  throw new Error(
    `[LIVE_MODEL_POLICY] ${context} requires DeepSeek v4 Flash or v4 Pro; ` +
      `backend "${entry.backendKey}" resolves to ${entry.provider}/${entry.providerModelId}.`,
  );
}

interface ModelPolicyConfig {
  version?: number;
  default_tier?: string;
  require_explicit_opt_in_for_expensive?: boolean;
  show_preflight_cost_estimate?: boolean;
  hard_fail_on_unknown_model?: boolean;
  cost_estimation?: {
    default_input_tokens?: number;
    default_output_tokens?: number;
  };
  selection_policy?: Partial<Record<ModelPolicyTier, ModelPolicyTierSelection>>;
  family_defaults?: Record<string, Partial<Record<ModelPolicyTier, string>>>;
  experiments?: Record<string, ModelPolicyExperimentEntry>;
  vendor_aliases?: Record<string, ModelPolicyVendorAliasEntry>;
  models?: Record<string, ModelPolicyModelEntry>;
  stages?: Partial<Record<ModelPolicyStage, ModelPolicyStageRouteEntry>>;
  policy?: {
    vendor_mode?: boolean;
    blocked_without_explicit_opt_in?: string[];
    allowed_default_tiers?: string[];
    max_estimated_cost_per_run_usd?: number;
    warn_if_estimated_cost_per_run_usd_at_least?: number;
  };
}

function isKnownTier(value: string): value is ModelPolicyTier {
  return (MODEL_POLICY_TIERS as readonly string[]).includes(value);
}

function isKnownStage(value: string): value is ModelPolicyStage {
  return (MODEL_POLICY_STAGES as readonly string[]).includes(value);
}

function normalizeTier(value: string | undefined, fallback: ModelPolicyTier): ModelPolicyTier {
  if (!value) return fallback;
  const normalized = value.trim().toLowerCase();
  if (!isKnownTier(normalized)) {
    throw new Error(
      `Invalid model tier "${value}". Valid values: ${MODEL_POLICY_TIERS.join(', ')}`,
    );
  }
  return normalized;
}

function normalizeStage(value: string | undefined): ModelPolicyStage | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase();
  if (!isKnownStage(normalized)) {
    throw new Error(
      `Invalid model stage "${value}". Valid values: ${MODEL_POLICY_STAGES.join(', ')}`,
    );
  }
  return normalized;
}

function resolveFamilyDefaults(
  familyDefaults: ModelPolicyConfig['family_defaults'],
  family: string,
): Partial<Record<ModelPolicyTier, string>> | undefined {
  if (!familyDefaults) {
    return undefined;
  }

  const directMatch = familyDefaults[family];
  if (directMatch) {
    return directMatch;
  }

  const normalizedFamily = family.trim().toLowerCase();
  const lowerMatch = familyDefaults[normalizedFamily];
  if (lowerMatch) {
    return lowerMatch;
  }

  return Object.entries(familyDefaults).find(
    ([key]) => key.toLowerCase() === normalizedFamily,
  )?.[1];
}

function getVendorAlias(
  aliases: ModelPolicyConfig['vendor_aliases'],
  key: string,
): ModelPolicyVendorAliasEntry | undefined {
  if (!aliases) {
    return undefined;
  }
  const directMatch = aliases[key];
  if (directMatch) {
    return directMatch;
  }
  const normalizedKey = key.trim().toLowerCase();
  return (
    aliases[normalizedKey] ??
    Object.entries(aliases).find(([aliasKey]) => aliasKey.toLowerCase() === normalizedKey)?.[1]
  );
}

function resolveVendorAliasKey(config: ModelPolicyConfig, key: string): string {
  let current = key.trim().toLowerCase();
  const seen = new Set<string>();
  for (let depth = 0; depth < 5; depth += 1) {
    const alias = getVendorAlias(config.vendor_aliases, current);
    const next = alias?.maps_to?.trim().toLowerCase();
    if (!next || seen.has(next)) {
      return current;
    }
    seen.add(current);
    current = next;
  }
  return current;
}

export function getPolicyPath(babelRoot = resolveRuntimePaths().resourceRoot): string {
  const explicit = process.env['BABEL_MODEL_POLICY_PATH']?.trim();
  return explicit && explicit.length > 0
    ? resolve(explicit)
    : resolveRuntimePaths().isInstalled &&
      (babelRoot === resolveRuntimePaths().resourceRoot || babelRoot === process.env['BABEL_ROOT'])
      ? resolveRuntimeConfigPath('model-policy.json')
      : join(babelRoot, 'config', 'model-policy.json');
}

export function loadModelPolicyConfig(babelRoot = resolveRuntimePaths().resourceRoot): {
  path: string;
  config: ModelPolicyConfig;
} {
  const policyPath = getPolicyPath(babelRoot);
  if (!existsSync(policyPath)) {
    throw new Error(`Model policy config not found at ${policyPath}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(policyPath, 'utf-8'));
  } catch (error: unknown) {
    throw new Error(
      `Failed to parse model policy config at ${policyPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Model policy config at ${policyPath} must be a JSON object.`);
  }

  return { path: policyPath, config: parsed as ModelPolicyConfig };
}

/** Return the optional model catalog, rejecting malformed containers consistently. */
export function readModelPolicyModels(config: { models?: unknown }): Record<string, ModelPolicyModelEntry> {
  const models = config.models;
  if (models === undefined) return {};
  if (models === null || typeof models !== 'object' || Array.isArray(models)) {
    throw new Error('Model policy config field "models" must be an object.');
  }
  return models as Record<string, ModelPolicyModelEntry>;
}

/** Resolve a backend key from either its configured key or exact model id. */
/**
 * Resolve a bare provider model ID to exactly one backend key. Multiple
 * provider catalogs can expose the same upstream ID; picking the first would
 * silently bind an explicit model to a different provider and credential.
 */
export function resolveBareModelIdBackendKey(
  configuredModels: Record<string, ModelPolicyModelEntry>,
  modelId: string,
): string | undefined {
  const normalized = modelId.trim().toLowerCase();
  const matches = Object.entries(configuredModels).filter(
    ([, entry]) => entry.model_id.trim().toLowerCase() === normalized,
  );
  if (matches.length === 0) return undefined;
  if (matches.length === 1) return matches[0]![0];
  const openrouter = matches.filter(([, entry]) => entry.provider === 'openrouter');
  // A retained compatibility key can share the current snapshot with its
  // provider-qualified exact route. Prefer that explicit contract, while
  // retaining ambiguity failures when no unique exact route exists.
  const exactOpenRouter = openrouter.filter(([key]) => key.startsWith('openrouter/'));
  if (normalized.includes('/') && exactOpenRouter.length === 1) return exactOpenRouter[0]![0];
  if (normalized.includes('/') && openrouter.length === 1) return openrouter[0]![0];
  throw new Error(
    `AMBIGUOUS_MODEL: "${modelId}" is exposed by multiple providers (${matches
      .map(([key, entry]) => `${entry.provider}:${key}`)
      .join(', ')}). Select a provider-qualified backend key instead.`,
  );
}

export function resolveModelPolicyBackendKey(
  modelOrBackendKey: string,
  babelRoot?: string,
): string | undefined {
  if (modelOrBackendKey.startsWith('connection/')) return modelOrBackendKey;
  const models = readModelPolicyModels(loadModelPolicyConfig(babelRoot).config);
  const normalized = modelOrBackendKey.trim().toLowerCase();
  if (Object.hasOwn(models, normalized)) return normalized;
  return resolveBareModelIdBackendKey(models, normalized);
}

function getCostEstimationDefaults(config: ModelPolicyConfig): {
  inputTokens: number;
  outputTokens: number;
} {
  const inputTokens = config.cost_estimation?.default_input_tokens;
  const outputTokens = config.cost_estimation?.default_output_tokens;

  return {
    inputTokens:
      typeof inputTokens === 'number' && Number.isFinite(inputTokens) && inputTokens > 0
        ? inputTokens
        : 3000,
    outputTokens:
      typeof outputTokens === 'number' && Number.isFinite(outputTokens) && outputTokens > 0
        ? outputTokens
        : 1000,
  };
}

function getResolvedEntry(
  config: ModelPolicyConfig,
  backendKey: string,
  hardFail: boolean,
): ResolvedModelPolicyEntry | null {
  const entry = config.models?.[backendKey];
  if (!entry) {
    if (hardFail) {
      throw new Error(`Model policy backend "${backendKey}" is not defined in models.`);
    }
    return null;
  }

  return {
    backendKey,
    provider: entry.provider,
    providerModelId: entry.model_id,
    tier: entry.tier,
    ...(entry.context_window !== undefined
      ? { contextWindow: entry.context_window }
      : entry.context_limit !== undefined
        ? { contextWindow: entry.context_limit }
        : {}),
    ...(entry.max_output_tokens !== undefined ? { maxOutputTokens: entry.max_output_tokens } : {}),
    expensive: entry.expensive === true,
    enabled: entry.enabled !== false,
    experimental: entry.experimental === true,
    ...(entry.selection_reason !== undefined ? { selectionReason: entry.selection_reason } : {}),
    ...(Array.isArray(entry.notes) ? { notes: [...entry.notes] } : {}),
    ...(entry.estimated_cost_per_1m_input !== undefined
      ? { estimatedCostPer1MInput: entry.estimated_cost_per_1m_input }
      : {}),
    ...(entry.estimated_cost_per_1m_output !== undefined
      ? { estimatedCostPer1MOutput: entry.estimated_cost_per_1m_output }
      : {}),
    ...(entry.source_url !== undefined ? { sourceUrl: entry.source_url } : {}),
    ...(entry.verified_at !== undefined ? { verifiedAt: entry.verified_at } : {}),
    ...(entry.expires_at !== undefined ? { expiresAt: entry.expires_at } : {}),
    ...(entry.context_limit !== undefined ? { contextLimit: entry.context_limit } : {}),
    ...(entry.native_tool_use !== undefined && entry.native_tool_use_unverified !== true ? { nativeToolUse: entry.native_tool_use } : {}),
    ...(entry.native_tool_use_unverified === true ? { nativeToolUseUnverified: true } : {}),
    ...(Array.isArray(entry.capabilities) ? { capabilities: [...entry.capabilities] } : {}),
  };
}

function mapLiveDeepSeekEntry(
  config: ModelPolicyConfig,
  entry: ResolvedModelPolicyEntry,
  hardFail: boolean,
): ResolvedModelPolicyEntry {
  if (!isDeepSeekLiveBackend(entry)) return entry;
  const openRouterKey = resolveOpenRouterDeepSeekBackendKey(entry.backendKey);
  if (!openRouterKey || !config.models?.[openRouterKey]) return entry;
  return getResolvedEntry(config, openRouterKey, hardFail) ?? entry;
}

function parseDateOnly(value: string | undefined): number | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return null;
  }
  const time = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(time) ? time : null;
}

export function validateModelPolicyMetadataFreshness(options?: {
  babelRoot?: string;
  now?: Date;
}): ModelMetadataFreshnessResult {
  const { config } = loadModelPolicyConfig(options?.babelRoot);
  const now = options?.now ?? new Date();
  const nowStart = Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`);
  const issues: string[] = [];

  for (const [backendKey, entry] of Object.entries(config.models ?? {})) {
    const hasCostMetadata =
      entry.estimated_cost_per_1m_input !== undefined ||
      entry.estimated_cost_per_1m_output !== undefined ||
      Array.isArray((entry as { capabilities?: unknown }).capabilities);

    if (!hasCostMetadata) {
      continue;
    }

    if (!entry.source_url || !/^https?:\/\//.test(entry.source_url)) {
      issues.push(`${backendKey}: source_url is required for pricing/capability metadata.`);
    }

    const verifiedAt = parseDateOnly(entry.verified_at);
    if (verifiedAt === null) {
      issues.push(`${backendKey}: verified_at must be a YYYY-MM-DD date.`);
    } else if (verifiedAt > nowStart) {
      issues.push(`${backendKey}: verified_at ${entry.verified_at} is in the future.`);
    }

    const expiresAt = parseDateOnly(entry.expires_at);
    if (expiresAt === null) {
      issues.push(`${backendKey}: expires_at must be a YYYY-MM-DD date.`);
    } else if (expiresAt < nowStart) {
      issues.push(`${backendKey}: expires_at ${entry.expires_at} is expired.`);
    }
  }

  return {
    status: issues.length === 0 ? 'pass' : 'fail',
    checkedAt: now.toISOString(),
    issues,
  };
}

function assertEnterpriseModelAllowed(
  entry: ResolvedModelPolicyEntry,
  explicitOptIn = false,
): void {
  const decision = evaluateModelBackendPolicy(
    {
      backendKey: entry.backendKey,
      provider: entry.provider,
      providerModelId: entry.providerModelId,
    },
    { explicitOptIn },
  );
  if (!decision.allowed) {
    throw new Error(`[ENTERPRISE_POLICY] ${formatEnterprisePolicyDecision(decision)}`);
  }
}

function isEnterpriseModelAllowed(entry: ResolvedModelPolicyEntry, explicitOptIn = false): boolean {
  return evaluateModelBackendPolicy(
    {
      backendKey: entry.backendKey,
      provider: entry.provider,
      providerModelId: entry.providerModelId,
    },
    { explicitOptIn },
  ).allowed;
}

function getExperimentRecommendation(
  config: ModelPolicyConfig,
  selectedTier: ModelPolicyTier,
): ResolvedModelPolicyExperiment | null {
  if (selectedTier !== 'standard') {
    return null;
  }

  const standardAlt = config.experiments?.['standard_alt'];
  if (!standardAlt) {
    return null;
  }

  return {
    name: 'standard_alt',
    backendKey: standardAlt.backend_key,
    ...(standardAlt.status !== undefined ? { status: standardAlt.status } : {}),
    ...(standardAlt.selection_reason !== undefined
      ? { selectionReason: standardAlt.selection_reason }
      : {}),
    ...(Array.isArray(standardAlt.gates) ? { gates: [...standardAlt.gates] } : {}),
  };
}

function resolveStagePolicies(
  config: ModelPolicyConfig,
  hardFail: boolean,
  liveOnly = false,
): ResolvedModelPolicyStageRoute[] {
  const stagePolicies: ResolvedModelPolicyStageRoute[] = [];

  for (const stage of MODEL_POLICY_STAGES) {
    const stageConfig = config.stages?.[stage];
    if (!stageConfig) continue;

    const primaryEntryRaw = getResolvedEntry(config, stageConfig.primary_backend_key, hardFail);
    if (!primaryEntryRaw) {
      throw new Error(
        `Unable to resolve primary stage backend "${stageConfig.primary_backend_key}" for stage "${stage}".`,
      );
    }
    const primaryEntry = liveOnly
      ? mapLiveDeepSeekEntry(config, primaryEntryRaw, hardFail)
      : primaryEntryRaw;

    const orderedBackends: ResolvedModelPolicyEntry[] = [];
    const seenBackendKeys = new Set<string>();
    for (const backendKey of stageConfig.ordered_backend_keys ?? []) {
      if (seenBackendKeys.has(backendKey)) continue;
      const resolvedEntryRaw = getResolvedEntry(config, backendKey, hardFail);
      const resolvedEntry = resolvedEntryRaw && liveOnly
        ? mapLiveDeepSeekEntry(config, resolvedEntryRaw, hardFail)
        : resolvedEntryRaw;
      if (!resolvedEntry || !resolvedEntry.enabled) continue;
      orderedBackends.push(resolvedEntry);
      seenBackendKeys.add(resolvedEntry.backendKey);
    }

    if (primaryEntry.enabled && !seenBackendKeys.has(primaryEntry.backendKey)) {
      orderedBackends.unshift(primaryEntry);
    }

    const enterpriseAllowedBackends = orderedBackends.filter((entry) =>
      isEnterpriseModelAllowed(entry),
    );
    const allowedBackends = liveOnly
      ? enterpriseAllowedBackends.filter(
          (entry) => isDeepSeekLiveBackend(entry) || isOpenRouterDeepSeekLiveBackend(entry),
        )
      : enterpriseAllowedBackends;
    if (allowedBackends.length === 0) {
      if (liveOnly) {
        throw new Error(
          `[LIVE_MODEL_POLICY] No DeepSeek backend remains for live stage "${stage}".`,
        );
      }
      throw new Error(
        `[ENTERPRISE_POLICY] No enterprise-allowed model backends remain for stage "${stage}".`,
      );
    }
    stagePolicies.push({
      stage,
      primaryBackendKey: allowedBackends[0]!.backendKey,
      primaryProvider: allowedBackends[0]!.provider,
      primaryProviderModelId: allowedBackends[0]!.providerModelId,
      orderedBackends: allowedBackends,
      ...(stageConfig.selection_reason !== undefined
        ? { selectionReason: stageConfig.selection_reason }
        : {}),
      ...(Array.isArray(stageConfig.notes) ? { notes: [...stageConfig.notes] } : {}),
    });
  }

  return stagePolicies;
}

export function resolveStagePolicyRoutes(options?: {
  babelRoot?: string;
  liveOnly?: boolean;
}): ResolvedModelPolicyStageRoute[] {
  const { config } = loadModelPolicyConfig(options?.babelRoot);
  const hardFail = config.hard_fail_on_unknown_model !== false;
  return resolveStagePolicies(config, hardFail, options?.liveOnly === true);
}

/** Read the allowed model entries and the path of the policy that supplied them. */
export function getAvailableModelCatalog(options?: {
  babelRoot?: string;
}): { path: string; models: { key: string; entry: ModelPolicyModelEntry }[] } {
  const { path, config } = loadModelPolicyConfig(options?.babelRoot);
  const models = Object.entries(config.models ?? {})
    .map(([key, entry]) => ({ key, entry }))
    .filter(
      ({ key, entry }) =>
        evaluateModelBackendPolicy({
          backendKey: key,
          provider: entry.provider,
          providerModelId: entry.model_id,
        }).allowed,
    );
  return { path, models };
}

export function getAvailableModels(options?: {
  babelRoot?: string;
}): { key: string; entry: ModelPolicyModelEntry }[] {
  return getAvailableModelCatalog(options).models;
}

export function resolveModelByKey(options: {
  key: string;
  allowExpensive?: boolean;
  babelRoot?: string;
  liveOnly?: boolean;
  /** Bind every pipeline phase to this explicit selection instead of stage defaults. */
  bindStagesToSelectedModel?: boolean;
}): ResolvedModelPolicy {
  if (options.key.startsWith('connection/')) {
    const connection = resolveConnectionModelPolicy(options.key, {
      models: readModelPolicyModels(loadModelPolicyConfig(options.babelRoot).config),
    });
    if (!connection) throw new Error('Selected connection is unavailable. Use babel-harness setup.');
    return connection;
  }
  const { path: policyPath, config } = loadModelPolicyConfig(options.babelRoot);
  const hardFail = config.hard_fail_on_unknown_model !== false;

  const requestedKey = options.key.trim();
  const normalizedRequestedKey = requestedKey.toLowerCase();
  const requestedEntry = config.models?.[requestedKey] ?? config.models?.[normalizedRequestedKey];
  const explicitDirectDeepSeek = requestedEntry?.provider === 'deepseek' && requestedEntry.model_id === normalizedRequestedKey;
  const liveMappedKey = options.liveOnly === true && !explicitDirectDeepSeek
    ? resolveOpenRouterDeepSeekBackendKey(normalizedRequestedKey)
    : null;
  const candidateKey = liveMappedKey && config.models?.[liveMappedKey]
    ? liveMappedKey
    : config.models?.[requestedKey] ? requestedKey : normalizedRequestedKey;
  const modelKey = config.models?.[candidateKey]
    ? candidateKey
    : resolveVendorAliasKey(config, candidateKey);

  const resolvedBackend = getResolvedEntry(config, modelKey, hardFail);
  if (!resolvedBackend) {
    throw new Error(`Model policy backend "${modelKey}" is not defined.`);
  }

  if (!resolvedBackend.enabled) {
    throw new Error(`Model policy backend "${modelKey}" is disabled.`);
  }
  if (options.liveOnly === true) {
    assertLiveModelBackend(resolvedBackend);
  }
  assertEnterpriseModelAllowed(resolvedBackend, options.allowExpensive === true);

  const allowExpensive = options.allowExpensive === true;
  const blockedWithoutOptIn = new Set(config.policy?.blocked_without_explicit_opt_in ?? []);
  const blockedByPolicy = blockedWithoutOptIn.has(modelKey);
  const expensiveRequiresOptIn =
    config.require_explicit_opt_in_for_expensive !== false &&
    (resolvedBackend.expensive || blockedByPolicy);

  if (expensiveRequiresOptIn && !allowExpensive) {
    throw new Error(
      `Model policy backend "${modelKey}" is expensive or blocked by policy. Re-run with --allow-expensive to opt in explicitly.`,
    );
  }

  const { inputTokens, outputTokens } = getCostEstimationDefaults(config);
  const approximateCostPerRunUsd =
    (resolvedBackend.estimatedCostPer1MInput ?? 0) * (inputTokens / 1_000_000) +
    (resolvedBackend.estimatedCostPer1MOutput ?? 0) * (outputTokens / 1_000_000);

  const warnings: string[] = [];
  const warnThreshold = config.policy?.warn_if_estimated_cost_per_run_usd_at_least;
  if (typeof warnThreshold === 'number' && approximateCostPerRunUsd >= warnThreshold) {
    warnings.push(
      `Approximate per-run cost $${approximateCostPerRunUsd.toFixed(4)} meets or exceeds warning threshold $${warnThreshold.toFixed(2)}.`,
    );
  }
  const aliasApplied = modelKey !== candidateKey && getVendorAlias(config.vendor_aliases, candidateKey) !== undefined;
  if (aliasApplied) {
    warnings.push(
      `Requested model "${requestedKey}" is a compatibility alias: it resolves to ` +
        `${resolvedBackend.provider}/${resolvedBackend.providerModelId}, not a ${requestedKey} provider model.`,
    );
  }

  const stagePolicies =
    options.bindStagesToSelectedModel === true || modelKey === LIVE_OPENROUTER_BACKEND_KEY
      ? MODEL_POLICY_STAGES.map((stage) => ({
          stage,
          primaryBackendKey: resolvedBackend.backendKey,
          primaryProvider: resolvedBackend.provider,
          primaryProviderModelId: resolvedBackend.providerModelId,
          orderedBackends: [resolvedBackend],
          selectionReason: 'Explicit model selection is locked across all phases.',
        }))
      : resolveStagePolicies(config, hardFail, options.liveOnly === true);

  return {
    policyPath,
    family: modelKey, // using key as family for legacy compatibility
    requestedModelId: requestedKey,
    ...(aliasApplied ? {
      aliasResolvedFrom: requestedKey,
      aliasResolvedTo: `${resolvedBackend.provider}/${resolvedBackend.providerModelId}`,
      aliasNotice: warnings[warnings.length - 1],
    } : {}),
    selectedTier: resolvedBackend.tier,
    resolvedBackendKey: modelKey,
    provider: resolvedBackend.provider,
    providerModelId: resolvedBackend.providerModelId,
    expensive: resolvedBackend.expensive,
    enabled: resolvedBackend.enabled,
    experimental: resolvedBackend.experimental,
    ...(resolvedBackend.selectionReason !== undefined
      ? { selectionReason: resolvedBackend.selectionReason }
      : {}),
    ...(resolvedBackend.notes !== undefined ? { notes: resolvedBackend.notes } : {}),
    blockedWithoutExplicitOptIn: blockedByPolicy,
    ...(resolvedBackend.estimatedCostPer1MInput !== undefined
      ? { estimatedCostPer1MInput: resolvedBackend.estimatedCostPer1MInput }
      : {}),
    ...(resolvedBackend.estimatedCostPer1MOutput !== undefined
      ? { estimatedCostPer1MOutput: resolvedBackend.estimatedCostPer1MOutput }
      : {}),
    approximateCostPerRunUsd,
    approximateInputTokens: inputTokens,
    approximateOutputTokens: outputTokens,
    warnings,
    waterfall: [resolvedBackend], // single-model selection has no waterfall other than itself
    stagePolicies,
    experimentRecommendation: null,
    ...(resolvedBackend.contextWindow !== undefined
      ? { contextWindow: resolvedBackend.contextWindow }
      : {}),
    ...(resolvedBackend.maxOutputTokens !== undefined
      ? { maxOutputTokens: resolvedBackend.maxOutputTokens }
      : {}),
    ...(resolvedBackend.contextLimit !== undefined
      ? { contextLimit: resolvedBackend.contextLimit }
      : {}),
    ...(resolvedBackend.nativeToolUse !== undefined
      ? { nativeToolUse: resolvedBackend.nativeToolUse }
      : {}),
    ...(resolvedBackend.nativeToolUseUnverified ? { nativeToolUseUnverified: true } : {}),
    ...(resolvedBackend.capabilities !== undefined
      ? { capabilities: resolvedBackend.capabilities }
      : {}),
  };
}

/** Vendor family names that do not imply their vendor transport in this policy. */
const FAMILY_VENDOR_HINTS: Readonly<Record<string, string>> = {
  claude: 'anthropic',
  anthropic: 'anthropic',
  gemini: 'gemini',
  codex: 'openai',
  openai: 'openai',
  deepseek: 'deepseek',
  ollama: 'ollama',
}

/**
 * Disclose a family alias that routes to a different vendor's model.
 * Gateways (OpenRouter/Command Code/OpenCode) legitimately serve a vendor's
 * exact model ID; only a different upstream model identity is a compatibility
 * substitution worth warning about.
 */
function familyTransportMismatchNotice(family: string, provider: string, modelId: string): string | null {
  const hinted = FAMILY_VENDOR_HINTS[family.trim().toLowerCase()]
  if (!hinted || hinted === provider) return null
  const gateway = ['openrouter', 'command-code', 'opencode', 'opencode-go', 'openai-compatible'].includes(provider)
  if (gateway && modelId.toLowerCase().includes(hinted)) return null
  return `Requested family "${family}" is a compatibility route: it resolves to ${provider}/${modelId}, not a "${hinted}" model.`
}

export function resolveFamilyModelPolicy(options: {
  family: string;
  requestedTier?: string;
  requestedStage?: string;
  allowExpensive?: boolean;
  babelRoot?: string;
  liveOnly?: boolean;
}): ResolvedModelPolicy {
  const { path: policyPath, config } = loadModelPolicyConfig(options.babelRoot);
  const familyDefaults = resolveFamilyDefaults(config.family_defaults, options.family);

  if (!familyDefaults) {
    // If family is not configured, try to resolve as a direct key as fallback
    try {
      return resolveModelByKey({
        key: resolveVendorAliasKey(config, options.family),
        ...(options.allowExpensive !== undefined ? { allowExpensive: options.allowExpensive } : {}),
        ...(options.liveOnly === true ? { liveOnly: true } : {}),
        ...(options.babelRoot !== undefined ? { babelRoot: options.babelRoot } : {}),
      });
    } catch {
      throw new Error(`Model policy family "${options.family}" is not configured.`);
    }
  }
  const requestedStage = normalizeStage(options.requestedStage);

  const selectedTier = normalizeTier(config.default_tier, 'cheap');
  const effectiveTier = normalizeTier(options.requestedTier, selectedTier);
  const configuredBackendKey = familyDefaults[effectiveTier];
  if (!configuredBackendKey) {
    throw new Error(
      `Model policy family "${options.family}" has no backend configured for tier "${effectiveTier}".`,
    );
  }
  const backendKey = options.liveOnly
    ? resolveOpenRouterDeepSeekBackendKey(configuredBackendKey) ?? configuredBackendKey
    : configuredBackendKey;

  const blockedWithoutOptIn = new Set(config.policy?.blocked_without_explicit_opt_in ?? []);
  const allowedDefaultTiers = (config.policy?.allowed_default_tiers ?? MODEL_POLICY_TIERS)
    .map((tier) => normalizeTier(tier, selectedTier))
    .filter((tier, index, array) => array.indexOf(tier) === index);
  const allowExpensive = options.allowExpensive === true;
  const hardFail = config.hard_fail_on_unknown_model !== false;
  const resolvedBackend = getResolvedEntry(config, backendKey, hardFail);

  if (!resolvedBackend) {
    throw new Error(`Unable to resolve backend "${backendKey}" for family "${options.family}".`);
  }
  if (!resolvedBackend.enabled) {
    throw new Error(`Model policy backend "${backendKey}" is disabled and cannot be selected.`);
  }
  if (options.liveOnly === true) {
    assertLiveModelBackend(resolvedBackend, `live family "${options.family}"`);
  }
  assertEnterpriseModelAllowed(resolvedBackend, options.allowExpensive === true);

  const blockedByPolicy = blockedWithoutOptIn.has(backendKey);
  const expensiveRequiresOptIn =
    config.require_explicit_opt_in_for_expensive !== false &&
    (resolvedBackend.expensive || blockedByPolicy);

  if (expensiveRequiresOptIn && !allowExpensive) {
    throw new Error(
      `Model policy backend "${backendKey}" is expensive or blocked by policy. Re-run with --allow-expensive to opt in explicitly.`,
    );
  }

  const { inputTokens, outputTokens } = getCostEstimationDefaults(config);
  const approximateCostPerRunUsd =
    (resolvedBackend.estimatedCostPer1MInput ?? 0) * (inputTokens / 1_000_000) +
    (resolvedBackend.estimatedCostPer1MOutput ?? 0) * (outputTokens / 1_000_000);

  const warnings: string[] = [];
  const warnThreshold = config.policy?.warn_if_estimated_cost_per_run_usd_at_least;
  if (typeof warnThreshold === 'number' && approximateCostPerRunUsd >= warnThreshold) {
    warnings.push(
      `Approximate per-run cost $${approximateCostPerRunUsd.toFixed(4)} meets or exceeds warning threshold $${warnThreshold.toFixed(2)}.`,
    );
  }
  const familyNotice = familyTransportMismatchNotice(options.family, resolvedBackend.provider, resolvedBackend.providerModelId);
  if (familyNotice) warnings.push(familyNotice);

  const maxThreshold = config.policy?.max_estimated_cost_per_run_usd;
  if (typeof maxThreshold === 'number' && approximateCostPerRunUsd > maxThreshold) {
    throw new Error(
      `Model policy backend "${backendKey}" exceeds the approximate per-run cost ceiling ($${approximateCostPerRunUsd.toFixed(4)} > $${maxThreshold.toFixed(2)}).`,
    );
  }

  const orderedTiers = [
    effectiveTier,
    ...allowedDefaultTiers.filter((tier) => tier !== effectiveTier),
  ];
  const waterfall: ResolvedModelPolicyEntry[] = [];
  const seenBackendKeys = new Set<string>();

  for (const tier of orderedTiers) {
    const configuredTierBackendKey = familyDefaults[tier];
    const tierBackendKey = options.liveOnly && configuredTierBackendKey
      ? resolveOpenRouterDeepSeekBackendKey(configuredTierBackendKey) ?? configuredTierBackendKey
      : configuredTierBackendKey;
    if (!tierBackendKey || seenBackendKeys.has(tierBackendKey)) {
      continue;
    }

    const resolvedTierEntryRaw = getResolvedEntry(config, tierBackendKey, hardFail);
    const resolvedTierEntry = resolvedTierEntryRaw && options.liveOnly
      ? mapLiveDeepSeekEntry(config, resolvedTierEntryRaw, hardFail)
      : resolvedTierEntryRaw;
    if (!resolvedTierEntry) {
      continue;
    }
    if (!resolvedTierEntry.enabled) {
      continue;
    }
    if (
      (resolvedTierEntry.expensive || blockedWithoutOptIn.has(tierBackendKey)) &&
      !allowExpensive
    ) {
      continue;
    }
    if (!isEnterpriseModelAllowed(resolvedTierEntry, allowExpensive)) {
      continue;
    }

    waterfall.push(resolvedTierEntry);
    seenBackendKeys.add(tierBackendKey);
  }

  if (!waterfall.some((entry) => entry.backendKey === backendKey)) {
    waterfall.unshift(resolvedBackend);
  }

  const stagePolicies = resolveStagePolicies(config, hardFail, options.liveOnly === true);

  const familyResolved =
    options.family.trim().toLowerCase() !== resolvedBackend.provider &&
    FAMILY_VENDOR_HINTS[options.family.trim().toLowerCase()] !== undefined
  return {
    policyPath,
    family: options.family,
    requestedModelId: options.family,
    ...(familyResolved ? {
      aliasResolvedFrom: options.family,
      aliasResolvedTo: `${resolvedBackend.provider}/${resolvedBackend.providerModelId}`,
      ...(familyNotice ? { aliasNotice: familyNotice } : {}),
    } : {}),
    selectedTier: effectiveTier,
    ...(requestedStage !== undefined ? { requestedStage } : {}),
    ...(config.selection_policy?.[effectiveTier]?.selection_reason !== undefined
      ? { tierSelectionReason: config.selection_policy[effectiveTier]!.selection_reason }
      : {}),
    resolvedBackendKey: backendKey,
    provider: resolvedBackend.provider,
    providerModelId: resolvedBackend.providerModelId,
    expensive: resolvedBackend.expensive,
    enabled: resolvedBackend.enabled,
    experimental: resolvedBackend.experimental,
    ...(resolvedBackend.selectionReason !== undefined
      ? { selectionReason: resolvedBackend.selectionReason }
      : {}),
    ...(resolvedBackend.notes !== undefined ? { notes: resolvedBackend.notes } : {}),
    blockedWithoutExplicitOptIn: blockedByPolicy,
    ...(resolvedBackend.estimatedCostPer1MInput !== undefined
      ? { estimatedCostPer1MInput: resolvedBackend.estimatedCostPer1MInput }
      : {}),
    ...(resolvedBackend.estimatedCostPer1MOutput !== undefined
      ? { estimatedCostPer1MOutput: resolvedBackend.estimatedCostPer1MOutput }
      : {}),
    approximateCostPerRunUsd,
    approximateInputTokens: inputTokens,
    approximateOutputTokens: outputTokens,
    warnings,
    waterfall,
    stagePolicies,
    ...(getExperimentRecommendation(config, effectiveTier) !== null
      ? { experimentRecommendation: getExperimentRecommendation(config, effectiveTier) }
      : { experimentRecommendation: null }),
    ...(resolvedBackend.contextWindow !== undefined
      ? { contextWindow: resolvedBackend.contextWindow }
      : {}),
    ...(resolvedBackend.maxOutputTokens !== undefined
      ? { maxOutputTokens: resolvedBackend.maxOutputTokens }
      : {}),
    ...(resolvedBackend.contextLimit !== undefined
      ? { contextLimit: resolvedBackend.contextLimit }
      : {}),
    ...(resolvedBackend.nativeToolUse !== undefined
      ? { nativeToolUse: resolvedBackend.nativeToolUse }
      : {}),
    ...(resolvedBackend.nativeToolUseUnverified ? { nativeToolUseUnverified: true } : {}),
    ...(resolvedBackend.capabilities !== undefined
      ? { capabilities: resolvedBackend.capabilities }
      : {}),
  };
}

/**
 * Look up a model's context window size from the model policy config.
 *
 * Checks the `models.{modelId}.context_window` field in model-policy.json,
 * resolving vendor aliases if needed.
 * Returns `undefined` when the model is not listed or has no context_window set.
 */
export function getModelContextWindow(
  modelId: string,
  babelRoot?: string,
): number | undefined {
  try {
    const { config } = loadModelPolicyConfig(babelRoot);
    const resolvedKey = config.vendor_aliases?.[modelId]?.maps_to ?? modelId;
    const entry = config.models?.[resolvedKey] ?? config.models?.[modelId];
    return entry?.context_window ?? entry?.context_limit;
  } catch {
    return undefined;
  }
}

/**
 * Look up a model's max output tokens from the model policy config.
 */
export function getModelMaxOutputTokens(
  modelId: string,
  babelRoot?: string,
): number | undefined {
  try {
    const { config } = loadModelPolicyConfig(babelRoot);
    const resolvedKey = config.vendor_aliases?.[modelId]?.maps_to ?? modelId;
    const entry = config.models?.[resolvedKey] ?? config.models?.[modelId];
    return entry?.max_output_tokens;
  } catch {
    return undefined;
  }
}

/**
 * Resolve canonical NormalizedModelCapabilities for a model ID from model policy.
 */
export function getNormalizedModelCapabilities(
  modelId: string,
  babelRoot?: string,
): NormalizedModelCapabilities | null {
  try {
    const { config } = loadModelPolicyConfig(babelRoot);
    const resolvedKey = config.vendor_aliases?.[modelId]?.maps_to ?? modelId;
    const entry = config.models?.[resolvedKey] ?? config.models?.[modelId];
    if (!entry) return null;

    const hasContextWindow = entry.context_window !== undefined || entry.context_limit !== undefined;
    const contextWindow = entry.context_window ?? entry.context_limit;
    const hasMaxOutput = entry.max_output_tokens !== undefined;
    const hasNativeToolUse = entry.native_tool_use !== undefined && entry.native_tool_use_unverified !== true;

    return {
      backendKey: resolvedKey,
      provider: entry.provider,
      modelId: entry.model_id,
      ...(hasContextWindow ? { contextWindow } : {}),
      contextWindowSource: hasContextWindow ? 'policy' : 'unknown',
      ...(hasMaxOutput ? { maxOutputTokens: entry.max_output_tokens } : {}),
      maxOutputTokensSource: hasMaxOutput ? 'policy' : 'unknown',
      ...(entry.native_tool_use !== undefined && entry.native_tool_use_unverified !== true ? { nativeToolUse: entry.native_tool_use } : {}),
      nativeToolUseSource: hasNativeToolUse ? 'policy' : 'unknown',
      capabilities: Array.isArray(entry.capabilities) ? [...entry.capabilities] : [],
      ...(entry.estimated_cost_per_1m_input !== undefined
        ? { estimatedCostPer1MInput: entry.estimated_cost_per_1m_input }
        : {}),
      ...(entry.estimated_cost_per_1m_output !== undefined
        ? { estimatedCostPer1MOutput: entry.estimated_cost_per_1m_output }
        : {}),
    };
  } catch {
    return null;
  }
}
