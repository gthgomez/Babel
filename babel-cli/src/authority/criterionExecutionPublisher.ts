import { realpathSync } from 'node:fs'
import { singleProcessObservationCommand } from '../utils/processObservationRequest.js'
import { sha256Canonical } from '../acceptance/canonical.js'
import { matchingOutputLine } from '../agent/requested-output-line.js'
import { currentForegroundEffects } from '../agent/foregroundEffectReceipt.js'
import { hasKnownNonPassingTests } from '../agent/nativeTestResultCounts.js'
import { REQUESTED_LOCAL_EXECUTION_KIND } from '../agent/requestedLocalExecution.js'
import type { SessionEventLog } from '../agent/sessionEvents.js'
import { loadEffectLedgerWithDiagnostics } from '../executor/effectLedger.js'
import { buildAgentEndpointV1 } from '../agent/agentEndpoint.js'
import {
  canonicalCommandFromFrozenVerification,
  criterionExplicitlyNamesTrustedCommand,
  commandsMatchForExecutableBinding,
  ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX,
} from '../agent/taskAcceptanceExecutableBinding.js'
import { POINT_TARGET_PREFIX } from '../agent/pointVerifierWitness.js'
import {
  HOST_BEHAVIOR_WITNESS_TARGET_PREFIX, observeHostBehaviorWitness, witnessFromProvenance,
} from '../agent/hostBehaviorWitness.js'
import type { TaskContractV1 } from '../agent/taskContract.js'
import type { TaskModeHistoryV2 } from '../agent/taskAcceptanceRevision.js'
import {
  resolveGovernedCriterionCandidateRevisionSha,
  toRevisionBoundReceipt,
  type BoundChatVerifierReceipt,
} from '../evidence/chatRevisionBinding.js'
import {
  EvidenceGraph,
  type EvidenceNode,
} from '../evidence/evidenceGraph.js'
import type { TrustedExecutionAuthorityV1 } from './trustedExecutionSupervisor.js'
import { analyzeVerifierIdentity } from '../services/verifierIdentity.js'
import {
  buildCriterionReceiptEvidenceData,
  chatReceiptMatchesRequirement,
} from './criterionVerifierDispatch.js'

export const CHAT_CRITERION_VERIFIER_ENDPOINT_ID = 'verifier:chat-governed'
const FOREGROUND_OBSERVER_ID = 'observer:chat-governed-foreground'
const TEST_VERIFIER_FAMILIES = new Set([
  'npm-test', 'node-test', 'pytest', 'unittest', 'doctest', 'jest', 'vitest', 'mocha',
  'go-test', 'cargo-test', 'gradle-test', 'deno-test', 'dotnet-test', 'make-test',
  'npx-pytest', 'npx-ava', 'npx-tap', 'npx-uvu',
])

function chatCriterionVerifierEndpoint() {
  return buildAgentEndpointV1({
    endpoint_id: CHAT_CRITERION_VERIFIER_ENDPOINT_ID,
    identity: CHAT_CRITERION_VERIFIER_ENDPOINT_ID,
    harness: 'babel-chat',
    model: 'governed',
    provider: 'babel',
    capabilities: [
      'run_tests',
      'run_build',
      'run_lint',
      'run_typecheck',
      'run_local_command',
      'inspect_repository',
    ],
    location: 'local',
    execution_domain: 'isolated-verifier',
  })
}

function ensureGovernedVerifierAssignment(input: {
  supervisor: TrustedExecutionAuthorityV1
  runId: string
  contract: TaskContractV1
}): void {
  const endpoint = chatCriterionVerifierEndpoint()
  if (input.supervisor.read.get(input.runId, endpoint.endpoint_id)) return
  input.supervisor.assign({
    run_id: input.runId,
    task_id: input.contract.task_id,
    contract_hash: input.contract.contract_hash,
    role: 'verifier',
    endpoint,
  })
}

function buildCriterionReceiptNode(input: {
  requirement: TaskContractV1['acceptance'][number]
  bound: ReturnType<typeof toRevisionBoundReceipt>
  receipt: BoundChatVerifierReceipt
  repository: string
  runId: string
  contract: TaskContractV1
  candidateSha: string
}): EvidenceNode | null {
  if (!hasSoundReceiptBasis(input.requirement)) return null
  if (!input.bound) return null
  const data = buildCriterionReceiptEvidenceData(
    input.requirement,
    input.bound,
    input.receipt,
  )
  if (!data) return null
  return {
    id: `criterion:${input.requirement.id}`,
    type: 'verifier_receipt',
    data,
    parents: [],
    binding: {
      run_id: input.runId,
      task_id: input.contract.task_id,
      contract_hash: input.contract.contract_hash,
      repository: input.repository,
      base_sha: input.contract.base_sha,
      candidate_sha: input.candidateSha,
      requirement_id: input.requirement.id,
    },
    producer_role: 'verifier',
    producer_identity: {
      kind: 'agent_endpoint',
      endpoint_id: CHAT_CRITERION_VERIFIER_ENDPOINT_ID,
      role: 'verifier',
      execution_domain: 'isolated-verifier',
    },
  }
}

