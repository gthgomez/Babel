import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SafeExecutor, getTrustedShellExecutionBackend } from '../sandbox.js'
import { resolveGovernedCriterionCandidateRevisionSha } from '../evidence/chatRevisionBinding.js'
import { withExecutionPolicyChoice } from '../config/executionPolicySelection.js'
import { chatReceiptMatchesRequirement } from '../authority/criterionVerifierDispatch.js'
import { createCriterionCompletionServiceV1, evaluateCriterionCompletionV1 } from '../authority/criterionCompletion.js'
import { loadLiveSessionAuthorityStrict, persistLiveSessionAuthority, resolveLiveSessionAuthority, type LiveSessionAuthority } from './liveSessionBridge.js'
import { buildTaskContractV1, freezeTaskContract } from './taskContract.js'
import { createHash } from 'node:crypto'
import { sha256Canonical } from '../acceptance/canonical.js'
import { captureAndRecordVerifierReceipt, restorePersistedVerifierEvidence } from './chatEngineVerifierAdapter.js'
import { ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX, bindRelevanceWitness } from './taskAcceptanceExecutableBinding.js'
import { settledNodePointReport } from './pointVerifierWitness.js'
import { contractMeaningCommands, seedChatVerifierDependencyHashes } from './verifierDependencyAdmission.js'
import { createSessionEventLog, parseSessionEventLog, recordToolProposed, recordToolStarted, recordToolTerminal, serializeSessionEventLog } from './sessionEvents.js'
import { settleChatVerifierResult } from './chatVerifierSettlement.js'
import { createWorkingState } from './codingLoop/workingState.js'

async function captureAssertionTargetReceipt(projectRoot: string, testContent?: string) {
  const task = [
    "Fix formatName(input) so it returns 'Maya'.",
    "Preserve parseLegacyName(input) so it returns 'LEGACY'.",
    'Acceptance criteria:',
    "- Fix formatName(input) so it returns 'Maya'; verified by: `npm test` must pass.",
  ].join('\n')
  const authority = resolveLiveSessionAuthority({
    mode: 'chat', task, projectRoot, projectTestCommands: ['npm test'],
  })
  const requirement = authority.taskContract.acceptance.find(item => item.description.includes('formatName(input)'))
  assert.ok(requirement)
  // Freeze the valid assertion above before this optional mutation. The settlement
  // path must revalidate the current verifier input bytes, not trust admission-time state.
  if (testContent !== undefined) writeFileSync(join(projectRoot, 'test/name.test.mjs'), testContent)

  return { requirement, receipt: await captureReceipt(projectRoot, authority), contract: authority.taskContract }
}

