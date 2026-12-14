import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { sha256Canonical } from '../acceptance/canonical.js'
import { ChatEngineP11Authority, type ChatEngineP11Host } from './chatEngineP11Authority.js'
import { ChatEngine } from './chatEngine.js'
import { checkpointParityEventLogStrictSync, createParityRuntime, parityOnUserTurn } from './chatEngineParityBridge.js'
import { commitCompaction } from './compactionCommit.js'
import { LIVE_SESSION_SNAPSHOT_FILENAME, loadLiveSessionSnapshot, persistLiveSessionSnapshot, resolveLiveSessionAuthority } from './liveSessionBridge.js'
import { createWorkingState } from './codingLoop/workingState.js'
import { RevisionManager } from '../evidence/revisionBoundReceipt.js'
import { resolveObservation } from '../evidence/observationStore.js'
import { openAdmissionStore } from '../runtime/admission.js'
import { chatSessionDir } from '../cli/runsLayout.js'
import { validateContextCheckpoint } from '../runtime/contextCheckpoints.js'
import type { ProviderMessage, ToolStreamEvent } from '../runners/base.js'
import { recordToolProposed, recordToolStarted } from './sessionEvents.js'

const route = { compiled_request_identity: 'fixture-request', tool_profile: 'native-tools', model_route: 'fixture:model' }

function git(root: string, args: string[]): void {
  execFileSync('git', args, { cwd: root, stdio: 'ignore', windowsHide: true })
}

