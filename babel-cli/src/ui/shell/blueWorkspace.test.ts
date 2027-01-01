import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripVTControlCharacters } from 'node:util'
import { welcomeRows } from './taskGuide.js'
import { sessionLine } from '../sessionPicker.js'
import { measureDisplayWidth } from '../textLayout.js'
import { formatShellTool } from './shellTranscript.js'
import { parseKeypress } from '../keyInput.js'
import { displayMark, clearKittyMark } from './mascot.js'
import { createShellFrameRenderer } from './shellFrameRenderer.js'
import { planShellLayout } from './shellLayout.js'
import { buildShellFrameInput } from './shellPanels.js'
import { openDiffReview } from '../diffReview.js'
import { PagerOverlay } from '../pagerOverlay.js'
import { ScrollbackBuffer } from '../scrollback.js'

test('launch balances the action, mark and real recent tasks on resize', () => {
  for (const width of [38, 60, 80, 140]) {
    const rows = welcomeRows(width, 16, false, 'Select a provider', ['Repair orders', '界'.repeat(140)])
    assert.ok(rows.every(row => measureDisplayWidth(row) <= width))
    assert.match(rows.join(' '), /F2  Connection options/)
    assert.match(rows.join(' '), /Repair orders/)
    assert.equal(rows.join('').includes('▟██'), width >= 60)
  }
})

test('native image protocols contain exactly the Desktop asset and use a bounded frame lease', () => {
  const source = readFileSync(new URL('../../../../babel-desktop/assets/babel-mark.png', import.meta.url))
  const kitty = displayMark('kitty')
  const chunks = [...kitty.matchAll(/;([A-Za-z0-9+/=]+)\x1b/g)].map(match => match[1]!)
  assert.ok(chunks.length > 1 && chunks.every(chunk => chunk.length <= 4096))
  assert.deepEqual(Buffer.from(chunks.join(''), 'base64'), source)
  assert.ok(displayMark('iterm').includes(source.toString('base64')))
  const writes: string[] = []
  const renderer = createShellFrameRenderer({
    beginFrame() {}, endFrame() {}, moveCursor() {},
    write: text => writes.push(text), writeControl: text => writes.push(text),
  })
  const layout = planShellLayout({ cols: 100, rows: 32 }, false)
  const snapshot = { conversation: ['Hello'], mode: 'chat', model: 'auto', project: 'repo' }
  const frame = buildShellFrameInput(layout, { ...snapshot, artwork: 'kitty' })
  renderer.render(frame)
  renderer.render(frame)
  renderer.render(buildShellFrameInput(layout, snapshot))
  assert.equal(writes.filter(value => value === kitty).length, 1)
  assert.equal(writes.filter(value => value === clearKittyMark).length, 1)
})

test('focus keeps the real tool status visible when the path overflows', () => {
  const row = formatShellTool({ tool: 'read', status: 'failed', target: 'a'.repeat(120) }, 44)[0]!
  assert.equal(measureDisplayWidth(row), 44)
  assert.match(stripVTControlCharacters(row), /✗$/)
})

test('session rows adapt columns and keep untrusted previews on a single line', () => {
  const session = { id: 'chat-9', mtimeMs: 0, turnCount: 5, preview: 'Inspect\n\x1b[2J界'.repeat(20), transcriptPath: '' }
  for (const width of [1, 24, 44, 80, 120]) {
    const row = sessionLine(session, '›', width, 180000)
    assert.equal(measureDisplayWidth(row), width)
    assert.doesNotMatch(row, /[\x1b\n]/)
    if (width >= 80) assert.match(row, /chat-9.*5.*3m ago/)
  }
})

test('diff view labels read-only evidence, strips terminal controls and restores draft after failure', async t => {
  let draft = 'unfinished'
  t.mock.method(PagerOverlay, 'show', async (buffer: ScrollbackBuffer) => {
    const plain = stripVTControlCharacters(buffer.getViewportSlice(30).join('\n'))
    assert.match(plain, /Review changes.*\n.*Read only/)
    assert.match(plain, /\+new/)
    assert.doesNotMatch(buffer.getViewportSlice(30).join(''), /\x1b\[2J/)
    draft = ''
    throw new Error('paging interrupted')
  })
  await assert.rejects(openDiffReview({
    getDiff: () => '-old\n+\x1b[2Jnew',
    getComposerDraft: () => draft,
    setComposerDraft: value => { draft = value },
  }), /paging interrupted/)
  assert.equal(draft, 'unfinished')
})

test('interactive picker shortcut leaves plain n available for filtering', () => {
  const event = parseKeypress(Buffer.from([14]))
  assert.equal(event?.name, 'n')
  assert.equal(event?.ctrl, true)
  assert.equal(parseKeypress(Buffer.from('n'))?.ctrl, false)
})

test('the workspace follows the selected session even on the last page', () => {
  const frame = buildShellFrameInput(planShellLayout({ cols: 130, rows: 24 }), {
    mode: 'chat', model: 'auto', project: 'project', conversation: [],
    sessions: Array.from({ length: 30 }, (_, i) => 'Task ' + i),
    sessionIds: Array.from({ length: 30 }, (_, i) => 'id-' + i),
    presentation: {
      focus: 'sessions', selectedSurface: 'sessions', selectedIndex: 29,
      leftDrawerOpen: true, rightDrawerOpen: false, availableSurfaces: ['composer', 'sessions'],
      inputState: { focus: 'sessions', leftDrawerOpen: true, rightDrawerOpen: false },
    },
  })
  const rows = frame.surfaces.find(item => item.id === 'conversation')?.rows.join(' ') ?? ''
  assert.match(stripVTControlCharacters(rows), /▸ Task 29.*id-29.*Enter Resume/)
})

test('only a live patch can show a transient code preview', async () => {
  const { ShellRuntimeBinding } = await import('./shellRuntimeBinding.js')
  const runtime = new ShellRuntimeBinding({ width: 80 })
  runtime.beginTurn(1, 'repair exporter')
  const content = '@@ -1 +1 @@\n-return all\n+return paid'
  runtime.onChatEvent({ type: 'file_changed', path: 'export.ts', additions: 1, deletions: 1, content })
  const screen = () => runtime.getVisibleRows(80, 24).join('\n')
  assert.match(screen(), /\+return paid/)
  assert.doesNotMatch(JSON.stringify(runtime.store.getRecords()), /return paid/)
  runtime.onChatEvent({ type: 'file_changed', path: '.env', additions: 1, deletions: 1, content })
  assert.doesNotMatch(screen(), /return paid/)
  runtime.settleTurn()
  assert.doesNotMatch(screen(), /Latest patch/)
})
