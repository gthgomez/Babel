/**
 * OpenRouter API runner — OpenAI-compatible endpoint.
 *
 * OpenRouter (https://openrouter.ai) is a unified API gateway for hundreds of
 * LLMs. Its chat-completions endpoint is OpenAI-compatible, so we reuse the
 * full OpenAiCompatibleRunner implementation and only override the API URL and
 * API-key source.
 *
 * Usage:
 *   OPENROUTER_API_KEY=sk-or-v1-...  // in babel-cli/.env
 */

import { OpenAiCompatibleRunner } from './protocol/openai-chat-completions.js';
import { ProviderModelIdentityError } from './providerResponseStream.js'
import { OPENROUTER_BASE_URL } from './providerEndpoint.js'
import { applyCampaignOpenRouterWireBody } from '../eval/campaign-openrouter-wire.js'
import { isCampaignQualifiedModelRoute } from '../eval/campaign-qualified-routes.js'
import { CampaignRouteUnsupportedError } from './campaignDispatchGate.js'
import type { RunnerCallbacks } from './base.js'
import type { RunnerInvocationMetadata } from './base.js';
import {
  isPinnedOpenRouterDeepSeekModelId,
  LIVE_OPENROUTER_MODEL_ID,
} from '../modelPolicy.js';
import type { ProviderRoutingPolicy, ResolvedExecutionEnvelope } from '../intelligence/types.js';
import { assertOpenRouterModelIdentity, normalizeOpenRouterExecutionObservation, validateOpenRouterExecutionObservation } from '../intelligence/routing.js';
import {
  reasoningEffortCapability,
  reasoningEffortReceiptFields,
  resolveReasoningEffort,
  type ResolvedReasoningEffort,
} from './reasoningEffort.js';

export interface OpenRouterRoutingPolicy extends ProviderRoutingPolicy {}

export class OpenRouterApiRunner extends OpenAiCompatibleRunner {
  private readonly environment: NodeJS.ProcessEnv;
  private readonly explicitReasoningEffort: string | undefined;
  private legacyReasoningEffort: ResolvedReasoningEffort | null = null;
  private lastReasoningEffortReceipt: ReturnType<typeof reasoningEffortReceiptFields> | null = null;

  protected override get apiUrl(): string {
    return `${OPENROUTER_BASE_URL}/chat/completions`;
  }

  constructor(
    model: string,
    sampling: { maxTokens?: number; temperature?: number } = {},
    credential: {
      apiKeyEnvVar?: string;
      contextWindowTokens?: number;
      explicitCredential?: string;
      env?: NodeJS.ProcessEnv;
      executionEnvelope?: ResolvedExecutionEnvelope;
      requireExactModelId?: boolean;
      /** Explicit per-invocation effort; defaults to BABEL_REASONING_EFFORT. */
      reasoningEffort?: string;
    } = {},
  ) {
    super(model, credential.apiKeyEnvVar ?? 'OPENROUTER_API_KEY', sampling, {
      provider: 'openrouter',
      ...(credential.contextWindowTokens ? { contextWindowTokens: credential.contextWindowTokens } : {}),
      ...(credential.explicitCredential
        ? { explicitCredential: credential.explicitCredential }
        : {}),
      ...(credential.env ? { env: credential.env } : {}),
      ...(credential.executionEnvelope ? { executionEnvelope: credential.executionEnvelope } : {}),
      ...(credential.requireExactModelId ? { requireExactModelId: true } : {}),
    });
    this.environment = credential.env ?? process.env;
    this.explicitReasoningEffort = credential.reasoningEffort;
  }

  protected override sealCampaignWireBody(body: Record<string, unknown>, callbacks?: RunnerCallbacks): Record<string, unknown> {
    if (callbacks?.campaignMeter && !isCampaignQualifiedModelRoute('openrouter', this.model)) {
      throw new CampaignRouteUnsupportedError()
    }
    const sealedBody = callbacks?.campaignMeter ? applyCampaignOpenRouterWireBody(body, this.model) : body
    const reasoning = this.executionEnvelope?.reasoning
    const resolved = reasoning
      ? { requested: reasoning.requestedEffort ?? null, normalized: reasoning.effectiveEffort ?? null }
      : this.legacyReasoningEffort
    const sent = typeof sealedBody.reasoning_effort === 'string' ? sealedBody.reasoning_effort : null
    this.lastReasoningEffortReceipt = resolved ? reasoningEffortReceiptFields(resolved, sent) : null
    this.legacyReasoningEffort = null
    return sealedBody
  }

  protected override getRequestBodyExtras(): Record<string, unknown> {
    if (this.executionEnvelope) return {};
    const requested = this.explicitReasoningEffort ?? this.environment['BABEL_REASONING_EFFORT'];
    const effort = resolveReasoningEffort(
      requested,
      reasoningEffortCapability('openrouter', this.model),
    );
    if (effort.resolution === 'unknown' || effort.resolution === 'unsupported') {
      throw new Error(effort.reason ?? 'Reasoning effort is not supported for this route.');
    }
    this.legacyReasoningEffort = effort;
    const effortExtras: Record<string, unknown> = effort.wireValue === undefined
      ? {}
      : { reasoning_effort: effort.wireValue };
    const allowFallbacks = this.environment['BABEL_OPENROUTER_ALLOW_FALLBACKS'];
    const requireParameters = this.environment['BABEL_OPENROUTER_REQUIRE_PARAMETERS'];
    const order = this.environment['BABEL_OPENROUTER_PROVIDER_ORDER']
      ?.split(',')
      .map((provider) => provider.trim())
      .filter((provider) => provider.length > 0);
    if (allowFallbacks === undefined && requireParameters === undefined && !order?.length) {
      return effortExtras;
    }
    return {
      ...effortExtras,
      provider: {
        ...(allowFallbacks !== undefined ? { allow_fallbacks: allowFallbacks !== '0' } : {}),
        ...(requireParameters !== undefined ? { require_parameters: requireParameters === '1' } : {}),
        ...(order?.length ? { order } : {}),
      },
    };
  }

