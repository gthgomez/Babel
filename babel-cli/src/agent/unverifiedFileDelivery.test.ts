import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { resolveCompletionVerificationContext, type GateToolLogEntry } from './completionGatePolicy.js'
import { describeUnverifiedVerifierStatus, unverifiedFileDeliveryPaths } from './unverifiedFileDelivery.js'
import { formatPreservedUnverifiedTerminalAnswer } from './preservedUnverifiedTerminal.js'
import { ResponseEvidenceRetry } from './chatResponseEvidence.js'

const root = resolve('fixture-project')
const write: GateToolLogEntry = { tool: 'write_file', target: 'map.md', exit_code: 0, mutation_paths: ['map.md'], effect_status: 'confirmed_change' }
const read: GateToolLogEntry = { tool: 'read_file', target: 'map.md', exit_code: 0 }
const base = () => ({ projectRoot: root, taskClass: 'default' as const,
  verification: resolveCompletionVerificationContext({ taskClass: 'default', task: 'Update map.md', requiredVerifierCommands: [] }),
  shellUnavailable: true, verifierEvidencePresent: false, verifierTampered: false, toolCallLog: [write, read] })

test('unverified retention requires confirmed file changes and later successful same-path readback', () => {
  assert.deepEqual(unverifiedFileDeliveryPaths(base()), ['map.md'])
  for (const log of [[], [read], [read, write], [write], [write, { ...read, exit_code: 1 }], [write, { ...read, target: 'other.md' }], [write, read, write], [{ ...write, effect_status: 'confirmed_no_change' as const }, read], [write, read, { tool: 'sub_agent', target: 'child', effect_status: 'indeterminate' as const }]]) {
    assert.equal(unverifiedFileDeliveryPaths({ ...base(), toolCallLog: log }), null)
  }
})

test('early delivery requires current complete reads of every changed file and no attempted command', t => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'babel-readback-'))
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  const paths = ['map.md', 'index.md']
  const mutation = { ...write, mutation_paths: paths }
  const reads = paths.map(target => {
    const stdout = target + '\n'
    writeFileSync(join(projectRoot, target), stdout)
    return { ...read, target, stdout, read_revision_hash: createHash('sha256').update(stdout).digest('hex') }
  })
  const retryPostImages = new Map(reads.map(row => [join(projectRoot, row.target), row.read_revision_hash]))
  const input = { ...base(), projectRoot, shellUnavailable: false, retryPostImages, toolCallLog: [mutation, ...reads] }
  assert.deepEqual(unverifiedFileDeliveryPaths(input), [...paths].sort())
  assert.equal(unverifiedFileDeliveryPaths({ ...input, retryPostImages: new Map() }), null)
  for (const extra of [
    { tool: 'test_run', target: 'npm test', preDispatchNoEffect: true as const },
    { tool: 'run_command', target: 'npm test', processExecuted: true, processCompleted: false },
    { tool: 'await_command', target: 'check', exit_code: 0 },
    { tool: 'sub_agent', target: 'child', exit_code: 0 },
    { ...read, simulated: true },
  ]) assert.equal(unverifiedFileDeliveryPaths({ ...input, toolCallLog: [...input.toolCallLog, extra] }), null)
  for (const last of [read, { ...reads[1]!, tool: 'read_range' }, { ...reads[1]!, stdout: 'index' }]) {
    assert.equal(unverifiedFileDeliveryPaths({ ...input, toolCallLog: [mutation, reads[0]!, last] }), null)
  }
  // The critic may suspend between initial eligibility and actual delivery.
  writeFileSync(join(projectRoot, paths[1]!), 'updated\n')
  assert.equal(unverifiedFileDeliveryPaths(input), null)
})

test('explicit verification contracts and unavailable or failed evidence retain their enforcement', () => {
  for (const verification of [
    resolveCompletionVerificationContext({ taskClass: 'default', task: 'Run tests before completing.' }),
    resolveCompletionVerificationContext({ taskClass: 'default', task: 'Update map.md', requiredVerifierCommands: ['npm test'] }),
    resolveCompletionVerificationContext({ taskClass: 'governance', task: 'Update map.md' }),
  ]) assert.equal(unverifiedFileDeliveryPaths({ ...base(), verification }), null)
  for (const change of [{ shellUnavailable: false }, { verifierEvidencePresent: true }, { verifierTampered: true }, { taskClass: 'governance' as const }]) {
    assert.equal(unverifiedFileDeliveryPaths({ ...base(), ...change }), null)
  }
})

test('exhausted optional verification may deliver a read-back artifact without certifying it', () => {
  const attempts = [
    { tool: 'test_run', target: 'python3 -m pytest test_solution.py', exit_code: 1,
      verifierExecuted: true },
  ]
  assert.deepEqual(unverifiedFileDeliveryPaths({ ...base(), shellUnavailable: false,
    verifierEvidencePresent: true, allowAfterExhaustion: true, toolCallLog: [write, read, ...attempts] }), ['map.md'])
  assert.equal(unverifiedFileDeliveryPaths({ ...base(), shellUnavailable: false, verifierEvidencePresent: true,
    allowAfterExhaustion: false, toolCallLog: [write, read, ...attempts] }), null)
  assert.equal(unverifiedFileDeliveryPaths({ ...base(), shellUnavailable: false, verifierEvidencePresent: true,
    allowAfterExhaustion: true, verification: { ...base().verification, mandatoryVerifierContract: true },
    toolCallLog: [write, read, ...attempts] }), null)
  assert.match(describeUnverifiedVerifierStatus([attempts[0]!]), /verifier invocation returned exit status 1/)
})