/**
 * A passing command receipt proves a criterion only when the criterion itself
 * asks for that command to pass, or admission froze an assertion-specific
 * relevance witness. A generic suite receipt cannot certify semantic prose
 * merely because the resolver reused the same command for both.
 */
function hasSoundReceiptBasis(requirement: TaskContractV1['acceptance'][number]): boolean {
  const command = canonicalCommandFromFrozenVerification(requirement.verification)
  const observation = command && singleProcessObservationCommand(requirement.description)
  if (command && (criterionExplicitlyNamesTrustedCommand(requirement.description, command) ||
      (observation && commandsMatchForExecutableBinding(observation, command)) ||
      commandOnlySuccessCriterion(requirement.description, command))) return true
  const target = requirement.verification.target
  return isProjectedWitnessTarget(target)
}

function isProjectedWitnessTarget(target: string | undefined): boolean {
  return target?.startsWith(POINT_TARGET_PREFIX) === true ||
    target?.startsWith(ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX) === true ||
    target?.startsWith(HOST_BEHAVIOR_WITNESS_TARGET_PREFIX) === true
}

function commandOnlySuccessCriterion(description: string, command: string): boolean {
  const text = description.trim()
  const successTail =
    /^\s+(?:must\s+|shall\s+)?(?:pass|passes|succeed|succeeds|exit(?:s)?(?:\s+with)?(?:\s+code)?\s*0)\.?$/i
  return [command, `\`${command}\``].some(prefix =>
    text.startsWith(prefix) && successTail.test(text.slice(prefix.length)),
  )
}

/** Only the projected case target can vary within one physical verifier receipt. */
function samePhysicalPointReceipt(left: BoundChatVerifierReceipt, right: BoundChatVerifierReceipt): boolean {
  const { target: leftTarget, ...leftPhysical } = left
  const { target: rightTarget, ...rightPhysical } = right
  return Boolean(left.receiptId) && left.receiptId === right.receiptId &&
    isProjectedWitnessTarget(leftTarget) && isProjectedWitnessTarget(rightTarget) &&
    JSON.stringify(leftPhysical) === JSON.stringify(rightPhysical)
}

function hasAdmissibleCriterionResult(
  requirement: TaskContractV1['acceptance'][number],
  receipt: BoundChatVerifierReceipt,
): boolean {
  if (receipt.exit_code !== 0 || (receipt.tests_failed ?? 0) > 0
    || (receipt.tests_failed !== undefined && !Number.isSafeInteger(receipt.tests_failed))) return false
  const isTestCriterion = requirement.type === 'unit_test'
    || requirement.type === 'integration_test'
    || requirement.type === 'e2e'
  const family = analyzeVerifierIdentity(receipt.command)?.family.toLowerCase() ?? ''
  if (family === 'make-test' && (receipt.tests_passed === undefined || receipt.tests_failed === undefined)) return false
  const isTestCommand = TEST_VERIFIER_FAMILIES.has(family) || family.startsWith('npm-run-test:')
  if (typeof receipt.tests_total === 'number' || typeof receipt.tests_skipped === 'number') {
    const total = receipt.tests_total
    const skipped = receipt.tests_skipped ?? 0
    if (total === undefined || !Number.isSafeInteger(total) || total < 0
      || !Number.isSafeInteger(skipped) || skipped < 0 || skipped > total) return false
    if (total > 0 && skipped >= total) return false
  }
  if (!isTestCriterion && !isTestCommand) {
    return true
  }
  if (hasKnownNonPassingTests(receipt)) return false
  const total = receipt.tests_total
  const skipped = receipt.tests_skipped ?? 0
  return typeof total === 'number' && Number.isFinite(total) && total > 0
    && Number.isFinite(skipped) && skipped >= 0 && skipped < total
}

