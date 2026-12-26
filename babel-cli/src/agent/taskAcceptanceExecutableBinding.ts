import { existsSync, statSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { canonicalJson, sha256Canonical } from '../acceptance/canonical.js'
import { formatArgvAsCommand, parseCommandArgv } from '../utils/commandArgv.js'
import {
  explicitNodeTestFileArgs,
  isAuthoritativeVerifierCommand,
  parseStructuredVerifierCommand,
} from './completionGatePolicy.js'
import type { AcceptanceRequirementV1, AcceptanceRequirementType, VerificationSpecV1 } from './taskContract.js'
import { MAX_CRITERIA, MAX_CRITERION_CHARS, POSITIVE_SUCCESS_SUFFIX, isQuantifiedArithmeticBehavior, labeledBehavioralGoalText, type AcceptanceMeaningSource, type TaskAcceptanceMeaning } from './taskAcceptanceMeaning.js'
import { finiteCallConjunction, inlinePointCheck, taskBehaviorPoint, taskBehaviorPointForVerification } from './taskBehaviorPoint.js'
import { discoveredPointInputs, POINT_TARGET_PREFIX, pointVerifierWitness } from './pointVerifierWitness.js'
import { legacyTaskProhibitsCommand, taskProhibitsCommand, v3TaskProhibitsCommand } from './taskCommandProhibitions.js'
import { analyzeVerifierIdentity } from '../services/verifierIdentity.js'
import { assertionEvidenceMatches, canonicalLiteral, splitTopLevel, stripDeadLiteralGuards, stripJsComments, stripSkippedRegistrations, testCaseSpans } from './verifierBehaviorEvidence.js'
import { nodeTestPassingCases } from './pointVerifierWitness.js'
import { markAdvisoryDocsGoals } from './advisoryDocsGoal.js'
import {
  exportAdditionExpectation,
  isPublicApiPreservationStatement,
  requestedDependencyVersion,
  requestedExportAdditions,
  splitPublicApiPreservationStatement,
  PUBLIC_API_PRESERVATION_STRATEGY,
} from './publicApiPreservation.js'
import {
  readVerifierCommandInput,
  verifierCommandInputFiles,
  type VerifierCommandInputOverrides,
} from './verifierCommandInputs.js'

function isUnresolvedCriterion(criterion: AcceptanceRequirementV1): boolean {
  return (
    criterion.verification.verifier_id.startsWith('meaning:') &&
    criterion.verification_strategy.includes('unresolved')
  )
}

export const ACCEPTANCE_EXECUTABLE_BINDING_REF = 'babel:acceptance-exec-bind:v1'
const CRITERION_VERIFIER_LINK_REF = 'babel:criterion-verifier-link:v1'

const FULLY_ANCHORED_POSITIVE_SUCCESS_TAIL = new RegExp(
  `^${POSITIVE_SUCCESS_SUFFIX.source}$`,
  'i',
)

function isFullyAnchoredPositiveSuccessTail(text: string): boolean {
  const trimmed = text.trim()
  return trimmed.length > 0 && FULLY_ANCHORED_POSITIVE_SUCCESS_TAIL.test(trimmed)
}

const COMPOUND_OR_NEGATED_RE =
  /\b(?:and|or|but|unless|except|when|if|not|fail|fails|failing|failed|error|errors|invalid|broken|red)\b/i

function structuredCommandIdentity(command: string): string | null {
  const parsed = parseStructuredVerifierCommand(command.trim(), {
    authoritySource: 'built_in_runner',
  })
  if (!parsed) return null
  return sha256Canonical({
    executable: parsed.executable.toLowerCase(),
    argv: parsed.args,
  })
}

/**
 * Reconstruct the full frozen verifier command (executable + full argv) for
 * identity comparison. Returns null when the representation is ambiguous or
 * cannot round-trip through the structured command parser (fail-closed).
 */
export function canonicalCommandFromFrozenVerification(
  verification: Pick<VerificationSpecV1, 'executable_id' | 'argv'>,
): string | null {
  const executable = verification.executable_id?.trim()
  const argv = verification.argv
  if (!executable || !argv || argv.length === 0) return null
  let display: string
  try {
    display = formatArgvAsCommand([executable, ...argv])
  } catch {
    return null
  }
  const parsed = parseStructuredVerifierCommand(display, {
    authoritySource: 'built_in_runner',
  })
  if (!parsed || parsed.executable.toLowerCase() !== executable.toLowerCase()) {
    return null
  }
  try {
    if (canonicalJson(parsed.args) !== canonicalJson(argv)) return null
    const reparsedArgv = parseCommandArgv(display)
    if (canonicalJson(reparsedArgv.slice(1)) !== canonicalJson(argv)) return null
  } catch {
    return null
  }
  const identity = structuredCommandIdentity(display)
  const expected = sha256Canonical({ executable: executable.toLowerCase(), argv })
  if (!identity || identity !== expected) return null
  return display
}

/** Whether a trusted host command exactly matches a frozen executable binding. */
export function frozenVerificationMatchesTrustedCommand(
  verification: Pick<VerificationSpecV1, 'executable_id' | 'argv'>,
  trustedCommand: string,
): boolean {
  const declared = canonicalCommandFromFrozenVerification(verification)
  if (!declared) return false
  return commandsMatchForExecutableBinding(declared, trustedCommand)
}

/** Trusted and criterion commands must match exact parsed argv (no alias or prefix weakening). */
export function commandsMatchForExecutableBinding(
  criterionCommand: string,
  trustedCommand: string,
): boolean {
  const left = structuredCommandIdentity(criterionCommand)
  const right = structuredCommandIdentity(trustedCommand)
  if (!left || !right || left !== right) return false
  try {
    return canonicalJson(parseCommandArgv(criterionCommand.trim())) === canonicalJson(parseCommandArgv(trustedCommand.trim()))
  } catch {
    return false
  }
}

/**
 * Extract a single command with supported positive-success semantics only.
 * Returns null for negated, compound, conditional, or non-success assertions.
 */
function splitCommandAndSuccessTail(text: string): { command: string; tail: string } | null {
  const match = text.trim().match(new RegExp(`^([\\s\\S]+?)\\s+(${POSITIVE_SUCCESS_SUFFIX.source})$`, 'i'))
  if (!match) return null
  const command = match[1]!.trim()
  const tail = match[2]!.trim()
  if (!command || !isFullyAnchoredPositiveSuccessTail(tail)) return null
  return { command, tail }
}

export function extractPositiveCommandSuccessCriterion(description: string): string | null {
  const trimmed = description.trim()
  if (!trimmed || COMPOUND_OR_NEGATED_RE.test(trimmed)) return null

  const backtick = trimmed.match(/^`([^`]+)`\s+([\s\S]+)$/)
  if (backtick) {
    const inner = backtick[1]!.trim()
    const rest = backtick[2]!.trim()
    if (!isFullyAnchoredPositiveSuccessTail(rest)) return null
    if (!isAuthoritativeVerifierCommand(inner)) return null
    return inner
  }

  const plain = splitCommandAndSuccessTail(trimmed)
  if (!plain) return null
  if (plain.command.includes('`')) return null
  if (!isAuthoritativeVerifierCommand(plain.command)) return null
  return plain.command
}

/**
 * True only when the criterion is a supported positive command-success assertion
 * naming the exact trusted argv (no substring, alias, or extra obligations).
 */
export function criterionExplicitlyNamesTrustedCommand(
  description: string,
  command: string,
): boolean {
  const criterionCommand = extractPositiveCommandSuccessCriterion(description)
  if (!criterionCommand) return false
  return commandsMatchForExecutableBinding(criterionCommand, command)
}

function requirementTypeForCommand(command: string): AcceptanceRequirementType {
  const identity = analyzeVerifierIdentity(command)
  const lower = command.toLowerCase()
  if (/typecheck|tsc\b/.test(lower)) return 'typecheck'
  if (/\blint\b/.test(lower)) return 'lint'
  if (/\bbuild\b/.test(lower)) return 'build'
  if (identity?.family.includes('test') || /\btest\b/.test(lower)) return 'unit_test'
  return 'custom'
}

