/**
 * Verifier preparation and required-command resolution helper for ChatEngine.
 */
import { hasKnownNonPassingTests, nativeNodeResultCounts } from './nativeTestResultCounts.js';
import { activeHostCheck } from '../sandboxHostCheck.js';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { sha256Canonical } from '../acceptance/canonical.js';
import { nodePointExecuted, POINT_TARGET_PREFIX, pointTargetForCase, settledNodePointReport,
  type ExecutedPointClaim, type PointVerifierWitness } from './pointVerifierWitness.js';
import {
  ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX,
  ACCEPTANCE_EXPORT_WITNESS_TARGET_PREFIX,
  assertionWitnessTestNames,
  exportWitnessExecuted,
} from './taskAcceptanceExecutableBinding.js';
import type { AcceptanceRequirementV1 } from './taskContract.js';
import { canonicalizeContained } from '../bridge/workspaceBound.js';
import { shouldUseDockerSandbox } from '../config/benchmarkContainer.js';
import { getScopedExecutionProfile } from '../config/executionPolicySelection.js';
import { resolveExecutionProfile } from '../config/executionProfiles.js';
import { resolveSandboxProjectPath } from '../utils/projectPath.js';
import { isCredentialTargetPath } from './autonomyEnforcement.js';
import { requireProjectRoot, type ChatScopeInput } from './chatExecutionScope.js';
import { hasSettledVerifierResult } from './sessionEventCausality.js';

import {
  bindChatVerifierReceipt,
  evaluateChatVerifierReceiptCurrencySync,
  refreshChatVerifierReceiptStalenessSync,
  toExecutorVerifierReceipt,
  type BoundChatVerifierReceipt,
} from '../evidence/chatRevisionBinding.js';
import {
  isVerifierAuthoritySource,
  type ExecutorVerifierReceipt,
  type VerifierExecutionContext,
  type VerifierEvidenceOwner,
} from '../executor/contracts.js';
import {
  recordVerifierAttempt,
  type SessionEventLog,
} from './sessionEvents.js';
import { capturePhysicalWorkspace, discoverVerifierInputClosure, RevisionManager } from '../evidence/revisionBoundReceipt.js';
import {
  analyzeVerifierIdentity,
  verifierExecutionFingerprint,
} from '../services/verifierIdentity.js';
import {
  isAuthoritativeVerifierCommand,
  parseExecutedTestCounts,
  parseStructuredVerifierCommand,
  resolveHonestyRequiredVerifiers,
} from './completionGatePolicy.js';
import { resolveDeclaredTestCommand } from '../services/declaredTestCommand.js';

export { parseExecutedTestCounts };

/** Capture the live revision used by the streaming completion gate. */
export function captureCompletionWorkspaceRevisionHash(
  scope: ChatScopeInput,
  mutationPaths: string[],
  receipt: BoundChatVerifierReceipt | null,
): string | undefined {
  const root = requireProjectRoot(scope);
  if (receipt?.executionContext) {
    try { if (receipt.executionContext.workspaceRoot !== realpathSync.native(root)) return undefined; }
    catch { return undefined; }
  }
  if (receipt?.inputClosure?.mode === 'bound' && receipt.inputClosure.workspaceDigest !== undefined &&
      capturePhysicalWorkspace(root)?.digest !== receipt.inputClosure.workspaceDigest) return undefined
  const bound = receipt?.boundRevision;
  if (!bound?.scope || (bound.gitBinding !== 'required' && bound.gitBinding !== 'optional')) return undefined;
  const relativePaths = toRepositoryRelativePaths(root, mutationPaths);
  if (!relativePaths || (mutationPaths.length > 0 && !relativePaths.length)) return undefined;
  const verifierScope = bound.scope;
  const mutations = relativePaths.length ? RevisionManager.computeRevisionSync(root, relativePaths) : null;
  if (verifierScope.kind === 'files') {
    if (mutations && (mutations.scope?.kind !== 'files' ||
      mutations.scope.paths.some(file => !verifierScope.paths.includes(file)))) return undefined;
  } else if (verifierScope.kind !== 'repository' || bound.gitBinding !== 'required') return undefined;
  return RevisionManager.computeRevisionSync(root,
    verifierScope.kind === 'files' ? verifierScope.paths : [],
    { scope_kind: verifierScope.kind, git_binding: bound.gitBinding },
  ).compositeTreeHash;
}

/** Recheck current receipt inputs before completion, retaining project-scope denial. */
export function refreshChatCompletionVerifierCurrency(
  scope: ChatScopeInput,
  hasMutation: boolean,
  lastReceipt: BoundChatVerifierReceipt | null,
  ledger: readonly BoundChatVerifierReceipt[],
): void {
  if (scope.projectRoot) {
    const root = requireProjectRoot(scope);
    for (const receipt of new Set([lastReceipt, ...ledger])) {
      refreshChatVerifierReceiptStalenessSync(root, receipt);
    }
  } else if (hasMutation || lastReceipt || ledger.length) {
    throw new Error('PROJECT_REQUIRED: Conversation cannot certify project effects');
  }
}

