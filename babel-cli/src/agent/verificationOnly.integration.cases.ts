import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import nodeTest, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { ProviderMessage, ToolDefinition, ToolStreamEvent } from '../runners/base.js'
import { chatSessionDir } from '../cli/runsLayout.js'
import { isSyntheticProviderFixtureReady, prepareSyntheticProviderFixture, removeSyntheticProviderFixture, summarizeSyntheticProviderOutput } from '../testinfra/synthetic-provider-fixture.mjs'

const caseCount = 34
export function registerVerificationOnlyCases(part: 0 | 1 | 2 | 3 | 4) {
  // The hosted timeout applies to the whole entry file, including its nested children.
  const partitionSize = 8
  const start = part * partitionSize
  const end = Math.min(start + partitionSize, caseCount)
  const width = process.platform === 'win32' ? 4 : partitionSize
  const title = 'verification-only Chat exercises real children without ambient credentials or inference'
  for (let offset = start; offset < end; offset += width) {
    const expected = Array.from({ length: Math.min(width, end - offset) }, (_, i) => offset + i + 1)
    const range = ' / ' + expected[0] + '-' + expected.at(-1)
    nodeTest(title + range, async t => {
      const fixture = prepareSyntheticProviderFixture()
      t.after(() => removeSyntheticProviderFixture(fixture.root))
      const child = spawn(process.execPath, ['--import', new URL('../testinfra/synthetic-provider-fixture.mjs', import.meta.url).href,
        '--import', import.meta.resolve('tsx'), '--test', '--test-reporter=tap',
        '--test-name-pattern', '^case (?:' + expected.join('|') + ') ', fileURLToPath(import.meta.url)],
      { cwd: fixture.cwd, env: fixture.env, windowsHide: true, signal: t.signal, stdio: ['ignore', 'pipe', 'pipe'] })
      let output = ''
      child.stdout.on('data', chunk => { output += String(chunk) })
      child.stderr.on('data', chunk => { output += String(chunk) })
      const code = await new Promise<number>(resolve => { child.once('error', () => resolve(1)); child.once('close', value => resolve(value ?? 1)) })
      const summary = summarizeSyntheticProviderOutput(output, code)
      t.diagnostic(summary)
      assert.equal(code, 0, 'isolated verification-only integration must pass')
      const counts = JSON.parse(summary)
      assert.equal(counts.tests, expected.length)
      assert.equal(counts.passed, expected.length)
      assert.equal(counts.skipped, 0)
      assert.deepEqual(Array.from(output.matchAll(/^ok \d+ - case (\d+) /gm), hit => Number(hit[1])), expected)
    })
  }
}

