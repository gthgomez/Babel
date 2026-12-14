import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  isSyntheticProviderFixtureReady, prepareSyntheticProviderFixture,
  removeSyntheticProviderFixture, summarizeSyntheticProviderOutput,
} from '../testinfra/synthetic-provider-fixture.mjs'

if (!isSyntheticProviderFixtureReady()) {
  test('shared native policy controls run without ambient credentials or inference', async t => {
    const fixture = prepareSyntheticProviderFixture()
    t.after(() => removeSyntheticProviderFixture(fixture.root))
    const child = spawn(process.execPath, ['--import', new URL('../testinfra/synthetic-provider-fixture.mjs', import.meta.url).href,
      '--import', import.meta.resolve('tsx'), '--test', '--test-reporter=tap', fileURLToPath(import.meta.url)],
    { cwd: fixture.cwd, env: fixture.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', chunk => { output += String(chunk) })
    child.stderr.on('data', chunk => { output += String(chunk) })
    const code = await new Promise<number>(resolve => {
      child.once('error', () => resolve(1))
      child.once('close', value => resolve(value ?? 1))
    })
    t.diagnostic(summarizeSyntheticProviderOutput(output, code))
    assert.equal(code, 0, output)
  })
} else {
  const { resolveBridgeExecutionPolicy, nativeThreadExecutionPolicy } = await import('./nativeExecutionPolicy.js')
  const { ProtocolGateway } = await import('./protocolGateway.js')
  const { createHarnessAwareEngineFactory } = await import('./harnessEngineFactory.js')
  const { closeProtocolHostState } = await import('../protocol/client/host.js')
  const { loadSessionDescriptor } = await import('../services/threadStore/sessionDescriptor.js')
  const { chatSessionDir } = await import('../cli/runsLayout.js')
  const { loadExecutionPolicyRecord, persistRequiredExecutionPolicyRecord } = await import('../config/executionPolicySelection.js')
  const { TASK_CONTRACT_FILENAME } = await import('../agent/liveSessionBridge.js')
  type Descriptor = import('../executor/contracts.js').SessionDescriptor
  const root = process.cwd()
  const host = resolveBridgeExecutionPolicy('host_native', {})
  const docker = resolveBridgeExecutionPolicy('safe_repo', {})
  const descriptor = (id: string, profile = 'host_native'): Descriptor => ({
    schemaVersion: 1, threadId: id, projectRoot: root, mode: 'chat', provider: 'openrouter', model: 'deepseek-v4-flash-openrouter',
    policyProfile: profile, createdAt: new Date(0).toISOString(), kernelVersion: 'executor-kernel-v1',
    contractVersion: 'executor-contract-v1', task: 'Explain this project. Do not edit files.',
  })

  test('server Docker ownership is immutable and never inherits a host fallback waiver', () => {
    const owned = resolveBridgeExecutionPolicy('safe_repo', {
      BABEL_EXECUTION_PROFILE: 'host_native', BABEL_DOCKER_DISABLE: 'true', BABEL_ALLOW_HOST_FALLBACK: '1',
    })
    assert.deepEqual(owned, { profile: 'safe_repo', source: 'explicit', expectedBoundary: 'docker' })
    assert.equal(Object.isFrozen(owned), true)
    assert.throws(() => resolveBridgeExecutionPolicy('invalid', {}), /execution profile/i)
  })

  for (const policy of [host, docker]) test(`native create binds the owned ${policy.profile} policy before any engine`, async t => {
    let constructed = 0
    const gateway = new ProtocolGateway({ allowedWorkspaceRoot: root, nativeExecutionPolicy: policy,
      engineFactory: () => { constructed++; throw new Error('create must not infer') } })
    t.after(() => closeProtocolHostState(gateway.host))
    const rpc = (id: number, params: object) => gateway.dispatch(JSON.stringify({ jsonrpc: '2.0', id, method: 'thread.create', params }))
    for (const bad of ['unknown', policy.profile === 'host_native' ? 'safe_repo' : 'host_native']) {
      const rejected = await rpc(1, { project_root: root, task: 'Inspect', policy_profile: bad })
      assert.ok('error' in rejected)
      assert.match(rejected.error.message, /bridge owner selection/)
    }
    const accepted = await rpc(2, { project_root: root, task: 'Inspect' })
    assert.ok('result' in accepted)
    const id = (accepted.result as { thread_id: string }).thread_id
    assert.equal(loadSessionDescriptor(id)?.policyProfile, policy.profile)
    assert.equal(loadExecutionPolicyRecord(chatSessionDir(id))?.effectiveBoundary, policy.expectedBoundary)
    assert.equal(constructed, 0)
    const resumed = await gateway.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'thread.resume', params: { thread_id: id } }))
    assert.ok('result' in resumed)
    assert.equal((resumed.result as { policy_profile: string }).policy_profile, policy.profile)
    if (policy.profile === 'host_native') {
      rmSync(join(chatSessionDir(id), 'execution-policy.json'))
      const control = await gateway.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 4,
        method: 'control.acquire', params: { thread_id: id, force: false } }))
      assert.ok('error' in control)
      assert.match(control.error.message, /not available in this workspace/)
      const direct = await gateway.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 5,
        method: 'turn.submit', params: { thread_id: id, message: 'Inspect' } }))
      assert.ok('error' in direct)
      assert.match(direct.error.message, /no proven execution policy/)
      assert.equal(constructed, 0)
    }
    writeFileSync(join(chatSessionDir(id), 'execution-policy.json'), '{invalid')
    const invalid = await gateway.dispatch(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'thread.resume', params: { thread_id: id } }))
    assert.ok('error' in invalid)
    assert.match(invalid.error.message, /persisted execution policy/i)
  })

  test('cold policy checks preserve Docker and cannot infer Host from a legacy descriptor', () => {
    const legacy = descriptor('legacy-policy', 'safe_repo')
    assert.equal(nativeThreadExecutionPolicy(legacy, docker, true).expectedBoundary, 'docker')
    assert.throws(() => nativeThreadExecutionPolicy(descriptor('legacy-policy'), host, true), /no proven execution policy/)
    const path = chatSessionDir('saved-policy')
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'execution-policy.json'), JSON.stringify({
      version: 1, profile: 'safe_repo', source: 'explicit', effectiveBoundary: 'docker',
    }))
    assert.throws(() => nativeThreadExecutionPolicy(descriptor('saved-policy'), host, true), /saved execution boundary/)
    const saved = nativeThreadExecutionPolicy(descriptor('saved-policy', 'safe_repo'), docker, true)
    assert.equal(saved.source, 'persisted')
    assert.equal(saved.expectedBoundary, 'docker')
    rmSync(path, { recursive: true, force: true })
  })

  test('the production native factory pins its policy and restores the existing task authority', () => {
    const factory = createHarnessAwareEngineFactory({} as never, {} as never, undefined, host)
    const original = descriptor('native-policy-restore')
    assert.throws(() => factory(original), /no proven execution policy/)
    mkdirSync(chatSessionDir(original.threadId), { recursive: true })
    persistRequiredExecutionPolicyRecord(chatSessionDir(original.threadId), { ...host })
    const engine = factory(original)
    assert.equal(engine.getExecutionPolicy()?.profile, 'host_native')
    assert.equal(engine.getExecutionPolicy()?.expectedBoundary, 'host')
    const contract = engine.getTaskContract()
    assert.ok(contract)
    const path = join(chatSessionDir(original.threadId), TASK_CONTRACT_FILENAME)
    const before = readFileSync(path)
    const resumed = factory({ ...original, task: 'Replace the previous task and edit every file.' }, true)
    assert.equal(resumed.getTaskContract()?.contract_id, contract.contract_id)
    assert.equal(resumed.getTaskContract()?.user_request, original.task)
    assert.deepEqual(readFileSync(path), before)
    assert.equal(resumed.getExecutionPolicy()?.source, 'persisted')
    assert.throws(() => factory({ ...original, policyProfile: 'safe_repo' }, true), /differs from this bridge/)
  })
}
