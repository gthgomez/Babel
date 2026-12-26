/**
 * W01 round-2 controls: a relevance-bound witness must be able to certify a
 * correct patch using the observed test case, a documentation goal must be
 * mechanically checked rather than blocking forever, and a public-surface
 * preservation clause must veto an API-breaking candidate.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { resolveLiveSessionAuthority } from './liveSessionBridge.js'
import { acceptanceCriterionPoint } from './taskAcceptanceExecutableBinding.js'
import { nodePointExecuted, pointVerifierWitness } from './pointVerifierWitness.js'
import { createCriterionCompletionServiceV1 } from '../authority/criterionCompletion.js'
import {
  chatFinalRevisionRequiredForChat,
  chatFinalRevisionWitness,
  hashFinalRevisionFile,
} from '../authority/finalRevision.js'
import { createExecutorKernel } from '../executor/kernel.js'
import { captureChatVerifierReceipt, prepareKernelVerifierInput } from './chatEngineVerifierAdapter.js'
import { resolveGovernedCriterionCandidateRevisionSha } from '../evidence/chatRevisionBinding.js'
import { chatVerifierOwner, chatVerifierRequirements } from './chatVerifierContext.js'
import type { ExecutorVerifierReceipt } from '../executor/contracts.js'
import {
  ADVISORY_DOC_STRATEGY,
  advisoryDocsTargetErrors,
} from './advisoryDocsGoal.js'
import {
  computePublicApiSurface,
  hasPublicApiPreservationClause,
  publicApiPreservationViolation,
} from './publicApiPreservation.js'

const GOAL = 'Fix src/parser.js so parseSum(2, 3) returns 5.'
const DOC_GOAL = 'Update README.md so the example shows parseSum usage.'
const VERIFIER = 'node --test test/parser.test.mjs'
const TEST_SOURCE = [
  'import assert from "node:assert/strict";',
  'import test from "node:test";',
  'import { parseSum } from "../src/parser.js";',
  'test("parseSum", () => assert.equal(parseSum(2, 3), 5));',
  '',
].join('\n')
const TAP = [
  'TAP version 13',
  'ok 1 - parseSum',
  '# tests 1',
  '# suites 0',
  '# pass 1',
  '# fail 0',
  '# cancelled 0',
  '# skipped 0',
  '# todo 0',
  '',
].join('\n')

function fixture(task: string, options: { readme?: string; publicClause?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'babel-w01-round2-'))
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, 'test'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'round2', private: true, type: 'module' }))
  writeFileSync(join(root, 'src', 'parser.js'),
    'export function parseSum(a, b) { return a + b; }\nexport function parseMinus(a, b) { return a - b; }\n')
  writeFileSync(join(root, 'test', 'parser.test.mjs'), TEST_SOURCE)
  if (options.readme !== undefined) writeFileSync(join(root, 'README.md'), options.readme)
  for (const args of [
    ['init', '--quiet'], ['config', 'core.autocrlf', 'false'],
    ['config', 'user.email', 'fixture@example.test'], ['config', 'user.name', 'fixture'],
    ['add', '-A'], ['commit', '--quiet', '-m', 'baseline'],
  ]) {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  }
  const contract = resolveLiveSessionAuthority({
    mode: 'chat',
    task,
    projectRoot: root,
    projectTestCommands: [VERIFIER],
    verifierRequirements: [VERIFIER],
  }).taskContract
  return { root, contract }
}

async function checkPointWitness(t: TestContext, hasMutation: boolean, broadRepair = false): Promise<void> {
  const requested = hasMutation ? 'VERIFIED_COMPLETE' : 'NO_CHANGE_REQUIRED'
  const objective = 'Fix the parser bug in src/parser.js.'
  const task = broadRepair ? [objective, 'Requirements:', '- ' + GOAL, '- `' + VERIFIER + '` must pass.'].join('\n') : GOAL
  const { root, contract } = fixture(task)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  if (broadRepair) writeFileSync(join(root, 'src/parser.js'), 'export function parseSum() { return 5 }\n')
  const goal = contract.acceptance.find(item => item.description === GOAL)!
  assert.equal(goal.verification.verifier_id, 'verifier:node')
  const sessionId = 'round2-positive'
  const owner = chatVerifierOwner({
    projectRoot: root,
    sessionId,
    taskId: contract.task_id,
    contractHash: contract.contract_hash,
  })
  assert.ok(owner)
  const requiredVerifiers = chatVerifierRequirements(owner, [VERIFIER], contract.user_request, root)
  assert.equal(requiredVerifiers.length, 1)
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '0' }
  delete env.NODE_TEST_CONTEXT
  const child = spawnSync(process.execPath, ['--test', 'test/parser.test.mjs'], {
    cwd: root, encoding: 'utf8', timeout: 20_000, env,
  })
  assert.ifError(child.error)
  assert.equal(child.status, 0, child.stderr)
  const point = acceptanceCriterionPoint(goal)
  assert.ok(point)
  const witness = pointVerifierWitness(root, VERIFIER, point, {})
  assert.ok(witness)
  assert.ok(nodePointExecuted(child.stdout, witness), child.stdout)
  const receipt = await captureChatVerifierReceipt({
    projectRoot: root,
    command: VERIFIER,
    exitCode: 0,
    summary: 'parseSum passed',
    stdout: child.stdout,
    mutationPaths: hasMutation ? ['src/parser.js'] : [],
    allowRepositoryScopeForGreenNoChange: !hasMutation,
    executionContext: requiredVerifiers[0]!.executionContext,
    execution: { working_directory: '.', environment_policy: 'host-process', target: witness.target },
  })
  assert.ok(receipt)
  receipt.order = { sessionId, seq: 1 }
  const candidate = resolveGovernedCriterionCandidateRevisionSha(root, receipt)
  assert.ok(candidate)
  const service = createCriterionCompletionServiceV1(() => ({ contract, runId: 'round2-positive', projectRoot: root }))
  service.refreshPrivateEvidence({
    proof: { compliant: true },
    receipts: [receipt],
    candidate_sha: candidate,
    has_mutation: hasMutation,
  })
  assert.ok(receipt)
  const prepared = prepareKernelVerifierInput(receipt, [receipt])
  const kernelReceipt = prepared.executedVerifierLedger?.[0] as ExecutorVerifierReceipt | undefined
  assert.ok(kernelReceipt)
  const toolCallLog = hasMutation ? [] : [{
    tool: 'read_file', target: 'src/parser.js', exit_code: 0, detail: 'Read parser',
    read_revision_hash: hashFinalRevisionFile(root, 'src/parser.js')!,
  }]
  const kernel = createExecutorKernel('chat')
  const input = {
    mode: 'chat' as const,
    requestedOutcome: requested,
    hasWrite: hasMutation,
    verificationPolicy: 'none' as const,
    toolCallLog,
    proof: { compliant: hasMutation },
    ...(!hasMutation ? { finalRevision: chatFinalRevisionWitness(root, toolCallLog)! } : {}),
    acceptance: service.currentRequest(),
    requiredVerifierCommands: [VERIFIER],
    requiredVerifiers,
    verifierOwner: owner,
    lastVerifierReceipt: prepared.lastVerifierReceipt ?? kernelReceipt,
    executedVerifierLedger: prepared.executedVerifierLedger ?? [kernelReceipt],
    verifierEvidenceErrors: prepared.verifierEvidenceErrors,
    currentReceiptRevisionHashes: kernelReceipt.receiptId ? { [kernelReceipt.receiptId]: candidate } : {},
    currentWorkspaceRevisionHash: candidate,
  } as const
  const decision = kernel.completion.decide(input)
  if (broadRepair) {
    assert.equal(decision.finalOutcome, 'UNVERIFIED_PATCH', JSON.stringify(decision))
    assert.equal(decision.allowed, false)
    const rows = service.reportAdvisoryEvidence()
    const satisfied = new Set(rows.filter(row => row.status === 'satisfied').map(row => row.requirement_id))
    assert.deepEqual(contract.acceptance.filter(row => !satisfied.has(row.id)).map(row => row.description), [objective])
    return
  }
  assert.equal(decision.allowed, true, JSON.stringify(decision))
  assert.equal(decision.finalOutcome, requested, JSON.stringify(decision))
  assert.equal(service.reportAdvisoryEvidence().find(item => item.requirement_id === goal.id)?.status, 'satisfied')
  if (hasMutation) {
    const missing = kernel.completion.decide({ ...input, finalRevisionRequired: true })
    assert.equal(missing.finalOutcome, 'UNVERIFIED_PATCH')
    assert.equal(missing.allowed, false)
    assert.match(missing.reason, /final_revision_unavailable/)
  }
  if (!hasMutation) {
    const withRed = (seq: number, { foreign = false, checkOnly = false } = {}) => {
      const red = {
        ...kernelReceipt, exitCode: 1, receiptId: 'red-attempt',
        order: { sessionId: foreign ? 'different-session' : sessionId, seq },
      }
      // The display receipt and array order may differ from the durable order.
      return kernel.completion.decide({
        ...input, executedVerifierLedger: [kernelReceipt, red],
        ...(checkOnly ? { requestedOutcome: 'UNVERIFIED_PATCH' as const, requireNoChangeAcceptance: false } : {}),
        lastVerifierReceipt: seq > 1 && !foreign ? kernelReceipt : red,
        currentReceiptRevisionHashes: { ...input.currentReceiptRevisionHashes, [red.receiptId]: candidate },
      })
    }
    assert.equal(withRed(0).finalOutcome, 'NO_CHANGE_REQUIRED', 'older red was superseded')
    assert.equal(withRed(2, { foreign: true }).finalOutcome, 'NO_CHANGE_REQUIRED', 'a different session cannot veto')
    assert.deepEqual(withRed(2).requiredVerifierFailure, { command: VERIFIER, exitCode: 1 })
    assert.equal(withRed(0, { checkOnly: true }).finalOutcome, 'UNVERIFIED_PATCH', 'an older red cannot fail a current check')
    assert.equal(withRed(2, { checkOnly: true, foreign: true }).finalOutcome, 'UNVERIFIED_PATCH', 'a foreign red cannot fail a current check')
    const failedCheck = withRed(2, { checkOnly: true })
    assert.equal(failedCheck.finalOutcome, 'AGENT_FAILURE')
    assert.deepEqual(failedCheck.requiredVerifierFailure, { command: VERIFIER, exitCode: 1 })
    const untrusted = kernel.completion.decide({ ...input, verifierEvidenceErrors: ['receipt owner missing'] })
    assert.equal(untrusted.allowed, false)
    assert.equal(untrusted.finalOutcome, 'UNVERIFIED_PATCH')
    // Same real passing command on the same bytes, but no evidence for the requested case.
    const { target: _case, ...ordinaryPass } = receipt
    service.refreshPrivateEvidence({
      proof: { compliant: false }, allowPartialEvidence: true,
      receipts: [ordinaryPass], candidate_sha: candidate, has_mutation: false,
    })
    const unrelated = kernel.completion.decide(input)
    assert.equal(unrelated.allowed, false)
    assert.equal(unrelated.finalOutcome, 'UNVERIFIED_PATCH')
    assert.match(unrelated.reason, /acceptance/)
  }
}

test('P2-3 positive: a relevance-bound witness certifies VERIFIED_COMPLETE', t => checkPointWitness(t, true))
test('NO_CHANGE_REQUIRED needs current, trusted evidence of the requested behavior', t => checkPointWitness(t, false))
test('a constant answer passing a requested case cannot verify a broader repair', t => checkPointWitness(t, true, true))

test('P1-3: documentation admission retains its required goal and target provenance', t => {
  const { root, contract } = fixture([GOAL, DOC_GOAL, 'Requirements:', `- \`${VERIFIER}\` must pass.`].join('\n'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const docs = contract.acceptance.find(item => item.description === DOC_GOAL)!
  assert.equal(docs.required, true)
  assert.equal(docs.verification_strategy, ADVISORY_DOC_STRATEGY)
  assert.ok(contract.provenance.records.some(record => record.ref.startsWith('babel:advisory-doc-goal:v1:')))
  assert.deepEqual(advisoryDocsTargetErrors(contract.acceptance), [])
})

test('P1-2: a public-surface rename is a preservation violation', t => {
  const task = [GOAL, 'Do not change public APIs.', 'Requirements:', `- \`${VERIFIER}\` must pass.`].join('\n')
  const { root, contract } = fixture(task)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.equal(hasPublicApiPreservationClause(task), true)
  const frozen = publicApiPreservationViolation({ records: contract.provenance.records, projectRoot: root })
  assert.equal(frozen, null, 'an unchanged surface satisfies the constraint')
  const before = computePublicApiSurface(root)!
  assert.ok(before.files['src/parser.js']!.includes('name:parseMinus'))
  writeFileSync(join(root, 'src', 'parser.js'),
    'export function parseSum(a, b) { return a + b; }\nexport function subtract(a, b) { return a - b; }\n')
  assert.match(
    publicApiPreservationViolation({ records: contract.provenance.records, projectRoot: root }) ?? '',
    /public API surface changed/,
  )
})

test('P1-2 control: no freeze is recorded without the preservation clause', t => {
  const { root, contract } = fixture(GOAL)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.equal(hasPublicApiPreservationClause(GOAL), false)
  assert.equal(publicApiPreservationViolation({ records: contract.provenance.records, projectRoot: root }), null)
  writeFileSync(join(root, 'src', 'parser.js'),
    'export function parseSum(a, b) { return a + b; }\nexport function subtract(a, b) { return a - b; }\n')
  assert.equal(publicApiPreservationViolation({ records: contract.provenance.records, projectRoot: root }), null)
})

for (const [label, readme] of [
  ['relevant prose', '# Parser\n\nUsage: parseSum adds two numbers.\n'],
  ['unrelated prose', '# Parser\n\nProject license information.\n'],
  ['missing document', undefined],
] as const) {
  test(`P1-3: ${label} cannot satisfy an obligation with only a code verifier`, async t => {
    const task = [GOAL, DOC_GOAL, 'Requirements:', `- \`${VERIFIER}\` must pass.`].join('\n')
    const { root, contract } = fixture(task, readme === undefined ? {} : { readme })
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const docs = contract.acceptance.find(item => item.description === DOC_GOAL)
    assert.equal(docs?.required, true)

    const sessionId = 'round2-multigoal'
    const owner = chatVerifierOwner({
      projectRoot: root,
      sessionId,
      taskId: contract.task_id,
      contractHash: contract.contract_hash,
    })
    assert.ok(owner)
    const requiredVerifiers = chatVerifierRequirements(owner, [VERIFIER], contract.user_request, root)
    const receipt = await captureChatVerifierReceipt({
      projectRoot: root,
      command: VERIFIER,
      exitCode: 0,
      summary: 'parseSum passed',
      stdout: TAP,
      mutationPaths: ['src/parser.js', 'README.md'],
      executionContext: requiredVerifiers[0]!.executionContext,
      execution: { working_directory: '.', environment_policy: 'host-process' },
    })
    assert.ok(receipt)
    receipt.order = { sessionId, seq: 1 }
    const candidate = resolveGovernedCriterionCandidateRevisionSha(root, receipt)
    assert.ok(candidate)
    const service = createCriterionCompletionServiceV1(() => ({ contract, runId: sessionId, projectRoot: root }))
    service.refreshPrivateEvidence({
      proof: { compliant: true },
      receipts: [receipt],
      candidate_sha: candidate,
      has_mutation: true,
    })
    const documentEvidence = service.reportAdvisoryEvidence().find(item => item.requirement_id === docs.id)
    assert.ok(documentEvidence?.required)
    assert.ok(documentEvidence.status === 'missing' || documentEvidence.status === 'unknown')
    const prepared = prepareKernelVerifierInput(receipt, [receipt])
    const kernelReceipt = prepared.executedVerifierLedger?.[0] as ExecutorVerifierReceipt | undefined
    assert.ok(kernelReceipt)
    const decision = createExecutorKernel('chat').completion.decide({
      mode: 'chat',
      requestedOutcome: 'VERIFIED_COMPLETE',
      hasWrite: true,
      verificationPolicy: 'none',
      toolCallLog: [],
      proof: { compliant: true },
      acceptance: service.currentRequest(),
      requiredVerifierCommands: [VERIFIER],
      requiredVerifiers,
      verifierOwner: owner,
      lastVerifierReceipt: prepared.lastVerifierReceipt ?? kernelReceipt,
      executedVerifierLedger: prepared.executedVerifierLedger ?? [kernelReceipt],
      verifierEvidenceErrors: prepared.verifierEvidenceErrors,
      currentReceiptRevisionHashes: kernelReceipt.receiptId ? { [kernelReceipt.receiptId]: candidate } : {},
      currentWorkspaceRevisionHash: candidate,
    })
    assert.equal(decision.allowed, false, JSON.stringify(decision))
    assert.equal(decision.finalOutcome, 'UNVERIFIED_PATCH', JSON.stringify(decision))
  })
}

test('P1-2: the same constraint without a Requirements section is not unsatisfiable prose', t => {
  const task = [GOAL, 'Do not change public APIs.'].join('\n')
  const { root, contract } = fixture(task)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const constraint = contract.acceptance.find(item => /Do not change public APIs/.test(item.description))
  assert.ok(constraint, 'the constraint stays recorded')
  assert.equal(constraint.required, false, 'it is enforced by the frozen surface, not by prose')
  assert.equal(publicApiPreservationViolation({ records: contract.provenance.records, projectRoot: root }), null)
})

test('final revision: byte-inspected no-change requires a current witness', t => {
  const { root } = fixture(GOAL)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const hash = hashFinalRevisionFile(root, 'src/parser.js')
  assert.ok(hash)
  const inspection = {
    tool: 'read_file',
    target: 'src/parser.js',
    exit_code: 0,
    read_revision_hash: hash,
  }
  const toolCallLog = [inspection]

  assert.equal(chatFinalRevisionRequiredForChat({
    projectRoot: root, ambientReadOnly: false, toolCallLog,
  }), true)
  assert.equal(chatFinalRevisionRequiredForChat({
    projectRoot: root, ambientReadOnly: true, toolCallLog,
  }), false, 'ambient read-only keeps its approved opt-out')
  assert.equal(chatFinalRevisionRequiredForChat({
    projectRoot: root, ambientReadOnly: false, toolCallLog: [],
  }), false, 'text-only turns do not require byte-witness proof')

  const witness = chatFinalRevisionWitness(root, toolCallLog)
  assert.ok(witness)
  assert.equal(witness.status, 'verified')
  const current = createExecutorKernel('chat').completion.decide({
    mode: 'chat',
    requestedOutcome: 'NO_CHANGE_REQUIRED',
    hasWrite: false,
    verificationPolicy: 'required',
    toolCallLog,
    finalRevision: witness,
    finalRevisionRequired: true,
  })
  assert.equal(current.allowed, true, JSON.stringify(current))
  assert.equal(current.finalOutcome, 'NO_CHANGE_REQUIRED', JSON.stringify(current))

  writeFileSync(join(root, 'src', 'parser.js'),
    'export function parseSum(a, b) { return a * b; }\nexport function parseMinus(a, b) { return a - b; }\n')
  const stale = chatFinalRevisionWitness(root, toolCallLog)
  assert.ok(stale)
  assert.equal(stale.status, 'stale')
  const downgraded = createExecutorKernel('chat').completion.decide({
    mode: 'chat',
    requestedOutcome: 'NO_CHANGE_REQUIRED',
    hasWrite: false,
    verificationPolicy: 'required',
    toolCallLog,
    finalRevision: stale,
    finalRevisionRequired: true,
  })
  assert.equal(downgraded.allowed, false, JSON.stringify(downgraded))
  assert.equal(downgraded.finalOutcome, 'UNVERIFIED_PATCH', JSON.stringify(downgraded))
})

test('P2 containment: an outside documentation path is never admitted or read', t => {
  const task = [GOAL, 'Update ../outside.md so the example shows parseSum usage.'].join('\n')
  const { root, contract } = fixture(task)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const outside = contract.acceptance.find(item => /outside\.md/.test(item.description))
  assert.ok(outside)
  assert.equal(outside.required, true, 'an escaping target stays a required (non-advisory) obligation')

  for (const strategy of [
    ADVISORY_DOC_STRATEGY,
    'advisory documentation goal (recorded; mechanically checked at completion)',
  ]) {
    const violations = advisoryDocsTargetErrors([{ ...outside, verification_strategy: strategy }])
    assert.match(violations.join('\n'), /escapes the project root/)
  }
})
