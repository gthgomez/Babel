/** Bind every inference stage to an explicitly selected user connection. */
import type { ResolvedModelPolicy, ModelPolicyModelEntry } from '../modelPolicy.js'
import { isExactOpenRouterRoute, MODEL_POLICY_STAGES } from '../modelPolicy.js'
import { evaluateModelBackendPolicy, formatEnterprisePolicyDecision, type EnterprisePolicyDecision } from './enterprisePolicy.js'
import { getProviderSpec, providerSupportsOperation } from '../runners/providerRegistry.js'
import { readUserSettings, resolveEffectiveSettings, type UserSettings } from './userSettings.js'

/** Stable internal selector; the model portion preserves vendor slashes verbatim. */
export function connectionModelSelector(connection: string, model: string): string {
  return `connection/${connection}/${model}`
}

/** Resolve only an exact model-policy key owned by the selected provider. */
export function resolveConnectionModelAlias(
  provider: string,
  requestedModel: string,
  models: Record<string, ModelPolicyModelEntry> = {},
): { providerModelId: string; alias: { from: string; to: string } | null } {
  const entry = Object.hasOwn(models, requestedModel) ? models[requestedModel] : undefined
  if (entry !== undefined && (typeof entry !== 'object' || entry === null ||
    typeof entry.provider !== 'string' || !entry.provider.trim() ||
    typeof entry.model_id !== 'string' || !entry.model_id.trim())) {
    throw new Error(`Model policy backend "${requestedModel}" must have a provider and non-empty model_id.`)
  }
  const providerModelId = entry?.provider === provider ? entry.model_id : requestedModel
  return {
    providerModelId,
    alias: providerModelId === requestedModel ? null : { from: requestedModel, to: providerModelId },
  }
}

/** Apply enterprise rules to both the requested alias and its canonical identity. */
export function connectionModelPolicyDecision(
  provider: string,
  requestedModel: string,
  resolvedModel: string,
): EnterprisePolicyDecision | null {
  // Keep the requested backend key while evaluating the canonical provider
  // ID. Enterprise rules can therefore match either identity in one decision.
  const decision = evaluateModelBackendPolicy({
    backendKey: requestedModel,
    provider,
    providerModelId: resolvedModel,
  })
  return decision.allowed ? null : decision
}

export function assertConnectionModelAllowed(
  provider: string,
  requestedModel: string,
  resolvedModel: string,
): void {
  const decision = connectionModelPolicyDecision(provider, requestedModel, resolvedModel)
  if (decision) throw new Error(`[ENTERPRISE_POLICY] ${formatEnterprisePolicyDecision(decision)}`)
}