function publishForegroundObservations(input: {
  graph: EvidenceGraph
  supervisor: TrustedExecutionAuthorityV1
  contract: TaskContractV1
  runId: string
  projectRoot: string
  runDir: string
  log: SessionEventLog
  history?: TaskModeHistoryV2
  amendments?: readonly string[]
  candidateSha: string | null
}): string | null {
  if (input.log.session_id !== input.runId || !input.contract.acceptance.some(item => item.required &&
      item.verification.kind === REQUESTED_LOCAL_EXECUTION_KIND)) return null
  const ledger = loadEffectLedgerWithDiagnostics(input.runDir)
  if (ledger.malformedLines > 0) return null
  const repository = realpathSync.native(input.projectRoot)
  // Snapshot-only output remains an observation. Publication requires bytes
  // captured from the authorized child and the same settled effect record.
  const receipts = currentForegroundEffects(repository, input.contract, input.log, ledger.records, input.history, input.amendments)
    .filter(receipt => receipt.output === undefined || receipt.output.source !== undefined)
  const candidate = input.candidateSha ?? receipts.at(-1)?.post_revision
  if (!candidate || !receipts.length) return null
  const executionDomain = 'governed-foreground-observation'
  if (!input.supervisor.read.get(input.runId, FOREGROUND_OBSERVER_ID)) input.supervisor.assign({
    run_id: input.runId, task_id: input.contract.task_id, contract_hash: input.contract.contract_hash,
    role: 'observer',
    endpoint: buildAgentEndpointV1({
      endpoint_id: FOREGROUND_OBSERVER_ID, identity: FOREGROUND_OBSERVER_ID, harness: 'babel-chat',
      model: 'governed', provider: 'babel', capabilities: ['run_local_command'], location: 'local',
      execution_domain: executionDomain,
    }),
  })
  for (const receipt of receipts) {
    const job = input.contract.acceptance.find(item => item.id === receipt.criterion_id)
    if (!job) continue
    const line = matchingOutputLine(input.contract, job, receipt)
    for (const requirement of line ? [job, line] : [job]) {
      input.graph.addNode({
        id: `criterion:${requirement.id}`, type: 'runtime_observation', parents: [],
        data: { status: 'observed', passed: true, exit_code: 0, verifier_id: requirement.verification.verifier_id,
          verifier_spec_hash: sha256Canonical(requirement.verification), working_directory: receipt.cwd,
          ...(requirement === line ? { target: line.verification.target } : {}),
          argv: receipt.argv, command_digest: receipt.command_digest, effect: receipt },
        binding: { run_id: input.runId, task_id: input.contract.task_id, contract_hash: input.contract.contract_hash,
          repository, base_sha: input.contract.base_sha, candidate_sha: candidate, requirement_id: requirement.id },
        producer_role: 'observer',
        producer_identity: { kind: 'agent_endpoint', endpoint_id: FOREGROUND_OBSERVER_ID,
          role: 'observer', execution_domain: executionDomain },
      })
    }
  }
  return candidate
}

/** Publish governed Chat execution into the private criterion evidence graph. */
export function publishCriterionEvidenceFromChatExecution(input: {
  graph: EvidenceGraph
  supervisor: TrustedExecutionAuthorityV1
  contract: TaskContractV1
  runId: string
  projectRoot: string
  candidateSha: string | null
  proof: { compliant: boolean }
  allowPartialEvidence?: boolean
  receipt?: BoundChatVerifierReceipt | null
  receipts?: readonly BoundChatVerifierReceipt[] | null
  hasMutation: boolean
  foreground?: { runDir: string; log: SessionEventLog; history?: TaskModeHistoryV2; amendments?: readonly string[] }
}): string | null {
  if (!input.proof.compliant && input.allowPartialEvidence !== true) return null
  const foregroundSha = input.foreground ? publishForegroundObservations({
    ...input, ...input.foreground,
  }) : null
  const ledger = [
    ...(input.receipts ?? []),
    ...(input.receipt ? [input.receipt] : []),
  ].filter((entry, index, all) => all.indexOf(entry) === index)
  // The same receipt can establish an already-satisfied requirement on the
  // starting revision. A mutation is still required for patch certification.
  if (!input.candidateSha || ledger.length === 0) {
    return foregroundSha
  }
  const repository = realpathSync.native(input.projectRoot)
  const required = input.contract.acceptance.filter(item => item.required)
  if (required.length === 0) return foregroundSha

  // Host behavioral witnesses settle only when the frozen expectation holds on
  // this candidate revision and the project's frozen verifier actually detects
  // a violation of that expectation (for in-place behavior goals). Project the
  // green physical receipt onto the witness target only then.
  const behaviorRequirements = required.filter(item =>
    item.verification.target?.startsWith(HOST_BEHAVIOR_WITNESS_TARGET_PREFIX) === true)
  if (behaviorRequirements.length > 0) {
    const witness = witnessFromProvenance(input.contract.provenance.records)
    if (witness && behaviorRequirements.every(item => item.verification.target === witness.target) &&
        observeHostBehaviorWitness({
          projectRoot: repository,
          witness,
          records: input.contract.provenance.records,
        })) {
      let ledger = [
        ...(input.receipts ?? []),
        ...(input.receipt ? [input.receipt] : []),
      ].filter((entry, index, all) => all.indexOf(entry) === index)
      ledger = ledger.map(receipt => {
        if (receipt.target !== undefined || receipt.exit_code !== 0) return receipt
        const projected = { ...receipt, target: witness.target }
        const matches = behaviorRequirements.filter(requirement =>
          chatReceiptMatchesRequirement(projected, requirement))
        return matches.length === 1 ? projected : receipt
      })
      return publishWithLedger({ ...input, ledger, foregroundSha, repository })
    }
  }

  return publishWithLedger({ ...input, ledger, foregroundSha, repository })
}

