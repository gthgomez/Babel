import assert from 'node:assert/strict'
import test from 'node:test'
import { createShellFrameRenderer } from './shellFrameRenderer.js'
import { createShellHost } from './shellHost.js'
import { onShellSurfaceRelease, shellInputLeaseActive } from './shellInputRouter.js'
import type { ShellFrameInput, ShellOutputPort } from './shellTypes.js'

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
  assert.ok(output.events.some(event => event.endsWith('\x1b[3;1H\n\n\n')))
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