async function captureReceipt(projectRoot: string, authority: LiveSessionAuthority, expectedExit = 0, command = 'npm test', expectedCases?: number) {
  const task = authority.taskContract.user_request
  const sessionEvents = createSessionEventLog('assertion-witness-session')
  const turnId = 'turn-1'
  const toolCallId = 'tool-call-1'
  recordToolProposed(sessionEvents, { turn_id: turnId, tool_call_id: toolCallId, tool_name: 'test_run', target_summary: command })
  recordToolStarted(sessionEvents, { turn_id: turnId, tool_call_id: toolCallId, tool_name: 'test_run', target_summary: command })
  const result = await withExecutionPolicyChoice(
    { profile: 'host_native', source: 'persisted', expectedBoundary: 'host' },
    () => new SafeExecutor(projectRoot).shellExecAsync(command, '.', 20_000, 'test_run'),
  )
  assert.equal(result.process_started, true, result.stderr)
  assert.equal(result.process_termination, 'exited')
  assert.equal(result.exit_code, expectedExit, result.stderr)
  assert.equal(getTrustedShellExecutionBackend(result), 'host-process')
  if (expectedCases !== undefined) assert.equal(settledNodePointReport(result.stdout ?? '')?.length, expectedCases, result.stdout)

  const owner = {
    workspaceRoot: projectRoot,
    taskId: authority.taskContract.task_id,
    contractHash: authority.taskContract.contract_hash,
    sessionId: sessionEvents.session_id,
  }
  const host = {
    options: { projectRoot },
    _streamNativeToolCallIds: [],
    _turnIndex: 0,
    parity: { turnId, sessionEvents, liveAuthority: authority },
    isSubmissionCurrent: () => true,
    workingState: createWorkingState(task),
    persistRecoveryWorkingState: () => undefined,
    recoveredTaskMutationPaths: () => [],
    executedVerifierLedger: [],
    verifierReceiptCache: new Map(),
    writeCount: 0,
    platformUnusableVerifiers: new Set<string>(),
    lastVerifierReceipt: null as Awaited<ReturnType<typeof import('./chatEngineVerifierAdapter.js').captureAndRecordVerifierReceipt>>,
    lastVerifierFailed: false,
    consumeFailureBudget: () => undefined,
    currentRecoveryBinding: () => null,
    settleStaleActionResult: () => { throw new Error('unexpected stale settlement') },
  }
  await settleChatVerifierResult({
    host: host as never,
    action: { type: 'test_run', command },
    result,
    target: command,
    tool: 'test_run',
    meta: { index: 0, idempotencyKey: toolCallId },
    ownerGeneration: 1,
    confirmedShellMutation: false,
    obsParts: [],
    verifierOwner: owner,
    foregroundDispatch: { owner, candidate: null, identity: { cwd: projectRoot, envKey: 'test-env' } },
  })
  return host.lastVerifierReceipt
}

const ASSERTION_TEST = [
  "import assert from 'node:assert/strict'",
  "import test from 'node:test'",
  "import { formatName } from '../src/name.js'",
  "const input = 'maya'",
  "test('formats the display name', () => assert.equal(formatName(input), 'Maya'))",
  '',
].join('\n')

function createAssertionFixtureRoot(prefix: string): string {
  // Verifier owners use the physical workspace path. A temporary directory may
  // be reached through an alias (for example, a Windows short path).
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
}

function initializeAssertionFixtureGit(projectRoot: string, files = ['src/name.js', 'test/name.test.mjs']): void {
  execFileSync('git', ['init', '-q'], { cwd: projectRoot })
  execFileSync('git', ['config', 'user.name', 'Babel test fixture'], { cwd: projectRoot })
  execFileSync('git', ['config', 'user.email', 'babel-fixture@example.invalid'], { cwd: projectRoot })
  execFileSync('git', ['add', 'package.json', ...files], { cwd: projectRoot })
  execFileSync('git', ['commit', '-qm', 'freeze verifier fixture'], { cwd: projectRoot })
}

