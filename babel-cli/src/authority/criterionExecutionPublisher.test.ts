import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { sha256Canonical } from '../acceptance/canonical.js'
import { inferTaskAcceptance } from '../agent/taskAcceptanceMeaning.js'
import { ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX } from '../agent/taskAcceptanceExecutableBinding.js'
import { POINT_TARGET_PREFIX } from '../agent/pointVerifierWitness.js'
import { buildTaskContractV1, freezeTaskContract } from '../agent/taskContract.js'
import { resolveLiveSessionAuthority } from '../agent/liveSessionBridge.js'
import {
  bindChatVerifierReceipt,
  resolveGovernedCriterionCandidateRevisionSha,
} from '../evidence/chatRevisionBinding.js'
import {
  createCriterionCompletionServiceV1,
  evaluateCriterionCompletionV1,
} from './criterionCompletion.js'

const NPM_VERIFIER_ID = 'verifier:npm'
const NPM_ARGV = ['test']

function npmTestRequirement(id: string, description: string, type: 'unit_test' | 'custom' = 'unit_test') {
  return {
    id,
    description,
    type,
    required: true,
    verification_strategy: 'Run npm test on the fixture.',
    verification: {
      kind: 'unit_test',
      verifier_id: NPM_VERIFIER_ID,
      executable_id: 'npm',
      argv: NPM_ARGV,
      command_hash: sha256Canonical({ executable_id: 'npm', argv: NPM_ARGV }),
    },
  }
}

const GOVERNED_EXECUTION = {
  working_directory: '.',
  environment_policy: 'host-process',
} as const

test('an explicit command criterion accepts a count-less script receipt but not a defined zero', async t => {
  const { root, service, receipt, request } = await fixtureWithAcceptance(t, [
    npmTestRequirement('acceptance:npm', '`npm test` must pass.'),
  ])
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const candidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  const countLess = { ...receipt } as Partial<typeof receipt>
  delete countLess.tests_total
  delete countLess.tests_passed
  delete countLess.tests_failed
  delete countLess.tests_skipped
  service.refreshPrivateEvidence({
    proof: { compliant: false }, allowPartialEvidence: true,
    receipt: countLess as typeof receipt, candidate_sha: candidate, has_mutation: true,
  })
  const result = evaluateCriterionCompletionV1(request)
  assert.deepEqual(result.satisfied_requirements, ['acceptance:npm'],
    'a plain script check behind the explicit command reports no runner counts')

  const zero = { ...countLess, tests_total: 0, tests_passed: 0, tests_failed: 0, tests_skipped: 0 }
  service.refreshPrivateEvidence({
    proof: { compliant: false }, allowPartialEvidence: true,
    receipt: zero as typeof receipt, candidate_sha: candidate, has_mutation: true,
  })
  const zeroResult = evaluateCriterionCompletionV1(service.currentRequest()!)
  assert.deepEqual(zeroResult.satisfied_requirements, [], 'a runner that executed nothing still fails')
})

test('command-only fallback compares command case exactly without requiring lowercase prose', async t => {
  const { root, service, receipt, request } = await fixtureWithAcceptance(t, [
    npmTestRequirement('acceptance:wrong-case', '`npm Test` must PASS.'),
    npmTestRequirement('acceptance:exact-case', '`npm test` must PASS.'),
  ])
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const candidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  service.refreshPrivateEvidence({
    proof: { compliant: false }, allowPartialEvidence: true,
    receipt, candidate_sha: candidate, has_mutation: true,
  })
  const result = evaluateCriterionCompletionV1(request)
  assert.deepEqual(result.satisfied_requirements, ['acceptance:exact-case'])
  assert.deepEqual(result.missing_requirements, ['acceptance:wrong-case'])
})

async function npmTestReceipt(root: string, mutationPaths: string[], exitCode = 0, target?: string) {
  const boundReceipt = await bindChatVerifierReceipt({
    projectRoot: root,
    command: 'npm test',
    exit_code: exitCode,
    summary: exitCode === 0 ? 'ok' : 'failed',
    mutationPaths,
    structured: {
      verifierId: NPM_VERIFIER_ID,
      authoritySource: 'built_in_runner',
      executable: 'npm',
      args: ['test'],
    },
    execution: { ...GOVERNED_EXECUTION, ...(target ? { target } : {}) },
  })
  return {
    ...boundReceipt,
    tests_total: 1,
    tests_passed: exitCode === 0 ? 1 : 0,
    tests_failed: exitCode === 0 ? 0 : 1,
    tests_skipped: 0,
  }
}

