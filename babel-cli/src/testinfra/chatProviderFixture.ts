import { ChatEngine } from '../agent/chatEngine.js'
import type { ChatEngineOptions } from '../agent/chatEngineContracts.js'
import type { ChatLlmRunner } from '../runners/base.js'

export type ChatFixtureEngineOptions = Omit<ChatEngineOptions, 'model' | 'providerPolicy' | 'providerRunner'>

/** Embed a synthetic runner without borrowing a protected production model route. */
export function createChatFixtureEngine(options: ChatFixtureEngineOptions, runner: ChatLlmRunner): ChatEngine {
  return new ChatEngine({
    ...options,
    model: 'fixture-chat-model',
    providerRunner: runner,
    providerPolicy: {
      policyPath: 'fixture', family: 'fixture', selectedTier: 'cheap', resolvedBackendKey: 'fixture-chat',
      provider: 'openrouter', providerModelId: 'fixture-chat-model', expensive: false, enabled: true,
      experimental: false, blockedWithoutExplicitOptIn: false, approximateInputTokens: 0,
      approximateOutputTokens: 0, warnings: [], waterfall: [], stagePolicies: [], nativeToolUse: true,
    },
  })
}