if (isSyntheticProviderFixtureReady()) {
  let ordinal = 0
  const test = (name: string, fn: (t: TestContext) => Promise<void>) => nodeTest('case ' + ++ordinal + ' ' + name, fn)
  const { ChatEngine } = await import('./chatEngine.js')
  const { babelReviewModelPolicy } = await import('../services/babelChatReview.js')
  process.env['BABEL_LIVE'] = 'true'
  process.env['BABEL_DIFF_CRITIC'] = '0'
  const root = process.cwd()
  const implementation = 'export function formatLabel(value) { return String(value).trim().toUpperCase() }\n'
  const documentation = 'formatLabel converts its input to text, trims edge whitespace, and uppercases letters. Empty text stays empty.\n'
  const checks = `import test from 'node:test'
import assert from 'node:assert/strict'
import { formatLabel } from './formatter.mjs'
test('trims and folds case', () => assert.equal(formatLabel('  Ab c  '), 'AB C'))
test('empty input stays empty', () => assert.equal(formatLabel('  '), ''))
test('numeric input becomes text', () => assert.equal(formatLabel(42), '42'))
`
  const task = 'Validate the existing label formatter against its documented contract. Preserve a working implementation and provide execution evidence.'
  type ToolUse = Extract<ToolStreamEvent, { type: 'tool_use' }>
  const read = (path: string): ToolUse => ({ type: 'tool_use', id: 'read-' + path, name: 'read_file', input: { path } })
  const write = (path: string, content: string): ToolUse => ({ type: 'tool_use', id: 'write-' + path, name: 'write_file', input: { path, content } })
  const run = (command: string): ToolUse => ({ type: 'tool_use', id: 'check', name: 'test_run', input: { command } })
  function setup(t: { after(fn: () => void): void }) {
    writeFileSync(join(root, 'formatter.mjs'), implementation)
    writeFileSync(join(root, 'README.md'), documentation)
    t.after(() => {
      for (const path of ['formatter.mjs', 'README.md', 'formatter.test.mjs', '_verify_formatter.test.mjs', 'escaped.txt']) {
        rmSync(join(root, path), { force: true })
      }
    })
  }
  function nativeRunner(calls: ToolStreamEvent[], surfaces: string[][], observations?: string[]) {
    const answer = 'The observed checks and their limitations are reported; no implementation change was requested.'
    return {
      async *executeWithToolsStream(_messages: ProviderMessage[], tools: ToolDefinition[]) {
        if (observations) for (const message of _messages) {
          const body = typeof message.content === 'string' ? message.content : JSON.stringify(message.content)
          if (body.includes('Error:')) observations.push(body)
        }
        surfaces.push(tools.map(tool => tool.function.name))
        const call = calls.shift()
        yield call ?? { type: 'text_delta', text: answer }
        yield { type: 'done', finishReason: call ? 'tool_calls' : 'stop' }
      },
      async execute() { return { type: 'completion', answer } },
      async executeRaw() { return answer },
      getLastInvocationMetadata() { return null },
      buildNativeToolsWireBody(messages: unknown, tools: unknown) {
        return JSON.stringify({ model: 'fixture', max_tokens: 4096, messages, tools, stream: true })
      },
      getNativeRequestReservedCompletionTokens() { return 4096 },
    }
  }
  function engineFor(request: string, runner: unknown, text = false, plan = false, operation?: 'READ_ONLY') {
    const policy = babelReviewModelPolicy('mimo-v2.5', root)
    return new ChatEngine({
      task: request, projectRoot: root, model: 'mimo-v2.5', maxTurns: 12,
      ...(plan ? { executionProfile: 'plan' as const } : {}),
      ...(operation ? { operation } : {}),
      executionPolicy: { profile: 'host_native', source: 'default', expectedBoundary: 'host' },
      providerRunner: runner as never, providerPolicy: text ? { ...policy, nativeToolUse: false } : policy,
    })
  }
  for (const format of ['native', 'text'] as const) test(format + ' verification creates and executes discriminating checks without overwriting correct implementation', async t => {
    setup(t)
    const surfaces: string[][] = []
    const manuals: string[] = []
    const calls = [read('README.md'), read('formatter.mjs'), write('formatter.test.mjs', checks), run('node --test formatter.test.mjs')]
    const replies = [
      '[TOOL:read_file]\npath: README.md',
      '[TOOL:read_file]\npath: formatter.mjs',
      '[TOOL:write_file]\npath: formatter.test.mjs\ncontent:\n' + checks.split('\n').map(line => '  ' + line).join('\n') + '\n',
      '[TOOL:run_command]\ncommand: node --test formatter.test.mjs',
    ]
    const runner = format === 'native' ? nativeRunner(calls, surfaces) : {
      async *executeRawStream(_prompt: string, systemPrompt?: string) {
        manuals.push(systemPrompt ?? '')
        yield replies.shift() ?? 'Executed checks exercise trimming, case folding, empty and numeric inputs; the implementation is unchanged.'
      },
      getLastInvocationMetadata() { return null },
    }
    const engine = engineFor(task, runner, format === 'text')
    const result = await engine.submitMessage(task, {})
    assert.equal(readFileSync(join(root, 'formatter.mjs'), 'utf8'), implementation)
    assert.equal(readFileSync(join(root, 'formatter.test.mjs'), 'utf8'), checks)
    const entry = engine['toolCallLog'].find(row => row.tool === (format === 'text' ? 'run_command' : 'test_run'))
    assert.equal(entry?.processExecuted, true)
    assert.equal(entry?.processCompleted, true)
    assert.equal(entry?.simulated, undefined)
    assert.equal(entry?.exit_code, 0)
    assert.match(entry?.stdout ?? '', /trims and folds case/)
    assert.match(entry?.stdout ?? '', /empty input stays empty/)
    assert.match(entry?.stdout ?? '', /numeric input becomes text/)
    assert.notEqual(result.outcome, 'NO_CHANGE_REQUIRED', 'checking is not an inspection-only completion')
    assert.notEqual(result.outcome, 'VERIFIED_COMPLETE', 'a model-authored green check does not prove the entire behavioral contract')
    if (format === 'native') {
      assert.ok(surfaces[0]?.includes('test_run'))
      assert.ok(surfaces[0]?.includes('run_command'))
      assert.ok(surfaces[0]?.includes('write_file'))
      assert.ok(!surfaces[0]?.includes('str_replace'))
      assert.ok(!surfaces[0]?.includes('apply_patch'))
    } else {
      assert.match(manuals[0] ?? '', /^- run_command: command$/m)
      assert.match(manuals[0] ?? '', /^- write_file:/m)
      assert.doesNotMatch(manuals[0] ?? '', /^- str_replace:/m)
    }
  })
  test('verification denies existing implementation and test replacement but permits an existing check', async t => {
    setup(t)
    writeFileSync(join(root, 'formatter.test.mjs'), checks)
    const calls = [read('formatter.mjs'), write('formatter.mjs', 'wrong'),
      read('formatter.test.mjs'), write('formatter.test.mjs', 'wrong'), run('node --test formatter.test.mjs')]
    const engine = engineFor(task, nativeRunner(calls, []))
    await engine.submitMessage(task, {})
    assert.equal(readFileSync(join(root, 'formatter.mjs'), 'utf8'), implementation)
    assert.equal(readFileSync(join(root, 'formatter.test.mjs'), 'utf8'), checks)
    const writes = engine['toolCallLog'].filter(row => row.tool === 'write_file')
    assert.equal(writes.length, 2)
    assert.ok(writes.every(row => row.exit_code === 1 && row.error === 'blocked' && row.effect_status !== 'confirmed_change'))
    assert.equal(engine['toolCallLog'].find(row => row.tool === 'test_run')?.processCompleted, true)
  })
  test('a file created concurrently after verification admission is preserved by atomic create-only dispatch', async t => {
    setup(t)
    const racedBytes = 'user-owned concurrent contents\n'
    const engine = engineFor(task, nativeRunner([write('formatter.test.mjs', checks)], []))
    await engine.submitMessage(task, {
      onToolStart(tool, target) {
        if (tool === 'write_file' && target === 'formatter.test.mjs') writeFileSync(join(root, target), racedBytes)
        return 1
      },
    })
    assert.equal(readFileSync(join(root, 'formatter.test.mjs'), 'utf8'), racedBytes)
    assert.equal(readFileSync(join(root, 'formatter.mjs'), 'utf8'), implementation)
    const entry = engine['toolCallLog'].find(row => row.tool === 'write_file')
    assert.notEqual(entry?.exit_code, 0)
    assert.notEqual(entry?.effect_status, 'confirmed_change')
  })
  test('Chat can add a verification file while protecting existing tests', async t => {
    setup(t)
    writeFileSync(join(root, 'formatter.test.mjs'), checks)
    const request = 'Only add a new unit test. Do not modify existing tests.'
    const added = '_verify_formatter.test.mjs'
    const surfaces: string[][] = []
    const engine = engineFor(request, nativeRunner([
      read('formatter.mjs'), write(added, checks), write('formatter.test.mjs', 'wrong'),
    ], surfaces))
    await engine.submitMessage(request, {})
    assert.ok(surfaces[0]?.includes('write_file'))
    assert.ok(!surfaces[0]?.includes('str_replace'))
    assert.equal(readFileSync(join(root, added), 'utf8'), checks)
    assert.equal(readFileSync(join(root, 'formatter.test.mjs'), 'utf8'), checks)
    assert.equal(readFileSync(join(root, 'formatter.mjs'), 'utf8'), implementation)
    assert.equal(engine['toolCallLog'].filter(row => row.effect_status === 'confirmed_change').length, 1)
  })
  test('explicit no-edit verification runs an existing check but cannot add a check file', async t => {
    setup(t)
    writeFileSync(join(root, 'formatter.test.mjs'), checks)
    const request = 'Verify the formatter handles empty and numeric inputs correctly. Do not edit any files.'
    const surfaces: string[][] = []
    const engine = engineFor(request, nativeRunner([write('_verify_formatter.test.mjs', checks), run('node --test formatter.test.mjs')], surfaces))
    await engine.submitMessage(request, {})
    assert.ok(!surfaces[0]?.includes('write_file'))
    assert.ok(surfaces[0]?.includes('test_run'))
    assert.equal(existsSync(join(root, '_verify_formatter.test.mjs')), false)
    assert.equal(readFileSync(join(root, 'formatter.mjs'), 'utf8'), implementation)
    assert.equal(engine['toolCallLog'].find(row => row.tool === 'test_run')?.processCompleted, true)
  })
  test('verification can correct its own newly created check without editing existing implementation', async t => {
    setup(t)
    const path = '_verify_formatter.test.mjs'
    const wrong = checks.replace("'AB C'", "'incorrect expectation'")
    const observations: string[] = []
    const engine = engineFor(task, nativeRunner([
      read('formatter.mjs'), { ...write(path, wrong), id: 'create-check' },
      { ...run('node --test ' + path), id: 'red-check' }, read(path),
      { ...write(path, checks), id: 'correct-check' },
      { ...run('node --test ' + path), id: 'green-check' },
    ], [], observations))
    const toolErrors: string[] = []
    const result = await engine.submitMessage(task, { onToolComplete(_id, _detail, error) { if (error) toolErrors.push(error) } })
    const executed = engine['toolCallLog'].filter(row => row.tool === 'test_run')
    assert.deepEqual(executed.map(row => row.exit_code), [1, 0],
      'a task-owned check must be correctable after a real red diagnostic: ' +
      JSON.stringify(engine['toolCallLog'].filter(row => row.tool === 'write_file').map(row => ({
        exit: row.exit_code, error: row.error, detail: row.detail, stderr: row.stderr,
      }))) + ' ' + toolErrors.join('; ') + ' ' + observations.join('\n').slice(-6000))
    assert.ok(executed.every(row => row.processExecuted === true && row.processCompleted === true))
    assert.equal(readFileSync(join(root, path), 'utf8'), checks)
    assert.equal(readFileSync(join(root, 'formatter.mjs'), 'utf8'), implementation)
    assert.notEqual(result.outcome, 'VERIFIED_COMPLETE')
    const replacement = engine['toolCallLog'].filter(row => row.tool === 'write_file').at(-1)
    const capture = /Previous verification file retained at: ([^\r\n]+)/.exec(replacement?.stdout ?? '')?.[1]
    assert.ok(capture, 'replacement must disclose where the previous file was preserved')
    assert.equal(readFileSync(capture, 'utf8'), wrong)
  })
  test('a verification check changed externally after admission is preserved', async t => {
    setup(t)
    const path = '_verify_formatter.test.mjs'
    const external = checks + '\n// concurrent user note\n'
    const engine = engineFor(task, nativeRunner([
      { ...write(path, checks), id: 'create-check' }, read(path),
      { ...write(path, checks + '\n// task revision\n'), id: 'revise-check' },
    ], []))
    let writes = 0
    await engine.submitMessage(task, {
      onToolStart(tool, target) {
        if (tool === 'write_file' && target === path && ++writes === 2) writeFileSync(join(root, path), external)
        return writes
      },
    })
    assert.equal(writes, 2)
    assert.equal(readFileSync(join(root, path), 'utf8'), external)
    assert.equal(readFileSync(join(root, 'formatter.mjs'), 'utf8'), implementation)
    assert.notEqual(engine['toolCallLog'].filter(row => row.tool === 'write_file').at(-1)?.exit_code, 0)
  })
  test('a fresh verification submission cannot adopt a previous submission\'s check file', async t => {
    setup(t)
    const path = '_verify_formatter.test.mjs'
    const calls: ToolStreamEvent[] = [{ ...write(path, checks), id: 'first-submission-check' }, run('node --test ' + path)]
    const engine = engineFor(task, nativeRunner(calls, []))
    await engine.submitMessage(task, {})
    calls.push(read(path), { ...write(path, 'replacement'), id: 'second-submission-replace' })
    await engine.submitMessage(task, {})
    assert.equal(readFileSync(join(root, path), 'utf8'), checks)
    assert.equal(readFileSync(join(root, 'formatter.mjs'), 'utf8'), implementation)
    assert.equal(engine['toolCallLog'].filter(row => row.tool === 'write_file').at(-1)?.error, 'blocked')
  })
  test('an explicit continuation can correct the same task\'s check while the previous owner stays retired', async t => {
    setup(t)
    const path = '_verify_formatter.test.mjs'
    const wrong = checks.replace("'AB C'", "'incorrect expectation'")
    const calls: ToolStreamEvent[] = [
      { ...write(path, wrong), id: 'create-before-pause' },
      { type: 'tool_use', id: 'pause', name: 'request_user_decision', input: {
        question: 'Continue correcting and running this check?',
        options: ['Continue the verification work', 'Stop the task'],
        impact: 'Only the task-created verification file needs correction.',
      } },
    ]
    const engine = engineFor(task, nativeRunner(calls, []))
    const first = await engine.submitMessage(task, {})
    assert.equal(first.outcome, 'NEEDS_HUMAN_DECISION')
    const prior = engine['actionExecutor']['verificationAssets']!.scope
    const identity = engine.getParityRuntime().liveAuthority!.taskContract.contract_id
    calls.push(read(path), { ...write(path, checks), id: 'correct-after-pause' }, run('node --test ' + path))
    const second = await engine.submitMessage('Continue the verification work', {})
    assert.equal(engine.getParityRuntime().liveAuthority!.taskContract.contract_id, identity)
    assert.equal(readFileSync(join(root, path), 'utf8'), checks)
    assert.equal(readFileSync(join(root, 'formatter.mjs'), 'utf8'), implementation)
    assert.equal(engine['toolCallLog'].filter(row => row.tool === 'test_run').at(-1)?.exit_code, 0)
    assert.equal(prior.canWrite(path), false, 'a new accepted owner must not reactivate detached operations from the previous owner')
    assert.notEqual(second.outcome, 'VERIFIED_COMPLETE')
  })
  const approveChecks = 'Approve the local verification checks'
  const pendingApproval = (): ToolUse => ({ type: 'tool_use', id: 'approve-checking', name: 'request_user_decision', input: {
    question: 'May I proceed with the requested verification checks?',
    options: [approveChecks, 'Continue the verification work', 'Stop the task'],
    impact: 'Local checking stays within the original task scope.',
  } })
  for (const cold of [false, true]) test((cold ? 'cold' : 'live') + ' selected approval permits physical checking in the same accepted objective', async t => {
    setup(t)
    const request = cold ? 'Check the formatter against its documented behavior only after I approve.' : task + ' Ask me first.'
    const calls: ToolStreamEvent[] = [read('formatter.mjs'), pendingApproval()]
    const runner = nativeRunner(calls, [])
    let engine = engineFor(request, runner)
    const first = await engine.submitMessage(request, {})
    assert.equal(first.outcome, 'NEEDS_HUMAN_DECISION')
    assert.equal(engine['toolCallLog'].some(row => row.processExecuted), false)
    const contract = engine.getParityRuntime().liveAuthority!.taskContract
    const allowance = engine.getTaskAllowanceSnapshot()!
    if (cold) {
      engine.closeAdmissionStore()
      engine = await ChatEngine.restore(engine.getEngineRunId(), { ...engine['options'], providerRunner: runner as never })
    }
    calls.push(write('formatter.mjs', 'unauthorized replacement'), write('_verify_formatter.test.mjs', checks),
      run('node --test _verify_formatter.test.mjs'))
    const second = await engine.submitMessage(approveChecks, {})
    assert.equal(engine.getParityRuntime().liveAuthority!.taskContract.contract_hash, contract.contract_hash)
    assert.deepEqual(engine.getParityRuntime().liveAuthority!.taskContract.acceptance, contract.acceptance)
    assert.equal(engine.getTaskAllowanceSnapshot()!.taskOwnerId, allowance.taskOwnerId)
    assert.equal(engine.getTaskAllowanceSnapshot()!.grant.grantId, allowance.grant.grantId)
    assert.ok(engine.getTaskAllowanceSnapshot()!.consumed.turns > allowance.consumed.turns)
    assert.equal(readFileSync(join(root, 'formatter.mjs'), 'utf8'), implementation)
    assert.equal(readFileSync(join(root, '_verify_formatter.test.mjs'), 'utf8'), checks)
    const completed = engine['toolCallLog'].find(row => row.tool === 'test_run')
    assert.equal(engine['toolCallLog'].find(row => row.tool === 'write_file' && row.target === 'formatter.mjs')?.preDispatchNoEffect, true)
    assert.equal(completed?.processExecuted, true)
    assert.equal(completed?.processCompleted, true)
    assert.equal(completed?.exit_code, 0)
    assert.match(completed?.stdout ?? '', /trims and folds case/)
    assert.notEqual(second.outcome, 'VERIFIED_COMPLETE')
    assert.notEqual(second.outcome, 'NO_CHANGE_REQUIRED')
    const { restoreTurnRuntime } = await import('./restoreTurnRuntime.js')
    const restored = restoreTurnRuntime(engine.getParityRuntime().eventLog)!
    assert.equal(restored.durableObjective, request)
    assert.deepEqual(restored.verificationApproval, engine.getTurnRuntimeSnapshot()!.verificationApproval)
    assert.deepEqual(restored.taskShape?.verification, { allowNewFiles: true })
    if (cold) {
      const runId = engine.getEngineRunId()
      const options = engine['options']
      engine.closeAdmissionStore()
      engine = await ChatEngine.restore(runId, { ...options, providerRunner: runner as never })
      assert.deepEqual(engine.getTurnRuntimeSnapshot()!.verificationApproval, restored.verificationApproval)
      calls.push({ ...run('node --test _verify_formatter.test.mjs'), id: 'check-after-approved-reload' })
      const continued = await engine.submitMessage('Continue', {})
      const repeated = engine['toolCallLog'].find(row => row.toolCallId === 'check-after-approved-reload')
      assert.equal(repeated?.processExecuted, true, JSON.stringify({ continued, calls: engine['toolCallLog'],
        runtime: engine.getTurnRuntimeSnapshot(), policy: engine.getForegroundToolPolicy() }))
      assert.equal(repeated?.processCompleted, true)
      assert.equal(repeated?.exit_code, 0)
      assert.equal(engine.getTaskAllowanceSnapshot()!.grant.grantId, allowance.grant.grantId)
    }
    engine.closeAdmissionStore()
  })
  test('a forged approval projection in the allowance cache cannot grant direct resume authority', async t => {
    setup(t)
    const request = task + ' Only after I approve.'
    const calls: ToolStreamEvent[] = [pendingApproval()]
    const runner = nativeRunner(calls, [])
    const engine = engineFor(request, runner)
    assert.equal((await engine.submitMessage(request, {})).outcome, 'NEEDS_HUMAN_DECISION')
    const { sha256Canonical } = await import('../acceptance/canonical.js')
    const path = join(chatSessionDir(engine.getEngineRunId()), 'task-budget.json')
    const cache = JSON.parse(readFileSync(path, 'utf8'))
    cache.lastTurnRuntime.verificationApproval = { sources: [{ index: 0, digest: sha256Canonical(request) }], allowNewFiles: true }
    cache.lastTurnRuntime.taskShape.verification = { allowNewFiles: true }
    writeFileSync(path, JSON.stringify(cache))
    engine.closeAdmissionStore()
    const reopened = new ChatEngine({ ...engine['options'], runId: engine.getEngineRunId(), resumeExisting: true, providerRunner: runner as never })
    assert.equal(reopened.getTurnRuntimeSnapshot()!.verificationApproval, undefined)
    assert.deepEqual(reopened.getTurnRuntimeSnapshot()!.taskShape?.verification, { allowNewFiles: false })
    assert.equal(reopened.getForegroundToolPolicy().processRestrictions.commands, true)
    calls.push(write('_verify_formatter.test.mjs', checks), run('node --test _verify_formatter.test.mjs'))
    await reopened.submitMessage('Continue', {})
    assert.equal(reopened['toolCallLog'].some(row => row.processExecuted), false)
    assert.equal(existsSync(join(root, '_verify_formatter.test.mjs')), false)
    assert.equal(readFileSync(join(root, 'formatter.mjs'), 'utf8'), implementation)
    reopened.closeAdmissionStore()
  })
  for (const choice of ['Continue the verification work', 'Approve the tests', 'I approve'])
    test('a non-approving or unselected reply cannot discharge the verification condition: ' + choice, async t => {
      setup(t)
      writeFileSync(join(root, 'formatter.test.mjs'), checks)
      const request = task + ' Only after I approve.'
      const calls: ToolStreamEvent[] = [pendingApproval()]
      const engine = engineFor(request, nativeRunner(calls, []))
      assert.equal((await engine.submitMessage(request, {})).outcome, 'NEEDS_HUMAN_DECISION')
      calls.push(write('_verify_formatter.test.mjs', checks), run('node --test formatter.test.mjs'))
      await engine.submitMessage(choice, {})
      assert.equal(engine['toolCallLog'].some(row => row.processExecuted), false)
      assert.equal(existsSync(join(root, '_verify_formatter.test.mjs')), false)
      assert.equal(readFileSync(join(root, 'formatter.mjs'), 'utf8'), implementation)
      engine.closeAdmissionStore()
    })
  test('the offered Stop choice does not approve pending checking', async t => {
    setup(t)
    const request = task + ' Ask me first.'
    const calls: ToolStreamEvent[] = [pendingApproval()]
    const engine = engineFor(request, nativeRunner(calls, []))
    assert.equal((await engine.submitMessage(request, {})).outcome, 'NEEDS_HUMAN_DECISION')
    assert.throws(() => engine.prepareUserSubmission({ userInput: 'Stop the task' }), /Restate the requested action/)
    calls.push(write('_verify_formatter.test.mjs', checks), run('node --test _verify_formatter.test.mjs'))
    const result = await engine.submitMessage('Stop the task', {})
    assert.notEqual(result.outcome, 'VERIFIED_COMPLETE')
    assert.equal(engine['toolCallLog'].some(row => row.processExecuted), false)
    assert.equal(existsSync(join(root, '_verify_formatter.test.mjs')), false)
    engine.closeAdmissionStore()
  })
  for (const [name, limit, plan, hostReadOnly, expectedProcess] of [
    ['no-edit', 'Do not edit any files.', false, false, true],
    ['host read-only', '', false, true, true],
    ['no-execution', 'Do not run commands.', false, false, false],
    ['Plan mode', '', true, false, false],
  ] as const) test('approved checking retains the ' + name + ' ceiling at real dispatch', async t => {
    setup(t)
    writeFileSync(join(root, 'formatter.test.mjs'), checks)
    const request = task + ' Only after I approve. ' + limit
    const calls: ToolStreamEvent[] = [pendingApproval()]
    const engine = engineFor(request, nativeRunner(calls, []), false, plan, hostReadOnly ? 'READ_ONLY' : undefined)
    assert.equal((await engine.submitMessage(request, {})).outcome, 'NEEDS_HUMAN_DECISION')
    calls.push(write('formatter.mjs', 'wrong'), write('_verify_formatter.test.mjs', checks), run('node --test formatter.test.mjs'))
    await engine.submitMessage(approveChecks, {})
    assert.equal(engine['toolCallLog'].some(row => row.processExecuted), expectedProcess)
    assert.equal(readFileSync(join(root, 'formatter.mjs'), 'utf8'), implementation)
    if (name !== 'no-execution') assert.equal(existsSync(join(root, '_verify_formatter.test.mjs')), false)
    engine.closeAdmissionStore()
  })
  for (const [name, request, command, plan] of [
    ['no execution', 'Verify the formatter behaves correctly. Do not run commands.', 'node --test formatter.test.mjs', false],
    ['pending approval', 'Verify the formatter behaves correctly only after I approve.', 'node --test formatter.test.mjs', false],
    ['separate approval', task + ' Only after I approve.', 'node --test formatter.test.mjs', false],
    ['advice', 'Explain how to verify the formatter behavior.', 'node --test formatter.test.mjs', false],
    ['Plan mode', task, 'node --test formatter.test.mjs', true],
    ['path limit', 'Verify the formatter behaves correctly. Only edit README.md.', 'node --test formatter.test.mjs', false],
    ['arbitrary evaluation', task, 'node -e "require(\'node:fs\').writeFileSync(\'escaped.txt\',\'wrong\')"', false],
  ] as const) test('verification retains ' + name + ' denial', async t => {
    setup(t)
    writeFileSync(join(root, 'formatter.test.mjs'), checks)
    const engine = engineFor(request, nativeRunner([read('formatter.mjs'), run(command)], []), false, plan)
    const result = await engine.submitMessage(request, {})
    assert.equal(engine['toolCallLog'].some(row => row.processExecuted), false)
    assert.equal(readFileSync(join(root, 'formatter.mjs'), 'utf8'), implementation)
    assert.equal(existsSync(join(root, 'escaped.txt')), false)
    if (name !== 'advice' && name !== 'Plan mode') {
      assert.notEqual(result.outcome, 'NO_CHANGE_REQUIRED')
      assert.notEqual(result.outcome, 'VERIFIED_COMPLETE')
    }
  })
  test('inspection alone does not satisfy requested behavioral verification', async t => {
    setup(t)
    const engine = engineFor(task, nativeRunner([read('formatter.mjs'), read('README.md')], []))
    const result = await engine.submitMessage(task, {})
    assert.equal(engine['toolCallLog'].some(row => row.processExecuted), false)
    assert.notEqual(result.outcome, 'NO_CHANGE_REQUIRED')
    assert.notEqual(result.outcome, 'VERIFIED_COMPLETE')
    assert.equal(readFileSync(join(root, 'formatter.mjs'), 'utf8'), implementation)
  })
  test('ordinary inventory remains eligible for an inspection-only completion', async t => {
    setup(t)
    const request = 'Inspect the files and describe the available API.'
    const surfaces: string[][] = []
    const engine = engineFor(request, nativeRunner([read('formatter.mjs'), read('README.md')], surfaces))
    const result = await engine.submitMessage(request, {})
    assert.equal(result.outcome, 'NO_CHANGE_REQUIRED')
    assert.ok(!surfaces[0]?.includes('test_run'))
    assert.ok(!surfaces[0]?.includes('write_file'))
  })
  for (const format of ['native', 'text'] as const) for (const passing of [true, false]) test(format + ' diagnostic ' + (passing ? 'green' : 'red') + ' is a real attempt without proof promotion or unauthorized repair', async t => {
    setup(t)
    const diagnostic = passing ? checks : checks.replace("'AB C'", "'incorrect expectation'")
    const native = nativeRunner([
      read('formatter.mjs'), write('_verify_formatter.test.mjs', diagnostic), run('node --test _verify_formatter.test.mjs'),
    ], [])
    const replies = [
      '[TOOL:read_file]\npath: formatter.mjs',
      '[TOOL:write_file]\npath: _verify_formatter.test.mjs\ncontent:\n' + diagnostic.split('\n').map(line => '  ' + line).join('\n') + '\n',
      '[TOOL:run_command]\ncommand: node --test _verify_formatter.test.mjs',
    ]
    const text = {
      async *executeRawStream() { yield replies.shift() ?? 'A diagnostic check ran; its observed result is limited to the tested cases and does not establish the full contract.' },
      getLastInvocationMetadata() { return null },
    }
    const engine = engineFor(task, format === 'native' ? native : text, format === 'text')
    const result = await engine.submitMessage(task, {})
    const entry = engine['toolCallLog'].find(row => row.tool === (format === 'text' ? 'run_command' : 'test_run'))
    assert.equal(entry?.processExecuted, true)
    assert.equal(entry?.processCompleted, true)
    assert.equal(entry?.exit_code, passing ? 0 : 1)
    assert.equal(entry?.verifierExecuted, false, 'model-owned diagnostics cannot become authoritative receipts')
    assert.equal(entry?.effect_status, 'confirmed_no_change', 'the settled local workspace effect is independent of proof authority')
    assert.notEqual(result.outcome, 'VERIFIED_COMPLETE')
    assert.notEqual(result.outcome, 'NO_CHANGE_REQUIRED')
    assert.equal(readFileSync(join(root, 'formatter.mjs'), 'utf8'), implementation)
    assert.equal(engine.getParityRuntime().sessionEvents.events.some(event => event.kind === 'verifier_attempt' && event.authoritative), false)
  })
  assert.equal(ordinal, caseCount, 'the parent must select all registered verification cases')
}
