import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { withExecutionPolicyChoice } from '../config/executionPolicySelection.js'
import { attachSessionAdmissionStore } from '../interactive/execution/chatTransport.js'
import type { ResolvedModelPolicy } from '../modelPolicy.js'
import { ChatEngine } from './chatEngine.js'

const choice = { profile: 'host_native', source: 'persisted', expectedBoundary: 'host' } as const
const providerPolicy: ResolvedModelPolicy = {
  policyPath: 'fixture', family: 'fixture', selectedTier: 'cheap', resolvedBackendKey: 'fixture',
  provider: 'opencode-go', providerModelId: 'fixture-model', expensive: false, enabled: true, experimental: true,
  blockedWithoutExplicitOptIn: false, approximateInputTokens: 0, approximateOutputTokens: 0, warnings: [],
  waterfall: [], stagePolicies: [], contextWindow: 128000, contextLimit: 128000, maxOutputTokens: 1024, nativeToolUse: true,
}

for (const restored of [false, true]) {
  test(`completed tests preserve process truth and ${restored ? 'reopen after binding recovery' : 'suppress unchanged binding retries'}`, { timeout: 30_000 }, async t => {
    const home = mkdtempSync(join(tmpdir(), 'babel-binding-diagnostic-'))
    const projectRoot = join(home, 'project')
    mkdirSync(projectRoot)
    mkdirSync(join(home, '.git'))
    writeFileSync(join(projectRoot, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }))
    writeFileSync(join(projectRoot, 'fixture.test.js'), "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('fixture', () => assert.equal(2 + 3, 5))\n")
    const prior = { ...process.env }
    Object.assign(process.env, {
      BABEL_RUNS_DIR: join(home, 'runs'), BABEL_BENCHMARK_MODE: '1', BABEL_BENCHMARK_AUTO_APPROVE: '1', BABEL_TOOL_PROFILE: 'native',
      npm_config_offline: 'true', npm_config_update_notifier: 'false', npm_config_audit: 'false',
      BABEL_AUTONOMY_LEASE: JSON.stringify({ version: 2, leaseId: 'binding-fixture',
        scope: { repository: 'fixture', objective: 'run tests' },
        allowedCapabilities: ['run_tests', 'run_arbitrary_code', 'run_local_command', 'edit_task_files', 'inspect_repository'] }),
    })
    let admitted: ChatEngine | undefined
    t.after(() => {
      admitted?.closeAdmissionStore()
      for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key]
      Object.assign(process.env, prior)
      rmSync(home, { recursive: true, force: true })
    })
    let calls = 0
    const runner = {
      async *executeWithToolsStream() {
        calls++
        if (calls === 2 && restored) rmSync(join(home, '.git'), { recursive: true })
        if (calls <= 2) {
          yield { type: 'tool_use', id: `check-${calls}`, name: 'run_command', input: { command: 'npm test' } }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else {
          yield { type: 'text_delta', text: 'The test process finished. The host determines which verification evidence is accepted.' }
          yield { type: 'done', finishReason: 'stop' }
        }
      },
      async executeRaw() { return 'No further process is needed.' },
      getLastInvocationMetadata: () => null,
    }
    const task = 'Run npm test and report its result.'
    const engine = withExecutionPolicyChoice(choice, () => new ChatEngine({
      projectRoot, task, model: 'fixture-model', providerRunner: runner as never, providerPolicy, executionPolicy: choice,
      maxTurns: 4,
    }))
    admitted = engine
    attachSessionAdmissionStore(engine)
    for await (const _event of engine.submitMessageStream(task)) { /* drain the governed path */ }
    const callsLog = (engine as unknown as { toolCallLog: Array<{ tool: string; exit_code?: number; processExecuted?: boolean; error?: string; detail?: string }> }).toolCallLog
    const checks = callsLog.filter(entry => entry.tool === 'run_command')
    const executed = checks.filter(entry => entry.processExecuted === true)
    assert.equal(executed.length, restored ? 2 : 1, JSON.stringify(checks))
    assert.equal(executed[0]?.exit_code, 0)
    assert.equal(executed[0]?.error, undefined)
    const settled = engine.getParityRuntime().sessionEvents.events.filter(event => event.kind === 'verifier_attempt' && event.authoritative)
    if (restored) {
      assert.ok(settled.length > 0)
      assert.equal(checks.some(entry => entry.error === 'env_blocked'), false)
    } else {
      assert.equal(settled.length, 0)
      const refusal = checks.find(entry => entry.error === 'env_blocked')
      assert.ok(refusal)
      assert.match(refusal.detail ?? '', /git_identity_unresolved/)
      assert.equal(refusal.processExecuted, false)
    }
  })
}
