import { assertPreparedProviderRequestAdmissible, prepareProviderRequest } from './preparedProviderRequest.js'
import { CampaignPhysicalFetchSession } from './providerCampaignPhysicalFetch.js'
import { dispatchRunOperation } from '../runtime/run-control.js'
import type { ProviderInvocationCompleted } from './base.js'
import type { ZodType } from 'zod'
import type { ChatLlmRunner, ProviderMessage, RunnerCallbacks, RunnerInvocationMetadata, ToolDefinition, ToolStreamEvent } from './base.js'
import { evaluateModelBackendPolicy } from '../config/enterprisePolicy.js'
import type { ResolvedModelPolicy } from '../modelPolicy.js'

export const planModels = ['gpt-6-luna', 'gpt-6.2-sol', 'gpt-6.1-terra'] as const
export const resource = 'https://api.openai.com/v1'

/** Match only server-listed exact models. Never resolve aliases or pick a substitute. */
export function availableModels(catalog: unknown): string[] {
  if (!catalog || typeof catalog !== 'object' || !('models' in catalog) || !Array.isArray(catalog.models)) return []
  return [...new Set<string>(catalog.models.filter(row => row?.visibility === 'list' && planModels.includes(row.slug))
    .map(row => row.slug))]
}

export function planPolicy(model: string): ResolvedModelPolicy {
  const backendKey = 'chatgpt-plan/' + model
  if (!planModels.some(id => id === model) ||
    !evaluateModelBackendPolicy({ backendKey, provider: 'openai', providerModelId: model }).allowed) {
    throw new Error('Model unavailable or prohibited by policy.')
  }
  return {
    policyPath: 'chatgpt-plan', family: 'openai', selectedTier: 'standard', resolvedBackendKey: backendKey,
    provider: 'openai', providerModelId: model, requestedModelId: model, requireExactModelId: true,
    enabled: true, expensive: false, experimental: true, blockedWithoutExplicitOptIn: false,
    approximateInputTokens: 0, approximateOutputTokens: 0, warnings: [], waterfall: [], stagePolicies: [],
    nativeToolUse: true,
  }
}

function items(messages: ProviderMessage[]): object[] {
  const input: object[] = []
  for (const m of messages) {
    if (m.role === 'tool') {
      if (!m.tool_call_id) throw new Error('Missing tool receipt ID.')
      input.push({ type: 'function_call_output', call_id: m.tool_call_id, output: m.content })
    } else {
      if (m.content) input.push({ role: m.role === 'system' ? 'developer' : m.role, content: m.content })
      if (m.role === 'assistant') for (const call of m.tool_calls ?? []) {
        input.push({ type: 'function_call', namespace: 'babel', call_id: call.id, ...call.function })
      }
    }
  }
  return input
}

// Only the completed response can authorize exposing tool proposals to the host.
// Deltas alone are insufficient on cancellation, truncation or model drift.
class PlanError extends Error {}
type Transport = (body: string, signal: AbortSignal) => Promise<Response>

function failureCode(details: unknown): string {
  if (!details || typeof details !== 'object') return 'unknown'
  const { code, param } = details as Record<string, unknown>
  const knownCode = typeof code === 'string' && /^(?:subscription_sharing_[a-z_]+|chatpass_v2_[a-z_]+|invalid_[a-z_]+|unsupported_[a-z_]+|rate_limit_exceeded|model_not_found)$/.test(code)
  const field = typeof param === 'string' && /^(?:model|tools|input|instructions|tool_choice|parallel_tool_calls|stream|store)(?:[.\[\]a-z0-9_]{0,64})$/.test(param)
  return (knownCode ? code : 'unknown') + (field ? ' at ' + param : '')
}

async function completed(response: Response, model: string, observe: (value: Record<string, any>) => void): Promise<Record<string, any>> {
  const requestId = response.headers.get('x-request-id')
  const reference = requestId && /^req_[a-zA-Z0-9_-]{1,80}$/.test(requestId) ? ' (' + requestId + ')' : ''
  // Some plan responses omit Content-Type. Still require valid SSE and a matching terminal event.
  const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  if (!response.ok || !response.body || (mime && mime !== 'text/event-stream')) {
    const details = await response.json().catch(() => null) as { error?: unknown, detail?: unknown } | null
    const reason = details?.detail ? 'admission denied' : failureCode(details?.error)
    throw new PlanError('HTTP ' + response.status + ' ' + reason + reference)
  }
  let pending = ''
  const decoder = new TextDecoder()
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > 16 * 1024 * 1024) break
    pending += decoder.decode(chunk, { stream: true })
    const frames = pending.split(/\r?\n\r?\n/)
    pending = frames.pop()!
    for (const frame of frames) {
      const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n')
      if (!data) continue
      const event = JSON.parse(data)
      if (typeof event.response?.model === 'string' && /^[a-zA-Z0-9._-]{1,100}$/.test(event.response.model) &&
          (event.response.usage || event.response.model !== model)) observe(event.response)
      if (event.response?.model && event.response.model !== model) throw new PlanError('Model identity differs from request.')
      if (['error', 'response.failed', 'response.incomplete'].includes(event.type)) throw new PlanError(event.type + ' ' + failureCode(event.response?.error ?? event) + reference)
      if (event.response?.error || event.response?.incomplete_details) throw new PlanError('Incomplete response.')
      if (event.type === 'response.completed' && event.response?.status === 'completed' &&
          event.response.model === model && Array.isArray(event.response.output)) return event.response
    }
  }
  throw new PlanError('Missing completion.')
}