export function resolveEngineRequiredVerifiers(input: {
  task: string;
  projectTestCommands?: readonly string[] | null;
  requiredVerifierCommands?: readonly string[] | null;
}): string[] {
  return resolveHonestyRequiredVerifiers(input);
}

/** Capture a structurally authoritative chat verifier receipt after execution. */
export async function captureChatVerifierReceipt(input: {
  projectRoot: string;
  command: string;
  exitCode: number;
  summary: string;
  stdout?: string;
  stderr?: string;
  mutationPaths: string[];
  /** Explicit red-only baseline route; cannot satisfy a green completion. */
  allowRepositoryScopeForRedRecovery?: boolean;
  /** Explicit no-patch route for a successful verifier after inspected no-change. */
  allowRepositoryScopeForGreenNoChange?: boolean;
  executionContext?: VerifierExecutionContext;
  execution?: {
    working_directory?: string;
    environment_policy?: string;
    target?: string;
  };
}): Promise<BoundChatVerifierReceipt | null> {
  if (!isAuthoritativeVerifierCommand(input.command)) return null;
  const parsed = parseStructuredVerifierCommand(input.command, {
    authoritySource: 'built_in_runner',
  });
  if (!parsed || !isVerifierAuthoritySource(parsed.authoritySource)) return null;
  if (input.executionContext) {
    try { if (input.executionContext.workspaceRoot !== realpathSync.native(input.projectRoot)) return null; }
    catch { return null; }
  }
  // The revision binding requires repository-relative scope paths, but the
  // governed mutation path reports absolute paths. Canonicalize here so a
  // successful write + authoritative verifier can bind its revision instead
  // of throwing and corrupting the loop.
  const mutationPaths = toRepositoryRelativePaths(input.projectRoot, input.mutationPaths);
  if (mutationPaths === null) return null;
  // Admission must precede closure and revision content reads, including paths
  // the ordinary closure omits because they are credential-class inputs.
  for (const mutation of mutationPaths) {
    const absolute = path.resolve(input.projectRoot, mutation);
    if (isCredentialTargetPath(mutation) || isCredentialTargetPath(absolute)) return null;
    try {
      if (isCredentialTargetPath(realpathSync(absolute))) return null;
    } catch (error) {
      // Deleted ordinary inputs can still bind their missing-file state.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    }
  }
  let inputClosure = discoverVerifierInputClosure(input.projectRoot);
  let freshProof = false;
  if (inputClosure.mode === 'unsupported' && inputClosure.reason === 'Input closure exceeds the file cap') {
    inputClosure = discoverVerifierInputClosure(input.projectRoot, true);
    freshProof = inputClosure.mode === 'bound';
  }
  if (inputClosure.mode === 'unsupported') return null;
  const boundMutationPaths = inputClosure.mode === 'bound' && mutationPaths.length > 0
    ? [...new Set([...mutationPaths, ...inputClosure.paths])].sort()
    : mutationPaths;
  const repositoryScopedRed = input.allowRepositoryScopeForRedRecovery === true &&
    input.exitCode !== 0 && mutationPaths.length === 0;
  const repositoryScopedGreenNoChange = input.allowRepositoryScopeForGreenNoChange === true &&
    input.exitCode === 0 && mutationPaths.length === 0;
  const explicitBaseline = repositoryScopedRed || repositoryScopedGreenNoChange
  if (!explicitBaseline && freshProof && mutationPaths.length === 0) return null
  const requestedRepositoryScope = explicitBaseline || freshProof
  // Only a complete measurement can extend baseline support beyond committed
  // repositories. A missing Git hash alone never licenses a content fallback.
  const workspace = requestedRepositoryScope ? capturePhysicalWorkspace(input.projectRoot) : null
  if (requestedRepositoryScope && !workspace) return null
  const repositoryScoped = workspace?.kind === 'committed'
  const contentOnlyScope = workspace?.kind === 'plain' || workspace?.kind === 'unborn'
  const contentPaths = mutationPaths.length ? boundMutationPaths : inputClosure.paths
  if (contentOnlyScope && inputClosure.paths.length === 0) return null
  try {
    const receipt = await bindChatVerifierReceipt({
      projectRoot: input.projectRoot,
      command: input.command,
      exit_code: input.exitCode,
      summary: input.summary,
      mutationPaths: repositoryScoped ? [] : contentOnlyScope ? contentPaths : boundMutationPaths,
      ...(repositoryScoped ? {
        scopeKind: 'repository' as const,
        gitBinding: 'required' as const,
      } : contentOnlyScope ? {
        scopeKind: 'files' as const,
        gitBinding: 'optional' as const,
      } : {}),
      structured: {
        verifierId: parsed.verifierId,
        authoritySource: parsed.authoritySource,
        executable: parsed.executable,
        args: parsed.args,
      },
      ...(input.execution ? { execution: input.execution } : {}),
      ...(input.executionContext ? { executionContext: input.executionContext } : {}),
    });
    if (contentOnlyScope && inputClosure.paths.some(file =>
      receipt.boundRevision?.fileHashes[file] !== inputClosure.digests[file])) return null
    receipt.inputClosure = workspace ? { ...inputClosure, workspaceDigest: workspace.digest } : inputClosure
    const resolvedCommand = resolveDeclaredTestCommand(input.projectRoot, input.command);
    const counts = parseExecutedTestCounts(
      `${input.stdout ?? ''}\n${input.stderr ?? ''}`,
      resolvedCommand ?? input.command,
    );
    if (counts) {
      receipt.tests_total = counts.tests_total;
      receipt.tests_skipped = counts.tests_skipped;
      const native = nativeNodeResultCounts(resolvedCommand ?? input.command, `${input.stdout ?? ''}\n${input.stderr ?? ''}`);
      if (native && native.tests_total === counts.tests_total && native.tests_skipped === counts.tests_skipped) Object.assign(receipt, native);
    }
    return receipt;
  } catch (error) {
    if (requestedRepositoryScope) return null;
    throw error;
  }
}

/**
 * Normalize scope paths to a POSIX repository-relative form. Already-relative
 * paths pass through. Returns null when any path escapes the project root, so
 * the caller fails closed (no receipt) rather than minting a misleading scope.
 */
export function repositoryRelativeMutationPaths(
  projectRoot: string,
  values: readonly string[],
): string[] | null {
  return toRepositoryRelativePaths(projectRoot, values);
}

function toRepositoryRelativePaths(
  projectRoot: string,
  values: readonly string[],
): string[] | null {
  let root: string;
  try { root = realpathSync.native(projectRoot).replaceAll('\\', '/').replace(/\/+$/, ''); }
  catch { return null; }
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const slash = value.replaceAll('\\', '/').trim();
    if (!slash) continue;
    if (!/^(?:[A-Za-z]:|\/)/.test(slash)) {
      out.push(slash);
      continue;
    }
    // Foreign-platform drive spellings must not be rejoined to this cwd.
    if (!path.isAbsolute(value)) return null;
    let absolute: string;
    try { absolute = canonicalizeContained(value).replaceAll('\\', '/'); }
    catch { return null; }
    if (absolute === root) continue;
    if (!absolute.startsWith(`${root}/`)) return null;
    out.push(absolute.slice(root.length + 1));
  }
  return [...new Set(out)].sort();
}

