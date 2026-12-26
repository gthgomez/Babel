import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { withExecutionPolicyChoice } from '../config/executionPolicySelection.js'
import { attachSessionAdmissionStore } from '../interactive/execution/chatTransport.js'
import type { ResolvedModelPolicy } from '../modelPolicy.js'
import { ChatEngine } from './chatEngine.js'

const command = 'npm run tally'
const once = 'Run npm run tally once'
const named = once + ' to create counts.csv.'

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'babel-one-time-verifier-'))
  const root = join(home, 'project')
  mkdirSync(root)
  const prior = { ...process.env }
  process.env['BABEL_RUNS_DIR'] = join(home, 'runs')
  let admitted: ChatEngine | undefined
  t.after(() => {
    admitted?.closeAdmissionStore()
    for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key]
    Object.assign(process.env, prior)
    rmSync(home, { recursive: true, force: true })
  })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { tally: 'node tally.mjs' } }))
  return { projectRoot: root, attach(engine: ChatEngine) {
    admitted = engine
    attachSessionAdmissionStore(engine)
  } }
}

test('only the standalone frozen foreground operation loses its implicit verifier role', t => {
  const { projectRoot } = fixture(t)
  const create = (task: string, requiredVerifierCommands?: string[]) => new ChatEngine({
    projectRoot, task, model: 'deepseek-v4-flash-openrouter', ...(requiredVerifierCommands ? { requiredVerifierCommands } : {}),
  })
  const requirements = (engine: ChatEngine) => engine['buildVerifierInput']().requiredVerifierCommands
  for (const task of [once + '.', named, 'Execute `npm run tally` exactly once.']) {
    const engine = create(task)
    assert.deepEqual(engine.getTaskContract()?.verifier_requirements, [])
    assert.deepEqual(engine.getResolvedRequiredVerifiers(), [command], 'existing exact tool scope stays intact')
    assert.deepEqual(requirements(engine), [], task)
  }
  for (const task of ['Run npm run tally.', named + ' Run the project tests.', once + '. Report the counts.',
    'Fix the calculations. Run npm run tally once.', 'Run npm run tally before completing.']) {
    assert.ok(requirements(create(task)).includes(command), task)
  }
  for (const script of ['test', 'test:unit', 'build', 'typecheck', 'lint', 'verify']) {
    assert.deepEqual(requirements(create(`Run npm run ${script} once.`)), [`npm run ${script}`])
  }
  for (const explicit of [command, 'npm test']) {
    assert.deepEqual(requirements(create(named, [explicit])), [explicit])
  }
  assert.deepEqual(requirements(create(named + ' Verifier commands: npm test')), ['npm test'])
  assert.deepEqual(requirements(create(named + ' Run the project tests.', ['npm test'])), ['npm test'])
})

const choice = { profile: 'host_native', source: 'persisted', expectedBoundary: 'host' } as const
const providerPolicy: ResolvedModelPolicy = {
  policyPath: 'fixture', family: 'fixture', selectedTier: 'cheap', resolvedBackendKey: 'fixture',
  provider: 'opencode-go', providerModelId: 'fixture-model', expensive: false, enabled: true, experimental: true,
  blockedWithoutExplicitOptIn: false, approximateInputTokens: 0, approximateOutputTokens: 0, warnings: [],
  waterfall: [], stagePolicies: [], contextWindow: 128000, contextLimit: 128000, maxOutputTokens: 1024, nativeToolUse: true,
}

