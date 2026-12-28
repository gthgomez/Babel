import { CompatibleConfiguration } from './compatible-configuration.js';
/** Shared OpenAI Chat Completions protocol; vendor configuration belongs in adapters. */
import { dispatchRunOperation, RunStoppedError, type RunControl } from '../../runtime/run-control.js';
import { createHash, randomUUID } from 'node:crypto';
import type { ZodType } from 'zod';
import { ConflictingStreamFinishError, isRetryableStatus } from '../providerNormalize.js';
import { ProviderHttpError } from '../providerHttpError.js';
import {
  type LlmRunner,
  type ProviderMessage,
  type RunnerInvocationMetadata,
  type RunnerCallbacks,
  type ProviderInvocationPhase,
  type ToolDefinition,
  type ToolStreamEvent,
  buildStructuredOutputError,
} from '../base.js';
import { hardProviderProtocolIssues } from '../providerMessages.js';
import {
  assertPreparedProviderRequestAdmissible,
  prepareProviderRequest,
} from '../preparedProviderRequest.js';
import { extractJson } from '../../utils/extractJson.js';
import { createVcrRecorder, createVcrPlayer } from '../../services/streamingVcr.js';
import { parseRateLimitHeaders } from '../../ui/rateLimitWidget.js';
import { buildWireRequestFromEnvelope, hashWirePolicy, type WireRequest } from '../../intelligence/wire.js';
import { normalizeBabelFinishReason } from '../../intelligence/attribution.js';
import {
  buildProviderFailureReceipt,
  providerErrorCodeFromBody,
  providerRequestIdFromResponse,
  type ProviderFailureDetails,
} from '../providerFailureReceipt.js';
import {
  getRequestMaxRetries,
  getRequestTimeoutMs,
  isAbortError,
  isCallerCancelError,
  invocationDeadlineExpired,
  canDispatchPhysicalRequest,
  createInvocationDeadline,
  invocationTimeoutMessage,
  isInvocationTimeoutError,
  linkExternalAbortSignal,
  remainingInvocationBudgetMs,
  retryDelayMs,
  sleepInvocationRetryBackoff,
  type FetchRedirectPolicy,
} from '../providerResponsePolicy.js';
import { notifyProviderRetryOrFinalizeOnCallbackError } from '../providerRetryCallback.js';
import {
  buildOpenAiCompatibleNativeWireBody,
  CHAT_NATIVE_DEFAULT_SYSTEM_PROMPT,
} from '../openAiCompatibleNativeWire.js';
import {
  getStreamIdleTimeoutMs,
  getStreamMaxRetries,
  isProviderRequestDeadlineError,
  isStreamIdleTimeoutError,
  mapProviderMessages,
  releaseStreamReader,
  readBufferedTextResponse,
  readTextSseFrame,
  readErrorBody,
  readStreamWithLimits,
  readResponseBodyText,
  readStreamingResponse,
  recordStreamingOutput,
  buildStreamingInvocationMetadata,
  assertTextResponseFinish,
  TextResponseFinishError,
  TextProviderResponseError,
  ProviderModelIdentityError,
  type StreamingState,
} from '../providerResponseStream.js';
import {
  buildInvocationMetadata,
  routerMetadataProvenance,
  safeProviderFinishReason,
  type OpenRouterResponseMetadata,
} from '../providerResponseMetadata.js';
import {
  CampaignBudgetDeniedError,
  CampaignRouteUnsupportedError,
} from '../campaignDispatchGate.js';
import { assertOfflineEndpointAllowed } from '../../config/offlineMode.js';

import { MalformedChatCompletionsResponseError, ssePayloadFromTrimmedLine } from './openai-chat-completions-sse.js';
import type { PreparedProviderRequest } from '../preparedProviderRequest.js';
import { CampaignPhysicalFetchSession } from '../providerCampaignPhysicalFetch.js';
import type { ProviderInvocationCompleted } from '../base.js';
export type { OpenRouterResponseMetadata } from '../providerResponseMetadata.js';
export type { FetchRedirectPolicy } from '../providerResponsePolicy.js';

// ─── Configuration ────────────────────────────────────────────────────────────

// Base URL is now per-instance via `this.apiUrl` getter (supports subclasses like OpenRouter).

const SYSTEM_PROMPT =
  'You are executing a Babel pipeline agent. ' +
  'Follow all instructions in the user message exactly. ' +
  'Your response MUST be a single valid JSON object only — ' +
  'no markdown, no explanation, no code fences. ' +
  'Output only raw JSON.';

const CHAT_SYSTEM_PROMPT = CHAT_NATIVE_DEFAULT_SYSTEM_PROMPT;

function createTextResponseState(validateRouterMetadata: (metadata: unknown) => void): StreamingState {
  return {
    validateRouterMetadata,
    ttftMs: null,
    generationMs: null,
    usage: null,
    observedModelId: null,
    upstreamProvider: null,
    routerMetadata: null,
    finishReason: null,
    partialModelOutput: false,
    outputReceipt: '',
    sawDone: false,
  };
}

// ─── Runner implementation ────────────────────────────────────────────────────

export class OpenAiCompatibleRunnerBase extends CompatibleConfiguration implements LlmRunner {
  protected lastInvocationMetadata: RunnerInvocationMetadata | null = null;
  protected lastWirePolicyHash: string | null = null;
  private lastCompatibleRequest: Pick<RunnerInvocationMetadata, 'requested_model_id' | 'normalized_model_id'
    | 'sent_model_id' | 'requested_output_budget' | 'effective_output_budget' | 'sent_output_budget'> = {};

  getLastInvocationMetadata(): RunnerInvocationMetadata | null {
    if (!this.lastInvocationMetadata) return null;
    return {
      ...this.lastInvocationMetadata,
      ...this.lastCompatibleRequest,
      provider_effective_output_budget: null,
      ...(this.executionEnvelope ? {
        execution_envelope_hash: this.executionEnvelope.configurationHash,
        wire_policy_hash: this.lastWirePolicyHash,
      } : {}),
    };
  }

  /** The sealed wire body, rather than the connection default, defines what was sent. */
  protected prepareCompatibleRequest(
    body: string,
    mode: 'text' | 'native',
    inferenceId: string,
    parentRequestId?: string | null,
  ): { request: PreparedProviderRequest; sentOutputBudget: number | null } {
    const wire = JSON.parse(body) as WireRequest & { max_completion_tokens?: number };
    const sentOutputBudget = wire.max_completion_tokens ?? wire.max_tokens ?? null;
    const request = prepareProviderRequest({
      body, mode,
      provider: this.providerId,
      requestedModelId: this.executionEnvelope?.model.requested ?? this.model,
      normalizedModelId: this.model,
      sentModelId: wire.model,
      requestId: inferenceId,
      ...(parentRequestId !== undefined ? { parentRequestId } : {}),
      ...(this.contextWindowTokens ? { contextLimitTokens: this.contextWindowTokens, contextLimitSource: 'explicit' as const } : {}),
      reservedCompletionTokens: sentOutputBudget,
    });
    this.lastWirePolicyHash = this.executionEnvelope ? hashWirePolicy(wire) : null;
    this.lastCompatibleRequest = {
      requested_model_id: request.requested_model_id,
      normalized_model_id: request.normalized_model_id,
      sent_model_id: request.sent_model_id,
      requested_output_budget: this.requestedOutputBudget,
      effective_output_budget: this.maxTokens,
      sent_output_budget: sentOutputBudget,
    };
    return { request, sentOutputBudget };
  }