/** Resolve connection selectors without model-name provider inference or gateway substitution. */
export function resolveConnectionModelPolicy(
  selector?: string,
  options: { settings?: UserSettings; projectRoot?: string; models?: Record<string, ModelPolicyModelEntry> } = {},
): ResolvedModelPolicy | null {
  const settings = options.settings ?? readUserSettings()
  let effective: ReturnType<typeof resolveEffectiveSettings>
  if (selector?.startsWith('connection/')) {
    const [, id, ...parts] = selector.split('/')
    if (!id || !parts.join('/')) throw new Error('A connection selector requires a connection and exact model.')
    effective = resolveEffectiveSettings({ settings, invocation: { connection: id, model: parts.join('/') } })
  } else if (selector) return null
  else effective = resolveEffectiveSettings({ settings, ...(options.projectRoot ? { projectRoot: options.projectRoot } : {}) })
  const connection = effective.connection.value
  const requestedModel = effective.model.value
  if (!connection || !requestedModel) return null
  // Profiles written through older/manual selector paths can contain a
  // policy key instead of the provider's exact model ID. Normalize only a
  // key explicitly present in this provider's pinned policy; preserve custom
  // model IDs verbatim.
  const { providerModelId: model } = resolveConnectionModelAlias(connection.provider, requestedModel, options.models)
  assertConnectionModelAllowed(connection.provider, requestedModel, model)
  const spec = getProviderSpec(connection.provider)
  if (spec.authorityConformance !== 'certified' || !providerSupportsOperation(connection.provider, 'native_tool_stream')) {
    throw new Error(`UNSUPPORTED_OPERATION: ${connection.provider} coding tools are not qualified. Your connection is saved; use provider status for its capabilities.`)
  }
  // Keep the original selector for replay. An explicit flexible alias can
  // share its transport ID with an exact route. Older profiles sometimes
  // store only that ID, so recover its pinned contract when configured.
  const routes = Object.entries(options.models ?? {}).filter(([, entry]) =>
    entry.provider === connection.provider && entry.model_id === model)
  const selected = routes.find(([name]) => name === requestedModel)
  const metadata = (selected ?? routes[0])?.[1]
  const exact = isExactOpenRouterRoute({ provider: connection.provider, providerModelId: model,
    backendKey: selected?.[0] ?? routes.find(([name]) => name.startsWith('openrouter/'))?.[0] ?? requestedModel })
  const attribution = exact ? { requireExactModelId: true } : {}
  const key = connectionModelSelector(connection.id, requestedModel)
  const contextWindow = connection.contextWindow ?? metadata?.context_window
  const maxOutputTokens = connection.maxOutputTokens ?? metadata?.max_output_tokens
  const entry = {
    ...attribution, backendKey: key, provider: connection.provider, providerModelId: model, tier: 'standard' as const,
    expensive: false, enabled: true, experimental: false,
    ...(contextWindow ? { contextWindow } : {}), ...(maxOutputTokens ? { maxOutputTokens } : {}),
    ...(metadata?.native_tool_use !== undefined && metadata.native_tool_use_unverified !== true ? { nativeToolUse: metadata.native_tool_use } : {}),
    ...(metadata?.native_tool_use_unverified === true ? { nativeToolUseUnverified: true } : {}),
    ...(metadata?.estimated_cost_per_1m_input !== undefined ? { estimatedCostPer1MInput: metadata.estimated_cost_per_1m_input } : {}),
    ...(metadata?.estimated_cost_per_1m_output !== undefined ? { estimatedCostPer1MOutput: metadata.estimated_cost_per_1m_output } : {}),
  }
  return {
    ...attribution, connectionId: connection.id, requestedModelId: requestedModel,
    ...(connection.maxOutputTokens ? { requestedOutputTokens: connection.maxOutputTokens } : {}),
    ...(connection.authentication ? { authentication: connection.authentication } : {}),
    ...(connection.apiKeyEnvVar ? { apiKeyEnvVar: connection.apiKeyEnvVar } : {}),
    ...(connection.baseUrl ? { baseUrl: connection.baseUrl } : {}),
    policyPath: 'user preferences', family: connection.provider, selectedTier: 'standard',
    resolvedBackendKey: key, provider: connection.provider, providerModelId: model,
    expensive: false, enabled: true, experimental: false, blockedWithoutExplicitOptIn: false,
    selectionReason: `Explicit connection ${connection.id}; no automatic provider fallback.`,
    approximateInputTokens: 0, approximateOutputTokens: 0, warnings: [], waterfall: [entry],
    ...(metadata?.estimated_cost_per_1m_input !== undefined ? { estimatedCostPer1MInput: metadata.estimated_cost_per_1m_input } : {}),
    ...(metadata?.estimated_cost_per_1m_output !== undefined ? { estimatedCostPer1MOutput: metadata.estimated_cost_per_1m_output } : {}),
    stagePolicies: MODEL_POLICY_STAGES.map(stage => ({ stage, primaryBackendKey: key,
      primaryProvider: connection.provider, primaryProviderModelId: model, orderedBackends: [entry] })),
    ...(contextWindow ? { contextWindow } : {}), ...(maxOutputTokens ? { maxOutputTokens } : {}),
    ...(metadata?.native_tool_use !== undefined && metadata.native_tool_use_unverified !== true ? { nativeToolUse: metadata.native_tool_use } : {}),
    ...(metadata?.native_tool_use_unverified === true ? { nativeToolUseUnverified: true } : {}),
  }
}