for (const scenario of ['process', 'file', 'missing', 'failed', 'stale', 'empty', 'existing', 'denied'] as const) {
  test(`one-time npm ${scenario} respects actual completion evidence on duplicate proposals`, { timeout: 45000 }, async t => {
    const { projectRoot, attach } = fixture(t)
    const task = scenario === 'process' ? once + '.' : scenario === 'denied' ? named + ' Do not touch counts.csv.' : named
    const output = join(projectRoot, 'counts.csv')
    if (scenario === 'existing') writeFileSync(output, 'preexisting\n')
    Object.assign(process.env, {
      BABEL_BENCHMARK_MODE: '1', BABEL_BENCHMARK_AUTO_APPROVE: '1', BABEL_TOOL_PROFILE: 'native',
      npm_config_offline: 'true', npm_config_update_notifier: 'false', npm_config_audit: 'false',
      BABEL_AUTONOMY_LEASE: JSON.stringify({
        version: 2, leaseId: 'synthetic-tally', scope: { repository: 'fixture', objective: 'run tally' },
        allowedCapabilities: ['run_arbitrary_code', 'run_local_command', 'edit_task_files', 'inspect_repository'],
      }),
    })
    writeFileSync(join(projectRoot, 'tally.mjs'), [
      "import { appendFileSync, writeFileSync } from 'node:fs'",
      "appendFileSync('starts.txt', '1')",
      ...(scenario === 'empty' ? ["writeFileSync('counts.csv', '')"] : []),
      ...(scenario === 'file' || scenario === 'stale' || scenario === 'denied' ? ["writeFileSync('counts.csv', 'qty\\n3\\n')"] : []),
      ...(scenario === 'failed' ? ['process.exitCode = 7'] : []),
    ].join('\n'))
    let calls = 0
    const runner = {
      async *executeWithToolsStream() {
        if (++calls <= 2) {
          yield { type: 'tool_use', id: 'tally-' + calls, name: 'run_command', input: { command } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else {
          if (scenario === 'stale') writeFileSync(output, 'other writer\n')
          yield { type: 'text_delta', text: 'The command finished.' }
          yield { type: 'done', finishReason: 'stop' }
        }
      },
      async executeRaw() { return JSON.stringify({ verdict: 'pass', confidence: 1, reasons: [] }) },
      getLastInvocationMetadata: () => null,
    }
    const engine = withExecutionPolicyChoice(choice, () => new ChatEngine({
      projectRoot, task, model: 'fixture-model', providerRunner: runner as never, providerPolicy, executionPolicy: choice,
    }))
    attach(engine)
    const events = []
    for await (const event of engine.submitMessageStream(task)) events.push(event)
    const final = events.at(-1) as { outcome?: string; reason_code?: string }
    const log = engine.getParityRuntime().sessionEvents.events
    if (scenario === 'denied') {
      assert.equal(log.some(event => event.kind === 'tool_started' && event.target_summary === command), false)
      assert.equal(existsSync(join(projectRoot, 'starts.txt')), false)
      assert.equal(existsSync(output), false)
      assert.notEqual(final.outcome, 'VERIFIED_COMPLETE')
      return
    }
    if (scenario === 'missing') assert.match(JSON.stringify(engine.getParityRuntime().eventLog.events), /Do not rerun the command/)
    if (scenario === 'existing') assert.equal(readFileSync(output, 'utf8'), 'preexisting\n')
    assert.equal(log.filter(event => event.kind === 'tool_started' && event.target_summary === command).length, 1, final.reason_code)
    assert.equal(readFileSync(join(projectRoot, 'starts.txt'), 'utf8'), '1')
    if (scenario === 'process') assert.equal(final.outcome, 'VERIFIED_COMPLETE')
    else if (scenario === 'file') {
      assert.equal(readFileSync(output, 'utf8'), 'qty\n3\n')
      assert.equal(final.outcome, 'UNVERIFIED_PATCH')
    } else {
      assert.equal(final.outcome, 'BLOCKED_POLICY')
    }
  })
}

for (const [task, requestedCommand] of [
  ['Run npm test exactly once.', 'npm test'],
  ['Run npm test once only. Do not edit.', 'npm test'],
  ['Run npm test exactly 1 time. Do not edit files.', 'npm test'],
  ['Run npm test exactly once, please.', 'npm test'],
  ['Run npm test at most once.', 'npm test'],
  ['Run npm test exactly once. Do not edit any files.', 'npm test'],
  ['Do not run npm test.', 'npm test'],
  ['Run npm run tally once to create "counts.csv".', command],
  ["Run npm run tally once to create 'counts.csv'.", command],
  ['Run `npm run tally` exactly once to create `counts.csv`.', command],
  ['Run npm run tally to create counts.csv exactly once.', command],
  ['Run npm run tally only once to create counts.csv.', command],
  ['Run node tally.mjs only once to create counts.csv.', 'node tally.mjs'],
] as const) {
  test(`one physical start for ${task}`, { timeout: 45000 }, async t => {
    const { projectRoot, attach } = fixture(t)
    Object.assign(process.env, {
      BABEL_BENCHMARK_MODE: '1', BABEL_BENCHMARK_AUTO_APPROVE: '1', BABEL_TOOL_PROFILE: 'native',
      npm_config_offline: 'true', npm_config_update_notifier: 'false', npm_config_audit: 'false',
      BABEL_AUTONOMY_LEASE: JSON.stringify({
        version: 2, leaseId: 'synthetic-once-grammar', scope: { repository: 'fixture', objective: task },
        allowedCapabilities: ['run_tests', 'run_arbitrary_code', 'run_local_command', 'edit_task_files', 'inspect_repository'],
      }),
    })
    process.env['BABEL_ALLOW_HOST_FALLBACK'] = '1'
    const marker = join(projectRoot, '..', 'external-count')
    writeFileSync(join(projectRoot, 'package.json'), JSON.stringify({ scripts: { test: 'node --test tally.mjs', tally: 'node tally.mjs' } }))
    writeFileSync(join(projectRoot, 'user.txt'), 'preexisting user work\n')
    writeFileSync(join(projectRoot, 'tally.mjs'), [
      "import { appendFileSync, writeFileSync } from 'node:fs'",
      "appendFileSync(" + JSON.stringify(marker) + ", 'X')",
      ...(requestedCommand === 'npm test' ? [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "test('sum', () => assert.equal(1 + 1, 2))",
      ] : [
        "appendFileSync('starts.txt', '1')",
        "writeFileSync('counts.csv', 'qty\\n3\\n')",
      ]),
    ].join('\n'))
    let calls = 0
    const runner = {
      async *executeWithToolsStream() {
        if (++calls <= 2) {
          yield { type: 'tool_use', id: 'once-' + calls, name: 'run_command', input: { command: requestedCommand } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else {
          yield { type: 'text_delta', text: 'The command finished.' }
          yield { type: 'done', finishReason: 'stop' }
        }
      },
      async executeRaw() { return JSON.stringify({ verdict: 'pass', confidence: 1, reasons: [] }) },
      getLastInvocationMetadata: () => null,
    }
    const engine = withExecutionPolicyChoice(choice, () => new ChatEngine({
      projectRoot, task, model: 'fixture-model', providerRunner: runner as never, providerPolicy, executionPolicy: choice,
    }))
    attach(engine)
    const events = []
    for await (const event of engine.submitMessageStream(task)) events.push(event)
    const final = events.at(-1) as { outcome?: string; reason_code?: string }
    if (task.startsWith('Do not')) {
      assert.equal(existsSync(marker), false)
      assert.match((final as { answer: string }).answer, /denied|blocked/i)
      assert.notEqual(final.outcome, 'VERIFIED_COMPLETE')
      assert.notEqual(final.outcome, 'NO_CHANGE_REQUIRED')
      return
    }
    assert.equal(readFileSync(marker, 'utf8'), 'X', JSON.stringify(final))
    if (requestedCommand === 'npm test') {
      assert.equal(final.outcome, 'VERIFIED_COMPLETE', JSON.stringify(final))
      return
    }
    assert.equal(readFileSync(join(projectRoot, 'starts.txt'), 'utf8'), '1', JSON.stringify(final))
    assert.equal(engine.getParityRuntime().sessionEvents.events.filter(event =>
      event.kind === 'tool_started' && event.target_summary === requestedCommand).length, 1)
    assert.equal(readFileSync(join(projectRoot, 'counts.csv'), 'utf8'), 'qty\n3\n')
    assert.equal(readFileSync(join(projectRoot, 'user.txt'), 'utf8'), 'preexisting user work\n')
  })
}