test('host distinguishes a pre-dispatch verifier denial from an executed failure', () => {
  assert.match(describeUnverifiedVerifierStatus([
    { tool: 'test_run', target: 'python3 -m pytest test_solution.py', preDispatchNoEffect: true, verifierExecuted: false },
  ]), /denied before dispatch.*did not run/i)
  assert.match(describeUnverifiedVerifierStatus([
    { tool: 'test_run', target: 'python -c "import solution; assert solution.add(2, 2) == 4"', preDispatchNoEffect: true, verifierExecuted: false },
  ]), /denied before dispatch.*did not run/i)
  const versionProbe = describeUnverifiedVerifierStatus([
    { tool: 'run_command', target: 'python -m pytest --version', exit_code: 1, verifierExecuted: false },
  ])
  assert.match(versionProbe, /version\/availability probe returned exit status 1.*not a test/i)
  assert.match(versionProbe, /No authoritative verifier execution is recorded/)
  assert.doesNotMatch(versionProbe, /verifier invocation returned/)
  for (const command of [
    'python script.py -v',
    'python -c "print(\'--version\')"',
    'npm --version && npm test',
    'npm --version; npm test',
  ]) {
    assert.doesNotMatch(describeUnverifiedVerifierStatus([
      { tool: 'run_command', target: command, exit_code: 1, verifierExecuted: false },
    ]), /version\/availability probe/)
  }
  assert.match(describeUnverifiedVerifierStatus([
    { tool: 'test_run', target: 'python -m unittest test_solution -v', exit_code: 1, verifierExecuted: true },
  ]), /verifier invocation returned exit status 1/)
  const greenButIncomplete = describeUnverifiedVerifierStatus([
    { tool: 'test_run', target: 'python -m doctest solution.py -v', exit_code: 0, verifierExecuted: true },
  ])
  assert.match(greenButIncomplete, /verifier invocation exited with status 0/i)
  assert.match(greenButIncomplete, /does not establish that all task-acceptance requirements are satisfied/i)
  assert.doesNotMatch(greenButIncomplete, /no passing current verifier result was accepted/i)
  assert.match(describeUnverifiedVerifierStatus([
    { tool: 'run_command', target: 'python -c "assert True"', preDispatchNoEffect: true, verifierExecuted: false },
    { tool: 'test_run', target: 'python -m pytest solution.py', exit_code: 1, verifierExecuted: true },
  ]), /denied before dispatch.*did not run.*verifier invocation returned exit status 1/i)
})

test('host reports the exit of a completed diagnostic without treating it as accepted verification', () => {
  const check = { tool: 'run_command', target: 'node inspect-output.mjs', exit_code: 0,
    processExecuted: true, processCompleted: true, verifierExecuted: false }
  const status = describeUnverifiedVerifierStatus([check])
  assert.match(status, /completed command returned exit status 0/)
  assert.match(status, /No authoritative verifier execution is recorded/)
  for (const flags of [{ processCompleted: false }, { simulated: true }, { preDispatchNoEffect: true as const }]) {
    assert.doesNotMatch(describeUnverifiedVerifierStatus([{ ...check, ...flags }]), /completed command/)
  }
})

test('retained artifacts cannot acquire outside-root or non-file mutation authority', () => {
  for (const change of [{ mutation_paths: ['../escape'] }, { mutation_paths: [resolve(root, '..', 'escape')] }, { mutation_paths: [] }, { tool: 'run_command' }, { tool: 'sub_agent' }, { error: 'blocked' }]) {
    assert.equal(unverifiedFileDeliveryPaths({ ...base(), toolCallLog: [{ ...write, ...change }, read] }), null)
  }
})

test('failed evidence correction retains a read-back artifact with explicit unverified status', () => {
  const retry = new ResponseEvidenceRetry()
  const unsupported = 'All tests passed.'
  assert.equal(retry.inspect({ answer: unsupported, receipt: null, ledger: [], hasConfirmedMutation: true, turn: 0, maxTurns: 4 })?.kind, 'retry')
  const exhausted = retry.inspect({ answer: unsupported, receipt: null, ledger: [], hasConfirmedMutation: true, turn: 1, maxTurns: 4 })
  assert.equal(exhausted?.kind, 'fail')
  const refs = unverifiedFileDeliveryPaths(base())
  assert.deepEqual(refs, ['map.md'])
  const answer = formatPreservedUnverifiedTerminalAnswer({
    authorityReason: 'UNVERIFIED: required verification was unavailable; task fulfillment is not certified.',
    retainedCandidate: 'The host recorded confirmed changes to: map.md. No authoritative test result is recorded.',
    artifactRefs: refs!,
  })
  assert.match(answer, /UNVERIFIED/)
  assert.match(answer, /map\.md/)
  assert.match(answer, /No authoritative test result is recorded/)
  assert.match(answer, /verification claims are not independently accepted/i)
  assert.doesNotMatch(answer, /All tests passed/)
  assert.equal(unverifiedFileDeliveryPaths({ ...base(), toolCallLog: [write] }), null)
})
