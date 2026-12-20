import assert from 'node:assert/strict'
import test from 'node:test'
import { PromptInput } from '../promptInput.js'
import { FrameScheduler } from '../frameScheduler.js'
import { createShellFrameRenderer } from './shellFrameRenderer.js'
import { ShellRuntimeBinding } from './shellRuntimeBinding.js'
import { createShellHost } from './shellHost.js'
import { onShellSurfaceRelease, shellInputLeaseActive } from './shellInputRouter.js'
import type { ShellFrameInput, ShellOutputPort } from './shellTypes.js'

test('idle hosted cursor lets the terminal blink while clock and active work still repaint', t => {
  const scheduler = FrameScheduler.getInstance()
  scheduler.resetForTest()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 120_000 })
  let busy = false
  const reasons: string[] = []
  const prompt = new PromptInput({ onSubmit() {}, isTaskRunning: () => busy })
  prompt.setPresentationTarget({
    getRect: () => ({ x: 0, y: 0, width: 40, height: 4 }),
    invalidate: reason => reasons.push(reason),
  })
  try {
    prompt.activate()
    reasons.length = 0
    t.mock.timers.tick(600)
    assert.equal(prompt.getView().cursor.visible, true)
    t.mock.timers.tick(600)
    assert.equal(reasons.length, 0)
    t.mock.timers.setTime(180_000)
    t.mock.timers.tick(600)
    assert.deepEqual(reasons, ['prompt-cursor'])
    busy = true
    t.mock.timers.tick(600)
    assert.equal(reasons.length, 2)
    assert.equal(prompt.getView().cursor.visible, true)
  } finally {
    prompt.deactivate()
    scheduler.resetForTest()
  }
})

test('a failed idle paint schedules one retry and never spins on repeated failure', () => {
  let paint = () => {}
  let requests = 0
  let broken = true
  const output = makeOutput()
  const host = createShellHost({
    output,
    frameSource() {
      if (broken) throw new Error('frame unavailable')
      return makeFrame()
    },
    scheduler: {
      register: (_, callback) => { paint = callback; return () => {} },
      request: () => { requests++ },
    },
  })
  try {
    host.mount()
    assert.throws(paint, /frame render failed/)
    assert.equal(requests, 2)
    broken = false
    paint()
    assert.ok(output.events.includes('end'))
    broken = true
    host.invalidate('resize')
    assert.throws(paint, /frame render failed/)
    assert.throws(paint, /frame render failed/)
    assert.equal(requests, 4)
    paint()
    assert.equal(requests, 4)
  } finally {
    host.dispose()
  }
})

test('painting conversation rows settles until new content or a resize', () => {
  const requests: string[] = []
  let paint = () => {}
  let width = 40
  let text = ''
  const runtime = new ShellRuntimeBinding({ width, onChange: () => host.invalidate('runtime-event') })
  const host = createShellHost({
    output: makeOutput(),
    frameSource() {
      text = runtime.getVisibleRows(width, 8).join('\n')
      return makeFrame()
    },
    scheduler: {
      register: (_, callback) => { paint = callback; return () => {} },
      request: id => { requests.push(id) },
    },
  })
  try {
    host.mount()
    paint()
    assert.equal(requests.length, 1)
    runtime.appendNotice('first notice')
    assert.equal(requests.length, 2)
    paint()
    assert.match(text, /first notice/)
    width = 25
    host.invalidate('resize')
    paint()
    assert.equal(runtime.viewport.terminalWidth, width)
    assert.equal(requests.length, 3)
    runtime.appendNotice('second notice')
    paint()
    assert.match(text, /second notice/)
    assert.equal(requests.length, 4)
  } finally {
    host.dispose()
  }
})

function makeOutput(): ShellOutputPort & { events: string[] } {
  const events: string[] = []
  return {
    events,
    beginFrame: () => events.push('begin'),
    endFrame: () => events.push('end'),
    moveCursor: (row, col) => events.push(`move:${row},${col}`),
    write: (text) => events.push(`write:${text}`),
  }
}

function makeFrame(): ShellFrameInput {
  return {
    cols: 8,
    rows: 2,
    background: ' ',
    surfaces: [{ id: 'center', rect: { x: 0, y: 0, width: 8, height: 2 }, rows: ['hello', 'world'] }],
  }
}