  /** Provider-specific exact-route checks run after response identity is captured. */
  protected validateObservedModelId(observedModelId: string | null): void {
    const strict = this.executionEnvelope?.mode === 'benchmark_strict';
    if (!this.requireExactModelId && !strict) {
      // Non-exact routes may legitimately alias to a dated/canonical snapshot;
      // callers must not infer model blame from a missing observation there.
      return;
    }
    const expected = this.executionEnvelope?.model.resolved ?? this.model;
    if (observedModelId !== expected) {
      throw new Error(
        `[MODEL_ATTRIBUTION_FAILURE] ${this.providerId} response model "${observedModelId ?? 'UNKNOWN'}" ` +
        `does not match the requested exact model "${expected}"; refusing silent model substitution.`,
      );
    }
  }

  /** Provider-specific route validation runs after the gateway response is observed. */
  protected validateObservedUpstream(_upstreamProvider: string | null): void {
    // Generic providers do not expose an upstream identity.
  }

  /** Exact adapters validate every metadata frame before a sparse footer can replace it. */
  protected validateObservedRouterFrame(_routerMetadata: unknown): void {}

  /** Provider-specific router metadata validation runs after routing evidence is captured. */
  protected validateObservedRouterMetadata(
    _routerMetadata: unknown,
    _observedModelId: string | null,
    _upstreamProvider: string | null,
  ): void {
    // Generic providers do not expose gateway routing metadata.
  }

  /** Provider-specific request fields, empty for generic OpenAI-compatible APIs. */
  protected getRequestBodyExtras(): Record<string, unknown> {
    return {};
  }

  /** Text responses may use a vendor's structured JSON format, never its native tool shape. */
  protected getTextRequestBodyExtras(_stream: boolean, _structured: boolean): Record<string, unknown> {
    return this.getRequestBodyExtras()
  }

  protected get structuredSystemPrompt(): string {
    return SYSTEM_PROMPT
  }

  /** Campaign OpenRouter caps must be on the object before serialize/prepare/hash. */
  protected sealCampaignWireBody(
    body: Record<string, unknown>,
    callbacks?: RunnerCallbacks,
  ): Record<string, unknown> {
    return body;
  }

  /**
   * Exact native tool-stream JSON body (shared with compaction admission).
   * Matches `executeWithToolsStream` before transport.
   */
  /** Output budget reserved on the wire (matches `prepareProviderRequest`). */
  getNativeRequestReservedCompletionTokens(): number | null {
    return this.executionEnvelope?.output.effective ?? this.maxTokens;
  }

  buildNativeToolsWireBody(
    messages: ProviderMessage[],
    tools: ToolDefinition[],
    systemPrompt?: string,
    options: { stream?: boolean; toolChoice?: 'auto' | 'required' } = {},
  ): string {
    return buildOpenAiCompatibleNativeWireBody({
      model: this.model,
      maxTokens: this.maxTokens,
      temperature: this.temperature,
      ...(this.executionEnvelope ? { executionEnvelope: this.executionEnvelope } : {}),
      messages,
      tools,
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      stream: options.stream ?? true,
      toolChoice: options.toolChoice ?? 'auto',
      requestBodyExtras: this.getRequestBodyExtras(),
      mapMessages: (msgs, defaultSystem, override) =>
        mapProviderMessages(msgs, defaultSystem, override),
    });
  }

  protected getAuthenticationHeaders(): Record<string, string> {
    return { Authorization: `Bearer ${this.apiKey}` }
  }

  /** Provider-specific request headers, empty for generic APIs. */
  protected getRequestHeadersExtras(): Record<string, string> {
    return {};
  }

  /** Per-transport request timeout policy. */
  protected getRequestTimeoutMs(): number {
    return getRequestTimeoutMs();
  }

  /** Per-transport HTTP retry policy. */
  protected getRequestMaxRetries(): number {
    return getRequestMaxRetries();
  }

  /** Per-transport stream retry policy. */
  protected getStreamMaxRetries(): number {
    return getStreamMaxRetries();
  }

  protected getStreamIdleTimeoutMs(): number {
    return getStreamIdleTimeoutMs()
  }

  /** Desktop requests stay on the admitted endpoint; ordinary CLI keeps legacy defaults. */
  protected getRequestRedirect(): FetchRedirectPolicy {
    return process.env['BABEL_DESKTOP_PROVIDER'] ? 'error' : 'follow';
  }

  protected async campaignPhysicalFetch(
    session: CampaignPhysicalFetchSession,
    callbacks: RunnerCallbacks | undefined,
    basePrepared: PreparedProviderRequest,
    physicalAttemptId: string,
    url: string,
    init: RequestInit,
    control?: RunControl,
    operationId = 'provider_fetch',
  ): Promise<Response> {
    const runControl = control ?? callbacks?.runControl;
    return await session.dispatchAdmittedFetch({
      basePrepared,
      physicalAttemptId,
      operationId,
      ...(runControl ? { runControl } : {}),
      fetch: () => {
        // Owner cancellation also aborts the linked signal. Preserve the
        // typed pre-dispatch stop so accounting can settle an unstarted call.
        const stopped = runControl?.stop()
        if (stopped) throw new RunStoppedError(stopped)
        init.signal?.throwIfAborted()
        return this.dispatchFetch(url, init, runControl, operationId)
      },
    });
  }

  /** Dispatch unchanged by default; specialized transports may gate every request. */
  protected dispatchFetch(url: string, init: RequestInit, control?: RunControl, operationId = 'provider_fetch', onDispatch?: () => void): Promise<Response> {
    assertOfflineEndpointAllowed(url, this.transportEnvironment)
    return dispatchRunOperation(control, 'model', operationId, () => {
      onDispatch?.();
      return fetch(url, init);
    });
  }

