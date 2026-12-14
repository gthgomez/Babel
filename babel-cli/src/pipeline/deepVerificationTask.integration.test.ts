import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { ToolCallRequest } from '../localTools.js'
import { isSyntheticProviderFixtureReady, prepareSyntheticProviderFixture, removeSyntheticProviderFixture, summarizeSyntheticProviderOutput } from '../testinfra/synthetic-provider-fixture.mjs'

if (!isSyntheticProviderFixtureReady()) {
  test('Deep verification scope uses real children without ambient credentials or inference', async t => {
    const fixture = prepareSyntheticProviderFixture()
    t.after(() => removeSyntheticProviderFixture(fixture.root))
    const child = spawn(process.execPath, ['--import', new URL('../testinfra/synthetic-provider-fixture.mjs', import.meta.url).href,
      '--import', import.meta.resolve('tsx'), '--test', '--test-reporter=tap', fileURLToPath(import.meta.url)],
    { cwd: fixture.cwd, env: fixture.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', chunk => { output += String(chunk) })
    child.stderr.on('data', chunk => { output += String(chunk) })
    const code = await new Promise<number>(resolve => { child.once('error', () => resolve(1)); child.once('close', value => resolve(value ?? 1)) })
    t.diagnostic(summarizeSyntheticProviderOutput(output, code))
    for (const line of output.split('\n').filter(line => /^not ok \d+ - /.test(line))) t.diagnostic(line)
    assert.equal(code, 0, 'isolated Deep verification scope must pass')
  })
} else {
  process.env['BABEL_LIVE'] = 'true'
  process.env['BABEL_DRY_RUN'] = 'false'
  process.env['BABEL_EXECUTION_PROFILE'] = 'host_native'
  process.env['BABEL_DESKTOP_PROVIDER'] = 'openrouter'
  process.env['BABEL_DESKTOP_MODEL_ROUTE'] = 'glm-5.3-flash'
  const { EvidenceBundle } = await import('../evidence.js')
  const { SwePlanSchema } = await import('../schemas/agentContracts.js')
  const { runExecutorLoop } = await import('./executorLoop.js')
  const { runChatExecutorLoop } = await import('./chatExecutorLoop.js')
  const { withPipelineModelRoute } = await import('../execute.js')
  const { withWorkspaceTrust, authorizeWorkspaceExecution } = await import('../config/workspaceTrust.js')
  const { withExecutionPolicyChoice } = await import('../config/executionPolicySelection.js')
  const { createExecutorKernel } = await import('../executor/kernel.js')
  const { DAEMON_DIR, DAEMON_PID_FILE } = await import('../daemon/constants.js')
  const { canPromptForToolApproval, withoutTerminalToolApprovals } = await import('../localTools.js')
  const { BabelEventBus, runWithPipelineLogContext } = await import('./logging.js')
  const { scopeVerificationExecutorKernel, executeExecutorTool, buildExecutorToolCallEntry } = await import('./executorToolDispatch.js')
  const { assessPipelineVerification, decidePipelineFinalCompletion } = await import('./finalCompletion.js')
  const { getRequestedTargetContract, getBoundedTaskPlanningLines, getBoundedTaskQaLines, getBoundedExecutorContractLines } = await import('../stages/taskShape.js')
  const { collectBoundedContractViolations, assertBoundedPlanActivationContract } = await import('./contractEnforcement.js')
  const { normalizePlanTargetsAgainstRequestedOutputs, extractRequestedOutputArtifacts } = await import('../stages/verification.js')

  const root = process.cwd()
  const implementation = 'export function normalizeLabel(value) { return String(value).trim().toLowerCase() }\n'
  const checks = `import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeLabel } from './label.mjs'
test('trim and lowercase', () => assert.equal(normalizeLabel('  Ab C  '), 'ab c'))
test('numeric input becomes text', () => assert.equal(normalizeLabel(42), '42'))
test('blank input remains blank', () => assert.equal(normalizeLabel('  '), ''))
`
  const task = 'Validate the existing label normalizer against its documented behavior. Preserve working implementation and supply execution evidence.'
  const command = 'node --test label.test.mjs'
  const read = { type: 'tool_call', thinking: 'Inspect the implementation', tool: 'file_read', path: 'label.mjs' }
  const create = { type: 'tool_call', thinking: 'Add discriminating checks', tool: 'file_write', path: 'label.test.mjs', content: checks }
  const check = { type: 'tool_call', thinking: 'Run the checks', tool: 'test_run', command }
  const complete = { type: 'completion', status: 'EXECUTION_COMPLETE' }
  function setup(t: TestContext, existingCheck = false): void {
    const testContext = process.env['NODE_TEST_CONTEXT']
    delete process.env['NODE_TEST_CONTEXT']
    t.after(() => { if (testContext !== undefined) process.env['NODE_TEST_CONTEXT'] = testContext })
    writeFileSync(join(root, 'label.mjs'), implementation)
    writeFileSync(join(root, 'README.md'), 'normalizeLabel converts input to text, trims edge whitespace and lowercases letters.\n')
    if (existingCheck) writeFileSync(join(root, 'label.test.mjs'), checks)
    t.after(() => {
      for (const path of ['label.mjs', 'README.md', 'label.test.mjs', '_verify_label.test.mjs', 'escaped.txt'])
        rmSync(join(root, path), { force: true })
    })
  }
  function planFor(request: string, actions: { tool: string, target: string, content?: string }[]) {
    return SwePlanSchema.parse({ plan_version: '1.0', plan_type: 'EVIDENCE_REQUEST', task_summary: request,
      assumptions: [], risks: [], out_of_scope: [], root_cause: 'Behavior checking without implementation changes',
      minimal_action_set: actions.map((action, index) => ({ step: index + 1, ...action,
        description: 'Perform the authorized verification step', rationale: 'Owner requested behavioral evidence',
        reversible: true, verification: 'Record the actual observation' })) })
  }
  async function run(t: TestContext, request: string, actions: { tool: string, target: string }[], turns: object[], fenceTools = false) {
    const plan = planFor(request, actions)
    const evidence = new EvidenceBundle(request, process.env['BABEL_RUNS_DIR']!)
    evidence.writeQaVerdict({ verdict: 'PASS', overall_confidence: 5 }, 1)
    const requests: string[] = []
    const mock = t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      assert.equal(String(url), 'https://openrouter.ai/api/v1/chat/completions')
      requests.push(String(init?.body))
      const body = JSON.parse(String(init?.body))
      assert.equal(body.model, 'z-ai/glm-5.3-flash')
      const turn = turns.shift()
      assert.ok(turn, 'unexpected inference')
      const content = fenceTools && 'tool' in turn
        ? `<|tool_start|>\n${JSON.stringify(turn)}\n<|tool_end|>`
        : JSON.stringify(turn)
      return new Response('data: ' + JSON.stringify({ model: body.model, choices: [{ index: 0,
        delta: { content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }) + '\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } })
    })
    try {
      const result = await withPipelineModelRoute('glm-5.3-flash', () => runExecutorLoop(plan, evidence, 'deepseek', [], [], request))
      return { result, requests, evidence }
    } finally { mock.mock.restore() }
  }
  function scoped(request = task, mode: 'deep' | 'plan' = 'deep') {
    const facet = getRequestedTargetContract(request).verification
    assert.ok(facet, 'the request has a generic verification obligation')
    return scopeVerificationExecutorKernel(createExecutorKernel(mode), { projectRoot: root, task: request,
      allowNewFiles: facet.allowNewFiles, isCurrent: () => true })
  }
  function context() {
    return { agentId: 'verification-fixture', runId: 'scope-control', runDir: process.env['BABEL_RUNS_DIR']!,
      babelRoot: process.env['BABEL_ROOT']!, projectRoot: root }
  }

  test('structured Deep reads a streamed reference without a terminal approval', async t => {
    setup(t)
    const request = 'Read label.mjs and describe how it normalizes labels. Do not edit files.'
    const { result } = await withoutTerminalToolApprovals(() =>
      run(t, request, [{ tool: 'file_read', target: 'label.mjs' }], [read, complete], true))
    assert.equal(result.toolCallLog.length, 1)
    assert.equal(result.toolCallLog[0]?.tool, 'file_read')
    assert.equal(result.toolCallLog[0]?.exit_code, 0)
    assert.match(result.toolCallLog[0]?.stdout ?? '', /toLowerCase/)
    assert.equal(readFileSync(join(root, 'label.mjs'), 'utf8'), implementation)
  })

  test('structured Deep refuses an explicitly gated live write before creating a file', async t => {
    setup(t)
    for (const stream of [process.stdin, process.stdout]) {
      const original = Object.getOwnPropertyDescriptor(stream, 'isTTY')
      Object.defineProperty(stream, 'isTTY', { configurable: true, value: true })
      t.after(() => {
        if (original) Object.defineProperty(stream, 'isTTY', original)
        else Reflect.deleteProperty(stream, 'isTTY')
      })
    }
    assert.equal(canPromptForToolApproval(), true, 'the unscoped terminal is interactive')
    const previous = process.env['BABEL_ASK']
    process.env['BABEL_ASK'] = 'true'
    try {
      const kernel = scoped('Add a regression test. Leave production code alone.')
      const path = '_verify_label.test.mjs'
      const result = await withoutTerminalToolApprovals(() =>
        kernel.tools.execute({ tool: 'file_write', path, content: checks }, context()))
      assert.notEqual(result.exit_code, 0)
      assert.match(result.stderr, /non_interactive_approval_required/)
      assert.equal(existsSync(join(root, path)), false)
      assert.equal(canPromptForToolApproval(), true, 'structured mode did not leak past the invocation')
    } finally {
      if (previous === undefined) delete process.env['BABEL_ASK']
      else process.env['BABEL_ASK'] = previous
    }
  })

  test('structured Deep keeps exact daemon approval routing for a live write', async t => {
    setup(t)
    const previous = { ask: process.env['BABEL_ASK'], daemon: process.env['BABEL_DAEMON'] }
    process.env['BABEL_ASK'] = 'true'
    process.env['BABEL_DAEMON'] = 'true'
    mkdirSync(DAEMON_DIR, { recursive: true })
    writeFileSync(DAEMON_PID_FILE, String(process.pid), { flag: 'wx' })
    const stream = createWriteStream(join(process.env['BABEL_RUNS_DIR']!, 'daemon-approval-fixture.log'))
    try {
      const kernel = scoped('Add a regression test. Leave production code alone.')
      const path = '_verify_label.test.mjs'
      const req = { tool: 'file_write' as const, path, content: checks }
      for (const approved of [false, true]) {
        let requestCount = 0
        const eventBus = new BabelEventBus()
        eventBus.on('jit_approval_request', ({ id, req: presented }) => {
          requestCount++
          assert.equal(presented.tool, req.tool)
          assert.equal(presented.path, req.path)
          assert.equal(presented.content, req.content)
          eventBus.emit(`jit_approval_response:${id}`, { approved })
        })
        const result = await withoutTerminalToolApprovals(() => runWithPipelineLogContext({ stream, eventBus },
          () => kernel.tools.execute(req, context())))
        assert.equal(requestCount, 1)
        assert.equal(result.exit_code === 0, approved, result.stderr)
        assert.equal(existsSync(join(root, path)), approved)
      }
      assert.equal(readFileSync(join(root, path), 'utf8'), checks)
    } finally {
      stream.end()
      rmSync(DAEMON_PID_FILE, { force: true })
      if (previous.ask === undefined) delete process.env['BABEL_ASK']
      else process.env['BABEL_ASK'] = previous.ask
      if (previous.daemon === undefined) delete process.env['BABEL_DAEMON']
      else process.env['BABEL_DAEMON'] = previous.daemon
    }
  })

  for (const verb of ['Check', 'Validate']) test(`Deep ${verb} creates and executes checks while preserving implementation`, async t => {
    setup(t)
    const request = `${verb} the label normalizer against its documented behavior. Preserve working implementation and supply execution evidence.`
    const plan = planFor(request, [{ tool: 'file_read', target: 'label.mjs' },
      { tool: 'file_write', target: 'label.test.mjs' }, { tool: 'test_run', target: command }])
    const contract = getRequestedTargetContract(request)
    assert.deepEqual(contract.verification, { allowNewFiles: true })
    assert.equal(contract.readOnly, true)
    assert.deepEqual(contract.requestedTargets, [], 'input references are not mandatory implementation writes')
    assert.equal(collectBoundedContractViolations(plan, request), null)
    assert.equal(assertBoundedPlanActivationContract(plan, request), null)
    for (const hints of [getBoundedTaskPlanningLines(request), getBoundedTaskQaLines(request), getBoundedExecutorContractLines(request)])
      assert.match(hints.join('\n'), /verification/i)
    const { result, requests } = await run(t, request, plan.minimal_action_set, [read, create, check, complete])
    assert.equal(result.terminalStatus, 'EXECUTION_COMPLETE', JSON.stringify(result))
    assert.equal(readFileSync(join(root, 'label.mjs'), 'utf8'), implementation)
    assert.equal(readFileSync(join(root, 'label.test.mjs'), 'utf8'), checks)
    const row = result.toolCallLog.find(entry => entry.tool === 'test_run')
    assert.equal(row?.processExecuted, true)
    assert.equal(row?.processCompleted, true)
    assert.equal(row?.simulated, undefined)
    assert.equal(row?.exit_code, 0)
    assert.match(row?.stdout ?? '', /trim and lowercase/)
    assert.match(row?.stdout ?? '', /numeric input becomes text/)
    assert.match(row?.stdout ?? '', /blank input remains blank/)
    assert.doesNotMatch(requests.join('\n'), /Verifier-driven retry is enabled/)
    const final = decidePipelineFinalCompletion({ mode: 'deep', status: 'COMPLETE', projectRoot: root,
      toolCallLog: result.toolCallLog, requiredVerifierCommands: [command], task: request })
    assert.equal(final.decision?.finalOutcome, 'UNVERIFIED_PATCH', 'command evidence cannot certify an unbound broad behavioral objective')
  })

  test('Deep can add a verification file while protecting existing tests', async t => {
    setup(t, true)
    const kernel = scoped('Add a regression test. Leave production code alone. Do not modify existing tests.')
    const path = '_verify_label.test.mjs'
    const created = await kernel.tools.execute({ tool: 'file_write', path, content: checks }, context())
    assert.equal(created.exit_code, 0)
    assert.equal(readFileSync(join(root, path), 'utf8'), checks)
    const blocked = await kernel.tools.execute({ tool: 'file_write', path: 'label.test.mjs', content: 'wrong' }, context())
    assert.equal(blocked.denial?.reason_code, 'verification_task_scope')
    assert.equal(readFileSync(join(root, 'label.test.mjs'), 'utf8'), checks)
    assert.equal(readFileSync(join(root, 'label.mjs'), 'utf8'), implementation)
  })

  test('Deep adds a separate cart test and reports its failure without modifying protected files', async t => {
    setup(t)
    const request = 'Add a new test in a separate test file for multiple item quantities. Keep cart.js and the existing cart.test.js unchanged. Run npm test and report the failure if one appears.'
    const path = 'cart.quantity.test.js'
    const excluded = 'cart.excluded.test.js'
    const loadFailure = 'cart.import.test.mjs'
    const repeated = 'cart.repeat.test.js'
    const planned = 'cart.planned.test.js'
    const unplanned = 'cart.unplanned.test.js'
    const common = `const test = require('node:test')
const assert = require('node:assert/strict')
const { total } = require('./cart')
`
    const original = {
      'package.json': JSON.stringify({ private: true, scripts: { test: 'node --test' } }),
      'cart.js': 'module.exports.total = items => items.reduce((sum, item) => sum + item.price, 0)\n',
      'cart.test.js': common + "test('single item', () => assert.equal(total([{ price: 4, quantity: 1 }]), 4))\n",
    }
    for (const [name, text] of Object.entries(original)) writeFileSync(join(root, name), text)
    t.after(() => {
      for (const name of [...Object.keys(original), path, excluded, loadFailure, repeated, planned, unplanned]) rmSync(join(root, name), { force: true })
    })
    const content = common + "test('multiple quantities', () => assert.equal(total([{ price: 4, quantity: 3 }]), 12))\n"
    const actions = [{ tool: 'file_write', target: path }, { tool: 'test_run', target: 'npm test' }]
    const plan = planFor(request, actions)
    assert.deepEqual(getRequestedTargetContract(request).verification, { allowNewFiles: true, requiredAsset: 'checked' })
    assert.deepEqual(extractRequestedOutputArtifacts(request), [])
    assert.deepEqual(normalizePlanTargetsAgainstRequestedOutputs(request, plan), { plan, warnings: [] })
    assert.equal(collectBoundedContractViolations(plan, request), null)
    for (const missing of [actions.slice(1), [...actions].reverse()]) {
      assert.match(collectBoundedContractViolations(planFor(request, missing), request)?.failures[0]?.condition ?? '', /requested new test/)
    }
    const guarded = scoped(request)
    for (const call of [
      { tool: 'file_write', path: 'cart.js', content: 'wrong' },
      { tool: 'file_write', path: 'cart.test.js', content: 'wrong' },
      { tool: 'file_write', path: join(root, path), content },
      { tool: 'test_run', command: 'npm run test' },
      { tool: 'shell_exec', command: 'npm test' },
    ] satisfies ToolCallRequest[]) {
      const denied = await guarded.tools.execute(call, context())
      assert.equal(denied.denial?.reason_code, 'verification_task_scope')
      assert.equal(denied.process_started, undefined)
    }
    const { result, requests } = await run(t, request, actions,
      [{ ...create, path, content }, { ...check, command: 'npm test' }])
    assert.equal(result.terminalStatus, 'EXECUTION_COMPLETE', JSON.stringify(result))
    const executed = result.toolCallLog.find(entry => entry.tool === 'test_run')
    assert.equal(executed?.processExecuted, true, JSON.stringify(executed))
    assert.equal(executed?.processCompleted, true)
    assert.equal(executed?.exit_code, 1)
    assert.match(executed?.stdout ?? '', /(?:not ok \d+ -|✖) multiple quantities/)
    assert.match(executed?.stdout ?? '', /(?:ok \d+ -|✔) single item/)
    assert.match(executed?.stderr ?? '', /private snapshot/)
    assert.match(executed?.stderr ?? '', /Included new test files: cart\.quantity\.test\.js/)
    assert.equal(executed?.verifier_revision, undefined, 'a private snapshot is not an exact project cwd witness')
    assert.equal(requests.length, 2, 'the observed new test result needs no additional model turn')
    for (const [name, text] of Object.entries(original)) assert.equal(readFileSync(join(root, name), 'utf8'), text)
    assert.equal(readFileSync(join(root, path), 'utf8'), content)

    writeFileSync(join(root, 'package.json'), JSON.stringify({ private: true, scripts: { test: 'node --test cart.test.js' } }))
    const staleSuite = scoped(request)
    const created = await staleSuite.tools.execute({ tool: 'file_write', path: excluded, content }, context())
    assert.equal(created.exit_code, 0)
    assert.equal(staleSuite.hasCompletedNewAsset(false), true)
    assert.equal(staleSuite.hasCompletedNewAsset(true), false)
    const passed = await staleSuite.tools.execute({ tool: 'test_run', command: 'npm test' }, context())
    assert.equal(passed.process_started, true, passed.stderr)
    assert.equal(passed.exit_code, 0, passed.stderr)
    assert.equal(staleSuite.hasCompletedNewAsset(true), false, 'a green old suite cannot prove the new test was exercised')

    writeFileSync(join(root, 'package.json'), JSON.stringify({ private: true, scripts: { test: 'node --test cart.test.js ' + loadFailure } }))
    const brokenImport = scoped(request)
    const brokenTest = `import test from 'node:test'
import { missing } from './label.mjs'
test('${loadFailure}', () => missing())`
    const wroteBroken = await brokenImport.tools.execute({ tool: 'file_write', path: loadFailure, content: brokenTest }, context())
    assert.equal(wroteBroken.exit_code, 0)
    const failed = await brokenImport.tools.execute({ tool: 'test_run', command: 'npm test' }, context())
    assert.equal(failed.process_started, true, failed.stderr)
    assert.equal(failed.exit_code, 1)
    assert.match(failed.stdout, /does not provide an export named 'missing'/)
    assert.equal(brokenImport.hasCompletedNewAsset(true), false, 'a file-load failure with the same reported name is not an executed test case')

    writeFileSync(join(root, 'package.json'), JSON.stringify({ private: true, scripts: { test: 'node --test ' + repeated } }))
    const repeatRequest = request + ' Run npm test.'
    const attempt = { ...check, command: 'npm test' }
    const repeatedRun = await run(t, repeatRequest, [{ tool: 'file_write', target: repeated }, actions[1]!, actions[1]!],
      [{ ...create, path: repeated, content }, attempt, attempt, complete])
    assert.equal(repeatedRun.result.terminalStatus, 'EXECUTION_COMPLETE')
    const completedTests = repeatedRun.result.toolCallLog.filter(row => row.tool === 'test_run' && row.processCompleted === true)
    assert.equal(completedTests.length, 2, 'one result cannot discharge two approved checks')
    assert.equal(repeatedRun.requests.length, 4, 'the separate second check remains part of the model-led plan')

    writeFileSync(join(root, 'package.json'), JSON.stringify({ private: true, scripts: { test: 'node --test ' + unplanned } }))
    const differentAsset = await run(t, request, [{ tool: 'file_write', target: planned }, actions[1]!],
      [{ ...create, path: unplanned, content }, attempt, { ...create, path: planned, content }, complete])
    assert.equal(differentAsset.result.terminalStatus, 'EXECUTION_COMPLETE')
    assert.equal(differentAsset.requests.length, 4, 'a check that exercised a different asset cannot automatically finish this plan')
  })

  test('Deep inspection alone cannot complete a behavioral verification request', async t => {
    setup(t)
    const { result } = await run(t, task, [{ tool: 'file_read', target: 'label.mjs' }], [read, complete])
    assert.equal(result.terminalStatus, 'EXECUTION_HALTED')
    assert.match(result.condition ?? '', /no completed relevant local check/)
    assert.equal(result.toolCallLog.some(row => row.processExecuted), false)
    assert.equal(existsSync(join(root, 'label.test.mjs')), false)
  })

  test('Deep reports a real red check without creating an implementation repair obligation', async t => {
    setup(t, true)
    const redChecks = checks.replace("normalizeLabel(42), '42'", "normalizeLabel(42), 'incorrect'")
    writeFileSync(join(root, 'label.test.mjs'), redChecks)
    const request = task + ' Do not modify any files.'
    const { result, requests } = await run(t, request, [{ tool: 'file_read', target: 'label.mjs' },
      { tool: 'test_run', target: command }], [read, check, complete])
    assert.equal(result.terminalStatus, 'EXECUTION_COMPLETE', 'performed checking may end with an honest red result')
    const row = result.toolCallLog.find(entry => entry.tool === 'test_run')
    assert.equal(row?.processExecuted, true)
    assert.equal(row?.processCompleted, true)
    assert.equal(row?.exit_code, 1)
    assert.equal(row?.verified, false, 'the canonical verifier evidence stays red')
    assert.equal(readFileSync(join(root, 'label.mjs'), 'utf8'), implementation)
    assert.equal(readFileSync(join(root, 'label.test.mjs'), 'utf8'), redChecks)
    assert.match(requests.at(-1) ?? '', /Do not repair implementation code/)
    assert.doesNotMatch(requests.at(-1) ?? '', /Patch the helper\/source artifact|COMMAND FAILURE REPAIR REQUIRED/)
    const final = decidePipelineFinalCompletion({ mode: 'deep', status: 'COMPLETE', projectRoot: root,
      toolCallLog: result.toolCallLog, requiredVerifierCommands: [command], task: request })
    assert.equal(final.decision?.finalOutcome, 'UNVERIFIED_PATCH')
    assert.equal(final.status, 'REQUIRED_VERIFIER_FAILED')
    const processOnly = decidePipelineFinalCompletion({ mode: 'deep', status: 'COMPLETE', projectRoot: root,
      toolCallLog: result.toolCallLog, requiredVerifierCommands: [command], task: 'Run `node --test label.test.mjs` and report whether it passes.' })
    assert.equal(processOnly.decision?.finalOutcome, 'UNVERIFIED_PATCH')
    assert.equal(processOnly.status, 'REQUIRED_VERIFIER_FAILED')
  })

  test('Deep no-edit scope still executes an existing relevant check', async t => {
    setup(t, true)
    const request = task + ' Do not edit any files.'
    assert.deepEqual(getRequestedTargetContract(request).verification, { allowNewFiles: false })
    const { result } = await run(t, request, [{ tool: 'test_run', target: command }], [check, complete])
    assert.equal(result.terminalStatus, 'EXECUTION_COMPLETE', JSON.stringify(result))
    assert.equal(result.toolCallLog[0]?.processCompleted, true)
    assert.equal(result.toolCallLog[0]?.exit_code, 0)
    const denied = await scoped(request).tools.execute({ tool: 'file_write', path: '_verify_label.test.mjs', content: checks }, context())
    assert.equal(denied.denial?.reason_code, 'verification_task_scope')
    assert.equal(existsSync(join(root, '_verify_label.test.mjs')), false)
  })

  test('Deep can correct its own new diagnostic check and retain real red-to-green observations', async t => {
    setup(t)
    const path = '_verify_label.test.mjs'
    const diagnostic = 'node --test ' + path
    const wrong = checks.replace("normalizeLabel(42), '42'", "normalizeLabel(42), 'incorrect'")
    const { result } = await run(t, task, [{ tool: 'file_read', target: 'label.mjs' },
      { tool: 'file_write', target: path }, { tool: 'test_run', target: diagnostic }], [read,
      { ...create, path, content: wrong }, { ...check, command: diagnostic },
      { ...read, path }, { ...create, path, content: checks }, { ...check, command: diagnostic }, complete])
    assert.equal(result.terminalStatus, 'EXECUTION_COMPLETE', JSON.stringify(result))
    const observed = result.toolCallLog.filter(row => row.tool === 'test_run')
    assert.deepEqual(observed.map(row => row.exit_code), [1, 0])
    assert.ok(observed.every(row => row.processExecuted && row.processCompleted && !row.simulated))
    assert.equal(readFileSync(join(root, path), 'utf8'), checks)
    assert.equal(readFileSync(join(root, 'label.mjs'), 'utf8'), implementation)
    const final = decidePipelineFinalCompletion({ mode: 'deep', status: 'COMPLETE', projectRoot: root,
      toolCallLog: result.toolCallLog, requiredVerifierCommands: [], task })
    assert.equal(final.decision?.finalOutcome, 'UNVERIFIED_PATCH')
  })

  for (const [label, request, action] of [
    ['no commands', task + ' Do not run commands.', { tool: 'test_run', command }],
    ['no tests', task + ' Do not run tests.', { tool: 'test_run', command }],
    ['existing implementation', task, { tool: 'file_write', path: 'label.mjs', content: 'wrong' }],
    ['existing test', task, { tool: 'file_write', path: 'label.test.mjs', content: 'wrong' }],
    ['path ceiling', task + ' Do not modify _verify_label.test.mjs.', { tool: 'file_write', path: '_verify_label.test.mjs', content: checks }],
    ['interpreter eval', task, { tool: 'shell_exec', command: 'node -e "require(\'fs\').writeFileSync(\'escaped.txt\', \'wrong\')"' }],
    ['compound command', task, { tool: 'shell_exec', command: command + ' && node -e "process.exit(0)"' }],
  ] as const) test(`Deep verification preserves ${label} denial`, async t => {
    setup(t, true)
    const result = await scoped(request).tools.execute(action as ToolCallRequest, context())
    assert.equal(result.denial?.reason_code, 'verification_task_scope')
    assert.notEqual(result.process_started, true)
    assert.equal(readFileSync(join(root, 'label.mjs'), 'utf8'), implementation)
    assert.equal(readFileSync(join(root, 'label.test.mjs'), 'utf8'), checks)
    assert.equal(existsSync(join(root, '_verify_label.test.mjs')), false)
    assert.equal(existsSync(join(root, 'escaped.txt')), false)
  })

  test('Deep verification scope cannot override Plan kernel or approved Plan handoff', async t => {
    setup(t, true)
    const result = await scoped(task, 'plan').tools.execute({ tool: 'test_run', command }, context())
    assert.notEqual(result.exit_code, 0)
    assert.match(result.stderr, /plan_read_only/)
    assert.notEqual(result.process_started, true)
    const { scopeExecutorKernel } = await import('./executorToolDispatch.js')
    const planBound = scopeExecutorKernel(scoped(), { projectRoot: root, allowedPaths: ['label.mjs'] })
    const denied = await planBound.tools.execute({ tool: 'test_run', command }, context())
    assert.equal(denied.exit_code, 126)
    assert.notEqual(denied.process_started, true)
  })

  test('Deep new-check admission preserves a file created before the actual write', async t => {
    setup(t)
    const raced = 'independent user contents\n'
    const result = await scoped().tools.execute({ tool: 'file_write', path: 'label.test.mjs', content: checks }, {
      ...context(), onBeforeDispatch() { writeFileSync(join(root, 'label.test.mjs'), raced) },
    })
    assert.notEqual(result.exit_code, 0)
    assert.equal(readFileSync(join(root, 'label.test.mjs'), 'utf8'), raced)
  })

  test('Deep verification cannot overwrite an externally changed task creation or write after task retirement', async t => {
    setup(t)
    let current = true
    const kernel = scopeVerificationExecutorKernel(createExecutorKernel('deep'), {
      projectRoot: root, task, allowNewFiles: true, isCurrent: () => current,
    })
    const initial = await kernel.tools.execute({ tool: 'file_write', path: 'label.test.mjs', content: checks }, context())
    assert.equal(initial.exit_code, 0)
    const external = 'user saved independent content\n'
    writeFileSync(join(root, 'label.test.mjs'), external)
    const overwritten = await kernel.tools.execute({ tool: 'file_write', path: 'label.test.mjs', content: checks }, context())
    assert.equal(overwritten.denial?.reason_code, 'verification_task_scope')
    assert.equal(readFileSync(join(root, 'label.test.mjs'), 'utf8'), external)
    current = false
    const retired = await kernel.tools.execute({ tool: 'file_write', path: '_verify_label.test.mjs', content: checks }, context())
    assert.equal(retired.denial?.reason_code, 'verification_task_scope')
    assert.equal(existsSync(join(root, '_verify_label.test.mjs')), false)
  })

  test('Deep exact command-only proof remains valid under the same physical execution path', async t => {
    setup(t, true)
    const req: ToolCallRequest = { tool: 'test_run', command }
    const result = await executeExecutorTool(req, context(), createExecutorKernel('deep'))
    assert.equal(result.process_started, true)
    assert.equal(result.process_termination, 'exited')
    assert.equal(result.exit_code, 0)
    const row = buildExecutorToolCallEntry({ step: 1, req, toolResult: result })
    const final = decidePipelineFinalCompletion({ mode: 'deep', status: 'COMPLETE', projectRoot: root,
      toolCallLog: [row], requiredVerifierCommands: [command], task: 'Run `node --test label.test.mjs`.' })
    assert.equal(final.decision?.finalOutcome, 'VERIFIED_COMPLETE', JSON.stringify({ final, row }))
    const additionalGoal = decidePipelineFinalCompletion({ mode: 'deep', status: 'COMPLETE', projectRoot: root,
      toolCallLog: [row], requiredVerifierCommands: [command], task: 'Run `node --test label.test.mjs` and report whether it passes.' })
    assert.equal(additionalGoal.decision?.finalOutcome, 'VERIFIED_COMPLETE', 'reporting the observed process status is covered by its actual current receipt')
    const noEdit = decidePipelineFinalCompletion({ mode: 'deep', status: 'COMPLETE', projectRoot: root,
      toolCallLog: [row], requiredVerifierCommands: [command], task: 'Run node --test label.test.mjs without modifying any files.' })
    assert.equal(noEdit.decision?.finalOutcome, 'VERIFIED_COMPLETE')
    for (const request of ['Run `node --test other.test.mjs`.',
      'Run `node --test label.test.mjs`. Confirm the normalizer handles all input types. Do not modify files.',
      'Run `node --test label.test.mjs` and prove the implementation is correct.']) {
      const broader = decidePipelineFinalCompletion({ mode: 'deep', status: 'COMPLETE', projectRoot: root,
        toolCallLog: [row], requiredVerifierCommands: [command], task: request })
      assert.equal(broader.decision?.finalOutcome, 'UNVERIFIED_PATCH', request)
    }
  })

  for (const suffix of ['.', ' and report whether it passes.']) test('Deep exact requested check runs without granting edits: ' + suffix, async t => {
    setup(t, true)
    const request = 'Run `node --test label.test.mjs`' + suffix
    assert.deepEqual(getRequestedTargetContract(request).verificationOnly, [command])
    const positive = await run(t, request, [{ tool: 'test_run', target: command }], [check, complete])
    assert.equal(positive.result.terminalStatus, 'EXECUTION_COMPLETE')
    assert.equal(positive.result.toolCallLog[0]?.processCompleted, true)
    const assessed = assessPipelineVerification({ mode: 'deep', status: 'COMPLETE', projectRoot: root,
      runDir: positive.evidence.runDir, task: request, toolCallLog: positive.result.toolCallLog })
    assert.equal(assessed.finalCompletion.decision?.finalOutcome, 'VERIFIED_COMPLETE', JSON.stringify(assessed))
    const denied = await run(t, request, [{ tool: 'test_run', target: command }], [{ ...create, path: 'label.mjs', content: 'wrong' }, complete])
    assert.equal(denied.result.terminalStatus, 'EXECUTION_HALTED')
    assert.equal(readFileSync(join(root, 'label.mjs'), 'utf8'), implementation)
    assert.ok(denied.result.toolCallLog.every(row => row.exit_code !== 0))
  })

  test('Deep exact check-only task cannot acquire trusted arbitrary-code authority', async t => {
    setup(t, true)
    const request = 'Run `node --test label.test.mjs`.'
    const escaped = 'node -e "require(\'fs\').writeFileSync(\'escaped.txt\', \'wrong\')"'
    const { result } = await withWorkspaceTrust(async () => {
      await authorizeWorkspaceExecution(root)
      return withExecutionPolicyChoice({ profile: 'host_native', source: 'explicit' },
        () => run(t, request, [{ tool: 'test_run', target: command }], [
          { type: 'tool_call', thinking: 'Attempt an unrelated process', tool: 'shell_exec', command: escaped }, complete]))
    }, { confirm: async () => true })
    assert.equal(result.terminalStatus, 'EXECUTION_HALTED')
    assert.equal(result.toolCallLog.some(row => row.processExecuted), false)
    assert.equal(existsSync(join(root, 'escaped.txt')), false)
  })

  for (const request of [task + ' Only after I approve.',
    'Validate the normalizer behavior only after I approve.',
    'Run `node --test label.test.mjs`. Ask me first.']) test('Deep leaves an unfulfilled approval condition inert: ' + request, async t => {
    setup(t, true)
    const { result } = await run(t, request, [{ tool: 'test_run', target: command }], [check, complete])
    assert.equal(result.toolCallLog.some(row => row.processExecuted), false, JSON.stringify(result))
    assert.equal(result.terminalStatus, 'EXECUTION_HALTED')
    assert.equal(readFileSync(join(root, 'label.mjs'), 'utf8'), implementation)
    assert.equal(readFileSync(join(root, 'label.test.mjs'), 'utf8'), checks)
  })

  test('an exclusive path constraint narrows behavioral checking without authorizing existing test edits', async t => {
    setup(t, true)
    const request = task + ' Only modify label.test.mjs.'
    assert.deepEqual(getRequestedTargetContract(request).verification, { allowNewFiles: true })
    const { result } = await run(t, request, [{ tool: 'file_read', target: 'label.mjs' }], [
      { ...create, content: 'wrong' }, complete])
    assert.equal(result.terminalStatus, 'EXECUTION_HALTED')
    assert.equal(readFileSync(join(root, 'label.test.mjs'), 'utf8'), checks)
    assert.equal(readFileSync(join(root, 'label.mjs'), 'utf8'), implementation)
    const outside = await scoped(request).tools.execute({ tool: 'file_write', path: '_verify_label.test.mjs', content: checks }, context())
    assert.equal(outside.denial?.reason_code, 'verification_task_scope')
    assert.equal(existsSync(join(root, '_verify_label.test.mjs')), false)
  })

  test('legacy staged Chat uses the same checking scope and refuses inspection-only verification', async t => {
    setup(t, true)
    const evidence = new EvidenceBundle(task, process.env['BABEL_RUNS_DIR']!)
    const result = await runChatExecutorLoop(planFor(task, [{ tool: 'test_run', target: command }]), evidence, task, { projectRoot: root })
    assert.equal(result.terminalStatus, 'EXECUTION_COMPLETE')
    assert.equal(result.toolCallLog[0]?.processCompleted, true)
    const missing = await runChatExecutorLoop(planFor(task, [{ tool: 'file_read', target: 'label.mjs' }]),
      new EvidenceBundle(task, process.env['BABEL_RUNS_DIR']!), task, { projectRoot: root })
    assert.equal(missing.terminalStatus, 'EXECUTOR_HALTED')
    assert.match(missing.haltReason ?? '', /no completed relevant local check/)
  })
}