/** Ledger slot identity: command fingerprint plus governed execution context. */
export function verifierReceiptLedgerKey(receipt: BoundChatVerifierReceipt): string {
  const commandKey = typeof receipt.command === 'string' ? verifierReceiptIdentityKey(receipt.command) : '@invalid-command';
  return JSON.stringify([commandKey, receipt.executionContext ?? null,
    receipt.working_directory ?? null, receipt.environment_policy ?? null, receipt.target ?? null]);
}

/** Preserve physical attempt history; replace only another projection of the same event. */
export function upsertVerifierReceipt(
  ledger: BoundChatVerifierReceipt[],
  receipt: BoundChatVerifierReceipt,
): void {
  const receiptKey = verifierReceiptLedgerKey(receipt);
  const existingIndex = ledger.findIndex(entry => verifierReceiptLedgerKey(entry) === receiptKey
    && (receipt.order ? entry.order?.sessionId === receipt.order.sessionId && entry.order.seq === receipt.order.seq : !entry.order));
  if (existingIndex >= 0) ledger[existingIndex] = receipt;
  else ledger.push(receipt);
}

function pointExecutionDigest(
  receipt: BoundChatVerifierReceipt, cases: readonly ExecutedPointClaim[], stdoutDigest: string, sessionId: string,
  turnId: string | null, seq: number, toolCallId: string,
): string {
  return sha256Canonical({ receipt, cases, stdoutDigest, sessionId, turnId, seq, toolCallId });
}

interface AssertionProofTarget {
  target: string
  cases: string[]
}

interface AssertionExecutionProof {
  targets: AssertionProofTarget[]
  stdout_digest: string
  digest: string
}

function assertionExecutionDigest(
  receipt: BoundChatVerifierReceipt, targets: readonly AssertionProofTarget[], stdoutDigest: string,
  sessionId: string, turnId: string | null, seq: number, toolCallId: string,
): string {
  return sha256Canonical({ receipt, targets, stdoutDigest, sessionId, turnId, seq, toolCallId })
}

function isAssertionWitnessTarget(target: unknown): target is string {
  return typeof target === 'string' &&
    ((/^babel:assertion-witness:v1:[a-f0-9]{64}$/).test(target) ||
      (/^babel:export-witness:v1:[a-f0-9]{64}$/).test(target))
}

