import { selectedConnectionModel } from './connectionSettings.js';
import { assertFiniteBudgetSupported } from '../config/laneBudget.js';
import { createProviderRunner, type ProviderEngine } from '../runners/providerEngine.js'
import { isProviderId } from '../runners/providerRegistry.js'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

import { BABEL_RUNS_DIR, BABEL_ROOT } from '../cli/constants.js';
import { EvidenceBundle } from '../evidence.js';
import {
  beginLiteEvidenceSession,
  resolveLiteRepoRoot,
  writeLiteManifest,
  writeLiteRequest,
} from '../agent/liteArtifacts.js';
import { writeLiteTextArtifact } from '../lite/artifacts.js';
import { runWithPrimaryOnlyFallback } from '../execute.js';
import { withOpenCodeGoReadTask, type OpenCodeGoReadTask } from '../agent/lanes/openCodeGoReadTask.js';
import { OpenCodeGoError } from '../runners/openCodeGoApi.js';
import {
  LIVE_OPENROUTER_DEEPSEEK_BACKEND_KEYS,
  resolveFamilyModelPolicy,
  resolveModelByKey,
  resolveModelPolicyBackendKey,
  resolveOpenRouterDeepSeekBackendKey,
  resolveOpenRouterDeepSeekModelId,
  loadModelPolicyConfig,
  type ResolvedModelPolicy,
} from '../modelPolicy.js';
import type { RunnerInvocationMetadata } from '../runners/base.js';
import {
  AskAnswerSchema,
  EMPTY_ASK_ANSWER_MESSAGE,
  type AskAnswer,
} from '../schemas/agentContracts.js';
import { globalCostTracker, type SessionUsageSummary } from './costTracker.js';
import { buildCostLedger, COST_LEDGER_FILENAME, usageSummaryFromCostLedger } from './costLedger.js';
import { logDetail, BabelEventBus } from '../pipeline/logging.js';
import { readLiteProjectContext } from './liteProjectContext.js';
import { targetBasename } from './targetResolver.js';
import { runLitePlan } from '../agent/provider/textProviderLane.js';
import {
  buildReadOnlyToolContext,
  mergeDiscoveryAndSynthesisSessionSteps,
  runReadOnlyAgentLoop,
} from '../agent/lanes/readOnlyAgentLoop.js';
import type { SessionLoopStepPayload } from '../agent/sessionLoop.js';
import type { SmallFixProvider } from './smallFix.js';
import type { LiteToolStreamSink } from '../ui/liteToolStream.js';

export interface RunAskAnswerPathOptions {
  task: string;
  project?: string;
  projectRoot?: string;
  workspaceRoot?: string | null;
  provider?: SmallFixProvider;
  freshOpenCodeGoReadTask?: boolean;
  signal?: AbortSignal;
  model?: string;
  modelTier?: string;
  allowExpensive?: boolean;
  showModelPolicy?: boolean;
  onChunk?: (chunk: string) => void;
  onStreamReset?: () => void;
  toolStream?: LiteToolStreamSink;
  /** System-level project context (e.g. CLAUDE.md + AGENTS.md loaded at startup). */
  systemContext?: string;
  /** Event bus for routing log messages and streaming chunks conversationally. */
  eventBus?: BabelEventBus;
}

export interface AskAnswerPathResult {
  status: AskAnswer['status'];
  answer: AskAnswer;
  runDir: string;
  usageSummary: SessionUsageSummary;
  sessionLoopSteps: SessionLoopStepPayload[];
  modelPolicy?: ResolvedModelPolicy;
}

interface RecoverableRunError extends Error {
  runDir: string;
  supportPath: string;
  nextCommand: string;
  recoverable?: false;
}

function goReadFailure(error: unknown): { code: string; action: string } {
  const code = error instanceof OpenCodeGoError ? error.code : 'GO_READ_FAILED';
  switch (code) {
    case 'AUTH_FAILURE':
      return { code, action: 'Check the OpenCode Go API key for the selected connection, then start a new request.' };
    case 'MODEL_UNAVAILABLE':
      return { code, action: 'Choose an available OpenCode Go model before starting a new request.' };
    case 'GO_QUOTA_EXHAUSTED':
      return { code, action: 'Check the OpenCode Go quota and rate limit before starting a new request.' };
    default:
      return { code, action: 'Inspect the retained run evidence before starting a new OpenCode Go request.' };
  }
}

function askUsesLiveProvider(options: RunAskAnswerPathOptions): boolean {
  return (
    options.provider !== 'mock' &&
    process.env['BABEL_OFFLINE'] !== '1' &&
    process.env['BABEL_OFFLINE'] !== 'true' &&
    !process.argv.includes('--offline')
  );
}

/**
 * Shared ask-lane model resolution. Explicit configured backend keys resolve
 * through the same live-only model policy as ChatEngine, including the exact
 * experimental GLM/OpenRouter route. OpenCode remains an explicit opt-in.
 */
