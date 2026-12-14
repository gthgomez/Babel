/**
 * Native stream → ChatTurn mapping. A provider stream is only a completion
 * proposal when it carries a valid terminal disposition AND substantive output
 * (non-empty answer text or at least one tool action). Token exhaustion, empty
 * streams, blank answers and refusals/filters are distinct failures — never a
 * fabricated `OK` completion.
 */

import type { ChatToolAction, ChatTurn } from './chatToolDefinitions.js';
import { classifyStreamFinish } from '../runners/providerNormalize.js'

/** Provider stopped because the output token budget was exhausted. */
export class ProviderOutputTruncatedError extends Error {
  readonly finishReason = 'length';
  constructor(
    message = 'Output truncated by provider token limit (finish_reason: length)',
  ) {
    super(message);
    this.name = 'ProviderOutputTruncatedError';
  }
}

/**
 * The provider stream carried no usable assistant output: no answer text and no
 * tool action. An empty provider response is not evidence that the task needs
 * no change, so it must fail closed rather than complete with a placeholder.
 */
export class ProviderEmptyResponseError extends Error {
  readonly finishReason: string | undefined;
  constructor(finishReason?: string) {
    super(
      `Provider returned no usable output${finishReason ? ` (finish_reason: ${finishReason})` : ''}. ` +
        'An empty or blank response cannot certify task completion.',
    );
    this.name = 'ProviderEmptyResponseError';
    this.finishReason = finishReason;
  }
}

/**
 * The provider refused the request (safety / content filter), or ended with a
 * disposition the engine does not recognize as a normal stop. Either is an
 * honest terminal state, not an answer.
 */
export class ProviderRefusedResponseError extends Error {
  readonly finishReason: string | undefined;
  constructor(finishReason?: string, message?: string) {
    super(
      message ?? `Provider refused or did not complete the response${finishReason ? ` (finish_reason: ${finishReason})` : ''}.`,
    );
    this.name = 'ProviderRefusedResponseError';
    this.finishReason = finishReason;
  }
}

/** A disposition is a final provider decision, not a transport interruption.
 * Older runners report the normalized finish only via the error message. */
export function isRejectedProviderResponse(error: unknown): boolean {
  return error instanceof ProviderRefusedResponseError || error instanceof ProviderOutputTruncatedError ||
    (error instanceof Error && /\bfinish_reason:\s*(?:length|content_filter|recitation|refusal|refused)\b/i.test(error.message))
}

export function nativeStreamFailure(event: Extract<import('../runners/base.js').ToolStreamEvent, { type: 'error' }>): Error {
  if (event.failure) return event.failure
  return event.terminalFailure ? new ProviderRefusedResponseError(undefined, event.message) : new Error(event.message)
}

/**
 * Build the native ChatTurn from a completed provider stream.
 *
 * Ordering is deliberate: a truncated `length` finish reason is never a normal
 * completion even when partial text exists. Refusals are reported as refusals.
 * A stream with no text and no actions is an empty response, and a stop with
 * blank text is likewise empty — neither may become a synthetic `OK` answer.
 */
export function nativeTurnFromStream(input: {
  answerText: string;
  actions: ChatToolAction[];
  finishReason?: string | undefined;
}): ChatTurn {
  const disposition = classifyStreamFinish({
    reported: input.finishReason === 'stop_sequence' ? 'stop' : input.finishReason,
    sawDone: input.finishReason !== undefined,
    hasToolCalls: input.actions.length > 0,
  })
  if (disposition.status === 'failed') {
    if (disposition.finishReason === 'length') throw new ProviderOutputTruncatedError()
    throw new ProviderRefusedResponseError(input.finishReason)
  }
  if (disposition.executeTools) return { type: 'tool_calls', actions: input.actions }
  if (!input.answerText.trim()) throw new ProviderEmptyResponseError(input.finishReason)
  return { type: 'completion', answer: input.answerText };
}