test('a zero-exit all-skipped test receipt is not criterion evidence', async t => {
  const { root, service, receipt, request } = await fixtureWithAcceptance(t, [
    npmTestRequirement('acceptance:npm', 'npm test passes'),
    {
      id: 'acceptance:verify', description: 'npm run verify passes', type: 'unit_test', required: true,
      verification_strategy: 'Run npm run verify.',
      verification: {
        kind: 'unit_test', verifier_id: NPM_VERIFIER_ID, executable_id: 'npm', argv: ['run', 'verify'],
        command_hash: sha256Canonical({ executable_id: 'npm', argv: ['run', 'verify'] }),
      },
    },
  ])
  const skipped = { ...receipt, tests_total: 1, tests_passed: 0, tests_failed: 0, tests_skipped: 1 }
  const beta = await bindChatVerifierReceipt({
    projectRoot: root, command: 'npm run verify', exit_code: 0, summary: '1/1 passed', mutationPaths: ['parser.ts'],
    structured: {
      verifierId: NPM_VERIFIER_ID, authoritySource: 'built_in_runner', executable: 'npm', args: ['run', 'verify'],
    }, execution: GOVERNED_EXECUTION,
  })
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const candidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  service.refreshPrivateEvidence({
    proof: { compliant: false }, allowPartialEvidence: true,
    receipts: [skipped, { ...beta, tests_total: 1, tests_passed: 1, tests_failed: 0, tests_skipped: 0 }],
    candidate_sha: candidate, has_mutation: true,
  })
  const result = evaluateCriterionCompletionV1(request)
  assert.equal(result.status, 'PARTIAL')
  assert.equal(result.verified, false)
  assert.deepEqual(result.satisfied_requirements, ['acceptance:verify'])
  assert.deepEqual(result.missing_requirements, ['acceptance:npm'])
})

test('a green runner reporting no passing tests cannot satisfy a command criterion', async t => {
  for (const counts of [
    { tests_total: 1, tests_passed: 0, tests_failed: 0, tests_skipped: 0 }, // all TODO
    { tests_total: 0, tests_passed: 0, tests_failed: 0, tests_skipped: 0 },
    { tests_total: 1, tests_passed: 0, tests_failed: 0, tests_skipped: 1 },
  ]) {
    const { root, service, receipt, request } = await fixtureWithAcceptance(t, [
      npmTestRequirement('acceptance:npm', 'npm test passes'),
    ])
    const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
    const candidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
    service.refreshPrivateEvidence({
      proof: { compliant: true }, allowPartialEvidence: true,
      receipt: { ...receipt, ...counts }, candidate_sha: candidate, has_mutation: true,
    })
    const result = evaluateCriterionCompletionV1(request)
    assert.equal(result.verified, false, JSON.stringify(counts))
    assert.deepEqual(result.satisfied_requirements, [], JSON.stringify(counts))
  }
})

test('a custom criterion bound to a test command requires executed-test counts', async t => {
  const { root, service, receipt, request } = await fixtureWithAcceptance(t, [
    npmTestRequirement('acceptance:custom-test', 'the focused behavior test passes', 'custom'),
  ])
  const { tests_total, tests_passed, tests_failed, tests_skipped, ...uncounted } = receipt
  void tests_total; void tests_passed; void tests_failed; void tests_skipped
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const candidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  service.refreshPrivateEvidence({
    proof: { compliant: false }, allowPartialEvidence: true,
    receipt: uncounted, candidate_sha: candidate, has_mutation: true,
  })
  const result = evaluateCriterionCompletionV1(request)
  assert.equal(result.verified, false)
  assert.deepEqual(result.satisfied_requirements, [])
  assert.deepEqual(result.missing_requirements, ['acceptance:custom-test'])
})

test('custom criteria bound to doctest or npx pytest require executed-test counts', async t => {
  const requirement = {
    id: 'acceptance:doctest', description: 'the doctest examples pass', type: 'custom' as const, required: true,
    verification_strategy: 'Run python -m doctest.',
    verification: {
      kind: 'custom', verifier_id: 'verifier:doctest', executable_id: 'python', argv: ['-m', 'doctest'],
      command_hash: sha256Canonical({ executable_id: 'python', argv: ['-m', 'doctest'] }),
    },
  }
  const npxRequirement = {
    id: 'acceptance:npx-pytest', description: 'the pytest suite passes', type: 'custom' as const, required: true,
    verification_strategy: 'Run npx pytest.',
    verification: {
      kind: 'custom', verifier_id: 'verifier:npx-pytest', executable_id: 'npx', argv: ['pytest'],
      command_hash: sha256Canonical({ executable_id: 'npx', argv: ['pytest'] }),
    },
  }
  const { root, service, request } = await fixtureWithAcceptance(t, [requirement, npxRequirement])
  const receipt = await bindChatVerifierReceipt({
    projectRoot: root, command: 'python -m doctest', exit_code: 0, summary: 'ok', mutationPaths: ['parser.ts'],
    structured: {
      verifierId: 'verifier:doctest', authoritySource: 'built_in_runner', executable: 'python', args: ['-m', 'doctest'],
    }, execution: GOVERNED_EXECUTION,
  })
  const npxReceipt = await bindChatVerifierReceipt({
    projectRoot: root, command: 'npx pytest', exit_code: 0, summary: 'ok', mutationPaths: ['parser.ts'],
    structured: {
      verifierId: 'verifier:npx-pytest', authoritySource: 'built_in_runner', executable: 'npx', args: ['pytest'],
    }, execution: GOVERNED_EXECUTION,
  })
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const candidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  service.refreshPrivateEvidence({
    proof: { compliant: false }, allowPartialEvidence: true,
    receipts: [receipt, npxReceipt], candidate_sha: candidate, has_mutation: true,
  })
  const result = evaluateCriterionCompletionV1(request)
  assert.equal(result.verified, false)
  assert.deepEqual(result.satisfied_requirements, [])
  assert.deepEqual(result.missing_requirements, ['acceptance:doctest', 'acceptance:npx-pytest'])
})

