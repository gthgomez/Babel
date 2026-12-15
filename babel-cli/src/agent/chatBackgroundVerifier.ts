import { getTrustedBackgroundExecutionBackend, type BackgroundShellJob, type AwaitBackgroundShellResult } from './backgroundShell.js'
import { bindBackgroundStart } from './chatBackgroundSettlement.js'
import type { ChatEngineActionExecutorHost } from './chatEngineContracts.js'
import { requireProjectRoot } from './chatExecutionScope.js'
import { isAuthoritativeVerifierCommand } from './completionGatePolicy.js'
import { resolveVerifierCacheIdentity } from './chatEngineVerifierAdapter.js'
import { settleChatVerifierResult } from './chatVerifierSettlement.js'
import { invalidateChatPathReads, invalidateVerifierLedger } from './chatEngineSupport.js'
import { freezeChatVerifierCandidate, chatVerifierCandidateCurrent } from './chatVerifierContext.js'
import type { PolicyGatedExecutionResult } from './toolExecutor.js'

interface BackgroundDispatch {
  engineRunId: string
  generation: number
  taskOwnerId: string | undefined
  acceptedTaskId: string | undefined
  writeCount: number
  command: string
  identity: ReturnType<typeof resolveVerifierCacheIdentity>
  candidate: ReturnType<typeof freezeChatVerifierCandidate>
  signal: AbortSignal | undefined
  owner: ReturnType<ChatEngineActionExecutorHost['currentVerifierOwner']>
  settled: boolean
}

// Weak ownership: clearing the job registry also releases its dispatch evidence.
// Public job reads are snapshots; the completion promise is the stable process identity.
const dispatches = new WeakMap<Promise<void>, BackgroundDispatch>()
const policyCompletions = new WeakMap<Promise<void>, Promise<PolicyGatedExecutionResult>>()

/** Bind the process to its complete governed execution, including postconditions. */
export function bindChatBackgroundPolicy(job: BackgroundShellJob, completion: Promise<PolicyGatedExecutionResult>): void {
  policyCompletions.set(job.done, completion)
}

/** Output and receipts stay with the task that actually spawned the job. */
export function isChatBackgroundOwnerCurrent(host: ChatEngineActionExecutorHost, job: BackgroundShellJob, generation: number): boolean {
  const dispatch = dispatches.get(job.done)
  return host.isSubmissionCurrent(generation) && job.ownerId === host.engineRunId &&
    (dispatch === undefined || (dispatch.signal?.aborted !== true && dispatch.generation === generation &&
      dispatch.engineRunId === host.engineRunId &&
      dispatch.taskOwnerId === host.taskAllowance?.taskOwnerId &&
      dispatch.acceptedTaskId === host.taskAllowance?.acceptedTaskId))
}

/** Capture execution provenance immediately before spawning, never when awaiting. */
export function prepareChatBackgroundDispatch(
  host: ChatEngineActionExecutorHost,
  command: string,
  cwd: string | undefined,
  generation: number,
  toolCallId: string,
  signal?: AbortSignal,
): (job: BackgroundShellJob) => void {
  const projectRoot = requireProjectRoot(host.options)
  const dispatch: BackgroundDispatch = {
    engineRunId: host.engineRunId,
    owner: host.currentVerifierOwner(),
    generation,
    taskOwnerId: host.taskAllowance?.taskOwnerId,
    acceptedTaskId: host.taskAllowance?.acceptedTaskId,
    writeCount: host.writeCount,
    command,
    identity: resolveVerifierCacheIdentity({ projectRoot, command, ...(cwd !== undefined ? { cwd } : {}) }),
    candidate: isAuthoritativeVerifierCommand(command) ? freezeChatVerifierCandidate(projectRoot) : null,
    signal,
    settled: false,
  }
  // A running shell can change the tree before it is awaited. Old evidence and
  // retained reads cannot stay authoritative during that unknown effect.
  invalidateVerifierLedger(host, 'background command started')
  host.invalidateRepositoryContext([], 'background command started')
  invalidateChatPathReads(host, [])
  const { sessionEvents, turnId } = host.parity
  return job => {
    dispatches.set(job.done, dispatch)
    if (turnId) bindBackgroundStart(sessionEvents, turnId, toolCallId, dispatch.engineRunId, job)
  }
}

