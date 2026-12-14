// License: Apache-2.0 — see LICENSE
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { consumerEnvironment } from './consumer_environment.mjs'
import { trustSyntheticWorkspace } from './consumer_workspace_trust.mjs'

const model = 'deepseek-v4.1-flash-openrouter'
const original = 'export const add = (a, b) => a - b\n'
const corrected = 'export const add = (a, b) => a + b\n'
const cutoff = { index: 0, id: 'incomplete-edit', type: 'function',
  function: { name: 'str_replace', arguments: '{"file_path":"math.js","old_str":' } }
const read = { name: 'read_file', arguments: { path: 'math.js' } }
const change = { name: 'str_replace', arguments: { file_path: 'math.js', old_str: 'a - b', new_str: 'a + b' } }
const wait = { name: 'run_command', arguments: { command: 'npm run wait', background: true } }

function runFixture(bin, root, scenario) {
  const project = join(root, 'project')
  const runs = join(root, 'runs')
  const journal = join(root, 'wire.jsonl')
  const preload = join(root, 'fixture.mjs')
  const env = {
    ...consumerEnvironment(process.env, root),
    OPENROUTER_API_KEY: 'synthetic-router-credential',
    BABEL_PROJECT_ROOT: project, BABEL_RUNS_DIR: runs, BABEL_NATIVE_TOOLS: 'enabled',
    BABEL_TOOL_PROFILE: 'native', BABEL_DRY_RUN: '0', BABEL_DRY_RUN_SOURCE: 'session',
    ...(scenario === 'zero' ? { BABEL_REASONING_EFFORT: 'none' } : {}),
  }
  delete env.BABEL_ROOT
  for (const dir of [project, runs, env.HOME, env.BABEL_STATE_DIR]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(env.BABEL_STATE_DIR, 'preferences.json'), JSON.stringify({
    schemaVersion: 1, setup: { completed: true }, defaults: { connection: 'openrouter', model },
    connections: { openrouter: { id: 'openrouter', provider: 'openrouter', model, apiKeyEnvVar: 'OPENROUTER_API_KEY' } },
  }))
  writeFileSync(join(project, 'math.js'), original)
  writeFileSync(join(project, 'README.md'), '# Arithmetic fixture\n')
  const ready = join(root, 'child-ready')
  const release = join(root, 'child-release')
  writeFileSync(join(project, 'wait.mjs'), `
    import { existsSync, renameSync, writeFileSync } from 'node:fs'
    const hold = setInterval(() => {
      if (existsSync(${JSON.stringify(release)})) clearInterval(hold)
    }, 25)
    setTimeout(() => {
      clearInterval(hold)
      process.exitCode = 1
    }, 45_000).unref()
    writeFileSync(${JSON.stringify(ready + '.tmp')}, String(process.pid), { flag: 'wx' })
    renameSync(${JSON.stringify(ready + '.tmp')}, ${JSON.stringify(ready)})
  `)
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'cutoff-fixture', scripts: { wait: 'node wait.mjs' } }))
  function git(...args) {
    const result = spawnSync('git', args, { cwd: project, env, encoding: 'utf8', timeout: 30_000 })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
  }
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', 'commit', '-qm', 'Fixture')
  if (scenario === 'uncertain') trustSyntheticWorkspace(bin, project, env)
  const steps = scenario === 'settled' ? [read, change]
    : scenario === 'uncertain' ? [wait]
      : scenario === 'positive' ? [read] : []
  writeFileSync(preload, `
    import ${JSON.stringify(new URL('./block_consumer_network.mjs', import.meta.url).href)}
    import { appendFileSync, existsSync, readFileSync } from 'node:fs'
    import { setTimeout as delay } from 'node:timers/promises'
    const steps = ${JSON.stringify(steps)}
    const scenario = ${JSON.stringify(scenario)}
    const journal = ${JSON.stringify(journal)}
    const ready = ${JSON.stringify(ready)}
    const mode = process.env.BABEL_CUTOFF_FIXTURE_MODE
    const resumed = mode === 'continue'
    const requestSteps = resumed ? (scenario === 'uncertain' ? [${JSON.stringify(read)}] : []) : steps
    let index = 0
    globalThis.fetch = async (url, request) => {
      if (String(url) !== 'https://openrouter.ai/api/v1/chat/completions') throw new Error('Unexpected fixture request')
      const body = JSON.parse(request.body)
      const n = ++index
      let pendingChild = false
      if (scenario === 'uncertain' && mode === 'initial' && n === steps.length + 1) {
        const deadline = Date.now() + 10_000
        while (!existsSync(ready) && Date.now() < deadline) await delay(25)
        const pid = Number(readFileSync(ready, 'utf8'))
        if (!Number.isInteger(pid) || pid <= 1) throw new Error('Invalid pending child PID')
        process.kill(pid, 0)
        pendingChild = true
      }
      appendFileSync(journal, JSON.stringify({ mode, n, stream: body.stream,
        maxTokens: body.max_tokens, effort: body.reasoning_effort ?? null, model: body.model, pendingChild }) + '\\n')
      if (!body.stream || n > requestSteps.length + 1) throw new Error('Unexpected extra provider dispatch')
      const step = requestSteps[n - 1]
      const positive = resumed || scenario === 'positive'
      const delta = step ? { tool_calls: [{ index: 0, id: 'completed-' + n, type: 'function',
        function: { name: step.name, arguments: JSON.stringify(step.arguments) } }] }
        : positive ? { content: 'The fixture contains arithmetic code.' } : { tool_calls: [${JSON.stringify(cutoff)}] }
      const finish = step ? 'tool_calls' : positive ? 'stop' : 'length'
      const id = 'gen-fixture-' + mode + '-' + n
      const usage = { prompt_tokens: 13, completion_tokens: 17, total_tokens: 30, cost: scenario === 'zero' ? 0 : 0.00001 }
      const chunks = [{ id, model: body.model, provider: 'Fixture upstream', choices: [{ index: 0, delta, finish_reason: finish }],
        openrouter_metadata: { endpoints: { available: [{ selected: true, endpoint: 'fixture-endpoint', provider: 'Fixture upstream' }] },
          ...(scenario === 'missing' ? {} : { attempts: [{ provider: 'Fixture upstream', endpoint: 'fixture-endpoint', status: 200 }] }),
          route: { private: 'SYNTHETIC_ROUTER_BODY_CANARY' } },
        ...(scenario === 'missing' && !step ? {} : { usage: scenario === 'generation-conflict' ? { prompt_tokens: 12 } : usage }) }]
      if (scenario === 'generation-conflict') {
        chunks.push({ id: id + '-different', usage: { completion_tokens: 51, cost: 0.00021 }, choices: [] })
        // Neither an anonymous update nor a repetition of the first ID resolves the contradiction.
        chunks.push({ usage: { completion_tokens_details: { reasoning_tokens: 9 } }, choices: [] },
          { id, usage: { total_tokens: 63 }, choices: [] })
      } else if (scenario === 'reasoning-conflict') {
        chunks.push({ id, usage: { reasoning_tokens: 23, completion_tokens_details: { reasoning_tokens: 27 } }, choices: [] },
          { usage: { completion_tokens_details: { reasoning_tokens: 0 } }, choices: [] })
      } else if (!step && !positive && scenario !== 'missing') {
        const reasoning = scenario === 'zero' ? 0 : 11
        chunks.push({ id, usage: { completion_tokens_details: { reasoning_tokens: reasoning } }, choices: [] })
        // A sparse update of an unrelated detail must keep the accumulated count and charge.
        chunks.push({ usage: { completion_tokens_details: { audio_tokens: 0 } }, choices: [] })
      }
      const lines = [...chunks.map(value => 'data: ' + JSON.stringify(value) + '\\n\\n'), 'data: [DONE]\\n\\n',
        'data: {"usage":{"reasoning_tokens":999,"cost":1}}\\n\\n']
      const encoder = new TextEncoder()
      return new Response(new ReadableStream({ pull(controller) {
        if (lines.length === 0) controller.close()
        else controller.enqueue(encoder.encode(lines.shift()))
      } }), { status: 200, headers: { 'content-type': 'text/event-stream', 'x-request-id': 'http-fixture-' + mode + '-' + n } })
    }
  `)
  function cli(args, mode = 'initial') {
    const result = spawnSync(process.execPath, [bin, ...args], {
      cwd: project, encoding: 'utf8', timeout: 60_000, windowsHide: true,
      env: { ...env, NODE_OPTIONS: '--import=' + pathToFileURL(preload).href, BABEL_CUTOFF_FIXTURE_MODE: mode },
    })
    assert.ifError(result.error)
    assert.ok(result.stdout, result.stderr)
    assert.doesNotMatch(result.stdout + result.stderr, /synthetic-router-credential/)
    return JSON.parse(result.stdout)
  }
  const task = scenario === 'settled'
    ? 'Fix math.js so add returns the sum of its arguments.'
    : scenario === 'uncertain'
      ? 'Fix math.js so add returns the sum of its arguments. Start npm run wait as a background command before editing.'
      : 'What does this project do?'
  const args = ['run', '--mode', 'chat-headless', '--json', '--project-root', project]
  const result = cli([...args, '--execution-profile', 'host_native', task])
  assert.ok(result.run_dir, JSON.stringify(result))
  const events = () => readFileSync(join(result.run_dir, 'session-events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  const trace = () => readFileSync(journal, 'utf8').trim().split('\n').map(JSON.parse)
  const charges = () => Object.fromEntries(readdirSync(join(result.run_dir, 'task-charges')).map(file =>
    [file, JSON.parse(readFileSync(join(result.run_dir, 'task-charges', file), 'utf8'))]))
  const initial = events()
  const terminal = initial.filter(event => event.kind === 'turn_ended').at(-1)
  const deliveries = initial.filter(event => event.kind === 'model_result_delivery')
  const last = deliveries.at(-1)
  const wire = trace()
  assert.equal(wire.length, steps.length + 1, JSON.stringify(result))
  assert.equal(deliveries.length, wire.length)
  const frozen = charges()
  const rows = Object.values(frozen).flatMap(entry => entry.chargeObservations)
  const next = (result.next ?? []).join(' ')
  const initialEvidence = {
    outcome: terminal?.outcome, reason: terminal?.reason_detail, starts: initial.filter(event => event.kind === 'tool_started').map(event => event.tool_name),
    requests: wire.length, http: last.http_status ?? null, requestId: last.provider_request_id ?? null,
    generationId: last.provider_generation_id ?? null, endpoint: last.actual_endpoint_id ?? null,
    routerAttempts: last.openrouter_router_attempt ?? null, reasoning: last.actual_reasoning_tokens,
    sentCap: last.sent_output_budget, observedCap: last.provider_effective_output_budget,
    sentEffort: last.sent_reasoning_effort, observedEffort: last.observed_reasoning_effort,
    failure: last.failure_class, retryable: last.retryable, usage: result.usage, chargeObservations: rows, next,
  }
  writeFileSync(join(root, 'initial-evidence.json'), JSON.stringify(initialEvidence, null, 2) + '\n')
  assert.equal(last.provider_request_id, 'http-fixture-initial-' + wire.length)
  assert.equal(last.provider_generation_id, scenario === 'generation-conflict' ? null : 'gen-fixture-initial-' + wire.length)
  assert.equal(last.http_status, 200)
  assert.equal(last.actual_endpoint_id, 'fixture-endpoint')
  assert.equal(last.openrouter_router_attempt, scenario === 'missing' ? null : 1)
  assert.equal(last.fallback_status, scenario === 'missing' ? 'unknown' : 'none')
  assert.equal(last.observed_model_id, wire.at(-1).model)
  assert.equal(last.sent_output_budget, wire.at(-1).maxTokens)
  assert.equal(last.provider_effective_output_budget, null)
  assert.equal(last.sent_reasoning_effort, wire.at(-1).effort)
  assert.equal(last.observed_reasoning_effort, null)
  assert.doesNotMatch(JSON.stringify(deliveries), /SYNTHETIC_ROUTER_BODY_CANARY|synthetic-router-credential/)
  if (scenario === 'positive') {
    assert.equal(last.status, 'delivered')
    assert.equal(last.actual_reasoning_tokens, null)
    assert.ok(initial.some(event => event.kind === 'tool_completed' && event.tool_name === 'read_file'))
    assert.match(JSON.stringify(result), /fixture contains arithmetic code/)
    return { scenario, requests: wire.length, completedText: true, completedTool: true }
  }
  assert.equal(terminal?.outcome, 'INFRA_FAILURE')
  assert.equal(terminal?.reason_detail, 'output_truncated')
  assert.equal(last.failure_receipt.http_status, 200)
  assert.equal(last.failure_receipt.failure_class, 'INCOMPLETE_STREAM')
  assert.equal(last.retryable, false)
  assert.equal(initial.some(event => event.kind === 'tool_started' && event.tool_call_id === 'incomplete-edit'), false)
  assert.equal(readFileSync(join(project, 'math.js'), 'utf8'), scenario === 'settled' ? corrected : original)
  assert.match(next, /enter Continue on its own/)
  assert.match(next, scenario === 'settled' ? /retained changes.*verification/ :
    scenario === 'uncertain' ? /reconcile any uncertain or in-flight effects/ : /This turn made no file changes/)
  if (scenario === 'uncertain') {
    const starts = initial.filter(event => event.kind === 'tool_started' && event.tool_name === 'run_command')
    const acknowledgements = initial.filter(event => event.kind === 'background_acknowledged')
    assert.equal(starts.length, 1)
    assert.equal(acknowledgements.length, 1)
    const [ack] = acknowledgements
    assert.equal(ack.tool_call_id, starts[0].tool_call_id)
    assert.equal(ack.exit_code, undefined)
    assert.equal(wire.at(-1).pendingChild, true, 'the real child must still be pending when cutoff is delivered')
    const nextInput = initial.find(event => event.kind === 'model_input_receipt' && event.seq > ack.seq)
    assert.ok(nextInput?.delivered_tool_call_ids?.includes(ack.tool_call_id))
    assert.ok(nextInput?.context_manifest?.expected_prior_event_ids?.includes(ack.tool_call_id))
    assert.equal(initial.some(event => event.seq < last.seq && event.tool_call_id === ack.tool_call_id &&
      (event.kind === 'tool_completed' || event.kind === 'tool_failed' || event.kind === 'tool_cancelled')), false,
    'the launch must have no physical terminal before cutoff')
    assert.doesNotMatch(next, /made no file changes/)
  }
  if (scenario === 'missing' || scenario === 'generation-conflict') {
    assert.equal(result.usage.unknownChargeCount, 1)
    assert.equal(result.usage.completeCostUSD, null)
    assert.equal(result.usage.actualCostUSD, null)
    assert.equal(result.usage.costComplete, false)
    assert.equal(result.usage.usageComplete, false)
    const [observation] = rows
    assert.equal(rows.length, 1)
    assert.equal(observation.usageKnown, false)
    assert.equal(observation.usageComplete, false)
    assert.equal(observation.inputTokens, 0)
    assert.equal(observation.outputTokens, 0)
    assert.equal(observation.knownCostUSD, null)
    assert.equal(observation.reportedCostUSD ?? null, null)
  } else {
    assert.ok(rows.some(row => row.inputTokens === 13 && row.outputTokens === 17 &&
      row.reportedCostUSD === (scenario === 'zero' ? 0 : 0.00001)))
  }
  const expectedReasoning = scenario === 'zero' ? 0 : ['settled', 'uncertain'].includes(scenario) ? 11 : null
  assert.equal(last.actual_reasoning_tokens, expectedReasoning)
  const reopened = cli(['session', 'resume', result.run_dir, '--json'], 'inspect')
  assert.equal(reopened.run_dir, result.run_dir)
  assert.equal(reopened.session.terminal_outcome, terminal.outcome)
  assert.deepEqual(trace(), wire)
  assert.deepEqual(charges(), frozen)
  assert.deepEqual(events(), initial)
  if (scenario === 'zero' || scenario === 'uncertain') {
    const continued = cli([...args, '--resume-chat', result.session_id, 'Continue'], 'continue')
    const continuedRequests = scenario === 'uncertain' ? 2 : 1
    assert.equal(trace().length, wire.length + continuedRequests, JSON.stringify(continued))
    const continuedEvents = events()
    const after = continuedEvents.filter(event => event.kind === 'model_result_delivery')
    assert.deepEqual(after.slice(0, deliveries.length), deliveries)
    assert.equal(after.length, deliveries.length + continuedRequests)
    assert.equal(after.at(-1).provider_generation_id, 'gen-fixture-continue-' + continuedRequests)
    if (scenario === 'uncertain') {
      assert.equal(continuedEvents.filter(event => event.kind === 'tool_started' && event.tool_name === 'run_command').length, 1)
      assert.ok(continuedEvents.some(event => event.seq > last.seq &&
        event.kind === 'tool_completed' && event.tool_name === 'read_file' && event.exit_code === 0))
      assert.equal(readFileSync(join(project, 'math.js'), 'utf8'), original)
    }
    const ids = Object.values(charges()).flatMap(entry => entry.chargeIds)
    assert.equal(new Set(ids).size, ids.length)
    assert.equal(ids.length, wire.length + continuedRequests)
  }
  return { scenario, requests: wire.length, reasoning: last.actual_reasoning_tokens, restartReplayed: false,
    retainedFile: scenario === 'settled', explicitContinue: scenario === 'zero' || scenario === 'uncertain' }
}

export function verifyInstalledOpenRouterCutoff(bin, root) {
  const scenarios = ['zero', 'missing', 'settled', 'positive', 'generation-conflict', 'reasoning-conflict']
  if (process.platform !== 'win32') scenarios.push('uncertain')
  return scenarios.map(scenario => {
    const fixtureRoot = join(root, scenario)
    try {
      return runFixture(bin, fixtureRoot, scenario)
    } finally {
      if (scenario === 'uncertain' && existsSync(fixtureRoot)) writeFileSync(join(fixtureRoot, 'child-release'), '')
    }
  })
}