async function fixtureWithAcceptance(
  t: TestContext,
  acceptance: ReturnType<typeof buildTaskContractV1>['acceptance'],
) {
  const root = mkdtempSync(join(tmpdir(), 'babel-criterion-publish-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'parser.ts'), 'export const v = 1;\n')
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'fixture', scripts: { test: 'node -e "process.exit(0)"' } }),
  )
  const contract = freezeTaskContract(buildTaskContractV1({
    mode: 'chat',
    user_request: 'Fix the fixture and run npm test.',
    acceptance,
  }))
  const owner = { contract, runId: 'publish-run', projectRoot: root }
  const service = createCriterionCompletionServiceV1(() => owner)
  const receipt = await npmTestReceipt(root, ['parser.ts'])
  assert.ok(receipt)
  return { root, service, receipt, request: service.currentRequest()! }
}

test('governed chat execution publishes criterion evidence only for dispatched frozen checks', async t => {
  const { root, service, receipt, request } = await fixtureWithAcceptance(t, [
    npmTestRequirement('acceptance:npm', 'npm test passes'),
  ])
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const candidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  service.refreshPrivateEvidence({
    proof: { compliant: true },
    receipt,
    candidate_sha: candidate,
    has_mutation: true,
  })
  const result = evaluateCriterionCompletionV1(request)
  assert.equal(result.verified, true, JSON.stringify(result))
  assert.equal(result.status, 'VERIFIED')
})

test('completion recognizes the two structured assertion-witness target families', async t => {
  const targetDigest = 'a'.repeat(64)
  const semanticRequirement = (id: string, description: string, target: string) => ({
    id,
    description,
    type: 'custom' as const,
    required: true,
    verification_strategy: 'A frozen assertion-specific witness is bound to this behavior.',
    verification: {
      kind: 'unit_test',
      verifier_id: NPM_VERIFIER_ID,
      executable_id: 'npm',
      argv: NPM_ARGV,
      command_hash: sha256Canonical({ executable_id: 'npm', argv: NPM_ARGV }),
      target,
    },
  })
  const requirements = [
    semanticRequirement('acceptance:point', 'parseSum(2, 3) returns 5', `${POINT_TARGET_PREFIX}${targetDigest}`),
    semanticRequirement('acceptance:assertion', "formatLabel('red') returns 'RED'", `${ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX}${targetDigest}`),
  ]
  for (const requirement of requirements) {
    const { root, service, request } = await fixtureWithAcceptance(t, [requirement])
    const receipt = await npmTestReceipt(root, ['parser.ts'], 0, requirement.verification.target)
    const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
    const candidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
    service.refreshPrivateEvidence({ proof: { compliant: true }, receipt, candidate_sha: candidate, has_mutation: true })

    const result = evaluateCriterionCompletionV1(request)
    assert.equal(result.status, 'VERIFIED', requirement.id)
    assert.equal(result.verified, true, requirement.id)
    assert.deepEqual(result.satisfied_requirements, [requirement.id])
  }
  const { root, service, request, receipt } = await fixtureWithAcceptance(t, [
    ...requirements,
    npmTestRequirement('acceptance:npm', 'npm test passes'),
  ])
  const empty = evaluateCriterionCompletionV1(request)
  assert.deepEqual(empty.criterion_results?.map(item => item.proof_plan),
    ['run_frozen_verifier', 'run_frozen_verifier', 'run_frozen_verifier'])
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const candidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  service.refreshPrivateEvidence({ proof: { compliant: true }, receipt, candidate_sha: candidate, has_mutation: true })
  const aggregate = evaluateCriterionCompletionV1(request)
  assert.equal(aggregate.status, 'PARTIAL')
  assert.deepEqual(aggregate.criterion_results?.map(item => [item.status, item.proof_plan]), [
    ['missing', 'run_frozen_verifier'],
    ['missing', 'run_frozen_verifier'],
    ['satisfied', 'none'],
  ])
})

