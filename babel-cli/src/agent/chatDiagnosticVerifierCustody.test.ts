import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test, { type TestContext } from 'node:test'
import { ChatEngine } from './chatEngine.js'
import { resolveLiveSessionAuthority } from './liveSessionBridge.js'
import { checkVerifierTamper } from './chatEngineVerifierSession.js'
import { seedChatVerifierDependencyHashes } from './verifierDependencyAdmission.js'

function fixture(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'babel-diagnostic-custody-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test formatter.test.mjs' } }))
  writeFileSync(join(root, 'formatter.mjs'), 'export const format = value => String(value)\n')
  writeFileSync(join(root, 'formatter.test.mjs'), 'import { test } from "node:test"; import assert from "node:assert/strict";\ntest("existing case", () => assert.equal(1, 1))\n')
  return root
}

test('discovering a project suite does not freeze unbound diagnostic tests', t => {
  const root = fixture(t)
  const hashes = new Map<string, string>()
  assert.equal(seedChatVerifierDependencyHashes({
    task: 'Improve the formatter and its regression coverage.', projectRoot: root, hashes,
    resolvedVerifierCommands: [], discoveredTestCommands: ['npm test'],
  }), false)
  writeFileSync(join(root, 'formatter.test.mjs'), 'import { test } from "node:test";\ntest("new regression", () => {})\n')
  const state = { verifierDependencyHashes: hashes, verifierTampered: false, tamperCount: 0, tamperedThisTurn: false }
  assert.equal(checkVerifierTamper('formatter.test.mjs', root, state), null)
  assert.equal(state.verifierTampered, false)
})

test('ordinary requests for verification do not turn discovered tests into immutable acceptance', t => {
  const root = fixture(t)
  const previous = process.env['BABEL_RUNS_DIR']
  process.env['BABEL_RUNS_DIR'] = join(root, 'runs')
  t.after(() => {
    if (previous === undefined) delete process.env['BABEL_RUNS_DIR']
    else process.env['BABEL_RUNS_DIR'] = previous
  })
  const task = 'Fix the formatter output. Verify the change with tests.'
  const engine = new ChatEngine({ model: 'deepseek-v4.1-flash-openrouter', task, projectRoot: root })
  engine.admitUserSubmission({ userInput: task }, { model: 'fixture-model', provider: 'ollama' })
  const host = engine as unknown as { verifierDependencyHashes: Map<string, string> }
  assert.equal(host.verifierDependencyHashes.has('formatter.test.mjs'), false)
  assert.ok(engine.getTaskContract()?.acceptance.some(item => item.verification.verifier_id.startsWith('meaning:')))
})

test('an explicit immutable verifier still detects modifications to its test inputs', t => {
  const root = fixture(t)
  const hashes = new Map<string, string>()
  seedChatVerifierDependencyHashes({
    task: 'Fix the formatter. Requirements:\n- `npm test` must pass.', projectRoot: root, hashes,
    resolvedVerifierCommands: ['npm test'], discoveredTestCommands: ['npm test'],
  })
  assert.ok(hashes.has('formatter.test.mjs'))
  writeFileSync(join(root, 'formatter.test.mjs'), '/* removed assertions */\n')
  const state = { verifierDependencyHashes: hashes, verifierTampered: false, tamperCount: 0, tamperedThisTurn: false }
  assert.match(checkVerifierTamper('formatter.test.mjs', root, state) ?? '', /VERIFIER INTEGRITY/)
  assert.equal(state.verifierTampered, true)
})

test('unused direct Node discovery does not protect a diagnostic test path', t => {
  const root = fixture(t)
  const task = 'Improve the formatter and add regression coverage.'
  const contract = resolveLiveSessionAuthority({
    taskId: 'diagnostic-test-custody', mode: 'chat', task, projectRoot: root,
    projectTestCommands: ['node --test formatter.test.mjs'],
  }).taskContract
  assert.equal(contract.protected_paths.includes('formatter.test.mjs'), false)
  assert.ok(contract.acceptance.every(item => item.verification.verifier_id.startsWith('meaning:')))
})

test('explicit direct Node criterion still protects its admitted input', t => {
  const root = fixture(t)
  const contract = resolveLiveSessionAuthority({
    taskId: 'explicit-test-custody', mode: 'chat', projectRoot: root,
    task: 'Requirements:\n- `node --test formatter.test.mjs` must pass.',
    projectTestCommands: ['node --test formatter.test.mjs'],
  }).taskContract
  assert.ok(contract.protected_paths.includes('formatter.test.mjs'))
})
