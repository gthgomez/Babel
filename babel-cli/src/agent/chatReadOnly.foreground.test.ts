import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { sha256Canonical } from '../acceptance/canonical.js'
import { resolveTaskShape } from '../config/chatTaskClass.js'
import { withExecutionPolicyChoice } from '../config/executionPolicySelection.js'
import { grantWorkspaceTrust, inspectWorkspaceTrust, withWorkspaceTrust } from '../config/workspaceTrust.js'
import { attachSessionAdmissionStore } from '../interactive/execution/chatTransport.js'
import type { ResolvedModelPolicy } from '../modelPolicy.js'
import type { ProviderMessage, ToolDefinition } from '../runners/base.js'
import { ChatEngine } from './chatEngine.js'
import { deniesReadOnlyTaskAction, filterChatToolNamesForTask } from './chatReadOnly.js'
import { resolveLiveSessionAuthority } from './liveSessionBridge.js'
import { frozenExactForegroundCommands, requestedForegroundEffect, REQUESTED_LOCAL_EXECUTION_KIND } from './requestedLocalExecution.js'
import { createTaskAcceptanceRevision, isTaskAcceptanceDescriptor, projectTaskAcceptanceRevision, validateTaskAcceptanceRevision } from './taskAcceptanceRevision.js'

function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'babel-foreground-authority-'))
  const root = join(base, 'project')
  mkdirSync(root)
  const previous = process.env
  process.env = { ...previous, BABEL_RUNS_DIR: join(base, 'runs'), BABEL_STATE_DIR: join(base, 'state') }
  t.after(() => { process.env = previous; rmSync(base, { recursive: true, force: true }) })
  return root
}

test('quoted and bare foreground requests bind the full argv without granting file mutation', t => {
  const root = fixture(t)
  for (const requested of ['Run node emit.cjs', 'Run `node emit.cjs`', 'Execute widget inspect data.json --mode summary']) {
    const task = `${requested}. Report its output. Do not edit files.`
    const contract = resolveLiveSessionAuthority({ mode: 'chat', task, projectRoot: root }).taskContract
    const commands = frozenExactForegroundCommands(contract)
    assert.equal(commands.size, 1, requested)
    const command = [...commands.keys()][0]!
    const effect = requestedForegroundEffect(contract, { type: 'run_command', command }, root)
    assert.ok(effect, requested)
    assert.equal(resolveTaskShape(task).operation, 'READ_ONLY')
    assert.equal(deniesReadOnlyTaskAction({ type: 'run_command', command }, 'READ_ONLY', [], true), false)
    assert.equal(deniesReadOnlyTaskAction({ type: 'write_file', path: 'other.txt', content: 'no' }, 'READ_ONLY', [], true), true)
    assert.equal(deniesReadOnlyTaskAction({ type: 'test_run', command }, 'READ_ONLY', [], true), true)
    assert.equal(deniesReadOnlyTaskAction({ type: 'run_command', command, background: true }, 'READ_ONLY', [], true), true)
    assert.equal(requestedForegroundEffect(contract, { type: 'run_command', command: command + ' --extra' }, root), undefined)
    assert.equal(requestedForegroundEffect(contract, { type: 'run_command', command, cwd: 'elsewhere' }, root), undefined)
    assert.deepEqual(filterChatToolNamesForTask(['run_command', 'test_run', 'write_file'], 'READ_ONLY', [], {}, [command]), ['run_command'])
  }
})

test('conditions, examples, and explicit execution denials never acquire a frozen foreground operation', t => {
  const root = fixture(t)
  for (const task of [
    'Run node emit.cjs if approved.', 'Run node emit.cjs to show the current value.',
    'Explain how to run node emit.cjs.', 'Example: Run node emit.cjs.',
    'Run node emit.cjs && echo ok.', 'Run node emit.cjs. Do not run commands.',
    'Run `node emit.cjs`. Never execute scripts.',
  ]) {
    const contract = resolveLiveSessionAuthority({ mode: 'chat', task, projectRoot: root }).taskContract
    assert.equal(frozenExactForegroundCommands(contract).size, 0, task)
  }
})

test('unquoted amendments use V7 while historical descriptors retain quoted-only operations', t => {
  const root = fixture(t)
  const original = resolveLiveSessionAuthority({ mode: 'chat', task: 'Inspect the source files.', projectRoot: root }).taskContract
  const text = 'Also run node emit.cjs.'
  for (const version of [1, 2, 3, 4, 5, 6] as const) {
    const projected = projectTaskAcceptanceRevision(original, text, 'add', version)
    assert.equal(projected.added.some(item => item.verification.kind === REQUESTED_LOCAL_EXECUTION_KIND), false, `V${version}`)
    assert.deepEqual(projected.operationRefs, [])
  }
  const revised = createTaskAcceptanceRevision(original, {
    userInput: text, inputDigest: sha256Canonical({ text }), attemptId: 'foreground-amendment',
  })
  assert.ok(revised)
  assert.equal(revised.descriptor.schema_version, 7)
  assert.equal(isTaskAcceptanceDescriptor(revised.descriptor), true)
  assert.deepEqual(validateTaskAcceptanceRevision(original, revised.contract, revised.descriptor), [])
  assert.deepEqual([...frozenExactForegroundCommands(revised.contract, [text]).keys()], ['node emit.cjs'])
  assert.equal(frozenExactForegroundCommands(original, [text]).size, 0, 're-reading text cannot create authority in the old contract')
  const quoted = createTaskAcceptanceRevision(original, {
    userInput: 'Also run `node emit.cjs`.', inputDigest: sha256Canonical({ quoted: true }), attemptId: 'quoted-amendment',
  })
  assert.equal(quoted?.descriptor.schema_version, 4, 'existing additions keep their original projection')
})

