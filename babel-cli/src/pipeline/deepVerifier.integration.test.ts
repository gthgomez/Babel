import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { EvidenceBundle } from '../evidence.js'
import type { ToolCallLog } from '../schemas/agentContracts.js'
import { buildTerminalReport, collectTerminalContext } from '../stages/executorHelpers.js'
import { runDeepCheck } from '../testinfra/deep-verifier.js'
import { writeValidatedExecutionReport } from './executionReports.js'
import { assessPipelineVerification } from './finalCompletion.js'
import { buildPipelineFinalTerminalState } from './finalization.js'

const full = 'node --test'
const named = 'node --test special-check.mjs'
const source = 'export default 5\n'
const check = `import test from 'node:test'
import assert from 'node:assert/strict'
import actual from './dependency.mjs'
test('addition', () => assert.equal(actual, 5))
`

function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'babel-deep-check-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'project')
  mkdirSync(root)
  const write = (name: string, content: string) => writeFileSync(join(root, name), content)
  write('dependency.mjs', source)
  write('math.test.mjs', check)
  write('special-check.mjs', check)
  write('package.json', JSON.stringify({ scripts: { test: 'node --check dependency.mjs', typecheck: 'node --check dependency.mjs' } }))
  const publish = (log: ToolCallLog[], commands = [full]) => {
    const task = 'Requirements:\n' + commands.map(command => '- ' + command + ' must pass.').join('\n')
    const evidence = new EvidenceBundle(task, join(base, 'runs'))
    writeValidatedExecutionReport(evidence, buildTerminalReport({ type: 'completion', status: 'EXECUTION_COMPLETE' }, log, evidence), log)
    const terminalContext = collectTerminalContext(evidence.runDir)
    const toolCallLog = terminalContext.toolCallLog
    const { finalCompletion: result, verifierContract: contract } = assessPipelineVerification({
      task, runDir: evidence.runDir, mode: 'deep', status: 'COMPLETE', projectRoot: root, toolCallLog,
    })
    const requiredVerifierCommands = contract.plan.verifiers.filter(v => v.required).map(v => v.command)
    assert.deepEqual(requiredVerifierCommands, commands)
    const terminal = buildPipelineFinalTerminalState({ terminalContext, resultStatus: result.status,
      verifierContractSummary: contract.summary, finalRevision: result.finalRevision, condition: result.condition })
    return { ...result, terminal: terminal.status, summary: contract.summary, log: toolCallLog }
  }
  return { root, write, publish }
}

test('Deep revokes a green result on an unlogged same-HEAD dependency change, then accepts a fresh run', async t => {
  const { root, write, publish } = fixture(t)
  for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'base']])
    execFileSync('git', args, { cwd: root, windowsHide: true })
  write('dependency.mjs', source + '// dirty\n')
  const green = await runDeepCheck(root, full)
  const control = publish([green])
  assert.equal(control.decision?.finalOutcome, 'VERIFIED_COMPLETE')
  assert.equal(control.terminal, 'COMPLETE')
  write('dependency.mjs', 'export default 0\n')
  assert.equal(spawnSync(process.execPath, ['--test'], { cwd: root, env: { ...process.env, NODE_TEST_CONTEXT: undefined } }).status, 1)
  const stale = publish([green])
  assert.equal(stale.finalRevision.status, 'stale')
  assert.equal(stale.decision?.finalOutcome, 'UNVERIFIED_PATCH')
  assert.equal(stale.terminal, 'REQUIRED_VERIFIER_MISSING')
  assert.equal(stale.summary.verifierCompletionSatisfied, false)
  assert.equal(readFileSync(join(root, 'dependency.mjs'), 'utf8'), 'export default 0\n')
  const failed = await runDeepCheck(root, full, 2, 1)
  write('dependency.mjs', source)
  assert.equal(publish([green, failed, await runDeepCheck(root, full, 3)]).decision?.finalOutcome, 'VERIFIED_COMPLETE')
})

