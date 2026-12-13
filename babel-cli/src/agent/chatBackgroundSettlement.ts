import { getBackgroundShellJob, type BackgroundShellJob } from './backgroundShell.js'
import { recordToolTerminal, type SessionEventLog } from './sessionEvents.js'

interface BackgroundStart {
  id: string
  done: Promise<void>
  owner: string
  turn: string
  acknowledged: boolean
}

// The log owns the association. A cold restore sees an open durable start,
// never an in-memory job from a different session that reused a tool ID.
const pending = new WeakMap<SessionEventLog, Map<string, BackgroundStart>>()

export function bindBackgroundStart(
  log: SessionEventLog, turn: string, call: string, owner: string, job: BackgroundShellJob,
): void {
  const jobs = pending.get(log) ?? new Map<string, BackgroundStart>()
  jobs.set(call, { id: job.id, done: job.done, owner, turn, acknowledged: false })
  pending.set(log, jobs)
}

/** Only the controller can register a background launch. Tool text cannot claim one. */
export function acknowledgeBackgroundStart(log: SessionEventLog, turn: string, call: string): boolean {
  const item = pending.get(log)?.get(call)
  if (!item || item.turn !== turn) return false
  item.acknowledged = true
  return true
}

/** Observe completion at a normal owner checkpoint. No asynchronous journal writes. */
export function settleBackgroundStarts(log: SessionEventLog): void {
  const jobs = pending.get(log)
  if (!jobs) return
  for (const [call, item] of jobs) {
    if (!item.acknowledged) continue
    const job = getBackgroundShellJob(item.id)
    if (!job || job.done !== item.done || job.ownerId !== item.owner ||
        !job.processStarted || !job.processCompleted || job.exitCode === null || job.status === 'running') continue
    const start = log.events.find(e => e.kind === 'tool_started' && e.turn_id === item.turn &&
      e.tool_call_id === call && e.tool_name === 'run_command')
    if (start?.kind !== 'tool_started') continue
    if (!log.events.some(e => (e.kind === 'tool_completed' || e.kind === 'tool_failed' || e.kind === 'tool_cancelled') &&
      e.idempotency_key === start.idempotency_key && e.tool_call_id === call && e.tool_name === start.tool_name)) {
      recordToolTerminal(log, {
        turn_id: item.turn, tool_call_id: call, tool_name: start.tool_name,
        idempotency_key: start.idempotency_key, exit_code: job.exitCode,
        failed: job.status !== 'completed',
        ...(start.action_index !== undefined ? { action_index: start.action_index } : {}),
        ...(start.batch_id !== undefined ? { batch_id: start.batch_id } : {}),
      })
    }
    jobs.delete(call)
  }
}
