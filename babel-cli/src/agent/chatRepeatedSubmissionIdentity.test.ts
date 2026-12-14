import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DeepSeekApiRunner } from '../runners/deepSeekApi.js'
import { ChatEngine } from './chatEngine.js'

const model = 'deepseek-v4-flash'

for (const protocol of ['text', 'native'] as const) {
  test(`${protocol} calls in later submissions retain distinct durable identities`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'babel-submission-identity-'))
    const keys = ['BABEL_RUNS_DIR', 'BABEL_STATE_DIR', 'BABEL_TOOL_PROFILE', 'BABEL_NATIVE_TOOLS']
    const saved = keys.map(key => process.env[key])
    t.after(() => {
      for (const [i, key] of keys.entries()) {
        if (saved[i] === undefined) delete process.env[key]
        else process.env[key] = saved[i]
      }
      rmSync(root, { recursive: true, force: true })
    })
    process.env['BABEL_RUNS_DIR'] = join(root, 'runs')
    process.env['BABEL_STATE_DIR'] = join(root, 'state')
    process.env['BABEL_TOOL_PROFILE'] = protocol
    delete process.env['BABEL_NATIVE_TOOLS']
    const task = 'Read note.txt and summarize its contents without changes.'
    const bodies: Array<{ messages: unknown[] }> = []
    let calls = 0
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)))
      const reading = calls++ % 2 === 0
      const delta = reading
        ? protocol === 'text' ? { content: '[TOOL:read_file]\npath: note.txt' }
          : { tool_calls: [{ index: 0, id: 'provider-reuses-id', type: 'function',
            function: { name: 'read_file', arguments: '{"path":"note.txt"}' } }] }
        : { content: 'The file contents were inspected.' }
      return new Response('data: ' + JSON.stringify({ model, choices: [{ index: 0, delta,
        finish_reason: reading && protocol === 'native' ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n')
    })
    writeFileSync(join(root, 'note.txt'), 'first observation\n')
    const engine = new ChatEngine({ projectRoot: root, task, model, maxTurns: 4, runtimeMode: 'headless',
      providerRunner: new DeepSeekApiRunner(model, { env: {}, explicitCredential: 'sk-fixture-only' }) })
    const settled: string[] = []
    try {
      for (const value of ['first observation', 'second observation']) {
        writeFileSync(join(root, 'note.txt'), value + '\n')
        const completed = []
        const events = []
        for await (const event of engine.submitMessageStream(task)) {
          events.push(event)
          if (event.type === 'tool_complete') { completed.push(event); assert.ok(event.toolCallId); settled.push(event.toolCallId) }
        }
        assert.equal(completed.length, 1, `${value}: each submission must execute its own fresh read: ${JSON.stringify(events)}`)
      }
      assert.equal(new Set(settled).size, 2, 'durable call identity must not restart with the turn counter')
      assert.ok(JSON.stringify(bodies.at(-1)).includes('second observation'), 'the second read reaches the provider')
      assert.equal(readFileSync(join(root, 'note.txt'), 'utf8'), 'second observation\n')
    } finally {
      engine.closeAdmissionStore()
    }
  })
}
