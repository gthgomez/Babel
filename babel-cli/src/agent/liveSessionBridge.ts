/**
 * liveSessionBridge.ts — H2 live wiring for InstructionManifestV1 + LiveSession.
 *
 * Binds policy-bound session authority into Chat dual-write / resume without
 * competing with sessionEvents or threadEventLog as the durable event source.
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import {normalizeChatExecutionScope} from './chatExecutionScope.js';
import { inferFreshTaskAcceptance } from './taskAcceptanceMeaning.js';
import { explicitNodeTestFileArgs, isAuthoritativeVerifierCommand, isBareBuiltInVerifier, resolveHonestyRequiredVerifiers } from './completionGatePolicy.js';
import { foregroundTaskClauses, formatArgvAsCommand, parseForegroundCommandClause } from '../utils/commandArgv.js';
import { singleProcessObservationCommand } from '../utils/processObservationRequest.js';
import { sameVerifierArgv, uniqueVerifierCommands } from '../services/verifierIdentity.js'
import { isRepairWithSuite } from './task-edit-constraints.js'
import { bindRequestedOutputLine } from './requested-output-line.js';
import { hasRequestedLocalExecution, requestedLocalExecutionAcceptance, taskProhibitsRequestedCommand } from './requestedLocalExecution.js';
import {
  bindExecutableVerifiersToTaskAcceptance,
  commandsMatchForExecutableBinding,
  explicitCriterionVerifierCommands,
  mergeTrustedVerifierCommands,
  projectFreshPointRequirements,
  relevanceBoundVerifierInputFiles,
} from './taskAcceptanceExecutableBinding.js';
import { isExplicitPointEntry, snapshotPointVerifierInputs } from './pointVerifierWitness.js';
import { designatedWitnessProtectedInputs, existingNodeVerifierInputFiles } from './taskAcceptanceProtectedInputs.js';
import { contractVerifierCommands } from './verifierDependencyAdmission.js';
import {
  computePublicApiSurface,
  hasPublicApiPreservationClause,
  publicApiFreezeRef,
  publicApiPreservationMode,
  requestedDependencyVersion,
} from './publicApiPreservation.js';
import { join } from 'node:path';
import { sha256Canonical } from '../acceptance/canonical.js';
import { acceptanceCriterionPoint, canonicalCommandFromFrozenVerification, explicitCriterionVerifierLink, materializeExecutableVerification } from './taskAcceptanceExecutableBinding.js';
import { pointVerifierWitness } from './pointVerifierWitness.js';
import { observeBaselineRedVerifier } from './baselineRedVerifierWitness.js';
import { taskBehaviorPointForVerification } from './taskBehaviorPoint.js';
import { isDeclaredVerifierCommand } from '../pipeline/planVerifierInjection.js';
import { readVerifierCommandInput, verifierCommandInputFiles } from './verifierCommandInputs.js';
import { stripJsComments } from './verifierBehaviorEvidence.js';
import {
  freezeExportAdditionWitness,
  requestedExportAdditions,
} from './exportAdditionWitness.js';
import {
  buildInstructionManifestV1,
  validateInstructionManifestV1,
  type IdentityDeliveredFragment,
  type InstructionManifestV1,
  type InstructionPrecedence,
} from './instructionManifest.js';
import {
  projectLiveSession,
  canMutateWithIdempotencyKey,
  mayBlindRetryInterrupted,
  liveSessionsEquivalentForResume,
  type LiveSessionV1,
} from './liveSession.js';
import {
  loadSessionEventLogFromDir,
  loadSessionEventLogForResume,
  recordBudgetSnapshot,
  type SessionEventLog,
} from './sessionEvents.js';
import {
  loadThreadEventLogFromDir,
  ThreadEventLogRestoreError,
  type ThreadEventLog,
} from './threadEventLog.js';
import { compileChatStack, resolveStackBudgetForClass, type ChatCompiledStack } from './chatStackCompile.js';
import {
  buildTaskContractV1,
  freezeTaskContract,
  validateTaskContractV1,
  type TaskContractV1,
} from './taskContract.js';
import type { BabelMode } from '../executor/contracts.js';
import {validateTaskModeCompanion,MODE_REVISION_HISTORY_REF,type TaskModeHistory} from './taskModeRevision.js';
import {assertObjectiveLifecycle,activeObjectiveSessionLog,activeAcceptanceSessionLog,TASK_OBJECTIVE_LIFECYCLE_FILENAME,OBJECTIVE_LIFECYCLE_REF,type TaskObjectiveLifecycleV1} from './taskObjectiveLifecycle.js';
import { renameCheckpointSync, writeCheckpointFileSync, type AtomicCheckpointRenameOptions } from '../utils/atomicCheckpointFile.js';

export const INSTRUCTION_MANIFEST_FILENAME = 'instruction-manifest.json';
export const TASK_CONTRACT_FILENAME = 'task-contract.json';
export const TASK_MODE_HISTORY_FILENAME = 'task-mode-history.json';
export const LIVE_SESSION_SNAPSHOT_FILENAME = 'live-session-snapshot.json';
export const CHECKPOINT_JOURNAL_FILENAME = 'live-session-checkpoint.journal.json';

export interface CheckpointJournal {
  schema_version: 1;
  batch_id: string;
  status: 'prepared' | 'committed';
  backups_ready: boolean;
  targets: string[];
}

export function writeCheckpointJournal(
  runDir: string,
  journal: CheckpointJournal,
): void {
  writeCheckpointFileSync(
    join(runDir, CHECKPOINT_JOURNAL_FILENAME),
    JSON.stringify(journal, null, 2),
  );
}

/** Recover an interrupted multi-artifact checkpoint before reading session state. */
export function recoverCheckpointArtifacts(runDir: string, renameOptions?: AtomicCheckpointRenameOptions): void {
  const journalPath = join(runDir, CHECKPOINT_JOURNAL_FILENAME);
  if (!existsSync(journalPath)) return;
  let journal: CheckpointJournal;
  try {
    journal = JSON.parse(readFileSync(journalPath, 'utf-8')) as CheckpointJournal;
  } catch (error) {
    throw new LiveSessionAuthorityError(
      'CHECKPOINT_JOURNAL_INVALID',
      `Checkpoint journal is not valid JSON in ${runDir}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (
    journal.schema_version !== 1 ||
    !journal.batch_id ||
    !Array.isArray(journal.targets) ||
    journal.targets.length === 0 ||
    new Set(journal.targets).size !== journal.targets.length ||
    journal.targets.some(
      (filename) =>
        typeof filename !== 'string' ||
        filename.length === 0 ||
        filename === '.' ||
        filename === '..' ||
        filename.includes('/') ||
        filename.includes('\\') ||
        filename.includes(':'),
    )
  ) {
    throw new LiveSessionAuthorityError(
      'CHECKPOINT_JOURNAL_INVALID',
      `Checkpoint journal is invalid in ${runDir}`,
    );
  }
  const remove = (path: string): void => {
    try {
      if (existsSync(path)) unlinkSync(path);
    } catch (error) {
      throw new LiveSessionAuthorityError(
        'CHECKPOINT_RECOVERY_FAILED',
        `Unable to remove checkpoint sidecar ${path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  // Do not consume backups until every primary is restored. A later sharing
  // failure must leave this entire recovery repeatable, including prior targets.
  for (const filename of journal.targets) {
    const target = join(runDir, filename);
    const tmp = `${target}.${journal.batch_id}.tmp`;
    const bak = `${target}.${journal.batch_id}.bak`;
    if (journal.status === 'prepared' && journal.backups_ready) {
      if (existsSync(bak)) {
        copyFileSync(bak, tmp);
        renameCheckpointSync(tmp, target, renameOptions);
      }
      else if (!existsSync(tmp) && existsSync(target)) remove(target);
    }
  }
  // Once restoration is complete, atomically switch to cleanup-only recovery.
  // A cleanup interruption can no longer mistake a restored primary for a new one.
  writeCheckpointJournal(runDir, { ...journal, status: 'committed' });
  for (const filename of journal.targets) {
    const target = join(runDir, filename);
    const tmp = `${target}.${journal.batch_id}.tmp`;
    const bak = `${target}.${journal.batch_id}.bak`;
    remove(tmp);
    remove(bak);
  }
  remove(journalPath);
}

export interface LiveSessionAuthority {
  instructionManifest: InstructionManifestV1;
  taskContract: TaskContractV1;
  taskModeHistory?: TaskModeHistory;
  taskObjectiveLifecycle?: TaskObjectiveLifecycleV1;
  chatStack?: ChatCompiledStack;
}

/** Mode-derived authority is unusable without its complete original ceiling. */
export function assertAuthorityModeHistory(authority:LiveSessionAuthority):void{
  const history=authority.taskModeHistory;
  if(history===undefined){
    if(authority.taskContract.provenance.source==='taskModeRevision'||authority.taskContract.provenance.records.some(record=>record.kind==='risk_analysis'&&record.ref===MODE_REVISION_HISTORY_REF))throw new LiveSessionAuthorityError('MODE_HISTORY_MISSING','The retained mode revision requires its matching history');
    return;
  }
  if(validateTaskModeCompanion(authority.taskContract,history).length||history.schema_version===2&&!authority.taskContract.provenance.records.some(record=>record.ref===OBJECTIVE_LIFECYCLE_REF))throw new LiveSessionAuthorityError('MODE_HISTORY_INVALID','The retained mode history is invalid or unsupported and cannot authorize execution');
}

function loadAuthorityModeHistory(runDir:string,authority:LiveSessionAuthority):LiveSessionAuthority{
  const path=join(runDir,TASK_MODE_HISTORY_FILENAME);
  if(existsSync(path)){
    try{authority.taskModeHistory=JSON.parse(readFileSync(path,'utf8')) as TaskModeHistory;}
    catch{throw new LiveSessionAuthorityError('MODE_HISTORY_INVALID','The retained mode history is corrupt and cannot authorize execution');}
  }
  assertAuthorityModeHistory(authority);
  const lifecyclePath=join(runDir,TASK_OBJECTIVE_LIFECYCLE_FILENAME);
  if(existsSync(lifecyclePath)){
    try{authority.taskObjectiveLifecycle=JSON.parse(readFileSync(lifecyclePath,'utf8')) as TaskObjectiveLifecycleV1;}
    catch{throw new LiveSessionAuthorityError('OBJECTIVE_LIFECYCLE_INVALID','The objective lifecycle is corrupt');}
  }
  try{
    const thread=authority.taskObjectiveLifecycle?loadThreadEventLogFromDir(runDir):null;
    if(authority.taskObjectiveLifecycle&&!thread)throw new Error('Canonical objective attempts are missing');
    assertObjectiveLifecycle(authority,authority.taskObjectiveLifecycle,thread?{thread,session:loadSessionEventLogForResume(runDir,thread.thread_id)}:undefined);
  }catch{throw new LiveSessionAuthorityError('OBJECTIVE_LIFECYCLE_INVALID','The objective lifecycle or its canonical attempt binding is missing, invalid or unsupported');}
  return authority;
}

export class LiveSessionAuthorityError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'LiveSessionAuthorityError'
    this.code = code
  }
}

function writeJsonAtomic(path: string, value: unknown): void {
  const tempPath = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(tempPath, JSON.stringify(value, null, 2), 'utf-8')
    // Windows security/indexing processes can briefly hold the destination
    // after a synchronous write. Keep the durable rename atomic, but absorb a
    // bounded transient lock instead of turning authority initialization into
    // a false session failure.
    let lastError: unknown
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        renameSync(tempPath, path)
        lastError = undefined
        break
      } catch (error: unknown) {
        lastError = error
        const code =
          typeof error === 'object' && error !== null && 'code' in error
            ? String((error as { code?: unknown }).code)
            : ''
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(code) || attempt === 5) throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * 2 ** attempt)
      }
    }
    if (lastError !== undefined) throw lastError
  } finally {
    try {
      rmSync(tempPath, { force: true })
    } catch {
      // The durable target has already been renamed or the original error wins.
    }
  }
}