function fixture(t: TestContext, committed = true, runInside = false) {
  const root = mkdtempSync(join(tmpdir(), 'babel-p11-capture-truth-'))
  const projectRoot = join(root, 'project')
  const runDir = join(runInside ? projectRoot : root, 'run')
  mkdirSync(projectRoot)
  mkdirSync(runDir)
  writeFileSync(join(projectRoot, 'source.ts'), 'export const value = 1\n')
  git(projectRoot, ['init', '-q'])
  git(projectRoot, ['add', 'source.ts'])
  if (committed) git(projectRoot, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture'])
  const opened = openAdmissionStore({ authorizedRoot: root, runDir })
  assert.equal(opened.ok, true)
  if (!opened.ok) throw new Error('fixture admission store unavailable')
  t.after(() => { opened.store.close(); rmSync(root, { recursive: true, force: true }) })
  const parity = createParityRuntime('capture-truth-fixture')
  parity.admissionStore = opened.store
  parity.liveAuthority = resolveLiveSessionAuthority({ mode: 'chat', projectRoot, task: 'Inspect the fixture source.' })
  parityOnUserTurn(parity, {
    task: 'Inspect the fixture source.', model: 'fixture-model', provider: 'fixture', projectRoot, policyPreset: 'workspace_write',
  })
  const toolCallLog: Array<ChatEngineP11Host['toolCallLog'][number]> = []
  const host = {
    _cancelled: false, _turnIndex: 0, activeAdmissionClaim: null,
    activeSubmissionGeneration: 1, admissionEpoch: 'fixture-epoch', admissionLease: null,
    engineRunDir: runDir, engineRunId: 'capture-truth-fixture', executionProfile: 'safe_repo',
    lastVerifierReceipt: null, options: { projectRoot, task: 'Inspect the fixture source.' },
    p11InstallBlock: null, p11ObservationCaptureIssues: [], p11ObservationRefs: [], parity,
    taskAllowance: { taskOwnerId: 'fixture-task', grant: { turnCap: 10 }, consumed: { turns: 0 } },
    taskClass: 'Chat', toolCallLog, workingState: createWorkingState('Inspect the fixture source.'),
    isSubmissionCurrent: (generation: number) => generation === 1,
    shouldUseTextTools: () => false,
    buildP11Sources: (override: Parameters<ChatEngineP11Host['buildP11Sources']>[0]) => authority.buildP11Sources(override),
  } as unknown as ChatEngineP11Host
  const authority = new ChatEngineP11Authority(host)
  assert.ok(authority.admitCurrentSubmission(1, 'Inspect the fixture source.'))
  return { projectRoot, authority, host, parity, toolCallLog }
}

function observe(authority: ChatEngineP11Authority): void {
  authority.captureP11Observation(
    { type: 'read_file', path: 'source.ts' },
    { index: 0, observation: 'Fixture source inspection completed.' },
    { index: 0, idempotencyKey: 'fixture-read', ownerGeneration: 1 },
  )
}

for (const scenario of ['matched denial', 'text marker', 'wrong call', 'missing proposal', 'started'] as const)
test('denial context capture requires a matching host-owned nonstarted invocation: ' + scenario, t => {
  const { authority, host, parity, toolCallLog } = fixture(t)
  const operation = { turn_id: parity.turnId!, tool_call_id: 'denied-write', tool_name: 'write_file',
    idempotency_key: 'denied-write', effect_class: 'reconcilable_mutation' as const }
  if (scenario !== 'missing proposal') recordToolProposed(parity.sessionEvents, operation)
  if (scenario === 'started') recordToolStarted(parity.sessionEvents, operation)
  toolCallLog.push({ index: 0, tool: 'write_file', exit_code: 1,
    toolCallId: scenario === 'wrong call' ? 'another-write' : operation.tool_call_id,
    ...(scenario === 'text marker' ? {} : { preDispatchNoEffect: true as const }) })
  authority.captureP11Observation({ type: 'write_file', path: 'source.ts', content: 'wrong' },
    { index: 0, observation: 'Host denied write. preDispatchNoEffect: true' },
    { index: 0, idempotencyKey: operation.tool_call_id, ownerGeneration: 1 })
  assert.equal(host.p11ObservationRefs.length, scenario === 'matched denial' ? 0 : 1)
})

test('successful admitted source reads may quote credential-denial diagnostics', async t => {
  const { authority, host, parity, toolCallLog } = fixture(t)
  toolCallLog.push({ tool: 'read_file', index: 0, exit_code: 0 })
  authority.captureP11Observation(
    { type: 'read_file', path: 'source.ts' },
    { index: 0, observation: '// credential store: [AUTONOMY_DENIED:CLASS_D]', admittedProjectRead: true },
    { index: 0, idempotencyKey: 'source-diagnostic', ownerGeneration: 1 },
  )
  assert.equal(host.p11ObservationRefs.length, 1)
  assert.deepEqual(host.p11ObservationCaptureIssues, [])
  assert.equal(await authority.installP11ContextCheckpoint(route), true)
  assert.ok(parity.contextCheckpoint)
})

test('a prior successful read cannot approve a later credential denial', t => {
  const { authority, host, toolCallLog } = fixture(t)
  toolCallLog.push({ tool: 'read_file', index: 0, exit_code: 0 })
  authority.captureP11Observation(
    { type: 'read_file', path: '.env' },
    { index: 0, observation: '[AUTONOMY_DENIED:CLASS_D] credential store' },
    { index: 0, idempotencyKey: 'denied-read', ownerGeneration: 1 },
  )
  assert.equal(host.p11ObservationRefs.length, 0)
  assert.equal(host.p11ObservationCaptureIssues.length, 1)
})

test('read provenance cannot cross tool, invocation index, failure, or owner boundaries', t => {
  const { authority, host, toolCallLog } = fixture(t)
  toolCallLog.push({ tool: 'read_file', index: 0, exit_code: 1 })
  const observation = '[AUTONOMY_DENIED:CLASS_D] credential store'
  authority.captureP11Observation({ type: 'read_file', path: 'source.ts' },
    { index: 0, observation, admittedProjectRead: true },
    { index: 0, idempotencyKey: 'failed-read', ownerGeneration: 1 })
  authority.captureP11Observation({ type: 'read_file', path: 'source.ts' },
    { index: 1, observation, admittedProjectRead: true },
    { index: 2, idempotencyKey: 'wrong-index', ownerGeneration: 1 })
  authority.captureP11Observation({ type: 'run_command', command: 'fixture' },
    { index: 3, observation, admittedProjectRead: true },
    { index: 3, idempotencyKey: 'wrong-tool', ownerGeneration: 1 })
  assert.equal(host.p11ObservationCaptureIssues.length, 3)
  authority.captureP11Observation({ type: 'read_file', path: 'source.ts' },
    { index: 0, observation, admittedProjectRead: true },
    { index: 0, idempotencyKey: 'stale-owner', ownerGeneration: 0 })
  assert.equal(host.p11ObservationCaptureIssues.length, 3)
  assert.equal(host.p11ObservationRefs.length, 0)
})

test('physical recovery proof stays separate from a conversation checkpoint', async t => {
  const { projectRoot, authority, host, parity } = fixture(t)
  const physical = RevisionManager.computeRevisionSync(projectRoot, [], { scope_kind: 'repository', git_binding: 'optional' })
  assert.ok(physical.gitCommitHash)
  const sources = authority.buildP11Sources(route)
  assert.ok(sources)
  assert.equal(sources.workspace, null, 'conversation preparation does not claim repository coverage')
  assert.ok(authority.currentRecoveryBinding())
  observe(authority)
  assert.equal(host.p11ObservationRefs.length, 1)
  assert.equal(host.p11ObservationRefs[0]!.snapshot_ref, undefined)
  assert.equal(host.p11ObservationRefs[0]!.coverage_ref, undefined)
  assert.equal(await authority.installP11ContextCheckpoint(route), true, host.p11InstallBlock?.code)
  assert.ok(parity.contextCheckpoint)
  assert.equal(parity.contextCheckpoint.schema_version, 2)
  assert.equal(parity.contextCheckpoint.population.workspace_revision_current, false)
  const owner = authority.currentP11Owner()
  assert.ok(owner)
  assert.equal(validateContextCheckpoint(parity.contextCheckpoint, {
    expectedThreadId: parity.eventLog.thread_id, currentOwner: owner, requireInstalledLineage: true,
    authorizedObservationIds: [...parity.authorizedObservationIds!],
    lineageEvidence: { threadEvents: parity.eventLog.events, sessionEvents: parity.sessionEvents.events },
  }).status, 'valid')
})

test('cold hydration blocks an empty checkpoint whose contract is absent from authority history', async t => {
  const { projectRoot, authority, host, parity } = fixture(t)
  assert.equal(await authority.installP11ContextCheckpoint(route), true, host.p11InstallBlock?.code)
  const previous = parity.contextCheckpoint
  assert.ok(previous)
  assert.deepEqual(previous.observation_manifest, [])
  assert.equal(authority.hydrateInstalledContextAuthority().applied, true)

  // An unrelated replacement without an admitted predecessor is not proof
  // that the retained checkpoint was legitimately superseded.
  parity.liveAuthority = resolveLiveSessionAuthority({
    mode: 'chat', projectRoot, task: 'Explain a different objective.',
  })
  assert.notEqual(parity.liveAuthority.taskContract.contract_hash, previous.taskContractReference)
  delete parity.contextCheckpoint
  const receipt = checkpointParityEventLogStrictSync(parity, host.engineRunDir)
  assert.equal(receipt.status, 'committed', receipt.error)
  const restored = authority.hydrateInstalledContextAuthority()
  assert.equal(restored.applied, false)
  assert.equal(parity.contextCheckpoint, undefined)
  assert.deepEqual([...parity.authorizedObservationIds ?? []], [])
  assert.deepEqual(host.p11ObservationCaptureIssues, ['installed_context_checkpoint_contract_unknown'])
})

test('cold hydration rebuilds after durable owner handoff without promoting the old checkpoint', async t => {
  const { authority, host, parity } = fixture(t)
  assert.equal(await authority.installP11ContextCheckpoint(route), true, host.p11InstallBlock?.code)
  const installed = parity.contextCheckpoint
  assert.ok(installed)
  const takeover = authority.admitCurrentSubmission(2, 'Inspect the fixture source.')
  assert.ok(takeover)
  assert.equal(takeover.generation, installed.owner.generation + 1)

  const restored = authority.hydrateInstalledContextAuthority()
  assert.equal(restored.applied, false)
  assert.ok(restored.issues.includes('stale_owner'))
  assert.equal(parity.contextCheckpoint, undefined)
  assert.deepEqual(host.p11ObservationCaptureIssues, [])
})

test('recovery binding changes with validated Docker execution arguments and fails closed on invalid arguments', t => {
  const { authority } = fixture(t)
  const previous = process.env['BABEL_BENCHMARK_DOCKER_EXTRA_ARGS']
  try {
    process.env['BABEL_BENCHMARK_DOCKER_EXTRA_ARGS'] = '--user 1000:1000'
    const userBound = authority.currentRecoveryBinding()
    assert.ok(userBound)

    process.env['BABEL_BENCHMARK_DOCKER_EXTRA_ARGS'] = '--read-only'
    const readOnlyBound = authority.currentRecoveryBinding()
    assert.ok(readOnlyBound)
    assert.notEqual(readOnlyBound.executionContextHash, userBound.executionContextHash,
      'a different validated runner configuration must not reuse recovery evidence')

    process.env['BABEL_BENCHMARK_DOCKER_EXTRA_ARGS'] = '--privileged'
    assert.equal(authority.currentRecoveryBinding(), null,
      'unsafe runner arguments cannot mint a recovery binding')
  } finally {
    if (previous === undefined) delete process.env['BABEL_BENCHMARK_DOCKER_EXTRA_ARGS']
    else process.env['BABEL_BENCHMARK_DOCKER_EXTRA_ARGS'] = previous
  }
})

test('recovery binding changes when effective dry-run or runtime mode changes', t => {
  const { authority } = fixture(t)
  const keys = ['BABEL_DRY_RUN', 'BABEL_DRY_RUN_SOURCE', 'BABEL_LIVE', 'BABEL_RUNTIME_MODE', 'BABEL_SHADOW_ROOT']
  const previous = keys.map(key => process.env[key])
  try {
    delete process.env['BABEL_SHADOW_ROOT']
    delete process.env['BABEL_LIVE']
    process.env['BABEL_DRY_RUN'] = 'false'
    process.env['BABEL_DRY_RUN_SOURCE'] = 'session'
    process.env['BABEL_RUNTIME_MODE'] = 'act'
    const liveAct = authority.currentRecoveryBinding()
    assert.ok(liveAct)

    process.env['BABEL_DRY_RUN'] = 'true'
    const dryRunAct = authority.currentRecoveryBinding()
    assert.ok(dryRunAct)
    assert.notEqual(dryRunAct.executionContextHash, liveAct.executionContextHash,
      'a dry-run toggle cannot reuse recovery evidence from an executing candidate')

    process.env['BABEL_DRY_RUN'] = 'false'
    process.env['BABEL_RUNTIME_MODE'] = 'plan'
    const livePlan = authority.currentRecoveryBinding()
    assert.ok(livePlan)
    assert.notEqual(livePlan.executionContextHash, liveAct.executionContextHash,
      'Plan Mode and Act Mode cannot share recovery evidence')

    process.env['BABEL_SHADOW_ROOT'] = join(tmpdir(), 'unsupported-shadow-root')
    assert.equal(authority.currentRecoveryBinding(), null,
      'shadow candidates cannot receive a recovery binding')
  } finally {
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key]
      else process.env[key] = previous[index]
    })
  }
})

