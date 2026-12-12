import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DeepSeekApiRunner } from '../runners/deepSeekApi.js'
import { ChatEngine } from './chatEngine.js'

const model = 'deepseek-v4-flash'
const original = 'label: violet\n'
const task = 'Change only note.txt to contain two leading spaces, then green and a final newline.'
const write = '[TOOL:write_file]\npath: note.txt\ncontent:\n    green\n  '
const stream = (delta: object, finish_reason: string | null = 'stop'): string =>
  'data: ' + JSON.stringify({ model, choices: [{ index: 0, delta, finish_reason }] }) + '\n\ndata: [DONE]\n\n'
const read = stream({ content: '[TOOL:read_file]\npath: note.txt' })
const malformed = stream({ content: '[TOOL:bogus]\npath: note.txt' })
const native = stream({ tool_calls: [{ index: 0, id: 'c1', type: 'function',
  function: { name: 'read_file', arguments: '{"path":"note.txt"}' } }] }, null)

for (const [scenario, replies, expectedTools, expectedBytes] of [
  ['missing native finish', [native], [], original],
  ['cutoff', [read, stream({ content: write }, 'length')], ['read_file'], original],
  ['fenced example', [read, stream({ content: 'Example only:\n~~~\n' + write + '\n~~~' })], ['read_file'], original],
  ['omitted replacement', [read, stream({ content: '[TOOL:str_replace]\nfile_path: note.txt\nold_str: violet' })], ['read_file'], original],
  ['malformed sibling', [read, stream({ content: write + '\n[TOOL:unknown]' })], ['read_file'], original],
  ['repeated malformed', [malformed, malformed], [], original],
  ['corrected proposal', [malformed, read, stream({ content: write })], ['read_file', 'write_file'], '  green\n'],
  ['literal edit', [read, stream({ content: write })], ['read_file', 'write_file'], '  green\n'],
] as const) {
  test('ChatEngine verifies the actual tool effects for ' + scenario, async t => {
    const root = mkdtempSync(join(tmpdir(), 'babel-tool-proposal-'))
    const file = join(root, 'note.txt')
    writeFileSync(file, original)
    const keys = ['BABEL_RUNS_DIR', 'BABEL_STATE_DIR', 'BABEL_NATIVE_TOOLS', 'BABEL_TOOL_PROFILE']
    const prior = keys.map(key => process.env[key])
    t.after(() => {
      keys.forEach((key, index) => {
        if (prior[index] === undefined) delete process.env[key]
        else process.env[key] = prior[index]
      })
      rmSync(root, { recursive: true, force: true })
    })
    process.env['BABEL_RUNS_DIR'] = join(root, 'runs')
    process.env['BABEL_STATE_DIR'] = join(root, 'state')
    delete process.env['BABEL_NATIVE_TOOLS']
    const nativeMode = scenario === 'missing native finish'
    process.env['BABEL_TOOL_PROFILE'] = nativeMode ? 'native' : 'text'
    const bodies: Array<{ tools?: unknown[] }> = []
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)))
      return new Response(replies[bodies.length - 1] ?? stream({ content: 'No verification was run.' }))
    })
    const providerRunner = new DeepSeekApiRunner(model, { env: {}, explicitCredential: 'sk-fixture-only' })
    const engine = new ChatEngine({ projectRoot: root, task, model, providerRunner, maxTurns: 4, runtimeMode: 'headless' })
    const events = []
    try {
      for await (const event of engine.submitMessageStream(task)) events.push(event)
    } finally {
      engine.closeAdmissionStore()
    }
    assert.equal(Boolean(bodies[0]?.tools?.length), nativeMode)
    assert.deepEqual(events.filter(event => event.type === 'tool_complete').map(event => event.tool), expectedTools)
    assert.equal(readFileSync(file, 'utf8'), expectedBytes)
    if (scenario === 'repeated malformed') {
      assert.equal(bodies.length, 2)
      assert.equal(events.at(-1)?.type, 'failed')
      assert.ok(!events.some(event => event.type === 'done'))
    }
    if (nativeMode) {
      assert.equal(bodies.length, 1, 'injecting the primary runner does not enable fallback')
      assert.equal(events.at(-1)?.type, 'failed')
    }
  })
}
