import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import test from 'node:test'
import { ChatTurnTelemetryCollector } from '../agent/chatTurnTelemetry.js'
import { markTurn, traceSubmission } from './turnDiagnostics.js'

test('submission timing isolates overlapping turns, late work and first events', async t => {
  const bus = channel('babel.interactive.turn')
  const events: Array<{ id: number; stage: string; elapsedMs: number }> = []
  const capture = (value: unknown) => { events.push(value as typeof events[number]) }
  await traceSubmission(performance.now(), 'line', async () => markTurn('accepted'))
  bus.subscribe(capture)
  t.after(() => { bus.unsubscribe(capture) })
  let release!: () => void
  const late = new Promise<void>(resolve => { release = resolve })
  let detached: Promise<void> | undefined
  await Promise.all([
    traceSubmission(performance.now(), 'line', async () => {
      markTurn('accepted')
      await Promise.resolve()
      const telemetry = new ChatTurnTelemetryCollector(performance.now())
      telemetry.markStarted()
      telemetry.markProviderPhase('unexpected private input')
      telemetry.markProviderPhase('request_dispatched')
      telemetry.markProviderPhase('request_dispatched')
      telemetry.markProviderPhase('first_byte')
      markTurn('firstReasoning')
      markTurn('firstTextDelta')
      markTurn('answerDelivered')
      detached = late.then(() => markTurn('memoryUpdated'))
    }),
    assert.rejects(traceSubmission(performance.now(), 'dequeued', async () => {
      markTurn('preflightStart')
      throw new Error('synthetic failure')
    }), /synthetic failure/),
  ])
  release()
  await detached
  markTurn('target')
  const ids = [...new Set(events.map(event => event.id))]
  assert.equal(ids.length, 2)
  const stages = (index: number) => events.filter(event => event.id === ids[index]).map(event => event.stage)
  assert.deepEqual(stages(0), ['line', 'accepted', 'engineTurn', 'request_dispatched', 'first_byte',
    'firstReasoning', 'firstTextDelta', 'answerDelivered', 'settled'])
  assert.deepEqual(stages(1), ['dequeued', 'preflightStart', 'settled'])
  for (const event of events) {
    assert.deepEqual(Object.keys(event).sort(), ['elapsedMs', 'id', 'stage'])
    assert.ok(Number.isFinite(event.elapsedMs) && event.elapsedMs >= 0)
  }
})