for (const failure of ['oversized input', 'credential metadata', 'unreadable input'] as const) {
  test(`${failure}: conversation continues while physical recovery proof stays unavailable`, async t => {
    const { projectRoot, authority, host, parity } = fixture(t)
    assert.equal(await authority.installP11ContextCheckpoint(route), true)
    const previous = parity.contextCheckpoint
    assert.ok(previous)
    const checkpointPath = join(host.engineRunDir, 'context-checkpoint.json')
    const persistedHash = createHash('sha256').update(readFileSync(checkpointPath)).digest('hex')
    if (failure === 'oversized input') {
      const target = join(projectRoot, 'large.bin')
      writeFileSync(target, '')
      truncateSync(target, 1_000_001)
    } else if (failure === 'credential metadata') {
      // Presence alone must reject capture; no credential content is created or read.
      writeFileSync(join(projectRoot, '.env'), '')
    } else {
      const denied = fs.realpathSync.native(join(projectRoot, 'source.ts'))
      const access = fs.accessSync
      const mocked = t.mock.method(fs, 'accessSync', (path: fs.PathLike, mode?: number) => {
        if (fs.realpathSync.native(String(path)) === denied) {
          throw Object.assign(new Error('fixture denied input access'), { code: 'EACCES' })
        }
        access(path, mode)
      })
      syncBuiltinESMExports()
      t.after(() => { mocked.mock.restore(); syncBuiltinESMExports() })
    }
    assert.equal(RevisionManager.computeRevisionSync(projectRoot, [], { scope_kind: 'repository', git_binding: 'optional' }).gitCommitHash, null)
    const sources = authority.buildP11Sources(route)
    assert.ok(sources)
    assert.equal(sources.workspace, null, 'failed capture must not be labelled complete/current')
    assert.equal(authority.currentRecoveryBinding() === null, true, 'failed capture must not grant a recovery binding')
    observe(authority)
    assert.equal(host.p11ObservationRefs.length, 1)
    assert.equal(host.p11ObservationRefs[0]!.snapshot_ref, undefined, 'unavailable capture cannot supply a snapshot ref')
    assert.equal(host.p11ObservationRefs[0]!.coverage_ref, undefined, 'unavailable capture cannot supply a coverage ref')
    assert.equal(authority.prepareP11ContextCheckpointCandidate(route)?.status, 'prepared')
    assert.equal(await authority.installP11ContextCheckpoint(route), true)
    assert.equal(host.p11InstallBlock, null)
    assert.notEqual(parity.contextCheckpoint, previous)
    assert.equal(parity.contextCheckpoint?.schema_version, 2)
    assert.equal(parity.contextCheckpoint?.workspace, null)
    assert.equal(parity.contextCheckpoint?.population.workspace_revision_current, false)
    assert.deepEqual(parity.contextCheckpoint?.budget, previous.budget, 'conversation continuation cannot renew the allowance')
    assert.notEqual(createHash('sha256').update(readFileSync(checkpointPath)).digest('hex'), persistedHash, 'the updated observation manifest is durable')
  })
}

