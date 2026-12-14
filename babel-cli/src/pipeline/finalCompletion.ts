import type { CompletionDecision } from '../executor/contracts.js'
import { createExecutorKernel } from '../executor/kernel.js'
import { deriveDeliveryStatus } from '../executor/deliveryStatus.js'
import { inferFreshTaskAcceptance } from '../agent/taskAcceptanceMeaning.js'
import { extractPositiveCommandSuccessCriterion, commandsMatchForExecutableBinding } from '../agent/taskAcceptanceExecutableBinding.js'
import { foregroundTaskClauses, formatArgvAsCommand } from '../utils/commandArgv.js'
import { isProcessNoEditConstraint, parseProcessObservationRequest, singleProcessObservationCommand } from '../utils/processObservationRequest.js'
import { requestsImplementation, resolveTaskShape } from '../config/chatTaskClass.js'
import { requestsProjectTests } from '../config/verifierIntent.js'
import type { ProjectSuiteRequest } from './planVerifierInjection.js'
import { extractInspectionFileTargets } from '../stages/taskShape.js'
import { hasUnresolvedOperationEffect, isConfirmedMutation } from '../agent/mutationTools.js'
import type { ToolCallLog } from '../schemas/agentContracts.js'
import type { TerminalStatus } from '../services/terminalStatus.js'
import {
  buildVerifierContractArtifacts, buildVerifierPlan, reconcileVerifierPlan, summarizeVerifierContract,
  type VerifierContractArtifacts, type VerifierContractSummary,
} from '../services/requiredVerifierContract.js'
import {
  evaluateFinalRevisionWitness,
  type FinalRevisionWitnessV1,
} from '../authority/finalRevision.js'

/** Success statuses that a stale final-revision witness must be able to revoke. */
const SUCCESS_STATUSES = new Set<TerminalStatus>([
  'COMPLETE',
  'COMPLETE_NO_MODIFICATION',
  'READ_ONLY_NO_MODIFICATION',
])

export interface PipelineFinalCompletionInput {
  mode: 'chat' | 'plan' | 'deep'
  status: TerminalStatus
  projectRoot: string
  toolCallLog: readonly ToolCallLog[]
  /** Host/plan-required verifier commands; extraction stays in the pipeline. */
  requiredVerifierCommands: readonly string[]
  /** Captured before Deep execution changes the workspace metadata. */
  projectSuite?: ProjectSuiteRequest | null
  /** The original objective is needed to distinguish command proof from feature proof. */
  task?: string
  /** Only the completed read-only evidence lane can supply this answer. */
  inspectionAnswer?: string
}

/** A passing command can fulfill a command-only task; it cannot silently replace a feature. */
export function taskOnlyRequiresCommands(task: string | undefined, commands: readonly string[]): boolean {
  if (!task || commands.length === 0) return false
  const meaning = inferFreshTaskAcceptance(task)
  const required = meaning.criteria.filter(item => item.required)
  let observedCommands = 0
  const covered = meaning.structurallyComplete && !meaning.unresolved && required.length > 0 && required.every(item => {
    const observation = singleProcessObservationCommand(item.description)
    if (observation) {
      observedCommands++
      return commands.some(candidate => commandsMatchForExecutableBinding(observation, candidate))
    }
    const clauses = foregroundTaskClauses([item.description]);
    return clauses.length > 0 && clauses.every(clause => {
      if (isProcessNoEditConstraint(clause)) return true
      const argv = parseProcessObservationRequest(clause)
      const command = argv ? formatArgvAsCommand(argv) : extractPositiveCommandSuccessCriterion(clause)
      if (command === null || !commands.some(candidate => commandsMatchForExecutableBinding(command, candidate))) return false
      observedCommands++
      return true
    })
  })
  return covered && observedCommands > 0
}

export interface PipelineFinalCompletionResult {
  status: TerminalStatus
  /** Set only for Deep success claims routed through kernel authority. */
  decision: CompletionDecision | null
  finalRevision: FinalRevisionWitnessV1
  /** Visible reason when stale proof revokes a completion claim. */
  condition: string | null
}

