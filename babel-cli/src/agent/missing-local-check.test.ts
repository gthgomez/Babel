import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { withExecutionPolicyChoice } from '../config/executionPolicySelection.js'
import { attachSessionAdmissionStore } from '../interactive/execution/chatTransport.js'
import type { ResolvedModelPolicy } from '../modelPolicy.js'
import { hasHostCheckToolchain } from '../sandboxHostCheck.js'
import { ChatEngine } from './chatEngine.js'
import type { ChatEngineStreamingLoopHost } from './chatEngineContracts.js'
import { prepareMissingLocalCheck } from './missing-local-check.js'

const choice = { profile: 'host_native', source: 'default', expectedBoundary: 'host' } as const
const providerPolicy: ResolvedModelPolicy = {
  policyPath: 'fixture', family: 'fixture', selectedTier: 'cheap', resolvedBackendKey: 'fixture',
  provider: 'opencode-go', providerModelId: 'fixture-model', expensive: false, enabled: true, experimental: true,
  blockedWithoutExplicitOptIn: false, approximateInputTokens: 0, approximateOutputTokens: 0, warnings: [],
  waterfall: [], stagePolicies: [], contextWindow: 128000, contextLimit: 128000, maxOutputTokens: 1024, nativeToolUse: true,
}

function fixture(t: TestContext, command = 'npm test', suffix = '', declared = true) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'babel-check-preflight-')))
  const projectRoot = join(dir, 'project')
  mkdirSync(projectRoot)
  const names = ['BABEL_RUNS_DIR', 'BABEL_EXECUTION_PROFILE', 'BABEL_READ_ONLY', 'BABEL_ASK', 'PATH']
  const saved = new Map(names.map(name => [name, process.env[name]]))
  process.env['BABEL_RUNS_DIR'] = join(dir, 'runs')
  process.env['BABEL_EXECUTION_PROFILE'] = 'host_native'
  delete process.env['BABEL_READ_ONLY']
  delete process.env['BABEL_ASK']
  let closeStore: (() => void) | undefined
  t.after(() => {
    closeStore?.()
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(dir, { recursive: true, force: true })
  })
  writeFileSync(join(projectRoot, 'rate.mjs'), 'export function rate(n) { return n }\n')
  writeFileSync(join(projectRoot, 'rate.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict'; import { rate } from './rate.mjs'; test('rate', () => assert.equal(rate(4), 12))\n")
  if (declared) writeFileSync(join(projectRoot, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test rate.test.mjs' } }))
  const task = 'Fix rate.mjs so rate(4) returns 12.' +
    (declared ? '\nRequirements:\n- `' + command + '` must pass.' : '') + suffix
  const engine = withExecutionPolicyChoice(choice, () => new ChatEngine({
    projectRoot, task, model: 'fixture-model', executionPolicy: choice, providerPolicy,
    providerRunner: { executeRaw: async () => { throw new Error('unexpected provider request') } } as never,
    ...(declared ? { requiredVerifierCommands: [command] } : {}),
  }))
  attachSessionAdmissionStore(engine)
  closeStore = () => engine.closeAdmissionStore()
  const accepted = engine.admitUserSubmission({ userInput: task, taskIntent: 'execute' }, { model: 'fixture-model', provider: 'opencode-go' })
  assert.equal(accepted.status, 'committed')
  if (accepted.status !== 'committed') throw new Error('fixture admission failed')
  const host = engine as unknown as ChatEngineStreamingLoopHost
  const snapshot = JSON.stringify(engine.getTaskContract())
  const initialBudget = JSON.stringify(engine.getTaskAllowanceSnapshot())
  const prepare = () => withExecutionPolicyChoice(choice, () => prepareMissingLocalCheck(host, accepted.runtime, 0))
  const feedback = () => engine.getParityEventLog().events.filter(event => event.kind === 'assistant_message' &&
    event.name === 'harness_feedback' && event.content.startsWith('Automatic check support'))
  const diagnostics = () => engine.getParityRuntime().sessionEvents.events.flatMap(event =>
    event.kind === 'policy_intervened' && event.source === 'verification_preflight' ? [JSON.parse(event.detail!)] : [])
  const unchanged = () => {
    assert.equal(JSON.stringify(engine.getTaskContract()), snapshot, 'advice must preserve the frozen command and authority')
    assert.equal(JSON.stringify(engine.getTaskAllowanceSnapshot()), initialBudget, 'preflight cannot consume or grant model budget')
    assert.equal(engine.getParityRuntime().sessionEvents.events.some(event => event.kind === 'tool_started' || event.kind === 'verifier_attempt'), false)
    assert.equal(readFileSync(join(projectRoot, 'rate.mjs'), 'utf8'), 'export function rate(n) { return n }\n')
  }
  return { engine, host, projectRoot, prepare, feedback, diagnostics, unchanged }
}

for (const scenario of ['adapter', 'policy', 'toolchain', 'integrity', 'windows'] as const) {
  test('early automatic check advice distinguishes ' + scenario + ' without executing or authorizing', t => {
    const command = scenario === 'adapter' ? 'python -m pytest' : 'npm test'
    const f = fixture(t, command, scenario === 'policy' ? '\nAsk me before running tests.' : '')
    if (scenario === 'toolchain') process.env['PATH'] = ''
    if (scenario === 'integrity') Object.assign(f.host, { verifierTampered: true })
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    try {
      // This probes the capability diagnostic, not Windows execution support.
      if (scenario === 'windows') Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
      f.prepare()
      f.prepare()
    } finally { Object.defineProperty(process, 'platform', platform) }
    const expected = process.platform === 'win32' && !['policy', 'integrity'].includes(scenario)
      ? 'platform_unsupported' : { adapter: 'adapter_unsupported', policy: 'policy_withheld', toolchain: 'toolchain_unavailable',
        integrity: 'integrity_unavailable', windows: 'platform_unsupported' }[scenario]
    // The explicit Python requirement cannot discharge the separate rate(4)
    // point. Its matching npm witness is frozen too, with its own advisory.
    const alsoBound = scenario === 'adapter'
    assert.deepEqual(f.engine.getTaskContract()?.verifier_requirements, alsoBound ? [command, 'npm test'] : [command])
    const additional = alsoBound && process.platform === 'win32'
      ? [{ command: 'npm test', reason: 'platform_unsupported' }] : []
    assert.deepEqual(f.diagnostics(), [[{ command, reason: expected }, ...additional]])
    const messages = f.feedback()
    assert.equal(messages.length, 1, 'one advisory per submission before provider work')
    const message = messages[0]!
    assert.equal(message.kind, 'assistant_message')
    if (message.kind !== 'assistant_message') throw new Error('missing feedback')
    assert.equal(message.provenance, 'controller')
    assert.equal(message.authoritative, false)
    assert.match(message.content, /normal governed command route/)
    assert.match(message.content, /No requirement is satisfied or removed/)
    const projected = f.engine.getProviderConversation().find(item => item.content === message.content)
    assert.equal(projected?.provenance, 'controller', 'the native request retains the early diagnostic')
    assert.equal(projected?.authoritative, false)
    f.unchanged()
  })
}

test('direct Node verification remains available on a trusted native toolchain across platforms', t => {
  const supported = fixture(t, 'node --test rate.test.mjs')
  assert.equal(hasHostCheckToolchain(supported.projectRoot, 'node --test rate.test.mjs'), true)
  supported.prepare()
  assert.deepEqual(supported.diagnostics(), [])
  assert.equal(supported.feedback().length, 0)
  supported.unchanged()
})

test('supported frozen inputs or explicit platform limits preserve requirements; discovery never creates one', t => {
  const supported = fixture(t)
  if (process.platform !== 'win32')
    assert.equal(hasHostCheckToolchain(supported.projectRoot, 'npm test'), true, 'requires the real protected host toolchain')
  supported.prepare()
  assert.deepEqual(supported.diagnostics(), process.platform === 'win32'
    ? [[{ command: 'npm test', reason: 'platform_unsupported' }]] : [])
  assert.equal(supported.feedback().length, process.platform === 'win32' ? 1 : 0)
  supported.unchanged()
  const discovered = fixture(t, 'npm test', '', false)
  assert.deepEqual(discovered.engine.getTaskContract()?.verifier_requirements, [])
  writeFileSync(join(discovered.projectRoot, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test rate.test.mjs' } }))
  Object.assign(discovered.host, { discoveredTestCommands: [{ command: 'npm test' }] })
  process.env['PATH'] = ''
  discovered.prepare()
  assert.deepEqual(discovered.diagnostics(), [], 'repository discovery does not create a frozen requirement')
  discovered.unchanged()
})