test('a designated semantic command link without a structured witness cannot certify behavior', async t => {
  const linkedSemantic = {
    id: 'acceptance:behavior',
    description: 'parseSum(2, 3) returns 5',
    type: 'custom' as const,
    required: true,
    verification_strategy: 'The task explicitly designates the exact frozen command as evidence for this criterion: parseSum(2, 3) returns 5',
    verification: {
      kind: 'unit_test',
      verifier_id: NPM_VERIFIER_ID,
      executable_id: 'npm',
      argv: NPM_ARGV,
      command_hash: sha256Canonical({ executable_id: 'npm', argv: NPM_ARGV }),
    },
  }
  const { root, service, receipt } = await fixtureWithAcceptance(t, [
    linkedSemantic,
    npmTestRequirement('acceptance:npm', 'npm test passes'),
  ])
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const candidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  service.refreshPrivateEvidence({ proof: { compliant: true }, receipt, candidate_sha: candidate, has_mutation: true })

  const result = evaluateCriterionCompletionV1(service.currentRequest())
  assert.equal(result.status, 'PARTIAL')
  assert.equal(result.verified, false)
  assert.deepEqual(result.satisfied_requirements, ['acceptance:npm'])
  assert.deepEqual(result.missing_requirements, ['acceptance:behavior'])
})

test('a designated preservation strategy without a structured witness cannot certify behavior', async t => {
  const preservedSemantic = {
    id: 'acceptance:preserved-behavior',
    description: 'Preserve parseSum(2, 3) returning 5',
    type: 'custom' as const,
    required: true,
    verification_strategy: 'The task text designates npm test as the regression witness for this preservation requirement; the already-present regression tests must stay unchanged and pass on the candidate revision.',
    verification: {
      kind: 'unit_test',
      verifier_id: NPM_VERIFIER_ID,
      executable_id: 'npm',
      argv: NPM_ARGV,
      command_hash: sha256Canonical({ executable_id: 'npm', argv: NPM_ARGV }),
    },
  }
  const { root, service, receipt } = await fixtureWithAcceptance(t, [
    preservedSemantic,
    npmTestRequirement('acceptance:npm', 'npm test passes'),
  ])
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const candidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  service.refreshPrivateEvidence({ proof: { compliant: true }, receipt, candidate_sha: candidate, has_mutation: true })

  const result = evaluateCriterionCompletionV1(service.currentRequest())
  assert.equal(result.status, 'PARTIAL')
  assert.equal(result.verified, false)
  assert.deepEqual(result.satisfied_requirements, ['acceptance:npm'])
  assert.deepEqual(result.missing_requirements, ['acceptance:preserved-behavior'])
})

test('an unrelated green suite cannot certify the designated preservation behavior at completion', async t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-unrelated-preservation-proof-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, 'test'), { recursive: true })
  writeFileSync(join(root, 'src/page.js'), 'export function paginate(items, offset, limit) { return []; }\n')
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'unrelated-green-preservation', type: 'module', scripts: { test: 'node --test' },
  }))
  writeFileSync(join(root, 'test/page-cli.test.mjs'), [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "test('unrelated arithmetic', () => assert.equal(2 + 2, 4))",
    '',
  ].join('\n'))
  const task = [
    'Fix the final-page regression in src/page.js: the CLI currently discards any requested page whose end reaches the array length. For the frozen cases, CLI output must equal items.slice(offset, offset + limit), including partial and exact full final pages; offsets at or beyond the length and empty input produce []; order and JSON-only CLI output stay unchanged. The pagination regression tests are already present in test/page-cli.test.mjs. Preserve the CLI interface and JSON item order. Make the smallest source change and run tests using: npm test. Do not edit regression tests or unrelated files.',
    '',
    'Requirements:',
    '- `npm test` must pass.',
  ].join('\n')
  const authority = resolveLiveSessionAuthority({
    mode: 'chat', task, projectRoot: root, projectTestCommands: ['npm test'],
  })
  const contract = authority.taskContract
  const semantic = contract.acceptance.find(item => item.description.includes('final-page regression'))
  const commandOnly = contract.acceptance.find(item => item.description === '`npm test` must pass.')
  assert.ok(semantic && commandOnly)
  assert.equal(semantic.verification.verifier_id, NPM_VERIFIER_ID)
  assert.equal(commandOnly.verification.verifier_id, NPM_VERIFIER_ID)

  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const npmCli = process.env.npm_execpath
  const execution = spawnSync(npmCli ? process.execPath : (process.platform === 'win32' ? 'cmd.exe' : 'npm'),
    npmCli ? [npmCli, 'test'] : (process.platform === 'win32' ? ['/d', '/s', '/c', 'npm test'] : ['test']), {
    cwd: root, encoding: 'utf8', timeout: 20_000, env,
  })
  assert.ifError(execution.error)
  assert.equal(execution.status, 0, execution.stderr)
  assert.match(`${execution.stdout}\n${execution.stderr}`, /(?:ℹ|#) tests 1/)
  const receipt0 = await bindChatVerifierReceipt({
    projectRoot: root, command: 'npm test', exit_code: 0, summary: '1 unrelated test passed',
    mutationPaths: ['src/page.js'],
    structured: {
      verifierId: NPM_VERIFIER_ID, authoritySource: 'built_in_runner', executable: 'npm', args: ['test'],
    },
    execution: GOVERNED_EXECUTION,
  })
  const receipt = { ...receipt0, tests_total: 1, tests_passed: 1, tests_failed: 0, tests_skipped: 0 }
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const candidate = RevisionManager.computeRevisionSync(root, ['src/page.js']).compositeTreeHash
  const runId = 'unrelated-preservation-finalization'
  const service = createCriterionCompletionServiceV1(() => ({ contract, runId, projectRoot: root }))
  service.refreshPrivateEvidence({ proof: { compliant: true }, receipt, candidate_sha: candidate, has_mutation: true })
  const result = evaluateCriterionCompletionV1(service.currentRequest())

  assert.equal(result.verified, false, JSON.stringify(result))
  assert.equal(result.status, 'PARTIAL')
  assert.deepEqual(result.satisfied_requirements, [commandOnly.id])
  assert.deepEqual(result.missing_requirements, [semantic.id])
})