  // ── Shared request/response logic ──────────────────────────────────────────
  /**
   * Sends the prompt to the API, handles retries, and reads the response
   * (streaming or non-streaming). Returns the raw model output text.
   * Used by both {@link execute} (structured JSON) and {@link executeRaw} (chat).
   */
  private async _executeRequest(
    prompt: string,
    callbacks: RunnerCallbacks | undefined,
    systemPrompt: string,
    signal?: AbortSignal,
    structured = false,
  ): Promise<{
    text: string;
    startedAt: number;
    streamState: StreamingState;
  }> {
    const startedAt = Date.now();
    this.lastInvocationMetadata = null;
    const stopped = callbacks?.runControl?.stop();
    if (stopped) throw new RunStoppedError(stopped);
    signal?.throwIfAborted();
    if (callbacks?.onProgress) {
      callbacks.onProgress({ state: 'Contacting model' });
    }

    const isStreaming = !!callbacks?.onChunk;
    const requestMaxRetries = Math.max(1, this.getRequestMaxRetries());
    const requestTimeoutMs = this.getRequestTimeoutMs();
    const invocationDeadlineAt = createInvocationDeadline(requestTimeoutMs);
    const errorBodyReadOpts = {
      idleTimeoutMs: this.getStreamIdleTimeoutMs(),
      deadlineAt: invocationDeadlineAt,
      requestTimeoutMs,
      ...(signal ? { signal } : {}),
    };
    const streamMaxRetries = isStreaming ? this.getStreamMaxRetries() : 0;
    const maxAttempts = requestMaxRetries + streamMaxRetries;

    const buildBody = () => {
      const envelopeBody = this.executionEnvelope
        ? buildWireRequestFromEnvelope(this.executionEnvelope, {
            stream: isStreaming,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: prompt },
            ],
          })
          : {
            model: this.model,
            ...(this.maxTokens === null ? {} : { max_tokens: this.maxTokens }),
            temperature: this.temperature,
          };
      const bodyObject = this.sealCampaignWireBody({
        ...envelopeBody,
        stream: isStreaming,
        ...(callbacks?.campaignMeter ? {} : this.getTextRequestBodyExtras(isStreaming, structured)),
        messages: ('messages' in envelopeBody ? envelopeBody.messages : undefined) ?? [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: prompt },
        ],
      }, callbacks);
      return JSON.stringify(bodyObject);
    };
    const inferenceId = randomUUID();
    const { request: preparedRequest, sentOutputBudget } = this.prepareCompatibleRequest(
      buildBody(), 'text', inferenceId, callbacks?.parentRequestId,
    );
    assertPreparedProviderRequestAdmissible(preparedRequest);
    const requestBody = preparedRequest.body;
    const requestAccounting = preparedRequest.accounting;
    const inputDigest = requestAccounting.request_digest;
    const campaignSession = new CampaignPhysicalFetchSession(callbacks);
    callbacks?.onInvocationStarted?.({
      inference_id: inferenceId,
      request_id: preparedRequest.request_id,
      attempt_id: preparedRequest.attempt_id,
      ...(preparedRequest.parent_request_id !== null
        ? { parent_request_id: preparedRequest.parent_request_id }
        : {}),
      provider: this.providerId,
      requested_model_id: preparedRequest.requested_model_id,
      normalized_model_id: preparedRequest.normalized_model_id,
      sent_model_id: preparedRequest.sent_model_id,
      input_digest: inputDigest,
      input_bytes: preparedRequest.body_bytes,
      accounting_kind: preparedRequest.accounting_kind,
      context_limit_tokens: preparedRequest.context_limit_tokens,
      context_limit_source: preparedRequest.context_limit_source,
      ...(requestAccounting.input_message_count === null
        ? {}
        : { input_message_count: requestAccounting.input_message_count }),
      requested_output_budget: this.requestedOutputBudget,
      effective_output_budget: this.maxTokens,
      sent_output_budget: sentOutputBudget,
      ...(this.executionEnvelope
        ? {
            execution_envelope_hash: this.executionEnvelope.configurationHash,
            ...(this.lastWirePolicyHash === null ? {} : { wire_policy_hash: this.lastWirePolicyHash }),
          }
        : {}),
    });
    let completionSent = false;
    let lastAttempt = 0;
    const notifyCompleted = (
      status: 'delivered' | 'failed',
      observedModelId: string | null,
      outputText: string,
      upstreamProvider: string | null = null,
      routerMetadata: OpenRouterResponseMetadata | null = null,
      finishReason: string | null = null,
      configuredOutputBudget: number | null = null,
      options: {
        actualAttempt?: number;
        details?: ProviderFailureDetails;
        failureStage?: import('../base.js').ProviderFailureStage;
        partialModelOutput?: boolean;
        toolCallCount?: number;
        inferenceStarted?: boolean;
        outputMaterial?: string;
        providerFinishReason?: string | null;
        errorKind?: 'protocol' | 'provider' | 'none';
        interrupted?: boolean;
      } = {},
    ): void => {
      if (completionSent) return;
      completionSent = true;
      const router = routerMetadataProvenance(routerMetadata);
      const usage = this.getLastInvocationMetadata();
      const finish = normalizeBabelFinishReason({
        raw: finishReason,
        configuredOutputBudget: configuredOutputBudget !== null && usage?.completion_tokens != null ? sentOutputBudget : null,
        actualCompletionTokens: usage?.completion_tokens ?? null,
        ...(options.interrupted ? { interrupted: true } : status === 'failed'
          ? options.errorKind === 'none' ? {}
            : options.errorKind === 'protocol' || (options.errorKind === undefined && options.failureStage === 'response_normalization')
              ? { protocolError: true }
              : { providerError: true }
          : {}),
      });
      if (status === 'failed' && this.lastInvocationMetadata) {
        this.lastInvocationMetadata = {
          ...this.lastInvocationMetadata,
          normalized_finish_reason: finish.normalized,
          failure_attribution: finish.attribution.kind,
        };
      }
      const failureReceipt =
        status === 'failed'
          ? buildProviderFailureReceipt({
              inferenceId,
              provider: this.providerId,
              model: this.model,
              details: options.details ?? {},
              observedUpstream: upstreamProvider,
              actualAttempt: options.actualAttempt ?? lastAttempt,
              maxAttempts,
              stream: isStreaming,
              failureStage: options.failureStage ?? 'unknown',
              inferenceStarted: options.inferenceStarted ?? true,
              partialModelOutput: options.partialModelOutput ?? false,
              toolCallCount: options.toolCallCount,
               requestedOutputBudget: this.requestedOutputBudget,
               effectiveOutputBudget: this.maxTokens,
              wirePolicyHash: this.lastWirePolicyHash,
              executionEnvelopeHash: this.executionEnvelope?.configurationHash,
              outputMaterial: options.outputMaterial ?? outputText,
            })
          : undefined;
      const completion = {
        inference_id: inferenceId,
        provider: this.providerId,
        model: this.model,
        status,
        usage_metadata: this.getLastInvocationMetadata(),
        observed_model_id: observedModelId,
        upstream_provider: upstreamProvider,
        output_digest: createHash('sha256').update(outputText).digest('hex'),
        ...(router === null ? {} : {
          actual_endpoint_id: router.selectedEndpoint,
          fallback_status: router.fallbackOccurred ? 'occurred' as const : 'none' as const,
          router_metadata_hash: router.hash,
          openrouter_router_attempt: router.attemptCount,
        }),
        normalized_finish_reason: finish.normalized,
        failure_attribution: finish.attribution.kind,
        provider_finish_reason: safeProviderFinishReason(options.providerFinishReason ?? finishReason),
        requested_output_budget: this.requestedOutputBudget,
        effective_output_budget: this.maxTokens,
        sent_output_budget: options.inferenceStarted === false ? null : sentOutputBudget,
        provider_effective_output_budget: null,
        ...(this.executionEnvelope
          ? {
              wire_policy_hash: this.lastWirePolicyHash,
              execution_envelope_hash: this.executionEnvelope.configurationHash,
            }
          : {}),
        ...(failureReceipt === undefined
          ? {}
          : {
              failure_receipt: failureReceipt,
              failure_class: failureReceipt.failure_class,
              failure_stage: failureReceipt.failure_stage,
              provider_request_id: failureReceipt.provider_request_id,
              api_error_code: failureReceipt.api_error_code,
              http_status: failureReceipt.http_status,
              actual_attempt: failureReceipt.actual_attempt,
              max_attempts: failureReceipt.max_attempts,
              stream: failureReceipt.stream,
              inference_started: failureReceipt.inference_started,
              partial_model_output: failureReceipt.partial_model_output,
              retryable: failureReceipt.retryable,
              tool_call_count: failureReceipt.tool_call_count,
            }),
        ...(callbacks?.campaignMeter ? { campaign_ledger_settled_by_transport: true } : {}),
      };
      campaignSession.finalizeInvocation(status, completion as ProviderInvocationCompleted);
      callbacks?.onInvocationCompleted?.(completion);
    };
    const notifyPhase = (
      phase: ProviderInvocationPhase,
      statusCode?: number,
      detail?: string,
    ): void => {
      callbacks?.onInvocationPhase?.({
        inference_id: inferenceId,
        provider: this.providerId,
        model: this.model,
        phase,
        ...(statusCode !== undefined ? { status_code: statusCode } : {}),
        ...(detail !== undefined ? { detail } : {}),
      });
    };
    notifyPhase('request_created');

    // ── VCR playback mode ──────────────────────────────────────────────────────
    const vcrPlayer = createVcrPlayer();
    if (vcrPlayer) {
      const lines = await vcrPlayer.readAllLines();
      let text = '';
      const streamState = createTextResponseState(metadata => this.validateObservedRouterFrame(metadata));
      let firstChunkReceived = false;
      for (const line of lines) {
        const payload = ssePayloadFromTrimmedLine(line);
        if (payload !== null) {
          if (payload === '[DONE]') {
            streamState.generationMs = Date.now() - startedAt - (streamState.ttftMs ?? 0);
            break;
          }
          const parsed = readTextSseFrame(payload, streamState);
          if (parsed.delta) {
            if (!firstChunkReceived) {
              firstChunkReceived = true;
              streamState.ttftMs = Date.now() - startedAt;
              if (callbacks?.onProgress) {
                callbacks.onProgress({ state: 'Receiving response' });
              }
            }
            text += parsed.delta;
            recordStreamingOutput(streamState, 'text', parsed.delta);
            if (callbacks?.onChunk) {
              await callbacks.onChunk(parsed.delta);
            }
          }
          if (parsed.reasoning) {
            recordStreamingOutput(streamState, 'reasoning', parsed.reasoning);
            callbacks?.onThought?.(parsed.reasoning);
          }
        }
      }
      if (streamState.generationMs === null && streamState.ttftMs !== null) {
        streamState.generationMs = Date.now() - startedAt - streamState.ttftMs;
      }
      this.validateObservedModelId(streamState.observedModelId);
      this.validateObservedUpstream(streamState.upstreamProvider);
      this.validateObservedRouterMetadata(streamState.routerMetadata, streamState.observedModelId, streamState.upstreamProvider);
      this.lastInvocationMetadata = buildInvocationMetadata(
        this.providerId, this.model, Date.now() - startedAt,
        streamState.usage ?? undefined, streamState.ttftMs, streamState.generationMs,
        undefined, streamState.observedModelId, streamState.upstreamProvider,
        streamState.routerMetadata, streamState.finishReason, this.maxTokens,
      );
      notifyCompleted('delivered', streamState.observedModelId, text, streamState.upstreamProvider, streamState.routerMetadata, streamState.finishReason, this.maxTokens);
      return { text, startedAt, streamState };
    }

    // ── HTTP request loop ────────────────────────────────────────────────────
    let response: Response | null = null;
    let lastError: Error | null = null;
    let retryAttempt: number | null = null;
    let retryAttemptId: string | null = null;
    let physicalAttemptId = preparedRequest.attempt_id;
    const settleRetry = (outcome: 'succeeded' | 'failed' | 'cancelled'): void => {
      if (retryAttempt === null) return;
      callbacks?.onRetrySettled?.({
        provider: this.providerId, model: this.model, attempt: retryAttempt, outcome,
        request_id: preparedRequest.request_id,
        ...(retryAttemptId ? { attempt_id: retryAttemptId } : {}),
        body_digest: preparedRequest.body_digest,
      });
      retryAttempt = null;
      retryAttemptId = null;
    };
    for (let attempt = 1; attempt <= requestMaxRetries; attempt += 1) {
      lastAttempt = attempt;
      if (!canDispatchPhysicalRequest(invocationDeadlineAt)) {
        const timeoutError = new Error(
          invocationTimeoutMessage(this.providerId, this.model, requestTimeoutMs),
        );
        lastError = timeoutError;
        settleRetry('failed');
        notifyPhase('provider_error', undefined, 'timeout');
        notifyCompleted('failed', null, '', null, null, null, this.maxTokens, {
          actualAttempt: attempt,
          details: { message: timeoutError.message },
          failureStage: 'request',
        });
        throw timeoutError;
      }
      const attemptBudgetMs = remainingInvocationBudgetMs(invocationDeadlineAt);
      const controller = new AbortController();
      // Link external abort signal so Esc/Ctrl+C cancels in-flight HTTP requests
      const onExternalAbort = linkExternalAbortSignal(controller, signal);
      const timeout = setTimeout(() => controller.abort(), attemptBudgetMs);
      try {
        notifyPhase('request_dispatched', undefined, `attempt ${attempt}`);
        response = await this.campaignPhysicalFetch(
          campaignSession,
          callbacks,
          preparedRequest,
          physicalAttemptId,
          this.apiUrl,
          {
            method: 'POST',
            redirect: this.getRequestRedirect(),
            signal: controller.signal,
            headers: {
              ...this.getAuthenticationHeaders(),
              'Content-Type': 'application/json',
              ...this.getRequestHeadersExtras(),
            },
            body: requestBody,
          },
          callbacks?.runControl,
          inferenceId,
        );
      } catch (err) {
        if (err instanceof RunStoppedError) {
          settleRetry('cancelled');
          notifyCompleted('failed', null, '', null, null, null, this.maxTokens, {
            actualAttempt: attempt, details: { message: err.message }, failureStage: 'request', inferenceStarted: false,
          });
          throw err;
        }
        if (err instanceof CampaignBudgetDeniedError || err instanceof CampaignRouteUnsupportedError) {
          throw err;
        }
        campaignSession.settleUnknownOnOpenAdmission();
        this.lastInvocationMetadata = buildInvocationMetadata(this.providerId, this.model, Date.now() - startedAt);
        // A request timer can also surface as "Request cancelled" from fetch.
        if (signal?.aborted || (!controller.signal.aborted && isCallerCancelError(err))) {
          settleRetry('cancelled');
          notifyPhase('provider_error', undefined, 'cancelled');
          notifyCompleted('failed', null, '', null, null, null, this.maxTokens, {
            details: { message: `[${this.providerId}] Request cancelled` },
            failureStage: 'request',
            interrupted: true,
          });
          throw err;
        }
        lastError = new Error(
          isAbortError(err)
            ? `[${this.providerId}] request timeout after ${requestTimeoutMs}ms (${this.model})`
            : `[${this.providerId}] Network error (${this.model}): ${err instanceof Error ? err.message : String(err)}`,
        );
        if (attempt < requestMaxRetries) {
          if (callbacks?.onProgress) {
            callbacks.onProgress({
              state: 'Retrying response',
              details: `attempt ${attempt} failed`,
            });
          }
          const retryDelay = retryDelayMs(attempt);
          settleRetry('failed');
          retryAttempt = attempt + 1;
          retryAttemptId = randomUUID();
          physicalAttemptId = retryAttemptId;
          await notifyProviderRetryOrFinalizeOnCallbackError({
            notifyRetry: () => callbacks?.onRetry?.({ provider: this.providerId, model: this.model, attempt: retryAttempt!, reason: (isAbortError(err) ? 'timeout' : 'transport') as 'timeout' | 'transport', backoff_ms: retryDelay, request_id: preparedRequest.request_id, attempt_id: retryAttemptId!, body_digest: preparedRequest.body_digest }),
            settleRetry, notifyPhase, notifyCompleted, actualAttempt: attempt, outputBudget: this.maxTokens,
            failure: { kind: 'transport', transportErrorMessage: lastError.message, transportPhase: isAbortError(err) ? 'timeout' : 'transport' },
          });
          try {
            await sleepInvocationRetryBackoff(
              retryDelay,
              invocationDeadlineAt,
              this.providerId,
              this.model,
              requestTimeoutMs,
              signal,
            );
          } catch (sleepErr) {
            if (isCallerCancelError(sleepErr, signal)) {
              settleRetry('cancelled');
              notifyPhase('provider_error', undefined, 'cancelled');
              notifyCompleted('failed', null, '', null, null, null, this.maxTokens, {
                actualAttempt: attempt,
                details: { message: `[${this.providerId}] Request cancelled` },
                failureStage: 'request',
              });
              throw sleepErr;
            }
            if (isInvocationTimeoutError(sleepErr) || isAbortError(sleepErr)) {
              settleRetry('failed');
              notifyPhase('provider_error', undefined, 'timeout');
              notifyCompleted('failed', null, '', null, null, null, this.maxTokens, {
                actualAttempt: attempt,
                details: { message: sleepErr instanceof Error ? sleepErr.message : String(sleepErr) },
                failureStage: 'request',
              });
              throw sleepErr;
            }
            throw sleepErr;
          }
          continue;
        }
        settleRetry('failed');
        notifyPhase('provider_error', undefined, isAbortError(err) ? 'timeout' : 'transport');
        notifyCompleted('failed', null, '', null, null, null, this.maxTokens, {
          actualAttempt: attempt,
          details: { message: lastError.message },
          failureStage: 'request',
        });
        throw lastError;
      } finally {
        clearTimeout(timeout);
        if (signal && onExternalAbort) {
          signal.removeEventListener('abort', onExternalAbort);
        }
      }

      notifyPhase('response_started', response.status);

      if (response.ok || !isRetryableStatus(response.status) || attempt === requestMaxRetries) {
        break;
      }
      if (callbacks?.onProgress) {
        callbacks.onProgress({ state: 'Retrying response', details: `HTTP ${response.status}` });
      }
      const retryDelay = retryDelayMs(attempt, response);
      settleRetry('failed');
      campaignSession.settleUnknownOnOpenAdmission();
      retryAttempt = attempt + 1;
      retryAttemptId = randomUUID();
      physicalAttemptId = retryAttemptId;
      await notifyProviderRetryOrFinalizeOnCallbackError({
        notifyRetry: () => callbacks?.onRetry?.({ provider: this.providerId, model: this.model, attempt: retryAttempt!, reason: (response!.status === 429 ? 'rate_limit' : response!.status === 408 ? 'timeout' : 'server_error') as 'rate_limit' | 'timeout' | 'server_error', backoff_ms: retryDelay, request_id: preparedRequest.request_id, attempt_id: retryAttemptId!, body_digest: preparedRequest.body_digest }),
        settleRetry, notifyPhase, notifyCompleted, actualAttempt: attempt, outputBudget: this.maxTokens,
        failure: { kind: 'http', response: response! },
      });
      try {
        await sleepInvocationRetryBackoff(
          retryDelay,
          invocationDeadlineAt,
          this.providerId,
          this.model,
          requestTimeoutMs,
          signal,
        );
      } catch (sleepErr) {
        if (isCallerCancelError(sleepErr, signal)) {
          settleRetry('cancelled');
          notifyPhase('provider_error', undefined, 'cancelled');
          notifyCompleted('failed', null, '', null, null, null, this.maxTokens, {
            actualAttempt: attempt,
            details: { message: `[${this.providerId}] Request cancelled` },
            failureStage: 'request',
          });
          throw sleepErr;
        }
        if (isInvocationTimeoutError(sleepErr) || isAbortError(sleepErr)) {
          settleRetry('failed');
          notifyPhase('provider_error', undefined, 'timeout');
          notifyCompleted('failed', null, '', null, null, null, this.maxTokens, {
            actualAttempt: attempt,
            details: { message: sleepErr instanceof Error ? sleepErr.message : String(sleepErr) },
            failureStage: 'request',
          });
          throw sleepErr;
        }
        throw sleepErr;
      }
    }

    if (!response) {
      notifyPhase('provider_error', undefined, 'no_response');
      notifyCompleted('failed', null, '', null, null, null, this.maxTokens, {
        actualAttempt: lastAttempt,
        details: { message: lastError?.message ?? 'no response' },
        failureStage: 'request',
      });
      throw (
        lastError ??
        new Error(`[${this.providerId}] request failed before receiving a response (${this.model})`)
      );
    }

    if (!response.ok) {
      settleRetry('failed');
      let body = '';
      try {
        body = await readErrorBody(response, errorBodyReadOpts);
      } catch (err) {
        this.lastInvocationMetadata = buildInvocationMetadata(this.providerId, this.model, Date.now() - startedAt);
        const errMessage = err instanceof Error ? err.message : String(err);
        const timedOut = isStreamIdleTimeoutError(err) || isProviderRequestDeadlineError(err)
          || isInvocationTimeoutError(err) || isAbortError(err);
        notifyPhase('provider_error', response.status, timedOut ? 'timeout' : 'http_error');
        notifyCompleted('failed', null, body, null, null, null, this.maxTokens, {
          actualAttempt: lastAttempt,
          details: {
            status: response.status,
            message: errMessage,
            providerRequestId: providerRequestIdFromResponse(response),
          },
          failureStage: 'response',
        });
        throw err;
      }
      this.lastInvocationMetadata = buildInvocationMetadata(this.providerId, this.model, Date.now() - startedAt);
      notifyPhase('provider_error', response.status, 'http_error');
      notifyCompleted('failed', null, body, null, null, null, this.maxTokens, {
        actualAttempt: lastAttempt,
        details: {
          status: response.status,
          message: body,
          apiErrorCode: providerErrorCodeFromBody(body),
          providerRequestId: providerRequestIdFromResponse(response),
        },
        failureStage: 'response',
      });
      const retryNote = isRetryableStatus(response.status)
        ? ` after ${lastAttempt} attempt(s)`
        : '';
      throw new ProviderHttpError(this.providerId, this.model, response.status, 'response', providerRequestIdFromResponse(response),
        `[${this.providerId}] HTTP ${response.status}${retryNote} (${this.model})`, providerErrorCodeFromBody(body));
    }

    settleRetry('succeeded');

    parseRateLimitHeaders(response.headers, this.providerId);

    // ── Read response (streaming or non-streaming) ────────────────────────────
    let text = '';
    let streamState = createTextResponseState(metadata => this.validateObservedRouterFrame(metadata));
    let bufferedResponse: unknown;

    if (isStreaming && !response.body) {
      const error = new Error(`[${this.providerId}] Streaming response had no body.`);
      notifyPhase('provider_error', response.status, 'missing_stream_body');
      notifyCompleted('failed', null, '', null, null, null, this.maxTokens, {
        actualAttempt: lastAttempt,
        details: { status: response.status, message: error.message },
        failureStage: 'stream',
      });
      throw error;
    }

    if (isStreaming) {
      const streamIdleTimeoutMs = this.getStreamIdleTimeoutMs();
      for (let streamAttempt = 0; streamAttempt <= streamMaxRetries; streamAttempt += 1) {
        const vcrRecorder = createVcrRecorder();
        let progressPhaseCount = 0;
        try {
          text = await readStreamingResponse(
            response,
            callbacks,
            streamIdleTimeoutMs,
            startedAt,
            streamState,
            vcrRecorder ?? undefined,
            () => notifyPhase('first_byte'),
            (bytes) => {
              if (progressPhaseCount < 32) {
                progressPhaseCount += 1;
                notifyPhase('stream_progress', undefined, `bytes=${bytes}`);
              }
            },
            signal,
            invocationDeadlineAt,
            requestTimeoutMs,
          );
          vcrRecorder?.close();
          break;
        } catch (error: unknown) {
          vcrRecorder?.close();
          if (
            !isStreamIdleTimeoutError(error) ||
            streamState.partialModelOutput ||
            streamState.finishReason !== null ||
            streamState.usage !== null ||
            streamAttempt >= streamMaxRetries
          ) {
            settleRetry(isAbortError(error) ? 'cancelled' : 'failed');
            const cancelled = isCallerCancelError(error, signal);
            const disposition = error instanceof TextResponseFinishError ? error.disposition : null;
            const protocolError = error instanceof ConflictingStreamFinishError ||
              error instanceof MalformedChatCompletionsResponseError || error instanceof ProviderModelIdentityError;
            if (disposition || protocolError) {
              notifyPhase('response_normalization_failed', undefined,
                disposition?.finishReason ?? (error instanceof ProviderModelIdentityError ? 'model_identity' :
                  error instanceof ConflictingStreamFinishError ? 'conflicting_finish' : 'malformed_sse'));
            } else {
              notifyPhase('provider_error', undefined, cancelled ? 'cancelled' : 'stream');
            }
            this.lastInvocationMetadata = buildStreamingInvocationMetadata(
              this.providerId, this.model, Date.now() - startedAt, streamState, sentOutputBudget,
            );
            notifyCompleted(
              'failed',
              streamState.observedModelId,
              text,
              streamState.upstreamProvider,
              streamState.routerMetadata,
              streamState.finishReason,
              this.maxTokens,
              {
                actualAttempt: lastAttempt,
                details: {
                  message: error instanceof Error ? error.message : String(error),
                  providerRequestId: providerRequestIdFromResponse(response),
                  ...(error instanceof TextProviderResponseError ? { apiErrorCode: error.apiErrorCode } : {}),
                },
                failureStage: disposition || protocolError ? 'response_normalization' : 'stream',
                interrupted: cancelled,
                providerFinishReason: streamState.providerFinishReason ?? null,
                ...(disposition ? { errorKind: disposition.errorKind } : {}),
                partialModelOutput: streamState.partialModelOutput,
                outputMaterial: streamState.outputReceipt,
              },
            );
            throw error;
          }
          if (callbacks?.onProgress) {
            callbacks.onProgress({ state: 'Retrying response', details: 'Stream idle timeout' });
          }
          const retryDelay = retryDelayMs(streamAttempt + 1);
          settleRetry('failed');
          campaignSession.settleUnknownOnOpenAdmission();
          retryAttempt = streamAttempt + 2;
          retryAttemptId = randomUUID();
          physicalAttemptId = retryAttemptId;
          callbacks?.onRetry?.({ provider: this.providerId, model: this.model, attempt: retryAttempt!, reason: 'stream_idle', backoff_ms: retryDelay, request_id: preparedRequest.request_id, attempt_id: retryAttemptId!, body_digest: preparedRequest.body_digest });
          try {
            await sleepInvocationRetryBackoff(
              retryDelay,
              invocationDeadlineAt,
              this.providerId,
              this.model,
              requestTimeoutMs,
              signal,
            );
          } catch (sleepErr) {
            if (isCallerCancelError(sleepErr, signal)) {
              settleRetry('cancelled');
              notifyPhase('provider_error', undefined, 'cancelled');
              notifyCompleted('failed', streamState.observedModelId, text, streamState.upstreamProvider, streamState.routerMetadata, streamState.finishReason, this.maxTokens, {
                actualAttempt: lastAttempt,
                details: { message: `[${this.providerId}] Request cancelled` },
                failureStage: 'request',
                partialModelOutput: streamState.partialModelOutput,
                outputMaterial: streamState.outputReceipt,
              });
              throw sleepErr;
            }
            if (isInvocationTimeoutError(sleepErr)) {
              settleRetry('failed');
              notifyPhase('provider_error', undefined, 'timeout');
              notifyCompleted('failed', streamState.observedModelId, text, streamState.upstreamProvider, streamState.routerMetadata, streamState.finishReason, this.maxTokens, {
                actualAttempt: lastAttempt,
                details: { message: sleepErr instanceof Error ? sleepErr.message : String(sleepErr) },
                failureStage: 'stream',
                partialModelOutput: streamState.partialModelOutput,
                outputMaterial: streamState.outputReceipt,
              });
              throw sleepErr;
            }
            if (isAbortError(sleepErr)) {
              settleRetry('cancelled');
              notifyPhase('provider_error', undefined, 'timeout');
              notifyCompleted('failed', streamState.observedModelId, text, streamState.upstreamProvider, streamState.routerMetadata, streamState.finishReason, this.maxTokens, {
                actualAttempt: lastAttempt,
                details: { message: sleepErr instanceof Error ? sleepErr.message : String(sleepErr) },
                failureStage: 'stream',
                partialModelOutput: streamState.partialModelOutput,
                outputMaterial: streamState.outputReceipt,
              });
              throw sleepErr;
            }
            throw sleepErr;
          }
          if (!canDispatchPhysicalRequest(invocationDeadlineAt)) {
            const timeoutError = new Error(invocationTimeoutMessage(this.providerId, this.model, requestTimeoutMs));
            settleRetry('failed');
            notifyPhase('provider_error', undefined, 'timeout');
            notifyCompleted('failed', streamState.observedModelId, text, streamState.upstreamProvider, streamState.routerMetadata, streamState.finishReason, this.maxTokens, {
              actualAttempt: lastAttempt,
              details: { message: timeoutError.message },
              failureStage: 'stream',
              partialModelOutput: streamState.partialModelOutput,
              outputMaterial: streamState.outputReceipt,
            });
            throw timeoutError;
          }
          const streamRetryBudgetMs = remainingInvocationBudgetMs(invocationDeadlineAt);
          const controller = new AbortController();
          const onStreamRetryAbort = linkExternalAbortSignal(controller, signal);
          const timeout = setTimeout(() => controller.abort(), streamRetryBudgetMs);
          lastAttempt += 1;
          try {
            notifyPhase('request_dispatched', undefined, `stream retry ${lastAttempt}`);
            response = await this.campaignPhysicalFetch(
              campaignSession,
              callbacks,
              preparedRequest,
              physicalAttemptId,
              this.apiUrl,
              {
                method: 'POST',
                redirect: this.getRequestRedirect(),
                signal: controller.signal,
                headers: {
                  ...this.getAuthenticationHeaders(),
                  'Content-Type': 'application/json',
                  ...this.getRequestHeadersExtras(),
                },
                body: requestBody,
              },
              callbacks?.runControl,
              inferenceId,
            );
          } catch (error) {
            if (!(error instanceof RunStoppedError)) {
              campaignSession.settleUnknownOnOpenAdmission();
            }
            settleRetry(signal?.aborted ? 'cancelled' : 'failed');
            notifyPhase('provider_error', undefined, signal?.aborted ? 'timeout' : 'transport');
            notifyCompleted('failed', streamState.observedModelId, text, streamState.upstreamProvider, null, null, this.maxTokens, {
              actualAttempt: lastAttempt,
              details: { message: error instanceof Error ? error.message : String(error) },
              failureStage: 'request',
              inferenceStarted: !(error instanceof RunStoppedError),
              partialModelOutput: streamState.partialModelOutput,
              outputMaterial: streamState.outputReceipt,
            });
            throw error;
          } finally {
            clearTimeout(timeout);
            if (signal && onStreamRetryAbort) {
              signal.removeEventListener('abort', onStreamRetryAbort);
            }
          }
          // Parse rate-limit headers on the retry response too — the widget needs fresh quota data.
          parseRateLimitHeaders(response.headers, this.providerId);
          if (!response.ok) {
            settleRetry('failed');
            let body = '';
            try {
              body = await readErrorBody(response, errorBodyReadOpts);
            } catch (err) {
              const errMessage = err instanceof Error ? err.message : String(err);
              const timedOut = isStreamIdleTimeoutError(err) || isProviderRequestDeadlineError(err)
                || isInvocationTimeoutError(err) || isAbortError(err);
              notifyPhase('provider_error', response.status, timedOut ? 'timeout' : 'stream_retry_http_error');
              notifyCompleted('failed', streamState.observedModelId, body, streamState.upstreamProvider, null, null, this.maxTokens, {
                actualAttempt: lastAttempt,
                details: {
                  status: response.status,
                  message: errMessage,
                  providerRequestId: providerRequestIdFromResponse(response),
                },
                failureStage: 'response',
                partialModelOutput: streamState.partialModelOutput,
                outputMaterial: streamState.outputReceipt,
              });
              throw err;
            }
            notifyPhase('provider_error', response.status, 'stream_retry_http_error');
            notifyCompleted('failed', streamState.observedModelId, body, streamState.upstreamProvider, null, null, this.maxTokens, {
              actualAttempt: lastAttempt,
              details: {
                status: response.status,
                message: body,
                apiErrorCode: providerErrorCodeFromBody(body),
                providerRequestId: providerRequestIdFromResponse(response),
              },
              failureStage: 'response',
              partialModelOutput: streamState.partialModelOutput,
              outputMaterial: streamState.outputReceipt,
            });
            throw new ProviderHttpError(this.providerId, this.model, response.status, 'stream_retry', providerRequestIdFromResponse(response),
              `[${this.providerId}] HTTP ${response.status} during stream retry (${this.model})`, providerErrorCodeFromBody(body));
          }
          settleRetry('succeeded');
          // The next response belongs to a new physical attempt. Prelude
          // telemetry from the old response cannot identify or price it.
          streamState = createTextResponseState(metadata => this.validateObservedRouterFrame(metadata));
        }
      }
      this.lastInvocationMetadata = buildStreamingInvocationMetadata(
        this.providerId, this.model, Date.now() - startedAt, streamState, sentOutputBudget,
      );
    } else {
      let rawDataText = '';
      try {
        rawDataText = await readResponseBodyText(response, {
          idleTimeoutMs: this.getStreamIdleTimeoutMs(),
          deadlineAt: invocationDeadlineAt,
          requestTimeoutMs,
          ...(signal ? { signal } : {}),
          onFirstByte: () => { notifyPhase('first_byte'); },
        });
        bufferedResponse = JSON.parse(rawDataText) as unknown;
      } catch (err) {
        this.lastInvocationMetadata = buildInvocationMetadata(this.providerId, this.model, Date.now() - startedAt);
        if (isCallerCancelError(err, signal) || isAbortError(err)) {
          notifyPhase('provider_error', undefined, signal?.aborted ? 'cancelled' : 'timeout');
          notifyCompleted('failed', null, rawDataText, null, null, null, this.maxTokens, {
            actualAttempt: lastAttempt,
            details: { message: err instanceof Error ? err.message : String(err) },
            failureStage: 'stream',
            partialModelOutput: rawDataText.length > 0,
            outputMaterial: rawDataText,
          });
          throw err;
        }
        if (isStreamIdleTimeoutError(err) || isProviderRequestDeadlineError(err)) {
          notifyPhase('provider_error', undefined, 'timeout');
          notifyCompleted('failed', null, rawDataText, null, null, null, this.maxTokens, {
            actualAttempt: lastAttempt,
            details: { message: err instanceof Error ? err.message : String(err) },
            failureStage: 'stream',
            partialModelOutput: rawDataText.length > 0,
            outputMaterial: rawDataText,
          });
          throw err instanceof Error ? err : new Error(String(err));
        }
        notifyPhase('provider_error', undefined, 'response_parse');
        notifyPhase('response_normalization_failed', undefined, 'response_parse');
        notifyCompleted('failed', null, rawDataText, null, null, null, this.maxTokens, {
          actualAttempt: lastAttempt,
          details: { message: err instanceof Error ? err.message : String(err) },
          failureStage: 'response_normalization',
          outputMaterial: rawDataText,
        });
        throw buildStructuredOutputError({
          failure_kind: 'failed_to_parse_api_json',
          provider: this.providerId,
          model: this.model,
          message: `[${this.providerId}] Failed to parse API response as JSON: ${String(err)}`,
          raw_output: rawDataText,
          cause: err instanceof Error ? err : undefined,
        });
      }
    }

    if (isStreaming) notifyPhase('stream_completed');
    try {
      if (!isStreaming) {
        text = readBufferedTextResponse(bufferedResponse, streamState).text;
        recordStreamingOutput(streamState, 'text', text);
        this.lastInvocationMetadata = buildStreamingInvocationMetadata(
          this.providerId, this.model, Date.now() - startedAt, streamState, sentOutputBudget,
        );
      }
      this.validateObservedModelId(streamState.observedModelId);
      this.validateObservedUpstream(streamState.upstreamProvider);
      this.validateObservedRouterMetadata(streamState.routerMetadata, streamState.observedModelId, streamState.upstreamProvider);
      if (!isStreaming && (streamState.finishReason !== null || text.trim())) {
        assertTextResponseFinish(streamState.finishReason, `[${this.providerId}]`);
      }
      if (!text.trim()) {
        throw buildStructuredOutputError({
          failure_kind: 'empty_response',
          provider: this.providerId,
          model: this.model,
          message: `[${this.providerId}] Empty response from model "${this.model}".`,
          raw_output: text,
        });
      }
      notifyPhase('response_normalized');
      notifyCompleted('delivered', streamState.observedModelId, text, streamState.upstreamProvider, streamState.routerMetadata, streamState.finishReason, this.maxTokens, {
        providerFinishReason: streamState.providerFinishReason ?? null,
      });
    } catch (error) {
      const disposition = error instanceof TextResponseFinishError ? error.disposition : null;
      const providerError = error instanceof TextProviderResponseError ? error : null;
      if (!isStreaming) {
        this.lastInvocationMetadata = buildStreamingInvocationMetadata(
          this.providerId, this.model, Date.now() - startedAt, streamState, sentOutputBudget,
        );
      }
      notifyPhase('response_normalization_failed', undefined, 'response_incomplete_or_invalid');
      notifyCompleted('failed', streamState.observedModelId, text, streamState.upstreamProvider, streamState.routerMetadata, streamState.finishReason, this.maxTokens, {
        actualAttempt: lastAttempt,
        details: {
          message: error instanceof Error ? error.message : String(error),
          ...(providerError ? { apiErrorCode: providerError.apiErrorCode } : {}),
        },
        failureStage: 'response_normalization',
        partialModelOutput: streamState.partialModelOutput,
        outputMaterial: streamState.outputReceipt,
        providerFinishReason: streamState.providerFinishReason ?? null,
        ...(providerError ? { errorKind: 'provider' } : disposition ? { errorKind: disposition.errorKind } : {}),
      });
      throw error;
    }
    return { text, startedAt, streamState };
  }

  async execute<T>(
    prompt: string,
    schema: ZodType<T, unknown>,
    callbacks?: RunnerCallbacks,
    systemPrompt?: string,
    signal?: AbortSignal,
  ): Promise<T> {
    const { text, startedAt, streamState } = await this._executeRequest(
      prompt,
      callbacks,
      systemPrompt ?? this.structuredSystemPrompt,
      signal,
      true,
    );

    if (callbacks?.onProgress) {
      callbacks.onProgress({ state: 'Validating response' });
    }
    const validationStartedAt = Date.now();

    if (!text.trim()) {
      throw buildStructuredOutputError({
        failure_kind: 'empty_response',
        provider: this.providerId,
        model: this.model,
        message: `[${this.providerId}] Empty response from model "${this.model}".`,
        raw_output: text,
      });
    }

    // ── JSON extraction + Zod validation ─────────────────────────────────────
    let parsed: unknown;
    try {
      parsed = extractJson(text);
    } catch (err) {
      throw buildStructuredOutputError({
        failure_kind: 'invalid_json',
        provider: this.providerId,
        model: this.model,
        message:
          `[${this.providerId}] invalid json (${this.model}): ` +
          `${err instanceof Error ? err.message : String(err)}`,
        raw_output: text,
        cause: err instanceof Error ? err : undefined,
      });
    }

    const result = schema.safeParse(parsed);
    const validationMs = Date.now() - validationStartedAt;

    this.lastInvocationMetadata = buildInvocationMetadata(
      this.providerId,
      this.model,
      Date.now() - startedAt,
      streamState.usage ?? undefined,
      streamState.ttftMs,
      streamState.generationMs,
      validationMs,
      streamState.observedModelId ?? this.lastInvocationMetadata?.observed_model_id ?? null,
      streamState.upstreamProvider ?? this.lastInvocationMetadata?.upstream_provider ?? null,
      streamState.routerMetadata,
      streamState.finishReason,
      this.maxTokens,
    );

    if (!result.success) {
      throw buildStructuredOutputError({
        failure_kind: 'zod_validation_failed',
        provider: this.providerId,
        model: this.model,
        message: `[${this.providerId}] Zod validation failed (${this.model}):\n${result.error.toString()}`,
        raw_output: text,
        parsed_json: parsed,
        zod_issues: result.error,
      });
    }

    return result.data;
  }

  /**
   * Execute with raw text output — no JSON extraction, no Zod validation.
   * Returns the model's natural-language response as a plain string.
   *
   * Used by chat mode (conversational answers) where structured JSON
   * output is neither needed nor appropriate for smaller models that
   * don't reliably produce JSON matching {@link AskAnswerSchema}.
   *
   * Still tracks token usage via {@link getLastInvocationMetadata} for
   * cost display.
   */
  async executeRaw(
    prompt: string,
    callbacks?: RunnerCallbacks,
    systemPrompt?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const { text } = await this._executeRequest(
      prompt,
      callbacks,
      systemPrompt ?? CHAT_SYSTEM_PROMPT,
      signal,
    );

    if (!text.trim()) {
      throw buildStructuredOutputError({
        failure_kind: 'empty_response',
        provider: this.providerId,
        model: this.model,
        message: `[${this.providerId}] Empty response from model "${this.model}".`,
        raw_output: text,
      });
    }

    return text;
  }

  /** #1 Async generator: yields text chunks as they arrive from the SSE stream.
   *  Wraps the existing callback infrastructure through a push-based queue. */
  async *executeRawStream(
    prompt: string,
    systemPrompt?: string,
    signal?: AbortSignal,
    callbacks?: RunnerCallbacks,
  ): AsyncGenerator<string, void, undefined> {
    const chunks: string[] = [];
    let pending: (() => void) | null = null;
    let finished = false;
    let error: Error | null = null;
    const lane = new AbortController();
    const detachLane = signal ? linkExternalAbortSignal(lane, signal) : undefined;

  try {
    const execPromise = this._executeRequest(
      prompt,
      {
        ...callbacks,
        onChunk: (chunk: string) => {
          chunks.push(chunk);
          pending?.();
        },
      },
      systemPrompt ?? CHAT_SYSTEM_PROMPT,
      lane.signal,
    );

    execPromise
      .then(
        () => {
          finished = true;
          pending?.();
        },
        (err: unknown) => {
          error = err instanceof Error ? err : new Error(String(err));
          finished = true;
          pending?.();
        },
      )
      .catch(() => {});

    while (!finished) {
      while (chunks.length > 0) {
        yield chunks.shift()!;
      }
      if (!finished) {
        await new Promise<void>((r) => {
          pending = r;
        });
      }
    }

    // Drain remaining chunks
    while (chunks.length > 0) {
      yield chunks.shift()!;
    }

    if (error) throw error;
    // Track usage from the completed request
    await execPromise; // ensure metadata is populated
  } finally {
    if (!finished) lane.abort();
    if (detachLane && signal) signal.removeEventListener('abort', detachLane);
  }
  }
}

