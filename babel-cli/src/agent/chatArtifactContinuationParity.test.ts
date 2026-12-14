import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatEngine } from './chatEngine.js'
import { DeepSeekApiRunner } from '../runners/deepSeekApi.js'
import { attachSessionAdmissionStore } from '../interactive/execution/chatTransport.js'
import { withExecutionPolicyChoice } from '../config/executionPolicySelection.js'
import { grantWorkspaceTrust, inspectWorkspaceTrust, withWorkspaceTrust } from '../config/workspaceTrust.js'

for (const protocol of ['text', 'native'] as const) for (const source of ['file', 'process'] as const) {
  test(`${protocol} can discover and read a bounded ${source} continuation`, async t => {
    const base = mkdtempSync(join(tmpdir(), 'babel-artifact-protocol-'))
    const root = join(base, 'project')
    mkdirSync(root)
    const keys = ['BABEL_RUNS_DIR', 'BABEL_STATE_DIR', 'BABEL_TOOL_PROFILE', 'BABEL_NATIVE_TOOLS']
    const saved = keys.map(key => process.env[key])
    t.after(() => {
      for (const [i, key] of keys.entries()) {
        if (saved[i] === undefined) delete process.env[key]
        else process.env[key] = saved[i]
      }
      rmSync(base, { recursive: true, force: true })
    })
    process.env['BABEL_RUNS_DIR'] = join(base, 'runs')
    process.env['BABEL_STATE_DIR'] = join(base, 'state')
    process.env['BABEL_TOOL_PROFILE'] = protocol
    delete process.env['BABEL_NATIVE_TOOLS']
    const sentinel = 'TAIL_CUSTODY_SENTINEL'
    writeFileSync(join(root, 'large.txt'), Array.from({ length: 5000 }, (_, i) => `line ${i} ordinary repository content`).join('\n') + '\n' + sentinel + ': retained tail\n')
    writeFileSync(join(root, 'emit.cjs'), `console.log('ordinary diagnostic line\\n'.repeat(5000));console.log('${sentinel}: retained tail');console.log('ordinary diagnostic line\\n'.repeat(5000))`)
    const diagnostics: unknown[] = []
    let requests = 0
    let continuationSeen = false
    let sentinelSeen = false
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
      const request = JSON.parse(String(init.body)) as { messages: Array<{role: string; content: string}> }
      diagnostics.push({ index: requests, roles: request.messages.map(m => m.role), tail: JSON.stringify(request.messages).slice(-1800) })
      const latest = request.messages.filter(message => ['tool', 'user'].includes(message.role)).map(message => String(message.content)).join('\n')
      let tool: string | undefined
      let args: Record<string, string | number> = {}
      if (requests === 0) { tool = source === 'file' ? 'read_file' : 'run_command'; args = source === 'file' ? { path: 'large.txt' } : { command: 'node emit.cjs' } }
      else if (requests === 1) {
        if (source === 'file') {
          continuationSeen = latest.includes('read_range')
          assert.equal(continuationSeen, true, 'file observation must explain its bounded continuation')
          tool = 'read_range'; args = { file_path: 'large.txt', start_line: 5001, end_line: 5001 }
        } else {
          const artifactId = latest.match(/artifact_id:\s*([a-f0-9-]{36})/)?.[1]
          continuationSeen = artifactId !== undefined
          assert.ok(artifactId, `bounded observation must include the retained output handle (${protocol})`)
          tool = 'read_artifact'; args = { artifact_id: artifactId, query: sentinel }
        }
      } else {
        sentinelSeen ||= latest.includes(sentinel + ': retained tail')
      }
      const index = requests++
      const delta = tool ? protocol === 'native'
        ? { tool_calls: [{ index: 0, id: `artifact-call-${index}`, type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] }
        : { content: `[TOOL:${tool}]\n` + Object.entries(args).map(([key, value]) => `${key}: ${value}`).join('\n') }
        : { content: 'The retained tail contains the requested marker. No files were changed.' }
      return new Response('data: ' + JSON.stringify({ model: 'deepseek-v4-flash', choices: [{ index: 0, delta,
        finish_reason: tool && protocol === 'native' ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n')
    })
    const task = source === 'file' ? 'Read large.txt and report the value of TAIL_CUSTODY_SENTINEL. Do not edit any files.' : 'Run node emit.cjs. Report the value of TAIL_CUSTODY_SENTINEL from its output.'
    const executionPolicy = { profile: 'host_native', source: 'persisted', expectedBoundary: 'host' } as const
    grantWorkspaceTrust(inspectWorkspaceTrust(root), process.env)
    const engine = withExecutionPolicyChoice(executionPolicy, () => new ChatEngine({ projectRoot: root, task,
      executionPolicy, model: 'deepseek-v4-flash', maxTurns: 4, runtimeMode: 'headless',
      providerRunner: new DeepSeekApiRunner('deepseek-v4-flash', { env: {}, explicitCredential: 'sk-fixture-only' }) }))
    attachSessionAdmissionStore(engine)
    try {
      await withWorkspaceTrust(async () => {
        for await (const event of engine.submitMessageStream(task)) { if (['tool_complete','tool_failed','error','done'].includes(event.type)) diagnostics.push(event) }
      }, { env: process.env, confirm: async () => false })
      assert.equal(continuationSeen, true, JSON.stringify(diagnostics).slice(-7000))
      assert.equal(sentinelSeen, true, 'Continuation result must reach the model: ' + JSON.stringify(diagnostics).slice(-6500))
    } finally { engine.closeAdmissionStore() }
  })
}