function events(output: Record<string, any>[], tools: ToolDefinition[]): ToolStreamEvent[] {
  const result: ToolStreamEvent[] = []
  const ids = new Set<string>()
  for (const item of output) {
    if (item.status !== undefined && item.status !== 'completed') throw new PlanError('Incomplete item.')
    if (item.type === 'reasoning') continue
    if (item.type === 'message' && item.role === 'assistant') {
      for (const part of item.content) {
        if (part.type !== 'output_text' || typeof part.text !== 'string') throw new Error('Unsupported content.')
        if (part.text) result.push({ type: 'text_delta', text: part.text })
      }
    } else if (item.type === 'function_call' && item.namespace === 'babel' && item.name !== 'sub_agent' && tools.some(tool => tool.function.name === item.name)) {
      const input = JSON.parse(item.arguments)
      if (!input || typeof input !== 'object' || Array.isArray(input) || !item.call_id ||
          typeof item.call_id !== 'string' || ids.has(item.call_id)) throw new Error('Invalid call.')
      ids.add(item.call_id)
      result.push({ type: 'tool_use', id: item.call_id, name: item.name, input })
    } else throw new Error('Unsupported output.')
  }
  if (!result.length) throw new Error('Empty response.')
  result.push({ type: 'done', finishReason: ids.size ? 'tool_calls' : 'stop' })
  return result
}