test('independently dispatched evidence remains reportable while aggregate proof lacks another criterion', async t => {
  const behavior = {
    id: 'acceptance:behavior',
    description: 'parseSum(2, 3) returns 5',
    type: 'custom' as const,
    required: true,
    verification_strategy: 'No exact executable verifier was frozen for this behavior.',
    verification: { kind: 'custom' as const, verifier_id: 'meaning:behavior' },
  }
  const { root, service, receipt, request } = await fixtureWithAcceptance(t, [
    behavior,
    npmTestRequirement('acceptance:npm', 'npm test passes'),
  ])
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const candidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  service.refreshPrivateEvidence({
    proof: { compliant: false }, allowPartialEvidence: true,
    receipt, candidate_sha: candidate, has_mutation: true,
  })

  const result = evaluateCriterionCompletionV1(request)
  assert.equal(result.status, 'PARTIAL')
  assert.equal(result.verified, false)
  assert.deepEqual(result.satisfied_requirements, ['acceptance:npm'])
  assert.deepEqual(result.missing_requirements, ['acceptance:behavior'])
  assert.deepEqual(result.criterion_results?.map(item => [item.requirement_id, item.status]), [
    ['acceptance:behavior', 'missing'],
    ['acceptance:npm', 'satisfied'],
  ])
  assert.equal(result.criterion_results?.[0]?.proof_plan, 'propose_focused_check')
  assert.equal(result.criterion_results?.[1]?.proof_plan, 'none')
})

test('a later red attempt prevents an earlier green receipt from reporting the criterion satisfied', async t => {
  const { root, service, request } = await fixtureWithAcceptance(t, [
    npmTestRequirement('acceptance:npm', 'npm test passes'),
  ])
  const green = await npmTestReceipt(root, ['parser.ts'], 0)
  const red = await npmTestReceipt(root, ['parser.ts'], 1)
  assert.ok(green && red)
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const candidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  service.refreshPrivateEvidence({
    proof: { compliant: false }, allowPartialEvidence: true,
    receipts: [
      { ...green, order: { sessionId: 'publish-run', seq: 10 } },
      { ...red, order: { sessionId: 'publish-run', seq: 11 } },
    ],
    candidate_sha: candidate, has_mutation: true,
  })

  const result = evaluateCriterionCompletionV1(request)
  assert.equal(result.verified, false)
  assert.equal(result.criterion_results?.[0]?.status, 'missing', JSON.stringify(result))
  assert.deepEqual(result.criterion_results?.[0]?.evidence_refs, [])
})

