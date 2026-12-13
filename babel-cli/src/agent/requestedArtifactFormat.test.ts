import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { ChatEngine } from './chatEngine.js'
import type { ResolvedModelPolicy } from '../modelPolicy.js'
import { withExecutionPolicyChoice } from '../config/executionPolicySelection.js'
import { attachSessionAdmissionStore } from '../interactive/execution/chatTransport.js'
import { chatSessionDir } from '../cli/runsLayout.js'
import { loadEffectLedger, type EffectLedgerRecord } from '../executor/effectLedger.js'
import { currentForegroundEffects } from './foregroundEffectReceipt.js'
import { createSessionEventLog, parseSessionEventLog, recordToolProposed, recordToolStarted, recordToolTerminal, recordUserSubmitted, serializeSessionEventLog } from './sessionEvents.js'
import { resolveLiveSessionAuthority } from './liveSessionBridge.js'
import { requestedForegroundEffect } from './requestedLocalExecution.js'
import { captureWorkspaceRevisionIdentity } from './capabilityBroker.js'
import { foregroundFileIdentity } from '../sandboxForegroundFile.js'
import { sha256Canonical } from '../acceptance/canonical.js'

const policy: ResolvedModelPolicy = {
  policyPath: 'fixture', family: 'fixture', selectedTier: 'cheap', resolvedBackendKey: 'fixture',
  provider: 'opencode-go', providerModelId: 'fixture-model', expensive: false, enabled: true,
  experimental: true, blockedWithoutExplicitOptIn: false, approximateInputTokens: 0,
  approximateOutputTokens: 0, warnings: [], waterfall: [], stagePolicies: [],
  contextWindow: 128000, contextLimit: 128000, maxOutputTokens: 1024, nativeToolUse: true,
}

for (const scenario of [
  { name: 'valid named JSON', output: 'result.json', bytes: '{"label":"café","rows":[1,null,true]}\n', named: true, verified: true },
  { name: 'malformed named JSON', output: 'result.json', bytes: '<invalid JSON>', named: true, verified: false },
  { name: 'empty named JSON', output: 'result.JSON', bytes: '', named: true, verified: false },
  { name: 'literal command without an artifact-format requirement', output: 'result.json', bytes: '<invalid JSON>', named: false, verified: true },
  { name: 'named text artifact', output: 'result.txt', bytes: '<opaque text>\n', named: true, verified: true },
]) test(`foreground proof distinguishes ${scenario.name}`, { timeout: 30000 }, async t => {
  const fixture = mkdtempSync(join(tmpdir(), 'babel-artifact-format-'))
  const root = join(fixture, 'project')
  mkdirSync(root)
  const keys = ['BABEL_RUNS_DIR', 'BABEL_EXECUTION_PROFILE', 'BABEL_BENCHMARK_MODE',
    'BABEL_BENCHMARK_AUTO_APPROVE', 'BABEL_DRY_RUN', 'BABEL_DRY_RUN_SOURCE',
    'BABEL_AUTONOMY_LEASE', 'BABEL_CHAT_MAX_COST', 'BABEL_TOOL_PROFILE', 'BABEL_DIFF_CRITIC'] as const
  const previous = keys.map(key => [key, process.env[key]] as const)
  let engine: ChatEngine | undefined
  t.after(() => {
    engine?.closeAdmissionStore()
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(fixture, { recursive: true, force: true })
  })
  Object.assign(process.env, {
    BABEL_RUNS_DIR: join(fixture, 'runs'), BABEL_EXECUTION_PROFILE: 'host_native',
    BABEL_BENCHMARK_MODE: '1', BABEL_BENCHMARK_AUTO_APPROVE: '1', BABEL_DRY_RUN: 'false',
    BABEL_DRY_RUN_SOURCE: 'session', BABEL_CHAT_MAX_COST: 'unlimited', BABEL_TOOL_PROFILE: 'native',
    BABEL_DIFF_CRITIC: '0', BABEL_AUTONOMY_LEASE: JSON.stringify({ version: 2, leaseId: 'format-fixture',
      scope: { repository: 'fixture', objective: 'check named artifact format' },
      allowedCapabilities: ['run_arbitrary_code', 'run_local_command', 'edit_task_files', 'inspect_repository'] }),
  })
  writeFileSync(join(root, 'input.txt'), 'fixture input\n')
  writeFileSync(join(root, 'emit.mjs'), `import {writeFileSync} from 'node:fs'; writeFileSync(process.argv[3], ${JSON.stringify(scenario.bytes)});\n`)
  const command = `node emit.mjs input.txt ${scenario.output}`
  const task = scenario.named ? `Run emit.mjs to create ${scenario.output} from input.txt.` : `Run \`${command}\`.`
  let calls = 0
  const runner = {
    async *executeWithToolsStream() {
      if (++calls === 1) {
        yield { type: 'tool_use', id: 'format-call', name: 'run_command', input: { command } }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        yield { type: 'text_delta', text: 'The command exited successfully.' }
        yield { type: 'done', finishReason: 'stop' }
      }
    },
    async executeRaw() { return JSON.stringify({ verdict: 'pass', confidence: 1, reasons: [] }) },
    getLastInvocationMetadata() { return null },
  }
  const choice = { profile: 'host_native', source: 'persisted', expectedBoundary: 'host' } as const
  engine = withExecutionPolicyChoice(choice, () => new ChatEngine({ task, projectRoot: root,
    model: 'fixture-model', providerRunner: runner as never, providerPolicy: policy,
    executionPolicy: choice, maxTurns: 4 }))
  attachSessionAdmissionStore(engine)
  const events = []
  for await (const event of engine.submitMessageStream(task)) events.push(event)
  assert.equal(readFileSync(join(root, scenario.output), 'utf8'), scenario.bytes)
  const log = engine.getParityRuntime().sessionEvents
  const completed = log.events.filter(event => event.kind === 'tool_completed' && event.tool_name === 'run_command')
  assert.equal(completed.length, 1, 'the actual foreground process is executed once')
  assert.equal(completed[0]?.kind === 'tool_completed' && completed[0].exit_code, 0, 'format rejection must not rewrite a successful process exit')
  const terminal = events.at(-1)
  assert.equal(terminal?.type === 'done' && terminal.outcome === 'VERIFIED_COMPLETE', scenario.verified,
    JSON.stringify(terminal))
  const restored = parseSessionEventLog(serializeSessionEventLog(log), log.session_id)
  const effects = currentForegroundEffects(root, engine.getTaskContract()!, restored,
    loadEffectLedger(chatSessionDir(engine.getEngineRunId())))
  assert.equal(effects.length, scenario.verified ? 1 : 0, 'cold replay applies the same artifact requirement')
})

