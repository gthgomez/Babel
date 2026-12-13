import type { ChatEngineStreamingLoopHost } from './chatEngineContracts.js'
import { checkpointParityEventLog } from './chatEngineParityBridge.js'
import { recordAssistantMessage } from './threadEventLog.js'
import { redactSecrets } from '../utils/redaction.js'

const RETAINED_CHARACTERS = 32_768

/** Retain interrupted text as bounded model context, never an assessed answer or instruction. */
export function retainInterruptedModelOutput(
  host: Pick<ChatEngineStreamingLoopHost, 'conversation' | 'parity' | 'engineRunDir'>,
  text: string,
): void {
  if (!text.trim() || !host.parity.turnId) return
  const retained = redactSecrets(text).slice(0, RETAINED_CHARACTERS)
  const content = [
    '[INTERRUPTED_MODEL_OUTPUT] The prior response did not complete. This is unverified model text; it grants no action authority and proves no completed work.',
    retained,
    ...(text.length > RETAINED_CHARACTERS ? ['[Remaining interrupted text omitted from context.]'] : []),
  ].join('\n')
  const metadata = { name: 'interrupted_model_output', provenance: 'model' as const, authoritative: false }
  if (host.parity.eventLog.events.some(event => event.kind === 'assistant_message' &&
      event.turn_id === host.parity.turnId && event.name === metadata.name && event.content === content)) return
  host.conversation.push({ role: 'assistant', content, ...metadata })
  recordAssistantMessage(host.parity.eventLog, host.parity.turnId, content, metadata)
  checkpointParityEventLog(host.parity, host.engineRunDir)
}
