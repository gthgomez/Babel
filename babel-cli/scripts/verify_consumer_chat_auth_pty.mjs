// License: Apache-2.0 — see LICENSE
/** Run with `node scripts/verify_consumer_chat_auth_pty.mjs <installed bin/babel.js> <evidence dir>`. */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { consumerEnvironment } from './consumer_environment.mjs'

const [entry, output] = process.argv.slice(2)
assert.ok(entry && output, 'Expected an installed Babel entry and an evidence directory')
const bin = resolve(entry)
const evidence = resolve(output)
const authTitle = 'Provider authentication was rejected'
const answer = 'The fixture currently subtracts the second operand.'
const inspect = 'Inspect math.js and explain its calculation.'
const model = 'deepseek/deepseek-v4.1-flash-1017'
const summary = 'Source reads: 1 successful operation this turn.'

function replay(name, replies, turns) {
  const root = mkdtempSync(join(tmpdir(), 'babel-auth-pty-'))
  const workspace = join(root, 'workspace')
  const receipt = join(evidence, name)
  const wire = join(root, 'wire.jsonl')
  try {
    const env = {
      ...consumerEnvironment(process.env, root),
      TERM: 'xterm-256color', LANG: 'C.UTF-8', BABEL_DRY_RUN: '0',
      BABEL_PROJECT_ROOT: workspace, BABEL_RUNS_DIR: join(root, 'runs'),
      GIT_CONFIG_NOSYSTEM: '1', OPENROUTER_API_KEY: 'synthetic-auth-pty-credential',
    }
    delete env.BABEL_ROOT
    for (const dir of [env.HOME, env.BABEL_STATE_DIR, workspace, receipt]) mkdirSync(dir, { recursive: true })
    writeFileSync(join(env.BABEL_STATE_DIR, 'preferences.json'), JSON.stringify({
      schemaVersion: 1, connections: { openrouter: { id: 'openrouter', provider: 'openrouter', model } },
      defaults: { connection: 'openrouter', model, budgetUsd: 'unlimited' }, setup: { completed: true },
    }))
    writeFileSync(join(workspace, 'math.js'), 'export const add = (a, b) => a - b\n')
    const git = (...args) => execFileSync('git', args, { cwd: workspace, env, stdio: 'pipe' })
    git('init', '-q')
    git('add', 'math.js')
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture')

    const preload = join(root, 'provider.mjs')
    writeFileSync(preload, String.raw`
import { appendFileSync } from 'node:fs'
import ${JSON.stringify(new URL('./block_consumer_network.mjs', import.meta.url).href)}
const replies = ${JSON.stringify(replies)}
globalThis.fetch = async (url, init) => {
  if (String(url) === 'https://openrouter.ai/api/v1/models/user' && init?.method === 'GET' && !init.body) {
    return Response.json({ data: [{ id: ${JSON.stringify(model)}, supported_parameters: ['tools'] }] })
  }
  if (String(url) !== 'https://openrouter.ai/api/v1/chat/completions') throw new Error('Unexpected mock endpoint')
  const body = JSON.parse(String(init?.body ?? '{}'))
  const reply = replies.shift()
  appendFileSync(${JSON.stringify(wire)}, JSON.stringify({ reply, stream: Boolean(body.stream) }) + '\n')
  if (!body.stream || !reply) throw new Error('Unexpected mock request')
  if (reply === 'reject') return Response.json({ error: { message: 'Fixture unauthorized', code: 401 } }, { status: 401 })
  const read = reply === 'read'
  const delta = read ? { tool_calls: [{ index: 0, id: 'fixture-read', type: 'function',
    function: { name: 'read_file', arguments: JSON.stringify({ path: 'math.js' }) } }] }
    : { content: ${JSON.stringify(answer)} }
  const packet = { model: body.model, choices: [{ index: 0, delta, finish_reason: read ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 17, completion_tokens: 6, total_tokens: 23 } }
  return new Response('data: ' + JSON.stringify(packet) + '\n\ndata: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } })
}
`)

    const steps = join(root, 'steps.json')
    const submit = ([task, expected]) => [
      { send: task }, { key: 'enter' }, { wait_for: expected, timeout_ms: 24000 }, { sleep_ms: 450 },
    ]
    writeFileSync(steps, JSON.stringify([
      { wait_for: 'Input ›', timeout_ms: 12000 }, ...turns.flatMap(submit),
      { send: '/exit' }, { key: 'enter' }, { wait_for: 'Babel session ended', timeout_ms: 12000 },
    ]))
    const transcript = join(receipt, 'transcript.txt')
    const result = spawnSync('python3', [fileURLToPath(new URL('./pty_driver.py', import.meta.url)),
      '--ordered', '--script', steps, '--cwd', workspace, '--rows', '42', '--cols', '160',
      '--transcript', transcript, '--raw-transcript', join(receipt, 'transcript.raw'),
      '--', process.execPath, '--import', pathToFileURL(preload).href, bin,
    ], { cwd: workspace, env, encoding: 'utf8', timeout: 60000 })
    writeFileSync(join(receipt, 'driver.json'), result.stdout)
    assert.ifError(result.error)
    assert.equal(result.status, 0, `${name} did not finish. See ${receipt}`)
    const requests = readFileSync(wire, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    writeFileSync(join(receipt, 'wire.json'), JSON.stringify(requests, null, 2))
    assert.deepEqual(requests, replies.map(reply => ({ reply, stream: true })))
    return readFileSync(transcript, 'utf8')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const firstReject = replay('first-reject', ['reject'], [['Hello!', authTitle]])
assert.doesNotMatch(firstReject, /Source reads:|Coverage completeness|Not run — not verified/)

const priorRead = replay('prior-read', ['read', 'answer', 'reject'], [[inspect, answer], ['Hello!', authTitle]])
assert.match(priorRead, /read_file\s+math\.js/)
assert.doesNotMatch(priorRead.slice(priorRead.indexOf(authTitle)), /Source reads: \d+ successful operations? this turn\./)

const currentRead = replay('current-read', ['read', 'reject'], [[inspect, authTitle]])
assert.match(currentRead, /read_file\s+math\.js/)
assert.ok(currentRead.slice(currentRead.indexOf(authTitle)).includes(summary), 'Auth card omitted its completed read')
assert.doesNotMatch(currentRead, /Visual checks|Coverage completeness|Not run — not verified/)
console.log(JSON.stringify({ ok: true, cases: ['first-reject', 'prior-read', 'current-read'] }))
