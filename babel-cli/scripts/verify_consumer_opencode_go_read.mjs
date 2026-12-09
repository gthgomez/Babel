// License: Apache-2.0 — see LICENSE
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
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
      const failure = process.env.BABEL_FIXTURE_GO_RESPONSE;
      if (failure === 'quota') return new Response('{}', { status: 429 });
      if (stage === 'discovery' && failure === 'discovery-auth') return new Response('{}', { status: 401 });
      if (stage === 'plan') planAttempts++;
      if (stage === 'plan' && failure === 'retry-then-quota' && planAttempts === 2) {
        return new Response('{}', { status: 429 });
      }
      if (stage !== 'discovery' && /^(401|404|429)$/.test(failure ?? '')) {
        return new Response('{}', { status: Number(failure) });
      }
      const output = stage === 'discovery'
        ? { actions: [{ type: 'finish', summary: 'Synthetic discovery complete.', verification: [] }] }
        : stage === 'plan'
          ? { schema_version: 1, status: 'PLAN_READY', summary: ${JSON.stringify(planText)},
              answer: ${JSON.stringify(planText)}, steps: [], likely_files: [], risks: [], verification: [], next: [] }
          : { schema_version: 1, status: 'ANSWER_READY', summary: ${JSON.stringify(answerText)},
              answer: ${JSON.stringify(answerText)}, facts: [], assumptions: [], evidence: [], next: [] };
      const content = stage === 'chat' ? ${JSON.stringify(answerText)}
        : stage === 'plan' && planAttempts === 1 && (failure === 'retry' || failure === 'retry-then-quota')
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
  function cli(args, mode, projectRoot = project) {
    writeFileSync(wire, '')
    const result = spawnSync(process.execPath, [bin, ...args], {
      env: { ...env, BABEL_PROJECT_ROOT: projectRoot, ...(mode ? { BABEL_FIXTURE_GO_RESPONSE: mode } : {}) },
      cwd: projectRoot, encoding: 'utf8', timeout: 45_000, windowsHide: true,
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
  function runs() {
    const base = join(env.BABEL_RUNS_DIR, 'babel-lite')
    return existsSync(base) ? readdirSync(base).map(name => join(base, name)) : []
  }
  return {
    cli, configure, runs, project, runsDir: env.BABEL_RUNS_DIR,
    cap: () => JSON.parse(readFileSync(join(env.BABEL_STATE_DIR, 'preferences.json'), 'utf8')).defaults.budgetUsd,
  }
}

function verifyLatestPlanRecovery(bin, root) {
  const fixture = profile(bin, root)
  const read = (args, mode) => {
    const result = fixture.cli(args, mode)
    return { ...result, payload: JSON.parse(result.output) }
  }
  const inspect = run => read(['continue', run, '--inspect-only', '--json'])
  const resume = run => read(['resume', run, '--json'])
  const missing = [inspect('latest'), resume('latest')]
  function worker(id, chainStatus, time) {
    const runDir = join(fixture.project, 'runs', 'babel-lite', id)
    mkdirSync(runDir, { recursive: true })
    const path = join(runDir, 'worker_chain_manifest.json')
    writeFileSync(path, JSON.stringify({
      schema_version: 1, artifact_type: 'babel_lite_worker_chain',
      session_run_id: id, session_run_dir: runDir, project: null, project_root: fixture.project,
      task: 'Plan the isolated fixture.', provider: 'mock', chain_status: chainStatus,
      steps: [], next_verb: chainStatus === 'complete' ? null : 'plan', updated_at: time.toISOString(),
    }))
    utimesSync(path, time, time)
    utimesSync(runDir, time, time)
    return { runDir, path, before: readFileSync(path, 'utf8') }
  }
  const completed = worker('20250101T000000Z-do-completed', 'complete', new Date('2025-01-01T00:00:00Z'))
  const completedOnly = inspect('latest')
  const failed = read(['plan', '--json', 'Plan the isolated fixture.'], '401')
  const failedId = failed.payload.run_dir
  const receiptPath = join(failedId, 'cost_ledger.json')
  const receipt = readFileSync(receiptPath, 'utf8')
  const overCompleted = [inspect('latest'), read(['continue', 'latest', '--json']), resume('latest')]
  const oldTime = new Date('2025-01-02T00:00:00Z')
  const incomplete = worker('20250102T000000Z-do-incomplete', 'in_progress', oldTime)
  const overIncomplete = [inspect('latest'), read(['continue', 'latest', '--json']), resume('latest')]
  const lastMtime = statSync(incomplete.path).mtimeMs
  const restoredTime = new Date(Date.now() + 60_000)
  writeFileSync(incomplete.path, incomplete.before)
  utimesSync(incomplete.path, restoredTime, restoredTime)
  assert.ok(statSync(incomplete.path).mtimeMs > lastMtime)
  const overRestored = [inspect('latest'), read(['continue', 'latest', '--json']), resume('latest')]
  const historicWorker = inspect(incomplete.runDir)
  const incompleteAfterLatest = readFileSync(incomplete.path, 'utf8')
  utimesSync(incomplete.path, oldTime, oldTime)
  const saved = read(['plan', '--json', 'Plan the isolated fixture.'])
  const overFailed = [inspect('latest'), read(['continue', 'latest', '--json']), resume('latest')]
  const explicit = [inspect(failedId), resume(failedId)]
  const newest = worker('20250103T000000Z-do-updated', 'in_progress', new Date())
  const newestWorker = [inspect('latest'), resume('latest')]
  const continuedWorker = read(['continue', 'latest', '--json'])

  for (const result of [...missing, completedOnly, ...overCompleted, ...overIncomplete, ...overRestored, historicWorker,
    ...overFailed, ...explicit, ...newestWorker, continuedWorker]) {
    assert.deepEqual(result.requests, [], 'Recovery made an unexpected provider request')
  }
  assert.ok(missing.every(result => result.payload.status === 'NO_LATEST_RUN'))
  assert.equal(completedOnly.payload.status, 'CHAIN_COMPLETE')
  assert.equal(completedOnly.payload.run_dir, completed.runDir)
  assert.ok(overCompleted.every(result => result.payload.run_dir === failedId), 'New Plan failure must outrank the completed chain')
  assert.ok(overIncomplete.every(result => result.payload.run_dir === failedId), 'New Plan failure must outrank the incomplete chain')
  assert.deepEqual(overRestored.map(result => result.payload.run_dir), [failedId, failedId, failedId],
    'Restoring a byte-identical worker manifest must not outrank newer terminal Plan evidence')
  assert.equal(historicWorker.payload.run_dir, incomplete.runDir)
  assert.equal(historicWorker.payload.next_verb, 'plan')
  assert.equal(incompleteAfterLatest, incomplete.before)
  assert.equal(readFileSync(completed.path, 'utf8'), completed.before)
  assert.equal(failed.requests.length, 2)
  assert.ok(explicit.every(result => result.payload.run_dir === failedId))
  assert.equal(explicit[0].payload.recovery.retryable, false)
  assert.equal(explicit[1].payload.action, null)
  assert.equal(readFileSync(receiptPath, 'utf8'), receipt, 'Recovery rewrote the frozen cost ledger')
  assert.equal(saved.status, 0, saved.output)
  assert.equal(saved.payload.plan_saved, true)
  assert.equal(saved.requests.length, 2)
  assert.ok(overFailed.every(result => result.payload.run_dir === saved.payload.run_dir), 'Saved Plan must supersede the old failure')
  for (const result of overFailed.slice(0, 2)) {
    assert.equal(result.payload.status, 'CHAIN_COMPLETE')
    assert.equal(result.payload.recovery.retryable, false)
    assert.equal(result.payload.recovery.user_status, 'success')
    assert.ok(result.payload.recovery.available_artifacts.some(artifact => artifact.key === 'lite_plan'))
  }
  assert.equal(overFailed[2].payload.action, null)
  assert.ok(newestWorker.every(result => result.payload.run_dir === newest.runDir))
  assert.equal(newestWorker[0].payload.next_verb, 'plan')
  assert.equal(newestWorker[1].payload.action, null)
  assert.equal(JSON.parse(readFileSync(newest.path, 'utf8')).steps.length, 1, continuedWorker.output)
  assert.equal(fixture.cap(), undefined)
  return { noHistory: true, olderChainsPreserved: true, restoredWorkerPreserved: true, failedPlanSuperseded: true, historicPlanInspectable: true, newestWorkerContinued: true }
}

function verifyScopedPlanRecovery(bin, root) {
  const fixture = profile(bin, root)
  const runs = new Map()
  for (const name of ['docs.v2', 'docs_v2']) {
    const projectRoot = join(root, name)
    mkdirSync(projectRoot)
    writeFileSync(join(projectRoot, 'README.md'), '# Synthetic project scope\n')
    const saved = fixture.cli(['plan', '--project', name, '--json', 'Plan a small change.'], undefined, projectRoot)
    assert.equal(saved.status, 0, saved.output)
    assert.equal(saved.requests.length, 2)
    const payload = JSON.parse(saved.output)
    assert.equal(payload.plan_saved, true)
    runs.set(name, { runDir: payload.run_dir, projectRoot })
  }
  for (const [name, { runDir, projectRoot }] of runs) {
    const modes = [['continue', '--inspect-only'], ['continue'], ['resume']]
    const results = modes.map(([command, ...flags]) =>
      fixture.cli([command, 'latest', '--project', name, '--json', ...flags], undefined, projectRoot))
    for (const { requests } of results) assert.deepEqual(requests, [], 'Scoped recovery dispatched')
    assert.deepEqual(results.map(result => JSON.parse(result.output).run_dir), [runDir, runDir, runDir],
      `Scoped recovery must resolve the saved ${name} Plan even after another project saves`)
  }
  const unknown = fixture.cli(['continue', 'latest', '--project', 'no-such-project', '--inspect-only', '--json'])
  assert.deepEqual(unknown.requests, [])
  assert.equal(JSON.parse(unknown.output).status, 'NO_LATEST_RUN')
  assert.equal(fixture.cap(), undefined)
  return { dottedProject: true, underscoreProject: true, unknownProjectIsolated: true }
}

function scopedRecoveryRuns(fixture, project, projectRoot, run = 'latest') {
  return [['continue', '--inspect-only'], ['continue'], ['resume']].map(([command, ...flags]) => {
    const result = fixture.cli([command, run, '--project', project, '--json', ...flags], undefined, projectRoot)
    assert.deepEqual(result.requests, [], 'Recovery dispatched')
    return JSON.parse(result.output).run_dir
  })
}

function verifyScopedPointerCustody(bin, root) {
  const fixture = profile(bin, root)
  const otherProject = 'foreign'
  const selectedProject = 'selected'
  const otherRoot = join(root, otherProject)
  const selectedRoot = join(root, selectedProject)
  for (const dir of [otherRoot, selectedRoot]) {
    mkdirSync(dir)
    writeFileSync(join(dir, 'README.md'), '# Synthetic project custody\n')
  }
  const failed = fixture.cli(['plan', '--project', otherProject, '--json', 'Plan a small change.'], '401', otherRoot)
  assert.equal(failed.requests.length, 2)
  const runDir = JSON.parse(failed.output).run_dir
  const receipt = join(runDir, 'cost_ledger.json')
  const before = readFileSync(receipt, 'utf8')
  writeFileSync(join(fixture.runsDir, `.latest.${selectedProject}.json`), JSON.stringify({
    project: selectedProject, target_root: selectedRoot, run_dir: runDir, created_at: new Date().toISOString(),
  }))
  const wrongName = scopedRecoveryRuns(fixture, selectedProject, selectedRoot)
  const wrongRoot = scopedRecoveryRuns(fixture, otherProject, selectedRoot)
  const rightScope = scopedRecoveryRuns(fixture, otherProject, otherRoot)
  const explicit = scopedRecoveryRuns(fixture, selectedProject, selectedRoot, runDir)
  assert.deepEqual({ wrongName, wrongRoot }, { wrongName: [null, null, null], wrongRoot: [null, null, null] },
    'Pointer claims and matching labels cannot supersede the run’s own project custody')
  assert.deepEqual(rightScope, [runDir, runDir, runDir])
  assert.deepEqual(explicit, [runDir, runDir, runDir])
  assert.equal(readFileSync(receipt, 'utf8'), before)
  assert.equal(fixture.cap(), undefined)
  return { mismatchedNameRejected: true, mismatchedRootRejected: true, explicitHistory: true, frozenReceipt: true }
}

function verifyLegacyScopeUpgrade(bin, root) {
  const fixture = profile(bin, root)
  const legacyProject = 'docs.v2'
  const currentProject = 'docs_v2'
  const legacyRoot = join(root, legacyProject)
  const currentRoot = join(root, currentProject)
  for (const dir of [legacyRoot, currentRoot]) {
    mkdirSync(dir)
    writeFileSync(join(dir, 'README.md'), '# Synthetic project upgrade\n')
  }
  const first = fixture.cli(['plan', '--project', legacyProject, '--json', 'Plan a small change.'], 'discovery-auth', legacyRoot)
  assert.equal(first.requests.length, 1)
  const oldRun = JSON.parse(first.output).run_dir
  const ledger = join(oldRun, 'cost_ledger.json')
  const before = readFileSync(ledger, 'utf8')
  const request = join(oldRun, 'request.json')
  if (existsSync(request)) unlinkSync(request)
  assert.equal(JSON.parse(readFileSync(join(oldRun, 'contract.json'), 'utf8')).repo.path, legacyRoot)
  // Recreate a profile whose only retained pointer uses the old lossy filename.
  for (const name of readdirSync(fixture.runsDir).filter(name => name.startsWith('.latest') && name.endsWith('.json'))) {
    unlinkSync(join(fixture.runsDir, name))
  }
  const legacy = join(fixture.runsDir, `.latest.${currentProject}.json`)
  writeFileSync(legacy, JSON.stringify({ project: legacyProject, run_dir: oldRun, created_at: new Date().toISOString() }))
  assert.deepEqual(scopedRecoveryRuns(fixture, legacyProject, legacyRoot), [oldRun, oldRun, oldRun])
  const saved = fixture.cli(['plan', '--project', currentProject, '--json', 'Plan a small change.'], undefined, currentRoot)
  assert.equal(saved.status, 0, saved.output)
  assert.equal(saved.requests.length, 2)
  const newRun = JSON.parse(saved.output).run_dir
  const oldScope = scopedRecoveryRuns(fixture, legacyProject, legacyRoot)
  const newScope = scopedRecoveryRuns(fixture, currentProject, currentRoot)
  assert.deepEqual(oldScope, [oldRun, oldRun, oldRun], 'A new save erased the only legitimate legacy pointer')
  assert.deepEqual(newScope, [newRun, newRun, newRun])
  assert.equal(readFileSync(ledger, 'utf8'), before)
  assert.equal(fixture.cap(), undefined)
  return { legacyScopePreserved: true, newScopeResolved: true, frozenReceipt: true }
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
  const failureEvidence = []
  const operatorActions = {
    401: /check.*OpenCode Go.*API key/i,
    404: /choose.*available.*OpenCode Go model/i,
    429: /check.*OpenCode Go.*quota.*rate limit/i,
  }
  const cases = [
    ...['ask', 'run'].flatMap(command => [401, 404, 429].map(status => [command, 'What is this project?', status])),
    ['run', 'What is this project?', 401, 'discovery-auth'],
    ...[401, 404, 429].map(status => ['plan', 'Plan a small change.', status]),
    ['plan', 'Plan a small change.', 401, 'discovery-auth'],
    ['plan', 'Plan a small change.', 429, 'retry-then-quota'],
  ]
  for (const [command, task, status, mode] of cases) {
    const before = new Set(standard.runs())
    const result = standard.cli([command, '--json', task], mode ?? String(status))
    assert.notEqual(result.status, 0, result.output)
    const synthesis = command === 'plan' ? 'plan' : 'ask'
    const stages = mode === 'discovery-auth' ? ['discovery']
      : mode === 'retry-then-quota' ? ['discovery', synthesis, synthesis]
        : ['discovery', synthesis]
    assert.deepEqual(result.requests.map(request => request.stage), stages, command)
    assert.ok(result.requests.every(request => request.session === result.requests[0].session), command)
    const [runDir] = standard.runs().filter(path => !before.has(path))
    assert.ok(runDir, command)
    const artifact = name => {
      const path = join(runDir, name)
      return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
    }
    const ledger = artifact('cost_ledger.json')
    const waterfall = artifact('05_waterfall_telemetry.json')
    const fixture = { command, status, mode, ledger, waterfall }
    const inspect = standard.cli(['continue', runDir, '--inspect-only', '--json'])
    const continued = standard.cli(['continue', runDir, '--json'])
    const resume = standard.cli(['resume', runDir, '--json'])
    const human = standard.cli(['continue', runDir, '--inspect-only'])
    assert.deepEqual([...inspect.requests, ...continued.requests, ...resume.requests, ...human.requests], [], 'Recovery dispatched')
    fixture.runDir = runDir
    fixture.capsule = artifact(`${command === 'plan' ? 'plan' : 'ask'}_failure_capsule.json`)
    fixture.terminal = artifact('terminal_status_summary.json')
    fixture.usage = artifact('ask_usage.json')
    fixture.initial = JSON.parse(result.output)
    fixture.inspect = JSON.parse(inspect.output).recovery
    fixture.continued = JSON.parse(continued.output).recovery
    fixture.resume = JSON.parse(resume.output)
    fixture.human = human.output
    if (command === 'plan') {
      const latestContinue = standard.cli(['continue', 'latest', '--json'])
      const latestResume = standard.cli(['resume', 'latest', '--json'])
      assert.deepEqual([...latestContinue.requests, ...latestResume.requests], [], 'Latest recovery dispatched')
      fixture.latestContinue = JSON.parse(latestContinue.output).recovery
      fixture.latestResume = JSON.parse(latestResume.output)
    }
    failureEvidence.push(fixture)
  }
  for (const fixture of failureEvidence) {
    const { command, status, mode, ledger, waterfall } = fixture
    assert.ok(ledger && waterfall, command + ': expected durable provider attempts')
    const outcomes = mode === 'discovery-auth' ? [false] : mode === 'retry-then-quota' ? [true, false, false] : [true, false]
    assert.deepEqual(waterfall.flatMap(entry => entry.attempts_detail).map(attempt => attempt.succeeded), outcomes, command)
    assert.equal(ledger.entries.length, outcomes.length, command)
    assert.equal(new Set(ledger.entries.map(entry => entry.charge_id)).size, outcomes.length, command)
    assert.ok(ledger.entries.every(entry => entry.charge_id && entry.provider === 'opencode-go' && entry.model_id === goModel), command)
    assert.deepEqual(ledger.entries.map(entry => entry.charge_id), waterfall.flatMap(entry => entry.attempts_detail).map(attempt => attempt.charge_id), command)
    if (mode !== 'discovery-auth') {
      assert.equal(ledger.entries[0].prompt_tokens, 12, command)
      assert.equal(ledger.entries[0].completion_tokens, 4, command)
    }
    const rejected = ledger.entries.at(-1)
    assert.equal(rejected.prompt_tokens, null, command)
    assert.equal(rejected.completion_tokens, null, command)
    assert.equal(rejected.estimated_cost_usd, null, command)
    assert.equal(rejected.cost_precision, 'unknown', command)
    assert.match(fixture.initial.error, operatorActions[status], command)
    assert.equal(fixture.initial.recovery.classification, 'requires_user_decision', command)
    assert.equal(fixture.initial.recovery.retryable, false, command)
    assert.match(fixture.initial.recovery.next_command, /--inspect-only$/, command)
    assert.equal(fixture.capsule.retryable, false, command)
    assert.match(fixture.capsule.next_recommended_operator_action, operatorActions[status], command)
    assert.equal(fixture.terminal.next_recommended_operator_action, fixture.capsule.next_recommended_operator_action, command)
    assert.equal(fixture.inspect.classification, 'requires_user_decision', command)
    assert.equal(fixture.inspect.retryable, false, command)
    assert.match(fixture.inspect.reason, operatorActions[status], command)
    assert.match(fixture.inspect.next_command, /--inspect-only$/, command)
    assert.equal(fixture.continued.classification, fixture.inspect.classification, command)
    assert.equal(fixture.continued.retryable, false, command)
    assert.match(fixture.human, operatorActions[status], command)
    assert.equal(fixture.resume.status, 'RESUME_NOT_RESUMABLE', command)
    assert.equal(fixture.resume.action, null, command)
    assert.match(fixture.resume.reason, operatorActions[status], command)
    if (command === 'plan') {
      assert.equal(fixture.initial.run_dir, fixture.runDir)
      assert.equal(fixture.terminal.failed_command, 'plan')
      assert.equal(fixture.terminal.status, 'PLAN_FAILED')
      for (const latest of [fixture.latestContinue, fixture.latestResume]) {
        assert.equal(latest.run_dir, fixture.runDir)
        assert.equal(latest.classification, 'requires_user_decision')
        assert.match(latest.reason, operatorActions[status])
      }
      assert.equal(fixture.latestContinue.retryable, false)
      assert.equal(fixture.latestResume.status, 'RESUME_NOT_RESUMABLE')
      assert.equal(fixture.latestResume.action, null)
      continue
    }
    assert.equal(fixture.usage.unknownChargeCount, 1, command)
    assert.equal(fixture.usage.totalTokens, mode === 'discovery-auth' ? 0 : 16, command)
    assert.equal(fixture.usage.actualCostUSD, null, command)
  }
  const quota = standard.cli(['plan', '--json', readCommands[0][1]], 'quota')
  assert.notEqual(quota.status, 0, quota.output)
  assert.match(quota.output, /quota or rate limit exhausted/i)
  assert.deepEqual(quota.requests.map(request => request.stage), ['discovery'])
  assert.equal(standard.cap(), undefined)
  return { evidence, resolvedGoWithSavedLocalCap: ['plan', 'ask', 'run'], finiteChatRequests: 0,
    localWithCapRequests: local.requests.length, quotaRequests: quota.requests.length,
    latestRecovery: verifyLatestPlanRecovery(bin, join(root, 'latest recovery')),
    scopedRecovery: verifyScopedPlanRecovery(bin, join(root, 'scoped recovery')),
    scopedCustody: verifyScopedPointerCustody(bin, join(root, 'scoped custody')),
    legacyScopeUpgrade: verifyLegacyScopeUpgrade(bin, join(root, 'legacy scope upgrade')),
    terminalControls: failureEvidence.map(({ command, status, mode, ledger }) => ({ command, status, mode, charges: ledger.entries.length })) }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  console.log(JSON.stringify(verifyInstalledOpenCodeGoRead(resolve(process.argv[2]), resolve(process.argv[3]))))
}