test('unborn Git HEAD supports conversation without complete workspace authority', async t => {
  const { authority, host, parity } = fixture(t, false)
  assert.equal(authority.buildP11Sources(route)?.workspace, null)
  assert.ok(authority.currentRecoveryBinding(), 'a physically captured unborn Git worktree can bind recovery evidence')
  assert.equal(await authority.installP11ContextCheckpoint(route), true)
  assert.equal(host.p11InstallBlock, null)
  assert.equal(parity.contextCheckpoint?.population.workspace_revision_current, false)
})

test('non-Git workspace supports conversation without complete workspace authority', async t => {
  const { projectRoot, authority, host, parity } = fixture(t)
  rmSync(join(projectRoot, '.git'), { recursive: true, force: true })
  assert.equal(authority.buildP11Sources(route)?.workspace, null)
  const binding = authority.currentRecoveryBinding()
  assert.ok(binding, 'the selected folder has a bounded physical revision independent of conversation authority')
  assert.deepEqual(authority.currentRecoveryBinding(), binding)
  assert.equal(await authority.installP11ContextCheckpoint(route), true)
  assert.equal(host.p11InstallBlock, null)
  assert.equal(parity.contextCheckpoint?.population.workspace_revision_current, false)
})

// Conversation ownership is independent of repository-evidence capture.
test('conversation guard permits umbrella and nested contexts without certifying physical revisions', t => {
  const { projectRoot, authority, host } = fixture(t)
  const nested = join(projectRoot, 'products', 'current-app')
  mkdirSync(nested, { recursive: true })
  writeFileSync(join(nested, 'ui.ts'), 'export const ui = 1\n')
  git(nested, ['init', '-q'])
  git(nested, ['add', 'ui.ts'])
  git(nested, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'nested'])
  const large = join(projectRoot, 'unrelated.apk')
  writeFileSync(large, '')
  truncateSync(large, 1_000_001)
  assert.equal(authority.prepareCompactionGuard()(), true)
  host.options.projectRoot = nested
  const validate = authority.prepareCompactionGuard()
  assert.equal(validate(), true)
  writeFileSync(join(nested, 'ui.ts'), 'export const ui = 2\n')
  assert.equal(validate(), true, 'physical changes do not rewrite the conversation or create verification proof')
  assert.equal(authority.buildP11Sources(route)?.workspace, null)
})