test('argv matching preserves quoted verifier arguments containing spaces', async t => {
  const root = mkdtempSync(join(tmpdir(), 'babel-criterion-spaced-argv-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'parser.ts'), 'export const v = 1;\n')
  mkdirSync(join(root, 'test files'), { recursive: true })
  writeFileSync(join(root, 'test files', 'parser.test.mjs'), 'export {};\n')
  const command = 'node --test "test files/parser.test.mjs"'
  const argv = ['--test', 'test files/parser.test.mjs']
  const requirement = {
    id: 'acceptance:spaced-node-test',
    description: '`node --test "test files/parser.test.mjs"` must pass.',
    type: 'unit_test' as const,
    required: true,
    verification_strategy: 'Run the exact targeted Node test.',
    verification: {
      kind: 'unit_test' as const,
      verifier_id: 'verifier:node',
      executable_id: 'node',
      argv,
      command_hash: sha256Canonical({ executable_id: 'node', argv }),
      working_directory: '.',
      environment_policy: 'host-process',
    },
  }
  const contract = freezeTaskContract(buildTaskContractV1({
    mode: 'chat', user_request: 'Fix parser behavior.', acceptance: [requirement],
  }))
  const service = createCriterionCompletionServiceV1(() => ({ contract, runId: 'spaced-argv', projectRoot: root }))
  const boundReceipt = await bindChatVerifierReceipt({
    projectRoot: root, command, exit_code: 0, summary: '1/1 passed', mutationPaths: ['parser.ts'],
    structured: {
      verifierId: 'verifier:node', authoritySource: 'built_in_runner', executable: 'node', args: argv,
    },
    execution: GOVERNED_EXECUTION,
  })
  const receipt = { ...boundReceipt, tests_total: 1, tests_passed: 1, tests_failed: 0, tests_skipped: 0 }
  assert.ok(receipt)
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const candidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  service.refreshPrivateEvidence({ proof: { compliant: true }, receipt, candidate_sha: candidate, has_mutation: true })
  assert.equal(evaluateCriterionCompletionV1(service.currentRequest()).verified, true)
  service.refreshPrivateEvidence({
    proof: { compliant: true },
    receipt: { ...receipt, command: 'node --test other.mjs' },
    candidate_sha: candidate,
    has_mutation: true,
  })
  assert.equal(evaluateCriterionCompletionV1(service.currentRequest()).verified, false,
    'a passing receipt with argv inconsistent with its recorded command is rejected')
})

test('unresolved inferred acceptance stays fail-closed despite a green npm test receipt', async t => {
  const task = 'Investigate why parser_test fails and fix it.'
  const meaning = inferTaskAcceptance(task)
  assert.equal(meaning.unresolved, true)
  const { root, service, receipt, request } = await fixtureWithAcceptance(t, meaning.criteria)
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const candidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  service.refreshPrivateEvidence({
    proof: { compliant: true },
    receipt,
    candidate_sha: candidate,
    has_mutation: true,
  })
  const result = evaluateCriterionCompletionV1(request)
  assert.equal(result.verified, false)
  assert.equal(result.status, 'UNVERIFIED')
})

test('an unrelated green verifier cannot manufacture criterion evidence', async t => {
  const { root, service, request } = await fixtureWithAcceptance(t, [
    npmTestRequirement('acceptance:npm', 'npm test passes'),
  ])
  const lint = await bindChatVerifierReceipt({
    projectRoot: root,
    command: 'npm run lint',
    exit_code: 0,
    summary: 'ok',
    mutationPaths: ['parser.ts'],
    structured: {
      verifierId: 'verifier:npm',
      authoritySource: 'built_in_runner',
      executable: 'npm',
      args: ['run', 'lint'],
    },
  })
  assert.ok(lint)
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const candidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  service.refreshPrivateEvidence({
    proof: { compliant: true },
    receipt: lint,
    candidate_sha: candidate,
    has_mutation: true,
  })
  assert.equal(evaluateCriterionCompletionV1(request).verified, false)
})

test('two distinct governed verifiers can satisfy separate required criteria', async t => {
  const { root, service, request } = await fixtureWithAcceptance(t, [
    npmTestRequirement('acceptance:npm', 'npm test passes'),
    {
      id: 'acceptance:build',
      description: 'npm run build passes',
      type: 'build' as const,
      required: true,
      verification_strategy: 'Run npm run build.',
      verification: {
        kind: 'build',
        verifier_id: 'verifier:npm',
        executable_id: 'npm',
        argv: ['run', 'build'],
        command_hash: sha256Canonical({ executable_id: 'npm', argv: ['run', 'build'] }),
        working_directory: '.',
        environment_policy: 'host-process',
      },
    },
  ])
  const testReceipt = await npmTestReceipt(root, ['parser.ts'])
  const buildReceipt = await bindChatVerifierReceipt({
    projectRoot: root,
    command: 'npm run build',
    exit_code: 0,
    summary: 'ok',
    mutationPaths: ['parser.ts'],
    structured: {
      verifierId: 'verifier:npm',
      authoritySource: 'built_in_runner',
      executable: 'npm',
      args: ['run', 'build'],
    },
    execution: GOVERNED_EXECUTION,
  })
  assert.ok(testReceipt && buildReceipt)
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const candidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  service.refreshPrivateEvidence({
    proof: { compliant: true },
    receipts: [testReceipt, buildReceipt],
    candidate_sha: candidate,
    has_mutation: true,
  })
  assert.equal(evaluateCriterionCompletionV1(request).verified, true)
})

test('multiple required criteria require every frozen check to have executed', async t => {
  const { root, service, request } = await fixtureWithAcceptance(t, [
    npmTestRequirement('acceptance:npm', 'npm test passes'),
    {
      id: 'acceptance:build',
      description: 'npm run build passes',
      type: 'build' as const,
      required: true,
      verification_strategy: 'Run npm run build.',
      verification: {
        kind: 'build',
        verifier_id: 'verifier:npm',
        executable_id: 'npm',
        argv: ['run', 'build'],
        command_hash: sha256Canonical({ executable_id: 'npm', argv: ['run', 'build'] }),
      },
    },
  ])
  const receipt = await npmTestReceipt(root, ['parser.ts'])
  assert.ok(receipt)
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const candidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  service.refreshPrivateEvidence({
    proof: { compliant: true },
    receipt,
    candidate_sha: candidate,
    has_mutation: true,
  })
  assert.equal(evaluateCriterionCompletionV1(request).verified, false)
})

test('a matched criterion remains reportable when a later criterion has no dispatch', async t => {
  const { root, service, receipt, request } = await fixtureWithAcceptance(t, [
    npmTestRequirement('acceptance:npm', 'npm test passes'),
    {
      ...npmTestRequirement('acceptance:missing', 'npm run lint passes'),
      verification: {
        ...npmTestRequirement('acceptance:missing', 'npm run lint passes').verification,
        argv: ['run', 'lint'],
        command_hash: sha256Canonical({ executable_id: 'npm', argv: ['run', 'lint'] }),
      },
    },
  ])
  // Keep the first check dispatchable and the later check unmatched.
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const candidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  let contentOpens = 0
  const originalOpen = fs.openSync
  const spy = t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    if (String(args[0]).endsWith('parser.ts')) contentOpens++
    return originalOpen(...args)
  })
  service.refreshPrivateEvidence({
    proof: { compliant: true }, receipt,
    candidate_sha: candidate, has_mutation: true,
  })
  spy.mock.restore()
  const result = evaluateCriterionCompletionV1(request)
  assert.equal(result.verified, false)
  assert.equal(result.status, 'PARTIAL')
  assert.deepEqual(result.satisfied_requirements, ['acceptance:npm'])
  assert.deepEqual(result.missing_requirements, ['acceptance:missing'])
  assert.ok(contentOpens > 0, 'the publisher checks the independently matched receipt revision')
})

