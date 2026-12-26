/**
 * Direct DeepSeek wire policy. The compatible transport owns framing, retries,
 * cancellation, terminal validation, and invocation settlement on both routes.
 */
import type { ProviderMessage, ToolDefinition } from './base.js'
import { resolveProviderCredential, type ResolveCredentialOptions } from './credentialHub.js'
import { buildDeepSeekNativeToolsWireBody, resolveDeepSeekReasoningEffort } from './deepSeekNativeWire.js'
import { OpenAiCompatibleRunner } from './protocol/openai-chat-completions.js'
import { assertSupportedDeepSeekModel } from '../services/deepSeekPricing.js'

const MAX_TOKENS = readPositiveIntEnv('BABEL_DEEPSEEK_TOKENS', 32_000)
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000
const DEFAULT_REQUEST_MAX_RETRIES = 3
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000

const SYSTEM_PROMPT =
  'You are executing a Babel pipeline agent. ' +
  'Follow all instructions in the user message exactly. ' +
  'Your response MUST be a single valid JSON object only - ' +
  'no markdown, no explanation, no code fences. ' +
  'Output only raw JSON.'

function readPositiveIntEnv(
  name: string,
  fallback: number,
  max?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const parsed = Number(env[name] ?? '')
  const value = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback
  return max ? Math.min(value, max) : value
}

/** Retry counts accept zero (initial attempt only), matching shared transport policy. */
function readNonNegativeIntEnv(
  name: string,
  fallback: number,
  max?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) return fallback
  const value = Math.floor(parsed)
  return max ? Math.min(value, max) : value
}

/**
 * Resolve the direct DeepSeek invocation policy.
 *
 * The vendor-specific variable wins, then the shared provider transport
 * variables. Previously only `BABEL_DEEPSEEK_*` was read, so a common
 * invocation timeout or retry policy silently did not apply to this route.
 */
export function resolveDeepSeekRequestPolicy(env: NodeJS.ProcessEnv = process.env): {
  timeoutMs: number
  maxRetries: number
  timeoutSource: 'BABEL_DEEPSEEK_REQUEST_TIMEOUT_MS' | 'BABEL_PROVIDER_REQUEST_TIMEOUT_MS' | 'built-in'
  retrySource: 'BABEL_DEEPSEEK_REQUEST_MAX_RETRIES' | 'BABEL_PROVIDER_REQUEST_MAX_RETRIES' | 'built-in'
} {
  const timeoutName = env['BABEL_DEEPSEEK_REQUEST_TIMEOUT_MS'] !== undefined
    ? 'BABEL_DEEPSEEK_REQUEST_TIMEOUT_MS'
    : env['BABEL_PROVIDER_REQUEST_TIMEOUT_MS'] !== undefined
      ? 'BABEL_PROVIDER_REQUEST_TIMEOUT_MS'
      : null
  const retryName = env['BABEL_DEEPSEEK_REQUEST_MAX_RETRIES'] !== undefined
    ? 'BABEL_DEEPSEEK_REQUEST_MAX_RETRIES'
    : env['BABEL_PROVIDER_REQUEST_MAX_RETRIES'] !== undefined
      ? 'BABEL_PROVIDER_REQUEST_MAX_RETRIES'
      : null
  return {
    timeoutMs: readPositiveIntEnv(timeoutName ?? 'BABEL_DEEPSEEK_REQUEST_TIMEOUT_MS', DEFAULT_REQUEST_TIMEOUT_MS, undefined, env),
    maxRetries: readNonNegativeIntEnv(retryName ?? 'BABEL_DEEPSEEK_REQUEST_MAX_RETRIES', DEFAULT_REQUEST_MAX_RETRIES, 10, env),
    timeoutSource: timeoutName ?? 'built-in',
    retrySource: retryName ?? 'built-in',
  }
}

// Direct DeepSeek supplies its own request shape for both text and native tools.
export class DeepSeekApiRunner extends OpenAiCompatibleRunner {
  constructor(
    model = 'deepseek-v4-flash',
    credential: ResolveCredentialOptions & { maxTokens?: number; contextWindowTokens?: number; requireExactModelId?: boolean } = {},
  ) {
    const key = resolveProviderCredential('deepseek', credential)
    if (key === null) throw new Error('[deepSeekApi] credential resolution failed')
    if (!key.startsWith('sk-')) {
      throw new Error(
        '[deepSeekApi] DEEPSEEK_API_KEY has an invalid format. ' +
          'Check the host environment and babel-cli/.env precedence.',
      )
    }
    super(assertSupportedDeepSeekModel(model), credential.envVarOverride, { maxTokens: credential.maxTokens ?? MAX_TOKENS }, {
      provider: 'deepseek',
      explicitCredential: key,
      ...(credential.env ? { env: credential.env } : {}),
      ...(credential.contextWindowTokens !== undefined ? { contextWindowTokens: credential.contextWindowTokens } : {}),
      ...(credential.requireExactModelId ? { requireExactModelId: true } : {}),
    })
  }

  protected override get apiUrl(): string {
    return 'https://api.deepseek.com/v1/chat/completions'
  }

  protected override get structuredSystemPrompt(): string {
    return SYSTEM_PROMPT
  }

  protected override getRequestTimeoutMs(): number {
    return resolveDeepSeekRequestPolicy().timeoutMs
  }

  protected override getRequestMaxRetries(): number {
    return resolveDeepSeekRequestPolicy().maxRetries
  }

  protected override getStreamIdleTimeoutMs(): number {
    return readPositiveIntEnv('BABEL_DEEPSEEK_STREAM_IDLE_TIMEOUT_MS', DEFAULT_STREAM_IDLE_TIMEOUT_MS)
  }

  protected override getStreamMaxRetries(): number {
    // Only HTTP retries were enabled on the direct route.
    return 0
  }

  protected override getTextRequestBodyExtras(stream: boolean, structured: boolean): Record<string, unknown> {
    const effort = resolveDeepSeekReasoningEffort()
    return {
      ...(structured ? { response_format: { type: 'json_object' } } : {}),
      ...(stream ? { stream_options: { include_usage: true } } : {}),
      ...(effort ? { reasoning_effort: effort } : {}),
      thinking: { type: process.env['BABEL_DEEPSEEK_THINKING'] === 'disabled' ? 'disabled' : 'enabled' },
    }
  }

  protected override getNativeThinkingDisabledReason(): string | null {
    if (process.env['BABEL_DEEPSEEK_THINKING'] === 'disabled') return 'BABEL_DEEPSEEK_THINKING=disabled'
    if (process.env['BABEL_DEEPSEEK_THINKING_WITH_TOOLS'] === '1') return null
    return 'thinkingWithTools=unsupported: DeepSeek rejects tool_choice with thinking; set BABEL_DEEPSEEK_THINKING_WITH_TOOLS=1 to force experimental path'
  }

  override buildNativeToolsWireBody(
    messages: ProviderMessage[],
    tools: ToolDefinition[],
    systemPrompt?: string,
    options: { stream?: boolean; toolChoice?: 'auto' | 'required' } = {},
  ): string {
    return buildDeepSeekNativeToolsWireBody({
      model: this.model,
      maxTokens: this.maxTokens ?? MAX_TOKENS,
      messages,
      tools,
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      stream: options.stream ?? true,
      toolChoice: options.toolChoice ?? 'auto',
    })
  }
}