test('conversation compaction guard rejects a superseded owner', t => {
  const { authority, host } = fixture(t)
  const validate = authority.prepareCompactionGuard()
  assert.equal(validate(), true)
  host.activeAdmissionClaim!.settled = true
  assert.equal(validate(), false)
})

test('conversation compaction guard rejects unresolved observation recovery', t => {
  const { authority, host } = fixture(t)
  host.p11ObservationCaptureIssues = ['An authorized observation payload could not be recovered']
  assert.throws(() => authority.prepareCompactionGuard(), /observation recovery/i)
})

test('runtime evidence changes physical capture without blocking conversation ownership', async t => {
  const { authority, host, projectRoot, parity } = fixture(t, true, true)
  const before = RevisionManager.computeRevisionSync(projectRoot, [], { scope_kind: 'repository' })
  writeFileSync(join(host.engineRunDir, 'usage.json'), '{"reportedCost":0.001}')
  const after = RevisionManager.computeRevisionSync(projectRoot, [], { scope_kind: 'repository' })
  assert.notEqual(before.compositeTreeHash, after.compositeTreeHash, 'runtime evidence changes the selected physical revision')
  assert.equal(authority.prepareCompactionGuard()(), true)
  assert.equal(await authority.installP11ContextCheckpoint(route), true)
  assert.equal(parity.contextCheckpoint?.workspace, null)
  assert.equal(parity.contextCheckpoint?.population.workspace_revision_current, false)
})