test('non-compliant proof refresh does not publish criterion evidence', async t => {
  const { root, service, receipt, request } = await fixtureWithAcceptance(t, [
    npmTestRequirement('acceptance:npm', 'npm test passes'),
  ])
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const candidateSha = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  service.refreshPrivateEvidence({
    proof: { compliant: false },
    receipt,
    candidate_sha: candidateSha,
    has_mutation: true,
  })
  assert.equal(evaluateCriterionCompletionV1(request).verified, false)
})

test('a later non-compliant attempt clears an earlier advisory evidence snapshot', async t => {
  const { root, service, receipt, request } = await fixtureWithAcceptance(t, [
    npmTestRequirement('acceptance:npm', 'npm test passes'),
  ])
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const candidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  service.refreshPrivateEvidence({
    proof: { compliant: true }, receipt, candidate_sha: candidate, has_mutation: true,
  })
  assert.equal(service.reportAdvisoryEvidence()[0]?.status, 'satisfied')

  writeFileSync(join(root, 'parser.ts'), 'export const v = 2;\n')
  const changedCandidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  service.refreshPrivateEvidence({
    proof: { compliant: false }, receipt, candidate_sha: changedCandidate, has_mutation: true,
  })
  assert.equal(service.reportAdvisoryEvidence()[0]?.status, 'missing')
  assert.deepEqual(service.reportAdvisoryEvidence()[0]?.evidence_refs, [])
  assert.notEqual(evaluateCriterionCompletionV1(request).verified, true)
})

test('missing governed refresh leaves criterion evidence unverified', async t => {
  const { request } = await fixtureWithAcceptance(t, [
    npmTestRequirement('acceptance:npm', 'npm test passes'),
  ])
  const result = evaluateCriterionCompletionV1(request)
  assert.equal(result.verified, false)
  assert.equal(result.status, 'UNVERIFIED')
})

test('stale or mismatched revision cannot populate the private graph', async t => {
  const { root, service, receipt, request } = await fixtureWithAcceptance(t, [
    npmTestRequirement('acceptance:npm', 'npm test passes'),
  ])
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const candidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  service.refreshPrivateEvidence({
    proof: { compliant: true },
    receipt,
    candidate_sha: 'f'.repeat(64),
    has_mutation: true,
  })
  assert.equal(evaluateCriterionCompletionV1(request).verified, false)
  writeFileSync(join(root, 'parser.ts'), 'export const v = 2;\n')
  service.refreshPrivateEvidence({
    proof: { compliant: true },
    receipt,
    candidate_sha: candidate,
    has_mutation: true,
  })
  assert.equal(evaluateCriterionCompletionV1(request).verified, false)
})