function isCurrentInspection(input: PipelineFinalCompletionInput, witness: FinalRevisionWitnessV1): boolean {
  const scope = witness.candidate?.scope
  if (input.status !== 'READ_ONLY_NO_MODIFICATION' || !input.inspectionAnswer?.trim() || !input.task ||
      input.requiredVerifierCommands.length || witness.status !== 'verified' ||
      witness.verified_against !== 'inspection_reads' || scope?.kind !== 'files') return false
  const shape = resolveTaskShape(input.task)
  if (shape.operation !== 'READ_ONLY' || shape.verification || shape.verificationOnly ||
      requestsImplementation(input.task) || requestsProjectTests(input.task)) return false
  const targets = extractInspectionFileTargets(input.task)
  if (!targets.length) return false
  const inspected = new Set<string>()
  for (const row of input.toolCallLog) {
    if (!row.verified || row.exit_code !== 0 || row.denial || row.simulated || row.processExecuted ||
        row.mutation_paths?.length || row.effect_status ||
        ('preDispatchNoEffect' in row && row.preDispatchNoEffect)) return false
    if (row.tool === 'directory_list' || row.tool === 'glob' || row.tool === 'grep') continue
    if (row.tool !== 'file_read' || !row.read_revision_hash) return false
    inspected.add(row.target.replaceAll('\\', '/').replace(/^\.\//, ''))
  }
  // The final-revision evaluator bounds its read set. A log entry beyond
  // that bound cannot stand in for a re-hashed file.
  return targets.every(target => {
    const path = target.replaceAll('\\', '/').replace(/^\.\//, '')
    return inspected.has(path) && scope.paths.includes(path)
  })
}

/**
 * Deep finalization through the shared final-revision authority.
 *
 * A verified status is preserved only when the required verifier evidence still
 * covers the final tree. A late write or changed bytes revoke the claim to
 * `REQUIRED_VERIFIER_MISSING` while leaving every user file untouched. Chat and
 * Plan keep their existing terminal mapping; any stale witness still revokes a
 * success status, including `READ_ONLY_NO_MODIFICATION`.
 *
 * Explicit residual: a Deep task with local writes but no host/plan-required
 * verifier remains `COMPLETE` with an `UNVERIFIED_PATCH` decision. Babel does
 * not claim verification it cannot establish; consumers must read the decision.
 */
export function decidePipelineFinalCompletion(
  input: PipelineFinalCompletionInput,
): PipelineFinalCompletionResult {
  const finalRevision = evaluateFinalRevisionWitness({
    projectRoot: input.projectRoot,
    toolCallLog: input.toolCallLog,
    requiredVerifierCommands: input.requiredVerifierCommands,
    deep: input.mode === 'deep',
  })
  if (input.mode === 'deep' && SUCCESS_STATUSES.has(input.status) && input.projectSuite?.command === null) {
    return { status: 'REQUIRED_VERIFIER_MISSING', decision: null, finalRevision,
      condition: 'The requested project test suite has no recognized runner in the workspace. Changes are retained.' }
  }
  const readOnlyStatus = input.status === 'READ_ONLY_NO_MODIFICATION' ||
    input.status === 'COMPLETE_NO_MODIFICATION'
  if (SUCCESS_STATUSES.has(input.status) && readOnlyStatus && finalRevision.status !== 'verified' && !input.projectSuite) {
    return {
      status: 'EXECUTOR_HALTED',
      decision: null,
      finalRevision,
      condition: finalRevision.status === 'stale'
        ? `Final-revision proof is stale: ${finalRevision.reason ?? 'bytes changed after the accepted proof'}. ` +
          `Changed after the accepted proof: ${finalRevision.stale_paths.join(', ') || '(workspace)'}. ` +
          'The inspected conclusion is no longer current; rerun the check. Worktree changes are retained.'
        : `Read-only completion is unproven: ${finalRevision.reason ?? 'no inspected bytes were re-hashed'}. ` +
          'No successful no-change result is published without a current byte witness.',
    }
  }
  if (input.mode !== 'deep' || !SUCCESS_STATUSES.has(input.status)) {
    if (SUCCESS_STATUSES.has(input.status) && finalRevision.status === 'stale') {
      return {
        status: 'EXECUTOR_HALTED',
        decision: null,
        finalRevision,
        condition: `Final-revision proof is stale: ${finalRevision.reason ?? 'bytes changed after the accepted proof'}. ` +
          `Changed after the accepted proof: ${finalRevision.stale_paths.join(', ') || '(workspace)'}. ` +
          'The inspected conclusion is no longer current; rerun the check. Worktree changes are retained.',
      }
    }
    return { status: input.status, decision: null, finalRevision, condition: null }
  }
  const requiresChecks = input.requiredVerifierCommands.length > 0
  const unresolvedEffects = input.toolCallLog.some(hasUnresolvedOperationEffect)
  if (!unresolvedEffects && isCurrentInspection(input, finalRevision)) {
    const decision = createExecutorKernel('deep').completion.decide({
      mode: 'deep', requestedOutcome: 'NO_CHANGE_REQUIRED', hasWrite: false, verificationPolicy: 'none',
      toolCallLog: input.toolCallLog.map(({ tool, target, exit_code, read_revision_hash }) => ({
        tool, target, exit_code, ...(read_revision_hash ? { read_revision_hash } : {}),
      })),
      finalRevision,
    })
    return { status: input.status, decision, finalRevision, condition: null }
  }
  const verifiedClaim = !unresolvedEffects && taskOnlyRequiresCommands(input.task, input.requiredVerifierCommands)
  const decision = createExecutorKernel('deep').completion.decideFinalRevision({
    verifiedClaim,
    finalRevision,
  })
  if (unresolvedEffects) decision.reason = 'completion_downgraded:unresolved_operation_effect'
  else if (!verifiedClaim && finalRevision.status === 'verified') decision.reason = 'completion_downgraded:behavioral_requirements_unproven'
  decision.delivery = deriveDeliveryStatus({
    outcome: decision.finalOutcome,
    hasChanges: input.toolCallLog.some(row => isConfirmedMutation({ tool: row.tool,
      effectStatus: row.effect_status, effectScope: row.effect_scope, mutationPaths: row.mutation_paths,
      ...(row.exit_code !== 0 ? { error: row.stderr || 'execution_failed' } : {}) })),
    finalRevision, reason: unresolvedEffects ? 'unresolved_operation_effect' : verifiedClaim ? decision.reason : 'behavioral_requirements_unproven',
    failedRequiredCheck: finalRevision.reason?.startsWith('required_verifier_red') === true,
    unresolvedEffects,
  })
  if (!requiresChecks && finalRevision.status !== 'stale') {
    return { status: input.status, decision, finalRevision, condition: null }
  }
  if (finalRevision.status === 'stale' && !requiresChecks) {
    return {
      status: 'EXECUTOR_HALTED',
      decision,
      finalRevision,
      condition: `Final-revision proof is stale: ${finalRevision.reason ?? 'bytes changed after the accepted proof'}. ` +
        `Changed after the accepted proof: ${finalRevision.stale_paths.join(', ') || '(workspace)'}. ` +
        'The inspected conclusion is no longer current; rerun the check. Worktree changes are retained.',
    }
  }
  if (finalRevision.reason?.startsWith('effect_unproven') === true) {
    return {
      status: input.status,
      decision,
      finalRevision,
      condition: 'Post-verifier git inspection is effect-unproven: repository config can execute diff/textconv/fsmonitor programs that are invisible in argv. Completion is published as UNVERIFIED_PATCH; use --no-ext-diff --no-textconv and -c core.fsmonitor=false to harden.',
    }
  }
  if (finalRevision.status === 'verified') {
    return { status: input.status, decision, finalRevision, condition: verifiedClaim ? null
      : 'The required commands passed on the current inputs. Behavioral coverage of the requested change remains unproven.' }
  }
  const reason = finalRevision.status === 'stale'
    ? `Final-revision proof is stale: ${finalRevision.reason ?? 'bytes changed after verification'}. ` +
      `Changed after the accepted proof: ${finalRevision.stale_paths.join(', ') || '(workspace)'}. ` +
      'The worktree changes are retained; rerun the required verifier before claiming completion.'
    : `Final-revision proof is not current: ${finalRevision.reason ?? 'required verifier evidence is missing'}.`
  const redAfterGreen = finalRevision.reason?.startsWith('required_verifier_red') === true
  return {
    status: redAfterGreen ? 'REQUIRED_VERIFIER_FAILED' : 'REQUIRED_VERIFIER_MISSING',
    decision,
    finalRevision,
    condition: reason,
  }
}

/** Reconcile the published verifier summary and the kernel decision against one measurement. */
export function assessPipelineVerification(
  input: Omit<PipelineFinalCompletionInput, 'requiredVerifierCommands'> & { task: string; runDir: string; directVerifier?: string | null },
): { finalCompletion: PipelineFinalCompletionResult; verifierContract: Pick<VerifierContractArtifacts, 'plan' | 'summary'> } {
  const explicitlyRequested = [...(input.directVerifier ? [input.directVerifier] : []),
    ...(resolveTaskShape(input.task).verificationOnly ?? [])]
  const legacy = input.mode === 'deep' ? null : buildVerifierContractArtifacts({
    ...input, additionalRequiredVerifiers: explicitlyRequested, requirePostMutationVerification: true,
  })
  const plan: VerifierContractArtifacts['plan'] = legacy?.plan ?? {
    schema_version: 1,
    artifact_type: 'babel_verifier_plan',
    verifiers: buildVerifierPlan(input.task, explicitlyRequested, input.projectSuite?.command),
  }
  const requiredVerifierCommands = plan.verifiers.filter(entry => entry.required).map(entry => entry.command)
  const finalCompletion = decidePipelineFinalCompletion({ ...input, requiredVerifierCommands })
  const measured = legacy?.summary ?? summarizeVerifierContract(reconcileVerifierPlan(
    plan.verifiers, input.toolCallLog, {
      projectRoot: input.projectRoot, revision: finalCompletion.finalRevision.candidate?.composite_tree_hash ?? null,
    },
  ))
  const summary: VerifierContractSummary = input.mode === 'deep' && input.projectSuite?.command === null
    ? { ...measured, requiredVerifierCount: measured.requiredVerifierCount + 1,
      requiredVerifierSkippedCount: measured.requiredVerifierSkippedCount + 1,
      verifierCompletionSatisfied: false,
      missingRequiredVerifiers: [...measured.missingRequiredVerifiers, 'project test suite'],
      completionBlockingStatus: measured.completionBlockingStatus ?? 'REQUIRED_VERIFIER_MISSING' }
    : measured
  return { finalCompletion, verifierContract: { plan, summary } }
}
