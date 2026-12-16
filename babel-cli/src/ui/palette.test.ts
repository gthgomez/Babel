import assert from 'node:assert/strict'
import test from 'node:test'
import { OutputBuffer } from './outputBuffer.js'
import { stripAnsi } from './theme.js'
import { CommandPalette } from './palette.js'

test('scoped selection filters only supplied options and selects the exact ID', () => {
  const palette = new CommandPalette({ rl: { write() { throw new Error('must not inject command') } } } as never, [
    { command: 'account-a', description: 'OpenRouter', group: 'Connections' },
    { command: 'account-b', description: 'CommandCode', group: 'Connections' },
  ]) as unknown as { handleKeyEvent(event: unknown): void; resolve: () => void; choice: string | null; flatFiltered: Array<{ command: string }> }
  palette.resolve = () => {}
  ;(palette as unknown as { renderToScreen(): void }).renderToScreen = () => {}
  for (const ch of 'commandcode') palette.handleKeyEvent({ name: ch, sequence: ch, ctrl: false, meta: false })
  assert.deepEqual(palette.flatFiltered.map(item => item.command), ['account-b'])
  palette.handleKeyEvent({ name: 'enter', sequence: '\r', ctrl: false, meta: false })
  assert.equal(palette.choice, 'account-b')
})

test('scoped palette navigates and cancels without injecting a command', () => {
  const palette = new CommandPalette({ rl: { write() { throw new Error('must not inject') } } } as never, [
    { command: 'vendor/one', description: '', group: 'Models' },
    { command: 'vendor/two', description: '', group: 'Models' },
  ]) as unknown as { handleKeyEvent(event: unknown): void; renderToScreen(): void; resolve: () => void; choice: string | null; selectedIdx: number }
  let settled = false
  palette.resolve = () => { settled = true }; palette.renderToScreen = () => {}
  palette.handleKeyEvent({ name: 'down', sequence: '', ctrl: false, meta: false })
  assert.equal(palette.selectedIdx, 1)
  palette.handleKeyEvent({ name: 'escape', sequence: '\x1b', ctrl: false, meta: false })
  assert.equal(settled, true); assert.equal(palette.choice, null)
})

test('palette cleans up if terminal setup fails', async () => {
  const palette = new CommandPalette({} as never, [{ command: 'a', description: '', group: 'Connections' }]) as unknown as { run(): Promise<void>; onMount(): void; onUnmount(): void }
  let cleaned = false
  palette.onMount = () => { throw new Error('synthetic terminal failure') }
  palette.onUnmount = () => { cleaned = true }
  await assert.rejects(palette.run(), /synthetic terminal failure/)
  assert.equal(cleaned, true)
})

test('navigation follows the marked command through resize, search and editing', t => {
  const grid = new Map<number, string>()
  const writes: string[] = []
  const buffer = OutputBuffer.getInstance()
  t.mock.method(buffer, 'writeLine', (row: number, _col: number, text: string) => {
    grid.set(row, stripAnsi(text))
  })
  const output = t.mock.method(buffer, 'write', () => {})
  const palette = new CommandPalette({ rl: { write: (text: string) => writes.push(text) } } as never) as unknown as {
    rowCount: number
    colCount: number
    handleKeyEvent(event: unknown): void
    resolve(): void
  }
  palette.resolve = () => {}
  palette.rowCount = 12
  palette.colCount = 80
  const key = (name: string, sequence = '') => palette.handleKeyEvent({ name, sequence })
  const marked = () => Array.from(grid.entries()).filter(([row, text]) =>
    row < palette.rowCount && text.trimStart().startsWith('> ')).map(([, text]) => text.trim())
  for (let i = 0; i < 80; i++) key('down')
  assert.equal(marked().length, 1)
  assert.match(marked()[0]!, /^> \/palette /)
  palette.rowCount = 7
  key('down')
  assert.match(marked()[0]!, /^> \/palette /)
  assert.ok(output.mock.calls.every(call => !String(call.arguments[0]).includes('\x1b[2J')))
  key('paste', '/provider continue')
  assert.match(marked()[0]!, /^> \/provider continue /)
  key('enter')
  assert.deepEqual(writes, ['/provider continue '])
})