test('publisher binds receipt revision when candidate matches verifier closure scope', async t => {
  const { root, service, request } = await fixtureWithAcceptance(t, [
    npmTestRequirement('acceptance:npm', 'npm test passes'),
  ])
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  writeFileSync(join(root, 'extra.mjs'), 'export const x = 1;\n')
  const mutationOnly = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  const closureRevision = RevisionManager.computeRevisionSync(root, ['extra.mjs', 'parser.ts']).compositeTreeHash
  const boundReceipt = await bindChatVerifierReceipt({
    projectRoot: root,
    command: 'npm test',
    exit_code: 0,
    summary: 'ok',
    mutationPaths: ['extra.mjs', 'parser.ts'],
    structured: {
      verifierId: NPM_VERIFIER_ID,
      authoritySource: 'built_in_runner',
      executable: 'npm',
      args: ['test'],
    },
  })
  const receipt = { ...boundReceipt, tests_total: 1, tests_passed: 1, tests_failed: 0, tests_skipped: 0 }
  assert.ok(receipt)
  service.refreshPrivateEvidence({
    proof: { compliant: true },
    receipt,
    candidate_sha: mutationOnly,
    has_mutation: true,
  })
  assert.equal(evaluateCriterionCompletionV1(request).verified, false)
  service.refreshPrivateEvidence({
    proof: { compliant: true },
    receipt,
    candidate_sha: closureRevision,
    has_mutation: true,
  })
  assert.equal(evaluateCriterionCompletionV1(request).verified, true)
})

test('post-verification workspace drift fails recheck even with a prior green receipt hash', async t => {
  const { root, service, receipt, request } = await fixtureWithAcceptance(t, [
    npmTestRequirement('acceptance:npm', 'npm test passes'),
  ])
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const atVerify = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  assert.equal(resolveGovernedCriterionCandidateRevisionSha(root, receipt), atVerify)
  service.refreshPrivateEvidence({
    proof: { compliant: true },
    receipt,
    candidate_sha: atVerify,
    has_mutation: true,
  })
  assert.equal(evaluateCriterionCompletionV1(request).verified, true)
  writeFileSync(join(root, 'parser.ts'), 'export const v = 99;\n')
  assert.equal(resolveGovernedCriterionCandidateRevisionSha(root, receipt), null)
  service.refreshPrivateEvidence({
    proof: { compliant: true },
    receipt,
    candidate_sha: atVerify,
    has_mutation: true,
  })
  assert.equal(evaluateCriterionCompletionV1(request).verified, false)
})

test('wrong working directory metadata cannot satisfy a frozen cwd-bound criterion', async t => {
  const { root, service, request } = await fixtureWithAcceptance(t, [
    {
      ...npmTestRequirement('acceptance:npm', 'npm test passes'),
      verification: {
        ...npmTestRequirement('acceptance:npm', 'npm test passes').verification,
        working_directory: 'subdir',
        environment_policy: 'host-process',
      },
    },
  ])
  mkdirSync(join(root, 'subdir'), { recursive: true })
  const receipt = await bindChatVerifierReceipt({
    projectRoot: root,
    command: 'npm test',
    exit_code: 0,
    summary: 'ok',
    mutationPaths: ['parser.ts'],
    structured: {
      verifierId: NPM_VERIFIER_ID,
      authoritySource: 'built_in_runner',
      executable: 'npm',
      args: ['test'],
    },
    execution: { working_directory: '.', environment_policy: 'host-process' },
  })
  assert.ok(receipt)
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const candidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  service.refreshPrivateEvidence({
    proof: { compliant: true },
    receipt,
    candidate_sha: candidate,
    has_mutation: true,
  })
  assert.equal(evaluateCriterionCompletionV1(request).verified, false)
})

test('failed verifier execution cannot publish passing criterion evidence', async t => {
  const { root, service, request } = await fixtureWithAcceptance(t, [
    npmTestRequirement('acceptance:npm', 'npm test passes'),
  ])
  const failed = await bindChatVerifierReceipt({
    projectRoot: root,
    command: 'npm test',
    exit_code: 1,
    summary: 'failed',
    mutationPaths: ['parser.ts'],
    structured: {
      verifierId: NPM_VERIFIER_ID,
      authoritySource: 'built_in_runner',
      executable: 'npm',
      args: ['test'],
    },
  })
  assert.ok(failed)
  const { RevisionManager } = await import('../evidence/revisionBoundReceipt.js')
  const candidate = RevisionManager.computeRevisionSync(root, ['parser.ts']).compositeTreeHash
  service.refreshPrivateEvidence({
    proof: { compliant: true },
    receipt: failed,
    candidate_sha: candidate,
    has_mutation: true,
  })
  assert.equal(evaluateCriterionCompletionV1(request).verified, false)
})