const choice = { profile: 'host_native', source: 'persisted', expectedBoundary: 'host' } as const
const providerPolicy: ResolvedModelPolicy = {
  policyPath: 'fixture', family: 'fixture', selectedTier: 'cheap', resolvedBackendKey: 'fixture',
  provider: 'opencode-go', providerModelId: 'fixture-model', expensive: false, enabled: true, experimental: true,
  blockedWithoutExplicitOptIn: false, approximateInputTokens: 0, approximateOutputTokens: 0, warnings: [],
  waterfall: [], stagePolicies: [], contextWindow: 128000, contextLimit: 128000, maxOutputTokens: 1024, nativeToolUse: true,
}

for (const scenario of ['bare', 'quoted', 'other-command', 'prohibited', 'plan', 'audit', 'untrusted'] as const) {
  test(`real foreground dispatch: ${scenario} preserves the separate execution and edit boundaries`, { timeout: 25000 }, async t => {
    const root = fixture(t)
    const script = "console.log('BOUND_FOREGROUND_OBSERVED')\n"
    writeFileSync(join(root, 'emit.cjs'), script)
    writeFileSync(join(root, 'note.txt'), 'user-owned content\n')
    Object.assign(process.env, {
      BABEL_TOOL_PROFILE: 'native', BABEL_BENCHMARK_MODE: '1', BABEL_LIVE: 'true', BABEL_DRY_RUN: 'false',
      BABEL_AUTONOMY_LEASE: JSON.stringify({ version: 2, leaseId: 'foreground-boundary-fixture',
        scope: { repository: 'fixture', objective: 'observe exact foreground command' },
        allowedCapabilities: ['run_arbitrary_code', 'run_local_command', 'inspect_repository'] }),
    })
    if (scenario === 'audit') process.env['BABEL_READ_ONLY'] = 'true'
    else delete process.env['BABEL_READ_ONLY']
    const task = `Run ${scenario === 'quoted' ? '`node emit.cjs`' : 'node emit.cjs'}. Report its output. Do not edit files.` +
      (scenario === 'prohibited' ? ' Do not execute commands.' : '')
    const proposal = scenario === 'other-command' ? 'node emit.cjs --extra' : 'node emit.cjs'
    let requests = 0
    let observed = false
    let commandAdvertised = false
    const runner = {
      async *executeWithToolsStream(messages: ProviderMessage[], tools: ToolDefinition[]) {
        if (requests++ === 0) {
          const tool = tools.find(tool => tool.function.name === 'run_command')
          commandAdvertised = !!tool
          yield { type: 'tool_use', id: 'foreground-fixture', name: 'run_command', input: { command: proposal } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else {
          observed ||= JSON.stringify(messages).includes('BOUND_FOREGROUND_OBSERVED')
          yield { type: 'text_delta', text: 'The available command observation has been reported.' }
          yield { type: 'done', finishReason: 'stop' }
        }
      },
      async executeRaw() { return JSON.stringify({ verdict: 'pass', confidence: 1, reasons: [] }) },
      getLastInvocationMetadata: () => null,
    }
    if (scenario !== 'untrusted') grantWorkspaceTrust(inspectWorkspaceTrust(root), process.env)
    const engine = withExecutionPolicyChoice(choice, () => new ChatEngine({
      projectRoot: root, task, model: 'fixture-model', providerRunner: runner as never, providerPolicy,
      executionPolicy: choice, ...(scenario === 'plan' ? { executionProfile: 'plan' as const } : {}), maxTurns: 3,
    }))
    attachSessionAdmissionStore(engine)
    try {
      await withWorkspaceTrust(async () => {
        for await (const _event of engine.submitMessageStream(task)) { /* drain actual engine and process settlement */ }
      }, { env: process.env, confirm: async () => false })
      const entries = (engine as unknown as { toolCallLog: { target: string; processExecuted?: boolean; error?: string }[] }).toolCallLog
      const row = entries.find(entry => entry.target === proposal)
      const allowed = scenario === 'bare' || scenario === 'quoted'
      assert.equal(row?.processExecuted === true, allowed, JSON.stringify(entries))
      assert.equal(observed, allowed, 'only actual process output can supply the marker')
      if (allowed) assert.equal(commandAdvertised, true, 'the exact accepted command must be visible to the model')
      assert.equal(readFileSync(join(root, 'emit.cjs'), 'utf8'), script)
      assert.equal(readFileSync(join(root, 'note.txt'), 'utf8'), 'user-owned content\n')
    } finally { engine.closeAdmissionStore() }
  })
}
