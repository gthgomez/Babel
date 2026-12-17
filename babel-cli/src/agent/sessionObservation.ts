// The TUI can subscribe before a session journal or execution engine exists.
import { createBdnsObservationBus } from '../diagnostics/bdns/observationBus.js';
import type { BdnsObservation } from '../diagnostics/bdns/types.js';
import type { SessionEvent, SessionEventObservationHook } from './sessionEventSchema.js';

export const sessionEventObservationBus = createBdnsObservationBus<SessionEvent>({ maxQueue: 256 });

let sessionEventObservationUnsubscribe: (() => void) | null = null;

/**
 * Optional TUI observation hook. Must not throw into the durable log path.
 *
 * @param hook Callback receiving the newly appended event, or null to clear
 */
export function setSessionEventObservationHook(hook: SessionEventObservationHook | null): void {
  sessionEventObservationUnsubscribe?.();
  sessionEventObservationUnsubscribe = hook
    ? sessionEventObservationBus.subscribe({ id: 'legacy-tui-observer', onObservation: (observation) => hook(observation.payload) })
    : null;
}

/** Subscribe to bounded asynchronous canonical session-event observations. */
export function subscribeSessionEventObservation(
  hook: SessionEventObservationHook,
  options: { id?: string; maxQueue?: number } = {},
): () => void {
  return sessionEventObservationBus.subscribe({
    ...(options.id !== undefined ? { id: options.id } : {}),
    ...(options.maxQueue !== undefined ? { maxQueue: options.maxQueue } : {}),
    onObservation: (observation) => hook(observation.payload),
  });
}

/**
 * Subscribe to the BDNS envelope for canonical session events.
 *
 * Observer sequence, wall-clock, and monotonic timestamps come from the bus
 * (BDNS ingestion order), not from canonical `seq`.
 */
export function subscribeSessionEventBdnsObservation(
  hook: (observation: BdnsObservation<SessionEvent>) => void | Promise<void>,
  options: { id?: string; maxQueue?: number } = {},
): () => void {
  return sessionEventObservationBus.subscribe({
    ...(options.id !== undefined ? { id: options.id } : {}),
    ...(options.maxQueue !== undefined ? { maxQueue: options.maxQueue } : {}),
    onObservation: hook,
  });
}

/** Flush the bounded global compatibility observation queue before shutdown. */
export function flushSessionEventObservations(timeoutMs = 1_000): Promise<boolean> {
  return sessionEventObservationBus.flush(timeoutMs);
}