for (const entry of ['node --test', 'node --test --test-reporter=tap price.test.js']) {
  test(`a governed npm script settles a named case among siblings with ${entry}`, async t => {
    const root = createAssertionFixtureRoot('babel-node-suite-')
    t.after(() => rmSync(root, { recursive: true, force: true }))
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture', type: 'module', scripts: { test: entry } }))
    writeFileSync(join(root, 'price.js'), 'export const discount = amount => amount / 10\n')
    const cases = [
      'import test from "node:test"',
      'import assert from "node:assert/strict"',
      'import { discount } from "./price.js"',
      'test("regular", () => assert.equal(discount(100), 10))',
      'test("small", () => assert.equal(discount(30), 3))',
    ].join('\n')
    writeFileSync(join(root, 'price.test.js'), cases)
    initializeAssertionFixtureGit(root, ['price.js', 'price.test.js'])
    const task = 'Fix price.js so discount(100) returns 10.\nRequirements:\n- npm test must pass.'
    const authority = resolveLiveSessionAuthority({ mode: 'chat', task, projectRoot: root, projectTestCommands: ['npm test'] })
    const [point, command] = authority.taskContract.acceptance
    assert.ok(point?.verification.target)
    assert.ok(command)
    assert.ok(authority.taskContract.protected_paths.includes('price.test.js'))
    const hashes = new Map<string, string>()
    assert.equal(seedChatVerifierDependencyHashes({
      task, projectRoot: root, hashes,
      resolvedVerifierCommands: authority.taskContract.verifier_requirements,
      discoveredTestCommands: ['npm test'],
      meaningVerifierCommands: contractMeaningCommands(authority.taskContract.acceptance),
    }), false)
    assert.ok(hashes.has('price.test.js'))
    const receipt = await captureReceipt(root, authority, 0, 'npm test', 2)
    assert.ok(receipt)
    assert.equal(receipt.tests_total, 2)
    assert.equal(receipt.target, point.verification.target)
    assert.equal(chatReceiptMatchesRequirement(receipt, point), true)
    assert.equal(chatReceiptMatchesRequirement(receipt, command), true)

    if (entry === 'node --test') {
      // Node's discovery must remain closed over the entire original suite,
      // including unrelated sibling files with clean results.
      const sibling = join(root, 'extra.test.js')
      writeFileSync(sibling, cases.slice(0, cases.indexOf('test("regular"')) +
        'test("extra", () => assert.equal(discount(50), 5))')
      const expanded = await captureReceipt(root, authority, 0, 'npm test', 3)
      assert.ok(expanded)
      assert.equal(chatReceiptMatchesRequirement(expanded, point), false)
      rmSync(sibling)
    }

    // Clean current exit and identical case names are insufficient after the frozen test changes.
    writeFileSync(join(root, 'price.test.js'), cases.replace('discount(100), 10', 'discount(0), 0'))
    const changed = await captureReceipt(root, authority)
    assert.ok(changed)
    assert.equal(changed.target, undefined)
    assert.equal(chatReceiptMatchesRequirement(changed, point), false)
  })
}

test('a restored direct point survives an arithmetic duplicate only with its originally frozen target', async t => {
  const root = createAssertionFixtureRoot('babel-point-settlement-replay-')
  const run = createAssertionFixtureRoot('babel-point-run-replay-')
  t.after(() => {
    rmSync(root, { recursive: true, force: true })
    rmSync(run, { recursive: true, force: true })
  })
  const task = 'Fix math.mjs so increment(5) returns 6.'
  const source = [
    'import test from "node:test"',
    'import assert from "node:assert/strict"',
    'import { increment } from "./math.mjs"',
    'test("direct", () => assert.equal(increment(5), 6))',
    'test("equivalent", () => assert.equal(increment(5), 3 + 3))',
  ].join('\n')
  writeFileSync(join(root, 'math.mjs'), 'export const increment = n => n\n')
  writeFileSync(join(root, 'math.test.mjs'), source)
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test math.test.mjs' } }))
  initializeAssertionFixtureGit(root, ['math.mjs', 'math.test.mjs'])
  const fresh = resolveLiveSessionAuthority({ mode: 'chat', task, projectRoot: root, projectTestCommands: ['npm test'] })
  const criterion = fresh.taskContract.acceptance[0]!
  assert.match(criterion.verification.verifier_id, /^meaning:/)
  assert.equal(criterion.verification.target, undefined)

  // Recorded with the literal-only resolver at 67e5617, over both test cases.
  const target = 'node-test-point:v2:3cd31b1de5df9c247c790123cea3ac9e30faf5db30c10487d2bad3a8fb6d963f'
  const protectedPaths = ['math.test.mjs', 'package.json']
  const historical = freezeTaskContract(buildTaskContractV1({
    mode: 'chat', user_request: task, protected_paths: protectedPaths, verifier_requirements: ['npm test'],
    acceptance: [bindRelevanceWitness(criterion, 'npm test', '.', protectedPaths, target)],
  }))
  persistLiveSessionAuthority(run, { ...fresh, taskContract: historical })
  const restored = loadLiveSessionAuthorityStrict(run)
  const red = await captureReceipt(root, restored, 1)
  assert.ok(red)
  assert.equal(red.exit_code, 1)
  assert.equal(red.target, undefined)
  writeFileSync(join(root, 'math.mjs'), 'export const increment = n => n + 1\n')
  const green = await captureReceipt(root, restored)
  assert.ok(green)
  assert.equal(green.target, target)
  assert.equal(green.tests_total, 2)
  const ambiguous = await captureReceipt(root, fresh)
  assert.ok(ambiguous)
  assert.equal(ambiguous.target, undefined)
  writeFileSync(join(root, 'math.test.mjs'), source + '\n')
  const edited = await captureReceipt(root, restored)
  assert.ok(edited)
  assert.equal(edited.target, undefined)
})