test('a command with unknown physical settlement remains indeterminate in the durable admission store', t => {
  const { authority, host, parity } = fixture(t)
  const claim = host.activeAdmissionClaim!
  ;(host as unknown as { physicalSettlementUnknown: boolean }).physicalSettlementUnknown = true
  authority.settleClaimOnExit(claim)
  const admission = parity.admissionStore!.readAdmission(claim.threadId, claim.commandId)
  assert.equal(admission?.state, 'indeterminate')
})

async function checkColdContinuation(
  t: TestContext,
  scenario: 'intact' | 'corrupt' | 'corrupt-exhausted' | 'malformed-checkpoint' | 'incompatible-checkpoint' |
    'checkpoint-manifest-mismatch' | 'checkpoint-lineage-mismatch' | 'replaced-objective' | 'compacted' | 'missing-membership' |
    'invalid-membership' | 'revoked-before-restore' | 'revoked-with-deleted-ref' | 'revoked-after-restore',
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'babel-p11-cold-observation-'))
  const projectRoot = join(root, 'workspace')
  mkdirSync(projectRoot)
  const text = 'The fixture contains 17 widgets.\n'
  writeFileSync(join(projectRoot, 'source.txt'), text)
  const previousRuns = process.env['BABEL_RUNS_DIR']
  const runsDir = join(root, 'runs')
  mkdirSync(runsDir)
  const opened = openAdmissionStore({ authorizedRoot: root, runDir: runsDir })
  process.env['BABEL_RUNS_DIR'] = runsDir
  t.after(() => {
    if (opened.ok) opened.store.close()
    if (previousRuns === undefined) delete process.env['BABEL_RUNS_DIR']
    else process.env['BABEL_RUNS_DIR'] = previousRuns
    rmSync(root, { recursive: true, force: true })
  })
  assert.ok(opened.ok)
  const task = 'Inspect source.txt and report the widget count without changing the file.'
  const options = { projectRoot, task, model: 'deepseek-v4-flash',
    maxTurns: scenario === 'corrupt-exhausted' ? 1 : 4, admissionStore: opened.store }
  const runId = 'cold-tail-observation'
  const original = new ChatEngine({ ...options, runId })
  let continuedCalls = 0
  let continuedMessages: readonly ProviderMessage[] = []
  let initialCalls = 0
  const runner = {
    async *executeWithToolsStream(): AsyncGenerator<ToolStreamEvent> {
      if (initialCalls++ > 0) {
        yield { type: 'text_delta', text: 'The fixture contains 17 widgets.' }
        yield { type: 'done', finishReason: 'stop' }
        return
      }
      yield { type: 'tool_use', id: 'inspect-source', name: 'read_range',
        input: { file_path: 'source.txt', start_line: 1, end_line: 1 } }
      yield { type: 'done', finishReason: 'tool_calls' }
    },
    execute: async () => ({ type: 'completion', answer: 'The fixture contains 17 widgets.' }),
    executeRaw: async () => 'The fixture contains 17 widgets.',
    getLastInvocationMetadata: () => null,
  }
  Object.assign(original, { deliberationRunner: runner, synthesisRunner: runner, shouldUseNativeTools: () => true })
  for await (const event of original.submitMessageStream(task, 'explain')) {
    if (scenario !== 'replaced-objective' && event.type === 'tool_complete' &&
        event.toolCallId === 'inspect-source') original.cancel()
  }

  const sessionDir = chatSessionDir(runId)
  const membership = loadLiveSessionSnapshot(sessionDir)?.authorized_observation_ids
  assert.ok(membership)
  assert.equal(membership.length, 1)
  const persisted = JSON.parse(readFileSync(join(sessionDir, 'context-checkpoint.json'), 'utf8'))
  assert.equal(persisted.observation_manifest.length, scenario === 'replaced-objective' ? 1 : 0)
  assert.ok(original.getParityRuntime().sessionEvents.events.some(event =>
    event.kind === 'tool_completed' && event.tool_call_id === 'inspect-source'))
  const originalTask = original.getParityRuntime().liveAuthority?.taskContract.task_id
  assert.ok(originalTask)

  if (scenario === 'replaced-objective') {
    original.admitUserSubmission({ userInput: 'Explain a different objective.' }, { provider: 'ollama', model: 'fixture-only' })
    const successor = original.getTaskContract()
    assert.ok(successor && successor.task_id !== originalTask)
    const resumed = await ChatEngine.restore(runId, options)
    assert.equal(resumed.getTaskContract()?.task_id, successor.task_id)
    assert.deepEqual(resumed.hydrateInstalledContextAuthority(sessionDir),
      { applied: false, issues: ['task_contract_superseded'] })
    assert.deepEqual((resumed as unknown as ChatEngineP11Host).p11ObservationCaptureIssues, [])
    return
  }

  if (scenario === 'compacted') {
    const parity = original.getParityRuntime()
    assert.ok(parity.turnId)
    const compacted = await commitCompaction({
      strategyMessages: [{ role: 'user', content: task }],
      priorConversation: [{ role: 'user', content: task }],
      strategy: 'heuristic-truncate',
      tokensBefore: 100,
      tokensAfter: 40,
      operational: { task, progressSummary: 'Inspected the native fixture' },
      threadLog: parity.eventLog,
      sessionLog: parity.sessionEvents,
      turnId: parity.turnId,
      modelId: options.model,
      persist: async () => {
        const saved = checkpointParityEventLogStrictSync(parity, sessionDir)
        assert.equal(saved.status, 'committed')
      },
    })
    assert.equal(compacted.status, 'committed')
    assert.equal(JSON.parse(readFileSync(join(sessionDir, 'context-checkpoint.json'), 'utf8')).checkpoint_digest,
      persisted.checkpoint_digest, 'simulate a stop before installing the next context checkpoint')
  }

  const snapshotPath = join(sessionDir, LIVE_SESSION_SNAPSHOT_FILENAME)
  if (scenario === 'missing-membership') rmSync(snapshotPath)
  if (scenario === 'invalid-membership') writeFileSync(snapshotPath, '{')
  if (scenario === 'revoked-before-restore' || scenario === 'revoked-with-deleted-ref') {
    const snapshot = loadLiveSessionSnapshot(sessionDir)
    assert.ok(snapshot)
    persistLiveSessionSnapshot(sessionDir, { ...snapshot, authorized_observation_ids: [] })
    if (scenario === 'revoked-with-deleted-ref') {
      const digest = membership[0]!.slice(4)
      rmSync(join(sessionDir, 'observations', 'refs', digest.slice(0, 2), `${digest}.json`))
    }
  }
  if (scenario === 'corrupt' || scenario === 'corrupt-exhausted') {
    const observationDir = join(sessionDir, 'observations')
    const ref = resolveObservation(membership[0]!, {
      principal_id: 'agent:main',
      authorized_observation_ids: membership,
    }, { storage_root: observationDir, clock: () => new Date().toISOString() })
    assert.equal(ref.status, 'resolved')
    writeFileSync(join(observationDir, ref.payloads[0]!.object_key), 'Invalid fixture bytes')
  }
  const checkpointPath = join(sessionDir, 'context-checkpoint.json')
  if (scenario === 'malformed-checkpoint') writeFileSync(checkpointPath, '{')
  if (scenario === 'incompatible-checkpoint' || scenario === 'checkpoint-manifest-mismatch' ||
      scenario === 'checkpoint-lineage-mismatch') {
    const { checkpoint_digest: _digest, ...originalCheckpoint } = persisted
    const incompatible = scenario === 'incompatible-checkpoint'
      ? { ...originalCheckpoint, schema_version: 999 }
      : scenario === 'checkpoint-manifest-mismatch'
        ? { ...originalCheckpoint, observation_manifest_digest: '0'.repeat(64) }
        : { ...originalCheckpoint, installed_lineage: { ...originalCheckpoint.installed_lineage, checkpoint_id: 'other' } }
    writeFileSync(checkpointPath, JSON.stringify({ ...incompatible, checkpoint_digest: sha256Canonical(incompatible) }))
  }
  const resumed = await ChatEngine.restore(runId, options)
  const hydrated = resumed.hydrateInstalledContextAuthority(sessionDir)
  assert.equal(hydrated.applied, false)
  if (scenario === 'intact' || scenario === 'revoked-after-restore') {
    assert.deepEqual(hydrated.issues, ['observation_manifest_incomplete'])
  }
  if (scenario === 'compacted') assert.match(hydrated.issues.join('; '), /lineage_superseded/)
  if (scenario === 'corrupt' || scenario === 'corrupt-exhausted') {
    assert.match(hydrated.issues.join('; '), /payload object (?:hash|size) mismatch/)
  }
  if (scenario === 'revoked-after-restore') {
    const snapshot = loadLiveSessionSnapshot(sessionDir)
    assert.ok(snapshot)
    persistLiveSessionSnapshot(sessionDir, { ...snapshot, authorized_observation_ids: [] })
  }
  Object.assign(resumed, {
    deliberationRunner: { ...runner, async *executeWithToolsStream(messages: ProviderMessage[]): AsyncGenerator<ToolStreamEvent> {
      continuedCalls++
      continuedMessages = messages
      yield { type: 'text_delta', text: 'The fixture contains 17 widgets.' }
      yield { type: 'done', finishReason: 'stop' }
    } },
    synthesisRunner: { ...runner,
      execute: async () => { continuedCalls++; return runner.execute() },
      executeRaw: async () => { continuedCalls++; return runner.executeRaw() },
    },
    shouldUseNativeTools: () => true,
  })
  const result = await resumed.submitMessage('  continue  ', {})
  if (scenario === 'intact' || scenario === 'compacted') {
    assert.equal(continuedCalls, 1, result.answer)
    assert.deepEqual(resumed.getParityRuntime().contextCheckpoint?.observation_manifest.map(ref => ref.observation_id), membership)
    assert.match(result.answer, /17 widgets/)
    if (scenario === 'compacted') {
      assert.ok(resumed.getParityRuntime().contextCheckpoint?.installed_lineage?.compaction_event_id)
      assert.ok(continuedMessages.some(message => message.name === 'compaction_capsule'))
    } else {
      assert.ok(continuedMessages.some(message => message.role === 'tool' &&
        message.content?.includes(text.trim())), 'the settled observation reached the resumed provider input')
    }
  } else {
    assert.equal(continuedCalls, 0)
    assert.equal(result.reason_code, 'context_preparation_failed')
    assert.equal(resumed.getParityRuntime().contextCheckpoint, undefined)
  }
  if (scenario === 'malformed-checkpoint') assert.equal(readFileSync(checkpointPath, 'utf8'), '{')
  if (scenario === 'incompatible-checkpoint') {
    assert.equal(JSON.parse(readFileSync(checkpointPath, 'utf8')).schema_version, 999)
  }
  if (scenario === 'missing-membership') assert.equal(fs.existsSync(snapshotPath), false)
  if (scenario === 'invalid-membership') assert.equal(readFileSync(snapshotPath, 'utf8'), '{')
  if (scenario.startsWith('revoked-')) {
    assert.deepEqual(loadLiveSessionSnapshot(sessionDir)?.authorized_observation_ids, [])
  }
  assert.equal(resumed.getParityRuntime().liveAuthority?.taskContract.task_id, originalTask)
  assert.equal(resumed.getParityRuntime().sessionEvents.events.filter(event =>
    event.kind === 'tool_started' && event.tool_call_id === 'inspect-source').length, 1)
  assert.equal(readFileSync(join(projectRoot, 'source.txt'), 'utf8'), text)
}