/** The physical tool lifecycle for one governed verifier attempt must be complete and green. */
function witnessToolLifecycleSettled(
  log: SessionEventLog,
  event: Extract<SessionEventLog['events'][number], { kind: 'verifier_attempt' }>,
  receipt: BoundChatVerifierReceipt,
  stdoutDigest: string,
): boolean {
  if (typeof receipt.command !== 'string') return false
  const lifecycle = log.events.filter(row =>
    (row.kind === 'tool_started' || row.kind === 'tool_completed' || row.kind === 'tool_failed' || row.kind === 'tool_cancelled') &&
    row.session_id === event.session_id && row.turn_id === event.turn_id && row.tool_call_id === event.tool_call_id);
  const [started, completed] = lifecycle;
  return lifecycle.length === 2 && started?.kind === 'tool_started' && completed?.kind === 'tool_completed' &&
    ['run_command', 'test_run'].includes(started.tool_name) && started.tool_name === completed.tool_name &&
    started.seq < event.seq && completed.seq > event.seq && completed.exit_code === 0 &&
    !completed.preDispatchNoEffect && completed.verifier_stdout_digest === stdoutDigest &&
    completed.verifier_command_digest === createHash('sha256').update(receipt.command).digest('hex') &&
    started.idempotency_key === completed.idempotency_key &&
    started.target_summary === receipt.command.slice(0, 240) &&
    completed.target_summary === receipt.command.slice(0, 240);
}

function completedWitnessEvent(
  log: SessionEventLog,
  event: Extract<SessionEventLog['events'][number], { kind: 'verifier_attempt' }>,
) {
  const completed = log.events.find(row =>
    row.kind === 'tool_completed' && row.session_id === event.session_id &&
    row.turn_id === event.turn_id && row.tool_call_id === event.tool_call_id);
  return completed?.kind === 'tool_completed' ? completed : undefined
}

/** Validate a host assertion/export witness proof against the passed-case report. */
function verifiedAssertionTargets(
  log: SessionEventLog,
  event: Extract<SessionEventLog['events'][number], { kind: 'verifier_attempt' }>,
  receipt: BoundChatVerifierReceipt,
): AssertionProofTarget[] | null {
  const proof = event.assertion_execution as AssertionExecutionProof | undefined;
  if (!proof || !Array.isArray(proof.targets) || proof.targets.length === 0) return null;
  if (!/^[a-f0-9]{64}$/.test(proof.stdout_digest)) return null;
  if (!witnessToolLifecycleSettled(log, event, receipt, proof.stdout_digest)) return null;
  const completed = completedWitnessEvent(log, event);
  const observed = completed?.verifier_passed_case_digests;
  if (!Array.isArray(observed)) return null;
  const seen = new Set<string>();
  const targets: AssertionProofTarget[] = [];
  for (const entry of proof.targets) {
    if (!entry || !isAssertionWitnessTarget(entry.target) || seen.has(entry.target)) return null;
    if (!Array.isArray(entry.cases) || entry.cases.length === 0 ||
        entry.cases.length > (receipt.tests_total ?? 0) ||
        entry.cases.some(name => typeof name !== 'string' || name.length === 0)) return null;
    if (new Set(entry.cases).size !== entry.cases.length) return null;
    if (!entry.cases.every(name => observed.includes(sha256Canonical(name)))) return null;
    seen.add(entry.target);
    targets.push({ target: entry.target, cases: [...entry.cases] });
  }
  if (proof.digest !== assertionExecutionDigest(
    event.receipt as BoundChatVerifierReceipt, proof.targets, proof.stdout_digest,
    event.session_id, event.turn_id, event.seq, event.tool_call_id ?? '',
  )) return null;
  return targets;
}

/** Resolve point/assertion/export claims only after the same governed command physically settled. */
export function attestChatPointReceipt(log: SessionEventLog, receipt: BoundChatVerifierReceipt): BoundChatVerifierReceipt {
  const target = receipt.target;
  if (typeof target !== 'string' ||
      (!target.startsWith(POINT_TARGET_PREFIX) && !isAssertionWitnessTarget(target))) return receipt;
  const {
    additionalPointTargets: _projection, additionalAssertionTargets: _assertionProjection,
    target: _target, ...withoutPoint
  } = receipt;
  if (typeof receipt.command !== 'string') return withoutPoint;
  const event = log.events.find(row => row.seq === receipt.order?.seq && row.kind === 'verifier_attempt');
  if (event?.kind !== 'verifier_attempt' || !event.turn_id || !event.tool_call_id ||
      event.authoritative !== true || event.exit_code !== 0 || event.session_id !== log.session_id ||
      event.session_id !== receipt.order?.sessionId || event.receipt?.receiptId !== receipt.receiptId ||
      event.receipt?.target !== target || event.command_preview !== receipt.command.slice(0, 500) ||
      receipt.exit_code !== 0 || receipt.environment_policy !== 'host-process') return withoutPoint;
  if (isAssertionWitnessTarget(target)) {
    const targets = verifiedAssertionTargets(log, event, receipt);
    if (!targets || !targets.some(entry => entry.target === target)) return withoutPoint;
    const ordered = [targets.find(entry => entry.target === target)!, ...targets.filter(entry => entry.target !== target)];
    return {
      ...withoutPoint, target,
      ...(ordered.length > 1 ? { additionalAssertionTargets: ordered.slice(1).map(entry => entry.target) } : {}),
    };
  }
  const proof = event.point_execution;
  if (!proof || !Array.isArray(proof.cases) || proof.cases[0]?.target !== target ||
      proof.cases.length > (receipt.tests_total ?? 0) ||
      !/^[a-f0-9]{64}$/.test(proof.stdout_digest)) return withoutPoint;
  if (!witnessToolLifecycleSettled(log, event, receipt, proof.stdout_digest)) return withoutPoint;
  const completed = completedWitnessEvent(log, event);
  let targets: string[];
  try {
    const observed = completed?.verifier_passed_case_digests;
    if (!Array.isArray(observed) || !proof.cases.every(claim => claim.target === pointTargetForCase(claim.case, claim.modulePath, claim.point) &&
        observed.includes(sha256Canonical(claim.case.test)))) return withoutPoint;
    targets = proof.cases.map(claim => claim.target);
    if (new Set(targets).size !== targets.length ||
      proof.digest !== pointExecutionDigest(event.receipt, proof.cases, proof.stdout_digest,
      event.session_id, event.turn_id, event.seq, event.tool_call_id)) return withoutPoint;
  } catch { return withoutPoint; }
  // A single run may satisfy point and assertion criteria together; keep any
  // independently verified assertion proof projections attached.
  const assertionTargets = verifiedAssertionTargets(log, event, receipt)
    ?.map(entry => entry.target).filter(entry => entry !== target) ?? [];
  return { ...withoutPoint, target,
    ...(targets.length > 1 ? { additionalPointTargets: targets.slice(1) } : {}),
    ...(assertionTargets.length > 0 ? { additionalAssertionTargets: assertionTargets } : {}),
  };
}

