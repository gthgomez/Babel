/**
 * Shared coding-loop services used by Chat (and available to Deep).
 */

export {
  DEFAULT_READ_WINDOW_LINES,
  decideReadInjection,
  evaluateReadRequest,
  formatReadObservation,
  projectFileRead,
  formatReadFailureObservation,
  formatReadWindowBanner,
  invalidateReadCacheForPath,
  makeReadInjectionKey,
  readPathKey,
  rememberReadInjection,
  selectReadWindow,
  type ReadInjectionCache,
  type ReadInjectionDecision,
  type ReadRangeRequest,
  type ReadWindow,
} from './readWindow.js'

export {
  compileObservation,
  formatCompiledObservation,
  formatVerifierReceiptSummary,
  parseStructuredFailures,
  OBSERVATION_SPILL_THRESHOLD,
  type CompiledObservation,
} from './observationCompiler.js'

export {
  evaluatePostWriteRepairTurn,
  investigationToolsAvailable,
  INVESTIGATION_TOOL_NAMES,
  isUnproductiveRepeat,
  resolveNextTurnToolAccess,
  toolsForNextTurn,
  type NextTurnToolPolicy,
} from './postWritePolicy.js'

export {
  pairToolResultsByActionIdentity,
  rebuildPairedToolTurn,
  resolveDurableToolCallId,
} from './toolIdentity.js'

export {
  applyUniqueEdit,
  detectLineEnding,
  formatEditObservation,
  type EditApplyResult,
} from './editApply.js'

export {
  classifyFailureSurface,
  isRepeatedSameError,
  type FailureSurface,
  type FailureSurfaceKind,
  type RepairDiagnosis,
  type RepairDiagnosisKind,
} from './failureSurface.js'

export {
  applyWorkingStateEvent,
  createWorkingState,
  formatWorkingStateBlock,
  isWorkingStateMessage,
  preserveWorkingStateMessages,
  recordControllerRecoveryStrategy,
  recoveryEvidenceKey,
  formatRecoveryReadReference,
  restoreWorkingStateSnapshot,
  sameRecoveryBinding,
  RECOVERY_EVIDENCE_TOOLS,
  targetMatchesGate,
  upsertWorkingStateMessage,
  WORKING_STATE_MARKER,
  WORKING_STATE_NAME,
  type RecoveryEvidenceProvenance,
  type RecoveryReadEvidence,
  type RecoveryReadRecord,
  type RecoveryCandidateBinding,
  type WorkingState,
} from './workingState.js'

export {
  canAuthorizeVerifiedComplete,
  classifyFailureOrigin,
  classifyVerificationCommand,
  isCatOrTypeCommand,
  requiredStagesForRisk,
  riskLevelFromProfile,
  type RiskProfile,
  type VerificationStage,
} from './verificationStages.js'

export {
  attachMatchContext,
  buildBoundedRepoMap,
  formatSearchHits,
} from './navigation.js'

export { decideProgressIntervention } from './progressSignals.js'

export {
  EditReflectionTracker,
  EDIT_REFLECTION_CAP_MARKER,
  MAX_EDIT_REFLECTION_ROUNDS,
  formatEditReflectionCapSurface,
  formatEditReflectionNote,
  type EditReflectionDecision,
} from './reflection.js'

export {
  resetOneShotSnapshot,
  snapshotOnce,
  type OneShotPolicySnapshot,
} from './oneShotToolPolicy.js'

export {
  applyEditFormatOutcome,
  createEditFormatSession,
  formatEditFormatTelemetryLine,
  resolveActiveEditFormat,
  resolveEditFormatFailureStreakThreshold,
  resolveEditFormatFamily,
  resolveEditFormatLadder,
  DEFAULT_EDIT_FORMAT_FAILURE_STREAK,
  DEFAULT_EDIT_FORMAT_LADDER,
  EDIT_FORMAT_REGISTRY,
  type EditFormatId,
  type EditFormatModelIdentity,
  type EditFormatOutcome,
  type EditFormatSession,
  type EditFormatSessionState,
  type EditFormatTelemetrySnapshot,
} from './editFormatPolicy.js'
