import assert from 'node:assert/strict'
import test from 'node:test'
import { clearComposerQueue, enqueueComposerMessage, getComposerQueueSnapshot } from '../../ui/composerQueue.js'
import type { ReplContext } from '../context.js'
import { captureWorkspaceExecutionGrant, withWorkspaceTrust } from '../../config/workspaceTrust.js'
import { unregisterInterruptHost } from '../../ui/interruptHost.js'
import { drainQueuedTasks, executeTaskAndDrainQueue, runReplLoop } from './replLoop.js'

test('queued input remains queued while a task is preparing', async () => {
  clearComposerQueue()
  const ctx = { isRunning: false, preparingRun: true } as unknown as ReplContext
  const calls: string[] = []
  try {
    enqueueComposerMessage('queued follow-up')
    await executeTaskAndDrainQueue(ctx, { executeTask: async input => { calls.push(input) } }, 'initial')
    assert.deepEqual(calls, ['initial'])
    assert.deepEqual(getComposerQueueSnapshot(), ['queued follow-up'])
  } finally { clearComposerQueue() }
})

test('queued input drains after the owner has settled', async () => {
  clearComposerQueue()
  const ctx = { isRunning: false, preparingRun: false } as unknown as ReplContext
  const calls: string[] = []
  try {
    enqueueComposerMessage('queued follow-up')
    await executeTaskAndDrainQueue(ctx, { executeTask: async input => { calls.push(input) } }, 'initial')
    assert.deepEqual(calls, ['initial', 'queued follow-up'])
    assert.deepEqual(getComposerQueueSnapshot(), [])
  } finally { clearComposerQueue() }
})

test('standalone command completion drains queued input only after preparation settles', async () => {
  clearComposerQueue()
  const ctx = { isRunning: false, preparingRun: true } as unknown as ReplContext
  const calls: string[] = []; const deps = { executeTask: async (input: string) => { calls.push(input) } }
  try {
    enqueueComposerMessage('queued follow-up')
    await drainQueuedTasks(ctx, deps)
    assert.deepEqual(calls, []); assert.deepEqual(getComposerQueueSnapshot(), ['queued follow-up'])
    ctx.preparingRun = false
    await drainQueuedTasks(ctx, deps)
    assert.deepEqual(calls, ['queued follow-up']); assert.deepEqual(getComposerQueueSnapshot(), [])
  } finally { clearComposerQueue() }
})

test('readline keeps the registering invocation and cannot inherit trust from an emitter', async () => {
  for (const registered of [true, false]) {
    let submit: ((line: string) => Promise<void>) | undefined
    let checked = false
    let ran = false
    const ctx = {
      isRunning: false, shellHost: {},
      rl: {
        on(event: string, callback: (line: string) => Promise<void>) {
          if (event === 'line') submit = callback
        },
        prompt() {},
      },
    } as unknown as ReplContext
    const start = () => runReplLoop(ctx, {
      async executeTask() {
        ran = true
        ctx.isRunning = true
        // A stale owner reaches the check only in an active invocation.
        // It can never prompt, persist trust or grant execution.
        const grant = await captureWorkspaceExecutionGrant({
          taskId: 'probe', root: process.cwd(),
          isCurrent: () => { checked = true; return false },
        }, 'node smoke.mjs')
        assert.equal(grant, null)
      },
    })
    try {
      if (registered) await withWorkspaceTrust(start)
      else await start()
      assert.ok(submit)
      const emit = () => submit!('Run the local check')
      if (registered) await emit()
      else await withWorkspaceTrust(emit)
      assert.equal(ran, true)
      assert.equal(checked, registered)
    } finally {
      unregisterInterruptHost()
    }
  }
})
