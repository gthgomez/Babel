import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test, { type TestContext } from 'node:test'
import { ChatEngine, type ChatEvent } from './chatEngine.js'
import { chatSessionDir } from '../cli/runsLayout.js'
import { createSessionEventLog, flushSessionEventLogStrict, recordUserSubmitted } from './sessionEvents.js'
import { createThreadEventLog, persistThreadEventLog } from './threadEventLog.js'
import { resolveLiveSessionAuthority } from './liveSessionBridge.js'
import { contractHasVerifierCustody, contractVerifierCommands } from './verifierDependencyAdmission.js'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'babel-resume-custody-'))
  const previous = process.env['BABEL_RUNS_DIR']
  process.env['BABEL_RUNS_DIR'] = join(root, 'runs')
  t.after(() => {
    if (previous === undefined) delete process.env['BABEL_RUNS_DIR']
    else process.env['BABEL_RUNS_DIR'] = previous
    rmSync(root, { recursive: true, force: true })
  })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test parser.test.mjs' } }))
  writeFileSync(join(root, 'parser.test.mjs'), 'import test from "node:test"; test("baseline", () => {});\n')
  const options = { model: 'deepseek-v4.1-flash-openrouter', task: 'Fix the parser.', projectRoot: root, requiredVerifierCommands: ['npm test'] }
  return { root, options }
}

type CustodyHost = {
  verifierDependencyHashes: Map<string, string>
  checkVerifierTamper(path: string): string | null
  buildVerifierInput(): { verifierEvidenceErrors: string[] | null }
}

async function submit(engine: ChatEngine, text: string): Promise<ChatEvent[]> {
  const events: ChatEvent[] = []
  for await (const event of engine.submitMessageStream(text)) events.push(event)
  return events
}

test('session-event restore retains already admitted verifier hashes and detects later changes', t => {
  const { root, options } = fixture(t)
  const engine = new ChatEngine(options)
  t.after(() => engine.closeAdmissionStore())
  const host = engine as unknown as CustodyHost
  const before = new Map(host.verifierDependencyHashes)
  assert.ok(before.has('parser.test.mjs'))
  writeFileSync(join(root, 'parser.test.mjs'), '/* assertions removed after admission */\n')
  engine.restoreSessionEvents(createSessionEventLog(engine.getEngineRunId()))
  assert.deepEqual(host.verifierDependencyHashes, before)
  assert.match(host.checkVerifierTamper('parser.test.mjs') ?? '', /VERIFIER INTEGRITY/)
})

test('cold resume restores durable verifier custody and detects test tampering', async t => {
  const { root, options } = fixture(t)
  const runId = 'cold-custody-fixture'
  const initial = new ChatEngine({ ...options, runId })
  const original = new Map((initial as unknown as CustodyHost).verifierDependencyHashes)
  assert.ok(original.has('parser.test.mjs'))
  initial.closeAdmissionStore()
  const directory = chatSessionDir(runId)
  mkdirSync(directory, { recursive: true })
  await persistThreadEventLog(directory, createThreadEventLog(runId))
  writeFileSync(join(directory, 'transcript.jsonl'), JSON.stringify({ role: 'user', content: options.task }) + '\n')
  const events = createSessionEventLog(runId)
  recordUserSubmitted(events, { turn_id: 'restore-turn', task: options.task, model: 'fixture', provider: 'fixture', projectRoot: root })
  flushSessionEventLogStrict(directory, events)
  writeFileSync(join(root, 'parser.test.mjs'), '/* unavailable original contents */\n')
  const restored = await ChatEngine.restore(runId, options)
  t.after(() => restored.closeAdmissionStore())
  const host = restored as unknown as CustodyHost
  assert.equal(restored.getVerifierCustodyWarning(), null)
  assert.deepEqual(host.verifierDependencyHashes, original)
  assert.deepEqual(host.buildVerifierInput().verifierEvidenceErrors, [])
  assert.match(host.checkVerifierTamper('parser.test.mjs') ?? '', /VERIFIER INTEGRITY/)
  restored.admitUserSubmission({ userInput: 'Fix the new parser bug. Requirements:\n- `npm test` must pass.' }, { model: 'fixture', provider: 'ollama' })
  assert.equal(restored.getVerifierCustodyWarning(), null)
  assert.ok(host.verifierDependencyHashes.has('parser.test.mjs'))
  writeFileSync(join(root, 'parser.test.mjs'), '/* changed after new admission */\n')
  assert.match(host.checkVerifierTamper('parser.test.mjs') ?? '', /VERIFIER INTEGRITY/)
})