/** One subscription session, one exact model. All phases share the same finite allowance. */
export class PlanRunner implements ChatLlmRunner {
  #metadata: RunnerInvocationMetadata | null = null
  #remaining: number
  #busy = false
  #send: Transport
  #failure?: string
  get failure(): string | undefined { return this.#failure }
  constructor(readonly model: string, send: Transport, limit: number, private readonly preflight?: () => boolean) {
    planPolicy(model)
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 12) throw new Error('Invalid request allowance.')
    this.#remaining = limit
    this.#send = send
  }
  get remaining(): number { return this.#remaining }
  getLastInvocationMetadata(): RunnerInvocationMetadata | null { return this.#metadata }

  buildNativeToolsWireBody(messages: ProviderMessage[], tools: ToolDefinition[], systemPrompt?: string,
    options?: { stream?: boolean, toolChoice?: 'auto' | 'required' }): string {
    tools = tools.filter(tool => tool.function.name !== 'sub_agent')
    return JSON.stringify({
      model: this.model, stream: true, store: false, input: items(messages),
      ...(systemPrompt ? { instructions: systemPrompt } : {}),
      ...(tools.length ? { tools: [{ type: 'namespace', name: 'babel', description: 'Workspace tools provided by Babel',
          tools: tools.map(t => ({ type: 'function', ...t.function, strict: false })) }],
        tool_choice: options?.toolChoice ?? 'auto', parallel_tool_calls: false } : {}),
    })
  }

  async *executeWithToolsStream(messages: ProviderMessage[], tools: ToolDefinition[], systemPrompt?: string,
    signal?: AbortSignal, toolChoice: 'auto' | 'required' = 'auto', callbacks?: RunnerCallbacks): AsyncGenerator<ToolStreamEvent, void, undefined> {
    if (!this.#busy) this.#metadata = null
    if (this.#busy || !this.#remaining || signal?.aborted) {
      if (!this.#remaining) this.#failure ??= 'Request allowance exhausted. Check partial effects before continuing.'
      yield { type: 'error', message: this.#failure ?? 'ChatGPT plan session unavailable.' }
      return
    }
    const request = prepareProviderRequest({
      mode: 'native', provider: 'openai', requestedModelId: this.model,
      body: this.buildNativeToolsWireBody(messages, tools, systemPrompt, { toolChoice }),
      ...(callbacks?.parentRequestId !== undefined ? { parentRequestId: callbacks.parentRequestId } : {}),
    })
    assertPreparedProviderRequestAdmissible(request)
    const session = new CampaignPhysicalFetchSession(callbacks)
    const id = request.request_id
    const identity = { inference_id: id, provider: 'openai' as const, model: this.model }
    let started = false
    let delivered = false
    let dispatched = false
    this.#busy = true
    try {
      tools = tools.filter(tool => tool.function.name !== 'sub_agent')
      callbacks?.onInvocationStarted?.({ ...identity, request_id: id, attempt_id: request.attempt_id,
        requested_model_id: this.model, normalized_model_id: this.model, sent_model_id: this.model,
        input_digest: request.body_digest, input_bytes: request.body_bytes, accounting_kind: request.accounting_kind,
        delivered_tool_call_ids: messages.flatMap(m => m.role === 'tool' && m.tool_call_id ? [m.tool_call_id] : []),
        capability_bindings: tools.map(t => ({ capability: t.function.name, advertised: true, authorized: null, effective: null })) })
      started = true
      callbacks?.onInvocationPhase?.({ ...identity, phase: 'request_created' })
      const timeout = AbortSignal.timeout(120000)
      const control = callbacks?.runControl
      const stop = AbortSignal.any([timeout, ...(signal ? [signal] : []), ...(control ? [control.signal] : [])])
      const start = Date.now()
      const result = await session.dispatchAdmittedFetch({
        basePrepared: request, physicalAttemptId: request.attempt_id, operationId: id,
        ...(control ? { runControl: control } : {}),
        fetch: () => dispatchRunOperation(control, 'model', id, async () => {
          stop.throwIfAborted()
          if (this.preflight && !this.preflight()) throw new PlanError('Plan session expired. Sign in again.')
          callbacks?.onInvocationPhase?.({ ...identity, phase: 'request_dispatched' })
          dispatched = true
          this.#remaining--
          return this.#send(request.body, stop)
        }),
      })
      const observe = (response: Record<string, any>): void => {
        const count = (v: unknown): number | null => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null
        this.#metadata = { provider: 'openai', provider_model_id: this.model, requested_model_id: this.model,
          sent_model_id: this.model, observed_model_id: response.model, latency_ms: Date.now() - start,
          prompt_tokens: count(response.usage?.input_tokens), completion_tokens: count(response.usage?.output_tokens),
          total_tokens: count(response.usage?.total_tokens), estimated_cost_usd: null }
      }
      const response = await completed(result, this.model, observe)
      stop.throwIfAborted()
      observe(response)
      const proposals = events(response.output, tools)
      if (toolChoice === 'required' && !proposals.some(p => p.type === 'tool_use')) throw new Error('Missing tool.')
      delivered = true
      yield* proposals
    } catch (error) {
      this.#remaining = 0
      this.#failure = error instanceof PlanError ? error.message : 'Invalid or incomplete response.'
      yield { type: 'error', message: 'ChatGPT plan stopped without fallback. ' + this.#failure, terminalFailure: 'response_rejected' }
    } finally {
      this.#busy = false
      const receipt: ProviderInvocationCompleted = { ...identity, status: delivered ? 'delivered' : 'failed',
        usage_metadata: this.#metadata, observed_model_id: this.getLastInvocationMetadata()?.observed_model_id ?? null,
        ...(this.#metadata ? { inference_started: true } : !dispatched ? { inference_started: false } : {}),
        fallback_status: 'none', ...(callbacks?.campaignMeter ? { campaign_ledger_settled_by_transport: true } : {}) }
      session.finalizeInvocation(receipt.status, receipt)
      if (started) callbacks?.onInvocationCompleted?.(receipt)
    }
  }

  async *executeRawStream(prompt: string, system?: string, signal?: AbortSignal, callbacks?: RunnerCallbacks): AsyncGenerator<string, void, undefined> {
    for await (const e of this.executeWithToolsStream([{ role: 'user', content: prompt }], [], system, signal, 'auto', callbacks)) {
      if (e.type === 'error') throw new Error(e.message)
      if (e.type === 'text_delta') yield e.text
    }
  }
  async executeRaw(prompt: string, callbacks?: RunnerCallbacks, system?: string, signal?: AbortSignal): Promise<string> {
    let text = ''
    for await (const chunk of this.executeRawStream(prompt, system, signal, callbacks)) {
      text += chunk
      await callbacks?.onChunk?.(chunk)
    }
    return text
  }
  async execute<T>(prompt: string, schema: ZodType<T, unknown>, callbacks?: RunnerCallbacks,
    system?: string, signal?: AbortSignal): Promise<T> {
    return schema.parse(JSON.parse(await this.executeRaw(prompt, callbacks, system, signal)))
  }
}
