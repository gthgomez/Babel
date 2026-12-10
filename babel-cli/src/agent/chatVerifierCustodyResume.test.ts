import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test, { type TestContext } from 'node:test'
import { ChatEngine } from './chatEngine.js'
import { chatSessionDir } from '../cli/runsLayout.js'
import { createSessionEventLog, flushSessionEventLogStrict, recordUserSubmitted } from './sessionEvents.js'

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

type CustodyHost = { verifierDependencyHashes: Map<string, string>; checkVerifierTamper(path: string): string | null }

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

test('cold transcript restore retains constructor-seeded verifier custody', async t => {
  const { root, options } = fixture(t)
  const runId = 'cold-custody-fixture'
  const initial = new ChatEngine({ ...options, runId })
  const expected = new Map((initial as unknown as CustodyHost).verifierDependencyHashes)
  initial.closeAdmissionStore()
  const directory = chatSessionDir(runId)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'transcript.jsonl'), JSON.stringify({ role: 'user', content: options.task }) + '\n')
  const events = createSessionEventLog(runId)
  recordUserSubmitted(events, { turn_id: 'restore-turn', task: options.task, model: 'fixture', provider: 'fixture', projectRoot: root })
  flushSessionEventLogStrict(directory, events)
  const restored = await ChatEngine.restore(runId, options)
  t.after(() => restored.closeAdmissionStore())
  const host = restored as unknown as CustodyHost
  assert.deepEqual(host.verifierDependencyHashes, expected)
  writeFileSync(join(root, 'parser.test.mjs'), '/* removed after resume */\n')
  assert.match(host.checkVerifierTamper('parser.test.mjs') ?? '', /VERIFIER INTEGRITY/)
})

test('a fresh unrelated objective does not inherit old verifier custody', t => {
  const { options } = fixture(t)
  const engine = new ChatEngine({ ...options, requiredVerifierCommands: [], task: 'Fix parser. Requirements:\n- `npm test` must pass.' })
  t.after(() => engine.closeAdmissionStore())
  assert.ok((engine as unknown as CustodyHost).verifierDependencyHashes.has('parser.test.mjs'))
  engine.admitUserSubmission({ userInput: 'Improve the documentation.' }, { model: 'fixture', provider: 'ollama' })
  assert.equal((engine as unknown as CustodyHost).verifierDependencyHashes.has('parser.test.mjs'), false)
})
