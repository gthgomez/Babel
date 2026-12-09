// License: Apache-2.0 — see LICENSE
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { consumerEnvironment } from './consumer_environment.mjs'

const goModel = 'deepseek-v4.1-flash'
const goUrl = 'https://opencode.ai/zen/go/v1/chat/completions'
const localUrl = 'http://localhost:11434/v1/chat/completions'
const localModel = 'fixture-local'
const key = 'synthetic-only-go-read-lanes-fixture'
const answerText = 'Hello from the installed route fixture.'
const planText = 'Plan from the installed route fixture.'
const guard = new URL('./block_consumer_network.mjs', import.meta.url).href

/** Every provider response is driven by the guarded preload. No service is contacted. */
function profile(bin, root) {
  const project = join(root, 'project')
  const wire = join(root, 'wire.jsonl')
  const preload = join(root, 'guarded-fetch.mjs')
  const env = consumerEnvironment(process.env, root)
  delete env.BABEL_DRY_RUN
  Object.assign(env, {
    BABEL_OPENCODE_GO_API_KEY: key, BABEL_PROJECT_ROOT: project,
    BABEL_RUNS_DIR: join(root, 'runs'), NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
  })
  mkdirSync(project, { recursive: true })
  mkdirSync(env.HOME, { recursive: true })
  const git = spawnSync('git', ['init', '--quiet'], { env, cwd: project, encoding: 'utf8', timeout: 30_000 })
  assert.equal(git.status, 0, git.error?.message ?? git.stderr)
  writeFileSync(join(project, 'README.md'), '# Synthetic Go read lane project\n')
  writeFileSync(preload, `
    import ${JSON.stringify(guard)};
    import {appendFileSync} from 'node:fs';
    let planAttempts = 0;
    globalThis.fetch = async (url, request) => {
      const body = JSON.parse(String(request?.body ?? '{}'));
      const headers = new Headers(request?.headers);
      const text = JSON.stringify(body.messages);
      const stage = text.includes('# Babel Lite Read-Only Discovery') ? 'discovery'
        : text.includes('# Babel Lite Plan') ? 'plan'
        : text.includes('# Babel Ask') ? 'ask' : 'chat';
      const local = String(url) === ${JSON.stringify(localUrl)};
      const valid = request?.method === 'POST' && (local
        ? body.model === ${JSON.stringify(localModel)} && !headers.has('authorization')
        : String(url) === ${JSON.stringify(goUrl)} && body.model === ${JSON.stringify(goModel)} &&
          headers.get('authorization') === 'Bearer ' + ${JSON.stringify(key)});
      appendFileSync(${JSON.stringify(wire)}, JSON.stringify({
        endpoint: String(url), stage, model: body.model, session: headers.get('x-opencode-session'),
        stream: body.stream, valid,
      }) + '\\n');
      if (!valid) throw new Error('Unexpected mock request');
      if (process.env.BABEL_FIXTURE_GO_RESPONSE === 'quota') return new Response('{}', { status: 429 });
      const output = stage === 'discovery'
        ? { actions: [{ type: 'finish', summary: 'Synthetic discovery complete.', verification: [] }] }
        : stage === 'plan'
          ? { schema_version: 1, status: 'PLAN_READY', summary: ${JSON.stringify(planText)},
              answer: ${JSON.stringify(planText)}, steps: [], likely_files: [], risks: [], verification: [], next: [] }
          : { schema_version: 1, status: 'ANSWER_READY', summary: ${JSON.stringify(answerText)},
              answer: ${JSON.stringify(answerText)}, facts: [], assumptions: [], evidence: [], next: [] };
      const content = stage === 'chat' ? ${JSON.stringify(answerText)}
        : stage === 'plan' && ++planAttempts === 1 && process.env.BABEL_FIXTURE_GO_RESPONSE === 'retry'
          ? 'mock invalid JSON' : JSON.stringify(output);
      const completion = { role: 'assistant', content };
      const packet = { id: 'fixture', model: body.model, choices: [{ index: 0,
        ...(body.stream ? { delta: completion } : { message: completion }), finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } };
      return body.stream
        ? new Response('data: ' + JSON.stringify(packet) + '\\n\\ndata: [DONE]\\n\\n', { headers: { 'content-type': 'text/event-stream' } })
        : Response.json(packet);
    };
  `)
  function cli(args, mode) {
    writeFileSync(wire, '')
    const result = spawnSync(process.execPath, [bin, ...args], {
      env: { ...env, ...(mode ? { BABEL_FIXTURE_GO_RESPONSE: mode } : {}) },
      cwd: project, encoding: 'utf8', timeout: 45_000, windowsHide: true,
    })
    assert.ifError(result.error)
    const output = result.stdout + result.stderr
    assert.ok(!output.includes(key), 'Synthetic credential leaked into CLI output')
    const requests = readFileSync(wire, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    assert.ok(requests.every(request => request.valid), 'Unexpected route, model or credential on mocked wire')
    return { status: result.status, output, requests }
  }
  function configure(...args) {
    const { status, output, requests } = cli(args)
    assert.equal(status, 0, output)
    assert.deepEqual(requests, [], 'Configuration must never request inference')
  }
  configure('provider', 'connect', 'opencode-go', '--model', goModel)
  configure('provider', 'use', 'opencode-go', '--save', 'user')
  return {
    cli, configure,
    cap: () => JSON.parse(readFileSync(join(env.BABEL_STATE_DIR, 'preferences.json'), 'utf8')).defaults.budgetUsd,
  }
}

export function verifyInstalledOpenCodeGoRead(bin, root) {
  const readCommands = [
    ['plan', 'Plan a small change.'],
    ['ask', 'What is this project?'],
    ['run', 'What is this project?'],
  ]
  const capped = profile(bin, join(root, 'finite cap'))
  capped.configure('settings', 'set', 'budgetUsd', '0.25')
  capped.configure('provider', 'connect', 'ollama', '--model', localModel)
  capped.configure('provider', 'use', 'ollama', '--save', 'user')
  const selector = `connection/opencode-go/${goModel}`
  for (const [command, task] of readCommands) {
    const result = capped.cli([command, '--model', selector, '--json', task])
    assert.notEqual(result.status, 0, result.output)
    assert.match(result.output, /BUDGET_UNSUPPORTED/, command)
    assert.deepEqual(result.requests, [], command)
  }
  assert.equal(capped.cap(), 0.25)
  const local = capped.cli(['plan', '--json', readCommands[0][1]])
  assert.equal(local.status, 0, local.output)
  assert.match(local.output, /PLAN_READY/)
  assert.ok(local.requests.length > 0)
  assert.ok(local.requests.every(request => request.endpoint === localUrl && request.session === null))

  capped.configure('provider', 'use', 'opencode-go', '--save', 'user')
  const finiteChat = capped.cli(['run', '--mode', 'chat-headless', '--json', 'Hello!'])
  assert.notEqual(finiteChat.status, 0, finiteChat.output)
  assert.match(finiteChat.output, /COST_ACCOUNTING_INCOMPLETE/)
  assert.deepEqual(finiteChat.requests, [])

  const standard = profile(bin, join(root, 'no local cap'))
  assert.equal(standard.cap(), undefined)
  const controls = [
    ['chat', ['run', '--mode', 'chat-headless', '--json', 'Hello!'], ['chat'], answerText],
    ['plan', ['plan', '--json', readCommands[0][1]], ['discovery', 'plan'], planText],
    ['ask', ['ask', '--json', readCommands[1][1]], ['discovery', 'ask'], answerText],
    ['read-only Run', ['run', '--json', readCommands[2][1]], ['discovery', 'ask'], answerText],
    ['plan retry', ['plan', '--json', readCommands[0][1]], ['discovery', 'plan', 'plan'], planText, 'retry'],
  ]
  const sessions = new Set()
  const evidence = []
  for (const [label, args, stages, expected, mode] of controls) {
    const result = standard.cli(args, mode)
    assert.equal(result.status, 0, label + ': ' + result.output)
    assert.ok(result.output.includes(expected), label + ': ' + result.output)
    assert.deepEqual(result.requests.map(request => request.stage), stages, label)
    const session = result.requests[0].session
    assert.ok(session, label)
    assert.ok(result.requests.every(request => request.endpoint === goUrl && request.session === session), label)
    assert.ok(result.requests.filter(request => request.stage === 'ask').every(request => request.stream === false), label)
    assert.ok(!sessions.has(session), 'Task grant reused across independent commands')
    sessions.add(session)
    evidence.push({ label, stages, oneSession: true })
  }
  const quota = standard.cli(['plan', '--json', readCommands[0][1]], 'quota')
  assert.notEqual(quota.status, 0, quota.output)
  assert.match(quota.output, /quota or rate limit exhausted/i)
  assert.deepEqual(quota.requests.map(request => request.stage), ['discovery'])
  assert.equal(standard.cap(), undefined)
  return { evidence, resolvedGoWithSavedLocalCap: ['plan', 'ask', 'run'], finiteChatRequests: 0,
    localWithCapRequests: local.requests.length, quotaRequests: quota.requests.length }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  console.log(JSON.stringify(verifyInstalledOpenCodeGoRead(resolve(process.argv[2]), resolve(process.argv[3]))))
}
