import { createChatProviderAdapter } from '../runners/providerEngine.js'
import { isProviderId } from '../runners/providerRegistry.js'
import { isExactOpenRouterRoute, resolveModelByKey, resolveModelPolicyBackendKey } from '../modelPolicy.js'
import type { ChatLlmRunner } from '../runners/base.js'

/** Bind phase and critic requests to the selected transport and attribution policy. */
export function makeChatRunner(modelName: string, primaryProvider?: string, cached?: ChatLlmRunner | null): ChatLlmRunner {
  // A phase may receive a provider ID or a persisted selector. Resolve a
  // pinned route before considering a cached runner or a bare transport.
  const key = primaryProvider === 'openrouter' ? resolveModelPolicyBackendKey(modelName) : undefined
  if (primaryProvider && !key?.startsWith('openrouter/') && !key?.startsWith('connection/')) {
    if (!isProviderId(primaryProvider)) throw new Error('Unsupported phase provider; refusing substitution.')
    return createChatProviderAdapter({ provider: primaryProvider, modelId: modelName })
  }
  const selected = resolveModelByKey({ key: key ?? modelName })
  if (!isProviderId(selected.provider) || (primaryProvider && selected.provider !== primaryProvider))
    throw new Error('Unsupported phase route; select a provider explicitly.')
  const requireExactModelId = isExactOpenRouterRoute(selected)
  if (!primaryProvider && cached && !requireExactModelId && !selected.connectionId) return cached
  return createChatProviderAdapter({ provider: selected.provider, modelId: selected.providerModelId, requireExactModelId,
    ...(selected.apiKeyEnvVar ? { apiKeyEnvVar: selected.apiKeyEnvVar } : {}), ...(selected.baseUrl ? { baseUrl: selected.baseUrl } : {}) })
}
