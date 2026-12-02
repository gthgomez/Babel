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
import { OPENROUTER_BASE_URL } from './providerEndpoint.js'
import { applyCampaignOpenRouterWireBody } from '../eval/campaign-openrouter-wire.js'
import { isCampaignQualifiedModelRoute } from '../eval/campaign-qualified-routes.js'
import { CampaignRouteUnsupportedError } from './campaignDispatchGate.js'
import type { RunnerCallbacks } from './base.js'
import type { RunnerInvocationMetadata } from './base.js';
import {
  isOpenRouterDeepSeekLiveModelId,
  LIVE_OPENROUTER_MODEL_ID,
} from '../modelPolicy.js';
import type { ProviderRoutingPolicy, ResolvedExecutionEnvelope } from '../intelligence/types.js';
import { normalizeOpenRouterExecutionObservation, validateOpenRouterExecutionObservation } from '../intelligence/routing.js';
import {
  normalizeReasoningEffort,
  reasoningEffortCapability,
  reasoningEffortReceiptFields,
  resolveReasoningEffort,
  type ResolvedReasoningEffort,
} from './reasoningEffort.js';

export interface OpenRouterRoutingPolicy extends ProviderRoutingPolicy {}

export class OpenRouterApiRunner extends OpenAiCompatibleRunner {
  private readonly environment: NodeJS.ProcessEnv;
  private readonly requireExactModelId: boolean;
  private readonly explicitReasoningEffort: string | undefined;
  private lastReasoningEffort: ResolvedReasoningEffort | null = null;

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
    });
    this.environment = credential.env ?? process.env;
    this.requireExactModelId = credential.requireExactModelId === true;
    this.explicitReasoningEffort = credential.reasoningEffort;
  }

  protected override sealCampaignWireBody(body: Record<string, unknown>, callbacks?: RunnerCallbacks): Record<string, unknown> {
    if (!callbacks?.campaignMeter) return body
    if (!isCampaignQualifiedModelRoute('openrouter', this.model)) throw new CampaignRouteUnsupportedError()
    return applyCampaignOpenRouterWireBody(body, this.model)
  }

  protected override getRequestBodyExtras(): Record<string, unknown> {
    const requested = this.explicitReasoningEffort ?? this.environment['BABEL_REASONING_EFFORT'];
    if (this.executionEnvelope) {
      const effective = this.executionEnvelope.reasoning.effectiveEffort;
      const envelopeResolution = this.executionEnvelope.reasoning.resolution;
      this.lastReasoningEffort = {
        requested: requested === undefined ? null : normalizeReasoningEffort(requested),
        normalized: effective ?? null,
        resolution: envelopeResolution === 'pass' ? 'pass'
          : envelopeResolution === 'translated' || envelopeResolution === 'clamped' ? 'translated'
            : envelopeResolution === 'omitted' ? 'omitted' : 'unsupported',
        ...(effective === undefined ? {} : { wireValue: effective }),
      };
      return {};
    }
    this.lastReasoningEffort = resolveReasoningEffort(
      requested,
      reasoningEffortCapability('openrouter', this.model),
    );
    if (this.lastReasoningEffort.resolution === 'unknown' ||
        this.lastReasoningEffort.resolution === 'unsupported') {
      throw new Error(this.lastReasoningEffort.reason ?? 'Reasoning effort is not supported for this route.');
    }
    const effortExtras: Record<string, unknown> = this.lastReasoningEffort.wireValue === undefined
      ? {}
      : { reasoning_effort: this.lastReasoningEffort.wireValue };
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
      ...(this.lastReasoningEffort
        ? reasoningEffortReceiptFields(this.lastReasoningEffort)
        : {}),
    };
  }

  getPinnedModelId(): string { return this.model; }

  protected override validateObservedModelId(observedModelId: string | null): void {
    if (this.requireExactModelId && observedModelId !== this.model) {
      throw new Error('[LIVE_MODEL_POLICY] OpenRouter response model mismatch: expected the requested exact model.');
    }
    if (this.executionEnvelope?.mode === 'benchmark_strict') {
      if (observedModelId === null) {
        throw new Error('[LIVE_MODEL_POLICY] Strict OpenRouter execution omitted observed model identity.')
      }
      if (observedModelId !== this.executionEnvelope.model.resolved) {
        throw new Error(
          `[LIVE_MODEL_POLICY] Strict OpenRouter execution observed model "${observedModelId}" ` +
            `but expected "${this.executionEnvelope.model.resolved}".`,
        )
      }
      return
    }
    const isExactExperimentalRoute =
      this.model === LIVE_OPENROUTER_MODEL_ID || isOpenRouterDeepSeekLiveModelId(this.model);
    if (!isExactExperimentalRoute) return;
    if (observedModelId === null) {
      throw new Error(
        '[LIVE_MODEL_POLICY] OpenRouter exact GLM response omitted observed model identity; ' +
          'refusing to certify an unidentifiable provider response.',
      );
    }
    if (observedModelId !== this.model) {
      throw new Error(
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

  protected override validateObservedRouterMetadata(
    routerMetadata: unknown,
    observedModelId: string | null,
    upstreamProvider: string | null,
  ): void {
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