test('renders through one scheduled root owner and coalesces invalidation', () => {
  const callbacks = new Map<string, () => void>()
  const requests: string[] = []
  const output = makeOutput()
  const host = createShellHost({
    frameRenderer: createShellFrameRenderer(output),
    frameSource: makeFrame,
    scheduler: {
      register: (id, callback) => {
        callbacks.set(id, callback)
        return () => callbacks.delete(id)
      },
      request: (id) => requests.push(id),
    },
  })

  host.mount()
  host.invalidate('first')
  host.invalidate('second')
  callbacks.get(host.componentId)?.()

  assert.equal(output.events.filter((event) => event === 'begin').length, 1)
  assert.equal(requests.length, 1)
  assert.equal(host.mounted, true)
})

test('exclusive terminal leases suspend painting and redraw after nested return', async () => {
  const callbacks = new Map<string, () => void>()
  const output = makeOutput()
  const host = createShellHost({
    frameRenderer: createShellFrameRenderer(output),
    frameSource: makeFrame,
    scheduler: {
      register: (id, callback) => {
        callbacks.set(id, callback)
        return () => callbacks.delete(id)
      },
      request: () => {},
    },
  })

  host.mount()
  await host.withExclusiveTerminal('pager', async () => {
    assert.equal(shellInputLeaseActive(), true)
    callbacks.get(host.componentId)?.()
    await host.withExclusiveTerminal('editor', async () => {
      assert.equal(shellInputLeaseActive(), true)
      callbacks.get(host.componentId)?.()
    })
    assert.equal(shellInputLeaseActive(), true)
    callbacks.get(host.componentId)?.()
  })
  callbacks.get(host.componentId)?.()

  assert.equal(shellInputLeaseActive(), false)
  assert.equal(output.events.filter((event) => event === 'begin').length, 1)
  assert.equal(host.mounted, true)
})

test('exclusive terminal leases release input ownership and schedule a full redraw after throw', async () => {
  const requests: string[] = []
  const host = createShellHost({
    frameRenderer: createShellFrameRenderer(makeOutput()),
    frameSource: makeFrame,
    scheduler: {
      register: (_id, _callback) => () => {},
      request: (id) => requests.push(id),
    },
  })
  host.mount()

  await assert.rejects(
    host.withExclusiveTerminal('editor', async () => {
      assert.equal(host.exclusiveDepth, 1)
      assert.equal(shellInputLeaseActive(), true)
      throw new Error('editor failed')
    }),
    /editor failed/,
  )

  assert.equal(host.exclusiveDepth, 0)
  assert.equal(shellInputLeaseActive(), false)
  assert.equal(requests.at(-1), host.componentId)
})

test('disposal is idempotent and prevents later scheduled paints', () => {
  const callbacks = new Map<string, () => void>()
  const output = makeOutput()
  const host = createShellHost({
    frameRenderer: createShellFrameRenderer(output),
    frameSource: makeFrame,
    scheduler: {
      register: (id, callback) => {
        callbacks.set(id, callback)
        return () => callbacks.delete(id)
      },
      request: () => {},
    },
  })

  host.mount()
  host.dispose()
  host.dispose()
  callbacks.get(host.componentId)?.()

  assert.equal(host.mounted, false)
  assert.equal(output.events.filter((event) => event === 'begin').length, 0)
})