/** Restore the durable verifier ledger and return its latest valid receipt. */
export function restorePersistedVerifierEvidence(
  log: SessionEventLog,
  ledger: BoundChatVerifierReceipt[],
  owner?: VerifierEvidenceOwner,
): BoundChatVerifierReceipt | null {
  let latest: BoundChatVerifierReceipt | null = null;
  for (const event of log.events) {
    if (event.kind !== 'verifier_attempt' || !event.receipt || event.authoritative !== true) continue;
    if (!hasSettledVerifierResult(log.events, event)) continue;
    if (event.session_id !== log.session_id || !Number.isSafeInteger(event.seq) || event.seq < 0) continue;
    const context = event.receipt.executionContext;
    const knownOwner = context && [context.workspaceRoot, context.taskId, context.contractHash]
      .every(value => typeof value === 'string' && value.trim().length > 0);
    if (owner && (event.session_id !== owner.sessionId || (knownOwner
      && (context.workspaceRoot !== owner.workspaceRoot || context.taskId !== owner.taskId || context.contractHash !== owner.contractHash)))) continue;
    const { additionalPointTargets: _untrustedProjection, additionalAssertionTargets: _untrustedAssertionProjection, ...recordedReceipt } = event.receipt;
    const restored = attestChatPointReceipt(log, {
      ...recordedReceipt, order: { sessionId: event.session_id, seq: event.seq },
    });
    // Preserve malformed same-owner packets too: adaptation must report their
    // errors rather than silently deleting a possibly later failed attempt.
    if (!latest || event.seq > latest.order!.seq) latest = restored;
    upsertVerifierReceipt(ledger, restored);
  }
  return latest;
}

/**
 * Caveats that keep a green exit from reading as test evidence it does not
 * carry. Uses only structured runner counts already on the receipt; counts
 * that are absent stay unknown (no output parsing, no speculation).
 */
export function verifierEvidenceCaveats(receipt: {
  exit_code: number;
  scope?: BoundChatVerifierReceipt['scope'];
  tests_total?: number;
  tests_skipped?: number;
  tests_passed?: number;
}): string[] {
  const caveats: string[] = [];
  if (receipt.exit_code === 0 && receipt.tests_total === 0) {
    caveats.push(
      'verifier executed zero tests: a green exit with no tests is not test evidence',
    );
  }
  if (
    receipt.exit_code === 0 &&
    typeof receipt.tests_total === 'number' &&
    receipt.tests_total > 0 &&
    typeof receipt.tests_skipped === 'number' &&
    receipt.tests_skipped === receipt.tests_total
  ) {
    caveats.push('all reported tests were skipped: no test was actually executed');
  }
  if (receipt.exit_code === 0 && caveats.length === 0 && hasKnownNonPassingTests(receipt)) {
    caveats.push('no passing tests were reported: a green exit is not passing-test evidence; enable and run a relevant test');
  }
  return caveats;
}

