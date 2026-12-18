import type { ProviderId } from '../runners/providerRegistry.js'

export const featuredServices: ReadonlyMap<ProviderId, string> = new Map<ProviderId, string>([
  ['openrouter', 'OpenRouter'], ['command-code', 'Command Code'], ['opencode-go', 'OpenCode'],
])