test('setup clears the viewport and redraws resized geometry before releasing input after a throw', async () => {
  const output = makeOutput()
  let rows = 2
  const host = createShellHost({
    output,
    frameSource: () => ({ ...makeFrame(), rows }),
    scheduler: { register: () => () => {}, request: () => {} },
  })
  host.mount()
  host.renderNow()
  const unsubscribe = onShellSurfaceRelease(() => output.events.push('released'))
  try {
    await assert.rejects(host.withExclusiveTerminal('provider-setup', async () => {
      assert.match(output.events.at(-1) ?? '', /\x1b\[\?25h\x1b\[2J\x1b\[H$/)
      assert.equal(shellInputLeaseActive(), true)
      rows = 3
      host.invalidate('resize')
      output.events.push('prompt error')
      throw new Error('setup failed')
    }), /setup failed/)
  } finally {
    unsubscribe()
  }
  assert.ok(output.events.every(event => !event.includes('\n\n\n')))
  assert.deepEqual(output.events.slice(-4), ['move:3,1', 'write:        ', 'end', 'released'])
  assert.equal(host.exclusiveDepth, 0)
})

test('disposing under a lease still releases it without painting on shutdown', async () => {
  const output = makeOutput()
  const host = createShellHost({ output, frameSource: makeFrame })
  host.mount()
  await host.withExclusiveTerminal('provider-setup', async () => host.dispose())
  assert.equal(host.exclusiveDepth, 0)
  assert.equal(shellInputLeaseActive(), false)
  assert.equal(host.mounted, false)
  assert.equal(output.events.length, 1)
})

for (const setupError of [undefined, new Error('setup failed')]) {
  test(`a failed return frame preserves the setup ${setupError ? 'error' : 'result'}`, async () => {
    const output = makeOutput()
    let failNextFrame = false
    let repaint: (() => void) | undefined
    let requests = 0
    const host = createShellHost({
      output: {
        ...output,
        beginFrame: () => {
          if (failNextFrame) {
            failNextFrame = false
            throw new Error('terminal write failed')
          }
          output.beginFrame()
        },
      },
      frameSource: makeFrame,
      scheduler: {
        register: (_id, callback) => {
          repaint = callback
          return () => {}
        },
        request: () => { requests += 1 },
      },
    })
    host.mount()
    repaint?.()
    const setup = host.withExclusiveTerminal('provider-setup', async () => {
      failNextFrame = true
      if (setupError) throw setupError
      return 'preferences saved'
    })

    if (setupError) await assert.rejects(setup, error => error === setupError)
    else assert.equal(await setup, 'preferences saved')
    assert.equal(host.exclusiveDepth, 0)
    assert.equal(shellInputLeaseActive(), false)
    assert.equal(requests, 2)
    repaint?.()
    assert.equal(output.events.filter(event => event === 'end').length, 2)
  })
}

test('a prompt edit advances the pending shell frame once and coalesces further edits', async t => {
  t.mock.method(performance, 'now', () => 100)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const scheduler = FrameScheduler.getInstance()
  scheduler.resetForTest()
  const output = makeOutput()
  let calls = 0
  const host = createShellHost({
    frameRenderer: createShellFrameRenderer(output),
    frameSource: () => { calls++; return makeFrame() },
  })
  try {
    host.mount()
    host.invalidate('prompt-render')
    host.invalidate('prompt-cursor')
    assert.equal(calls, 0)
    await Promise.resolve()
    assert.equal(calls, 1)
    host.invalidate('prompt-render')
    await Promise.resolve()
    assert.equal(calls, 1)
    t.mock.timers.tick(34)
    assert.equal(calls, 2)
  } finally {
    host.dispose()
    scheduler.resetForTest()
  }
})

test('blur, teardown and stop cancel a pending prompt frame without touching a replacement', async () => {
  const scheduler = FrameScheduler.getInstance()
  for (const action of ['blur', 'dispose', 'stop', 'background', 'hold', 'exclusive']) {
    scheduler.resetForTest()
    let calls = 0
    const host = createShellHost({
      frameRenderer: createShellFrameRenderer(makeOutput()),
      frameSource: () => { calls++; return makeFrame() },
    })
    try {
      if (action === 'background') scheduler.setWindowFocused(false)
      host.mount()
      host.invalidate('prompt-render')
      if (action === 'blur') scheduler.setWindowFocused(false)
      if (action === 'dispose') host.dispose()
      if (action === 'stop') scheduler.stop()
      if (action === 'hold') host.holdRepaint()
      if (action === 'exclusive') {
        await host.withExclusiveTerminal('test', async () => {
          await Promise.resolve()
          assert.equal(calls, 0, action)
        })
      } else {
        await Promise.resolve()
        assert.equal(calls, 0, action)
      }
    } finally {
      host.dispose()
      scheduler.resetForTest()
    }
  }
})

test('a pending edit cannot advance a replacement component on the same timer', async () => {
  const scheduler = FrameScheduler.getInstance()
  scheduler.resetForTest()
  const release = scheduler.keepAlive()
  let calls = 0
  try {
    const remove = scheduler.scheduleComponent('prompt', () => {})
    scheduler.markComponentDirty('prompt', true)
    remove()
    scheduler.scheduleComponent('prompt', () => { calls++ })
    await Promise.resolve()
    assert.equal(calls, 0)
  } finally {
    release()
    scheduler.resetForTest()
  }
})