/** Capture, persist, and cache one authoritative verifier result. */
export async function captureAndRecordVerifierReceipt(input: {
  projectRoot: string;
  command: string;
  exitCode: number;
  summary: string;
  stdout?: string;
  stderr?: string;
  mutationPaths: string[];
  allowRepositoryScopeForRedRecovery?: boolean;
  allowRepositoryScopeForGreenNoChange?: boolean;
  sessionEvents: SessionEventLog;
  turnId: string;
  ledger: BoundChatVerifierReceipt[];
  cache: Map<
    string,
    { receipt: BoundChatVerifierReceipt; writeCountAtCache: number; cwd?: string; envKey?: string }
  >;
  writeCount: number;
  toolCallId?: string;
  /** Composite cache slot identity; derived from command+cwd+env when omitted. */
  cacheIdentity?: { key: string; cwd: string; envKey: string };
  /** Host acceptance owner captured before dispatch, never supplied by the model. */
  verifierOwner?: VerifierEvidenceOwner;
  resolvedExecutable?: string;
  /** Host-owned shell executor selected for the actual invocation. */
  executionBackend?: 'docker-container' | 'host-process';
  /** Frozen witnesses to reconcile with this attempt's actual runner report. */
  pointWitnesses?: readonly PointVerifierWitness[];
  /** Frozen assertion/export witnesses revalidated against the passed-case report. */
  assertionWitnesses?: readonly { target: string; criterion: AcceptanceRequirementV1; command: string }[];
  /** Host failure history for the same started invocation, even with a bound receipt. */
  failedExecution?: import('./codingLoop/failedVerifierExecution.js').SettledFailedVerifierExecution
  /** The command was not started. A synthetic exit must not enter the ledger. */
  simulated?: boolean;
  /** Recheck suspended execution ownership/candidate immediately before publishing evidence. */
  canPublish?: () => boolean;
}): Promise<BoundChatVerifierReceipt | null> {
  if (input.simulated === true) return null;
  const identity =
    input.cacheIdentity ??
    resolveVerifierCacheIdentity({
      projectRoot: input.projectRoot,
      command: input.command,
    });
  const relativeCwd =
    path.relative(realpathSync.native(input.projectRoot), identity.cwd).replaceAll('\\', '/') || '.';
  const commandIdentity = analyzeVerifierIdentity(input.command);
  const cases = input.toolCallId && input.exitCode === 0 && input.executionBackend === 'host-process' && relativeCwd === '.'
    ? [...new Map(input.pointWitnesses?.filter(witness => nodePointExecuted(input.stdout ?? '', witness))
      .map(({ target, case: testCase, modulePath, point }) => [target, { target, case: testCase, modulePath, point }] as const)).values()]
    : [];
  const pointTarget = cases[0]?.target;
  const passedCaseHashes = input.toolCallId && input.exitCode === 0 &&
      input.executionBackend === 'host-process' && relativeCwd === '.'
    ? settledNodePointReport(input.stdout ?? '') : undefined;
  const settledAssertions = new Map<string, AssertionProofTarget>();
  if (passedCaseHashes) {
    for (const candidate of input.assertionWitnesses ?? []) {
      let witnessCases: string[] | null = null;
      if (candidate.target.startsWith(ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX)) {
        const settled = assertionWitnessTestNames({
          projectRoot: input.projectRoot, command: candidate.command,
          criterion: candidate.criterion, fs: {},
        });
        if (settled?.target === candidate.target) witnessCases = [...settled.testNames];
      } else if (candidate.target.startsWith(ACCEPTANCE_EXPORT_WITNESS_TARGET_PREFIX)) {
        const settled = exportWitnessExecuted({
          projectRoot: input.projectRoot, command: candidate.command,
          criterion: candidate.criterion, stdout: input.stdout ?? '', fs: {},
        });
        if (settled?.target === candidate.target) witnessCases = [...settled.testNames];
      }
      if (!witnessCases || witnessCases.length === 0 ||
          !witnessCases.every(name => passedCaseHashes.includes(sha256Canonical(name)))) continue;
      settledAssertions.set(candidate.target, { target: candidate.target, cases: witnessCases });
    }
  }
  const assertionTargets: AssertionProofTarget[] = [...settledAssertions.values()];
  const assertionTarget = pointTarget ? undefined : assertionTargets[0]?.target;
  const primaryExecutionTarget = pointTarget ?? assertionTarget
    ?? (commandIdentity?.scope === 'targeted' && commandIdentity.targetSelectors.length > 0
      ? commandIdentity.targetSelectors.join(',') : undefined);
  const receipt = await captureChatVerifierReceipt({
    projectRoot: input.projectRoot,
    command: input.command,
    exitCode: input.exitCode,
    summary: input.summary,
    ...(input.stdout !== undefined ? { stdout: input.stdout } : {}),
    ...(input.stderr !== undefined ? { stderr: input.stderr } : {}),
    mutationPaths: input.mutationPaths,
    ...(input.allowRepositoryScopeForRedRecovery !== undefined
      ? { allowRepositoryScopeForRedRecovery: input.allowRepositoryScopeForRedRecovery }
      : {}),
    ...(input.allowRepositoryScopeForGreenNoChange !== undefined
      ? { allowRepositoryScopeForGreenNoChange: input.allowRepositoryScopeForGreenNoChange }
      : {}),
    ...(input.verifierOwner ? { executionContext: {
      workspaceRoot: input.verifierOwner.workspaceRoot,
      taskId: input.verifierOwner.taskId,
      contractHash: input.verifierOwner.contractHash,
      workingDirectory: identity.cwd,
      environmentFingerprint: identity.envKey,
      targetSelectors: commandIdentity?.targetSelectors ?? [],
      ...(input.resolvedExecutable ? { resolvedExecutable: input.resolvedExecutable } : {}),
    } } : {}),
    execution: {
      working_directory: relativeCwd,
      ...(input.executionBackend ? { environment_policy: input.executionBackend } : {}),
      ...(primaryExecutionTarget ? { target: primaryExecutionTarget } : {}),
    },
  });
  if (!receipt) return null;
  if (input.canPublish && !input.canPublish()) return null;
  const check = activeHostCheck();
  if (check) {
    const closure = receipt.inputClosure;
    if (check.id !== input.toolCallId || input.executionBackend !== 'host-process' ||
        check.command !== input.command || check.root !== identity.cwd || !check.current() ||
        closure?.mode !== 'bound' || [...check.files].some(([name, content]) =>
          closure.digests[name] !== createHash('sha256').update(content).digest('hex'))) return null;
    receipt.host_check = {
      kind: 'private-node-snapshot', environment_policy: 'private-node-offline-v1', tool_call_id: check.id,
      inputs_digest: sha256Canonical(Object.fromEntries(check.files)),
    };
  }
  if (pointTarget && cases.length > (receipt.tests_total ?? 0)) delete receipt.target;
  const validAssertionTargets = assertionTargets.filter(entry =>
    entry.cases.length <= (receipt.tests_total ?? 0));
  if (assertionTarget && receipt.target === assertionTarget &&
      !validAssertionTargets.some(entry => entry.target === assertionTarget)) delete receipt.target;
  const proofTargets = (() => {
    if (!receipt.target) return [];
    if (receipt.target.startsWith(POINT_TARGET_PREFIX)) return validAssertionTargets;
    if (isAssertionWitnessTarget(receipt.target)) {
      const primary = validAssertionTargets.find(entry => entry.target === receipt.target);
      return primary ? [primary, ...validAssertionTargets.filter(entry => entry.target !== receipt.target)] : [];
    }
    return [];
  })();
  const caveats = verifierEvidenceCaveats(receipt);
  if (caveats.length > 0 && !receipt.summary.includes(caveats[0]!)) {
    receipt.summary = [receipt.summary, ...caveats].join('\n');
  }
  const stdoutDigest = pointTarget || proofTargets.length > 0
    ? createHash('sha256').update(input.stdout ?? '').digest('hex') : undefined;
  const event = recordVerifierAttempt(input.sessionEvents, {
    turn_id: input.turnId,
    command_preview: input.command,
    authoritative: true,
    exit_code: input.exitCode,
    ...(input.toolCallId !== undefined ? { tool_call_id: input.toolCallId } : {}),
    receipt,
    ...(input.failedExecution ? { failed_execution: {
      ...input.failedExecution, order: { sessionId: input.sessionEvents.session_id, seq: input.sessionEvents.nextSeq },
    } } : {}),
    ...(input.toolCallId && stdoutDigest && pointTarget && receipt.target === pointTarget ? { point_execution: {
      cases, stdout_digest: stdoutDigest,
      digest: pointExecutionDigest(receipt, cases, stdoutDigest, input.sessionEvents.session_id, input.turnId,
        input.sessionEvents.nextSeq, input.toolCallId),
    } } : {}),
    ...(input.toolCallId && stdoutDigest && proofTargets.length > 0 ? { assertion_execution: {
      targets: proofTargets, stdout_digest: stdoutDigest,
      digest: assertionExecutionDigest(receipt, proofTargets, stdoutDigest, input.sessionEvents.session_id,
        input.turnId, input.sessionEvents.nextSeq, input.toolCallId),
    } } : {}),
  });
  // The event wrapper is already serialized. Project its order onto a new
  // live receipt; restore reconstructs this same projection from the wrapper.
  const orderedReceipt = { ...receipt, order: { sessionId: event.session_id, seq: event.seq } };
  upsertVerifierReceipt(input.ledger, orderedReceipt);
  // An ordinary run must never claim an identical environment to a private copy.
  if (check) input.cache.delete(identity.key);
  else input.cache.set(identity.key, {
    receipt: orderedReceipt,
    writeCountAtCache: input.writeCount,
    cwd: identity.cwd,
    envKey: identity.envKey,
  });
  return orderedReceipt;
}

