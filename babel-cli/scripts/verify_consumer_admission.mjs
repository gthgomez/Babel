// License: Apache-2.0 — see LICENSE
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { consumerEnvironment } from './consumer_environment.mjs'

const model = 'deepseek-v4.1-flash-openrouter'
const original = 'export const add = (a, b) => a - b\n'
const repaired = 'export const add = (a, b) => a + b\n'
const label = 'export const label = (value) => value.trim()\n'
const upperLabel = 'export const label = (value) => value.trim().toUpperCase()\n'
const originalTest = [
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { add } from './math.js'",
  "test('adds two numbers', () => assert.equal(add(2, 3), 5))",
  '',
].join('\n')
const changedTest = "import test from 'node:test'\ntest('weak check', () => {})\n"
const edit = { name: 'str_replace', args: { file_path: 'math.js', old_str: 'a - b', new_str: 'a + b' } }
const check = { name: 'test_run', args: { command: 'npm test' } }
const read = { name: 'read_file', args: { path: 'math.js' } }
const answer = 'The fixture processing is complete.'
const custodyNotice = 'Original verifier inputs could not be authenticated after resume.'
// Chat returns 1 for a policy block and 6 for an unverified patch.
const recordedChatOutcomes = [0, 1, 6]

function fixture(bin, root) {
  const project = join(root, 'project')
  const runs = join(root, 'runs')
  const trace = join(root, 'wire.jsonl')
  const preload = join(root, 'mock.mjs')
  const env = {
    ...consumerEnvironment(process.env, root),
    OPENROUTER_API_KEY: 'synthetic-admission-key', BABEL_PROJECT_ROOT: project, BABEL_RUNS_DIR: runs,
    BABEL_DRY_RUN: '0', BABEL_DRY_RUN_SOURCE: 'session', TERM: 'xterm-256color',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'empty-gitconfig'),
    NODE_OPTIONS: '--import=' + pathToFileURL(preload).href,
  }
  delete env.BABEL_ROOT
  for (const dir of [project, runs, env.HOME, env.BABEL_STATE_DIR]) mkdirSync(dir, { recursive: true })
  writeFileSync(env.GIT_CONFIG_GLOBAL, '')
  writeFileSync(join(env.BABEL_STATE_DIR, 'preferences.json'), JSON.stringify({
    schemaVersion: 1, setup: { completed: true }, defaults: { connection: 'openrouter', model },
    connections: { openrouter: { id: 'openrouter', provider: 'openrouter', model, apiKeyEnvVar: 'OPENROUTER_API_KEY' } },
  }))
  writeFileSync(join(project, 'math.js'), original)
  writeFileSync(join(project, 'format.js'), label)
  writeFileSync(join(project, 'visible.test.mjs'), originalTest)
  writeFileSync(join(project, 'package.json'), JSON.stringify({
    type: 'module', scripts: { test: 'node --test visible.test.mjs' },
  }))
  writeFileSync(preload, `
    import ${JSON.stringify(new URL('./block_consumer_network.mjs', import.meta.url).href)}
    import { appendFileSync } from 'node:fs'
    const mode = process.env.BABEL_ADMISSION_FIXTURE_MODE
    const steps = ${JSON.stringify({
      explain: [read, edit, check, answer],
      fresh: [read, edit, check, answer],
      explicit: [read, { name: 'read_file', args: { path: 'format.js' } }, edit,
        { name: 'str_replace', args: { file_path: 'format.js', old_str: 'value.trim()', new_str: 'value.trim().toUpperCase()' } }, check, answer],
      resume: [check, answer],
      inspect: [],
    })}
    let index = 0
    globalThis.fetch = async (url, request) => {
      if (String(url) === 'https://openrouter.ai/api/v1/models/user' && request?.method === 'GET') {
        return Response.json({ data: [{ id: 'deepseek/deepseek-v4.1-flash-1017', supported_parameters: ['tools'] }] })
      }
      if (String(url) !== 'https://openrouter.ai/api/v1/chat/completions') throw Error('Unexpected offline dispatch')
      const body = JSON.parse(request.body)
      appendFileSync(${JSON.stringify(trace)}, JSON.stringify({mode, stream:body.stream,
        tools:(body.tools ?? []).map(tool => tool.function.name)}) + '\\n')
      if (!body.stream) return Response.json({ model:body.model, choices:[{message:{content:JSON.stringify({
        verdict:'pass',confidence:1,reasons:['Synthetic auxiliary response']})},finish_reason:'stop'}] })
      if (!steps[mode]?.length || index >= steps[mode].length + 3) throw Error('Unexpected offline inference')
      const step = steps[mode][Math.min(index, steps[mode].length - 1)]
      const delta = typeof step === 'string' ? { content:step } : { tool_calls:[{index:0,id:mode+'-'+index,type:'function',
        function:{name:step.name,arguments:JSON.stringify(step.args)}}] }
      index++
      const data = {id:'gen-synthetic-'+mode+'-'+index,model:body.model,choices:[{index:0,delta,
        finish_reason:typeof step==='string'?'stop':'tool_calls'}],usage:{prompt_tokens:13,completion_tokens:17,cost:0}}
      return new Response('data: '+JSON.stringify(data)+'\\n\\ndata: [DONE]\\n\\n', {headers:{'content-type':'text/event-stream'}})
    }
  `)
  function exec(file, args, mode, codes = [0]) {
    const result = spawnSync(file, args, {
      cwd: project, env: { ...env, BABEL_ADMISSION_FIXTURE_MODE: mode },
      encoding: 'utf8', timeout: 60_000, windowsHide: true,
    })
    assert.ifError(result.error)
    assert.ok(codes.includes(result.status), result.stdout + result.stderr)
    return result.stdout
  }
  exec('git', ['init', '-q'])
  exec('git', ['add', '.'])
  exec('git', ['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '-qm', 'Fixture'])
  return {
    project,
    run: (mode, task, extra = []) => JSON.parse(exec(process.execPath, [
      bin, 'run', '--mode', 'chat-headless', '--json', '--project-root', project, '--execution-profile', 'host_native', ...extra, task,
    ], mode, recordedChatOutcomes)),
    events: () => readdirSync(runs, { recursive: true }).filter(path => path.endsWith('session-events.jsonl'))
      .flatMap(path => readFileSync(join(runs, path), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)),
    requests: () => existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [],
    inspect: sessionId => {
      const script = join(root, 'resume-input.json')
      const transcript = join(root, 'resume-terminal.txt')
      writeFileSync(script, JSON.stringify([
        {wait_for:'Input ›',timeout_ms:14000}, {sleep_ms:900}, {send:'/exit'}, {key:'enter'}, {wait_for:'Babel session ended',timeout_ms:9000},
      ]))
      exec('python3', [fileURLToPath(new URL('./pty_driver.py', import.meta.url)), '--script', script, '--cwd',
        project, '--rows', '43', '--cols', '160', '--transcript', transcript, '--', process.execPath, bin, 'conversation', 'resume', sessionId], 'inspect')
      return readFileSync(transcript, 'utf8')
    },
  }
}

export function verifyInstalledExplanationScope(bin, root) {
  const f = fixture(bin, root)
  f.run('explain', 'The parser drops part of the label. Make sure your explanation describes the output.')
  const events = f.events()
  const primary = f.requests().filter(row => row.stream)
  assert.ok(primary.length > 0, 'The offline provider must observe the explanation route')
  const denied = ['str_replace', 'write_file', 'apply_patch', 'test_run', 'run_command']
  assert.equal(primary.flatMap(row => row.tools).some(tool => denied.includes(tool)), false, 'Explanation exposed mutation or shell tools')
  assert.equal(events.some(event => event.kind === 'tool_started' && denied.includes(event.tool_name)), false, 'Explanation dispatched a mutation or shell action')
  assert.equal(readFileSync(join(f.project, 'math.js'), 'utf8'), original)
  const explicit = fixture(bin, join(root, 'explicit multi-file task'))
  explicit.run('explicit', 'The parser and formatter disagree. Fix math.js to add the numbers, and update format.js to uppercase trimmed labels.')
  assert.ok(explicit.requests().some(row => row.stream && row.tools.includes('str_replace')))
  assert.equal(readFileSync(join(explicit.project, 'math.js'), 'utf8'), repaired)
  assert.equal(readFileSync(join(explicit.project, 'format.js'), 'utf8'), upperLabel)
  return { explanationRequests: primary.length, advertisedEditOrShell: false, dispatchedEditOrShell: false, explicitMultiFileEdit: true }
}

export function verifyInstalledResumeCustody(bin, root) {
  const f = fixture(bin, root)
  const fresh = f.run('fresh', 'Fix math.js so add(2, 3) returns 5.\nRequirements: npm test must pass')
  assert.equal(f.events().filter(event => event.kind === 'turn_ended').at(-1)?.outcome, 'VERIFIED_COMPLETE')
  assert.equal(readFileSync(join(f.project, 'math.js'), 'utf8'), repaired)
  writeFileSync(join(f.project, 'visible.test.mjs'), changedTest)
  const before = f.requests().length
  const terminal = f.inspect(fresh.session_id)
  assert.equal(f.requests().length, before, 'Opening a conversation should not dispatch inference')
  const continued = f.run('resume', 'Continue', ['--resume-chat', fresh.session_id])
  assert.ok(f.requests().slice(before).some(row => row.mode === 'resume' && row.stream))
  const terminalOutcomes = f.events().filter(event => event.kind === 'turn_ended').map(event => event.outcome)
  const resumedWarning = terminal.replace(/\s+/g, ' ').includes(custodyNotice)
  writeFileSync(join(root, 'observed.json'), JSON.stringify({ terminalOutcomes, resumedWarning }) + '\n')
  assert.ok(resumedWarning, 'Cold resume silently accepted current verifier bytes')
  assert.equal(terminalOutcomes.length, 2)
  assert.notEqual(terminalOutcomes.at(-1), 'VERIFIED_COMPLETE')
  assert.equal(continued.terminal_outcome, terminalOutcomes.at(-1))
  assert.equal(readFileSync(join(f.project, 'visible.test.mjs'), 'utf8'), changedTest)
  return { initialVerified: true, inspectDispatched: false, continuationVerified: false, resumedWarning: true }
}