test('cold continuation recovers a settled observation from an intact payload',
  t => checkColdContinuation(t, 'intact'))
test('cold continuation blocks before dispatch if the settled observation payload is corrupt',
  t => checkColdContinuation(t, 'corrupt'))
test('cold continuation with no remaining turns does not synthesize from a corrupt observation',
  t => checkColdContinuation(t, 'corrupt-exhausted'))
test('cold continuation blocks before dispatch when the installed checkpoint is malformed',
  t => checkColdContinuation(t, 'malformed-checkpoint'))
test('cold continuation blocks before dispatch for an unsupported checkpoint schema even with a valid digest',
  t => checkColdContinuation(t, 'incompatible-checkpoint'))
test('cold continuation blocks before dispatch for an inconsistent checkpoint manifest',
  t => checkColdContinuation(t, 'checkpoint-manifest-mismatch'))
test('cold continuation blocks before dispatch for inconsistent checkpoint lineage',
  t => checkColdContinuation(t, 'checkpoint-lineage-mismatch'))
test('cold continuation recovers settled observations after compaction supersedes the checkpoint',
  t => checkColdContinuation(t, 'compacted'))
test('cold hydration leaves a checkpoint from a durably replaced objective inactive without blocking the new task',
  t => checkColdContinuation(t, 'replaced-objective'))
test('cold continuation does not rewrite missing observation membership as empty',
  t => checkColdContinuation(t, 'missing-membership'))
test('cold continuation does not rewrite corrupt observation membership as empty',
  t => checkColdContinuation(t, 'invalid-membership'))
test('retained admission does not restore membership revoked after hydration',
  t => checkColdContinuation(t, 'revoked-after-restore'))
test('cold continuation refuses replay of a settled capture revoked before hydration',
  t => checkColdContinuation(t, 'revoked-before-restore'))
test('cold continuation refuses surviving raw tool output after revocation and ref deletion',
  t => checkColdContinuation(t, 'revoked-with-deleted-ref'))