/** Cache entry contract for verifier-run dedup (see chatEngineContracts). */
export interface VerifierReceiptCacheEntry {
  receipt: BoundChatVerifierReceipt;
  writeCountAtCache: number;
  cwd: string;
  envKey: string;
}

/**
 * Identity of a verifier cache slot: the command's structural identity plus
 * the PHYSICAL working directory and an execution-environment fingerprint.
 * A cache keyed by the command string alone reuses a receipt captured in a
 * different directory or environment, which is not the same verification.
 */
export function resolveVerifierCacheIdentity(input: {
  projectRoot: string;
  command: string;
  cwd?: string;
  envKey?: string;
}): { key: string; cwd: string; envKey: string } {
  const requested = input.cwd?.trim() ?? '.';
  const profile = getScopedExecutionProfile(process.env['BABEL_EXECUTION_PROFILE']);
  const appAlias = /^[/\\]app(?:[/\\]|$)/i.test(requested.trim()) &&
    (resolveExecutionProfile(profile).name === 'benchmark_container' || shouldUseDockerSandbox(profile));
  const cwd = canonicalizeContained(resolveSandboxProjectPath(input.projectRoot, requested, appAlias));
  const envKey = input.envKey ?? verifierEnvironmentKey({ ...process.env, BABEL_PROJECT_ROOT: path.resolve(input.projectRoot) });
  return {
    key: `${verifierReceiptIdentityKey(input.command)}::cwd=${cwd}::env=${envKey}`,
    cwd,
    envKey,
  };
}

