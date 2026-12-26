import type { ProviderMessage } from '../runners/base.js'
import { resumedToolRecoveryGuidance, type SessionEventLog } from './sessionEvents.js'

/** Project current durable recovery advice without granting model or execution authority. */
export function withSessionRecoveryGuidance(
  messages: ProviderMessage[],
  log: SessionEventLog | undefined,
): ProviderMessage[] {
  const recovery = log ? resumedToolRecoveryGuidance(log) : null
  if (!recovery) return messages
  const result = [...messages]
  const firstContent = result.findIndex(message => message.role !== 'system')
  result.splice(firstContent < 0 ? result.length : firstContent, 0, {
    role: 'assistant', content: recovery, name: 'harness_feedback', provenance: 'controller', authoritative: false,
  })
  return result
}