test('Deep never resolves a failing named file with green default discovery', async t => {
  const { root, write, publish } = fixture(t)
  write('special-check.mjs', check.replace('actual, 5', 'actual, 0'))
  const red = await runDeepCheck(root, named, 1, 1)
  const green = await runDeepCheck(root, full, 2)
  assert.equal(publish([green], [named]).terminal, 'REQUIRED_VERIFIER_MISSING')
  const result = publish([red, green], [named])
  assert.equal(result.terminal, 'REQUIRED_VERIFIER_FAILED')
  assert.equal(result.summary.verifiers[0]?.state, 'failed')
  assert.equal(result.decision?.finalOutcome, 'UNVERIFIED_PATCH')
  write('special-check.mjs', check)
  const repaired = await runDeepCheck(root, named, 3)
  assert.equal(publish([red, green, repaired], [named]).decision?.finalOutcome, 'VERIFIED_COMPLETE')
  assert.equal(publish([repaired]).terminal, 'REQUIRED_VERIFIER_MISSING')
})

for (const [label, command, testSource] of [
  ['skipped', full, "import test from 'node:test'; test.skip('skip', () => {})"],
  ['todo', full, "import test from 'node:test'; test.todo('todo')"],
  ['syntax-only', 'npm test', check],
] as const) test(`Deep does not certify a ${label} test run`, async t => {
  const { root, write, publish } = fixture(t)
  write('math.test.mjs', testSource)
  const result = publish([await runDeepCheck(root, command)], [command])
  assert.equal(result.decision?.finalOutcome, 'UNVERIFIED_PATCH')
  assert.equal(result.terminal, 'REQUIRED_VERIFIER_MISSING')
  assert.match(result.condition ?? '', /count|test.*ran/)
  assert.equal(result.summary.verifierCompletionSatisfied, false)
})

test('Deep still accepts a count-free required typecheck with real process evidence', async t => {
  const { root, publish } = fixture(t)
  const command = 'npm run typecheck'
  const result = publish([await runDeepCheck(root, command)], [command])
  assert.equal(result.decision?.finalOutcome, 'VERIFIED_COMPLETE')
  assert.equal(result.terminal, 'COMPLETE')
  assert.equal(result.log[0]?.processExecuted, true)
  assert.equal(result.log[0]?.processCompleted, true)
})

test('Deep refuses a verifier that changes its own inputs or lacks complete measurement', async t => {
  const { root, write, publish } = fixture(t)
  write('math.test.mjs', check + "\nimport { writeFileSync } from 'node:fs'; writeFileSync('dependency.mjs', 'export default 0')\n")
  const mutable = publish([await runDeepCheck(root, full)])
  assert.equal(mutable.terminal, 'REQUIRED_VERIFIER_MISSING')
  assert.equal(mutable.finalRevision.status, 'stale')
  assert.match(mutable.finalRevision.reason ?? '', /changed_during/)
  assert.equal(readFileSync(join(root, 'dependency.mjs'), 'utf8'), 'export default 0')

  write('math.test.mjs', check)
  write('dependency.mjs', source)
  write('oversize.txt', ' '.repeat(1_000_001))
  const unavailable = publish([await runDeepCheck(root, full)])
  assert.equal(unavailable.terminal, 'REQUIRED_VERIFIER_MISSING')
  assert.equal(unavailable.decision?.finalOutcome, 'UNVERIFIED_PATCH')
  assert.match(unavailable.finalRevision.reason ?? '', /inputs_unavailable/)
})

test('Deep rechecks every current attempt and retains fresh siblings', async t => {
  const { root, write, publish } = fixture(t)
  const first = await runDeepCheck(root, full)
  write('dependency.mjs', source + '// revised')
  const second = await runDeepCheck(root, named, 2)
  const stale = publish([first, second], [full, named])
  assert.equal(stale.finalRevision.status, 'stale')
  assert.deepEqual(stale.summary.verifiers.map(item => item.state), ['missing', 'passed'])
  const fresh = publish([first, second, await runDeepCheck(root, full, 3)], [full, named])
  assert.equal(fresh.decision?.finalOutcome, 'VERIFIED_COMPLETE')
  assert.equal(fresh.summary.verifierCompletionSatisfied, true)
})