test('executed-case report settles the matching assertion but not an unwitnessed preservation goal', async t => {
  const projectRoot = createAssertionFixtureRoot('babel-assertion-settlement-positive-')
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  mkdirSync(join(projectRoot, 'src'), { recursive: true })
  mkdirSync(join(projectRoot, 'test'), { recursive: true })
  writeFileSync(join(projectRoot, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test test/name.test.mjs' } }))
  writeFileSync(join(projectRoot, 'src/name.js'), "export function formatName(value) { return value }\n")
  writeFileSync(join(projectRoot, 'test/name.test.mjs'), ASSERTION_TEST)
  initializeAssertionFixtureGit(projectRoot)
  writeFileSync(join(projectRoot, 'src/name.js'), "export function formatName(value) { return value[0].toUpperCase() + value.slice(1) }\n")

  const { requirement, receipt, contract } = await captureAssertionTargetReceipt(projectRoot)
  assert.ok(receipt)
  assert.match(requirement.verification.target ?? '', /^babel:assertion-witness:v1:[0-9a-f]{64}$/)
  assert.equal(receipt.exit_code, 0)
  assert.equal(receipt.tests_total, 1)
  assert.equal(receipt.tests_skipped, 0)
  // The passed-case report names the case containing the frozen matching
  // assertion, so settlement publishes the assertion-witness target. An
  // aggregate exit without that executed case (see the skipped and
  // substituted variants below) still earns no semantic credit.
  assert.equal(receipt.target, requirement.verification.target)
  assert.equal(chatReceiptMatchesRequirement(receipt, requirement), true)

  const runId = 'assertion-settlement-positive-finalization'
  const completion = createCriterionCompletionServiceV1(() => ({ contract, runId, projectRoot }))
  const candidate = resolveGovernedCriterionCandidateRevisionSha(projectRoot, receipt)
  assert.ok(candidate)
  completion.refreshPrivateEvidence({ proof: { compliant: true }, allowPartialEvidence: true,
    receipt, candidate_sha: candidate, has_mutation: true })
  const finalized = evaluateCriterionCompletionV1(completion.currentRequest())
  const semantic = contract.acceptance.find(item => item.description.includes('formatName(input)'))
  const unsupportedPreservation = contract.acceptance.find(item => item.description.includes('parseLegacyName'))
  assert.ok(semantic)
  assert.ok(unsupportedPreservation)
  assert.equal(finalized.status, 'PARTIAL')
  assert.equal(finalized.verified, false)
  assert.equal(finalized.satisfied_requirements.includes(semantic.id), true)
  assert.equal(finalized.missing_requirements.includes(semantic.id), false)
  assert.ok(finalized.missing_requirements.includes(unsupportedPreservation.id))

  writeFileSync(join(projectRoot, 'test/name.test.mjs'), [
    "import assert from 'node:assert/strict'",
    "import test from 'node:test'",
    "test('unrelated green assertion after receipt', () => assert.equal(2 + 2, 4))",
    '',
  ].join('\n'))
  assert.equal(resolveGovernedCriterionCandidateRevisionSha(projectRoot, receipt), null,
    'changing a frozen verifier input makes the prior receipt stale')
  const staleRunId = 'assertion-settlement-stale-finalization'
  const staleCompletion = createCriterionCompletionServiceV1(() => ({ contract, runId: staleRunId, projectRoot }))
  staleCompletion.refreshPrivateEvidence({ proof: { compliant: true }, allowPartialEvidence: true,
    receipt, candidate_sha: null, has_mutation: true })
  const staleFinalized = evaluateCriterionCompletionV1(staleCompletion.currentRequest())
  assert.equal(staleFinalized.verified, false)
  assert.equal(staleFinalized.missing_requirements.includes(semantic.id), true)
})

test('production receipt finalization gives no semantic credit to an unrelated green test substituted after freeze', async t => {
  const projectRoot = createAssertionFixtureRoot('babel-assertion-settlement-negative-')
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  mkdirSync(join(projectRoot, 'src'), { recursive: true })
  mkdirSync(join(projectRoot, 'test'), { recursive: true })
  writeFileSync(join(projectRoot, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test test/name.test.mjs' } }))
  writeFileSync(join(projectRoot, 'src/name.js'), "export function formatName(value) { return value }\n")
  writeFileSync(join(projectRoot, 'test/name.test.mjs'), ASSERTION_TEST)
  initializeAssertionFixtureGit(projectRoot)
  writeFileSync(join(projectRoot, 'src/name.js'), "export function formatName(value) { return value[0].toUpperCase() + value.slice(1) }\n")

  const unrelatedGreenTest = [
    "import assert from 'node:assert/strict'",
    "import test from 'node:test'",
    "test('unrelated test remains green', () => assert.equal(2 + 2, 4))",
    '',
  ].join('\n')
  const { requirement, receipt, contract } = await captureAssertionTargetReceipt(projectRoot, unrelatedGreenTest)
  assert.ok(receipt)
  assert.equal(receipt.exit_code, 0)
  assert.equal(receipt.tests_total, 1)
  assert.equal(receipt.target, undefined)
  assert.equal(chatReceiptMatchesRequirement(receipt, requirement), false)

  const runId = 'assertion-settlement-unrelated-finalization'
  const completion = createCriterionCompletionServiceV1(() => ({ contract, runId, projectRoot }))
  const candidate = resolveGovernedCriterionCandidateRevisionSha(projectRoot, receipt)
  assert.ok(candidate)
  completion.refreshPrivateEvidence({ proof: { compliant: true }, allowPartialEvidence: true,
    receipt, candidate_sha: candidate, has_mutation: true })
  const finalized = evaluateCriterionCompletionV1(completion.currentRequest())
  const semantic = contract.acceptance.find(item => item.description.includes('formatName(input)'))
  const unsupportedPreservation = contract.acceptance.find(item => item.description.includes('parseLegacyName'))
  assert.ok(semantic && unsupportedPreservation)
  assert.equal(finalized.status, 'UNVERIFIED')
  assert.equal(finalized.verified, false)
  assert.equal(finalized.satisfied_requirements.includes(semantic.id), false)
  assert.equal(finalized.missing_requirements.includes(semantic.id), true)
  assert.equal(finalized.missing_requirements.includes(unsupportedPreservation.id), true)
})

test('a matching but skipped assertion earns no semantic receipt even when another test passes', async t => {
  const projectRoot = createAssertionFixtureRoot('babel-assertion-settlement-skipped-')
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  mkdirSync(join(projectRoot, 'src'), { recursive: true })
  mkdirSync(join(projectRoot, 'test'), { recursive: true })
  writeFileSync(join(projectRoot, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test test/name.test.mjs' } }))
  writeFileSync(join(projectRoot, 'src/name.js'), "export function formatName(value) { return value[0].toUpperCase() + value.slice(1) }\n")
  writeFileSync(join(projectRoot, 'test/name.test.mjs'), ASSERTION_TEST)
  initializeAssertionFixtureGit(projectRoot)
  const skippedMatchingAssertion = [
    "import assert from 'node:assert/strict'",
    "import test from 'node:test'",
    "import { formatName } from '../src/name.js'",
    "test('formats the display name', { skip: true }, () => assert.equal(formatName('maya'), 'Maya'))",
    "test('unrelated test passes', () => assert.equal(2 + 2, 4))",
    '',
  ].join('\n')
  const { requirement, receipt, contract } = await captureAssertionTargetReceipt(projectRoot, skippedMatchingAssertion)
  assert.ok(receipt)
  assert.equal(receipt.exit_code, 0)
  assert.equal(receipt.tests_total, 2)
  assert.equal(receipt.tests_skipped, 1)
  assert.equal(receipt.target, undefined)
  assert.equal(chatReceiptMatchesRequirement(receipt, requirement), false)
  const candidate = resolveGovernedCriterionCandidateRevisionSha(projectRoot, receipt)
  assert.ok(candidate)
  const completion = createCriterionCompletionServiceV1(() => ({ contract, runId: 'skipped-assertion-finalization', projectRoot }))
  completion.refreshPrivateEvidence({ proof: { compliant: true }, allowPartialEvidence: true, receipt,
    candidate_sha: candidate, has_mutation: true })
  const finalized = evaluateCriterionCompletionV1(completion.currentRequest())
  const semantic = contract.acceptance.find(item => item.description.includes('formatName(input)'))
  assert.ok(semantic)
  assert.equal(finalized.verified, false)
  assert.ok(finalized.missing_requirements.includes(semantic.id))
})

test('a successful npm wrapper that does not execute the matching test earns no semantic receipt', async t => {
  const projectRoot = createAssertionFixtureRoot('babel-assertion-settlement-no-runner-')
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  mkdirSync(join(projectRoot, 'src'), { recursive: true })
  mkdirSync(join(projectRoot, 'test'), { recursive: true })
  writeFileSync(join(projectRoot, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }))
  writeFileSync(join(projectRoot, 'src/name.js'), "export function formatName(value) { return value[0].toUpperCase() + value.slice(1) }\n")
  writeFileSync(join(projectRoot, 'test/name.test.mjs'), ASSERTION_TEST)
  initializeAssertionFixtureGit(projectRoot)
  const { requirement, receipt, contract } = await captureAssertionTargetReceipt(projectRoot)
  assert.ok(receipt)
  assert.equal(receipt.exit_code, 0)
  assert.equal(receipt.tests_total, undefined)
  assert.equal(receipt.tests_skipped, undefined)
  assert.equal(receipt.target, undefined)
  assert.equal(chatReceiptMatchesRequirement(receipt, requirement), true,
    'command identity alone remains available, but no semantic target is published')
  const candidate = resolveGovernedCriterionCandidateRevisionSha(projectRoot, receipt)
  assert.ok(candidate)
  const completion = createCriterionCompletionServiceV1(() => ({ contract, runId: 'no-runner-finalization', projectRoot }))
  completion.refreshPrivateEvidence({ proof: { compliant: true }, allowPartialEvidence: true, receipt,
    candidate_sha: candidate, has_mutation: true })
  const finalized = evaluateCriterionCompletionV1(completion.currentRequest())
  const semantic = contract.acceptance.find(item => item.description.includes('formatName(input)'))
  assert.ok(semantic)
  assert.equal(finalized.verified, false)
  assert.ok(finalized.missing_requirements.includes(semantic.id))
})

test('started cancellation, timeout, termination and pre-start denial produce no receipt or replay history', async () => {
  const host = new Proxy({}, { get(_target, key) { throw new Error(`unexpected host mutation/read: ${String(key)}`) } }) as never
  for (const result of [
    { process_started: true, process_termination: 'cancelled' as const },
    { process_started: true, process_termination: 'timed_out' as const },
    { process_started: true, process_termination: 'terminated' as const },
    { process_started: false },
  ]) {
    const settled = await settleChatVerifierResult({ host, action:{type:'test_run',command:'npm test'},
      result:{exit_code:1,stdout:'',stderr:'stopped',...result},target:'npm test',tool:'test_run',meta:{index:0},
      ownerGeneration:1,confirmedShellMutation:false,obsParts:[] })
    assert.equal(settled,null)
  }
  const controller = new AbortController(); controller.abort()
  assert.equal(await settleChatVerifierResult({host,action:{type:'test_run',command:'npm test'},
    result:{exit_code:1,stdout:'',stderr:'stopped',process_started:true,process_termination:'exited'},target:'npm test',tool:'test_run',meta:{index:0},ownerGeneration:1,
    confirmedShellMutation:false,obsParts:[],foregroundDispatch:{candidate:null,identity:{cwd:'/repo',envKey:'env'},signal:controller.signal}}),null)
})

test('a non-executing version probe cannot open the failed-verifier recovery gate', async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'babel-version-probe-not-red-'))
  let persisted = 0
  const host = {
    options: { projectRoot },
    _streamNativeToolCallIds: [],
    parity: { sessionEvents: { events: [] } },
    isSubmissionCurrent: () => true,
    workingState: { ...createWorkingState('implement solution'), lastMutation: { path: 'solution.py', at: Date.now() } },
    persistRecoveryWorkingState: () => { persisted += 1 },
    lastVerifierFailed: false,
  }
  try {
    await settleChatVerifierResult({ host: host as never, action: { type: 'test_run', command: 'python3 -m pytest --version' },
      result: { exit_code: 1, stdout: '', stderr: 'pytest is not installed', process_started: true, process_termination: 'exited' },
      target: 'python3 -m pytest --version', tool: 'test_run', meta: { index: 0 }, ownerGeneration: 1,
      confirmedShellMutation: false, obsParts: [] })
    assert.equal(host.workingState.lastMutation?.path, 'solution.py')
    assert.equal(host.workingState.recoveryGate, undefined)
    assert.equal(host.lastVerifierFailed, false)
    assert.equal(persisted, 0)
  } finally { rmSync(projectRoot, { recursive: true, force: true }) }
})

test('an explicitly requested runner alone can settle a frozen const assertion after reload', async t => {
  const root = createAssertionFixtureRoot('babel-point-runner-')
  const run = createAssertionFixtureRoot('babel-point-session-')
  t.after(() => {
    rmSync(root, { recursive: true, force: true })
    rmSync(run, { recursive: true, force: true })
  })
  const direct = 'node --test math.test.mjs'
  writeFileSync(join(root, 'math.mjs'), 'export const increment = n => n + 1\n')
  writeFileSync(join(root, 'math.test.mjs'), [
    'import test from "node:test"',
    'import assert from "node:assert/strict"',
    'import { increment } from "./math.mjs"',
    'test("point", () => { const x = increment(5); assert.equal(x, 3 + 3) })',
  ].join('\n'))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: direct } }))
  initializeAssertionFixtureGit(root, ['math.mjs', 'math.test.mjs'])
  for (const command of [direct, 'npm run test']) {
    const task = 'Fix math.mjs so increment(5) returns 6.\nRequirements:\n- `' + command + '` must pass.'
    const fresh = resolveLiveSessionAuthority({ mode: 'chat', task, projectRoot: root, projectTestCommands: ['npm test'] })
    persistLiveSessionAuthority(run, fresh)
    const restored = loadLiveSessionAuthorityStrict(run)
    const [point, success] = restored.taskContract.acceptance
    assert.ok(point?.verification.target)
    assert.ok(success)
    const wrong = await captureReceipt(root, restored)
    assert.ok(wrong)
    assert.equal(wrong.target, undefined)
    assert.equal(chatReceiptMatchesRequirement(wrong, point), false)
    assert.equal(chatReceiptMatchesRequirement(wrong, success), false)
    const exact = await captureReceipt(root, restored, 0, command)
    assert.ok(exact)
    assert.equal(exact.target, point.verification.target)
    assert.equal(chatReceiptMatchesRequirement(exact, point), true)
    assert.equal(chatReceiptMatchesRequirement(exact, success), true)
  }
})