export function resolveAskModelPolicyWithLiveGate(
  options: Pick<
    RunAskAnswerPathOptions,
    'model' | 'modelTier' | 'allowExpensive'
  >,
  liveOnly: boolean,
  babelRoot: string = BABEL_ROOT,
): ResolvedModelPolicy | undefined {
  if (!options.model && !liveOnly) return undefined;
  const connection = options.model?.startsWith('connection/') ? options.model : selectedConnectionModel(options.model ? { model: options.model } : {});
  const selectedModel = connection ?? (liveOnly ? resolveOpenRouterDeepSeekBackendKey(options.model ?? '') ?? options.model : options.model);
  if (liveOnly && !selectedModel) throw new Error('SETUP_REQUIRED: Choose a provider and default model with babel-harness setup.');
  const backendKey = selectedModel
    ? resolveModelPolicyBackendKey(selectedModel, babelRoot)
    : undefined;
  const configuredEntry = backendKey
    ? loadModelPolicyConfig(babelRoot).config.models?.[backendKey]
    : undefined;
  const explicitDirectRequest = Boolean(backendKey);
  const explicitOpenCodeRequest = configuredEntry?.provider === 'opencode';
  if (explicitDirectRequest && backendKey) {
    return resolveModelByKey({
      key: backendKey,
      ...(explicitOpenCodeRequest ? {} : { liveOnly }),
      ...(options.allowExpensive === true ? { allowExpensive: true } : {}),
      babelRoot,
    });
  }
  return resolveFamilyModelPolicy({
    family: selectedModel ?? 'DeepSeek',
    ...(options.modelTier !== undefined
      ? { requestedTier: options.modelTier }
      : {}),
    ...(options.allowExpensive === true ? { allowExpensive: true } : {}),
    ...(explicitOpenCodeRequest ? {} : { liveOnly }),
    babelRoot,
  });
}

function taskMentionsTarget(task: string, projectRoot: string): boolean {
  const base = targetBasename(projectRoot).toLowerCase();
  return base.length > 0 && task.toLowerCase().includes(base.toLowerCase());
}

async function readProjectSummary(
  options: RunAskAnswerPathOptions,
): Promise<string> {
  if (!options.projectRoot) {
    return 'No project root was provided. Answer from the task text and Babel CLI context only.';
  }
  return readLiteProjectContext({
    projectRoot: options.projectRoot,
    ...(options.workspaceRoot !== undefined
      ? { workspaceRoot: options.workspaceRoot }
      : {}),
    task: options.task,
    maxCharsPerFile: 1800,
  });
}

export async function buildAskPrompt(
  options: RunAskAnswerPathOptions,
  toolObservations?: string,
): Promise<string> {
  const sections: string[] = [];

  sections.push(
    '# Babel Ask',
    '',
    'Answer the user in read-only mode. Do not propose file edits as completed work. Do not claim you inspected files unless evidence is included below.',
    'Return one JSON object that matches this shape exactly:',
    '{"schema_version":1,"status":"ANSWER_READY","summary":"one sentence","answer":"clear user-facing answer","facts":[],"assumptions":[],"evidence":[],"next":[]}',
    '',
    'Keep the answer concise and useful. Use `NEEDS_MORE_CONTEXT` only when the task cannot be answered responsibly from the provided context.',
    '',
    `Task: ${options.task}`,
    `Project: ${options.project ?? 'auto/unspecified'}`,
    `Target: ${options.projectRoot ? resolve(options.projectRoot) : 'auto/unspecified'}`,
    '',
    '# Available Context',
    await readProjectSummary(options),
  );

  if (toolObservations && toolObservations.trim().length > 0) {
    sections.push('', '# Runtime Tool Observations', toolObservations);
  }

  return sections.join('\n');
}

function hasAbsenceClaim(answer: AskAnswer): boolean {
  const text = `${answer.summary}\n${answer.answer}`.toLowerCase();
  return /\b(?:not\s+(?:recognized|found|mentioned|listed|present)|does\s+not\s+appear|no\s+mention|none\s+reference|absent)\b/.test(
    text,
  );
}