test('Deep requires the original settled process, its exact report, and the planned working directory', async t => {
  const { root, write, publish } = fixture(t)
  mkdirSync(join(root, 'other'))
  write('other/math.test.mjs', "import test from 'node:test'; test('other case', () => {})")
  const other = await runDeepCheck(root, full, 1, 0, 'other')
  const valid = await runDeepCheck(root, full)
  const { verifier_revision: _revision, ...legacy } = valid
  const denied = { ...valid, denial: { category: 'executor_policy' as const, reason_code: 'blocked',
    message: 'blocked', tool: 'test_run', active_mode: 'deep', required_mode: null, evidence: null } }
  for (const invalid of [other, legacy, denied, { ...valid, stdout: valid.stdout + 'extra' },
    { ...valid, simulated: true }, { ...valid, processExecuted: false }, { ...valid, processCompleted: false }]) {
    const result = publish([invalid])
    assert.equal(result.decision?.finalOutcome, 'UNVERIFIED_PATCH')
    assert.equal(result.summary.verifierCompletionSatisfied, false)
  }
  assert.equal(publish([valid]).decision?.finalOutcome, 'VERIFIED_COMPLETE')
})

test('Deep rejects a real zero-count Node report', async t => {
  const { root, publish } = fixture(t)
  rmSync(join(root, 'math.test.mjs'))
  const result = publish([await runDeepCheck(root, full)])
  assert.equal(result.decision?.finalOutcome, 'UNVERIFIED_PATCH')
  assert.equal(result.terminal, 'REQUIRED_VERIFIER_MISSING')
  assert.match(result.condition ?? '', /count|test.*ran/)
})

test('Deep requires a named invocation even for a file inside default discovery', async t => {
  const { root, write, publish } = fixture(t)
  const specific = 'node --test math.test.mjs'
  write('dependency.mjs', 'export default 0')
  const red = await runDeepCheck(root, specific, 1, 1)
  write('dependency.mjs', source)
  const broad = await runDeepCheck(root, full, 2)
  assert.equal(publish([broad], [specific]).terminal, 'REQUIRED_VERIFIER_MISSING')
  assert.equal(publish([red, broad], [specific]).terminal, 'REQUIRED_VERIFIER_FAILED')
  const exact = await runDeepCheck(root, specific, 3)
  assert.equal(publish([red, broad, exact], [specific]).decision?.finalOutcome, 'VERIFIED_COMPLETE')
})

test('Deep cannot use an empty Node filter as a passing case', async t => {
  const { root, publish } = fixture(t)
  const filtered = 'node --test --test-name-pattern=absent math.test.mjs'
  const result = publish([await runDeepCheck(root, filtered)], [filtered])
  assert.equal(result.decision?.finalOutcome, 'UNVERIFIED_PATCH')
  assert.equal(result.terminal, 'REQUIRED_VERIFIER_MISSING')
})

test('Deep cannot promote an unclassified npm script printing a runner-shaped report', async t => {
  const { root, write, publish } = fixture(t)
  write('package.json', JSON.stringify({ scripts: { test: 'node banner.mjs' } }))
  write('banner.mjs', "console.log('# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0')")
  const result = publish([await runDeepCheck(root, 'npm test')], ['npm test'])
  assert.equal(result.decision?.finalOutcome, 'UNVERIFIED_PATCH')
  assert.equal(result.terminal, 'REQUIRED_VERIFIER_MISSING')
})

for (const command of ['npm test', 'npm run test:unit']) test(`Deep accepts ${command} backed by a passing test runner`, async t => {
  const { root, write, publish } = fixture(t)
  write('package.json', JSON.stringify({ scripts: { test: 'node --test', 'test:unit': 'node --test math.test.mjs' } }))
  const result = publish([await runDeepCheck(root, command)], [command])
  assert.equal(result.decision?.finalOutcome, 'VERIFIED_COMPLETE')
  assert.equal(result.terminal, 'COMPLETE')
})