  protected override getRequestHeadersExtras(): Record<string, string> {
    // Router metadata is content-free and exposes the selected upstream,
    // attempts, and routing strategy for post-run causal analysis.
    if (this.executionEnvelope && !this.executionEnvelope.routing.metadataEnabled) return {};
    return { 'X-OpenRouter-Metadata': 'enabled' };
  }

  override getLastInvocationMetadata(): RunnerInvocationMetadata | null {
    const metadata = super.getLastInvocationMetadata();
    if (!metadata) return metadata;
    return {
      ...metadata,
      provider: 'openrouter',
      ...this.lastReasoningEffortReceipt,
    };
  }

  getPinnedModelId(): string { return this.model; }

  /** Cache identity includes the selected route's explicit attribution contract. */
  get explicitlyRequiresExactModelId(): boolean {
    return this.requireExactModelId || this.executionEnvelope?.mode === 'benchmark_strict' ||
      isPinnedOpenRouterDeepSeekModelId(this.model);
  }

  protected override validateObservedModelId(observedModelId: string | null): void {
    if (this.requireExactModelId && observedModelId !== this.model) {
      throw new ProviderModelIdentityError('[LIVE_MODEL_POLICY] OpenRouter response model mismatch: expected the requested exact model.');
    }
    if (this.executionEnvelope?.mode === 'benchmark_strict') {
      if (observedModelId === null) {
        throw new ProviderModelIdentityError('[LIVE_MODEL_POLICY] Strict OpenRouter execution omitted observed model identity.')
      }
      if (observedModelId !== this.executionEnvelope.model.resolved) {
        throw new ProviderModelIdentityError(
          `[LIVE_MODEL_POLICY] Strict OpenRouter execution observed model "${observedModelId}" ` +
            `but expected "${this.executionEnvelope.model.resolved}".`,
        )
      }
      return
    }
    const isExactExperimentalRoute =
      this.model === LIVE_OPENROUTER_MODEL_ID || isPinnedOpenRouterDeepSeekModelId(this.model);
    if (!isExactExperimentalRoute) return;
    if (observedModelId === null) {
      throw new ProviderModelIdentityError(
        '[LIVE_MODEL_POLICY] OpenRouter exact GLM response omitted observed model identity; ' +
          'refusing to certify an unidentifiable provider response.',
      );
    }
    if (observedModelId !== this.model) {
      throw new ProviderModelIdentityError(
        `[LIVE_MODEL_POLICY] OpenRouter observed model "${observedModelId}" ` +
          `but the exact GLM route sent "${this.model}"; refusing model substitution.`,
      );
    }
  }

  protected override validateObservedUpstream(upstreamProvider: string | null): void {
    if (!this.executionEnvelope || this.executionEnvelope.mode !== 'benchmark_strict') return;
    if (!upstreamProvider) {
      throw new Error('[LIVE_MODEL_POLICY] Strict OpenRouter execution omitted observed upstream identity.');
    }
    if (
      this.executionEnvelope.provider.upstream &&
      upstreamProvider !== this.executionEnvelope.provider.upstream
    ) {
      throw new Error(
        `[LIVE_MODEL_POLICY] Strict OpenRouter execution observed upstream "${upstreamProvider}" ` +
          `but expected "${this.executionEnvelope.provider.upstream}".`,
      );
    }
  }

  protected override validateObservedRouterFrame(routerMetadata: unknown): void {
    if (this.explicitlyRequiresExactModelId || this.model === LIVE_OPENROUTER_MODEL_ID) {
      try {
        assertOpenRouterModelIdentity(this.model, routerMetadata)
      } catch {
        throw new ProviderModelIdentityError('[LIVE_MODEL_POLICY] OpenRouter routing metadata contradicts the requested exact model.')
      }
    }
  }

  protected override validateObservedRouterMetadata(
    routerMetadata: unknown,
    observedModelId: string | null,
    upstreamProvider: string | null,
  ): void {
    this.validateObservedRouterFrame(routerMetadata)
    if (!this.executionEnvelope || this.executionEnvelope.mode !== 'benchmark_strict') return;
    const observation = normalizeOpenRouterExecutionObservation({
      requestedModel: this.executionEnvelope.model.requested,
      resolvedModel: this.executionEnvelope.model.resolved,
      requestedProviderPolicy: this.executionEnvelope.routing,
      response: {
        model: observedModelId ?? undefined,
        provider: upstreamProvider ?? undefined,
        openrouter_metadata: routerMetadata,
      },
      routerMetadataRequired: true,
    });
    const validation = {
      mode: this.executionEnvelope.mode,
      observation,
      ...(this.executionEnvelope.provider.upstream === undefined
        ? {}
        : { requestedUpstream: this.executionEnvelope.provider.upstream }),
    } as const;
    validateOpenRouterExecutionObservation(validation);
  }
}