test('wheel, click and Enter use the same visible item and ignore drags', () => {
  const choose = (click: boolean) => {
    const entries = Array.from({ length: 20 }, (_, i) => ({ command: 'item-' + i, description: '', group: 'List' }))
    const picker = new CommandPalette(undefined, entries) as unknown as {
      mouse: boolean
      rowCount: number
      handleKeyEvent(event: unknown): void
      renderToScreen(): void
      resolve(): void
      choice: string | null
    }
    picker.rowCount = 8
    picker.mouse = true
    picker.renderToScreen = () => {}
    let settled = 0
    picker.resolve = () => { settled++ }
    const packet = (sequence: string) => picker.handleKeyEvent({ name: 'mouse', sequence })
    for (let i = 0; i < 9; i++) packet('\x1b[<65;8;5M')
    packet('\x1b[<0;8;4M')
    packet('\x1b[<0;9;4m')
    assert.equal(settled, 0)
    if (click) {
      packet('\x1b[<0;8;5M')
      packet('\x1b[<0;8;5m')
      packet('\x1b[<0;8;5m')
    } else picker.handleKeyEvent({ name: 'enter' })
    assert.equal(settled, 1)
    return picker.choice
  }
  assert.equal(choose(false), 'item-9')
  assert.equal(choose(true), 'item-9')
})

test('invalid menu numbers never activate a fuzzy match and provider IDs work alongside labels', () => {
  for (const [query, expected] of [
    ['0', null], ['#20', null], ['1', 'model-2020'], ['command-code', 'command-code'],
    ['Command Code', 'command-code'], ['opencode-go', 'opencode-go'], ['OpenCode', 'opencode-go'],
  ] as const) {
    const picker = new CommandPalette(undefined, [
      { command: 'model-2020', shortcut: '#1', description: '', group: 'Choices' },
      { command: 'Command Code', value: 'command-code', description: '', group: 'Choices' },
      { command: 'OpenCode', value: 'opencode-go', description: '', group: 'Choices' },
    ]) as unknown as {
      handleKeyEvent(event: unknown): void
      renderToScreen(): void
      resolve(): void
      choice: string | null
    }
    let settled = false
    picker.resolve = () => { settled = true }
    picker.renderToScreen = () => {}
    picker.handleKeyEvent({ name: 'paste', sequence: query })
    picker.handleKeyEvent({ name: 'enter' })
    assert.equal(picker.choice, expected)
    assert.equal(settled, expected !== null)
  }
})

test('a shrunken picker cannot select a hidden choice and still supports Escape', t => {
  const buffer = OutputBuffer.getInstance()
  const lines = t.mock.method(buffer, 'writeLine', () => {})
  const picker = new CommandPalette(undefined, [
    { group: 'Models', command: 'example', description: '' },
  ]) as unknown as {
    rowCount: number; colCount: number; mouse: boolean; choice: string | null
    handleKeyEvent(event: unknown): void; renderToScreen(): void; resolve(): void
  }
  let settled = 0
  picker.resolve = () => { settled++ }
  picker.mouse = true
  for (const [height, width] of [[3, 80], [10, 12]] as const) {
    picker.rowCount = height
    picker.colCount = width
    lines.mock.resetCalls()
    picker.renderToScreen()
    assert.equal(lines.mock.callCount(), height)
    picker.handleKeyEvent({ name: 'enter' })
    picker.handleKeyEvent({ name: 'mouse', sequence: '\x1b[<0;2;3M' })
    picker.handleKeyEvent({ name: 'mouse', sequence: '\x1b[<0;2;3m' })
    assert.equal(settled, 0)
  }
  picker.handleKeyEvent({ name: 'escape' })
  assert.equal(settled, 1)
  assert.equal(picker.choice, null)
})

