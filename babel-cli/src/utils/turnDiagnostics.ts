import { AsyncLocalStorage } from 'node:async_hooks'
import { channel } from 'node:diagnostics_channel'

// Opt-in timing only. Never pass task, project, model, credentials or tool data.
const timings = channel('babel.interactive.turn')
type Stage =
  | 'line' | 'dequeued' | 'dispatch' | 'target' | 'identity' | 'accepted'
  | 'chatLoaded' | 'preflightStart' | 'preflightSkipped' | 'gitReady' | 'gitFailed'
  | 'dependencies' | 'preflightDone' | 'preflightFailed' | 'preflightEmpty'
  | 'engineStart' | 'engineReady' | 'compileStart' | 'compileDone'
  | 'protocolOpened' | 'protocolAbsent' | 'turnIdResolved' | 'userCellAppended'
  | 'turnPrepared' | 'protocolReady' | 'coordinatorReady' | 'streamEntered'
  | 'objectivePrepared' | 'admissionClaimed'
  | 'engineTurn' | 'objectiveAdmission' | 'repositoryContext' | 'systemPrompt'
  | 'request_created' | 'request_dispatched' | 'response_started' | 'first_byte'
  | 'firstReasoning' | 'firstTextDelta' | 'firstUsefulTool' | 'answerDelivered'
  | 'engineReturned' | 'memoryUpdated' | 'settled'

interface Trace {
  id: number
  start: number
  seen: Set<Stage>
}
let storage: AsyncLocalStorage<Trace> | undefined
let nextId = 0

/** One monotonic timeline per submission. Render and persistence require outside observation. */
export function traceSubmission(start: number, origin: 'line' | 'dequeued', task: () => Promise<void>): Promise<void> {
  if (!timings.hasSubscribers) return task()
  storage ??= new AsyncLocalStorage<Trace>()
  return storage.run({ id: ++nextId, start, seen: new Set() }, async () => {
    markTurn(origin)
    try { await task() } finally { markTurn('settled') }
  })
}

export function markTurn(stage: Stage): void {
  const trace = storage?.getStore()
  if (!trace || trace.seen.has(stage) || trace.seen.has('settled')) return
  if (stage === 'preflightEmpty' && trace.seen.has('preflightFailed')) return
  trace.seen.add(stage)
  timings.publish({ id: trace.id, stage, elapsedMs: performance.now() - trace.start })
}