/** A completed process enters the same receipt/repair path exactly once. */
export async function settleChatBackgroundVerifier(input: {
  host: ChatEngineActionExecutorHost
  job: BackgroundShellJob | undefined
  result: AwaitBackgroundShellResult
  awaitCallId: string
  generation: number
  index: number
}): Promise<{ notes: string[]; policyRejected?: boolean; verifierExecuted?: true }> {
  const { host, job, result, generation } = input
  const dispatch = job && dispatches.get(job.done)
  const ownsDispatch = () => dispatch !== undefined && job !== undefined &&
    isChatBackgroundOwnerCurrent(host, job, generation)
  // A signal or unresolved process tree can produce a failed tool result
  // without ever producing the verifier's own exit code.
  if (!dispatch || !job || result.id !== job.id || !ownsDispatch() || result.timed_out ||
    job.processStarted !== true || job.processCompleted !== true || job.processTermination ||
    result.exit_code === null || job.processExitCode !== result.exit_code ||
    !['completed', 'failed'].includes(result.status) || job.error) return { notes: [] }
  const completion = policyCompletions.get(job.done)
  if (!completion) return { notes: ['### verifier_receipt_unavailable\nBackground execution has no governed completion.'], policyRejected: true }
  let governed: PolicyGatedExecutionResult
  try { governed = await completion } catch {
    return { notes: ownsDispatch() ? ['### verifier_receipt_unavailable\nGoverned background execution did not settle successfully.'] : [], policyRejected: true }
  }
  if (!ownsDispatch()) return { notes: [] }
  if (governed.policyBlocked || governed.results.some(r => r.denial !== undefined || r.simulated === true)) {
    return { notes: ['### background_execution_denied', ...governed.results.map(r => r.stderr)], policyRejected: true }
  }
  if (dispatch.settled) return { notes: [] }
  dispatch.settled = true
  const projectRoot = requireProjectRoot(host.options)
  const notes: string[] = []
  const candidateIsCurrent = () => {
    if (!ownsDispatch() || !dispatch.candidate || dispatch.writeCount !== host.writeCount) return false
    const identity = resolveVerifierCacheIdentity({ projectRoot, command: dispatch.command, cwd: job.cwd })
    if (identity.key !== dispatch.identity.key) return false
    return chatVerifierCandidateCurrent(projectRoot, dispatch.candidate)
  }
  const executionBackend = getTrustedBackgroundExecutionBackend(job)
  await settleChatVerifierResult({
    host,
    action: { type: 'run_command', command: dispatch.command, cwd: job.cwd },
    result: { exit_code: result.exit_code, stdout: result.stdout, stderr: result.stderr, process_started: job.processStarted === true },
    ...(executionBackend ? { executionBackend } : {}),
    target: dispatch.command,
    tool: 'run_command',
    meta: { index: input.index, idempotencyKey: input.awaitCallId },
    ownerGeneration: generation,
    confirmedShellMutation: false,
    obsParts: notes,
    cacheIdentity: dispatch.identity,
    verifierOwner: dispatch.owner,
    canPublish: candidateIsCurrent,
    isOwnerCurrent: ownsDispatch,
  })
  if (!ownsDispatch()) return { notes: [] }
  if (isAuthoritativeVerifierCommand(dispatch.command) && !candidateIsCurrent()) {
    notes.push('### verifier_receipt_unavailable\nBackground verification could not bind the unchanged dispatch candidate. Run the verifier again against the current files.')
  }
  host.invalidateRepositoryContext([], 'background command settled')
  invalidateChatPathReads(host, [])
  const turnId = String(host.parity.turnId ?? host._turnIndex)
  const verifierExecuted = host.parity.sessionEvents.events.some(event => event.kind === 'verifier_attempt' &&
    event.turn_id === turnId && event.tool_call_id === input.awaitCallId && event.authoritative)
  return { notes, ...(verifierExecuted ? { verifierExecuted: true as const } : {}) }
}