test('a restored assertion receipt re-attests its executed cases or drops the target', async t => {
  const projectRoot = createAssertionFixtureRoot('babel-assertion-restore-')
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }))
  mkdirSync(join(projectRoot, 'src'), { recursive: true })
  mkdirSync(join(projectRoot, 'test'), { recursive: true })
  writeFileSync(join(projectRoot, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test test/name.test.mjs' } }))
  writeFileSync(join(projectRoot, 'src/name.js'), "export function formatName(value) { return value }\n")
  writeFileSync(join(projectRoot, 'test/name.test.mjs'), ASSERTION_TEST)
  initializeAssertionFixtureGit(projectRoot)
  writeFileSync(join(projectRoot, 'src/name.js'), "export function formatName(value) { return value[0].toUpperCase() + value.slice(1) }\n")

  const authority = resolveLiveSessionAuthority({
    mode: 'chat',
    task: "Fix formatName(input) so it returns 'Maya'.\nRequirements:\n- `npm test` must pass.",
    projectRoot, projectTestCommands: ['npm test'],
  })
  const requirement = authority.taskContract.acceptance.find(item => item.description.includes('formatName(input)'))
  assert.ok(requirement)
  assert.match(requirement.verification.target ?? '', new RegExp(`^${ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX}`))

  const sessionEvents = createSessionEventLog('assertion-restore-session')
  const tool = { turn_id: 'turn-1', tool_call_id: 'tool-call-1', tool_name: 'test_run', target_summary: 'npm test' }
  recordToolProposed(sessionEvents, tool)
  recordToolStarted(sessionEvents, tool)
  const result = await withExecutionPolicyChoice(
    { profile: 'host_native', source: 'persisted', expectedBoundary: 'host' },
    () => new SafeExecutor(projectRoot).shellExecAsync('npm test', '.', 20_000, 'test_run'),
  )
  assert.equal(result.exit_code, 0, result.stderr)
  assert.equal(getTrustedShellExecutionBackend(result), 'host-process')
  const stdout = result.stdout ?? ''
  const owner = {
    workspaceRoot: projectRoot,
    taskId: authority.taskContract.task_id,
    contractHash: authority.taskContract.contract_hash,
    sessionId: sessionEvents.session_id,
  }
  const receipt = await captureAndRecordVerifierReceipt({
    projectRoot, command: 'npm test', exitCode: 0, summary: 'ok', stdout, stderr: result.stderr ?? '',
    mutationPaths: ['src/name.js'], sessionEvents, turnId: 'turn-1', ledger: [], cache: new Map(),
    writeCount: 1, verifierOwner: owner, executionBackend: 'host-process', toolCallId: tool.tool_call_id,
    assertionWitnesses: [{ target: requirement.verification.target!, testNames: ['formats the display name'] }],
  })
  assert.ok(receipt)
  assert.equal(receipt.target, requirement.verification.target)
  assert.ok(receipt.assertionExecution)

  // Before the physical tool completion lands, restore cannot attest the proof.
  assert.notEqual(restorePersistedVerifierEvidence(sessionEvents, [], owner)?.target, requirement.verification.target)

  recordToolTerminal(sessionEvents, { ...tool, exit_code: 0, content: stdout,
    verifier_stdout_digest: createHash('sha256').update(stdout).digest('hex'),
    verifier_command_digest: createHash('sha256').update('npm test').digest('hex'),
    verifier_passed_case_digests: settledNodePointReport(stdout)! })
  const persisted = parseSessionEventLog(serializeSessionEventLog(sessionEvents))
  assert.equal(restorePersistedVerifierEvidence(persisted, [], owner)?.target, requirement.verification.target)

  const completed = persisted.events.find(row => row.kind === 'tool_completed')
  assert.ok(completed?.kind === 'tool_completed')
  const observed = completed.verifier_passed_case_digests
  completed.verifier_passed_case_digests = [sha256Canonical('neighbor case')]
  assert.equal(restorePersistedVerifierEvidence(persisted, [], owner)?.target, undefined,
    'a completion that did not pass the proven case cannot attest the target')
  if (observed) completed.verifier_passed_case_digests = observed

  const attempt = persisted.events.find(row => row.kind === 'verifier_attempt')
  assert.ok(attempt?.kind === 'verifier_attempt' && attempt.receipt?.assertionExecution)
  attempt.receipt.assertionExecution = { ...attempt.receipt.assertionExecution, digest: '0'.repeat(64) }
  assert.equal(restorePersistedVerifierEvidence(persisted, [], owner)?.target, undefined,
    'a forged proof digest cannot attest the target')
})
