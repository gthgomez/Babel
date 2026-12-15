import assert from 'node:assert/strict'
import test from 'node:test'
import { ConfirmDialog, DialogManager, PermissionDialog } from './dialog.js'
import { PaneManager } from './paneManager.js'
import { OutputBuffer } from './outputBuffer.js'
import { InputCoordinator, withExclusiveTerminalSurface } from './inputCoordinator.js'
import { installTerminalTransport, uninstallTerminalTransport } from './observe/terminalTransport.js'

test('pane approval consumes real input events and releases the listener after allow, deny and cancel', async t => {
  const manager = DialogManager.getInstance()
  const previous = manager.usePaneManager
  manager.setUsePaneManager(true)
  t.after(() => manager.setUsePaneManager(previous))
  t.after(() => { PaneManager.resetInstance(); OutputBuffer.resetInstance(); process.stdin.pause() })
  t.mock.method(PaneManager.instance, 'render', () => {})
  for (const [input, expected] of [['y', true], ['n', false], ['\u0003', false]] as const) {
    const dialog = new PermissionDialog({ title: 'Permission', message: 'Allow this exact action?', actionType: 'generic' })
    t.mock.method(dialog, 'renderToScreen', () => {})
    const before = process.stdin.listenerCount('data')
    const pending = withExclusiveTerminalSurface('approval-dialog', () => manager.open(dialog))
    const timeout = setTimeout(() => dialog.reject(new Error('Pane dialog did not consume its decision')), 1000)
    try {
      assert.equal(process.stdin.listenerCount('data'), before + 1)
      process.stdin.emit('data', Buffer.from(input))
      assert.equal(await pending, expected)
      assert.equal(process.stdin.listenerCount('data'), before)
    } finally { clearTimeout(timeout) }
  }
})

test('project trust confirmation keeps its deny default for Enter', async t => {
  t.after(() => { PaneManager.resetInstance(); OutputBuffer.resetInstance(); process.stdin.pause() })
  t.mock.method(PaneManager.instance, 'render', () => {})
  const dialog = new ConfirmDialog({ title: 'Trust project?', message: '/selected/project', danger: true })
  t.mock.method(dialog, 'renderToScreen', () => {})
  const pending = DialogManager.getInstance().open(dialog)
  const timeout = setTimeout(() => dialog.reject(new Error('Confirmation did not consume Enter')), 1000)
  try {
    process.stdin.emit('data', Buffer.from('\r'))
    assert.equal(await pending, false)
  } finally { clearTimeout(timeout) }
})

test('approval targets stay visible while ordinary asynchronous logs are buffered', async t => {
  const coordinator = InputCoordinator.getInstance()
  let visible = ''
  t.mock.method(process.stdout, 'write', ((chunk: unknown) => { visible += String(chunk); return true }) as typeof process.stdout.write)
  coordinator.startBuffering()
  const dialog = new PermissionDialog({ title: 'Approve write', message: 'Change approval-visible.txt?', actionType: 'write_file', path: 'approval-visible.txt' })
  let pending: Promise<boolean> | undefined
  try {
    process.stdout.write('background-log\n')
    pending = withExclusiveTerminalSurface('approval-dialog', () => DialogManager.getInstance().open(dialog))
    assert.match(visible, /approval-visible\.txt/)
    assert.doesNotMatch(visible, /background-log/)
    process.stdin.emit('data', Buffer.from('n'))
    assert.equal(await pending, false)
    const delayed = coordinator.stopBuffering()
    assert.match(delayed, /background-log/)
    assert.doesNotMatch(delayed, /approval-visible\.txt/)
  } finally {
    dialog.resolve(false); await pending
    coordinator.stopBuffering(); PaneManager.resetInstance(); OutputBuffer.resetInstance(); process.stdin.pause()
  }
})

test('observed terminal records only the bytes actually written while approval is open', t => {
  const sink: string[] = []
  t.mock.method(process.stdout, 'write', ((chunk: unknown) => {
    if (chunk === 'failed-approval') throw Object.assign(new Error('broken pipe'), { code: 'EPIPE' })
    sink.push(String(chunk))
    return true
  }) as typeof process.stdout.write)
  const transport = installTerminalTransport()
  const coordinator = InputCoordinator.getInstance()
  try {
    transport.onChunk(event => {
      if (event.bytes === 'visible-approval') process.stdout.write('callback-log')
    })
    coordinator.startBuffering()
    process.stdout.write('delayed-observed-log')
    process.stderr.write('delayed-error-log')
    OutputBuffer.getInstance().write('visible-approval')
    OutputBuffer.getInstance().write('failed-approval')
    assert.deepEqual(sink, ['visible-approval'])
    assert.deepEqual(transport.drainVisibleLog().map(event => event.bytes), ['visible-approval'])
    const delayed = coordinator.stopBuffering()
    assert.equal(delayed, 'delayed-observed-logdelayed-error-logcallback-log')
    process.stdout.write(delayed)
    assert.deepEqual(sink, ['visible-approval', delayed])
    assert.deepEqual(transport.drainVisibleLog().map(event => event.bytes), [delayed])
  } finally {
    coordinator.stopBuffering(); uninstallTerminalTransport(); OutputBuffer.resetInstance()
  }
})