test('cold resume without a durable custody record stays fail-closed', async t => {
  const { root, options } = fixture(t)
  const runId = 'cold-custody-missing-fixture'
  const initial = new ChatEngine({ ...options, runId })
  assert.ok((initial as unknown as CustodyHost).verifierDependencyHashes.has('parser.test.mjs'))
  const runDir = chatSessionDir(runId)
  unlinkSync(join(runDir, 'verifier-custody.json'))
  initial.closeAdmissionStore()
  const directory = chatSessionDir(runId)
  await persistThreadEventLog(directory, createThreadEventLog(runId))
  writeFileSync(join(directory, 'transcript.jsonl'), JSON.stringify({ role: 'user', content: options.task }) + '\n')
  const events = createSessionEventLog(runId)
  recordUserSubmitted(events, { turn_id: 'restore-turn', task: options.task, model: 'fixture', provider: 'fixture', projectRoot: root })
  flushSessionEventLogStrict(directory, events)
  const restored = await ChatEngine.restore(runId, options)
  t.after(() => restored.closeAdmissionStore())
  const host = restored as unknown as CustodyHost
  assert.equal(host.verifierDependencyHashes.size, 0)
  assert.match(restored.getVerifierCustodyWarning() ?? '', /Original verifier inputs could not be authenticated/)
  restored.reseedVerifierGuardAfterFreshIsolation()
  assert.equal(host.verifierDependencyHashes.size, 0)
  assert.deepEqual(await submit(restored, 'Continue'), [{
    type: 'failed', error: restored.getVerifierCustodyWarning(), reason_code: 'context_preparation_failed',
    reason_detail: 'verifier_custody_unavailable', cause_class: 'harness',
  }])
})

test('an active engine with authenticated verifier hashes can still continue the same task', async t => {
  const { options } = fixture(t)
  const engine = new ChatEngine(options)
  t.after(() => engine.closeAdmissionStore())
  engine.admitUserSubmission({ userInput: options.task }, { model: 'fixture', provider: 'ollama' })
  const taskId = engine.getTaskContract()?.task_id
  const host = engine as unknown as CustodyHost
  assert.ok(host.verifierDependencyHashes.has('parser.test.mjs'))
  let requests = 0
  const runner = {
    executeWithToolsStream: async function* () {
      requests += 1
      yield { type: 'text_delta', text: 'Synthetic continuation.' }
      yield { type: 'done', finishReason: 'stop' }
    },
    execute: async () => ({ type: 'completion', answer: 'Synthetic continuation.' }),
    getLastInvocationMetadata: () => null,
  }
  Object.assign(engine, { deliberationRunner: runner, synthesisRunner: runner, shouldUseNativeTools: () => true })
  assert.equal(engine.getVerifierCustodyWarning(), null)
  assert.equal(host.checkVerifierTamper('parser.test.mjs'), null)
  const events = await submit(engine, 'Continue')
  assert.ok(requests > 0, JSON.stringify(events.filter(event => event.type === 'failed')))
  assert.equal(engine.getTaskContract()?.task_id, taskId)
})

test('a directly requested test can have protected paths without a bound verifier command', t => {
  const { root } = fixture(t)
  const authority = (task: string, protectedPaths?: string[]) => resolveLiveSessionAuthority({
    mode: 'chat', task, projectRoot: root, projectTestCommands: ['npm test'],
    ...(protectedPaths ? { protectedPaths } : {}),
  }).taskContract
  const direct = authority('Fix the parser. Requirements:\n- `node --test ./parser.test.mjs` must pass.')
  assert.deepEqual(direct.verifier_requirements, [])
  assert.deepEqual(contractVerifierCommands(direct.acceptance), [])
  assert.ok(direct.protected_paths.includes('parser.test.mjs'))
  assert.equal(contractHasVerifierCustody(direct), true)
  assert.equal(contractHasVerifierCustody(authority('Fix the parser.', ['.env', '.git', 'parser.test.mjs'])), false)
})

test('cold-resumed discovery alone keeps project tests diagnostic and editable', async t => {
  const { root, options } = fixture(t)
  const runId = 'cold-diagnostic-fixture'
  const diagnostic = { ...options, requiredVerifierCommands: [], task: 'Fix the parser.' }
  const initial = new ChatEngine({ ...diagnostic, runId })
  initial.closeAdmissionStore()
  const directory = chatSessionDir(runId)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'transcript.jsonl'), JSON.stringify({ role: 'user', content: diagnostic.task }) + '\n')
  const events = createSessionEventLog(runId)
  recordUserSubmitted(events, { turn_id: 'diagnostic-turn', task: diagnostic.task, model: 'fixture', provider: 'fixture', projectRoot: root })
  flushSessionEventLogStrict(directory, events)
  writeFileSync(join(root, 'parser.test.mjs'), '/* newer diagnostic case */\n')
  const restored = await ChatEngine.restore(runId, diagnostic)
  t.after(() => restored.closeAdmissionStore())
  assert.equal(restored.getVerifierCustodyWarning(), null)
  assert.equal((restored as unknown as CustodyHost).checkVerifierTamper('parser.test.mjs'), null)
})

test('a fresh unrelated objective does not inherit old verifier custody', t => {
  const { options } = fixture(t)
  const engine = new ChatEngine({ ...options, requiredVerifierCommands: [], task: 'Fix parser. Requirements:\n- `npm test` must pass.' })
  t.after(() => engine.closeAdmissionStore())
  assert.ok((engine as unknown as CustodyHost).verifierDependencyHashes.has('parser.test.mjs'))
  engine.admitUserSubmission({ userInput: 'Improve the documentation.' }, { model: 'fixture', provider: 'ollama' })
  assert.equal((engine as unknown as CustodyHost).verifierDependencyHashes.has('parser.test.mjs'), false)
})