test('picker releases listeners on end, close, error and input already closed', async () => {
  const { PassThrough } = await import('node:stream')
  for (const reason of ['end', 'close', 'error', 'destroyed']) {
    const input = new PassThrough()
    const picker = new CommandPalette(undefined) as unknown as {
      run(listen: () => () => void, stream: NodeJS.ReadableStream): Promise<void>
      onMount(): void; renderToScreen(): void; cleanupFns: Array<() => void>; onUnmount(): void
    }
    picker.onMount = picker.renderToScreen = () => {}
    picker.onUnmount = () => picker.cleanupFns.forEach(cleanup => cleanup())
    let active = false
    if (reason === 'destroyed') input.destroy()
    const result = picker.run(() => {
      active = true
      return () => { active = false }
    }, input)
    if (reason !== 'destroyed') input.emit(reason, new Error('synthetic failure'))
    if (reason === 'error') await assert.rejects(result, /Terminal input closed/)
    else await result
    assert.equal(active, false)
    for (const event of ['end', 'close', 'error']) assert.equal(input.listenerCount(event), 0)
  }
})

test('a picker without a default requires a deliberate selection even after clearing search', () => {
  const choose = (events: string[]) => {
    const picker = new CommandPalette(undefined, [
      { group: 'Choose a model', command: 'example', description: '' },
    ], undefined, { requireSelection: true }) as unknown as {
      resolve(): void; renderToScreen(): void; choice: string | null
      handleKeyEvent(event: unknown): void
    }
    picker.resolve = picker.renderToScreen = () => {}
    for (const name of events) picker.handleKeyEvent({ name, sequence: name === 'paste' ? 'example' : '', ctrl: name === 'u' })
    picker.handleKeyEvent({ name: 'enter' })
    return picker.choice
  }
  assert.equal(choose([]), '')
  assert.equal(choose(['paste', 'u']), '')
  assert.equal(choose(['down']), 'example')
  assert.equal(choose(['paste']), 'example')
})

test('narrow pickers retain the save scope and cancellation hint', t => {
  const cells: string[] = []
  t.mock.method(OutputBuffer.getInstance(), 'writeLine', (row: number, _col: number, line: string) => {
    cells[row] = stripAnsi(line)
  })
  const picker = new CommandPalette(undefined, [
    { group: 'Bundled models for a provider', command: 'example', description: 'Full recommendation',
      compactDescription: 'Recommended', verb: 'save default' },
  ], undefined, { compactGroup: 'Save to profile · Access unverified' }) as unknown as {
    colCount: number; rowCount: number; renderToScreen(): void
  }
  picker.rowCount = 8
  for (const cols of [44, 80]) {
    picker.colCount = cols
    picker.renderToScreen()
    assert.match(cells[2]!, /Save to profile · Access unverified/)
    assert.match(cells[3]!, /> example  Recommended/)
    assert.match(cells[8]!, /Enter: save default.*Esc: cancel/)
  }
})

test('a centered picker accepts mouse events only on its visible rows and columns', () => {
  const palette = new CommandPalette(undefined, ['one', 'two'].map(command => ({
    command, description: '', group: 'Guide',
  }))) as unknown as {
    resolve(): void; renderToScreen(): void; handleMouse(sequence: string): void
    rowCount: number; colCount: number; mouse: boolean; choice: string | null
  }
  Object.assign(palette, { rowCount: 32, colCount: 140, mouse: true, resolve() {}, renderToScreen() {} })
  function click(x: number, y: number) {
    for (const phase of ['M', 'm']) palette.handleMouse(`\x1b[<0;${x};${y}${phase}`)
  }
  click(2, 16)
  click(12, 4)
  assert.equal(palette.choice, null)
  click(16, 16)
  assert.equal(palette.choice, 'two')
})

test('a centered credential picker uses available columns for the complete question', t => {
  const cells: string[] = []
  t.mock.method(OutputBuffer.getInstance(), 'writeLine', (row: number, _col: number, line: string) => {
    cells[row] = stripAnsi(line)
  })
  const prompt = 'Use the API key from your private profile (OPENROUTER_API_KEY)? [y to use existing, a to enter another, /cancel]: '
  const picker = new CommandPalette(undefined, [
    { group: prompt, command: 'Use existing', description: '' },
  ], undefined, { requireSelection: true }) as unknown as { colCount: number; rowCount: number; renderToScreen(): void }
  picker.rowCount = 30
  picker.colCount = 120
  picker.renderToScreen()
  assert.ok(cells.some(line => line.includes(prompt)))
})