test('cold replay rechecks JSON and leaves workbook format unproven', t => {
  const fixture = mkdtempSync(join(tmpdir(), 'babel-artifact-replay-'))
  t.after(() => rmSync(fixture, { recursive: true, force: true }))
  for (const [index, {file, bytes, expected}] of [
    {file:'result.json',bytes:'{"count":1}',expected:1},
    {file:'result.json',bytes:'<invalid JSON>',expected:0},
    {file:'result.xlsx',bytes:'<not a workbook>',expected:0},
  ].entries()) {
    const root = join(fixture, String(index))
    mkdirSync(root)
    const task = `Run npm run daily once to create ${file}.`
    const { taskContract: contract } = resolveLiveSessionAuthority({ mode: 'chat', projectRoot: root, task })
    const effect = requestedForegroundEffect(contract, { type: 'run_command', command: 'npm run daily' }, root)
    assert.ok(effect)
    const before = captureWorkspaceRevisionIdentity(root).compositeTreeHash
    writeFileSync(join(root, file), bytes)
    const after = captureWorkspaceRevisionIdentity(root).compositeTreeHash
    const stat = statSync(join(root, file), { bigint: true })
    const command_digest = sha256Canonical(effect.argv)
    const tool = { turn_id: 'turn', tool_call_id: 'call', tool_name: 'run_command',
      command_digest, foreground_criterion_id: effect.criterionId }
    const log = createSessionEventLog('fixture')
    recordUserSubmitted(log, { task, turn_id: tool.turn_id, attempt_id: 'attempt', task_id: contract.task_id,
      contract_id: contract.contract_id, contract_hash: contract.contract_hash })
    recordToolProposed(log, tool)
    recordToolStarted(log, tool)
    const intent: EffectLedgerRecord = { schemaVersion: 1, operationId: 'operation', sessionId: log.session_id,
      turnId: tool.turn_id, toolCallId: tool.tool_call_id, mutationBatchId: 'batch',
      effectClass: 'non_idempotent_local_effect', toolName: tool.tool_name, targetPaths: [],
      preImageHashes: { workspace: before }, status: 'intent', createdAt: 'fixture', updatedAt: 'fixture' }
    const ledger: EffectLedgerRecord[] = [intent, { ...intent, status: 'completed', postImageHashes: { workspace: after } }]
    recordToolTerminal(log, { ...tool, exit_code: 0, foreground_effect: {
      contract_hash: contract.contract_hash, task_id: contract.task_id, criterion_id: effect.criterionId,
      command_digest, argv: effect.argv, cwd: '.', operation_id: intent.mutationBatchId,
      policy_decision_id: 'allow', input_hashes: {}, pre_revision: before, post_revision: after,
      stdout_digest: createHash('sha256').digest('hex'), output: { path: file, before: null,
        after: createHash('sha256').update(bytes).digest('hex'), identity: foregroundFileIdentity(stat.dev, stat.ino) },
    } })
    const restored = parseSessionEventLog(serializeSessionEventLog(log), log.session_id)
    assert.equal(currentForegroundEffects(root, contract, restored, ledger).length, expected,
      'legacy digests and process success cannot certify an invalid or unverified structured artifact')
  }
})