/**
 * Resolve InstructionManifestV1 + frozen TaskContractV1 for a Chat session.
 */
function identityFragmentPrecedence(fragment: IdentityDeliveredFragment): InstructionPrecedence {
  switch (fragment.id) {
    case 'session:claude':
    case 'session:project_context':
    case 'session:repo_map':
      return 'project';
    default:
      return 'identity';
  }
}

/** Project-relative paths protected when a caller supplies no explicit set. */
export const DEFAULT_PROTECTED_PATHS = ['.env', '.git'] as const

export function resolveLiveSessionAuthority(input: {
  mode: BabelMode;
  taskId?: string;
  projectRoot: string | null;
  executionScope?: import('./chatExecutionScope.js').ChatExecutionScope;
  /**
   * Trusted instruction root. When set, compiler selection is scoped to it so
   * candidate-controlled target instructions do not appear as manifest
   * authority (matches the delivered stack in chatCore).
   */
  instructionRoot?: string;
  task: string;
  taskClass?: string;
  /** The exact stack installed by Chat preparation, rather than a second compilation. */
  compiledChatStack?: ChatCompiledStack;
  modelId?: string;
  verifierRequirements?: string[];
  /** Trusted discovered project test commands (e.g. package.json scripts). */
  projectTestCommands?: string[];
  maxTurns?: number;
  objectiveLifecycle?: boolean;
  protectedPaths?: string[];
  /**
   * Delivered session-identity fragments (from the identity reader). When
   * present they are recorded in the instruction manifest with their source
   * path, tier, delivered digest, and truncation so the manifest reflects
   * instructions actually delivered to the provider.
   */
  systemContextFragments?: readonly IdentityDeliveredFragment[];
}): LiveSessionAuthority {
  const scope=normalizeChatExecutionScope(input);
  if(scope.kind==='conversation'&&(input.instructionRoot||(input.compiledChatStack&&input.compiledChatStack.project_root!==null)))throw new Error('Conflicting project context in conversation authority');
  const chatStack = input.compiledChatStack ?? compileChatStack({
    // Trusted instructionRoot may intentionally differ from the execution root.
    ...(scope.kind==='conversation'?{executionScope:scope}:{}),
    projectRoot: input.instructionRoot ?? input.projectRoot,
    task: input.task,
    promptBudgetChars: resolveStackBudgetForClass(input.taskClass),
    ...(input.modelId ? { modelId: input.modelId } : {}),
  });

  const deliveredIdentityRules = (input.systemContextFragments ?? []).map((fragment) => ({
    rule_id: fragment.id,
    source: fragment.source,
    content: fragment.delivered_content,
    precedence: identityFragmentPrecedence(fragment),
    scope: 'session' as const,
    selection_reason: `system_context:${fragment.tier}`,
    policy_class: 'advisory' as const,
    ...(fragment.source_digest ? { source_digest: fragment.source_digest } : {}),
    delivered_content_digest: fragment.delivered_content_digest,
    included_chars: fragment.delivered_chars,
  }));

  const instructionManifest = buildInstructionManifestV1({
    mode: input.mode,
    ...(input.taskClass ? { taskClass: input.taskClass } : {}),
    chatStack,
    inlineRules: [
      ...deliveredIdentityRules,
      {
        rule_id: 'safety:workspace-scope',
        source: 'chat-safety-adapter',
        content: 'Prefer workspace-scoped tools; never escape the project root.',
        precedence: 'safety',
        selection_reason: 'always_on_safety',
        policy_class: 'mechanical',
      },
      {
        rule_id: 'verifier:task-guidance',
        source: 'chat-verifier-adapter',
        content: 'Do not claim completion without verification evidence when required.',
        precedence: 'verifier',
        selection_reason: 'always_on_verifier',
        policy_class: 'mechanical',
      },
    ],
  });

  const inferred = inferFreshTaskAcceptance(input.task)
  const inferredMeaning = input.projectRoot ? projectFreshPointRequirements(inferred, input.task) : inferred
  const declaredVerifiers = explicitCriterionVerifierCommands(inferredMeaning)
  const resolvedTaskVerifiers = resolveHonestyRequiredVerifiers({ task: input.task });
  const foregroundVerifiers = foregroundTaskClauses(inferredMeaning.activeProse).flatMap(clause => {
    const argv = parseForegroundCommandClause(clause);
    return argv ? [formatArgvAsCommand(argv)] : [];
  });
  // Do not give a required suite a second obligation that forbids checking a later revision.
  // Only an unqualified literal in a mixed task can use this path. Discovery,
  // coverage aliases and arbitrary scripts cannot opt an operation into retry.
  const requiredChecks = input.verifierRequirements?.length ? input.verifierRequirements : resolvedTaskVerifiers
  const routineChecks = input.projectRoot ? foregroundVerifiers.filter(command =>
    isBareBuiltInVerifier(command) && requiredChecks.some(required => sameVerifierArgv(required, command)) &&
    isRepairWithSuite(inferredMeaning.activeProse, command) &&
    !taskProhibitsRequestedCommand(inferredMeaning.activeProse, command, input.projectRoot)) : []
  // A task-authored test command constrains point evidence even if its
  // inputs are missing or unsupported. Never substitute a discovered script.
  const preferredPointVerifiers = [...declaredVerifiers, ...resolvedTaskVerifiers, ...foregroundVerifiers]
    .filter(command => explicitNodeTestFileArgs(command) !== null || /^npm\s+(?:run\s+)?test(?:\s|$)/.test(command))
  // Only positive requirements independently recognized by the runtime's
  // resolver can add a runner. Foreground mentions alone grant no authority.
  const resolvedPointVerifiers = input.projectRoot && !input.verifierRequirements?.length
    ? declaredVerifiers.filter(command => (isExplicitPointEntry(command) || /^npm\s+run\s+test$/.test(command)) &&
        resolvedTaskVerifiers.some(resolved => commandsMatchForExecutableBinding(command, resolved)))
    : [];
  const observation = scope.kind === 'project' && input.projectRoot && inferredMeaning.structurallyComplete && !inferredMeaning.unresolved &&
    inferredMeaning.criteria.length === 1 ? singleProcessObservationCommand(input.task) : null;
  const observedVerifier = observation === null ? undefined : resolvedTaskVerifiers.find(command =>
    isBareBuiltInVerifier(command) && commandsMatchForExecutableBinding(command, observation));
  const trustedVerifierCommands = mergeTrustedVerifierCommands({
    requiredVerifierCommands: [...(input.verifierRequirements ?? []), ...resolvedPointVerifiers,
      ...(observedVerifier ? [observedVerifier] : [])],
    projectTestCommands: input.projectTestCommands ?? [],
  }).filter(command => !taskProhibitsRequestedCommand(inferredMeaning.activeProse, command, input.projectRoot))
  const existingVerifierInputFiles = input.projectRoot
    ? existingNodeVerifierInputFiles(input.projectRoot, inferredMeaning, undefined, trustedVerifierCommands)
    : []
  const publicApiRecords = input.projectRoot && hasPublicApiPreservationClause(input.task)
    ? (() => {
        const surface = computePublicApiSurface(input.projectRoot!)
        return surface ? [{ kind: 'derived_acceptance' as const, ref: publicApiFreezeRef(surface, {
          mode: publicApiPreservationMode(input.task),
        }) }] : []
      })()
    : [];
  const meaning = bindExecutableVerifiersToTaskAcceptance({
    meaning: inferredMeaning,
    trustedVerifierCommands,
    preferredPointVerifiers,
    existingVerifierInputFiles,
    ...(observedVerifier ? { freshProcessObservation: observedVerifier } : {}),
    publicApiFrozen: publicApiRecords.length > 0,
    ...(input.verifierRequirements?.length
      ? { explicitVerifierRequirementCommands: input.verifierRequirements }
      : {}),
    ...(input.projectRoot ? { defaultWorkingDirectory: '.', projectRoot: input.projectRoot } : {}),
  });
  // An explicitly demanded imperative verifier (e.g. "Run `node --test
  // test/math.test.mjs` before finishing.") that itself carries the frozen
  // point assertion binds the goal to that exact command. Requirements-section
  // bullets and prohibited/optional commands never use this path.
  const imperativeVerifier = resolvedTaskVerifiers.length === 1 && !input.verifierRequirements?.length
    ? resolvedTaskVerifiers[0]! : undefined
  if (imperativeVerifier && input.projectRoot && isDeclaredVerifierCommand(imperativeVerifier) &&
      new RegExp(String.raw`(?:run|execute)\s+` + '`?' + imperativeVerifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '`?' +
        String.raw`(?:(?!if\s+possible|&&|\.\./)[\s\S])*?\b(?:before\s+(?:completing|finishing|concluding|reporting|done|you\s+finish)|and\s+make\s+sure\s+it\s+passes)\b`, 'i')
        .test(input.task)) {
    for (const criterion of meaning.criteria) {
      if (!criterion.required || !criterion.verification.verifier_id.startsWith('meaning:')) continue
      const point = acceptanceCriterionPoint(criterion)
      if (!point) continue
      const witness = pointVerifierWitness(input.projectRoot, imperativeVerifier, point, {})
      if (!witness) continue
      const verification = materializeExecutableVerification(
        imperativeVerifier, '.', verifierCommandInputFiles(input.projectRoot, imperativeVerifier),
      )
      if (!verification) continue
      criterion.verification = { ...verification, target: witness.target }
      criterion.type = 'unit_test'
      criterion.verification_strategy =
        'The task demands this exact verifier, and its frozen inputs contain an exact assertion for the stated behavior.'
    }
  }
  // A stated additive export with a deterministic derivation from the frozen
  // surface is certified by a host behavioral observation of the candidate
  // module (see exportAdditionWitness). Unobservable or ambiguous additions
  // remain unbound and honest partial.
  if (input.projectRoot && publicApiRecords.length > 0) {
    const witness = freezeExportAdditionWitness({
      records: publicApiRecords,
      projectRoot: input.projectRoot,
      task: input.task,
    })
    if (witness) {
      const requested = new Set(witness.additions.map(item => item.name))
      const matchingCommands = trustedVerifierCommands.filter(command =>
        verifierCommandInputFiles(input.projectRoot!, command)
          .some(file => witness.additions.some(addition =>
            file === addition.file ||
            (() => {
              const content = readVerifierCommandInput(input.projectRoot!, file)
              return content !== null && stripJsComments(content).includes(addition.file)
            })()),
        ),
      )
      const command = matchingCommands.length === 1 ? matchingCommands[0]! : undefined
      let bound = false
      if (command) {
        for (const criterion of meaning.criteria) {
          if (!criterion.required || !criterion.verification.verifier_id.startsWith('meaning:')) continue
          if (!requestedExportAdditions(criterion.description).some(item => requested.has(item.name))) continue
          // Reuse the exact frozen verification already bound to this command
          // so receipt matching stays identical to the command-only criterion.
          const frozenCommandCriterion = meaning.criteria.find(item =>
            canonicalCommandFromFrozenVerification(item.verification) === command &&
            !item.verification.verifier_id.startsWith('meaning:'))
          if (!frozenCommandCriterion) continue
          criterion.verification = { ...structuredClone(frozenCommandCriterion.verification), target: witness.target }
          criterion.type = frozenCommandCriterion.type
          criterion.verification_strategy =
            'The requested additive export is settled by a host behavioral observation of its derived value and intact frozen exports on a passing frozen verifier.'
          bound = true
        }
      }
      if (bound) {
        meaning.provenance.push({
          kind: 'derived_acceptance',
          ref: `babel:export-addition-binding:v1:${sha256Canonical(witness.target).slice(0, 32)}`,
        })
      }
    }
  }
  // A bare "fix the failing test" request with one explicitly demanded
  // verifier and no stated literal outcome is certified only when that exact
  // verifier was red on the baseline and green on the candidate revision.
  if (input.projectRoot && scope.kind === 'project' &&
      resolvedTaskVerifiers.length === 1 && meaning.criteria.some(item =>
        item.required && item.verification.verifier_id.startsWith('meaning:')) &&
      /\b(?:fix|repair|resolve)\b/i.test(input.task) &&
      // Open-ended investigation goals are not certified merely because a
      // demanded check turned green; their diagnosis stays unverified.
      !/\b(?:investigate|diagnose|find\s+out\s+why|figure\s+out\s+why|root[- ]cause)\b/i.test(input.task)) {
    const command = resolvedTaskVerifiers[0]!
    const candidates = meaning.criteria.filter(criterion => {
      if (!criterion.required || !criterion.verification.verifier_id.startsWith('meaning:')) return false
      // A stated concrete behavior must earn its own point/assertion
      // witness; baseline-red certification is only for bare fix requests.
      if (taskBehaviorPointForVerification(criterion.description) ||
          requestedExportAdditions(criterion.description).length > 0 ||
          explicitCriterionVerifierLink(criterion) !== null ||
          /\bverified\s+by\s*:/i.test(criterion.description) ||
          /\b(?:returns?|equals?|outputs?|produces?|is)\s+(?:'[^']*'|"[^"]*"|-?\d|\[|\{|true|false|null)\b/i.test(criterion.description)) return false
      return true
    })
    // Only pay for the isolated baseline probe when a bare-fix criterion can
    // actually be bound. Most ordinary tasks state a concrete behavior.
    if (candidates.length > 0 && trustedVerifierCommands.includes(command) &&
        !taskProhibitsRequestedCommand(inferredMeaning.activeProse, command, input.projectRoot) &&
        isAuthoritativeVerifierCommand(command)) {
      const baseline = observeBaselineRedVerifier(input.projectRoot, command)
      if (baseline) {
        const frozenCommandCriterion = meaning.criteria.find(item =>
          canonicalCommandFromFrozenVerification(item.verification) === command &&
          !item.verification.verifier_id.startsWith('meaning:'))
        const verification = frozenCommandCriterion
          ? structuredClone(frozenCommandCriterion.verification)
          : materializeExecutableVerification(command, '.', existingVerifierInputFiles)
        if (verification) {
          for (const criterion of candidates) {
            criterion.verification = { ...verification, target: baseline.target }
            criterion.type = frozenCommandCriterion?.type ?? 'unit_test'
            criterion.verification_strategy =
              'The demanded verifier was red on the baseline and is settled by its green receipt on the candidate revision with frozen inputs intact.'
          }
          meaning.provenance.push({
            kind: 'derived_acceptance',
            ref: `babel:baseline-red-verifier:v1:${sha256Canonical(baseline.target).slice(0, 32)}`,
          })
        }
      }
    }
  }
  // A designated regression witness makes the already-present tests and their
  // script definitions protected inputs, enforced by the execution gate from
  // admission through completion. A relevance-bound inferred goal freezes the
  // verifier inputs that establish its relevance. Discovery candidates that
  // did not bind any criterion remain editable diagnostic project tests.
  const protectedPaths = new Set(input.protectedPaths ?? DEFAULT_PROTECTED_PATHS);
  if (input.projectRoot) {
    for (const path of [
      ...designatedWitnessProtectedInputs(input.projectRoot, meaning),
      ...relevanceBoundVerifierInputFiles(input.projectRoot, meaning),
      ...existingNodeVerifierInputFiles(input.projectRoot, meaning, undefined, [
        ...(input.verifierRequirements ?? []), ...contractVerifierCommands(meaning.criteria),
      ]),
    ]) {
      protectedPaths.add(path);
    }
  }
  // A stated dependency-version goal whose manifest the user explicitly
  // scopes edits to ("Only edit package.json") must be editable: the manifest
  // is both the demanded target and a verifier input. Integrity custody for
  // its scripts section is unchanged (scripts-slice hashing still flags a
  // rewritten test command), and every other verifier input stays protected.
  const dependencyGoal = requestedDependencyVersion(input.task);
  if (dependencyGoal) {
    const escapedFile = dependencyGoal.file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Only an explicit narrow edit scope makes the manifest writable; a
    // prohibition ("Do not edit package.json") never unlocks it.
    if (new RegExp(
      String.raw`\b(?:only\s+(?:edit|modify|change|update)\s+|(?:edit|modify|change|update)\s+(?:only\s+)?)${escapedFile}(?:\s+only)?\b`,
      'i',
    ).test(input.task) && !/\b(?:do\s+not|don['’]?t|never|must\s+not|should\s+not)\s+(?:edit|modify|change|update)\s+/.test(input.task)) {
      protectedPaths.delete(dependencyGoal.file);
    }
  }
  // Freeze every required executable criterion in order, including named
  // scripts. Discovery alone never contributes a completion obligation.
  const boundRequiredCommands = contractVerifierCommands(meaning.criteria.filter(item => item.required));
  const requiredVerifierCommands = uniqueVerifierCommands([
    ...(input.verifierRequirements ?? []),
    ...routineChecks,
    ...boundRequiredCommands,
  ]).filter(command => !taskProhibitsRequestedCommand(meaning.activeProse, command, input.projectRoot))
  const amendmentInputRecords = input.projectRoot && scope.kind === 'project'
    ? requiredVerifierCommands.flatMap(command => {
        const inputs = snapshotPointVerifierInputs(input.projectRoot!, command, protectedPaths);
        return (inputs?.caseRefs ?? []).map(ref => ({ kind: 'derived_acceptance' as const, ref }));
      })
    : [];
  // Only fresh project contracts acquire these criteria. Retained contracts
  // are loaded and continued with their original hashed acceptance rows.
  const observationBound = observedVerifier && boundRequiredCommands.some(command => sameVerifierArgv(command, observedVerifier));
  const requestedExecution = scope.kind === 'project' && !observationBound
    ? requestedLocalExecutionAcceptance({
        request: input.task,
        activeProse: meaning.activeProse,
        ...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
        existingCriteria: meaning.criteria,
        requiredRoutineChecks: routineChecks.filter(command => requiredVerifierCommands.some(required => sameVerifierArgv(required, command))),
      })
    : { criteria: [], provenance: [] };
  const replacesUnresolvedCommandMeaning = requestedExecution.criteria.length === 1 &&
    hasRequestedLocalExecution(requestedExecution.provenance, 'standalone') &&
    (meaning.unresolved || (meaning.criteria.length === 1 &&
      meaning.criteria[0]?.description.trim() === input.task.trim() &&
      meaning.criteria[0].verification.verifier_id.startsWith('meaning:')));
  const contract = freezeTaskContract(
    buildTaskContractV1({
      mode: input.mode,
      task_id:input.taskId??`task:${randomUUID()}`,
      user_request: input.task,
      task_class:
        (input.taskClass as TaskContractV1['task_class'] | undefined) ?? 'unknown',
       acceptance: [...(replacesUnresolvedCommandMeaning ? []
         : bindRequestedOutputLine(input.task, meaning.criteria, requestedExecution.criteria)), ...requestedExecution.criteria],
      non_goals: ['Do not expand scope beyond the user request'],
      protected_paths: [...protectedPaths],
      verifier_requirements: requiredVerifierCommands,
      ...(input.maxTurns !== undefined ? { max_turns: input.maxTurns } : {}),
      allowed_effects:
        scope.kind==='conversation' ? [] : input.mode === 'plan'
          ? ['read_only']
          : [
              'read_only',
              'idempotent',
              'reconcilable_mutation',
              'non_idempotent_local_effect',
            ],
      source: 'liveSessionBridge.resolveLiveSessionAuthority',
    provenance:[
      ...meaning.provenance,
      ...requestedExecution.provenance,
      ...publicApiRecords,
      ...amendmentInputRecords,
      ...(input.objectiveLifecycle ? [{kind:'risk_analysis' as const,ref:OBJECTIVE_LIFECYCLE_REF}] : []),
    ],
    }),
  );

  return { instructionManifest, taskContract: contract, chatStack };
}

/** Persist authority artifacts next to session-events.jsonl. */
export function persistLiveSessionAuthority(
  runDir: string,
  authority: LiveSessionAuthority,
): void {
  assertAuthorityModeHistory(authority);
  const semanticHistory=authority.taskObjectiveLifecycle?.objectives.some(objective=>objective.taskModeHistory?.schema_version===2);
  const semanticThread=semanticHistory?loadThreadEventLogFromDir(runDir):null;
  assertObjectiveLifecycle(authority,authority.taskObjectiveLifecycle,semanticThread?{thread:semanticThread,session:loadSessionEventLogForResume(runDir,semanticThread.thread_id)}:undefined);
  mkdirSync(runDir, { recursive: true });
  writeJsonAtomic(join(runDir, INSTRUCTION_MANIFEST_FILENAME), authority.instructionManifest);
  writeJsonAtomic(join(runDir, TASK_CONTRACT_FILENAME), authority.taskContract);
  if(authority.taskModeHistory)writeJsonAtomic(join(runDir,TASK_MODE_HISTORY_FILENAME),authority.taskModeHistory);
  if(authority.taskObjectiveLifecycle)writeJsonAtomic(join(runDir,TASK_OBJECTIVE_LIFECYCLE_FILENAME),authority.taskObjectiveLifecycle);
}

export function loadLiveSessionAuthority(
  runDir: string,
): LiveSessionAuthority | null {
  const manPath = join(runDir, INSTRUCTION_MANIFEST_FILENAME);
  const tcPath = join(runDir, TASK_CONTRACT_FILENAME);
  if (!existsSync(manPath) || !existsSync(tcPath)) return null;
  try {
    const instructionManifest = JSON.parse(
      readFileSync(manPath, 'utf-8'),
    ) as InstructionManifestV1;
    const taskContract = JSON.parse(readFileSync(tcPath, 'utf-8')) as TaskContractV1;
    return loadAuthorityModeHistory(runDir,{ instructionManifest, taskContract });
  } catch {
    return null;
  }
}

/** Load and validate durable authority; absence and corruption are distinct failures. */
export function loadLiveSessionAuthorityStrict(runDir: string): LiveSessionAuthority {
  const manPath = join(runDir, INSTRUCTION_MANIFEST_FILENAME)
  const tcPath = join(runDir, TASK_CONTRACT_FILENAME)
  if (!existsSync(manPath) || !existsSync(tcPath)) {
    throw new LiveSessionAuthorityError(
      'LIVE_AUTHORITY_MISSING',
      `Live session authority is incomplete in ${runDir}`,
    )
  }
  let instructionManifest: InstructionManifestV1
  let taskContract: TaskContractV1
  try {
    instructionManifest = JSON.parse(readFileSync(manPath, 'utf-8')) as InstructionManifestV1
    taskContract = JSON.parse(readFileSync(tcPath, 'utf-8')) as TaskContractV1
  } catch (error) {
    throw new LiveSessionAuthorityError(
      'LIVE_AUTHORITY_CORRUPT',
      `Live session authority is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const manifestErrors = validateInstructionManifestV1(instructionManifest)
  const contractErrors = validateTaskContractV1(taskContract)
  if (manifestErrors.length > 0 || contractErrors.length > 0) {
    throw new LiveSessionAuthorityError(
      'LIVE_AUTHORITY_INVALID',
      `Live session authority failed validation: ${[...manifestErrors, ...contractErrors].join(', ')}`,
    )
  }
  if (instructionManifest.mode !== taskContract.mode) {
    throw new LiveSessionAuthorityError(
      'LIVE_AUTHORITY_MODE_MISMATCH',
      'Instruction manifest and task contract modes do not match',
    )
  }
  return loadAuthorityModeHistory(runDir,{ instructionManifest, taskContract })
}

/**
 * Dual-write remaining budget snapshot into the durable session event log.
 */
export function dualWriteBudgetSnapshot(
  sessionLog: SessionEventLog,
  turnId: string | null,
  budgets: {
    turns_used: number;
    turns_remaining: number | null;
    tokens_used?: number;
    tokens_remaining?: number | null;
    repair_attempts_used?: number;
    repair_attempts_remaining?: number | null;
    infra_retries_used?: number;
    infra_retries_remaining?: number | null;
  },
): void {
  recordBudgetSnapshot(sessionLog, turnId, {
    turns_used: budgets.turns_used,
    turns_remaining: budgets.turns_remaining,
    ...(budgets.tokens_used !== undefined ? { tokens_used: budgets.tokens_used } : {}),
    ...(budgets.tokens_remaining !== undefined
      ? { tokens_remaining: budgets.tokens_remaining }
      : {}),
    ...(budgets.repair_attempts_used !== undefined
      ? { repair_attempts_used: budgets.repair_attempts_used }
      : {}),
    ...(budgets.repair_attempts_remaining !== undefined
      ? { repair_attempts_remaining: budgets.repair_attempts_remaining }
      : {}),
    ...(budgets.infra_retries_used !== undefined
      ? { infra_retries_used: budgets.infra_retries_used }
      : {}),
    ...(budgets.infra_retries_remaining !== undefined
      ? { infra_retries_remaining: budgets.infra_retries_remaining }
      : {}),
  });
}

/**
 * Project LiveSession from durable logs + optional restored authority.
 */
export function projectFromDurableSession(input: {
  sessionLog: SessionEventLog;
  threadLog?: ThreadEventLog;
  authority?: LiveSessionAuthority | null;
  budgetCeilings?: {
    turns?: number;
    tokens?: number;
    repair_attempts?: number;
    infra_retries?: number;
  };
  workspaceRevision?: string;
  authorizedObservationIds?: readonly string[];
}): LiveSessionV1 {
  const project=(sessionLog:SessionEventLog)=>projectLiveSession({
    sessionLog,
    ...(input.threadLog ? { threadLog: input.threadLog } : {}),
    ...(input.authority?.instructionManifest
      ? { instructionManifest: input.authority.instructionManifest }
      : {}),
    ...(input.budgetCeilings ? { budgetCeilings: input.budgetCeilings } : {}),
    ...(input.workspaceRevision
      ? { workspaceRevision: input.workspaceRevision }
      : {}),
    ...(input.authorizedObservationIds !== undefined
      ? { authorizedObservationIds: input.authorizedObservationIds }
      : {}),
  });
  const live=project(input.sessionLog),lifecycle=input.authority?.taskObjectiveLifecycle;
  if(!lifecycle)return live;
  const taskLive=project(activeObjectiveSessionLog(input.sessionLog,lifecycle));
  const acceptanceLive=project(activeAcceptanceSessionLog(input.sessionLog,lifecycle));
  // Uncertain historical effects still require reconciliation across objectives.
  const result={...taskLive,active_task:input.authority!.taskContract.user_request,tools:live.tools,verifier:acceptanceLive.verifier};
  if(acceptanceLive.terminal)result.terminal=acceptanceLive.terminal;else delete result.terminal;
  return result;
}

/** Persist a projected live-session snapshot for operator inspection. */
export function persistLiveSessionSnapshot(
  runDir: string,
  session: LiveSessionV1,
): void {
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    join(runDir, LIVE_SESSION_SNAPSHOT_FILENAME),
    JSON.stringify(session, null, 2),
    'utf-8',
  );
}

export function loadLiveSessionSnapshot(runDir: string): LiveSessionV1 | null {
  const p = join(runDir, LIVE_SESSION_SNAPSHOT_FILENAME);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf-8')) as LiveSessionV1;
  } catch {
    return null;
  }
}

/** Read the session's observation membership without treating lost authority as an empty set. */
export function loadLiveObservationMembership(runDir: string, sessionId: string): Set<string> | undefined {
  const snapshot = loadLiveSessionSnapshot(runDir);
  const ids = snapshot?.authorized_observation_ids;
  if (snapshot?.schema_version === 1 && snapshot.session_id === sessionId &&
    Array.isArray(ids) && ids.every(id => typeof id === 'string' && id.length > 0)) {
    return new Set(ids);
  }
  // Older sessions without observation artifacts did not need a membership record.
  const legacy = snapshot?.schema_version === 1 && snapshot.session_id === sessionId && ids === undefined;
  const absent = snapshot === null && !existsSync(join(runDir, LIVE_SESSION_SNAPSHOT_FILENAME));
  if ((legacy || absent) && !existsSync(join(runDir, 'context-checkpoint.json')) &&
    !existsSync(join(runDir, 'observations'))) {
    return new Set();
  }
  return undefined;
}

/**
 * Resume equivalence for H2: project twice from durable artifacts and compare.
 */
export function resumeEquivalenceFromDisk(runDir: string): {
  ok: boolean;
  mismatches: string[];
  live: LiveSessionV1 | null;
} {
  const sessionLog = loadSessionEventLogFromDir(runDir);
  if (!sessionLog) {
    return { ok: false, mismatches: ['missing_session_events'], live: null };
  }
  let authority: LiveSessionAuthority;
  try {
    authority = loadLiveSessionAuthorityStrict(runDir);
  } catch (error) {
    const code = error instanceof LiveSessionAuthorityError ? error.code : 'LIVE_AUTHORITY_INVALID';
    return { ok: false, mismatches: [`authority:${code}`], live: null };
  }
  let threadLog: ThreadEventLog | undefined;
  try {
    threadLog = loadThreadEventLogFromDir(runDir) ?? undefined;
  } catch (error) {
    const code = error instanceof ThreadEventLogRestoreError
      ? error.code
      : 'THREAD_EVENT_LOG_INVALID';
    return { ok: false, mismatches: [`thread_events:${code}`], live: null };
  }
  const a = projectFromDurableSession({
    sessionLog,
    ...(threadLog ? { threadLog } : {}),
    authority,
  });
  const b = projectFromDurableSession({
    sessionLog,
    ...(threadLog ? { threadLog } : {}),
    authority,
  });
  const eq = liveSessionsEquivalentForResume(a, b);
  const persisted = loadLiveSessionSnapshot(runDir);
  const snapshotEq = persisted
    ? liveSessionsEquivalentForResume(a, persisted)
    : { ok: true, mismatches: [] };
  const mismatches = [
    ...eq.mismatches.map((mismatch) => `projection:${mismatch}`),
    ...snapshotEq.mismatches.map((mismatch) => `snapshot:${mismatch}`),
  ];
  return { ok: mismatches.length === 0, mismatches, live: a };
}

export {
  canMutateWithIdempotencyKey,
  mayBlindRetryInterrupted,
  projectLiveSession,
};
