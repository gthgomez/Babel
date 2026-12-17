import { getBackgroundShellJob, type BackgroundShellJob } from './backgroundShell.js'
import { appendSessionEvent, recordToolTerminal, type SessionEventLog } from './sessionEvents.js'

interface BackgroundStart {
  id: string
  done: Promise<void>
  owner: string
  turn: string
}

// The log owns the association. A cold restore sees an open durable start,
// never an in-memory job from a different session that reused a tool ID.
const pending = new WeakMap<SessionEventLog, Map<string, BackgroundStart>>()

export function bindBackgroundStart(
  log: SessionEventLog, turn: string, call: string, owner: string, job: BackgroundShellJob,
): void {
  const jobs = pending.get(log) ?? new Map<string, BackgroundStart>()
  jobs.set(call, { id: job.id, done: job.done, owner, turn })
  pending.set(log, jobs)
}

/** Only the controller can register a background launch. Tool text cannot claim one. */
export function acknowledgeBackgroundStart(log: SessionEventLog, turn: string, call: string): boolean {
  const item = pending.get(log)?.get(call)
  if (!item) return false
  const job = getBackgroundShellJob(item.id)
  if (item.turn !== turn || !job || job.ownerId !== item.owner || job.done !== item.done) {
    throw new Error('Background acknowledgement requires the original job owner and turn')
  }
  const start = log.events.find(e => e.kind === 'tool_started' && e.turn_id === turn &&
    e.tool_call_id === call && e.idempotency_key === call && e.tool_name === 'run_command')
  if (start?.kind !== 'tool_started') throw new Error('Background acknowledgement requires a recorded dispatch')
  if (!log.events.some(e => e.kind === 'background_acknowledged' && e.turn_id === turn &&
    e.tool_call_id === call && e.idempotency_key === start.idempotency_key)) {
    appendSessionEvent(log, { kind: 'background_acknowledged', turn_id: turn, tool_name: 'run_command',
      tool_call_id: call, idempotency_key: start.idempotency_key })
  }
  return true
}

/** Observe completion at a normal owner checkpoint. No asynchronous journal writes. */
export function settleBackgroundStarts(log: SessionEventLog): void {
  const jobs = pending.get(log)
  if (!jobs) return
  for (const [call, item] of jobs) {
    if (!log.events.some(e => e.kind === 'background_acknowledged' &&
        e.turn_id === item.turn && e.tool_call_id === call)) continue
    const job = getBackgroundShellJob(item.id)
    if (!job || job.done !== item.done || job.ownerId !== item.owner ||
        (!job.preDispatchNoEffect && (!job.processStarted || !job.processCompleted)) ||
        job.exitCode === null || job.status === 'running') continue
    const start = log.events.find(e => e.kind === 'tool_started' && e.turn_id === item.turn &&
      e.tool_call_id === call && e.idempotency_key === call && e.tool_name === 'run_command')
    if (start?.kind !== 'tool_started') continue
    if (!log.events.some(e => (e.kind === 'tool_completed' || e.kind === 'tool_failed' || e.kind === 'tool_cancelled') &&
      e.idempotency_key === start.idempotency_key && e.tool_call_id === call && e.tool_name === start.tool_name)) {
      recordToolTerminal(log, {
        turn_id: item.turn, tool_call_id: call, tool_name: start.tool_name,
        idempotency_key: start.idempotency_key, exit_code: job.exitCode,
        failed: job.status !== 'completed',
        ...(job.preDispatchNoEffect ? { preDispatchNoEffect: true as const } : {}),
        ...(start.action_index !== undefined ? { action_index: start.action_index } : {}),
        ...(start.batch_id !== undefined ? { batch_id: start.batch_id } : {}),
      })
    }
    jobs.delete(call)
  }
}
