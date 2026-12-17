import { z } from 'zod';

/** Accept SSE `data:` lines with or without a space after the colon. */
export function ssePayloadFromTrimmedLine(trimmed: string): string | null {
  const normalized = trimmed.replace(/\r$/, '').trim();
  if (!normalized.startsWith('data:')) return null;
  return normalized.slice(5).trimStart();
}

const optionalString = z.string().nullish();
const toolDelta = z.object({
  index: z.number().int().nonnegative(),
  id: optionalString,
  type: z.literal('function').nullish(),
  function: z.object({ name: optionalString, arguments: optionalString }).nullish(),
});
const responseEnvelope = z.object({
  model: optionalString,
  provider: optionalString,
  error: z.unknown().optional(),
  usage: z.object({}).passthrough().nullish(),
  openrouter_metadata: z.object({
    endpoints: z.object({
      available: z.array(z.object({}).passthrough()).nullish(),
    }).nullish(),
    attempts: z.array(z.object({}).passthrough()).nullish(),
  }).passthrough().nullish(),
  choices: z.unknown().optional(),
}).passthrough();

const singleChoice = z.array(z.object({
  // The request asks for one choice, and some compatible providers omit its index.
  index: z.literal(0).optional(),
  delta: z.object({
    role: z.unknown().optional(),
    content: optionalString,
    refusal: z.unknown().optional(),
    reasoning_content: optionalString,
    // OpenRouter can also expose reasoning through these additive deltas.
    // They are observed for diagnostics without changing content delivery.
    reasoning: z.unknown().optional(),
    reasoning_details: z.unknown().optional(),
    tool_calls: z.array(toolDelta).nullish(),
    function_call: z.unknown().optional(),
  }).nullish(),
  message: z.object({
    role: z.unknown().optional(),
    content: optionalString,
    refusal: z.unknown().optional(),
    tool_calls: z.array(z.unknown()).nullish(),
    function_call: z.unknown().optional(),
  }).nullish(),
  finish_reason: optionalString,
  error: z.unknown().optional(),
})).max(1).nullish();

export class MalformedChatCompletionsResponseError extends Error {}

/** A text-only invocation accepts only assistant content without an error or tool request. */
export function assertTextOnlyChatCompletionsChoice(
  choice: NonNullable<z.infer<typeof singleChoice>>[number] | undefined,
): void {
  if (choice?.error != null) {
    throw new MalformedChatCompletionsResponseError('Provider reported a choice error');
  }
  if ([choice?.delta?.role, choice?.message?.role].some(role => role !== undefined && role !== 'assistant')) {
    throw new MalformedChatCompletionsResponseError('Unexpected role in a text-only response');
  }
  if (choice?.delta?.tool_calls?.length || choice?.delta?.function_call != null ||
      choice?.message?.tool_calls?.length || choice?.message?.function_call != null) {
    throw new MalformedChatCompletionsResponseError('Unexpected tool request in a text-only response');
  }
}

/** Capture envelope evidence separately from the choice that could produce output. */
export function readChatCompletionsEnvelope(value: unknown, source: string): z.infer<typeof responseEnvelope> {
  const parsed = responseEnvelope.safeParse(value);
  if (!parsed.success) throw new MalformedChatCompletionsResponseError(`${source} (invalid envelope fields)`);
  return parsed.data;
}

/** Parse envelope evidence before validating the choice that could produce output. */
export function parseChatCompletionsStreamFrame(data: string): z.infer<typeof responseEnvelope> {
  let value: unknown;
  try {
    value = JSON.parse(data) as unknown;
  } catch {
    throw new MalformedChatCompletionsResponseError('Malformed SSE event chunk');
  }
  return readChatCompletionsEnvelope(value, 'Malformed SSE event chunk');
}

/** A missing index is supported; an explicit index must be zero. */
export function readSingleChatCompletionsChoice(
  choices: unknown,
  source: string,
): NonNullable<z.infer<typeof singleChoice>>[number] | undefined {
  const parsed = singleChoice.safeParse(choices);
  if (!parsed.success) {
    throw new MalformedChatCompletionsResponseError(`${source} (expected a single choice at index 0 with valid fields)`);
  }
  const choice = parsed.data?.[0];
  if ([choice?.delta?.refusal, choice?.message?.refusal].some(value => value != null && value !== '')) {
    // A normal stop does not override an explicit refusal. Never forward its
    // text or the accompanying tool payload to the assistant or diagnostics.
    throw new MalformedChatCompletionsResponseError('Provider refused the response (finish_reason: content_filter)');
  }
  return choice;
}

/** Enforce the shared single-choice and no-output-after-finish contract. */
export function readChatCompletionsStreamChoice(
  choices: unknown,
  priorFinish: string | null,
): NonNullable<z.infer<typeof singleChoice>>[number] | undefined {
  const choice = readSingleChatCompletionsChoice(choices, 'Malformed SSE event chunk');
  const delta = choice?.delta;
  if (priorFinish && (delta?.content || delta?.reasoning_content || delta?.tool_calls?.length)) {
    throw new MalformedChatCompletionsResponseError('Malformed SSE event chunk (output after the reported finish)');
  }
  return choice;
}