function publishWithLedger(input: {
  graph: EvidenceGraph
  supervisor: TrustedExecutionAuthorityV1
  contract: TaskContractV1
  runId: string
  candidateSha: string | null
  foregroundSha: string | null
  repository: string
  ledger: readonly BoundChatVerifierReceipt[]
}): string | null {
  const { graph, supervisor, contract, runId, candidateSha, foregroundSha, repository, ledger } = input
  const required = contract.acceptance.filter(item => item.required)
  if (required.length === 0) return foregroundSha
  const dispatches: Array<{
    requirement: TaskContractV1['acceptance'][number]
    receipt: BoundChatVerifierReceipt
  }> = []
  const latestAttemptFor = (
    requirement: TaskContractV1['acceptance'][number],
  ): BoundChatVerifierReceipt | undefined => {
    const matching = ledger.filter(receipt => chatReceiptMatchesRequirement(receipt, requirement))
    if (matching.length < 2) return matching[0]
    if (matching.some(receipt => !receipt.order || !Number.isSafeInteger(receipt.order.seq) || receipt.order.seq < 0)) return undefined
    const ordered = [...matching].sort((left, right) => left.order!.seq - right.order!.seq)
    for (let index = 1; index < ordered.length; index++) {
      const earlier = ordered[index - 1]!
      const later = ordered[index]!
      if (earlier.order!.seq !== later.order!.seq || JSON.stringify(earlier) === JSON.stringify(later)) continue
      // The exact command criterion can credit the physical attempt shared
      // by its case projections. Any other same-order conflict fails closed.
      if (requirement.verification.target !== undefined || !samePhysicalPointReceipt(earlier, later)) return undefined
    }
    return ordered.at(-1)
  }
  // Evidence is criterion-scoped: a missing verifier for one requirement must
  // not erase an independently dispatched receipt for another requirement.
  // A later red attempt supersedes an earlier green receipt for that criterion;
  // the completion evaluator still requires every required criterion before it
  // can return VERIFIED.
  for (const requirement of required) {
    if (requirement.verification.kind === REQUESTED_LOCAL_EXECUTION_KIND) continue
    const receipt = latestAttemptFor(requirement)
    if (receipt && hasAdmissibleCriterionResult(requirement, receipt)) dispatches.push({ requirement, receipt })
  }

  const nodes: EvidenceNode[] = []
  let revisionSha: string | null = null
  for (const { requirement, receipt } of dispatches) {
    const candidateRevision = resolveGovernedCriterionCandidateRevisionSha(
      repository,
      receipt,
    )
    if (!candidateRevision || candidateSha !== candidateRevision) continue
    const bound = toRevisionBoundReceipt(receipt)
    if (!bound || bound.exitCode !== 0 || bound.stale === true) continue
    revisionSha = candidateRevision
    const node = buildCriterionReceiptNode({
      requirement,
      bound,
      receipt,
      repository,
      runId,
      contract,
      candidateSha: candidateRevision,
    })
    if (!node) continue
    nodes.push(node)
  }
  if (!revisionSha || nodes.length === 0) return foregroundSha

  ensureGovernedVerifierAssignment({
    supervisor,
    runId,
    contract,
  })
  for (const node of nodes) input.graph.addNode(node)
  return revisionSha
}