/**
 * Stable fingerprint of the execution environment a verifier would run in.
 * Every supplied variable contributes: the host cannot infer whether a custom
 * variable affects a project verifier. Only the aggregate digest is persisted;
 * variable names and values never appear in receipts.
 */
export function verifierEnvironmentKey(env: NodeJS.ProcessEnv = process.env): string {
  const relevant = JSON.stringify(Object.keys(env).sort().map(key => [key, env[key] ?? null]));
  return createHash('sha256').update(`${process.platform}\n${relevant}`).digest('hex');
}

/**
 * Decide whether a cached verifier receipt may be reused INSTEAD of executing.
 * Reuse requires the same write count AND the receipt's bound workspace
 * revision to still match the live tree: some shell actions mark receipts
 * stale without bumping writeCount, so the counter alone can authorize a
 * stale rerun-skip. An unevaluable or moved revision must execute (fail
 * closed). Same-state reuse stays legitimate.
 */
export function shouldReuseCachedVerifierReceipt(
  projectRoot: string,
  receipt: BoundChatVerifierReceipt,
): boolean {
  if (receipt.inputClosure?.mode === 'unsupported'
    || receipt.inputClosure?.reuseEligible === false) return false;
  const currency = evaluateChatVerifierReceiptCurrencySync(projectRoot, receipt);
  return currency !== null && currency.stale === false;
}

function verifierReceiptIdentityKey(command: string): string {
  // Execution identity, NOT coverage identity: the structural identityKey
  // collapses argument detail by design (coverage matching), which would
  // alias distinct executions (pytest -m slow vs pytest -m fast, npm test vs
  // npm test -- --coverage) into one cache slot / ledger entry. The
  // fingerprint preserves executable, argument order, values and quoting.
  return (
    verifierExecutionFingerprint(command) ||
    command.trim().replace(/\s+/g, ' ')
  );
}

export function prepareKernelVerifierInput(
  lastVerifierReceipt: BoundChatVerifierReceipt | null,
  executedVerifierLedger?: readonly BoundChatVerifierReceipt[] | null,
): {
  lastVerifierReceipt: ExecutorVerifierReceipt | null;
  executedVerifierLedger: ExecutorVerifierReceipt[] | null;
  verifierEvidenceErrors: string[];
} {
  const hasExplicitLedger = executedVerifierLedger !== undefined && executedVerifierLedger !== null;
  const errors: string[] = [];
  let adaptedLast: ExecutorVerifierReceipt | null = null;
  if (lastVerifierReceipt) {
    const res = toExecutorVerifierReceipt(lastVerifierReceipt);
    if (res.ok) {
      adaptedLast = res.receipt;
    } else if (!hasExplicitLedger) {
      // With no canonical ledger, the legacy last receipt is the only evidence
      // available and its adaptation failure must fail closed. With an explicit
      // ledger, lastVerifierReceipt is display/backward-compatibility state only.
      errors.push(...res.errors);
    }
  }

  const adaptedLedger = hasExplicitLedger ? [] as ExecutorVerifierReceipt[] : null;
  if (hasExplicitLedger) {
    for (const receipt of executedVerifierLedger ?? []) {
      const res = toExecutorVerifierReceipt(receipt);
      if (res.ok) {
        adaptedLedger!.push(res.receipt);
      } else {
        errors.push(...res.errors);
      }
    }
  }

  return {
    lastVerifierReceipt: hasExplicitLedger ? null : adaptedLast,
    executedVerifierLedger: adaptedLedger,
    verifierEvidenceErrors: errors,
  };
}

/** Rejoin canonical selector projections to the host's original receipts safely. */
export function selectLedgerReceiptsById<T extends { receiptId?: string }>(
  ledger: readonly T[],
  selected: readonly { receiptId?: string }[],
): T[] {
  const ids = new Set(selected.map(receipt => receipt.receiptId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0));
  return ledger.filter(receipt => typeof receipt.receiptId === 'string' && ids.has(receipt.receiptId));
}

export { toExecutorVerifierReceipt } from '../evidence/chatRevisionBinding.js';