export function materializeExecutableVerification(
  command: string,
  defaultWorkingDirectory?: string,
  existingVerifierInputFiles?: readonly string[],
): AcceptanceRequirementV1['verification'] | null {
  if (!isAuthoritativeVerifierCommand(command)) return null
  const nodeTestFiles = explicitNodeTestFileArgs(command)
  if (nodeTestFiles !== null && nodeTestFiles.length === 0) return null
  if (nodeTestFiles && existingVerifierInputFiles !== undefined) {
    const frozen = new Set(existingVerifierInputFiles.map(path => path.replace(/\\/g, '/').replace(/^\.\//, '')))
    if (nodeTestFiles.some(path => !frozen.has(path.replace(/\\/g, '/').replace(/^\.\//, '')))) return null
  }
  const parsed = parseStructuredVerifierCommand(command, {
    authoritySource: 'built_in_runner',
  })
  if (!parsed || parsed.authoritySource !== 'built_in_runner') return null
  const argv = parsed.args
  return {
    kind: requirementTypeForCommand(command),
    verifier_id: parsed.verifierId,
    executable_id: parsed.executable,
    argv: [...argv],
    command_hash: sha256Canonical({ executable_id: parsed.executable, argv }),
    ...(defaultWorkingDirectory !== undefined
      ? { working_directory: defaultWorkingDirectory }
      : {}),
    environment_policy: 'host-process',
  }
}

function bindCriterion(
  criterion: AcceptanceRequirementV1,
  command: string,
  defaultWorkingDirectory?: string,
  existingVerifierInputFiles?: readonly string[],
): AcceptanceRequirementV1 {
  const verification = materializeExecutableVerification(command, defaultWorkingDirectory, existingVerifierInputFiles)
  if (!verification) return criterion
  return {
    ...criterion,
    type: requirementTypeForCommand(command),
    verification_strategy: `Run ${command.trim()} as the frozen executable check for this requirement.`,
    verification,
  }
}

function pickTrustedCommand(
  criterion: AcceptanceRequirementV1,
  commands: readonly string[],
  explicitOnly: AcceptanceMeaningSource[],
): string | null {
  if (!criterion.verification.verifier_id.startsWith('meaning:')) return null
  if (isUnresolvedCriterion(criterion)) return null
  const source = explicitOnly.find((item) => item.criterion_id === criterion.id)
  if (!source || source.status !== 'explicit') return null

  const matches = commands.filter((command) =>
    criterionExplicitlyNamesTrustedCommand(criterion.description, command),
  )
  if (matches.length !== 1) return null
  return matches[0]!
}

interface ExplicitCriterionVerifierLink {
  behavior: string
  command: string
}

/** The exact behavioral statement for a point receipt, with any separate verifier clause removed. */
export function acceptanceCriterionPoint(criterion: AcceptanceRequirementV1) {
  return taskBehaviorPointForVerification(explicitCriterionVerifierLink(criterion)?.behavior ?? criterion.description)
}

/**
 * Parse a task-authored verifier link from one criterion only. The command is
 * intentionally required to follow the exact `verified by:` marker and to be
 * the entire remaining positive-success clause. A neighboring green command
 * or a phrase that merely mentions a test never creates this link.
 */
export function explicitCriterionVerifierLink(
  criterion: AcceptanceRequirementV1,
): ExplicitCriterionVerifierLink | null {
  const markers = [...criterion.description.matchAll(/[.;]\s+verified by:\s*/gi)]
  if (markers.length !== 1) return null
  const marker = markers[0]!
  const behavior = criterion.description.slice(0, marker.index).trim().replace(/[.;]+$/, '').trim()
  const commandClause = criterion.description.slice(marker.index + marker[0].length).trim()
  const command = extractPositiveCommandSuccessCriterion(commandClause)
  if (!behavior || !command || !isAuthoritativeVerifierCommand(command)) return null
  const nodeTestFiles = explicitNodeTestFileArgs(command)
  if (nodeTestFiles !== null && nodeTestFiles.length === 0) return null
  return { behavior, command }
}

/**
 * Fresh executable projection only. Each child retains its parent source span.
 * Stored contracts and amendment descriptors keep their original row shape.
 */
export function projectFreshPointRequirements(meaning: TaskAcceptanceMeaning, request: string): TaskAcceptanceMeaning {
  if (meaning.unresolved) return meaning
  const sources: AcceptanceMeaningSource[] = []
  const provenance = [...meaning.provenance]
  const criteria = meaning.criteria.flatMap(row => {
    const check = row.description === request.trim() ? inlinePointCheck(row.description) : undefined
    const link = explicitCriterionVerifierLink(row)
    const suffix = link ? row.description.slice(link.behavior.length) : ''
    const descriptions = check
      ? [...(finiteCallConjunction(check.goal) ?? [check.goal]), `\`${check.command}\` must pass.`]
      : finiteCallConjunction(link?.behavior ?? row.description)?.map(text => text + suffix)
    const source = meaning.sources.find(item => item.criterion_id === row.id)
    if (!descriptions || !source || !row.required || descriptions.some(text => text.length > MAX_CRITERION_CHARS)) {
      if (source) sources.push(source)
      return [row]
    }
    return descriptions.map((description, index) => {
      const id = `${row.id}:point:${index + 1}`
      const status = check && index === descriptions.length - 1 ? 'explicit' : source.status
      sources.push({ ...source, status, criterion_id: id })
      provenance.push({ kind: 'derived_acceptance', ref: `babel:point-projection:v1:${id}:${sha256Canonical(description)}` })
      return {
        ...row, id, description,
        verification: { kind: row.verification.kind, verifier_id: `meaning:${id}:${source.input_digest.slice(0, 16)}` },
      }
    })
  })
  return criteria.length > MAX_CRITERIA || criteria.length === meaning.criteria.length
    ? meaning : { ...meaning, criteria, sources, provenance }
}

/** Exact commands explicitly designated inside task-authored criteria. */
export function explicitCriterionVerifierCommands(meaning: TaskAcceptanceMeaning): string[] {
  return meaning.criteria.flatMap(criterion => {
    const source = meaning.sources.find(item => item.criterion_id === criterion.id)
    if (source?.status !== 'explicit') return []
    const link = explicitCriterionVerifierLink(criterion)
    const command = link?.command ?? extractPositiveCommandSuccessCriterion(criterion.description)
    if (!command) return []
    const nodeTestFiles = explicitNodeTestFileArgs(command)
    return nodeTestFiles !== null && nodeTestFiles.length === 0 ? [] : [command]
  })
}

function normalizedCriterionText(value: string, meaning: TaskAcceptanceMeaning): string {
  // This identity decides whether a verifier explicitly designated for one
  // behavioral statement may also prove an inferred opening goal. Treat the
  // statement as exact text (apart from framing whitespace and terminal prose
  // punctuation). Normalizing internal whitespace is unsafe: it can change
  // string, regex, HTML <pre>, and other literal content in ways that make two
  // distinct user requirements share verifier authority. Conservative misses
  // simply leave the inferred criterion unbound and therefore unverified.
  const text = value.trim()
  const behavior = meaning.interpretation_version >= 4
    ? labeledBehavioralGoalText(text, meaning.interpretation_version) ?? text
    : text
  return behavior.replace(/[.!?]+$/, '')
}

function trustedDesignation(
  link: ExplicitCriterionVerifierLink,
  trustedCommands: readonly string[],
): string | null {
  const matches = trustedCommands.filter(command =>
    commandsMatchForExecutableBinding(link.command, command),
  )
  return matches.length === 1 ? matches[0]! : null
}

function bindExplicitCriterionLink(
  criterion: AcceptanceRequirementV1,
  command: string,
  behavior: string,
  defaultWorkingDirectory?: string,
  existingVerifierInputFiles?: readonly string[],
): AcceptanceRequirementV1 {
  const verification = materializeExecutableVerification(command, defaultWorkingDirectory, existingVerifierInputFiles)
  if (!verification) return criterion
  return {
    ...criterion,
    type: requirementTypeForCommand(command),
    verification_strategy: `The task explicitly designates the exact frozen command as evidence for this criterion: ${behavior}`,
    verification,
  }
}

/**
 * A preservation obligation whose regression witness the task's own text designates.
 * The task states the regression tests already exist and names the exact command
 * that must run them. The witness may only re-freeze a command that an explicit
 * criterion of the same meaning already froze verbatim, so it grants no new
 * command authority; every other inferred obligation stays fail-closed (meaning:*).
 */
const PRESERVATION_MARKER_RE = /\bpreserve\b/i
const TESTS_ALREADY_PRESENT_RE = /\btests?\s+are\s+already\s+present\b/i
const DESIGNATED_TEST_COMMAND_RE =
  /\brun\b[^;`]*?\btests?\b[^;`]*?\busing:\s*`?([^`;\n]+?)`?\s*(?=[.;]|$)/i

export function extractDesignatedRegressionWitness(
  activeProse: readonly string[],
): string | null {
  if (!activeProse.some((line) => TESTS_ALREADY_PRESENT_RE.test(line))) return null
  for (const line of activeProse) {
    const match = line.match(DESIGNATED_TEST_COMMAND_RE)
    if (match?.[1]) return match[1].trim()
  }
  return null
}

function frozenVerificationIdentity(
  verification: AcceptanceRequirementV1['verification'],
): string | null {
  if (!verification.executable_id || !verification.argv || verification.argv.length === 0) {
    return null
  }
  return sha256Canonical({
    executable: verification.executable_id.toLowerCase(),
    argv: verification.argv,
  })
}

/** The one designated witness command stated in the criterion's own text; null when absent or ambiguous. */
function criterionDesignatedCommand(description: string): string | null {
  const matches = [
    ...description.matchAll(new RegExp(DESIGNATED_TEST_COMMAND_RE.source, 'gi')),
  ]
  if (matches.length !== 1) return null
  const command = matches[0]![1]?.trim()
  return command || null
}

/**
 * The first-pass explicit verification that froze exactly this designated
 * command. Equivalent-argv snapshots with conflicting execution metadata stay
 * fail-closed; they are never collapsed by an overwrite.
 */
function frozenWitnessVerification(
  designated: string,
  explicitBound: readonly AcceptanceRequirementV1[],
): AcceptanceRequirementV1['verification'] | null {
  const identity = structuredCommandIdentity(designated)
  if (!identity) return null
  let snapshot: AcceptanceRequirementV1['verification'] | null = null
  for (const criterion of explicitBound) {
    if (frozenVerificationIdentity(criterion.verification) !== identity) continue
    if (snapshot && JSON.stringify(snapshot) !== JSON.stringify(criterion.verification)) {
      return null
    }
    snapshot = criterion.verification
  }
  return snapshot
}

function bindDesignatedWitnessToCriterion(
  criterion: AcceptanceRequirementV1,
  sources: readonly AcceptanceMeaningSource[],
  explicitBound: readonly AcceptanceRequirementV1[],
  projectRoot?: string,
  fs: VerifierCommandInputOverrides = {},
): AcceptanceRequirementV1 | null {
  if (!criterion.verification.verifier_id.startsWith('meaning:')) return null
  if (isUnresolvedCriterion(criterion)) return null
  const source = sources.find((item) => item.criterion_id === criterion.id)
  if (!source || source.status !== 'inferred') return null
  // The obligation's own text must carry the preservation claim and the
  // designation; surrounding prose never binds a criterion it does not describe.
  if (!PRESERVATION_MARKER_RE.test(criterion.description)) return null
  if (!TESTS_ALREADY_PRESENT_RE.test(criterion.description)) return null
  const designated = criterionDesignatedCommand(criterion.description)
  if (!designated) return null
  if (!isAuthoritativeVerifierCommand(designated)) return null
  const witness = frozenWitnessVerification(designated, explicitBound)
  if (!witness) return null
  const target = projectRoot ? assertionWitnessTarget({
    projectRoot,
    command: designated,
    criterion,
    fs,
  }) : null
  return {
    ...criterion,
    type: requirementTypeForCommand(designated),
    verification_strategy: `The task text designates ${designated} as the regression witness for this preservation requirement; the already-present regression tests must stay unchanged and pass on the candidate revision.`,
    verification: {
      ...structuredClone(witness),
      ...(target ? { target } : {}),
    },
  }
}

export const ACCEPTANCE_RELEVANCE_BINDING_REF = 'babel:acceptance-relevance-bind:v1'
export const ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX = 'babel:assertion-witness:v1:'
const RELEVANCE_WITNESS_MARKER = 'relevance-matched executable witness'

const RELEVANT_PATH_EXTENSION =
  /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|swift|php|cs|txt|csv|tsv|json|ya?ml|toml|ini|cfg|conf|md|sh|sql|html|css)$/i
const PATH_CANDIDATE_RE =
  /(?:^|[\s`"'(])((?:\.{1,2}\/)?[A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)*\.[A-Za-z0-9]{1,12})(?=$|[\s`"'),;:])/g
const CALL_EXPRESSION_RE =
  /\b([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\(([^()\n]{0,160})\)/
// A single completed preservation sentence may be followed by this explicitly
// designated test-link sentence. Do not discard arbitrary trailing obligations.
const DESIGNATED_PRESERVATION_TEST_SUFFIX =
  /\.\s+The default regression tests are already present;\s*run both tests using:\s*`?npm test`?\.\s*$/i
const REGEX_SPECIALS = /[.*+?^${}()|[\]\\]/g

function escapeRegex(value: string): string {
  return value.replace(REGEX_SPECIALS, '\\$&')
}

interface RelevanceSpec {
  targetPaths: string[]
  callPattern: RegExp | null
  /** Exact expected result phrase (whitespace-sensitive) from the goal. */
  fragment: string | null
}

function normalizeProjectPath(value: string): string {
  const normalized = posix.normalize(value.replace(/\\/g, '/'))
  return normalized.replace(/^\.\//, '').replace(/\/+/g, '/')
}

function pathTokenCandidates(description: string): string[] {
  const candidates = new Set<string>()
  for (const match of description.matchAll(PATH_CANDIDATE_RE)) {
    const token = match[1]!
    if (/^https?:/i.test(token) || token.includes('://')) continue
    if (!RELEVANT_PATH_EXTENSION.test(token)) continue
    candidates.add(normalizeProjectPath(token))
  }
  return [...candidates]
}

function relevanceSpec(description: string): RelevanceSpec | null {
  const targetPaths = pathTokenCandidates(description)
  const calls = [...description.matchAll(new RegExp(CALL_EXPRESSION_RE.source, 'g'))]
  // One assertion target cannot certify a compound behavior statement.
  if (calls.length > 1) return null
  const call = calls[0]
  let callPattern: RegExp | null = null
  if (call) {
    const symbol = escapeRegex(call[1]!)
    const args = call[2]!.trim()
    if (args) {
      const tokens = (splitTopLevel(args, ',') ?? [args])
        .map(token => token.trim())
        .filter(token => token.length > 0)
        .map(token => (/^(?:'[^']*'|"[^"]*")$/.test(token) ? token : token.replace(/[^A-Za-z0-9_$.-]+/g, '')))
        .filter(token => token.length > 0)
        .map(escapeRegex)
      callPattern = tokens.length
        ? new RegExp(`\\b${symbol}\\s*\\(\\s*${tokens.join('\\s*,\\s*')}\\s*\\)`)
        : new RegExp(`\\b${symbol}\\s*\\(`)
    } else {
      callPattern = new RegExp(`\\b${symbol}\\s*\\(`)
    }
  }
  const resultVerb = /\b(?:returns?|equals?|is|becomes?|outputs?|produces?|exports?)\b/gi
  const verbMatches = [...description.matchAll(resultVerb)]
  const lastVerb = verbMatches.at(-1)
  const designatedSuffix = DESIGNATED_PRESERVATION_TEST_SUFFIX.exec(description)
  const resultEnd = designatedSuffix?.index !== undefined && designatedSuffix.index >= (lastVerb?.index ?? 0)
    ? designatedSuffix.index
    : description.length
  // Trailing demands appended in the same sentence ("and ensure `npm test`
  // passes", "Run `node --test ...` before finishing") are separate
  // obligations; they are not part of the stated expected result.
  const trailingObligation = new RegExp([
    String.raw`\s+(?:and\s+)?(?:then\s+)?(?:please\s+)?(?:ensure|make\s+sure)\s+` + '`?' + String.raw`[\w./:\s-]+?` + '`?' + String.raw`\s+(?:must\s+|shall\s+)?pass(?:es)?\b`,
    String.raw`\s+(?:and\s+)?(?:then\s+)?(?:please\s+)?(?:run|execute)\s+` + '`?' + String.raw`(?:npm|npx|pnpm|yarn|node|pytest|go|cargo|make)\b`,
    String.raw`\s+(?:please\s+)?(?:do\s+not|don['’]?t|never|must\s+not|should\s+not)\s+(?:change|modify|edit|alter)\s+`,
    String.raw`\s+only\s+edit\s+`,
  ].join('|'), 'i')
  const cleanResultTail = (value: string): string => value
    .split(trailingObligation)[0]!
    .split(';')[0]!
    .trim()
    .replace(/[.;]+$/, '')
    .trim()
  const resultTail = lastVerb && description.length - (lastVerb.index! + lastVerb[0].length) <= 200
    ? cleanResultTail(description.slice(lastVerb.index! + lastVerb[0].length, resultEnd))
    : undefined
  const assignmentTail = description.match(/=\s*([^.;\n]{1,120})/)?.[1]?.trim()
  const normalizeFragment = (value: string): string => {
    const cleaned = cleanResultTail(value)
      .replace(/^(?:the\s+)?(?:value|result|output|length|count|size|number)\s+(?=\S)/i, '')
      .replace(/^[\`"']/, '')
      .replace(/[\`"']$/, '')
    return canonicalLiteral(cleaned) ?? cleaned
  }
  const fragment = resultTail
    ? normalizeFragment(resultTail)
    : assignmentTail
      ? normalizeFragment(assignmentTail)
      : null
  if (!targetPaths.length && !callPattern) return null
  return { targetPaths, callPattern, fragment }
}

function isNumericCallRelevance(spec: RelevanceSpec | null): boolean {
  return Boolean(spec?.callPattern && /^-?\d+(?:\.\d+)?$/.test(spec.fragment ?? ''))
}

/** An aggregate success cannot settle a compound or quantified numeric claim. */
export function requiresPointEvidence(behavior: string): boolean {
  return /[A-Za-z_$][\w$]*\s*\(\s*[+-]?(?:\d|\.\d)/.test(behavior) ||
    /\b(?:returns?|yields?|produces?|equals?|outputs?|gives?)\s+(?:exactly\s+)?[`'"]?[+-]?(?:\d|\.\d)/i.test(behavior) ||
    /\b(?:any|every|each|all)\s+(?:signed\s+)?(?:inputs?|numbers?|integers?|values?)\b/i.test(behavior) ||
    isQuantifiedArithmeticBehavior(behavior)
}

/** References inside a verifier input that resolve to an existing project file. */
function referencedExistingPaths(
  projectRoot: string,
  inputFile: string,
  content: string,
  fs: VerifierCommandInputOverrides,
): string[] {
  const resolved = new Set<string>()
  // Quoted strings can carry imports or data-file reads without an extension
  // boundary that the generic tokenizer sees.
  const quoted = [...content.matchAll(/["'`]([^"'`\n]{1,200})["'`]/g)].map(match => match[1]!)
  const tokens = [
    ...[...content.matchAll(PATH_CANDIDATE_RE)].map(match => match[1]!),
    ...quoted,
  ]
  for (const token of tokens) {
    if (!RELEVANT_PATH_EXTENSION.test(token) || token.includes('://')) continue
    const lexical = token.replace(/\\/g, '/')
    const bases = lexical.startsWith('.') ? [dirname(inputFile)] : [dirname(inputFile), '']
    for (const base of bases) {
      const relative = normalizeProjectPath(base ? `${base}/${lexical}` : lexical)
      if (relative.startsWith('../') || relative.includes('/../') || /^[A-Za-z]:|^\//.test(relative)) continue
      const absolute = join(projectRoot, relative)
      const exists = fs.exists ?? existsSync
      const isFile = fs.isFile ?? ((value: string) => {
        try { return statSync(value).isFile() } catch { return false }
      })
      if (exists(absolute) && isFile(absolute)) resolved.add(relative)
    }
  }
  return [...resolved]
}

/** Local bindings imported from a module that provides the goal's target file. */
function importedSymbolsForTarget(
  content: string,
  inputFile: string,
  targetPaths: readonly string[],
): string[] {
  const symbols = new Set<string>()
  const matchesTarget = (specifier: string): boolean => {
    if (!specifier.startsWith('.')) return false
    const resolved = normalizeProjectPath(`${dirname(inputFile)}/${specifier}`)
    return targetPaths.some(target => resolved === target || resolved.endsWith(`/${target}`))
  }
  for (const match of content.matchAll(/import\s+([\s\S]*?)\s+from\s+["']([^"']+)["']/g)) {
    if (!matchesTarget(match[2]!)) continue
    const clause = match[1]!.trim()
    const namespace = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/)?.[1]
    if (namespace) symbols.add(namespace)
    const named = clause.match(/\{([^}]*)\}/)?.[1]
    if (named) {
      for (const item of named.split(',')) {
        const binding = item.trim().split(/\s+as\s+/).at(-1)?.trim()
        if (binding && /^[A-Za-z_$][\w$]*$/.test(binding)) symbols.add(binding)
      }
    }
    const defaultBinding = clause.replace(/\{[^}]*\}/g, '').replace(/\*\s+as\s+[A-Za-z_$][\w$]*/g, '').trim().replace(/,$/, '').trim()
    if (/^[A-Za-z_$][\w$]*$/.test(defaultBinding)) symbols.add(defaultBinding)
  }
  for (const match of content.matchAll(/(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*["']([^"']+)["']\s*\)/g)) {
    if (!matchesTarget(match[2]!)) continue
    for (const item of match[1]!.split(',')) {
      const binding = item.trim().split(':').at(-1)?.trim()
      if (binding && /^[A-Za-z_$][\w$]*$/.test(binding)) symbols.add(binding)
    }
  }
  return [...symbols]
}

function specMatchesContent(input: {
  projectRoot: string
  inputFile: string
  content: string
  spec: RelevanceSpec
  fs: VerifierCommandInputOverrides
}): boolean {
  // Comments and skipped registrations are never executable evidence.
  const code = stripJsComments(input.content)
  const references = referencedExistingPaths(
    input.projectRoot,
    input.inputFile,
    code,
    input.fs,
  )
  const pathMatched = input.spec.targetPaths.length === 0
    ? true
    : input.spec.targetPaths.some(target =>
        references.some(reference => reference === target || reference.endsWith(`/${target}`)),
      )
  if (!pathMatched) return false
  // The expected result must be an operand of a real assertion. With a call
  // goal the exact call must share that assertion. Without a call, the
  // assertion must also use a binding imported from the goal's target module;
  // an unrelated value that happens to equal the fragment is not evidence.
  if (input.spec.fragment === null) return false
  const codeTargets = input.spec.targetPaths.filter(path => RELEVANT_PATH_EXTENSION.test(path) && /\.(?:[cm]?[jt]sx?)$/i.test(path))
  const dataTargets = input.spec.targetPaths.filter(path => !codeTargets.includes(path))
  const requiredSymbols = input.spec.callPattern
    ? []
    : [
        ...importedSymbolsForTarget(code, input.inputFile, codeTargets),
        ...dataTargets,
      ]
  if (!input.spec.callPattern && requiredSymbols.length === 0) return false
  return assertionEvidenceMatches(
    code,
    input.spec.callPattern,
    input.spec.fragment,
    { requiredSymbols },
  )
}

/**
 * Freeze a structured reference to the exact pre-existing verifier inputs whose
 * assertions were inspected for this behavioral requirement. The target is
 * emitted only after the same assertion matcher used by admission succeeds.
 */
export function assertionWitnessTarget(input: {
  projectRoot: string
  command: string
  criterion: AcceptanceRequirementV1
  fs: VerifierCommandInputOverrides
}): string | null {
  const spec = relevanceSpec(input.criterion.description)
  if (!spec || spec.fragment === null) return null
  const witnesses = verifierCommandInputFiles(input.projectRoot, input.command, input.fs)
    .filter(file => file !== 'package.json')
    .flatMap(path => {
      const content = readVerifierCommandInput(input.projectRoot, path, input.fs)
      if (content === null || !specMatchesContent({
        projectRoot: input.projectRoot,
        inputFile: path,
        content,
        spec,
        fs: input.fs,
      })) return []
      return [{ path, digest: sha256Canonical(content) }]
    })
    .sort((left, right) => left.path.localeCompare(right.path))
  if (witnesses.length === 0) return null
  return ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX + sha256Canonical({
    command: structuredCommandIdentity(input.command) ?? input.command,
    spec: {
      targetPaths: [...spec.targetPaths].sort(),
      callPattern: spec.callPattern?.source ?? null,
      fragment: spec.fragment,
    },
    witnesses,
  })
}

/**
 * Named test cases whose frozen body contains the relevance-matched assertion
 * for a frozen assertion-witness target. Returns null when the frozen inputs
 * changed or the assertion is not in any executable named test case.
 */
export function assertionWitnessCaseNames(input: {
  projectRoot: string
  command: string
  criterion: AcceptanceRequirementV1
  fs: VerifierCommandInputOverrides
}): string[] | null {
  const target = input.criterion.verification.target
  if (!target?.startsWith(ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX)) return null
  if (assertionWitnessTarget(input) !== target) return null
  const spec = relevanceSpec(input.criterion.description)
  if (!spec || spec.fragment === null) return null
  const codeTargets = spec.targetPaths.filter(path => RELEVANT_PATH_EXTENSION.test(path) && /\.(?:[cm]?[jt]sx?)$/i.test(path))
  const dataTargets = spec.targetPaths.filter(path => !codeTargets.includes(path))
  const names = new Set<string>()
  for (const path of verifierCommandInputFiles(input.projectRoot, input.command, input.fs)) {
    if (path === 'package.json') continue
    const content = readVerifierCommandInput(input.projectRoot, path, input.fs)
    if (content === null || !specMatchesContent({
      projectRoot: input.projectRoot, inputFile: path, content, spec, fs: input.fs,
    })) continue
    const code = stripDeadLiteralGuards(stripSkippedRegistrations(stripJsComments(content)))
    const symbols = spec.callPattern
      ? []
      : [...importedSymbolsForTarget(code, path, codeTargets), ...dataTargets]
    for (const span of testCaseSpans(code)) {
      if (assertionEvidenceMatches(span.body, spec.callPattern, spec.fragment, { requiredSymbols: symbols })) {
        names.add(span.name)
      }
    }
  }
  return names.size > 0 ? [...names].sort() : null
}

/**
 * Reconcile a frozen assertion witness with a complete passing Node runner
 * report. A green aggregate footer alone never publishes the witness target.
 */
export function assertionWitnessExecuted(input: {
  projectRoot: string
  command: string
  criterion: AcceptanceRequirementV1
  stdout: string
  fs: VerifierCommandInputOverrides
}): { target: string; cases: string[] } | null {
  const target = input.criterion.verification.target
  if (!target?.startsWith(ACCEPTANCE_ASSERTION_WITNESS_TARGET_PREFIX)) return null
  if (!frozenVerificationMatchesTrustedCommand(input.criterion.verification, input.command)) return null
  const cases = assertionWitnessCaseNames(input)
  if (!cases || cases.length === 0) return null
  const report = nodeTestPassingCases(input.stdout)
  if (!report || !cases.every(name => report.includes(name))) return null
  return { target, cases }
}

function relevantTrustedCommands(input: {
  criterion: AcceptanceRequirementV1
  trusted: readonly string[]
  preferredPointVerifiers: readonly string[]
  projectRoot: string
  fs: VerifierCommandInputOverrides
  meaningVersion: TaskAcceptanceMeaning['interpretation_version']
}): { command: string; target?: string; modulePath?: string }[] {
  if (isUnresolvedCriterion(input.criterion)) return []
  if (!input.criterion.verification.verifier_id.startsWith('meaning:')) return []
  const point = input.meaningVersion >= 6 ? acceptanceCriterionPoint(input.criterion) : undefined
  // Explicit point links already went through the per-behavior conflict
  // check. Retrying them one at a time would bypass that decision.
  if (input.meaningVersion >= 6 && explicitCriterionVerifierLink(input.criterion)) return []
  if (point) {
    const requested = input.preferredPointVerifiers
    const pointMatches = input.trusted.flatMap(command => {
      if (!requested.every(preferred => commandsMatchForExecutableBinding(preferred, command))) return []
      const witness = pointVerifierWitness(input.projectRoot, command, point, input.fs)
      return witness ? [{ command, target: witness.target, modulePath: witness.modulePath }] : []
    })
    if (pointMatches.length > 0) return pointMatches
    // A stated literal goal whose verifier does not carry its exact typed
    // point assertion stays unbound. Only an explicit verifier link
    // ("verified by: `node --test ...` must pass") retains its own command.
    if (!explicitCriterionVerifierLink(input.criterion)) return []
  }
  const spec = relevanceSpec(input.criterion.description)
  // A lexical call match does not establish which implementation was tested.
  if (!spec || (input.meaningVersion >= 6 && isNumericCallRelevance(spec))) return []
  return input.trusted.filter(command => {
    const inputFiles = verifierCommandInputFiles(input.projectRoot, command, input.fs)
      .filter(file => file !== 'package.json')
    if (inputFiles.length === 0) return false
    return inputFiles.some(file => {
      const content = readVerifierCommandInput(input.projectRoot, file, input.fs)
      return content !== null && specMatchesContent({
        projectRoot: input.projectRoot,
        inputFile: file,
        content,
        spec,
        fs: input.fs,
      })
    })
  }).flatMap(command => {
    const target = assertionWitnessTarget({
      projectRoot: input.projectRoot,
      command,
      criterion: input.criterion,
      fs: input.fs,
    })
    return [{ command, ...(target ? { target } : {}) }]
  })
}

/**
 * An inferred sibling criterion may inherit an explicit verifier link only when
 * that verifier's frozen inputs contain an assertion that observes the stated
 * result. Unsupported descriptions (no complete target/result pair) keep the
 * existing link semantics.
 */
function explicitVerifierObservesStatedResult(input: {
  criterion: AcceptanceRequirementV1
  command: string
  projectRoot?: string
  fs?: VerifierCommandInputOverrides
  meaningVersion: TaskAcceptanceMeaning['interpretation_version']
}): boolean {
  if (!input.projectRoot) return true
  const fs = input.fs ?? {}
  const point = input.meaningVersion >= 6 ? taskBehaviorPoint(input.criterion.description) : undefined
  // Fresh point constraints must use the case-level relevance binding below.
  if (point) return false
  const spec = relevanceSpec(input.criterion.description)
  if (!spec || spec.fragment === null) return true
  const inputFiles = verifierCommandInputFiles(input.projectRoot, input.command, fs)
    .filter(file => file !== 'package.json')
  if (inputFiles.length === 0) return true
  return inputFiles.some(file => {
    const content = readVerifierCommandInput(input.projectRoot!, file, fs)
    return content !== null && specMatchesContent({
      projectRoot: input.projectRoot!,
      inputFile: file,
      content,
      spec,
      fs,
    })
  })
}

export function bindRelevanceWitness(
  criterion: AcceptanceRequirementV1,
  command: string,
  defaultWorkingDirectory?: string,
  existingVerifierInputFiles?: readonly string[],
  target?: string,
): AcceptanceRequirementV1 {
  const verification = materializeExecutableVerification(
    command,
    defaultWorkingDirectory,
    existingVerifierInputFiles,
  )
  if (!verification) return criterion
  return {
    ...criterion,
    type: requirementTypeForCommand(command),
    verification_strategy: `The task names an observable behavior and its frozen verifier input exercises that same target; this is the ${RELEVANCE_WITNESS_MARKER} for the requirement.`,
    verification: target ? { ...verification, target } : verification,
  }
}

export const EXPORT_SURFACE_TARGET_PREFIX = 'babel:export-surface:v1:'
const EXPORT_SURFACE_WITNESS_MARKER = 'host-observed export surface witness'

/**
 * Frozen target for a stated export addition in a named file whose text also
 * states the expected behavior (a literal value or an arithmetic derivation
 * over frozen bindings). Settlement re-derives additions and expectations from
 * the criterion text and requires the same target.
 */
export function exportSurfaceTargetForCriterion(description: string): string | null {
  const additions = requestedExportAdditions(description)
  if (additions.length === 0) return null
  const expectations = additions.map(addition => exportAdditionExpectation(description, addition))
  if (expectations.some(expectation => expectation === null)) return null
  return EXPORT_SURFACE_TARGET_PREFIX + sha256Canonical({ additions, expectations })
}

/** Bind a stated export-addition goal to its frozen command plus the export-surface target. */
export function bindExportSurfaceWitness(
  criterion: AcceptanceRequirementV1,
  command: string,
  defaultWorkingDirectory?: string,
  existingVerifierInputFiles?: readonly string[],
  target?: string,
): AcceptanceRequirementV1 {
  const verification = materializeExecutableVerification(
    command,
    defaultWorkingDirectory,
    existingVerifierInputFiles,
  )
  if (!verification || !target?.startsWith(EXPORT_SURFACE_TARGET_PREFIX)) return criterion
  return {
    ...criterion,
    type: requirementTypeForCommand(command),
    verification_strategy: `The task names an export addition in a located file and states its expected behavior; this is the ${EXPORT_SURFACE_WITNESS_MARKER} for the requirement, settled only when the frozen command passes on the candidate, the candidate export surface contains the addition in that file without a preservation violation, and the host evaluates the addition against the stated expectation.`,
    verification: { ...verification, target },
  }
}

export const DEPENDENCY_VERSION_TARGET_PREFIX = 'babel:dependency-version:v1:'
const DEPENDENCY_VERSION_WITNESS_MARKER = 'host-observed dependency version witness'

export const DEMANDED_COMMAND_TARGET_PREFIX = 'babel:demanded-command:v1:'
const DEMANDED_COMMAND_WITNESS_MARKER = 'demanded verifier command witness'
const DEMANDED_COMMAND_SENTENCE =
  /^(?<rest>.*?)\s*Run\s+(?<command>.+?)\s+before\s+(?:completing|finishing|concluding|reporting|done)\.?$/is

/**
 * A fused criterion "<generic boilerplate>. Run <command> before completing."
 * carries exactly one checkable obligation - the demanded command - when the
 * remainder states no concrete behavior: no file path, call, quoted literal,
 * or numeric expectation. Returns the demanded command for that narrow form;
 * any concrete remainder stays unbound (it needs its own witness).
 */
export function demandedCommandForCriterion(description: string): string | null {
  const groups = DEMANDED_COMMAND_SENTENCE.exec(description.trim())?.groups
  if (!groups) return null
  const rest = groups.rest!.trim()
  const command = groups.command!.trim().replace(/^`|`$/g, '')
  if (!rest || !command || command.includes('\n')) return null
  if (!isAuthoritativeVerifierCommand(command)) return null
  if (/(?:[\w.-]+\/)+[\w.-]+\.[a-z0-9]+|\b[\w.-]+\.(?:[cm]?[jt]sx?|json|md|txt|py|rb|go|rs)\b/i.test(rest)) return null
  if (/[`'"()]|\b\d+(?:\.\d+)?\b/.test(rest)) return null
  if (/\b(?:returns?|equals?|is|must|should)\b[^.]*\d/i.test(rest)) return null
  return command
}

export function demandedCommandTargetForCriterion(description: string): string | null {
  const command = demandedCommandForCriterion(description)
  if (!command) return null
  return DEMANDED_COMMAND_TARGET_PREFIX + sha256Canonical({ command })
}

/** Frozen target for a stated dependency-version goal in a named JSON manifest. */
export function dependencyVersionTargetForCriterion(description: string): string | null {
  const goal = requestedDependencyVersion(description)
  if (!goal) return null
  return DEPENDENCY_VERSION_TARGET_PREFIX + sha256Canonical({ goal })
}

function bindHostObservedWitness(
  criterion: AcceptanceRequirementV1,
  command: string,
  defaultWorkingDirectory: string | undefined,
  existingVerifierInputFiles: readonly string[] | undefined,
  target: string,
  marker: string,
  settledClause: string,
): AcceptanceRequirementV1 {
  const verification = materializeExecutableVerification(
    command,
    defaultWorkingDirectory,
    existingVerifierInputFiles,
  )
  if (!verification) return criterion
  return {
    ...criterion,
    type: requirementTypeForCommand(command),
    verification_strategy: `The task states a host-observable outcome for this requirement; this is the ${marker} for the requirement, ${settledClause}.`,
    verification: { ...verification, target },
  }
}

/** Meaning-derived (inferred) executable criteria, e.g. relevance or witness bindings. */
export function contractMeaningVerifierCommands(
  acceptance: readonly AcceptanceRequirementV1[],
): string[] {
  const commands = new Set<string>()
  for (const requirement of acceptance) {
    const strategy = requirement.verification_strategy
    if (!strategy.includes(RELEVANCE_WITNESS_MARKER) &&
      !strategy.includes(EXPORT_SURFACE_WITNESS_MARKER) &&
      !strategy.includes(DEPENDENCY_VERSION_WITNESS_MARKER) &&
      !strategy.includes(DEMANDED_COMMAND_WITNESS_MARKER) &&
      !strategy.includes(WITNESS_STRATEGY_MARKER)) continue
    const command = canonicalCommandFromFrozenVerification(requirement.verification)
    if (command) commands.add(command)
  }
  return [...commands].sort()
}

/** Protected inputs contributed by relevance-bound inferred goals. */
export function relevanceBoundVerifierInputFiles(
  projectRoot: string,
  meaning: TaskAcceptanceMeaning,
  fs: VerifierCommandInputOverrides = {},
): string[] {
  const files = new Set<string>()
  for (const criterion of meaning.criteria) {
    if (!criterion.verification_strategy.includes(RELEVANCE_WITNESS_MARKER) &&
      !criterion.verification_strategy.includes(EXPORT_SURFACE_WITNESS_MARKER) &&
      !criterion.verification_strategy.includes(DEPENDENCY_VERSION_WITNESS_MARKER) &&
      !criterion.verification_strategy.includes(DEMANDED_COMMAND_WITNESS_MARKER)) continue
    const command = canonicalCommandFromFrozenVerification(criterion.verification)
    if (!command) continue
    for (const file of verifierCommandInputFiles(projectRoot, command, fs)) files.add(file)
    if (criterion.verification.target?.startsWith(POINT_TARGET_PREFIX)) {
      for (const file of discoveredPointInputs(projectRoot, command, fs)?.keys() ?? []) files.add(file)
    }
  }
  return [...files].sort()
}

/**
 * Bind session-trusted verifier commands onto explicit observable criteria before freeze.
 * A preservation criterion whose own text designates the regression witness may then
 * re-freeze the already-explicit command. Inferred/unresolved meaning stays fail-closed
 * (meaning:* verifier ids) in every other case.
 */
export function bindExecutableVerifiersToTaskAcceptance(input: {
  meaning: TaskAcceptanceMeaning
  trustedVerifierCommands: readonly string[]
  /** Exact point runner invocations already recognized in fresh user-authored task text. */
  preferredPointVerifiers?: readonly string[]
  /** A fresh, whole-task request to run one exact verifier and observe its result. */
  freshProcessObservation?: string
  defaultWorkingDirectory?: string
  /** Existing test input paths frozen at session admission; new tests cannot self-certify. */
  existingVerifierInputFiles?: readonly string[]
  /** Operator-declared exact verifier commands that authorize an explicit criterion link. */
  explicitVerifierRequirementCommands?: readonly string[]
  /**
   * Live project root. When present, an inferred behavioral goal may bind a
   * trusted verifier only if that verifier's frozen inputs actually exercise
   * the goal's named target/behavior. Replay/amendment callers omit it, so the
   * binding stays deterministic from recorded contract data alone.
   */
  projectRoot?: string
  relevanceFs?: VerifierCommandInputOverrides
  /** Export-surface proof was frozen by this admission, independently of tests. */
  publicApiFrozen?: boolean
  /** Historical descriptors already froze their executable interpretation. */
  replayBinding?: 'v2' | 'v3'
  /** New amendments apply current evidence rules to any retained meaning version. */
  requirePointWitness?: boolean
}): TaskAcceptanceMeaning {
  const prohibits = input.replayBinding === 'v2' ? legacyTaskProhibitsCommand
    : input.replayBinding === 'v3' ? v3TaskProhibitsCommand : taskProhibitsCommand
  const currentBinding = input.requirePointWitness === true || input.meaning.interpretation_version >= 6
  const trusted = [
    ...new Set(
      input.trustedVerifierCommands
        .map((command) => command.trim())
        .filter(command => command.length > 0 &&
          (!currentBinding || !prohibits(input.meaning.activeProse, command))),
    ),
  ]
  if ((trusted.length === 0 && !input.publicApiFrozen) || input.meaning.unresolved) return input.meaning

  const bindingProvenance: TaskAcceptanceMeaning['provenance'] = []
  const pointModules = new Set<string>()
  const explicitBound = input.meaning.criteria.map((criterion) => {
    const observed = input.freshProcessObservation
    const command = pickTrustedCommand(criterion, trusted, input.meaning.sources) ??
      (observed && input.meaning.criteria.length === 1 && criterion.verification.verifier_id.startsWith('meaning:')
        ? trusted.find(candidate => commandsMatchForExecutableBinding(candidate, observed)) : undefined)
    if (!command) return criterion
    const bound = bindCriterion(criterion, command, input.defaultWorkingDirectory, input.existingVerifierInputFiles)
    if (bound.verification.verifier_id === criterion.verification.verifier_id) return criterion
    bindingProvenance.push({
      kind: 'derived_acceptance',
      ref: `${ACCEPTANCE_EXECUTABLE_BINDING_REF}:${sha256Canonical({
        criterion_id: criterion.id,
        command,
      }).slice(0, 32)}`,
    })
    return bound
  })

  // V1/V2 replay cannot gain a task-authored link on reload. V4 onward treats
  // recognized goal labels as framing when comparing the linked behavior.
  if (input.meaning.interpretation_version >= 3) {
    const bindEquivalentExplicitLinks = input.meaning.interpretation_version >= 4
    const linked = input.meaning.criteria.flatMap((criterion) => {
      const source = input.meaning.sources.find(item => item.criterion_id === criterion.id)
      if (source?.status !== 'explicit') return []
      const link = explicitCriterionVerifierLink(criterion)
      if (!link) return []
      return [{ criterionId: criterion.id, ...link }]
    })
    const linksByBehavior = new Map<string, typeof linked>()
    for (const link of linked) {
      const key = normalizedCriterionText(link.behavior, input.meaning)
      linksByBehavior.set(key, [...(linksByBehavior.get(key) ?? []), link])
    }
    for (const [behaviorKey, candidates] of linksByBehavior) {
      const commands = new Set(candidates.map(candidate =>
        structuredCommandIdentity(candidate.command) ?? `raw:${candidate.command.trim().replace(/\s+/g, ' ')}`,
      ))
      // Competing commands authorize neither executable for this behavior.
      if (commands.size !== 1) continue
      const designated = candidates[0]!
      const command = trustedDesignation(designated, trusted)
      if (!command) continue
      // V4 keeps each explicit row and its own provenance. A shared identity
      // alone is not enough: every declaration must match the exact trusted argv.
      const explicitLinks = bindEquivalentExplicitLinks ? candidates : [designated]
      if (bindEquivalentExplicitLinks && explicitLinks.some(link => !commandsMatchForExecutableBinding(link.command, command))) continue
      const explicitById = new Map(explicitLinks.map(link => [link.criterionId, link]))
      const matchingCriteria = input.meaning.criteria.filter((criterion) => {
        if (explicitById.has(criterion.id)) return true
        const source = input.meaning.sources.find(item => item.criterion_id === criterion.id)
        return source?.status === 'inferred' &&
          normalizedCriterionText(criterion.description, input.meaning) === behaviorKey
      })
      for (const criterion of matchingCriteria) {
        const explicit = explicitById.get(criterion.id)
        const behavior = explicit?.behavior ?? criterion.description
        const point = !input.replayBinding && currentBinding
          ? taskBehaviorPointForVerification(behavior)
          : undefined
        const pointWitness = point && input.projectRoot
          ? pointVerifierWitness(input.projectRoot, command, point, input.relevanceFs ?? {})
          : undefined
        const explicitOperatorRequired = Boolean(explicit &&
          input.explicitVerifierRequirementCommands?.includes(command))
        if (!pointWitness && !input.replayBinding && currentBinding && !explicitOperatorRequired &&
            (point || isNumericCallRelevance(relevanceSpec(behavior)) ||
              (input.projectRoot && requiresPointEvidence(behavior)))) continue
        const explicitObservation = !pointWitness ? explicitVerifierObservesStatedResult({
          criterion,
          command,
          meaningVersion: input.meaning.interpretation_version,
          ...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
          ...(input.relevanceFs ? { fs: input.relevanceFs } : {}),
        }) : null
        const assertionTarget = !pointWitness && explicitObservation === true && input.projectRoot
          ? assertionWitnessTarget({
              projectRoot: input.projectRoot,
              command,
              criterion,
              fs: input.relevanceFs ?? {},
            })
          : null
        if (!explicit && !pointWitness && !explicitObservation) continue
        const link = explicit ?? designated
        const bound = pointWitness ? bindRelevanceWitness(
          criterion, command, input.defaultWorkingDirectory, input.existingVerifierInputFiles, pointWitness.target,
        ) : assertionTarget ? bindRelevanceWitness(
          criterion, command, input.defaultWorkingDirectory, input.existingVerifierInputFiles, assertionTarget,
        ) : bindExplicitCriterionLink(
          criterion,
          command,
          link.behavior,
          input.defaultWorkingDirectory,
          input.existingVerifierInputFiles,
        )
        if (bound.verification.verifier_id === criterion.verification.verifier_id) continue
        const existingIndex = explicitBound.findIndex(item => item.id === criterion.id)
        if (pointWitness && bound.verification.target === pointWitness.target) pointModules.add(pointWitness.modulePath)
        if (existingIndex >= 0) explicitBound[existingIndex] = bound
        bindingProvenance.push({
          kind: 'derived_acceptance',
          ref: `${CRITERION_VERIFIER_LINK_REF}:${sha256Canonical({
            source_criterion_id: link.criterionId,
            criterion_id: criterion.id,
            behavior: link.behavior,
            command,
          }).slice(0, 32)}`,
        })
      }
    }
  }

  // A preservation sentence is enforced by the frozen export surface at
  // completion. Split it before witness binding so it cannot pollute the
  // behavioral goal's observable result. Compound text that cannot be split
  // cleanly stays required (fail closed) rather than being weakened.
  let explicitCriteria = explicitBound
  if (input.publicApiFrozen && explicitBound.some(criterion => criterion.required &&
    isPublicApiPreservationStatement(criterion.description))) {
    const split: AcceptanceRequirementV1[] = []
    const ids = new Set(explicitBound.map(criterion => criterion.id))
    for (const criterion of explicitBound) {
      if (!criterion.required || !isPublicApiPreservationStatement(criterion.description)) {
        split.push(criterion)
        continue
      }
      const parts = splitPublicApiPreservationStatement(criterion.description)
      if (!parts) {
        split.push(criterion)
        continue
      }
      if (parts.behaviors.length === 0) {
        split.push({ ...criterion, required: false, verification_strategy: PUBLIC_API_PRESERVATION_STRATEGY })
        continue
      }
      for (const [index, behavior] of parts.behaviors.entries()) {
        if (index === 0) {
          split.push({ ...criterion, description: behavior })
          continue
        }
        const derivedId = `${criterion.id}:behavior:${index + 1}`
        if (ids.has(derivedId)) continue
        ids.add(derivedId)
        split.push({ ...criterion, id: derivedId, description: behavior })
      }
      for (const [index, preservation] of parts.preservations.entries()) {
        const derivedId = index === 0
          ? `${criterion.id}:api-preservation`
          : `${criterion.id}:api-preservation:${index + 1}`
        if (ids.has(derivedId)) continue
        ids.add(derivedId)
        split.push({
          ...criterion,
          id: derivedId,
          description: preservation,
          required: false,
          verification_strategy: PUBLIC_API_PRESERVATION_STRATEGY,
        })
      }
    }
    explicitCriteria = split
  }
  // Relevance pass: an inferred behavioral goal may bind a trusted verifier
  // only when its frozen input actually exercises the goal's named target and
  // observable call. A live project root is required; replay/amendment callers
  // omit it and stay deterministic from recorded contract data.
  let relevanceBound = explicitCriteria
  if (trusted.length > 0 && input.projectRoot && input.meaning.interpretation_version >= 3) {
    const projectRoot = input.projectRoot
    const fs = input.relevanceFs ?? {}
    relevanceBound = explicitCriteria.map((criterion) => {
      // The relevance matcher can pair a call and result from an illustration.
      // A matching example cannot establish the surrounding requirement.
      if (input.meaning.interpretation_version >= 5 && (
        isQuantifiedArithmeticBehavior(criterion.description) ||
        /\b(?:sum|difference|product|quotient)\s+of\s+(?:its|the)\s+(?:two\s+)?(?:signed\s+)?(?:numbers|integers|operands|inputs)\b/i.test(criterion.description) ||
        /\b(?:for example|e\.g\.|such as)(?=[\s,:])/i.test(criterion.description)
      )) return criterion
      const matches = relevantTrustedCommands({
        criterion, trusted, projectRoot, fs, preferredPointVerifiers: input.preferredPointVerifiers ?? [],
        meaningVersion: input.meaning.interpretation_version,
      })
      if (matches.length !== 1) return criterion
      const { command, target, modulePath } = matches[0]!
      const bound = bindRelevanceWitness(
        criterion,
        command,
        input.defaultWorkingDirectory,
        input.existingVerifierInputFiles,
        target,
      )
      if (bound.verification.verifier_id === criterion.verification.verifier_id) return criterion
      if (modulePath && bound.verification.target === target) pointModules.add(modulePath)
      bindingProvenance.push({
        kind: 'derived_acceptance',
        ref: `${ACCEPTANCE_RELEVANCE_BINDING_REF}:${sha256Canonical({
          criterion_id: criterion.id,
          command,
        }).slice(0, 32)}`,
      })
      return bound
    })
  }

  // Export-addition pass: a stated "add <name> export to <file>" goal whose
  // text states an expected behavior binds the frozen command as its runner,
  // settled by host observation of the candidate export surface.
  if (trusted.length > 0 && input.projectRoot && input.publicApiFrozen &&
    input.meaning.interpretation_version >= 3) {
    const projectRoot = input.projectRoot
    const fs = input.relevanceFs ?? {}
    relevanceBound = relevanceBound.map((criterion) => {
      if (!criterion.required || isUnresolvedCriterion(criterion) ||
        !criterion.verification.verifier_id.startsWith('meaning:')) return criterion
      const target = exportSurfaceTargetForCriterion(criterion.description)
      if (!target) return criterion
      const additions = requestedExportAdditions(criterion.description)
      const matches = trusted.filter(command => {
        const inputFiles = verifierCommandInputFiles(projectRoot, command, fs)
          .filter(file => file !== 'package.json')
        return inputFiles.some(file => {
          if (additions.some(addition => file === addition.file)) return true
          const content = readVerifierCommandInput(projectRoot, file, fs)
          return content !== null && additions.some(addition =>
            referencedExistingPaths(projectRoot, file, stripJsComments(content), fs).includes(addition.file))
        })
      })
      if (matches.length !== 1) return criterion
      const bound = bindExportSurfaceWitness(
        criterion, matches[0]!, input.defaultWorkingDirectory, input.existingVerifierInputFiles, target,
      )
      if (bound.verification.verifier_id === criterion.verification.verifier_id) return criterion
      bindingProvenance.push({
        kind: 'derived_acceptance',
        ref: `${ACCEPTANCE_RELEVANCE_BINDING_REF}:${sha256Canonical({
          criterion_id: criterion.id,
          command: matches[0]!,
          exportSurface: target,
        }).slice(0, 32)}`,
      })
      return bound
    })
  }

  // Dependency-version pass: a stated "update the <name> dependency to
  // <version>" goal in a named JSON manifest binds its frozen command as the
  // runner, settled by host evaluation of the candidate manifest (see
  // criterionExecutionPublisher). The smoke/test command proves the manifest
  // still works, while the manifest check proves the stated version landed.
  if (trusted.length > 0 && input.projectRoot && input.meaning.interpretation_version >= 3) {
    const projectRoot = input.projectRoot
    const fs = input.relevanceFs ?? {}
    relevanceBound = relevanceBound.map((criterion) => {
      if (!criterion.required || isUnresolvedCriterion(criterion) ||
        !criterion.verification.verifier_id.startsWith('meaning:')) return criterion
      const target = dependencyVersionTargetForCriterion(criterion.description)
      if (!target) return criterion
      const goal = requestedDependencyVersion(criterion.description)
      if (!goal) return criterion
      const matches = trusted.filter(command => {
        if (verifierCommandInputFiles(projectRoot, command, fs).includes(goal.file)) return true
        return verifierCommandInputFiles(projectRoot, command, fs).filter(file => file !== goal.file).some(file => {
          const content = readVerifierCommandInput(projectRoot, file, fs)
          return content !== null &&
            referencedExistingPaths(projectRoot, file, stripJsComments(content), fs).includes(goal.file)
        })
      })
      if (matches.length !== 1) return criterion
      const bound = bindHostObservedWitness(
        criterion, matches[0]!, input.defaultWorkingDirectory, input.existingVerifierInputFiles,
        target, DEPENDENCY_VERSION_WITNESS_MARKER,
        'settled only when the frozen command passes on the candidate and the candidate manifest declares exactly the stated dependency version',
      )
      if (bound.verification.verifier_id === criterion.verification.verifier_id) return criterion
      bindingProvenance.push({
        kind: 'derived_acceptance',
        ref: `${ACCEPTANCE_RELEVANCE_BINDING_REF}:${sha256Canonical({
          criterion_id: criterion.id,
          command: matches[0]!,
          dependencyVersion: target,
        }).slice(0, 32)}`,
      })
      return bound
    })
  }

  // Demanded-command pass: a fused criterion "<generic boilerplate>. Run
  // <command> before completing." binds that exact trusted command.
  if (trusted.length > 0 && input.meaning.interpretation_version >= 3) {
    relevanceBound = relevanceBound.map((criterion) => {
      if (!criterion.required || isUnresolvedCriterion(criterion) ||
        !criterion.verification.verifier_id.startsWith('meaning:')) return criterion
      const target = demandedCommandTargetForCriterion(criterion.description)
      if (!target) return criterion
      const command = demandedCommandForCriterion(criterion.description)!
      const matches = trusted.filter(candidate =>
        commandsMatchForExecutableBinding(command, candidate))
      if (matches.length !== 1) return criterion
      const bound = bindHostObservedWitness(
        criterion, matches[0]!, input.defaultWorkingDirectory, input.existingVerifierInputFiles,
        target, DEMANDED_COMMAND_WITNESS_MARKER,
        'settled only when the exact demanded command passes on the candidate revision',
      )
      if (bound.verification.verifier_id === criterion.verification.verifier_id) return criterion
      bindingProvenance.push({
        kind: 'derived_acceptance',
        ref: `${ACCEPTANCE_RELEVANCE_BINDING_REF}:${sha256Canonical({
          criterion_id: criterion.id,
          command: matches[0]!,
          demandedCommand: target,
        }).slice(0, 32)}`,
      })
      return bound
    })
  }

  // Second pass sees the frozen explicit commands, so a witness can only
  // re-freeze what the first pass already froze — never a new command. Each
  // inferred criterion resolves from its own designated command; a criterion
  // whose designation was never explicitly frozen stays fail-closed.
  const witnessEligible =
    input.meaning.structurallyComplete &&
    extractDesignatedRegressionWitness(input.meaning.activeProse) !== null
  let criteria = relevanceBound
  if (witnessEligible) {
    const witnessed = relevanceBound.map((criterion) =>
      bindDesignatedWitnessToCriterion(
        criterion,
        input.meaning.sources,
        explicitCriteria,
        input.projectRoot,
        input.relevanceFs,
      ),
    )
    criteria = relevanceBound.map((criterion, index) => witnessed[index] ?? criterion)
    const originalById = new Map(input.meaning.criteria.map(criterion => [criterion.id, criterion]))
    for (const bound of witnessed) {
      if (!bound) continue
      const original = originalById.get(bound.id)
      if (!original) continue
      const designated = criterionDesignatedCommand(original.description)
      bindingProvenance.push({
        kind: 'derived_acceptance',
        ref: `${ACCEPTANCE_EXECUTABLE_BINDING_REF}:witness:${sha256Canonical({
          criterion_id: original.id,
          command: designated ?? '',
        }).slice(0, 32)}`,
      })
    }
  }

  if (trusted.length > 0 && input.projectRoot && input.meaning.interpretation_version >= 3) {
    const advisory = markAdvisoryDocsGoals({
      criteria,
      sources: input.meaning.sources,
      projectRoot: input.projectRoot,
    })
    if (advisory.criteria !== criteria) {
      criteria = advisory.criteria
      for (const ref of advisory.refs) {
        bindingProvenance.push({ kind: 'derived_acceptance', ref })
      }
    }
  }

  // Export-surface preservation is enforced separately from executable
  // witness binding. Keep its projected criteria even when no verifier bound.
  if (!bindingProvenance.length && explicitCriteria === explicitBound) return input.meaning
  // "Fix <module>." alone scopes separately stated cases. Fold this framing
  // only into an exact case witness for that same module. Any additional
  // behavioral wording remains an independent obligation.
  const first = criteria[0]
  const scope = first && input.meaning.interpretation_version >= 8 && input.meaning.sources[0]?.status === 'inferred'
    ? /^(?:fix|repair|update|change)\s+((?:[\w.-]+\/)*[\w.-]+\.[cm]?js)[.!]?$/i.exec(first.description)?.[1]
    : undefined
  const scoped = !!scope && pointModules.has(scope.replace(/^\.\//, ''))
  return {
    ...input.meaning,
    criteria: scoped ? criteria.slice(1) : criteria,
    sources: scoped ? input.meaning.sources.filter(item => item.criterion_id !== first?.id) : input.meaning.sources,
    provenance: [...input.meaning.provenance, ...bindingProvenance],
  }
}

const WITNESS_STRATEGY_MARKER = 'regression witness for this preservation requirement'

/** Criteria whose preservation obligation was bound to its own designated witness. */
function witnessBoundCriteria(meaning: TaskAcceptanceMeaning): AcceptanceRequirementV1[] {
  return meaning.criteria.filter(
    (criterion) =>
      !criterion.verification.verifier_id.startsWith('meaning:') &&
      criterion.verification_strategy.includes(WITNESS_STRATEGY_MARKER),
  )
}

/** True when the binding froze a designated regression witness for this meaning. */
export function hasDesignatedRegressionWitnessBinding(meaning: TaskAcceptanceMeaning): boolean {
  return witnessBoundCriteria(meaning).length > 0
}

/**
 * The designated commands of witness-bound criteria, parsed from each
 * criterion's own description. Feeds the narrowly declared protected-input set
 * (script definition surface plus resolvable test files) captured at freeze.
 */
export function designatedWitnessCommands(meaning: TaskAcceptanceMeaning): string[] {
  const commands: string[] = []
  for (const criterion of witnessBoundCriteria(meaning)) {
    const command = criterionDesignatedCommand(criterion.description)
    if (command) commands.push(command)
  }
  return commands
}

export function mergeTrustedVerifierCommands(input: {
  requiredVerifierCommands?: readonly string[] | null
  projectTestCommands?: readonly string[] | null
}): string[] {
  return [
    ...new Set(
      [
        ...(input.requiredVerifierCommands ?? []),
        ...(input.projectTestCommands ?? []),
      ]
        .map((command) => command.trim())
        .filter((command) => command.length > 0),
    ),
  ]
}

/** @deprecated Use criterionExplicitlyNamesTrustedCommand */
export const criterionDescriptionMatchesTrustedCommand = criterionExplicitlyNamesTrustedCommand