function summarizeTargetFromReadme(projectRoot: string): string | null {
  const readmePath = join(projectRoot, 'README.md');
  if (!existsSync(readmePath)) {
    return null;
  }
  try {
    const lines = readFileSync(readmePath, 'utf-8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('```'));
    const title = lines
      .find((line) => /^#\s+/.test(line))
      ?.replace(/^#+\s*/, '');
    const description = lines.find(
      (line) =>
        !line.startsWith('#') &&
        !line.startsWith('|') &&
        !line.startsWith('- '),
    );
    if (title && description) {
      const cleanDescription = description.replace(/\*\*/g, '');
      const sentenceDescription = /^[AI]\b/.test(cleanDescription)
        ? `${cleanDescription.slice(0, 1).toLowerCase()}${cleanDescription.slice(1)}`
        : cleanDescription;
      return `${title} is ${sentenceDescription}`;
    }
    return title ?? description ?? null;
  } catch {
    return null;
  }
}

export function applyAskGroundingReview(
  answer: AskAnswer,
  options: RunAskAnswerPathOptions,
): {
  answer: AskAnswer;
  review: Record<string, unknown>;
} {
  const projectRoot = options.projectRoot ? resolve(options.projectRoot) : null;
  if (!projectRoot || !existsSync(projectRoot)) {
    return {
      answer,
      review: {
        schema_version: 1,
        status: 'not_applicable',
        reason: 'No local target root was available.',
      },
    };
  }

  const basenameMatch = taskMentionsTarget(options.task, projectRoot);
  const absenceClaim = hasAbsenceClaim(answer);
  const localSummary = summarizeTargetFromReadme(projectRoot);
  const contradiction =
    absenceClaim && (basenameMatch || localSummary !== null);
  if (!contradiction) {
    return {
      answer,
      review: {
        schema_version: 1,
        status: 'pass',
        target_root: projectRoot,
        local_evidence_count: 1,
      },
    };
  }

  const targetName = targetBasename(projectRoot);
  const repairedAnswer = localSummary
    ? `${localSummary}.`
    : `${targetName} exists at ${projectRoot}. Babel found local target evidence, so the prior absence claim was not reliable.`;
  return {
    answer: {
      ...answer,
      status: 'ANSWER_READY',
      summary: `${targetName} exists as the active target project`,
      answer: repairedAnswer,
      facts: [`${targetName} exists at ${projectRoot}.`, ...answer.facts],
      assumptions: answer.assumptions.filter(
        (assumption) =>
          !/absence|absent|not currently part|not recognized/i.test(assumption),
      ),
      evidence: [
        {
          source: 'local_target_evidence',
          summary: localSummary ?? `Directory exists at ${projectRoot}.`,
        },
        ...answer.evidence,
      ],
      next:
        answer.next.length > 0
          ? answer.next
          : ['Inspect the target README and project context for more detail.'],
    },
    review: {
      schema_version: 1,
      status: 'repaired',
      target_root: projectRoot,
      contradiction: 'unsupported_absence_claim',
      repaired_answer: true,
    },
  };
}

/**
 * Belt-and-suspenders safe parse for AskAnswerSchema. Never throws — if the
 * schema validation fails despite normalizeAskAnswer + .catch(), this
 * reconstructs a valid AskAnswer from whatever raw data is available.
 */
export function safeParseAskAnswer(raw: unknown): AskAnswer {
  const result = AskAnswerSchema.safeParse(raw);
  if (result.success) return result.data;
  const obj = (
    raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  ) as Record<string, unknown>;
  const summary =
    typeof obj['summary'] === 'string'
      ? obj['summary'].trim()
      : typeof obj['answer'] === 'string'
        ? obj['answer'].trim().slice(0, 200)
        : '';
  const answer =
    typeof obj['answer'] === 'string'
      ? obj['answer'].trim()
      : typeof obj['summary'] === 'string'
        ? obj['summary'].trim()
        : '';
  const usable = summary.length > 0 || answer.length > 0;
  return {
    schema_version: 1,
    status: usable ? 'ANSWER_READY' : 'ASK_FAILED',
    summary: usable ? (summary || answer.slice(0, 200)) : EMPTY_ASK_ANSWER_MESSAGE,
    answer: usable ? (answer || summary) : EMPTY_ASK_ANSWER_MESSAGE,
    facts: Array.isArray(obj['facts'])
      ? obj['facts'].filter((f): f is string => typeof f === 'string')
      : [],
    assumptions: Array.isArray(obj['assumptions'])
      ? obj['assumptions'].filter((a): a is string => typeof a === 'string')
      : [],
    evidence: Array.isArray(obj['evidence'])
      ? obj['evidence'].filter(
          (e): e is { source: string; summary: string } =>
            typeof e === 'object' &&
            e !== null &&
            typeof (e as Record<string, unknown>)['source'] === 'string' &&
            typeof (e as Record<string, unknown>)['summary'] === 'string',
        )
      : [],
    next: Array.isArray(obj['next'])
      ? obj['next'].filter((n): n is string => typeof n === 'string')
      : [],
  };
}

/**
 * Fail closed when a parsed Ask answer has no substantive text. The schema
 * normalizer already handles provider-native payloads; this guard protects
 * paths that construct an AskAnswer directly (and is idempotent).
 */
export function ensureUsableAskAnswer(answer: AskAnswer): AskAnswer {
  if (answer.status !== 'ANSWER_READY' || answer.answer.trim().length > 0) return answer;
  return {
    ...answer,
    status: 'ASK_FAILED',
    summary: answer.summary.trim() || EMPTY_ASK_ANSWER_MESSAGE,
    answer: EMPTY_ASK_ANSWER_MESSAGE,
  };
}

function writeLatestRunPointer(runDir: string, project?: string): void {
  const payload = `${JSON.stringify(
    {
      run_dir: runDir,
      project: project ?? 'global',
      created_at: new Date().toISOString(),
    },
    null,
    2,
  )}\n`;
  try {
    mkdirSync(BABEL_RUNS_DIR, { recursive: true });
    writeFileSync(join(BABEL_RUNS_DIR, '.latest.json'), payload, 'utf-8');
    if (project) {
      writeFileSync(
        join(BABEL_RUNS_DIR, `.latest.${project}.json`),
        payload,
        'utf-8',
      );
    }
  } catch (err) {
    logDetail(
      `[LATEST_RUN_WARNING] Failed to write latest pointers: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function appendDirectRunnerTelemetry(
  evidence: EvidenceBundle,
  metadata: RunnerInvocationMetadata | null,
  succeeded: boolean,
  errorSummary: string | null,
  provider: string,
  attempt = 1,
): void {
  const runnerName = `ask-direct-${provider}`;
  evidence.appendWaterfallLog({
    stage: 'ask',
    tier_succeeded: succeeded ? runnerName : null,
    tier_index: 0,
    attempts: attempt,
    tiers_skipped: [],
    cascade_reason: succeeded ? 'none' : 'failed',
    ts: new Date().toISOString(),
    attempts_detail: [
      {
        tier_name: runnerName,
        tier_index: 0,
        attempt,
        succeeded,
        error_summary: errorSummary,
        provider: metadata?.provider ?? provider,
        provider_model_id: metadata?.provider_model_id ?? null,
        latency_ms: metadata?.latency_ms ?? null,
        prompt_tokens: metadata?.prompt_tokens ?? null,
        completion_tokens: metadata?.completion_tokens ?? null,
        total_tokens: metadata?.total_tokens ?? null,
        prompt_cache_hit_tokens: metadata?.prompt_cache_hit_tokens ?? null,
        prompt_cache_miss_tokens: metadata?.prompt_cache_miss_tokens ?? null,
        estimated_cost_usd: metadata?.estimated_cost_usd ?? null,
        cost_precision: metadata?.cost_precision ?? null,
        pricing_source_url: metadata?.pricing_source_url ?? null,
        pricing_verified_at: metadata?.pricing_verified_at ?? null,
        input_cost_per_1m: metadata?.input_cost_per_1m ?? null,
        output_cost_per_1m: metadata?.output_cost_per_1m ?? null,
        input_cache_hit_cost_per_1m:
          metadata?.input_cache_hit_cost_per_1m ?? null,
        input_cache_miss_cost_per_1m:
          metadata?.input_cache_miss_cost_per_1m ?? null,
        ttft_ms: metadata?.ttft_ms ?? null,
        generation_ms: metadata?.generation_ms ?? null,
        validation_ms: metadata?.validation_ms ?? null,
      },
    ],
    total_latency_ms: metadata?.latency_ms ?? null,
    total_prompt_tokens: metadata?.prompt_tokens ?? null,
    total_completion_tokens: metadata?.completion_tokens ?? null,
    total_tokens: metadata?.total_tokens ?? null,
    total_estimated_cost_usd: metadata?.estimated_cost_usd ?? null,
  });
}

function makeRecoverableRunError(
  message: string,
  runDir: string,
  inspectOnly = false,
): RecoverableRunError {
  const error = new Error(message) as RecoverableRunError;
  error.runDir = runDir;
  error.supportPath = runDir;
  error.nextCommand = inspectOnly ? `babel continue "${runDir}" --inspect-only` : 'babel continue latest';
  if (inspectOnly) error.recoverable = false;
  return error;
}

function failureCodeForError(error: unknown): string {
  if (error instanceof OpenCodeGoError && error.code === 'MALFORMED_RESPONSE') return 'provider_schema_invalid';
  const message = error instanceof Error ? error.message : String(error);
  if (/timeout/i.test(message)) {
    return 'provider_timeout';
  }
  if (/zod|schema|invalid json|parse/i.test(message)) {
    return 'provider_schema_invalid';
  }
  return 'provider_request_failed';
}

function createAskRunner(modelPolicy: ResolvedModelPolicy, _liveOnly: boolean): ProviderEngine {
  if (!isProviderId(modelPolicy.provider)) throw new Error('Unsupported selected provider; refusing substitution.')
  return createProviderRunner({ provider: modelPolicy.provider, modelId: modelPolicy.providerModelId,
    ...(modelPolicy.contextWindow ? { contextWindowTokens: modelPolicy.contextWindow } : {}), ...(modelPolicy.authentication ? { authentication: modelPolicy.authentication } : {}), ...(modelPolicy.requestedOutputTokens ? { sampling: { maxTokens: modelPolicy.requestedOutputTokens } } : {}), ...(modelPolicy.apiKeyEnvVar ? { apiKeyEnvVar: modelPolicy.apiKeyEnvVar } : {}), ...(modelPolicy.baseUrl ? { baseUrl: modelPolicy.baseUrl } : {}) })
}

async function runDirectAsk(
  prompt: string,
  modelPolicy: ResolvedModelPolicy,
  evidence: EvidenceBundle,
  liveOnly: boolean,
  onChunk?: (chunk: string) => void,
): Promise<AskAnswer> {
  const provider = modelPolicy.provider;
  const runner = createAskRunner(modelPolicy, liveOnly);
  try {
    const callbacks = onChunk ? { onChunk } : undefined;
    const answer = await runner.execute(prompt, AskAnswerSchema, callbacks);
    const metadata = runner.getLastInvocationMetadata?.() ?? null;
    if (
      metadata?.provider_model_id &&
      metadata.prompt_tokens !== null &&
      metadata.completion_tokens !== null
    ) {
      globalCostTracker.trackUsage(
        metadata.provider_model_id,
        metadata.prompt_tokens,
        metadata.completion_tokens,
        metadata.prompt_cache_hit_tokens,
        metadata.prompt_cache_miss_tokens,
        undefined, true, metadata.provider, metadata.provider_reported_total_charge_usd,
      );
    }
    appendDirectRunnerTelemetry(evidence, metadata, true, null, provider);
    return answer;
  } catch (error: unknown) {
    appendDirectRunnerTelemetry(
      evidence,
      runner.getLastInvocationMetadata?.() ?? null,
      false,
      error instanceof Error ? error.message : String(error),
      provider,
    );
    throw error;
  }
}

function withAskReadTask(
  lane: string,
  options: RunAskAnswerPathOptions,
  run: (task?: OpenCodeGoReadTask) => Promise<AskAnswerPathResult>,
): Promise<AskAnswerPathResult> {
  if (!askUsesLiveProvider(options) || process.env['BABEL_LITE_OFFLINE'] === '1') {
    assertFiniteBudgetSupported(lane, options.projectRoot);
    return run();
  }
  const model = options.model?.startsWith('connection/') ? options.model
    : selectedConnectionModel(options.model ? { model: options.model } : {}, options.projectRoot);
  return withOpenCodeGoReadTask(lane, { ...options, ...(model ? { model } : {}) }, run);
}

function runGoAsk(
  prompt: string,
  task: OpenCodeGoReadTask,
  options: RunAskAnswerPathOptions,
  onChunk?: (chunk: string) => void,
  evidence?: EvidenceBundle,
): Promise<AskAnswer> {
  return runWithPrimaryOnlyFallback(prompt, AskAnswerSchema, {
    openCodeGoReadTask: task,
    model: task.model,
    stage: 'orchestrator',
    schemaName: 'AskAnswerSchema',
    maxCliAttempts: onChunk ? 1 : 2,
    ...(onChunk ? { onChunk } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.eventBus ? { eventBus: options.eventBus } : {}),
    ...(evidence ? { evidence } : {}),
  });
}

// ─── Fast path: single model call, no discovery loop ──────────────────────

function createFastPathErrorDir(task: string): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const slug = task
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 36);
  const unique = randomBytes(2).toString('hex');
  const dirName = `ask_fast_fail_${ts}_${unique}_${slug}`;
  const runDir = join(BABEL_RUNS_DIR, dirName);
  mkdirSync(runDir, { recursive: true });
  return runDir;
}

function writeFastPathErrorArtifacts(runDir: string, error: unknown, goFailure?: ReturnType<typeof goReadFailure>): void {
  try {
    const message = error instanceof Error ? error.message : String(error);
    const failureCode = goFailure?.code ?? failureCodeForError(error);
    writeFileSync(
      join(runDir, 'ask_failure_capsule.json'),
      JSON.stringify(
        {
          schema_version: 1,
          failure_capsule_id: `ask_fast_fail_${Date.now()}`,
          category: goFailure ? 'opencode_go_read_terminal' : failureCode,
          failure_code: failureCode,
          retryable: !goFailure,
          condition: message,
          next_recommended_operator_action: goFailure?.action ??
            'Retry with babel ask --deep <task> for the full discovery path.',
        },
        null,
        2,
      ) + '\n',
    );
    writeLatestRunPointer(runDir);
  } catch {
    // Don't mask the original error
  }
}

/**
 * Fast path for the ask-answer verb.
 *
 * Makes a single direct model call instead of running the multi-round
 * discovery loop (1-8 calls) + synthesis (1 call). Handles streaming,
 * grounding review, and cost tracking. Creates evidence artifacts ONLY
 * on error for debugging, eliminating ~15 JSON files per chat answer.
 *
 * The original `runAskAnswerPath()` is preserved for complex or deep tasks.
 */
export async function runAskAnswerFastPath(
  options: RunAskAnswerPathOptions,
): Promise<AskAnswerPathResult> {
  return withAskReadTask('Fast Ask compatibility lane', options, task => runAdmittedFastAsk(options, task));
}

async function runAdmittedFastAsk(
  options: RunAskAnswerPathOptions,
  goTask?: OpenCodeGoReadTask,
): Promise<AskAnswerPathResult> {
  const repoPath = resolveLiteRepoRoot(options.projectRoot);

  // Build prompt with project context — no discovery loop, no evidence session
  const prompt = await buildAskPrompt(options);

  // Resolve model policy if a specific model was requested
  const modelPolicy = resolveAskModelPolicyWithLiveGate(
    options,
    askUsesLiveProvider(options),
  );

  let answer: AskAnswer;
  let errorRunDir: string | null = null;
  const goEvidence = goTask ? EvidenceBundle.inMemory('AskAnswerSchema') : undefined;

  try {
    const isDirectApi =
Boolean(modelPolicy && isProviderId(modelPolicy.provider));

    if (goTask) {
      try {
        answer = await runGoAsk(prompt, goTask, options, options.onChunk, goEvidence);
      } catch (error: unknown) {
        if (!options.onChunk || failureCodeForError(error) !== 'provider_schema_invalid') throw error;
        options.onStreamReset?.();
        answer = await runGoAsk(prompt, goTask, options, undefined, goEvidence);
      }
    } else if (isDirectApi) {
      // Direct API call — structured JSON with schema validation
      const runner = createAskRunner(
        modelPolicy!,
        askUsesLiveProvider(options),
      );

      try {
        const callbacks = options.onChunk
          ? { onChunk: options.onChunk }
          : undefined;
        answer = await runner.execute(prompt, AskAnswerSchema, callbacks);
      } catch (error: unknown) {
        // Schema failure while streaming: retry without streaming
        if (
          options.onChunk &&
          failureCodeForError(error) === 'provider_schema_invalid'
        ) {
          options.onStreamReset?.();
          answer = await runner.execute(prompt, AskAnswerSchema, undefined);
        } else {
          throw error;
        }
      }

      // Track usage globally
      const metadata = runner.getLastInvocationMetadata?.() ?? null;
      if (
        metadata?.provider_model_id &&
        metadata.prompt_tokens !== null &&
        metadata.completion_tokens !== null
      ) {
        globalCostTracker.trackUsage(
          metadata.provider_model_id,
          metadata.prompt_tokens,
          metadata.completion_tokens,
          metadata.prompt_cache_hit_tokens,
          metadata.prompt_cache_miss_tokens,
          undefined, true, metadata.provider, metadata.provider_reported_total_charge_usd,
        );
      }
    } else {
      // Fallback: primary-only waterfall (handles mock/local/test providers)
      answer = await runWithPrimaryOnlyFallback(prompt, AskAnswerSchema, {
        stage: 'orchestrator',
        schemaName: 'AskAnswerSchema',
        maxCliAttempts: 1,
        ...(options.onChunk ? { onChunk: options.onChunk } : {}),
        ...(options.eventBus ? { eventBus: options.eventBus } : {}),
      });
    }
  } catch (error: unknown) {
    // Only create evidence artifacts on error — debugging support
    errorRunDir = createFastPathErrorDir(options.task);
    const goFailure = goTask ? goReadFailure(error) : undefined;
    writeFastPathErrorArtifacts(errorRunDir, error, goFailure);
    if (goEvidence) {
      const retained = EvidenceBundle.fromExistingRun(errorRunDir);
      for (const outcome of goEvidence.getWaterfallLogSnapshot()) retained.appendWaterfallLog(outcome);
      writeAskUsageEvidence(retained, options.task, goTask);
    }

    let message = error instanceof Error ? error.message : String(error);
    if (!goTask && (
      message.includes('deepseek') ||
      message.includes('DeepSeek') ||
      message.includes('DEEPSEEK_API_KEY')
    )) {
      const routeHint = modelPolicy?.provider === 'openrouter'
        ? 'OpenRouter DeepSeek request failed. Please check your OPENROUTER_API_KEY.'
        : 'Direct DeepSeek request failed. Please check the configured direct-provider credential.';
      message = `${message}\n\n[Recovery Hint] ${routeHint} Alternatively, run with babel ask --deep <task> for the full discovery path.`;
    } else if (!goTask) {
      message = `${message}\n\n[Recovery Hint] Fast ask path failed. Retry with babel ask --deep <task> for the full discovery path (includes automated backup routes).`;
    }
    if (goFailure) message += ` ${goFailure.action}`;
    throw makeRecoverableRunError(message, errorRunDir, Boolean(goFailure));
  }

  // Apply grounding review for structured JSON answers
  const grounding = applyAskGroundingReview(answer, {
    ...options,
    projectRoot: repoPath,
  });
  answer = ensureUsableAskAnswer(grounding.answer);

  const usageSummary = goTask ? globalCostTracker.getTaskSummary(goTask.ownerId) : globalCostTracker.getSessionSummary();

  return {
    status: answer.status,
    answer,
    runDir: errorRunDir ?? '', // Empty string on success — no artifacts created
    usageSummary,
    sessionLoopSteps: [], // No discovery loop — no steps to report
    ...(modelPolicy !== undefined ? { modelPolicy } : {}),
  };
}


function writeAskUsageEvidence(evidence: EvidenceBundle, task: string, goTask?: OpenCodeGoReadTask): void {
  if (!goTask || !existsSync(join(evidence.runDir, COST_LEDGER_FILENAME))) {
    evidence.writeWaterfallTelemetry();
    evidence.writeCostLedger(buildCostLedger({
      runId: evidence.runId, task, lane: 'ask', waterfallEntries: evidence.getWaterfallLogSnapshot(),
    }));
  }
  const usage = goTask ? globalCostTracker.getTaskSummary(goTask.ownerId) : globalCostTracker.getSessionSummary();
  evidence.writeDebugFile('ask_usage.json', `${JSON.stringify(usage, null, 2)}\n`);
}

export async function runAskAnswerPath(
  options: RunAskAnswerPathOptions,
): Promise<AskAnswerPathResult> {
  return withAskReadTask('Ask compatibility lane', options, task => runAdmittedAsk(options, task));
}

async function runAdmittedAsk(
  options: RunAskAnswerPathOptions,
  goTask?: OpenCodeGoReadTask,
): Promise<AskAnswerPathResult> {
  const repoPath = resolveLiteRepoRoot(options.projectRoot);
  const { run: liteRun, evidence } = beginLiteEvidenceSession({
    command: 'ask',
    repoPath,
  });
  writeLiteRequest(liteRun, {
    schema_version: 1,
    command: 'ask',
    task: options.task,
    project: options.project ?? null,
    project_root: repoPath,
    target_root: repoPath,
    workspace_root: options.workspaceRoot ?? null,
  });
  const litePlan = runLitePlan({ repoPath, task: options.task });
  const useDeterministicDiscovery =
    options.provider === 'mock' || process.env['BABEL_LITE_OFFLINE'] === '1';
  let discovery: Awaited<ReturnType<typeof runReadOnlyAgentLoop>>;
  let modelPolicy: ResolvedModelPolicy | undefined;
  let answer: AskAnswer;
  let synthesisStarted = false;
  try {
    discovery = await runReadOnlyAgentLoop({
      verb: 'ask',
      task: options.task,
      projectRoot: repoPath,
      seedPaths: litePlan.contract.required_reads,
      toolContext: buildReadOnlyToolContext({
        verb: 'ask',
        runId: evidence.runId,
        runDir: evidence.runDir,
      }),
      evidence,
      ...(options.provider === 'mock' || options.provider === 'live'
        ? { provider: options.provider }
        : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
      useDeterministicMock: useDeterministicDiscovery,
      ...(goTask ? { openCodeGoReadTask: goTask, model: goTask.model } : {}),
      ...(options.signal ? { abortSignal: options.signal } : {}),
      ...(options.toolStream !== undefined
        ? { toolStream: options.toolStream }
        : {}),
    });
    const prompt = await buildAskPrompt(options, discovery.observations);
    if (!goTask) globalCostTracker.resetSession();
    evidence.writeCompiledContext('ask', prompt);

    modelPolicy = resolveAskModelPolicyWithLiveGate(
      options,
      askUsesLiveProvider(options),
    );

    synthesisStarted = true;
    const runAsk = (onChunk?: (chunk: string) => void) => {
      if (goTask) return runGoAsk(prompt, goTask, options, onChunk, evidence);
      return modelPolicy && isProviderId(modelPolicy.provider)
        ? runDirectAsk(
            prompt,
            modelPolicy,
            evidence,
            askUsesLiveProvider(options),
            onChunk,
          )
        : runWithPrimaryOnlyFallback(prompt, AskAnswerSchema, {
            evidence,
            stage: 'orchestrator',
            schemaName: 'AskAnswerSchema',
            maxCliAttempts: 1,
            ...(onChunk ? { onChunk } : {}),
          });
    };
    try {
      answer = await runAsk(options.onChunk);
    } catch (error: unknown) {
      if (
        options.onChunk &&
        failureCodeForError(error) === 'provider_schema_invalid'
      ) {
        options.onStreamReset?.();
        evidence.writeDebugFile(
          'ask_stream_retry.json',
          `${JSON.stringify(
            {
              schema_version: 1,
              reason: 'streamed_schema_validation_failed',
              retry: 'non_streaming_primary_model',
              error: error instanceof Error ? error.message : String(error),
            },
            null,
            2,
          )}\n`,
        );
        answer = await runAsk(undefined);
      } else {
        throw error;
      }
    }
  } catch (error: unknown) {
    if (!goTask && !synthesisStarted) throw error;
    let message = error instanceof Error ? error.message : String(error);
    if (!goTask && (
      message.includes('deepseek') ||
      message.includes('DeepSeek') ||
      message.includes('DEEPSEEK_API_KEY')
    )) {
      const routeHint = modelPolicy?.provider === 'openrouter'
        ? 'OpenRouter DeepSeek request failed. Please check your OPENROUTER_API_KEY.'
        : 'Direct DeepSeek request failed. Please check the configured direct-provider credential.';
      message = `${message}\n\n[Recovery Hint] ${routeHint} Choose another configured connection explicitly if needed.`;
    } else if (!goTask) {
      message = `${message}\n\n[Recovery Hint] Stage execution failed under 'primary_only' policy. Please ensure the primary provider API key is set, or run in Full Babel mode (governed mode) to allow backup cascades.`;
    }
    const goFailure = goTask ? goReadFailure(error) : undefined;
    if (goFailure) message += ` ${goFailure.action}`;
    const failureCode = goFailure?.code ?? failureCodeForError(error);
    const nextAction = goFailure?.action ?? 'Retry the same ask or run babel continue latest to inspect recovery evidence.';
    const failureCapsulePath = join(
      evidence.runDir,
      'ask_failure_capsule.json',
    );
    evidence.writeDebugFile(
      'ask_failure_capsule.json',
      `${JSON.stringify(
        {
          schema_version: 1,
          failure_capsule_id: `ask_${evidence.runId}`,
          category: goFailure ? 'opencode_go_read_terminal' : failureCode,
          failure_code: failureCode,
          retryable: !goFailure,
          condition: message,
          next_recommended_operator_action: nextAction,
        },
        null,
        2,
      )}\n`,
    );
    evidence.writeExecutionLog({
      status: 'EXECUTION_HALTED',
      stage_status: 'ASK_FAILED',
      steps_executed: 0,
      tool_call_log: [],
      pipeline_error: {
        halt_tag: 'TOOL_CALL_ERROR',
        halted_at_step: 1,
        condition: message,
      },
    });
    evidence.writeDebugFile(
      'terminal_status_summary.json',
      `${JSON.stringify(
        {
          schema_version: 1,
          artifact_type: 'babel_terminal_status_summary',
          status: 'ASK_FAILED',
          reason_category: failureCode,
          failed_command: 'ask',
          changed_files: [],
          change_disposition: 'none',
          rollback_mode: 'none',
          failure_capsule_path: failureCapsulePath,
          next_recommended_operator_action: nextAction,
          parseable_json_stdout_required: true,
          attempt_safety_summary_path: null,
          repair_attempt_timeline_path: null,
          condition_summary: message,
          verifier_contract: null,
        },
        null,
        2,
      )}\n`,
    );
    writeAskUsageEvidence(evidence, options.task, goTask);
    writeLatestRunPointer(evidence.runDir, options.project);
    throw makeRecoverableRunError(message, evidence.runDir, Boolean(goFailure));
  }
  const actStatus: 'pass' | 'fail' | 'blocked' =
    answer.status === 'ANSWER_READY'
      ? 'pass'
      : answer.status === 'NEEDS_MORE_CONTEXT'
        ? 'blocked'
        : 'fail';
  const grounding = applyAskGroundingReview(answer, {
    ...options,
    projectRoot: repoPath,
  });
  answer = ensureUsableAskAnswer(grounding.answer);
  const verifyStatus: 'pass' | 'fail' | 'blocked' =
    grounding.review.status === 'repaired' || grounding.review.status === 'pass'
      ? 'pass'
      : grounding.review.status === 'not_applicable'
        ? 'pass'
        : 'blocked';
  const sessionLoopSteps = mergeDiscoveryAndSynthesisSessionSteps({
    discoverySteps: discovery.sessionLoopSteps,
    act: actStatus,
    verify: verifyStatus,
    terminal: answer.status === 'ANSWER_READY' ? 'finish' : 'blocked',
  });
  evidence.writeDebugFile(
    'ask_grounding_review.json',
    `${JSON.stringify(grounding.review, null, 2)}\n`,
  );
  evidence.writeDebugFile(
    'ask_session_loop.json',
    `${JSON.stringify(
      {
        schema_version: 1,
        degraded: discovery.degraded,
        steps: sessionLoopSteps,
        tool_call_log: discovery.toolCallLog,
      },
      null,
      2,
    )}\n`,
  );

  evidence.writeDebugFile(
    'ask_answer.json',
    `${JSON.stringify(answer, null, 2)}\n`,
  );
  evidence.writeExecutionLog({
    status: 'ANSWER_READY',
    stage_status: 'ASK_COMPLETE',
    steps_executed: discovery.stepsExecuted,
    tool_call_log: discovery.toolCallLog,
    answer_path: join(evidence.runDir, 'ask_answer.json'),
  });
  evidence.writeDebugFile(
    'terminal_status_summary.json',
    `${JSON.stringify(
      {
        schema_version: 1,
        artifact_type: 'babel_terminal_status_summary',
        status: answer.status,
        reason_category: 'read_only_answer',
        failed_command: null,
        changed_files: [],
        change_disposition: 'none',
        rollback_mode: 'none',
        failure_capsule_path: null,
        next_recommended_operator_action:
          answer.status === 'ANSWER_READY'
            ? 'No operator action required; read-only answer completed.'
            : 'Provide more context, then rerun ask.',
        parseable_json_stdout_required: true,
        attempt_safety_summary_path: null,
        repair_attempt_timeline_path: null,
        condition_summary:
          answer.status === 'ANSWER_READY' ? null : answer.summary,
        verifier_contract: null,
      },
      null,
      2,
    )}\n`,
  );
  evidence.writeWaterfallTelemetry();
  const costLedger = buildCostLedger({
    runId: evidence.runId,
    task: options.task,
    lane: 'ask',
    waterfallEntries: evidence.getWaterfallLogSnapshot(),
  });
  evidence.writeCostLedger(costLedger);
  writeLiteManifest(liteRun, {
    schema_version: 1,
    command: 'ask',
    status: answer.status,
    run_id: liteRun.runId,
    task: options.task,
    mutation_policy: 'read_only',
  });
  writeLiteTextArtifact(
    liteRun,
    'response.md',
    answer.answer || answer.summary,
  );
  writeLatestRunPointer(evidence.runDir, options.project);

  const usageSummary =
    costLedger.entries.length > 0
      ? usageSummaryFromCostLedger(costLedger)
      : goTask ? globalCostTracker.getTaskSummary(goTask.ownerId) : globalCostTracker.getSessionSummary();
  evidence.writeDebugFile(
    'ask_usage.json',
    `${JSON.stringify(usageSummary, null, 2)}\n`,
  );

  return {
    status: answer.status,
    answer,
    runDir: evidence.runDir,
    usageSummary,
    sessionLoopSteps,
    ...(modelPolicy !== undefined ? { modelPolicy } : {}),
  };
}

export function getAskEvidenceLabel(runDir: string): string {
  return basename(runDir);
}
