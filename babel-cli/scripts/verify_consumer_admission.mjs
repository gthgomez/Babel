// License: Apache-2.0 — see LICENSE
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { consumerEnvironment } from './consumer_environment.mjs'
import { trustSyntheticWorkspace } from './consumer_workspace_trust.mjs'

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
const editLabel = { name: 'str_replace', args: { file_path: 'format.js', old_str: 'value.trim()', new_str: 'value.trim().toUpperCase()' } }
const check = { name: 'test_run', args: { command: 'npm test' } }
const read = { name: 'read_file', args: { path: 'math.js' } }
const readLabel = { name: 'read_file', args: { path: 'format.js' } }
const answer = 'The fixture processing is complete.'
const custodyNotice = 'Original verifier inputs could not be authenticated after resume.'
const acceptedTask = 'Fix math.js so add(2, 3) returns 5.\nRequirements: npm test must pass'
// Chat returns 1 for a policy block and 6 for an unverified patch.
const recordedChatOutcomes = [0, 1, 6]

function fixture(bin, root, { useDefaults = false, files, sequence } = {}) {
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
  if (useDefaults) {
    delete env.BABEL_DRY_RUN
    delete env.BABEL_DRY_RUN_SOURCE
  }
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
  for (const [path, body] of Object.entries(files ?? {})) writeFileSync(join(project, path), body)
  writeFileSync(preload, `
    import ${JSON.stringify(new URL('./block_consumer_network.mjs', import.meta.url).href)}
    import { appendFileSync } from 'node:fs'
    const mode = process.env.BABEL_ADMISSION_FIXTURE_MODE
    const steps = ${JSON.stringify({
      feature: sequence,
      explain: [read, edit, check, answer],
      fresh: [read, edit, check, answer],
      explicit: [read, readLabel, edit, editLabel, check, answer],
      resume: [check, answer],
      diagnostic: [read, answer],
      replacement: [readLabel, editLabel, check, answer],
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
  function runFiles() {
    return readdirSync(runs, { recursive: true })
  }
  function runInTerminal(name, args, steps, mode) {
    const script = join(root, `${name}-input.json`)
    const transcript = join(root, `${name}-terminal.txt`)
    writeFileSync(script, JSON.stringify(steps))
    const result = exec('python3', [fileURLToPath(new URL('./pty_driver.py', import.meta.url)), '--script', script, '--cwd',
      project, '--rows', '43', '--cols', '160', '--ordered', '--transcript', transcript, '--',
      process.execPath, bin, ...args], mode, [0, 1, 2])
    const receipt = JSON.parse(result)
    assert.equal(receipt.ok, true, receipt.error ?? 'Installed terminal input failed')
    assert.equal(receipt.exit_code, 0, 'Installed terminal command must exit by itself with code 0')
    return { receipt, transcript: readFileSync(transcript, 'utf8') }
  }
  return {
    project,
    runInTerminal,
    trustExecution: () => trustSyntheticWorkspace(bin, project, env),
    run: (mode, task, extra = []) => JSON.parse(exec(process.execPath, [
      bin, 'run', '--mode', 'chat-headless', '--json', '--project-root', project, '--execution-profile', 'host_native', ...extra, task,
    ], mode, recordedChatOutcomes)),
    events: () => runFiles().filter(path => path.endsWith('session-events.jsonl'))
      .flatMap(path => readFileSync(join(runs, path), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)),
    charges: () => runFiles().filter(path => /(?:\/|\\)task-charges(?:\/|\\)[^/\\]+\.json$/.test(path)).sort()
      .map(path => {
        // A cold process records its accounting epoch on readback. Compare
        // the actual receipt IDs, observations, totals and faults.
        const { accountingEpoch, ...receipts } = JSON.parse(readFileSync(join(runs, path), 'utf8'))
        return { path, ...receipts }
      }),
    requests: () => existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [],
    resumeInTerminal: (sessionId, steps, mode) => runInTerminal('resume', ['conversation', 'resume', sessionId], [
      { wait_for:'Input ›', timeout_ms:14000 }, ...steps,
      { send:'/exit' }, { key:'enter' }, { wait_for:'Babel session ended', timeout_ms:9000 },
    ], mode).transcript,
  }
}

export function verifyInstalledAskTerminal(bin, root) {
  const f = fixture(bin, root)
  f.trustExecution()
  const { receipt, transcript } = f.runInTerminal('ask', [
    'run', '--mode', 'chat', '--ask', '--output-format', 'stream-json',
    '--project-root', f.project, '--execution-profile', 'host_native', '--', acceptedTask,
  ], [
    { wait_for: 'Do you want to allow writing changes to:' },
    { wait_for: 'a + b' },
    { wait_for: 'Enter=select' },
    { key: 'y' },
    { wait_for: 'Proposed dangerous tool execution:' },
    { wait_for: 'npm test' },
    { wait_for: 'Enter=select' },
    { key: 'y' },
    { wait_for: '"type":"run_complete"' },
  ], 'fresh')
  assert.equal(receipt.tty_mode_restored, true)
  assert.ok(transcript.includes('"terminal_outcome":"VERIFIED_COMPLETE"'))
  assert.equal(readFileSync(join(f.project, 'math.js'), 'utf8'), repaired)
  assert.equal(readFileSync(join(f.project, 'visible.test.mjs'), 'utf8'), originalTest)
  const runs = f.events().filter(event => event.kind === 'tool_completed' && event.tool_name === 'test_run')
  assert.deepEqual(runs.map(event => event.exit_code), [0])
  return { outcome: 'VERIFIED_COMPLETE', verifiedCommand: 'npm test', verifierExecutions: runs.length,
    terminalRestored: receipt.tty_mode_restored, exitCode: receipt.exit_code }
}

export function verifyInstalledExplanationScope(bin, root) {
  const denied = ['str_replace', 'write_file', 'apply_patch', 'test_run', 'run_command']
  function assertReadOnly(f, request) {
    f.run('explain', request)
    const primary = f.requests().filter(row => row.stream)
    assert.ok(primary.length > 0, 'The offline provider must observe the explanation route')
    assert.equal(primary.flatMap(row => row.tools).some(tool => denied.includes(tool)), false, 'Explanation exposed mutation or shell tools')
    assert.equal(f.events().some(event => event.kind === 'tool_started' && denied.includes(event.tool_name)), false, 'Explanation dispatched a mutation or shell action')
    assert.equal(readFileSync(join(f.project, 'math.js'), 'utf8'), original)
    assert.equal(readFileSync(join(f.project, 'format.js'), 'utf8'), label)
    return primary.length
  }
  const explanationRequests = assertReadOnly(fixture(bin, root),
    'The parser drops part of the label. Make sure your explanation describes the output.')
  // The scripted provider still attempts an edit even when the tool is hidden.
  assertReadOnly(fixture(bin, join(root, 'explicit denial'), { useDefaults: true }),
    'Don’t edit any files. Explain how to add a button.')
  const explicit = fixture(bin, join(root, 'explicit multi-file task'))
  explicit.trustExecution()
  explicit.run('explicit', 'The parser and formatter disagree. Fix math.js to add the numbers, and update format.js to uppercase trimmed labels.')
  assert.ok(explicit.requests().some(row => row.stream && row.tools.includes('str_replace')))
  assert.equal(readFileSync(join(explicit.project, 'math.js'), 'utf8'), repaired)
  assert.equal(readFileSync(join(explicit.project, 'format.js'), 'utf8'), upperLabel)

  const preservesInterface = fixture(bin, join(root, 'scoped repair and verification'))
  preservesInterface.trustExecution()
  preservesInterface.run('fresh', 'Fix the addition in math.js without changing its existing interface, and verify it with tests.')
  assert.ok(preservesInterface.requests().some(row => row.stream && row.tools.includes('str_replace')))
  assert.equal(readFileSync(join(preservesInterface.project, 'math.js'), 'utf8'), repaired)
  assert.equal(readFileSync(join(preservesInterface.project, 'visible.test.mjs'), 'utf8'), originalTest)
  assert.ok(preservesInterface.events().some(event => event.kind === 'tool_completed' && event.tool_name === 'test_run' && event.exit_code === 0))

  const ordinary = fixture(bin, join(root, 'ordinary request'), { useDefaults: true })
  ordinary.trustExecution()
  const notes = join(ordinary.project, 'notes.txt')
  writeFileSync(notes, 'developer notes')
  const delivered = ordinary.run('explicit', 'Let the team preview uppercase labels and accurate sums.')
  assert.equal(delivered.terminal_outcome, 'UNVERIFIED_PATCH', 'The project test covers only the sum')
  assert.equal(readFileSync(join(ordinary.project, 'math.js'), 'utf8'), repaired)
  assert.equal(readFileSync(join(ordinary.project, 'format.js'), 'utf8'), upperLabel)
  assert.equal(readFileSync(notes, 'utf8'), 'developer notes')
  assert.equal(readFileSync(join(ordinary.project, 'visible.test.mjs'), 'utf8'), originalTest)
  assert.ok(ordinary.events().some(event => event.kind === 'tool_completed' && event.tool_name === 'test_run' && event.exit_code === 0))

  // The integer example passes, but addition alone does not round a fractional sum.
  const partial = fixture(bin, join(root, 'partial proof'))
  partial.trustExecution()
  const result = partial.run('fresh', 'Fix math.js so add rounds every sum down to a whole number.\nRequirements:\n- npm test must pass.')
  assert.equal(readFileSync(join(partial.project, 'math.js'), 'utf8'), repaired)
  assert.ok(partial.events().some(event => event.kind === 'tool_completed' && event.tool_name === 'test_run' && event.exit_code === 0))
  assert.equal(result.terminal_outcome, 'UNVERIFIED_PATCH')
  return { explanationRequests, advertisedEditOrShell: false, dispatchedEditOrShell: false, explicitMultiFileEdit: true,
    ordinaryMultiFileEdit: true, explicitDenialPreserved: true, scopedInterfaceAndVerification: true, partialProof: result.terminal_outcome }
}

export function verifyInstalledResumeCustody(bin, root) {
  const results = []
  const routes = [
    { route: 'headless', testContents: changedTest },
    { route: 'headless', testContents: originalTest },
    ...(process.platform === 'linux' ? [{ route: 'interactive', testContents: changedTest }] : []),
  ]
  for (const { route, testContents } of routes) {
    const changed = testContents !== originalTest
    const f = fixture(bin, join(root, `${route}-${changed ? 'changed' : 'unchanged'}`))
    f.trustExecution()
    const fresh = f.run('fresh', acceptedTask)
    assert.equal(fresh.terminal_outcome, 'VERIFIED_COMPLETE')
    assert.equal(readFileSync(join(f.project, 'math.js'), 'utf8'), repaired)
    if (changed) writeFileSync(join(f.project, 'visible.test.mjs'), testContents)
    const requestCount = f.requests().length
    const charges = f.charges()
    const priorEvents = f.events()
    assert.ok(charges.some(record => record.chargeIds.length > 0), 'The initial synthetic turn must create charge observations')
    assert.ok(priorEvents.some(event => event.kind === 'verifier_attempt'))
    const headless = route === 'headless'
      ? f.run('resume', 'Continue', ['--resume-chat', fresh.session_id]) : null
    const terminal = headless ? '' : f.resumeInTerminal(fresh.session_id, [
      { send:'Continue' }, { key:'enter' }, { wait_for:'Context preparation blocked', timeout_ms:14000 },
    ], 'resume')
    const events = f.events().slice(priorEvents.length)
    // An interactive startup banner alone does not establish a refusal on Enter.
    const refusalStart = terminal.indexOf('Context preparation blocked')
    const output = (headless ? JSON.stringify(headless) : terminal.slice(refusalStart))
      .replace(/\s+/g, ' ')
    const chargeRecords = f.charges()
    results.push({
      route, changed, requests: f.requests().length - requestCount,
      tools: events.filter(event => event.kind === 'tool_started').length,
      receipts: events.filter(event => event.kind === 'verifier_attempt' || event.kind === 'model_input_receipt').length,
      chargeRecordsChanged: !isDeepStrictEqual(chargeRecords, charges),
      reason: headless?.reason_code, detail: headless?.reason_detail, outcome: headless?.terminal_outcome,
      priorChecksCredited: headless ? headless.checks.length > 0 : /(?:✓|✗)\s+npm test/.test(output),
      startupWarning: headless ? undefined : terminal.slice(0, refusalStart).replace(/\s+/g, ' ').includes(custodyNotice),
      missingCustody: output.includes(custodyNotice),
      newTaskGuidance: output.includes('Start a new task to accept the current test inputs'),
      remainedUnchanged: readFileSync(join(f.project, 'visible.test.mjs'), 'utf8') === testContents,
    })
  }
  writeFileSync(join(root, 'observed.json'), JSON.stringify(results) + '\n')
  for (const result of results) {
    assert.equal(result.requests, 0, `${result.route} bare Continue dispatched inference`)
    assert.equal(result.tools, 0, `${result.route} bare Continue dispatched a tool`)
    assert.equal(result.receipts, 0, `${result.route} bare Continue added evidence receipts`)
    assert.equal(result.chargeRecordsChanged, false)
    assert.equal(result.missingCustody, true)
    assert.equal(result.newTaskGuidance, true)
    assert.equal(result.priorChecksCredited, false)
    if (result.route === 'headless') {
      assert.equal(result.reason, 'context_preparation_failed')
      assert.equal(result.detail, 'verifier_custody_unavailable')
      assert.equal(result.outcome, 'BLOCKED_POLICY')
    } else assert.equal(result.startupWarning, true)
    assert.equal(result.remainedUnchanged, true)
  }

  const diagnostic = fixture(bin, join(root, 'diagnostic'))
  const prior = diagnostic.run('diagnostic', 'Explain what math.js does.')
  const before = diagnostic.requests().length
  const continued = diagnostic.run('diagnostic', 'Continue', ['--resume-chat', prior.session_id])
  assert.ok(diagnostic.requests().length > before, 'A diagnostic-only continuation must still dispatch')
  assert.equal(continued.terminal_outcome, 'NO_CHANGE_REQUIRED')

  const replacement = fixture(bin, join(root, 'replacement'))
  replacement.trustExecution()
  const oldTask = replacement.run('fresh', acceptedTask)
  const admissions = ['--resume-chat', oldTask.session_id]
  replacement.run('resume', 'Continue', admissions)
  const beforeReplacement = replacement.requests().length
  replacement.run('replacement', 'Fix format.js to uppercase trimmed labels.\nRequirements: npm test must pass', admissions)
  assert.ok(replacement.requests().length > beforeReplacement, 'A genuinely new objective must still dispatch')
  assert.equal(readFileSync(join(replacement.project, 'format.js'), 'utf8'), upperLabel)
  assert.equal(replacement.events().filter(event => event.kind === 'verifier_attempt').length, 2)
  return { blocked: results, diagnosticContinued: true, replacementExecutedVerifier: true }
}

// The request names no files, example values, verifier or implementation strategy.
// The first patch deliberately misses the inclusive boundary in the project spec.
const pricing = {
  'checkout.js': "import { shipping } from './shipping.js'\nexport function total(cents) { return cents }\n",
  'shipping.js': "export function shipping(cents) { return 500 }\n",
  'visible.test.mjs': [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { total } from './checkout.js'",
    "test('orders below 50 pay 5', () => assert.equal(total(4900), 5400))",
    "test('free shipping starts at 50', () => assert.equal(total(5000), 5000))",
    '',
  ].join('\n'),
  'notes.txt': 'saved\n',
}
const inspect = path => ({ name: 'read_file', args: { path } })
const change = (file_path, old_str, new_str) => ({ name: 'str_replace', args: { file_path, old_str, new_str } })
const patch = [
  inspect('visible.test.mjs'), inspect('checkout.js'), inspect('shipping.js'),
  change('checkout.js', 'return cents', 'return cents + shipping(cents)'),
  change('shipping.js', 'return 500', 'return cents > 5000 ? 0 : 500'),
]
const fix = [inspect('visible.test.mjs'), inspect('shipping.js'), change('shipping.js', 'cents > 5000', 'cents >= 5000')]

export function verifyInstalledCodingLoop(bin, root) {
  const runs = []
  for (const repair of [false, true]) {
    // The provider stops without proposing either test. The host must drive both checks.
    const sequence = [...patch, answer, ...(repair ? [...fix, answer] : [])]
    const f = fixture(bin, join(root, repair ? 'repair' : 'wrong'), { useDefaults: true, files: pricing, sequence })
    f.trustExecution()
    const notes = join(f.project, 'notes.txt')
    writeFileSync(notes, 'uncommitted text\n')
    const report = f.run('feature', 'Let customers see the full price with shipping at checkout.')
    const events = f.events()
    const exits = events.filter(e => (e.kind === 'tool_completed' || e.kind === 'tool_failed') && e.tool_name === 'test_run').map(e => e.exit_code)
    const starts = events.filter(e => e.kind === 'tool_started' && e.tool_name === 'test_run')
    assert.equal(starts.length, repair ? 2 : 1)
    assert.ok(starts.every(start => events.some(e => e.kind === 'policy_intervened' &&
      e.action === 'host_check_snapshot' && e.detail === start.tool_call_id)))
    assert.equal(report.verification.status, repair ? 'passed' : 'failed')
    if (repair) {
      assert.equal(report.verification.execution_source, 'host_input_snapshot')
      assert.match(report.next.join(' '), /full price with shipping/)
      assert.ok(events.some(e => e.kind === 'verifier_attempt' && e.tool_call_id === starts[1].tool_call_id &&
        e.receipt?.host_check?.kind === 'private-node-snapshot' && e.receipt.tests_passed === 2))
    } else {
      assert.match(report.next.join(' '), /free shipping starts at 50/)
    }
    assert.equal(readFileSync(notes, 'utf8'), 'uncommitted text\n')
    assert.equal(readFileSync(join(f.project, 'visible.test.mjs'), 'utf8'), pricing['visible.test.mjs'])
    // Run the independent oracle outside the agent session and exclude it from completion.
    const probe = spawnSync(process.execPath, ['--input-type=module', '-e',
      "import { total } from './checkout.js'; console.log(JSON.stringify([1, 4999, 5000, 5001, 8900].map(total)))"],
      { cwd: f.project, env: consumerEnvironment(process.env, join(root, 'oracle')), encoding: 'utf8', timeout: 10000, windowsHide: true })
    assert.ifError(probe.error)
    assert.equal(probe.status, 0, probe.stderr)
    assert.deepEqual(JSON.parse(probe.stdout), [501, 5499, repair ? 5000 : 5500, 5001, 8900])
    assert.deepEqual(exits, repair ? [1, 0] : [1])
    assert.notEqual(report.terminal_outcome, 'VERIFIED_COMPLETE')
    if (repair) assert.equal(report.terminal_outcome, 'UNVERIFIED_PATCH')
    runs.push({ repair, exits, outcome: report.terminal_outcome })
  }
  return runs
}
