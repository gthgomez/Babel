import { SpanStatusCode, type Span } from '@opentelemetry/api'
import type { TaskOperation } from '../config/chatTaskClass.js'
import type { ChatEvent } from './chatEngineContracts.js'
import type { ChatEngineStreamingLoopHost } from './chatEngineContracts.js'
import { endSpan } from '../telemetry/tracing.js'
import { availableChatToolNames } from './chatToolAvailability.js'
import { recordChatHarnessFeedback } from './chatHarnessFeedback.js'
import { buildTextToolProtocolRejectMessage, TEXT_TOOL_NAMES } from './textToolParser.js'

type ProtocolHost = Pick<ChatEngineStreamingLoopHost,
  'conversation' | 'engineRunDir' | 'getResolvedRequiredVerifiers' |
  'isolationBrokerFlags' | 'isSubmissionCurrent' | 'options' | 'parity' | 'streamFailed'>

export function buildScopedTextProtocolRejectMessage(
  host: ProtocolHost, operation: TaskOperation | undefined, isReadOnlyInspection: boolean, rejection?: string,
): string {
  const verifiers = isReadOnlyInspection ? host.getResolvedRequiredVerifiers() : []
  return buildTextToolProtocolRejectMessage(
    availableChatToolNames([...TEXT_TOOL_NAMES], {
      executionScope: host.options.executionScope, operation, requiredVerifiers: verifiers,
      hostFallbackAllowed: host.isolationBrokerFlags().hostFallbackAllowed,
    }), verifiers, rejection,
  )
}

/** Retry one malformed text proposal, then fail closed without dispatch. */
export async function* handleMalformedDecisionProtocol(input: {
  host: ProtocolHost
  generation: number
  turnSpan: Span | null
  alreadyRetried: boolean
  decision: boolean
  suppliedRepairPlan?: boolean
  operation: TaskOperation | undefined
  isReadOnlyInspection: boolean
}): AsyncGenerator<ChatEvent, 'retry' | 'stopped', undefined> {
  const { host, generation, turnSpan, alreadyRetried, operation, isReadOnlyInspection } = input
  if (!host.isSubmissionCurrent(generation)) {
    endSpan(turnSpan, SpanStatusCode.ERROR)
    return 'stopped'
  }
  const protocolAnswer = input.decision
    ? 'Malformed decision request. No actions from that response were dispatched.'
    : 'Invalid tool request after one correction. No actions from that response were dispatched.'
  if (alreadyRetried) {
    endSpan(turnSpan, SpanStatusCode.ERROR)
    yield host.streamFailed(protocolAnswer, {
      code: 'native_tool_protocol_invalid', cause_class: 'model', detail: input.decision ? 'malformed_decision_request' : 'invalid_text_tool_call',
    })
    return 'stopped'
  }
  host.conversation.push({ role: 'assistant', content: input.decision ? protocolAnswer : 'Invalid tool request. No action was dispatched.' })
  recordChatHarnessFeedback(host, buildScopedTextProtocolRejectMessage(
    host, operation, isReadOnlyInspection,
    input.decision ? '`request_user_decision` needs a question, impact, and 2–6 concrete options. No action from the malformed response was dispatched. Reissue a valid decision request if the choice still blocks the task.'
      : input.suppliedRepairPlan
        ? 'Invalid edit proposal. Nothing ran. Omit repair_plan and resubmit a concrete edit after reading its target. Babel will check current reads, scope and the active failure before editing.'
        : undefined,
  ))
  endSpan(turnSpan, SpanStatusCode.OK)
  yield { type: 'thought', text: input.decision ? '[Text tool protocol: malformed decision request]' : '[Text tool protocol: unrecognized tool call]' }
  return host.isSubmissionCurrent(generation) ? 'retry' : 'stopped'
}
