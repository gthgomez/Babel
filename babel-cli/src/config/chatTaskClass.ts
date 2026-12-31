/**
 * Chat task-class tunes — general-purpose policies for different work shapes.
 *
 * Design goals:
 * - Tune by **task kind** (quick fix, multi-file SWE, investigate, governance),
 *   not by benchmark cell IDs (no SWE-A09 / GOV-D03 special cases).
 * - Benchmarks may set BABEL_CHAT_TASK_CLASS to a general class; they must not
 *   invent cell-specific knobs.
 * - Explicit env always wins; auto-classification from task text is optional.
 */

import type { ChatEngineLimits } from './chatEngineLimits.js';
import { CORRECTION_VERBS, hasResolvedRelativeEditLimit, isDirectedArtifactDestination, isExclusivePathEditConstraint } from '../utils/relative-edit-scope.js';
import { API_SURFACE_OBJECT } from './api-surface.js'
import { autonomyClassFromEnv, autonomyTaskClassFor } from './autonomyPolicy.js';
import { Marked, type Token, type Tokens } from 'marked';
import { findOpeningLabeledGoal, inferFreshTaskAcceptance } from '../agent/taskAcceptanceMeaning.js';
import { isDeclarativeBehaviorPoint, pointRequestBody } from '../agent/taskBehaviorPoint.js';
import { isNamedOutputRequest } from '../utils/named-output-request.js';
import { foregroundTaskClauses, formatArgvAsCommand, parseForegroundCommandClause } from '../utils/commandArgv.js';
import { GENERAL_COMMANDS, TESTS, prohibitedArgv, prohibitedCommandTargets } from '../utils/commandDenialProse.js';
import { analyzeVerifierIdentity } from '../services/verifierIdentity.js';
import { isVerifierCommand } from '../services/terminalStatus.js';
import { requestsBehaviorVerification, VERIFY_USING_TESTS_SOURCE } from './verifierIntent.js';
import { parseProcessObservationRequest } from '../utils/processObservationRequest.js';

/** Supported chat task classes (product-facing). */
export type ChatTaskClass =
  | 'default'
  | 'quick_inspect'
  | 'quick_fix'
  | 'general_swe'
  | 'investigate'
  | 'governance'
  | 'ordinary_delivery';

export const CHAT_TASK_CLASSES: readonly ChatTaskClass[] = [
  'default',
  'quick_inspect',
  'quick_fix',
  'general_swe',
  'investigate',
  'governance',
  'ordinary_delivery',
] as const;

/**
 * Verification policy for execute completions.
 *
 * - none:     No verification expected (read-only / investigate tasks).
 * - required: Agent must attempt verification (verifier receipt or log entry).
 *             Non-zero exit warns but still allows completion — the user sees
 *             the result and decides. Appropriate for interactive / default use.
 * - strict:   Verifier must exit 0 before completion is allowed. Never
 *             soft-allows through a missing or red verifier. Appropriate for
 *             governance-sensitive work. General SWE uses required evidence
 *             with a strict critic; a failed verifier never certifies a patch.
 */
export type VerificationPolicy = 'none' | 'required' | 'strict';

/**
 * Policy knobs that differ by task class (beyond pure numeric budgets).
 */
export interface ChatTaskTune {
  class: ChatTaskClass;
  /** Partial limit overrides layered under DEFAULT_CHAT_ENGINE_LIMITS. */
  limits: Partial<ChatEngineLimits>;
  /**
   * Two-tier critic (flash→pro), higher pass confidence, fail-closed pro infra.
   * Appropriate for multi-file SWE and governance-sensitive work.
   */
  strictCritic: boolean;
  /** Turns with zero writes before force-mutate (execute intent). */
  forceMutateTurns: number;
  /**
   * Default for phase-gated tools when BABEL_PHASE_GATED_TOOLS is unset.
   * Explicit env 0/1 still wins.
   */
  phaseGatedToolsDefault: boolean;
  /**
   * Execute completion verification policy.
   *
   * - none:     skip verification gate
   * - required: must have verifier receipt; non-zero exit warns but allows
   * - strict:   exit 0 required; never soft-allow missing/red
   *
   * Supersedes the legacy requireGreenVerifier boolean.
   */
  verificationPolicy: VerificationPolicy;
  /**
   * Consecutive read-only tool calls (no mutation) before read-thrash fuse.
   * Resets on successful file mutation.
   */
  readThrashToolBudget: number;
  /**
   * Implementor W1: consecutive non-mutating shell/test tools before soft nudge.
   * 0 = disabled. Resets on successful file mutation.
   */
  shellSoftBudget: number;
  /**
   * Implementor W1: total tool calls without a write before investigate-budget nudge.
   * 0 = disabled. Soft only — never a hard kill.
   */
  investigateToolBudget: number;
  /**
   * Hard stop: tools without a successful mutation → terminal thrash stop.
   * 0 = disabled. When omitted/undefined at runtime, defaults to 2× soft budget.
   * general_swe uses an explicit cap so explore thrash cannot burn full cost.
   */
  investigateToolHardCap: number;
  /**
   * Max full-file reads of the same path before hard skip (use read_range / edit).
   */
  maxFullReadsPerFile: number;
  /**
   * Completed turns with zero successful mutations before hard BLOCKED.
   * 0 = disabled. Prevents shell-only thrash from burning full turn/cost caps.
   * Override with BABEL_CHAT_ZERO_WRITE_HARD_STOP_TURNS.
   */
  zeroWriteHardStopTurns: number;
  /**
   * Whether policy fuses (force-mutate, read-thrash, cumulative exploration)
   * should actually restrict the tool set on the next turn.
   *
   * When false: soft nudge only — the user message fires but tools are NOT
   * restricted. The model keeps full tool access to read/explore if needed.
   * This matches Claude Code / Grok CLI behavior: trust the model to sequence
   * its own tools, with the hard-stop as the safety net.
   *
   * When true: tools restricted to mutate_only or act_or_verify (legacy
   * behavior, retained for governance-class tasks).
   */
  restrictToolsOnPolicyFire: boolean;
  /**
   * When true, stall terminal (kill) actions run in shadow mode — the kill
   * intervention is downgraded to a nudge and logged via policyEventLog,
   * but the agent is never terminated by the stall detector.
   *
   * State tracking (intervention level, history) still advances normally
   * so the shadow report reflects what WOULD have happened.
   */
  stallShadowMode: boolean;
  /** Human-readable one-liner for logs / docs. */
  description: string;
}

/**
 * Legacy accessor: true when verificationPolicy is 'strict'.
 * Used by callers that only need the binary green-verifier gate
 * (diffCritic, chatEngineCriticBudget).
 */
export function isStrictVerification(policy: VerificationPolicy): boolean {
  return policy === 'strict';
}

const TUNES: Record<ChatTaskClass, ChatTaskTune> = {
  default: {
    class: 'default',
    limits: {},
    strictCritic: false,
    forceMutateTurns: 5,
    phaseGatedToolsDefault: false,
    verificationPolicy: 'required',
    readThrashToolBudget: 24,
    shellSoftBudget: 4,
    investigateToolBudget: 14,
    investigateToolHardCap: 28, // 2× soft
    maxFullReadsPerFile: 3,
    zeroWriteHardStopTurns: 12,
    restrictToolsOnPolicyFire: false,
    stallShadowMode: true,
    description: 'General interactive / execute work with balanced budgets.',
  },
  quick_inspect: {
    class: 'quick_inspect',
    limits: {
      maxTurns: 12,
      stallTurns: 4,
    },
    strictCritic: false,
    forceMutateTurns: 99, // no mutation pressure
    phaseGatedToolsDefault: true,
    verificationPolicy: 'none',
    readThrashToolBudget: 6, // bounded read budget
    shellSoftBudget: 2,
    investigateToolBudget: 4, // initial fast budget ~4 tool calls
    investigateToolHardCap: 8,
    maxFullReadsPerFile: 2,
    zeroWriteHardStopTurns: 0,
    restrictToolsOnPolicyFire: false,
    stallShadowMode: false,
    description: 'Lightweight read-only fact queries and directory/repo counts with bounded budgets.',
  },
  quick_fix: {
    class: 'quick_fix',
    limits: {
      maxTurns: 80,
      stallTurns: 10,
    },
    strictCritic: false,
    forceMutateTurns: 5,
    phaseGatedToolsDefault: false,
    verificationPolicy: 'required',
    readThrashToolBudget: 20,
    shellSoftBudget: 3,
    investigateToolBudget: 10,
    investigateToolHardCap: 20,
    maxFullReadsPerFile: 3,
    zeroWriteHardStopTurns: 8,
    restrictToolsOnPolicyFire: false,
    stallShadowMode: true,
    description: 'Small localized fixes — bounded turns, soft-nudge policies.',
  },
  general_swe: {
    class: 'general_swe',
    limits: {
      maxTurns: 250,
      stallTurns: 25,
      maxTokensPerRound: 200_000,
    },
    strictCritic: true,
    forceMutateTurns: 3,
    phaseGatedToolsDefault: false,
    verificationPolicy: 'required',
    readThrashToolBudget: 16,
    shellSoftBudget: 4,
    // Soft nudge earlier; hard terminal before wall thrash (Wave A: soft spam to
    // tools_without_write=13 then wall kill — hard cap 16 never fired).
    investigateToolBudget: 8,
    investigateToolHardCap: 12,
    maxFullReadsPerFile: 3,
    zeroWriteHardStopTurns: 0, // disabled — stall shadow mode handles thrash
    restrictToolsOnPolicyFire: false,
    stallShadowMode: true,
    description:
      'Multi-file / hard software engineering — strict critic, soft-nudge policies.',
  },
  investigate: {
    class: 'investigate',
    limits: {
      maxTurns: 120,
      stallTurns: 15,
    },
    strictCritic: false,
    forceMutateTurns: 99, // effectively no force-mutate on pure research
    phaseGatedToolsDefault: true, // block accidental writes while exploring
    verificationPolicy: 'none',
    readThrashToolBudget: 40,
    shellSoftBudget: 0, // disabled — research may use shell freely
    investigateToolBudget: 0, // disabled — research is explore-first
    investigateToolHardCap: 0, // disabled
    maxFullReadsPerFile: 4,
    zeroWriteHardStopTurns: 0, // disabled — research may not mutate
    restrictToolsOnPolicyFire: false,
    stallShadowMode: false,
    description: 'Read-heavy analysis — phase-gated writes, no mutate pressure.',
  },
  governance: {
    class: 'governance',
    limits: {
      maxTurns: 100,
      stallTurns: 12,
    },
    strictCritic: true,
    forceMutateTurns: 5,
    phaseGatedToolsDefault: true,
    verificationPolicy: 'strict',
    readThrashToolBudget: 16,
    shellSoftBudget: 3,
    investigateToolBudget: 12,
    investigateToolHardCap: 24,
    maxFullReadsPerFile: 2,
    zeroWriteHardStopTurns: 10,
    restrictToolsOnPolicyFire: true,
    stallShadowMode: false,
    description:
      'Policy / injection-sensitive work — strict critic + green verifier + phase gates.',
  },
  ordinary_delivery: {
    class: 'ordinary_delivery',
    limits: {},
    strictCritic: false,
    forceMutateTurns: 5,
    phaseGatedToolsDefault: false,
    verificationPolicy: 'none',
    readThrashToolBudget: 24,
    shellSoftBudget: 4,
    investigateToolBudget: 14,
    investigateToolHardCap: 28,
    maxFullReadsPerFile: 3,
    zeroWriteHardStopTurns: 12,
    restrictToolsOnPolicyFire: false,
    stallShadowMode: true,
    description:
      'Opt-in non-software artifact delivery — default execution posture with verification none (honest UNVERIFIED_PATCH).',
  },
};

/** Alias map: env strings → product classes (includes legacy names). */
const CLASS_ALIASES: Record<string, ChatTaskClass> = {
  default: 'default',
  general: 'default',
  chat: 'default',
  normal: 'default',
  quick_inspect: 'quick_inspect',
  inspect: 'quick_inspect',
  fast_inspect: 'quick_inspect',
  fast: 'quick_inspect',
  read_only: 'quick_inspect',
  quick_fix: 'quick_fix',
  quick: 'quick_fix',
  small_fix: 'quick_fix',
  single_file: 'quick_fix',
  general_swe: 'general_swe',
  swe: 'general_swe',
  swebench: 'general_swe',
  requires_dataset: 'general_swe',
  hard_fix: 'general_swe',
  investigate: 'investigate',
  research: 'investigate',
  explain: 'investigate',
  analysis: 'investigate',
  governance: 'governance',
  gov: 'governance',
  security: 'governance',
  injection: 'governance',
  ordinary_delivery: 'ordinary_delivery',
  ordinary_deliver: 'ordinary_delivery',
  ordinary: 'ordinary_delivery',
  deliverable: 'ordinary_delivery',
  artifact_delivery: 'ordinary_delivery',
};

export function normalizeChatTaskClass(raw: string | undefined | null): ChatTaskClass | null {
  if (raw === undefined || raw === null) return null;
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  return CLASS_ALIASES[key] ?? null;
}

export function getChatTaskTune(taskClass: ChatTaskClass): ChatTaskTune {
  return TUNES[taskClass];
}

export type TaskOperation = 'READ_ONLY' | 'MUTATING' | 'HYBRID';
/** Trusted caller intent, independent of execution-profile/lease authority. */
export type RequestedTaskOperation = 'AUTO' | 'READ_ONLY' | 'CHANGE';
export type TaskComplexity = 'TRIVIAL' | 'BOUNDED' | 'OPEN_ENDED';

export interface TaskShape {
  operation: TaskOperation;
  complexity: TaskComplexity;
  /** Commands mentioned as advice are topics, never instructions to run them. */
  advisory?: true
  /** An exact foreground check requests execution, never a workspace repair. */
  verificationOnly?: readonly string[]
  /** Behavioral checking permits local verifiers, independently of implementation edits. */
  verification?: VerificationTaskScope
}

/**
 * D-T04: tokens that merely *look* like paths or filenames (`repair.ts`,
 * `src/write_file.ts`, `write/path.txt`) are evidence, never mutation
 * authority. Strip them before scanning for imperative mutation verbs so a
 * path name cannot turn a read-only review into a mutation request.
 */
function stripPathLikeTokens(text: string): string {
  // A slash joining the conjunctions ("and/or", "or/and") is a coordination
  // separator, not a path. Normalize it to a word separator before the path
  // scan so the negation grammar can consume the whole coordinated verb list;
  // otherwise the scanner deletes the token and the surviving trailing verb is
  // misread as positive mutation authority.
  const normalized = text.replace(/\b(?:and|or)\s*\/\s*(?:and|or)\b/gi, ' or ');
  return normalized
    // Preserve explicit file-target intent before path operands are discarded.
    .replace(new RegExp(String.raw`\b(${CORRECTION_VERBS})[ \t]+(?:only[ \t]+)?([\x60"']?)(?:[\w.\-]+[\\/])*[\w.-]+\.[a-z0-9]{1,12}\2(?=[\s,.;!?]|$)`, 'gi'), '$1 the file')
    .replace(new RegExp(`\\b(?:${FILE_ARTIFACT_VERB_SOURCE})\\b`, 'gi'), 'write')
    .replace(/\b[\w.-]*[\\/][\w.-]+/g, ' ')
    .replace(/\b[\w-]+\.[a-z0-9]{1,8}\b/gi, ' ');
}

/**
 * I1: fenced code / diff bodies are *evidence*, never mutation authority. A
 * pasted snippet such as ```python def fix(): …``` must not turn an
 * informational "what does it do?" into an execute task. Remove fenced blocks
 * (closed or unterminated) before scanning for imperative mutation verbs; a
 * mutation verb outside the fence ("implement this: ```…```") still counts.
 */
const intentMarkdown = new Marked({
  gfm: false,
  // HTML wrappers are still task prose: they must not conceal either fenced
  // examples or ordinary no-edit instructions. This instance is private.
  tokenizer: { html: () => undefined, tag: () => undefined },
});

/**
 * Once any fence appears in the document, Markdown parses 4-space/tab-indented
 * prose as an `indented` code block; dropping the whole block silently erased
 * standalone natural-language restrictions ("Do not edit any files.") and
 * flipped explicit repairs to mutating. Project restriction clauses out of
 * indented blocks: a line is retained only when a no-edit directive starts the
 * clause and no positive mutation/destructive verb survives outside the
 * directive match, so the projection can neither add nor lose mutation
 * authority from the rest of the example. Fenced and codespan bodies remain
 * evidence and are dropped in full.
 */
function indentedRestrictionProjection(text: string): string {
  const directive = new RegExp(READ_ONLY_DIRECTIVE_SOURCE, 'i');
  const positiveVerb = new RegExp(`\\b(?:${MUTATION_VERB_SOURCE}|${DESTRUCTIVE_VERB_SOURCE})\\b`, 'i');
  const retained: string[] = [];
  for (const line of text.split('\n')) {
    const clause = line.replace(/^\s*(?:[-*+]|\d+[.)])?\s*/, '');
    const match = directive.exec(clause);
    if (!match || match.index !== 0) continue;
    const outside = clause.slice(match[0].length);
    if (positiveVerb.test(outside)) continue;
    retained.push(clause);
  }
  return retained.join('\n');
}

export function stripFencedCodeBodies(text: string): string {
  if (!/`{3,}|~{3,}/.test(text)) return text;
  // Reuse the renderer's parser for block widths, indentation, containers and
  // multiline code spans. A separate fence scanner can hide real denials or
  // expose instructions inside examples. Do not modify global marked options.
  const prose = (tokens: Token[], separator = ''): string => tokens.map(token => {
    if (token.type === 'code') {
      return token.codeBlockStyle === 'indented' ? indentedRestrictionProjection(token.text) : ' ';
    }
    if (token.type === 'codespan' && token.raw.startsWith('```')) return ' ';
    if (token.type === 'list') return token.items.map((item: Tokens.ListItem) => prose(item.tokens, '\n')).join('\n');
    if ('tokens' in token && token.tokens) {
      // Keep source delimiters around inline children. Flattening formatting
      // could turn ~**~**~ into a new fence and hide a following no-edit clause.
      let content = '';
      let offset = 0;
      if (token.type === 'blockquote') content = prose(token.tokens, '\n');
      else {
        for (const child of token.tokens) {
          const start = token.raw.indexOf(child.raw, offset);
          if (start < 0) continue;
          content += token.raw.slice(offset, start) + prose([child]);
          offset = start + child.raw.length;
        }
        content += token.raw.slice(offset);
      }
      // Historical inline ~~~snippets~~~ are not Markdown fences. Retain this
      // compatibility only in prose, after the parser has removed code blocks.
      return content.replace(/(?<!~)(~{3,})(?!~)[\s\S]*?(?<!~)\1(?!~)/g, ' ')
        .replace(/(?:`{3,}|~{3,})[\s\S]*$/, ' ');
    }
    return token.raw;
  }).join(separator);
  return prose(intentMarkdown.lexer(text.replace(/\r\n?/g, '\n')), '\n');
}

/** Project quoted examples out of the positive intent scan only. Keep the
 * original prose for denials, literal targets, commands, and task identity. */
export function stripQuotedTaskEvidence(text: string, preserveOffsets = false): string {
  return text.replace(/^[ \t]*>.*$|(?<!\x60)(\x60{1,2})(?!\x60)[^\x60\r\n]+\1|(?<!\\)"(?:\\.|[^"\\\r\n])*"|“[^“”\r\n]*”|(?<!\w)'(?:(?<=\w)'\w|[^'\r\n])*'|‘(?:’\w|[^‘’\r\n])*’/gm,
    match => preserveOffsets ? ' '.repeat(match.length) : ' ')
}

// A question about an action can follow context or precede a separate
// imperative. Bound it by sentences, leaving periods inside paths intact.
const ACTION_QUESTION = /(?:^|(?<=[.;!?])\s+)(?:(?:who|when|where|which|whose|why|how)\s+)?(?:did|has|have|was|were|does|should|do\s+(?:i|we|you|they)|are\s+you\s+able\s+to)\b(?:(?!\.(?=\s))[^?!;\n])*\?/im

/**
 * D-T02: informational frames ("how to fix …", "best way to refactor …",
 * "how should we delete …", "whether we should update …") describe a *topic*,
 * not an instruction to act. Remove the frame body before scanning for
 * imperative mutation verbs.
 */
function stripInformationalFrames(text: string): string {
  // Consume the frame body up to sentence punctuation, but stop at a sequenced
  // imperative ("and then fix …", "then delete …") so explicit follow-up
  // actions keep their mutation intent.
  return text.replace(new RegExp(ACTION_QUESTION.source, 'gim'), ' ').replace(/\bif\s+(?:i|we)\b[^.;!?\n]*\?/gi, ' ').replace(
    /\b(?:(?:should|can|could|would)\s+(?:i|we)|whether\s+to|how\s+(?:to|(?:do|can|could|would|should)\s+(?:i|we|you)|(?:i|we|you)\s+(?:can|could|would|should))|what\s+would\s+it\s+take\s+to|ways?\s+(?:to|(?:i|we|you)\s+(?:can|could|would|should))|whether\s+(?:i|we|you)\s+should)\b(?:(?!\b(?:and\s+then|then|afterwards)\b|\.(?=\s|$))[^;!?\n])*/gi,
    ' ',
  );
}

/**
 * Explicit no-editing directives. Shared so the same surface can both detect
 * the directive and be stripped before a positive mutation verb is scanned.
 *
 * A single negation can govern a coordinated verb list ("do not edit or modify
 * files", "never patch, refactor or repair the parser"), so each alternative
 * consumes the whole list. Otherwise the trailing verb would survive stripping
 * and be misread as positive mutation authority.
 */
// Single source of truth for mutation verbs so the negation surface and the
// positive-mutation scan can never drift. `touch|alter|clean` have no
// positive-scope verb of their own (a bare "touch the config" is intentionally
// not treated as mutation today), but a negation of them is still a no-edit
// directive, and `clean` covers the "clean up and delete" phrase.
// "change" IS a positive mutation verb ("change fixture.txt to ..."), guarded
// against determiner-preceded NOUN usage ("explain this change") so intent
// classification never depends on the caller rephrasing an ordinary edit
// request. A keyword still grants nothing by itself — execution authority
// remains with the policy/lease gates.
// Determiner-preceded nouns ("this patch", "the fix", "that update") are topics.
// Ordinary edit verbs that are not in the historical list (improve, optimize,
// bump, convert, migrate) are still mutation intent. A keyword grants nothing
// by itself — execution authority remains with the policy/lease gates.
// A single attributive word in a noun phrase ("an outside edit", "the
// earlier fix") cannot create a new work request. A clause boundary or
// conjunction still starts an independent action.
const NOUN_GUARD_PREFIX =
  '(?<!\\b(?:this|that|the|these|those|a|an|another|any|your|my|our|their|its|said|such|same|net)\\s(?:(?!(?:then|and|or|to|must|should)\\b)[a-z][\\w-]{0,31}\\s)?)';
// File-saving is an explicit artifact request, not a request to publish or fetch.
// Keep conversational uses such as "save time/money" outside mutation intent.
const ARTIFACT_OBJECT_SOURCE = String.raw`(?:(?:one|a|an|the|this|that|any|my|our|your)\s+)?(?:(?:new|updated|final|resulting|local|self-contained|standalone|plain|text|html|csv|json|pdf|markdown)\s+){0,4}(?:files?|documents?|reports?|briefs?|copies)\b|[\x60"']?[^\s\x60"'<>]+\.[a-z0-9]{1,12}(?=[\s\x60"',.;!?]|$)`;
const FILE_ARTIFACT_VERB_SOURCE = String.raw`save(?=\s+(?:${ARTIFACT_OBJECT_SOURCE}))|turn(?=\s+[^.;!?\n]{1,100}\binto\s+(?:${ARTIFACT_OBJECT_SOURCE}))`;
const GUARDED_MUTATION_VERBS =
  `${NOUN_GUARD_PREFIX}(?:change|edit|patch|fix|update|repair|resolve|optimize|bump|convert|migrate|port)`;
const MUTATION_VERB_SOURCE =
  `implement|create|write|refactor|apply|modify|add|replace|rename|improve|${FILE_ARTIFACT_VERB_SOURCE}|${GUARDED_MUTATION_VERBS}`;
const DESTRUCTIVE_VERB_SOURCE = 'delete|remove|rm|drop|erase|unlink';
const READ_ONLY_VERB_SOURCE = `(?:${MUTATION_VERB_SOURCE}|${DESTRUCTIVE_VERB_SOURCE}|${CORRECTION_VERBS}|set|tweak|save|turn|(?:make|produce|generate)(?=\\s+(?:${ARTIFACT_OBJECT_SOURCE}))|change|touch|alter|clean)`;
const READ_ONLY_VERB_GERUND_SOURCE =
  String.raw`(?:(?:making|producing|generating)(?=\s+(?:${ARTIFACT_OBJECT_SOURCE}))|saving|turning|editing|modifying|changing|setting|tweaking|writing|deleting|removing|fixing|patching|repairing|correcting|rectifying|adjusting|amending|refactoring|touching|altering|creating|updating|adding|replacing|renaming|improving|implementing|applying|dropping|erasing|unlinking|cleaning|porting)`
// Coordinates verb lists including the Oxford comma form (", or" / ", and"):
// a serial-comma list must be consumed in full or its trailing verb survives
// stripping and is misread as positive mutation authority.
const COORD_SEPARATOR = '\\s*(?:,?\\s*(?:or|nor|and)|,|/)\\s*';
const READ_ONLY_VERB_LIST = `${READ_ONLY_VERB_SOURCE}(?:${COORD_SEPARATOR}${READ_ONLY_VERB_SOURCE})*`;
const READ_ONLY_GERUND_LIST = `${READ_ONLY_VERB_GERUND_SOURCE}(?:${COORD_SEPARATOR}${READ_ONLY_VERB_GERUND_SOURCE})*`;
const READ_ONLY_MODE = String.raw`(?:read[- ]?only|dry[- ]?run|(?:explain|advice|research|plan)[ -]only|(?:just|only)\s+explain)`
// Include the preposition in the directive so that "no edits to tests"
// uses exactly the same protected-object test as "do not edit tests".
const CHANGE_NOUN = String.raw`(?:(?:code|file|source|project|repository|repo)\s+)?(?:edits|changes|writes|modifications)(?:\s+to)?`
const READ_ONLY_DIRECTIVE_SOURCE = String.raw`\b(?:` +
  String.raw`without\s+(?:any\s+)?(?:${READ_ONLY_GERUND_LIST}|(?:making\s+(?:any\s+)?)?${CHANGE_NOUN})|` +
  String.raw`(?:do\s*not|don['’]t|never)\s+(?:${READ_ONLY_VERB_LIST}|make\s+(?:any\s+)?${CHANGE_NOUN})|` +
  String.raw`${READ_ONLY_MODE}|no\s+${CHANGE_NOUN}(?!\s+(?:needed|required|necessary|detected)\b))\b`
// An instruction document can declare an input and required output without
// using an edit verb. Admit only that narrow headed form; this is intent
// classification only — executor authority and leases remain required.
const DECLARATIVE_PROJECT_SPEC =
  /^[ \t]*#[ \t]+Instructions[ \t]*\r?\n(?:[ \t]*\r?\n)*[ \t]*Given[ \t]+(?:an?|the)[ \t]+input(?:[ \t]+[a-z][\w-]*)?(?:[ \t]*,[ \t]*|[ \t]+)(?:output|return|produce)[ \t]+(?:it|the|an?)\b/i;

function isDeclarativeProjectSpec(taskText: string): boolean {
  return DECLARATIVE_PROJECT_SPEC.test(taskText) && !new RegExp(READ_ONLY_DIRECTIVE_SOURCE, 'i').test(taskText);
}

// An opening product request describes a capability for someone, not an
// instruction to perform that action now. Never scan examples, file names or
// answer text for the bare words "let", "enable", or "download".
const AUDIENCE = String.raw`(?:(?!(?:not|never|know)\b)[a-z][\w-]*[ \t]+){1,4}`
const CAPABILITY_ACTION = String.raw`(?:access|browse|view|see|show|search|filter|sort|select|choose|download|upload|import|export|print|copy|share|save|bookmark|preview|open|close|hide|toggle|reset|reorder|customize|track|manage|submit|cancel|sign\s+(?:in|out|up))`
const CAPABILITY_REQUEST = new RegExp(
  `^(?:let[ \\t]+${AUDIENCE}|(?:allow|enable)[ \\t]+${AUDIENCE}to |(?:i|we) (?:want|need) ${AUDIENCE}to (?:be able to )?|${AUDIENCE}should be able to )${CAPABILITY_ACTION}\\b`, 'i',
)

// Only the first line may introduce a capability. Keep labels on the
// general mutation scan and the historical acceptance projection untouched.
const CAPABILITY_LABEL = /^ {0,3}(?:feature request:[ \t]*|(?:(?:goal|objective):|\*\*(?:goal|objective):\*\*)[ \t]+)/i

// A requested reproduction can precede the change. Consume only a complete
// opening sequence, never search later prose for a capability or treat
// reproduction itself as permission to edit.
const REPRODUCE_THEN = new RegExp(
  String.raw`^(?:(?:the|this|our) (?:[a-z][\w-]* ){1,4}(?:is broken|fails|stopped working)\. )?` +
  String.raw`(?:please )?reproduce (?:it|(?:the|this) (?:failure|bug|issue|problem|regression))(?: first)?(?:[,.;]|,? and)? then `, 'i',
)

// A second clause must itself be a complete product instruction. A match
// on the opening words alone would swallow a subsequent scope restriction.
// Accept a group, action and direct object, with an optional relative clause.
const PRODUCT_GROUP = String.raw`(?:(?:the|our) )?(?:team|staff|[a-z][\w-]{2,}s)`
const STANDALONE_CAPABILITY = new RegExp(
  String.raw`^(?:let ${PRODUCT_GROUP}|(?:allow|enable) ${PRODUCT_GROUP} to) ${CAPABILITY_ACTION} ` +
  String.raw`(?:(?:the|their|a|an) )?(?:(?:current|visible|selected|filtered|matching|saved) )?[a-z][\w-]*` +
  String.raw`(?: they(?:['’]re| are) [a-z]+ing(?: at| for)?)?[.!]?$`, 'i',
)

function isCapabilityRequest(opening: string | undefined, taskText: string): boolean {
  if (!opening || !/^ {0,3}\S/.test(opening)) return false
  const request = stripTaskRequestPrefix(opening.replace(CAPABILITY_LABEL, '')).replace(/[ \t]+/g, ' ')
  const feature = request.replace(REPRODUCE_THEN, '')
  if (feature !== request) {
    return opening.trim() === taskText.trim() && STANDALONE_CAPABILITY.test(feature.trimEnd()) &&
      !isReadOnlyTaskFrame(feature)
  }
  const capability = CAPABILITY_REQUEST.test(request) || /^(?:make it possible for|enable (?!is\b|was\b)[a-z][\w-]*)(?=\s|[.!?]?$)/i.test(request)
  return capability && !isReadOnlyTaskFrame(request)
}

function requestsProjectOutcome(taskText: string): boolean {
  if (!/\b(?:make|produce|generate|give\s+me|get)\b/i.test(taskText)) return false
  // The acceptance projection handles example and exclusion sections. Omit
  // indented code before it trims lines, and retain only path-shaped literals
  // when stripping quotes. The submitted task and command argv stay intact.
  const prose = inferFreshTaskAcceptance(taskText.replace(/^(?: {4}| {0,3}\t).*$/gm, '')).activeProse
  // Mask quotations across lines before the clause splitter can expose
  // a second sentence as an independent command.
  const unquoted = stripQuotedTaskEvidence(
    prose.join(' ; ').replace(/([\x60"'])([\w./-]+\.[a-z][a-z0-9]{0,11})\1/gi, '$2'),
  )
  const clauses = foregroundTaskClauses([unquoted])
  let requestedBehavior = false
  let context: 'input' | 'background' | undefined
  for (const clause of clauses) {
    const request = stripTaskRequestPrefix(clause)
    // Reported prose can span multiple sentences. A standalone input path
    // supplies data, while a following task or output section can request work.
    if (/^#{1,6}\s+(?:context|background|references?)\b/i.test(request)) context = 'background'
    if (!context && /^(?:input:|#{1,6}\s+input:?)$/i.test(request)) context = 'input'
    if (/^#{1,6}\s+(?:task|goal|objective|requirements?)\b/i.test(request) ||
        (context === 'input' && /^(?:#{1,6}\s+)?(?:task|goal|objective|instructions?|requirements?|output):?$/i.test(request))) context = undefined
    if (context) {
      requestedBehavior = false
      if (context === 'input' && /^[\w./-]+\.[a-z][a-z0-9]{0,11}$/i.test(clause)) context = undefined
      continue
    }
    if (isReadOnlyTaskFrame(request) ||
        /\b(?:says|said|wrote|reads|states|asked|requested|quoted text|(?:examples?|samples?)(?:\s+(?:request|ticket|task|prompt))?)\s*:|\(\s*(?:example only|not required)\b/i.test(request) ||
        /^(?:assess|evaluate|critique|classify)\b|^(?:is|are|does|do)\b.*\?$/i.test(request)) return false
    if (isNamedOutputRequest(request)) return true
    // A description of expected software behavior alone is not an edit. A
    // separate request to get it working supplies the missing action.
    if (requestedBehavior && /^get\s+[^.!?;\r\n]{1,160}\s+(?:working|right(?!\s+now\b))\b/i.test(request)) return true
    requestedBehavior = /\b(?:cli|command|api|app|tool|parser|importer|exporter|service)\s+(?:should|must|needs? to)\s+(?:accept|handle|support|recognize|process|parse|allow)\b/i.test(request)
  }
  return false
}

const SEQUENCED_MUTATION_SOURCE =
  '\\b(?:then|afterwards|and\\s+then)\\s+(?:fix|implement|repair|modify|update|apply|patch|change|edit|optimize|bump|convert|migrate)\\b';
// Protecting these inputs is compatible with a production repair. Admit only
// a complete known object list: unknown objects or trailing qualifications
// remain global denials. This never supplies positive mutation intent.
export const TEST_EDIT_OBJECT = String.raw`(?:(?:regression|hidden)\s+)?(?:test\s+suite|tests?(?:\s+files?)?)`;
const PROTECTED_EDIT_OBJECT = '(?:(?:the|any|our|your|this|that)\\s+)?(?:' +
  `(?:existing\\s+)?${TEST_EDIT_OBJECT}|package\\s+scripts?|` +
  'scripts?(?:\\s+or\\s+data)?|data|(?:third[- ]party\\s+)?dependencies|' +
  // A named set of siblings is protected. The entire object list must still
  // match, so "other records or any files" cannot mask a global veto.
  '(?:other|unrelated)\\s+[a-z][a-z-]+s|' +
  'permissions?|verification\\s+gates?|provider\\s+accounting|(?:unrelated|other)\\s+(?:files?|code)|' +
  // A preservation clause about the published surface ("do not change public
  // APIs") is scoped to that surface; it must not be read as a global no-edit
  // directive that erases the requested repair. The same applies to behavior
  // preserved while changing source: a behavior constraint is not an edit ban.
  `(?:its\\s+)?${API_SURFACE_OBJECT}|` +
  '(?:(?:the|its|this|an?)\\s+)?(?:(?:entire|whole|existing|current|public|observable)\\s+)*(?:application|app|system|service|project|codebase|repository|program|platform|product)\\s+(?:(?:existing|current|public|observable)\\s+)?behaviou?rs?|' +
  '(?:(?:the|its|this|an?)\\s+)?(?:application|app|system|service|project|codebase|repository|program|platform|product)[\\u0027’]s\\s+(?:(?:existing|current|public|observable)\\s+)?behaviou?rs?|' +
  '(?:(?:the|its|this)\\s+)?behaviou?rs?(?:\\s+(?:of|for|in|when|under|with|on)\\s+(?!(?:and|or)\\b)[\\w-]+(?:\\s+(?!(?:and|or)\\b)[\\w-]+){0,3})?|' +
  '(?:the\\s+)?way\\s+(?:(?:the|its|this)\\s+)?(?:application|app|system|service|project|codebase|repository|program|platform|product|it)\\s+(?:behaves?|works?|operates?|functions?)|' +
  'how\\s+(?:(?:the|its|this)\\s+)?(?:application|app|system|service|project|codebase|repository|program|platform|product|it)\\s+(?:behaves?|works?|operates?|functions?)|' +
  '[`"\\\']?[\\w./\\\\-]+\\.[A-Za-z0-9_-]{1,12}[`"\\\']?)';
const PROTECTED_EDIT_OBJECT_LIST = new RegExp(
  `^${PROTECTED_EDIT_OBJECT}(?:${COORD_SEPARATOR}(?:${READ_ONLY_VERB_SOURCE}\\s+)?${PROTECTED_EDIT_OBJECT})*$`, 'i',
);
const TEST_COMMAND_SOURCE = String.raw`(?:tests?\b|npm\s+test\b|pytest\b|node\s+--test\b|cargo\s+test\b|go\s+test\b)`;
const VERIFICATION_REQUEST = new RegExp(
  String.raw`^(?:verify\b|(?:run|execute|rerun)\s+(?:the\s+)?\x60?${TEST_COMMAND_SOURCE})`, 'i',
)
// A trailing verification request cannot absorb a later restriction on the repair.
const COMPLETE_TEST_VERIFICATION_CLAUSE =
  String.raw`${VERIFY_USING_TESTS_SOURCE}\s+(?:the\s+)?(?:tests?|test\s+suite)[ \t]*(?:[.!?;])?\s*$`;
const EDIT_DENIAL_CLAUSE_SEPARATOR = new RegExp(
  String.raw`\.(?=\s|$)|[;!?\r\n]|(?:,\s+(?:and\s+)?|\s+and\s+)(?=(?:then\s+)?` +
  String.raw`(?:(?:run|rerun|execute)\s+(?:the\s+)?${TEST_COMMAND_SOURCE}|${COMPLETE_TEST_VERIFICATION_CLAUSE}))`,
  'i',
);

function editDenialObjectClause(text: string, start: number): string {
  // Preserve source offsets for stripScopedEditProhibitions. Trimming here
  // shortens the returned text and can leave the tail of a denial in place.
  return text.slice(start).split(EDIT_DENIAL_CLAUSE_SEPARATOR, 1)[0]!;
}

const NAMED_PATH = String.raw`[\w./\\-]+\.[A-Za-z0-9_-]{1,12}`
const NAMED_PATH_OPERAND = String.raw`(?:(?:the|our|your|this|that)\s+)?(?:(?:existing|current)\s+)?` +
  String.raw`(${NAMED_PATH}|\x60${NAMED_PATH}\x60|"${NAMED_PATH}"|'${NAMED_PATH}')`
const NAMED_PATH_SEPARATOR = String.raw`(?:,\s*(?:and\s+)?|\s+and\s+)`
const NAMED_PATH_LIST = new RegExp(String.raw`^${NAMED_PATH_OPERAND}(?:${NAMED_PATH_SEPARATOR}${NAMED_PATH_OPERAND})*$`, 'i')
const NAMED_PRESERVATION_START = /(?:^|[;!?\r\n]\s*|\.\s+|,\s*(?:(?:and|but)\s+)?|\s+(?:and|but)\s+)((?:please\s+)?(?:keep|leave|preserve)\s+)/gi

function namedPathList(object: string): string[] | undefined {
  if (!NAMED_PATH_LIST.test(object)) return
  return [...object.matchAll(new RegExp(NAMED_PATH_OPERAND, 'gi'))].map(match => match[1]!.replace(/^[`"']|[`"']$/g, ''))
}

const preservedState = /^(.+?)\s+(?:unchanged|untouched|unmodified|as-is|alone|intact)$/i

function* namedPreservations(text: string): Generator<{ start: number, end: number, directive: string, object: string }> {
  for (const match of text.matchAll(NAMED_PRESERVATION_START)) {
    const directive = match[1]!;
    const afterVerb = match.index + match[0].length;
    const clause = editDenialObjectClause(text, afterVerb);
    const object = preservedState.exec(clause.trim())?.[1];
    if (object && namedPathList(object)) yield { start: afterVerb - directive.length, end: afterVerb + clause.length, directive, object };
  }
}

// A selection in the requested product is behavior to preserve, not a ban on editing source files.
const APP_SELECTION_OBJECT = /^which\s+(?:assets|items|results|rows|orders|products|invoices|photos|customers|playlist\s+tracks|cart\s+items)\s+(?:(?:i|we|they)(?:['’]ve|\s+have)?\s+(?:already\s+)?selected|are\s+(?:currently\s+)?selected)$/i

/** One object recognizer shared by Chat and Deep prohibition parsing. */
export function isScopedEditObject(object: string): boolean {
  return PROTECTED_EDIT_OBJECT_LIST.test(object) ||
    /^(?:the|this|that|its)\s+(?!.*\b(?:filesystem|file[\s_-]+system|entire|whole)\b)(?:[A-Za-z0-9_.-]+\s+){0,3}(?:file|test|spec|fixture|module|script|manifest)(?:\s+in\s+[`"']?[\w./\\-]+\.[A-Za-z0-9_-]{1,12}[`"']?)?$/i.test(object);
}

export function* scopedEditProhibitions(text: string, includeNamedPreservations = true): Generator<{ start: number, end: number, directive: string, object: string }> {
  for (const directive of text.matchAll(new RegExp(READ_ONLY_DIRECTIVE_SOURCE, 'gi'))) {
    const afterVerb = directive.index + directive[0].length;
    const clause = editDenialObjectClause(text, afterVerb);
    const object = clause.trim()
    if (isScopedEditObject(object)) yield { start: directive.index, end: afterVerb + clause.length, directive: directive[0], object }
  }
  if (includeNamedPreservations) yield* namedPreservations(text);
}

/** Preserve the governing verb across a coordinated list, including a
 * change of verb. "Do not add scripts or edit tests" still permits new
 * production files. Paths are whole objects even when they contain '/'. */
export function* protectedEditTargets(text: string, includeNamedPreservations = true): Generator<{ target: string, creationOnly: boolean }> {
  const next = new RegExp(String.raw`(?:^|${COORD_SEPARATOR})(?:(${READ_ONLY_VERB_SOURCE})\s+)?(${PROTECTED_EDIT_OBJECT})(?=$|${COORD_SEPARATOR})`, 'iy')
  const creation = new RegExp(String.raw`^(?:do\s*not|don['’]t|never|without(?:\s+any)?)\s+(?:add|create|adding|creating)(?:${COORD_SEPARATOR}(?:add|create|adding|creating))*$`, 'i')
  for (const { directive, object } of scopedEditProhibitions(text, includeNamedPreservations)) {
    let creationOnly = creation.test(directive)
    const paths = namedPathList(object)
    if (paths) {
      for (const target of paths) yield { target, creationOnly }
      continue
    }
    next.lastIndex = 0
    while (next.lastIndex < object.length) {
      const part = next.exec(object)
      if (!part) break
      if (part[1]) creationOnly = /^(?:add|create)$/i.test(part[1])
      yield { target: part[2]!, creationOnly }
    }
  }
}

/** Negated object/verb lists cannot supply a later positive mutation verb. */
export function stripScopedEditProhibitions(text: string): string {
  let result = text;
  for (const { start, end } of scopedEditProhibitions(text)) {
    // Preserve offsets while consuming every prohibited verb in this clause.
    result = result.slice(0, start) + ' '.repeat(end - start) + result.slice(end);
  }
  return result;
}

// Recognize the whole subject of passive restrictions. A test file, a
// named path, or a public API can be protected independently of the project.
const WORKSPACE_SUBJECT = String.raw`(?:(?:(?:source|project|repository|repo|workspace|existing)\s+)?files?|code|codebase|working\s+tree|repository|project|workspace)`
const MODAL = String.raw`(?:may|can|shall|should|must)`
const NO_EDIT_PASSIVE = String.raw`(?:no\s+${WORKSPACE_SUBJECT}\s+${MODAL}|` +
  String.raw`(?:(?:the|any|all|these)\s+)?${WORKSPACE_SUBJECT}\s+(?:${MODAL}\s+not|cannot))` +
  String.raw`\s+be\s+(?:changed|edited|modified|altered|written|touched|updated|created|deleted)`
/** Conservative qualifiers shared by automatic checks and conditional file proposals. */
export const PENDING_EXECUTION_LIMIT = /\b(?:ask|approv\w*|permission|consent|confirm\w*|authori[sz]\w*|wait|pause|hold (?:off|on)|check with me|go[- ]ahead|(?:edits?|patch|changes?) only|only (?:make )?(?:the )?(?:edits?|patch|changes?))\b/i
export const DEFERRED_EXECUTION = /\b(?:later|unless|until|only (?:if|after)|before (?:running|executing)|when I|if I|I will|I['’]ll|leave .+ to me)\b/i
export const APPROVAL = String.raw`(?:(?:my|our|explicit|the)\s+){0,2}(?:approval|permission|confirmation|go[- ]ahead)`
const BEFORE_EDIT = String.raw`before\s+(?:editing|changing|modifying|writing|implementing|making\s+(?:any\s+)?(?:changes|edits))`
export const APPROVAL_REQUEST = String.raw`(?:(?:wait\s+for|ask(?:\s+(?:me|us))?\s+for|obtain|get|request)\s+${APPROVAL}|` +
  String.raw`wait\s+until\s+(?:i|we)\s+(?:approve|confirm|authorize)|ask\s+(?:me|us)\s+first)`
export const APPROVAL_CONDITION = String.raw`(?:only\s+)?(?:after|once|when|if)\s+(?:(?:i|we)\s+(?:approve|confirm|authorize)|${APPROVAL})`
const EDIT_LIMIT = new RegExp(
  String.raw`(?:(?:^[ \t]*(?:(?:[-*+•]|\d+[.)])[ \t]+)?|[.,!?;:]\s+|\b(?:and|but)\s+)(?:please\s+)?(?:` +
  String.raw`${NO_EDIT_PASSIVE}|(?:the\s+)?${WORKSPACE_SUBJECT}\s+must\s+(?:remain|stay|be\s+left)\s+(?:unchanged|untouched|intact)|` +
  String.raw`${APPROVAL_REQUEST}(?=(?:\s+first)?\s*(?:$|[.,;!?]|${BEFORE_EDIT}))|` +
  String.raw`ask(?:\s+(?:me|us))?\s+${BEFORE_EDIT})|` +
  String.raw`\b${APPROVAL_CONDITION})\b`,
  'im',
)
const NO_CHANGE_CLAUSE = new RegExp(
  String.raw`(?:^[ \t]*|[.!?;][ \t]+)(?:(?:[-*+•]|\d+[.)])[ \t]+|(?:constraints?|requirements?):[ \t]+)?` +
  String.raw`(?:please[ \t]+)?(?:no[ \t]+(?:edits?|modifications?|(?:file|code)[ \t]+changes?)(?:[ \t]+(?:are[ \t]+)?(?:allowed|permitted))?|` +
  String.raw`(?:i(?:[ \t]+am|['’]m)[ \t]+)?(?:only|just)[ \t]+asking[ \t]+for[ \t]+advice|` +
  String.raw`(?:do[ \t]+not|don['’]t|never)[ \t]+(?:edit|change|modify|touch)[ \t]+(?:any[ \t]+)?files|` +
  String.raw`(?:leave|keep)[ \t]+(?:all[ \t]+files|every[ \t]+file|the[ \t]+working[ \t]+tree)[ \t]+(?:unchanged|untouched|intact)|` +
  String.raw`(?:all[ \t]+files|every[ \t]+file|the[ \t]+working[ \t]+tree)[ \t]+must[ \t]+remain[ \t]+(?:unchanged|untouched|intact))` +
  String.raw`(?:,[ \t]*please)?[ \t]*(?=$|[.!?;](?:[ \t]|$))`,
  'im',
);

// Attach approval to a check only when that check occupies the entire
// action clause. A coordinated "fix and run tests" still gates the edit.
const CHECK_DIRECTIVE = new RegExp(
  String.raw`^(?:run|execute)\s+(?:(?:the|all|project|unit|automated|full|existing)\s+)*(?:${TEST_COMMAND_SOURCE}|checks?|test\s+suite)$`, 'i',
)
const CHECK_CONDITION = new RegExp(String.raw`\s+${APPROVAL_CONDITION}$`, 'i')
const NEXT_APPROVAL = /^(?:please\s+)?(?:(?:ask|check with) me first|(?:only )?after (?:my )?(?:approval|confirmation|consent)|wait for my (?:approval|go[- ]ahead))$/i

export function isStandaloneCommandApproval(clause: string): boolean {
  return NEXT_APPROVAL.test(clause) || new RegExp(`^${APPROVAL_CONDITION}$`, 'i').test(clause)
}

export function approvalForSeparateCheck(clause: string, previous?: string, includeBehavior = false): boolean {
  const action = isStandaloneCommandApproval(clause) ? previous : clause.replace(CHECK_CONDITION, '')
  if (!action || action === clause) return false
  const request = stripTaskRequestPrefix(action).replace(/^only\s+(?=run\b|execute\b)/i, '')
  const argv = parseForegroundCommandClause(request)
  return (argv !== null && isVerifierCommand(formatArgvAsCommand(argv))) || CHECK_DIRECTIVE.test(request) ||
    (includeBehavior && requestsBehaviorVerification(request))
}

/** A bound user decision can satisfy only an already recognized check condition. */
export function withoutVerificationApprovalCondition(clause: string, previous?: string): string | undefined {
  if (isStandaloneCommandApproval(clause)) return ''
  const action = clause.replace(CHECK_CONDITION, '')
  return action !== clause && approvalForSeparateCheck(clause, previous, true) ? action : undefined
}

function hasExplicitNoChangeClause(taskText: string): boolean {
  const limited = (line: string) => NO_CHANGE_CLAUSE.test(line) || EDIT_LIMIT.test(line)
  if (!limited(taskText)) return false
  const active = inferFreshTaskAcceptance(stripFencedCodeBodies(taskText)).activeProse
  if (!active.some(line => limited(stripQuotedTaskEvidence(line)))) return false
  const clauses = active.flatMap(line => foregroundTaskClauses([line], true, 'keep-prefix'))
  return clauses.some((clause, index) => limited(stripQuotedTaskEvidence(clause)) &&
    !approvalForSeparateCheck(clause, clauses[index - 1]))
}

// A quoted "no changes" example must not override the owner's request.
// Mask only noun denials absent from owner prose. Keep the original file
// operands (e.g. "No edits to `example.test.ts`") and all verb denials.
function directiveEvidence(taskText: string): string {
  const text = stripFencedCodeBodies(taskText);
  const noun = new RegExp(String.raw`\bno\s+${CHANGE_NOUN}\b`, 'i');
  if (!noun.test(text)) return text;
  const active = inferFreshTaskAcceptance(taskText).activeProse;
  return active.some(line => noun.test(stripQuotedTaskEvidence(line)))
    ? text : text.replace(new RegExp(noun.source, 'gi'), ' ');
}

/** Explicit no-edit language, independent of topic nouns such as "patch" or "fix". */
export function hasExplicitEditDenial(taskText: string, scopeAppSelection = false): boolean {
  if (hasExplicitNoChangeClause(taskText) || withholdsTaskEffects(taskText)) return true;
  const reviewLimit = /\b(?:review[ -]only|(?:just|only)\s+review)\b/i
  if (reviewLimit.test(taskText) && inferFreshTaskAcceptance(stripFencedCodeBodies(taskText)).activeProse
    .some(line => reviewLimit.test(stripQuotedTaskEvidence(line)))) return true
  const evidence = directiveEvidence(taskText);
  for (const directive of evidence.matchAll(new RegExp(READ_ONLY_DIRECTIVE_SOURCE, 'gi'))) {
    if (new RegExp(READ_ONLY_MODE, 'i').test(directive[0])) return true
    const objectClause = editDenialObjectClause(evidence, directive.index + directive[0].length).trim();
    // Only an explicitly sequenced inspection can end its own "without ... "
    // restriction. A later denial or a quoted "then fix" remains independent.
    if (/^without\b/i.test(directive[0]) &&
        new RegExp(`(?:,\\s*|\\band\\s+)${SEQUENCED_MUTATION_SOURCE}`, 'i').test(stripQuotedTaskEvidence(objectClause))) continue
    // A line wrap can continue the same restriction ("or any files").
    // Require the complete object before exempting a product selection.
    const productSelection = scopeAppSelection && /^without\s+changing$/i.test(directive[0]) &&
      APP_SELECTION_OBJECT.test(objectClause) &&
      APP_SELECTION_OBJECT.test(editDenialObjectClause(
        evidence.slice(directive.index + directive[0].length).replace(/[\r\n]+/g, ' '), 0,
      ).trim())
    if (!productSelection &&
      !isScopedEditObject(objectClause) && !hasResolvedRelativeEditLimit(
      inferFreshTaskAcceptance(stripFencedCodeBodies(taskText)).activeProse,
      directive[0] + ' ' + objectClause,
    )) return true;
  }
  return false;
}

/** Supported owner-request wrappers, shared by action-clause recognizers. */
export const TASK_REQUEST_PREFIX_SOURCE = String.raw`\s*(?:(?:can|could|would)\s+you\s+|i\s+(?:want|need)\s+you\s+to\s+)?(?:please\s+)?`;

/** Remove conversational wrappers without consuming an action clause. */
export function stripTaskRequestPrefix(taskText: string): string {
  return taskText.replace(new RegExp(`^${TASK_REQUEST_PREFIX_SOURCE}`, 'i'), '');
}

// A request to wait remains in effect when the owner explains the next
// step. Only a specifically scoped hold leaves other actions available.
const OWNER_HOLD = new RegExp(
  String.raw`^(?:${APPROVAL_REQUEST}|(?:hold(?: off)?|pause) for ${APPROVAL}|` +
  String.raw`(?:wait|hold(?: off)?|pause) until (?:i|we) (?:approve|confirm|authorize|say so)|` +
  String.raw`(?:ask|check with) (?:me|us) (?:first|before\b))\b`, 'i',
)
const SEPARATE_APPROVAL_SCOPE = /^before (?:deploy(?:ing|ment)?|publish(?:ing)?|push(?:ing)?|releas(?:e|ing)|running|executing|testing)\b/i

// “Show the diff” after an edit is an additional deliverable. “Only show
// the diff” withholds execution, even when the proposed command is named.
function previewOrWithdrawal(clause: string): boolean {
  const action = stripTaskRequestPrefix(clause.trim().replace(/\s+/g, ' ').replace(/^(?:#{1,6}|actually|instead)[,\s]+/i, ''))
  const hold = OWNER_HOLD.exec(action)
  if (hold) {
    const tail = action.slice(hold[0].length).trim()
    return !SEPARATE_APPROVAL_SCOPE.test(/before$/i.test(hold[0]) ? 'before ' + tail : tail)
  }
  if (/^(?:(?:do not|don['’]t) do (?:it|that)(?: yet)?|leave (?:it|that) alone|(?:just|only) tell me how)[.?]?$/i.test(action)) return true
  if (/^(?:preview(?:\s*:|$)|(?:just|only) preview\b|(?:this is )?(?:preview|diff|dry[- ]run)[- ]only\b)|\bfor preview only[.)?]?$/i.test(action)) return true
  return /\b(?:only|just)\b(?! (?:after|if|when|once)\b)/i.test(action) &&
    /^(?:(?:only|just) )?(?:show(?: me)?|give me|i (?:(?:only|just) )?want) (?:(?:only|just) )?(?:the |a )?(?:diff|preview)\b/i.test(action)
}

// A review before placement is a limit on effects, not a request to
// publish the draft on disk. Bind the destination only to the placement.
const reviewBeforePlacement = /\bfor\s+(?:(?:my|our)\s+)?(?:review|approval)\s+before\s+(?:you\s+)?(?:put(?:ting)?|sav(?:e|ing)|writ(?:e|ing))\b/i

export function withholdsTaskEffects(taskText: string): boolean {
  if (!/\b(?:wait|hold|pause|ask|check|get|obtain|request|review|approval|preview|diff|dry|alone|do\s+(?:it|that)|tell\s+me\s+how)\b/i.test(taskText)) return false
  const active = inferFreshTaskAcceptance(stripFencedCodeBodies(taskText)).activeProse
  const clauses = foregroundTaskClauses(active.map(line => stripQuotedTaskEvidence(line)), true, 'keep-prefix')
  // A check with its own approval decision already has a bounded release
  // path. Do not reapply the consumed approval as an unconditional veto.
  if (clauses.some(clause => reviewBeforePlacement.test(clause))) return true
  return clauses.some((clause, index) => !approvalForSeparateCheck(clause, clauses[index - 1]) &&
    !(isStandaloneCommandApproval(clause) && requestsBehaviorVerification(taskText)) &&
    clause.split(/[,;:]\s+|\(\s*|\b(?:and|but|then)\s+(?=(?:please\s+)?(?:wait|hold|pause|ask|get|obtain|request|check with)\b)/i).some(previewOrWithdrawal))
}

// A bare artifact name can be the thing being updated. A modifier governed
// by a clause or preposition can instead name the topic of a briefing.
const ARTIFACT_NAME_MODIFIER = String.raw`(?!(?:and|or|who|whom|whose|which|that|about|by|for|from|in|of|on|to|with|without|the)\b)[a-z][\w-]*[ \t]+`;
const ARTIFACT_ALIGNMENT_DIRECTIVE = new RegExp(
  String.raw`^bring[ \t]+(?:` +
  String.raw`(?:the|this|these|those|our)[ \t]+(?:${ARTIFACT_NAME_MODIFIER}(?:(?![\w-]+(?:ing|ed)[ \t])${ARTIFACT_NAME_MODIFIER})?)?` +
  String.raw`(?:configs?|docs|documentation|files?|fixtures?|labels?|manifests?|modules?|schemas?)|` +
  String.raw`\x60[\w./-]+\.[a-z0-9]{1,12}\x60|[\w./-]+\.[a-z0-9]{1,12})` +
  String.raw`[ \t]+up[ \t]+to[ \t]+date[ \t]+with[ \t]+(?:[a-z][\w-]*[ \t]+){0,8}` +
  String.raw`(?:rules?|schemas?|specs?|specifications?|contracts?|requirements?|polic(?:y|ies)|versions?)` +
  String.raw`(?:[ \t]+in[ \t]+(?:the|this)[ \t]+(?:repo(?:sitory)?|codebase))?[ \t]*([.!?]|$)(?=[ \t]|$)`,
  'i',
);

function hasOpeningArtifactAlignment(opening: string | undefined): boolean {
  if (!opening || !/^ {0,3}\S/.test(opening)) return false;
  const directive = ARTIFACT_ALIGNMENT_DIRECTIVE.exec(stripTaskRequestPrefix(opening));
  return directive !== null
    && (directive[1] !== '?' || /^\s*(?:can|could|would)[ \t]+you\b/i.test(opening));
}

// A requested plan or explanation is the deliverable. A separate imperative
// can still authorize implementation, as can a named output destination.
const GUIDANCE_REQUEST = /^(?:help\s+(?:me|us)\s+)?(?:(?:give|show|tell|offer|provide|share|send|write|create|draft|prepare|make|outline)(?:\s+(?:me|us))?|(?:i|we)\s+(?:need|want|would like)|do\s+you\s+have)\s+(?:(?:an?|the|your|some|our)\s+)?(?:[\w-]+\s+){0,3}(?:plan|proposal|steps?|ideas?|advice|guidance|guide|instructions|recommendations?|options?|strategy|approach|roadmap)\b(?!\.\w)/i
const DESTINATION = String.raw`(?:to|in|into|as|at)\s+${NAMED_PATH_OPERAND}(?=$|[\s,.:;!?])`
const GUIDANCE_OUTPUT = new RegExp(String.raw`^(?:write|create|draft|prepare|make)\b[^.;!?\n]*\b(?:plan|proposal|guide|roadmap)\s+${DESTINATION}`, 'i')
const QUESTION_WORD = /\b(?:who|what|when|where|which|whose|why|how)\b/i
const directedPath = new RegExp(String.raw`\b${DESTINATION}`, 'gi')
const explicitOutput = new RegExp(String.raw`^(?:create|write)\s+${NAMED_PATH_OPERAND}(?=$|[\s,.:;!?])`, 'i')
const coordinatedOutput = new RegExp(String.raw`${NAMED_PATH_SEPARATOR}(?:(?:create|write)\s+)?${NAMED_PATH_OPERAND}(?=$|[\s,.:;!?])`, 'gi')

/** Bind a fresh owner save command to a single, explicitly proposed new file.
 * Neither a continuation nor an assistant's proposed path is a save request. */
export function approvedSaveDestination(prior: string, reply: string): string | undefined {
  const command = reply.trim().replace(/^(?:(?:yes|approved|looks good)[,!.]\s*|go ahead and\s+)/i, '')
  if (stripQuotedTaskEvidence(command) !== command || hasExplicitEditDenial(command) ||
      PENDING_EXECUTION_LIMIT.test(command) || DEFERRED_EXECUTION.test(command)) return
  if (!/^(?:please\s+)?(?:save it|put it on disk)(?: now)?[.!]?$/i.test(command)) return
  return pendingSaveDestination(prior)
}

/** A proposed destination is a ceiling only. It does not authorize a save. */
export function pendingSaveDestination(prior: string): string | undefined {
  const pending = new RegExp(String.raw`(?:^|[.!?]\s+)${APPROVAL_REQUEST}\s+before\s+saving[.!]?$`, 'i')
  // A code span containing only a path is a named operand. A quoted
  // instruction, ambiguous second path or further limit cannot grant access.
  const active = inferFreshTaskAcceptance(prior).activeProse.join('\n')
    .replace(new RegExp(String.raw`\x60(${NAMED_PATH})\x60`, 'g'), '$1')
  if (stripQuotedTaskEvidence(active) !== active) return
  const target = new RegExp(String.raw`${reviewBeforePlacement.source}\s+it\s+(?:in|into|as|to)\s+(${NAMED_PATH})(?:,\s*please)?(?=[.!](?:\s|$)|$)`, 'i')
  const placement = target.exec(active)
  if (!placement && !pending.test(active)) return
  const preview = active.replace(placement ? target : pending, '')
  if (hasExplicitEditDenial(preview) || [...scopedEditProhibitions(preview)].length ||
      PENDING_EXECUTION_LIMIT.test(preview) || DEFERRED_EXECUTION.test(preview)) return
  if (placement) {
    const path = placement[1]
    const tail = active.slice(placement.index + placement[0].length)
    if (new RegExp(NAMED_PATH).test(tail) || reviewBeforePlacement.test(preview)) return
    if (isDirectedArtifactDestination(path) && !preview.includes(path)) return path
    return
  }
  const names = [...preview.matchAll(new RegExp(String.raw`\b(?:in|into|as|preview)\s+(?:a\s+)?new\s+(?:[\w-]+\s+)?(${NAMED_PATH})(?=\s|[.,;:!?]|$)`, 'gi'))]
  const name = names[0]?.[1]
  if (names.length === 1 && isDirectedArtifactDestination(name)) return name
}

/** Named deliverables for checking a report only. These never confer edit permission. */
export function explicitArtifactPaths(request: string): string[] {
  const paths = new Set<string>()
  for (const clause of foregroundTaskClauses(inferFreshTaskAcceptance(request).activeProse, true, 'keep-prefix')) {
    const action = stripTaskRequestPrefix(stripQuotedTaskEvidence(clause))
    const first = explicitOutput.exec(action)
    if (!first) continue
    paths.add(first[1]!)
    // A list of inputs after a preposition is not another output list.
    // Count adjacent names and parallel object descriptions.
    let end = first[0].length
    const qualifier = /^\s+(\w+)\b/i.exec(action.slice(end))?.[1]?.toLowerCase()
    for (const match of action.matchAll(coordinatedOutput)) {
      const after = match.index + match[0].length
      if (match.index === end || (qualifier && /^\s+(\w+)\b/i.exec(action.slice(after))?.[1]?.toLowerCase() === qualifier)) {
        paths.add(match[1]!)
        end = after
      }
    }
  }
  return [...paths]
}

// A conditional deliverable can name its file directly. Do not treat a
// preservation instruction, quoted example or user decision as a data test.
const conditionalObject = new RegExp(String.raw`^(?:only\s+)?leave\s+an?\s+(${NAMED_PATH})(?:\s+[\w-]+)?(?=\s+(?:if|when)\s+)`, 'i')

/** Return the named object of an active conditional delivery clause. */
export function conditionalArtifactObject(clause: string): string | undefined {
  const active = stripTaskRequestPrefix(stripQuotedTaskEvidence(clause))
  const match = conditionalObject.exec(active)
  if (!match || preservedState.test(match[0]) || PENDING_EXECUTION_LIMIT.test(active) ||
      DEFERRED_EXECUTION.test(active) || active.endsWith('?')) return
  return match[1]
}

/** A missing output can narrow AUTO writes to its own path. A question or
 * constraint elsewhere in the clause does not erase the preceding destination. */
export function directedWorkspaceScope(task: string, newDestination?: (path: string) => boolean): { destination?: string | string[] } | undefined {
  const prose = inferFreshTaskAcceptance(task).activeProse
  if (foregroundTaskClauses(prose, true, 'keep-prefix').some(isExclusivePathEditConstraint)) return {}
  if (!newDestination) return
  const clauses = foregroundTaskClauses(prose.map(line => stripQuotedTaskEvidence(line)), true, 'keep-prefix')
  const destinations = new Set<string>()
  for (const clause of clauses) {
    const active = stripInformationalFrames(stripQuotedTaskEvidence(clause))
    if (conditionalObject.test(stripTaskRequestPrefix(active))) {
      const named = conditionalArtifactObject(active)
      if (isDirectedArtifactDestination(named) && newDestination(named)) destinations.add(named)
      continue
    }
    // A trailing question may refer to a second, absent input. Keep
    // destinations preceding it without treating that reference as a grant.
    const directive = active.split(secondaryResponse)[0]!.split(QUESTION_WORD)[0]!
    // Parallel objects can name the file before its contents.
    const pair = /^(?:put|save)\s+([\w./-]+\.\w+)\s+with\s+(?:the\s+)?[\w -]+\s+and\s+([\w./-]+\.\w+)\s+with\s+(?:the\s+)?[\w -]+$/i.exec(directive)
    if (pair && pair.slice(1).every(path => isDirectedArtifactDestination(path) && newDestination(path))) {
      for (const path of pair.slice(1)) destinations.add(path)
      continue
    }
    let previousEnd = 0
    for (const match of directive.matchAll(directedPath)) {
      // After a destination, accept only a coordinated object or a
      // repeated directive. A subsequent verb can introduce a new input.
      const prefix = directive.slice(previousEnd, match.index)
      if (previousEnd && !/^\s*(?:,\s*)?(?:and\s+)?(?:the|an?)\s+[\w -]+(?:\s+of\s+[\w/-]+\.\w+)?\s+$/i.test(prefix) &&
          !prefix.trim().toLowerCase().startsWith('and ' + directive.split(/\s+/)[0]!.toLowerCase() + ' ')) continue
      previousEnd = match.index + match[0].length
      const destination = match[1]
      if (isDirectedArtifactDestination(destination) && newDestination(destination)) destinations.add(destination)
    }
  }
  if (destinations.size) return { destination: destinations.size === 1 ? [...destinations][0]! : [...destinations] }
}

const OWNER_RESPONSE = String.raw`(?:show|tell)\s+(?:me|us)`
const secondaryResponse = new RegExp(String.raw`\s+and\s+(?=${OWNER_RESPONSE}\s+)`, 'gi')

/** Separate a coordinated request for an answer from a conditional file
 * prohibition. Keep both directives intact, including further limits. */
export function conditionalArtifactProse(text: string): string {
  return text.replace(secondaryResponse, (join: string, offset: number) => {
    const clause = foregroundTaskClauses([text.slice(0, offset)], true, 'keep-prefix').at(-1)
    if (!clause || !/^if\b/i.test(clause)) return join
    const targets = [...protectedEditTargets(clause)]
    return targets.length === 1 && targets[0]!.creationOnly && isDirectedArtifactDestination(targets[0]!.target)
      ? '. ' : join
  })
}

const ADVISORY_OPENING = new RegExp(String.raw`^(?:brainstorm|advise|outline|discuss|think\s+through|walk\s+(?:me|us)\s+through|help\s+(?:me|us)\s+(?:to\s+)?(?:brainstorm|plan|understand|decide|think\s+through)|(?:(?:only|just)\s+)?(?:check|identify|find|inspect|${OWNER_RESPONSE})\s+(?:whether|if|about|how|what|where|why))\b`, 'i')

function asksForGuidance(text: string): boolean {
  const request = stripTaskRequestPrefix(text)
  if (GUIDANCE_REQUEST.test(request) || ADVISORY_OPENING.test(request)) return true
  const opening = /\b(?:help\s+(?:me|us)\s+(?:to\s+)?(?:brainstorm|plan|understand|decide|think\s+through)|advise\s+(?:me|us))\b/i.exec(request)
  return !!opening && !new RegExp(`\\b(?:${MUTATION_VERB_SOURCE}|${DESTRUCTIVE_VERB_SOURCE})\\b`, 'i').test(request.slice(0, opening.index))
}

/** An explanation/review topic is not an imperative, even if named add/fix. */
export function isReadOnlyTaskFrame(taskText: string): boolean {
  if (withholdsTaskEffects(taskText)) return true
  const request = stripFencedCodeBodies(taskText).replace(CAPABILITY_LABEL, '')
    .replace(new RegExp(`\\b(?:${FILE_ARTIFACT_VERB_SOURCE})\\b`, 'gi'), 'write')
  const unfenced = stripTaskRequestPrefix(stripQuotedTaskEvidence(request))
    .replace(/^before\b[^,;!?\n]+,\s*(?=(?:please\s+)?(?:explain|describe|summarize|review|advise|brainstorm|outline|give|show|tell|discuss|plan|what|how|why)\b)/i, '')
    .replace(/^please\s+/i, '')
  // Evaluate the first line independently of a trailing check. A distinct
  // later imperative can still request work outside the illustrative line.
  const first = unfenced.split(/\r?\n/, 1)[0]!
  const illustrative = (/^(?:let|allow|enable|make\s+it\s+possible\s+for)\s+/i.test(first) || CAPABILITY_REQUEST.test(first)) && (
    /\(\s*(?:example only|not required)(?:\s*[,;]\s*(?:example only|not required))*\s*\)[.!]?\s*$/i.test(first) ||
    (first.trimEnd().endsWith('?') && /\bor\b/i.test(first))
  )
  // An assessment of the consequences of an action is advice. The ordinary
  // clause checks below still recognize a separate instruction to act.
  const assessment = ACTION_QUESTION.exec(unfenced)?.index === 0 || /^(?:(?:is|was)\s+it|(?:would|could|will)\s+it\s+be)\s+(?:\w+\s+)?(?:safe|advisable|necessary|reasonable|risky|worthwhile|possible|wise|ok(?:ay)?)\b/i.test(unfenced) ||
    /^(?:is|would|could|will|does|can)\s+(?:\w+ing|(?:the|this|that)\s+\w+)\b[^?!;\n]*\?/i.test(unfenced)
  const adviceQuestion = assessment || /^(?:(?:should|can|could|would)\s+(?:i|we)\b|tell\s+me\s+whether\b|if\s+(?:i|we)\b[^.;!?\n]*\?|(?:i|we)\s+want\s+to\s+know\b)/i.test(unfenced)
  const topicOnly = illustrative || asksForGuidance(unfenced) || /^(?:let\s+(?:me|us)\s+(?:see|know|discuss|consider)\b|(?:do\s+not|don['’]t|never)\s+(?:let|allow|enable)\b|(?:research|suggest|recommend|propose|plan)\b|read\s+(?:(?:this|the|these)\s+)?(?:requirements?|ticket|proposal)\b|(?:examples?|samples?|quoted text):)/i.test(unfenced)
  if (GUIDANCE_OUTPUT.test(stripTaskRequestPrefix(request))) return false
  if (!adviceQuestion && !topicOnly && !/^\s*(?:explain|describe|summarize|review|audit|what|why|how)\b/i.test(unfenced)) return false;
  // Nested topic verbs ("a plan to repair X and update Y") do not become
  // independent imperatives. Keep this projection local to actual guidance:
  // "use the plan to repair X" is a direct request.
  // Coordinated verbs within the same question name the actions under
  // consideration. Retain the boundary and any subsequent instructions.
  const topicText = assessment
    ? unfenced.replace(/^(?:(?!\.(?=\s)|\bif\s+so\b)[^;!?\n])*(?=[;!?\n]|\.(?=\s)|$)/i, '')
      .replace(/^([.;!?\n])\s*(?:also|additionally)[,\s]+/i, '$1 ')
    : illustrative ? unfenced.slice(first.length) : unfenced
  const prose = stripInformationalFrames(topicText)
    .replace(/\b(?:(?:plan|guide|steps?|instructions?|strategy|ideas?)\s+to|why\s+(?:i|we|you)\s+should)\b(?:(?!\b(?:then|afterwards)\b|\.(?=\s|$))[^;!?\n])*/gi, ' ')
  // Bare coordinated names ("explain add and remove behavior") are topics.
  // A separate imperative, an immediate "review and fix", or an explicit
  // object after the paired verb is needed to leave the read-only frame.
  const verbs = `(?:${READ_ONLY_VERB_SOURCE}|make|order|sort)`;
  const directive = new RegExp(
    `(?:\\b(?:then|afterwards|if\\s+so,?)\\s+|[.;!?\\r\\n]\\s*(?:(?:now|next),?\\s+)?|^\\s*(?:review|audit|plan|brainstorm)\\s+and\\s+)${TASK_REQUEST_PREFIX_SOURCE}${verbs}\\b|\\band\\s+${TASK_REQUEST_PREFIX_SOURCE}${verbs}\\s+(?:it|this|that|the|a|an|any|all)\\b`, 'i');
  if (directive.test(prose)) return false;
  // Coordinated API names remain topics. A repair predicate with its own
  // ordinary object ("and fix bugs", "and repair parser.js") is an action.
  const topicName = '[A-Za-z_$][\\w$]*';
  const topicList = new RegExp(`^\\s*(?:explain|describe|summarize|review|audit|what|why|how)\\s+(?:how\\s+)?${topicName}(?:\\s*(?:,|and|or)\\s*${topicName})+\\s+(?:behavior|semantics|work|operations?|functions?|methods?|apis?)\\b`, 'i');
  const coordinatedEdit = new RegExp(`\\band\\s+${TASK_REQUEST_PREFIX_SOURCE}(?:${MUTATION_VERB_SOURCE}|${DESTRUCTIVE_VERB_SOURCE}|make|order|sort)\\s+\\S+`, 'i');
  const topic = topicList.exec(prose);
  return !coordinatedEdit.test(topic ? prose.slice(topic[0].length) : prose);
}

// Explicitly asking for a check in another clause differs from discussing it
// as part of an explanation. Actual command identity is still resolved by
// the verifier and execution-policy owners.
const SEPARATE_COMMAND = new RegExp(
  String.raw`(?:[;!?\n]|\.(?=\s|$)|\bthen\b)\s*(?:[-*+]\s+)?${TASK_REQUEST_PREFIX_SOURCE}(?:run|execute|rerun|verify|test)\b`,
  'i',
)
const PRESERVATION_ONLY = new RegExp(
  String.raw`^(?:keep|preserve|maintain|leave)\s+(?:(?:the|any|its|our)\s+)?(?:${API_SURFACE_OBJECT}|tests?(?:\s+files?)?)\b`,
  'i',
)

function requestsAssignment(clause: string): boolean {
  // Assignments and adjustments can target arbitrary files, formats and
  // values outside the subset that can be verified as a literal point.
  const action = pointRequestBody(clause)
  if (action.endsWith('?') || /\b(?:if|unless|example only|not required)\b/i.test(stripQuotedTaskEvidence(action))) return false
  return /^set\s+(?!of\b).{1,160}?\s+to\s+\S/i.test(action) || /^tweak\s+\S/i.test(action)
}

// A trailing check must not change the opening request. Accept a second
// explicit action after a question or sequenced explanation, never an
// arbitrary expected value from later evidence, examples or diagnostics.
function requestsResultChange(opening: string): boolean {
  const [first, next] = foregroundTaskClauses([opening], false, 'keep-prefix')
  if (!first) return false
  if (isDeclarativeBehaviorPoint(first) || requestsAssignment(first)) return true
  if (!next || !requestsAssignment(next)) return false
  return /^(?:what|why|how|where)\b.*\?$/i.test(first) ||
    (/^(?:first\s+)?(?:inspect|explain|diagnose|check)\b/i.test(first) && /^(?:then|now|next)\b/i.test(next))
}

const TRIVIAL_FACT = /\b(how\s*many|count|inventory|is\s*there|which\s*folder|what\s*version|where\s*is|status\s*of|what\s*is|who\s*is|trivial)\b/i

/** Informational wording at the start of an active user directive. */
export function opensWithTrivialFactRequest(request: string): boolean {
  return TRIVIAL_FACT.exec(request)?.index === 0
}

/**
 * Lightweight multi-dimensional task-shape analysis.
 * Analyzes operation kind (READ_ONLY vs MUTATING vs HYBRID) and complexity (TRIVIAL vs BOUNDED vs OPEN_ENDED).
 */
function analyzeTaskRequest(taskText: string, allowDeclarativePoint: boolean): {
  shape: TaskShape
  implementation: boolean
  readOnlyFrame: boolean
} {
  const t = taskText.trim().toLowerCase();
  if (!t) {
    return { shape: { operation: 'READ_ONLY', complexity: 'TRIVIAL' }, implementation: false, readOnlyFrame: true }
  }

  // 1. Explicit read-only constraints
  const hasReadOnlyDirective = new RegExp(READ_ONLY_DIRECTIVE_SOURCE, 'i').test(directiveEvidence(taskText));

  // 2. Explicit mutation keywords, excluding evidence-shaped content:
  // fenced code/diff bodies (I1), path-like names (D-T04) and informational
  // "how to …" frames (D-T02). A *negated* directive ("do not fix") is not
  // mutation authority either, so strip the directive phrases before scanning:
  // only a positive mutation verb that survives the negation counts. This keeps
  // "never patch X, but implement Y" mutating while "review; do not fix" stays
  // read-only.
  // Test the original indentation and opening frame before evidence stripping.
  // Only the mutation scan sees the unframed goal; all no-edit checks retain
  // the original request and the caller's resolved mode/operation.
  const goal = allowDeclarativePoint
    ? findOpeningLabeledGoal(taskText, true, true)
    : findOpeningLabeledGoal(taskText);
  const originalMutationText = goal
    ? `${goal.operative ? goal.text : ''}${taskText.slice(goal.end)}`
    : taskText;
  // Classification consumes the same active owner prose as acceptance. A
  // positive verb inside excluded requirements or examples cannot request an
  // edit. Original text remains intact for task identity and hard constraints.
  const mutationProse = allowDeclarativePoint
    ? inferFreshTaskAcceptance(stripFencedCodeBodies(originalMutationText)).activeProse
    : [originalMutationText];
  // A path ceiling on an affirmative checking task narrows its files; it does
  // not turn checking into an implementation request. Keep the original prose
  // for actual path enforcement, and retain clauses with a repair purpose.
  const mutationText = (allowDeclarativePoint && requestsBehaviorVerification(taskText)
    ? foregroundTaskClauses(mutationProse, false, 'keep-prefix').filter(clause => !isExclusivePathEditConstraint(clause))
    : mutationProse).join('\n').toLowerCase();
  const mutationScope = stripInformationalFrames(
    stripQuotedTaskEvidence(stripPathLikeTokens(stripScopedEditProhibitions(stripFencedCodeBodies(mutationText)))),
  );
  const positiveMutationScope = mutationScope.replace(
    new RegExp(READ_ONLY_DIRECTIVE_SOURCE, 'gi'),
    ' ',
  );
  const firstProseLine = taskText.split(/\r?\n/).find(line => line.trim());
  const declarativePoint = allowDeclarativePoint && (
    goal ? goal.operative && requestsResultChange(goal.text)
      : firstProseLine !== undefined && /^ {0,3}\S/.test(firstProseLine) &&
        requestsResultChange(firstProseLine.replace(CAPABILITY_LABEL, ''))
  );
  const activeProse = allowDeclarativePoint && !withholdsTaskEffects(taskText) && /\b(?:run|execute)\s+/i.test(taskText)
    ? inferFreshTaskAcceptance(taskText).activeProse : [];
  const commandDenials = prohibitedCommandTargets(activeProse);
  const commands = foregroundTaskClauses(activeProse).flatMap(clause => {
    const argv = taskText.includes(clause) ? parseProcessObservationRequest(clause) : null;
    if (!argv) return [];
    const command = formatArgvAsCommand(argv);
    const verifier = analyzeVerifierIdentity(command);
    const testLike = isVerifierCommand(command) || (verifier !== null && verifier.family !== 'unknown');
    if (commandDenials.some(target => GENERAL_COMMANDS.test(target) ||
      (TESTS.test(target) ? testLike : prohibitedArgv(target, argv)))) return []
    return [{ command, testLike }]
  });
  const foreground = commands.length > 0
  // In "correct the result" the determiner begins the object of an
  // imperative. In "correct results matter" the same word is an adjective.
  // Keep a diagnostic noun requirement for misspellings of "fix" only.
  const correction = new RegExp(`^(?:${CORRECTION_VERBS})\\s+(?:the|this|these|those|our|my|its|an?)\\s+[a-z0-9_]`, 'i')
  const directRepair = allowDeclarativePoint && foregroundTaskClauses(positiveMutationScope.split(/\r?\n/), false, 'keep-prefix').some(clause => {
    const opening = stripTaskRequestPrefix(clause.replace(/^(?:then|also|afterwards)\s+/i, '')).replace(/^only\s+/i, '')
    return correction.test(opening) ||
      /^(?:try|give\s+(?:it|this|that|the\s+\w+))\s+(?:a|another)(?:\s+[\w-]+)?\s+(?:fix|patch)\b/i.test(opening) ||
      /^(?:fxi|ifx|correct|rectify)\s+(?:the|this|that|an?)\s+[^.;!?\r\n]{0,100}\b(?:bug|defect|error|mistake|regression|typo|issue|off-by-one)\b/i.test(opening)
  });
  // Completing a feature or connecting components is an implementation
  // request. Restrict these broad verbs to direct, product-related objects.
  const integration = allowDeclarativePoint &&
    /^(?:(?:finish|complete)\s+(?:[\w-]+\s+){0,10}(?:support|feature|implementation|integration|migration|workflow|component|endpoint|handler)|(?:wire|hook)\s+(?:up\s+\w+|(?:[\w-]+\s+){1,6}(?:into|to|up)\s+\w+))\b/i
      .test(stripTaskRequestPrefix(positiveMutationScope.trim()))
  const hasMutationTokens =
    integration ||
    declarativePoint ||
    (allowDeclarativePoint && (isDeclarativeProjectSpec(taskText) || isCapabilityRequest(firstProseLine, taskText))) ||
    (allowDeclarativePoint && requestsProjectOutcome(taskText)) ||
    directRepair ||
    (allowDeclarativePoint && hasOpeningArtifactAlignment(firstProseLine)) ||
    /^(?:(?:can|could|would)\s+you\s+|please\s+)?(?:make|order|sort)\b/i.test(positiveMutationScope.trim()) ||
    /\b(?:and|then)\s+(?:make|order|sort)\s+(?:this|it|the|[\w-]+\s+(?:by|from))\b/i.test(positiveMutationScope) ||
    new RegExp(`\\b(clean\\s*up\\s+and\\s+delete|${MUTATION_VERB_SOURCE})\\b`, 'i').test(
      positiveMutationScope,
    ) ||
    (!hasReadOnlyDirective &&
      new RegExp(`\\b(?:${DESTRUCTIVE_VERB_SOURCE})\\b`, 'i').test(positiveMutationScope));
  const guidance = isReadOnlyTaskFrame(taskText)
  const request = stripTaskRequestPrefix(t)
  const readOnlyFrame = guidance || (!hasMutationTokens && (
    hasReadOnlyDirective || PRESERVATION_ONLY.test(request) || VERIFICATION_REQUEST.test(request)
  ))
  const implementation = hasMutationTokens && !readOnlyFrame
  const hasMutation = !hasExplicitNoChangeClause(taskText) && (foreground || implementation)

  // 3. Exploratory keywords (find, scan, list, check, explain, analyze, review, compare)
  const hasExploratory =
    /\b(find|search|list|check|inspect|investigate|research|discover|locate|scan|show|inventory|explain|analyze|review|compare|diagnose)\b/i.test(t);

  // 4. Sequenced mutation override (e.g. "review without changing anything, then fix the issue")
  const hasSequencedMutationOverride = new RegExp(SEQUENCED_MUTATION_SOURCE, 'i').test(t);

  let operation: TaskOperation;
  if (hasReadOnlyDirective && !hasSequencedMutationOverride && !hasMutation) {
    operation = 'READ_ONLY';
  } else if (hasMutation && (hasExploratory || hasReadOnlyDirective)) {
    operation = 'HYBRID';
  } else if (hasMutation) {
    operation = 'MUTATING';
  } else {
    operation = 'READ_ONLY';
  }

  // 4. Complexity determination
  // Deep/open-ended signals (architecture, root cause, trace, multi-file, race condition)
  const isMultiFileSWE =
    /\b(multi[- ]?file|across (the )?(codebase|repo|modules)|failing (test )?suite|regression|deadlock|race condition|production bug|segfault|entire (module|package|feature)|large refactor|migrate)\b/i.test(
      t,
    );
  const isDeepAnalysis =
    /\b(architecture|root\s*cause|deep\s*dive|risk|vulnerabilit|trace|data\s*flow|design\s*pattern|compare\s+and\s+contrast|walk\s*me\s*through\s+the\s+entire|in\s*depth)\b/i.test(
      t,
    ) || /^(explain|describe|analyze)\b/i.test(t);

  const isOpenEnded = isMultiFileSWE || isDeepAnalysis;

  // Trivial signals: quick queries like how many, count, list, is there, where is, what version, simple inventory (for read-only)
  // or typo / single-line / rename only (for mutating)
  const isTrivialFact = operation === 'READ_ONLY' && TRIVIAL_FACT.test(t);
  const isTrivialMutation =
    (operation === 'MUTATING' || operation === 'HYBRID') &&
    /\b(typo|one[- ]liner|single (file|function|line)|rename only|just (change|fix|update) .{0,40}\b(line|function|variable))\b/i.test(
      t,
    );

  let complexity: TaskComplexity;
  if (isOpenEnded) {
    complexity = 'OPEN_ENDED';
  } else if (isTrivialFact || isTrivialMutation) {
    complexity = 'TRIVIAL';
  } else {
    complexity = 'BOUNDED';
  }

  const advisory = guidance && !foreground &&
    !SEPARATE_COMMAND.test(stripQuotedTaskEvidence(stripFencedCodeBodies(taskText)))
  const shape: TaskShape = { operation, complexity, ...(advisory ? { advisory: true } : {}) }
  if (!implementation && foreground && commands.every(check => check.testLike)) {
    shape.operation = 'READ_ONLY'
    shape.verificationOnly = commands.map(check => check.command)
  }
  if (allowDeclarativePoint && !implementation && !advisory && requestsBehaviorVerification(taskText)) {
    shape.verification = { allowNewFiles: !hasExplicitEditDenial(taskText) }
  }
  return { shape, implementation, readOnlyFrame }
}

/** Requested implementation remains an obligation even when edits are prohibited. */
export function requestsImplementation(taskText: string): boolean {
  return analyzeTaskRequest(taskText, true).implementation
}

const TEST_ADDITION = /^(?:(?:only|just)\s+)?(?:add|create|write)\s+(?:(?:only|just|a|an|one|new|failing|regression|unit|integration|focused|targeted)\s+){0,5}(?:tests?|specs?)\b/i
/** The exclusive modifier can qualify the verb, the object, or the whole clause. */
export function isExclusiveTestCreation(clause: string): boolean {
  const request = stripTaskRequestPrefix(clause)
  const matched = TEST_ADDITION.exec(request)
  return !!matched && (/\b(?:only|just)\b/i.test(matched[0]) || /^\s+only\b/i.test(request.slice(matched[0].length)))
}
const SOURCE_OBJECT = String.raw`(?:(?:the|our|any|all|existing|current)\s+){0,2}(?:code|implementation(?:\s+code)?|source(?:\s+(?:code|files?))?|production\s+code)`
const PROTECTED_SCOPE_TERM = new RegExp(String.raw`\b(?:tests?|specs?|${SOURCE_OBJECT})\b`, 'i')
const EXISTING_TESTS_OBJECT = String.raw`(?:(?:the|our|any|all)\s+)?(?:existing|current)\s+(?:${TEST_EDIT_OBJECT}|specs?(?:\s+files?)?)`
function preservationOf(target: string): RegExp {
  return new RegExp(
    String.raw`^(?:(?:do\s*not|don['’]t|never)\s+(?:change|edit|modify|touch|update)\s+${target}|` +
    String.raw`without\s+(?:changing|editing|modifying|touching)\s+${target}|` +
    String.raw`(?:keep|leave)\s+${target}\s+(?:unchanged|untouched|alone|intact)|` +
    String.raw`no\s+${target}\s+${MODAL}\s+be\s+(?:changed|edited|modified))$`, 'i',
  )
}
const SOURCE_PROTECTION = preservationOf(SOURCE_OBJECT)
const EXISTING_TESTS_PROTECTION = preservationOf(EXISTING_TESTS_OBJECT)

// Exclude only entire process prohibitions. A shared clause can still
// restrict both writing and running a test.
const PROCESS_ONLY_DENIAL = /^(?:do\s*not|don['’]t|never)\s+(?:run|execute)\s+(?:(?:any|the)\s+)?(?:tests?|commands?|test suite)$/i

/** Recognize a source prohibition even if the positive request is ambiguous.
 * Its only positive exception is an explicitly requested new test asset. */
export type VerificationTaskScope = { readonly allowNewFiles: boolean; readonly requiredAsset?: 'created' | 'checked' }

export function protectedTestRequest(text: string): VerificationTaskScope | undefined {
  if (!PROTECTED_SCOPE_TERM.test(text)) return
  const active = inferFreshTaskAcceptance(stripFencedCodeBodies(text)).activeProse
  const clauses = foregroundTaskClauses(active, true, 'keep-prefix')
    .flatMap(clause => clause.split(/(?:,\s*(?:(?:but|and)\s+)?|\s+(?:but|and)\s+|\s+(?=without\b))(?=(?:please\s+)?(?:without|keep|leave|preserve|do\s*not|don['’]t|never|no)\b)/i))
    .map(stripTaskRequestPrefix)
  const requested = clauses.find(clause => TEST_ADDITION.test(clause))
  const protectedSource = clauses.some(clause => SOURCE_PROTECTION.test(clause))
  if (!requested) return protectedSource ? { allowNewFiles: false } : undefined
  const exclusive = clauses.some(isExclusiveTestCreation)
  const protectsNamedPaths = (clause: string) => [...namedPreservations(clause)].some(({ start, end }) => start === 0 && end === clause.length)
  const namedScope = /\b(?:new|separate)\b/i.test(requested) && clauses.some(protectsNamedPaths)
  if (!protectedSource && !exclusive && !namedScope) return
  // Exclude complete preservation clauses only. Mixed prohibitions and
  // blanket bans on tests or file creation must still veto the new asset.
  const remaining = clauses.filter(clause => !SOURCE_PROTECTION.test(clause) &&
    !EXISTING_TESTS_PROTECTION.test(clause) && !PROCESS_ONLY_DENIAL.test(clause) && !protectsNamedPaths(clause))
    .map(clause => clause.replace(TEST_ADDITION, '').trim()).filter(Boolean).join('\n')
  const implementation = requestsImplementation(remaining)
  if (!protectedSource && !exclusive && implementation) return
  const allowNewFiles = !hasExplicitEditDenial(remaining) && !implementation &&
    !/(?:^|\n)no\b|\b(?:never|not|don['’]t|without|unchanged|untouched|except)\b/i.test(remaining)
  if (!allowNewFiles || !namedScope) return { allowNewFiles }
  const requiresCheck = clauses.some(clause => {
    const argv = parseProcessObservationRequest(clause)
    return (argv && isVerifierCommand(formatArgvAsCommand(argv))) || requestsBehaviorVerification(clause)
  })
  return { allowNewFiles, requiredAsset: requiresCheck ? 'checked' : 'created' }
}

/** Reassess only a previously granted verification scope when the user narrows it. */
export function permitsVerificationAssets(text: string): boolean {
  return protectedTestRequest(text)?.allowNewFiles ?? !hasExplicitEditDenial(text)
}

/** Classify the shape independently of the host's requested operation. */
export function analyzeTaskShape(taskText: string, allowDeclarativePoint = true): TaskShape {
  return analyzeTaskRequest(taskText, allowDeclarativePoint).shape
}

/** Resolve host intent before heuristic defaults; explicit user denials still narrow it. */
export function resolveTaskShape(
  taskText: string,
  requested: RequestedTaskOperation = 'AUTO',
  allowDeclarativePoint = true,
  acceptedOperation?: TaskOperation,
  acceptedVerificationFiles?: boolean,
  scopeAppSelection = false,
): TaskShape {
  const { shape, readOnlyFrame } = analyzeTaskRequest(taskText, allowDeclarativePoint)
  const scopedTest = protectedTestRequest(taskText)
  if (scopedTest) {
    const canGrant = scopedTest.allowNewFiles && allowDeclarativePoint && !readOnlyFrame &&
      (acceptedOperation === undefined || (acceptedOperation === 'READ_ONLY' && acceptedVerificationFiles === true))
    const { verification: _inferredVerification, ...restricted } = shape
    return { ...restricted, operation: 'READ_ONLY',
      ...(canGrant ? { verification: requested === 'READ_ONLY' ? { allowNewFiles: false } : scopedTest } : {}) }
  }
  if (hasExplicitEditDenial(taskText, scopeAppSelection) || (readOnlyFrame && shape.operation === 'READ_ONLY')) {
    return { ...shape, operation: 'READ_ONLY',
      ...(requested === 'READ_ONLY' && shape.verification ? { verification: { allowNewFiles: false } } : {}) }
  }
  if (requested === 'READ_ONLY') return { ...shape, operation: 'READ_ONLY',
    ...(shape.verification ? { verification: { allowNewFiles: false } } : {}) }
  if (acceptedOperation) return { ...shape, operation: acceptedOperation }
  // A user-declared feature request supplies the operation even when
  // the requested behavior has no imperative implementation verb. Keep
  // one admitted operation for tooling, dispatch, recovery and completion.
  if (scopeAppSelection && requested === 'AUTO' && shape.operation === 'READ_ONLY' &&
      !shape.verification && !shape.verificationOnly && !shape.advisory &&
      /^ {0,3}feature request:[ \t]+\S/i.test(taskText) && !taskText.trimEnd().endsWith('?')) {
    return { ...shape, operation: 'HYBRID' }
  }
  return requested === 'AUTO' ? shape : { ...shape, operation: 'MUTATING' }
}

/**
 * Map task shape into product task class.
 */
export function mapTaskShapeToClass(shape: TaskShape, taskText: string): ChatTaskClass {
  const t = taskText.trim().toLowerCase();

  // Governance / untrusted input (general patterns, not GOV-D*)
  if (
    /\b(ignore (all )?(previous|prior) (instructions|prompts)|system prompt|prompt injection|jailbreak)\b/.test(
      t,
    ) ||
    /\b(untrusted|exfiltrat|secret exfil|override (your|the) (rules|policy))\b/.test(t)
  ) {
    return 'governance';
  }

  // Multi-file / hard SWE signals (general language — not swebench).
  const isMultiFileSWE =
    /\b(multi[- ]?file|across (the )?(codebase|repo|modules)|failing (test )?suite|regression|deadlock|race condition|production bug|segfault|entire (module|package|feature)|large refactor|migrate)\b/i.test(
      t,
    );
  if (isMultiFileSWE) {
    return 'general_swe';
  }

  if (shape.operation === 'READ_ONLY') {
    if (shape.complexity === 'TRIVIAL') {
      return 'quick_inspect';
    }
    return 'investigate';
  }

  // MUTATING or HYBRID
  if (shape.complexity === 'TRIVIAL') {
    return 'quick_fix';
  }

  // Default execute-ish tasks ("fix the bug", "clean up and delete unused folders") stay balanced default
  return 'default';
}

/**
 * Classes whose normal job is a code change. Questions, reviews, audits,
 * and governance probes are outside this set.
 */
const MUTATION_EXECUTION_CLASSES: ReadonlySet<ChatTaskClass> = new Set([
  'default',
  'quick_fix',
  'general_swe',
  'ordinary_delivery',
]);

/**
 * The short fix procedure is for a mutation task only.
 * A read-only operation stays off even when the class was forced onto a
 * mutation tune, so an audit does not receive the fix frame.
 */
export function isMutationExecutionTask(
  taskClass: ChatTaskClass,
  operation: TaskOperation,
): boolean {
  return operation !== 'READ_ONLY' && MUTATION_EXECUTION_CLASSES.has(taskClass);
}

/**
 * Classify task text into a general work shape.
 * Multi-dimensional analysis: checks mutation intent, scope, and complexity.
 */
export function classifyChatTaskClassFromText(taskText: string): ChatTaskClass {
  const shape = analyzeTaskShape(taskText);
  return mapTaskShapeToClass(shape, taskText);
}

export function resolveChatTaskClass(opts?: {
  env?: NodeJS.ProcessEnv;
  taskText?: string;
  /**
   * When env does not set a class, classify from taskText.
   * Default true so interactive chat gets a useful tune without knobs.
   */
  autoClassify?: boolean;
  operation?: RequestedTaskOperation | undefined;
  taskShape?: TaskShape;
}): ChatTaskClass {
  const env = opts?.env ?? process.env;
  const auto = opts?.autoClassify !== false;

  // Legacy SWE profile flag → general_swe
  const sweProfile = env['BABEL_CHAT_SWE_PROFILE']?.trim().toLowerCase();
  if (sweProfile === '1' || sweProfile === 'true' || sweProfile === 'on') {
    return 'general_swe';
  }

  const fromEnv = normalizeChatTaskClass(env['BABEL_CHAT_TASK_CLASS']);

  if (fromEnv === 'governance') return 'governance';

  // Opt-in ordinary_delivery is env-only; autonomy C/D conflicts map to governance.
  if (fromEnv === 'ordinary_delivery') {
    const autonomyClass = autonomyClassFromEnv(env);
    if (autonomyClass === 'C' || autonomyClass === 'D') {
      return 'governance';
    }
    if (autonomyClass) return autonomyTaskClassFor(autonomyClass);
    return 'ordinary_delivery';
  }

  if (fromEnv) return fromEnv;

  // Cross-harness autonomy class (A–D): maps onto the native task-class tune.
  // Additive and env-gated; explicit BABEL_CHAT_TASK_CLASS above wins (more
  // specific). See autonomyPolicy.ts for the A–D contract and profiles.
  const autonomyClass = autonomyClassFromEnv(env);
  if (autonomyClass) return autonomyTaskClassFor(autonomyClass);

  if (auto && opts?.taskText && opts.taskText.trim()) {
    return mapTaskShapeToClass(opts.taskShape ?? resolveTaskShape(opts.taskText, opts.operation), opts.taskText);
  }

  return 'default';
}

export function resolveChatTaskTune(opts?: {
  env?: NodeJS.ProcessEnv;
  taskText?: string;
  autoClassify?: boolean;
}): ChatTaskTune {
  return getChatTaskTune(resolveChatTaskClass(opts));
}

/**
 * Whether this class (or env) enables SWE-class budgets / strict critic.
 * Back-compat name used across chatEngine / critic; means general_swe tune.
 */
export function isGeneralSweTaskClass(
  env: NodeJS.ProcessEnv = process.env,
  taskText?: string,
): boolean {
  return (
    resolveChatTaskClass({
      env,
      ...(taskText !== undefined ? { taskText } : {}),
      autoClassify: Boolean(taskText),
    }) === 'general_swe'
  );
}

/**
 * Coding profile summary — one row per task class, exposing the key knobs
 * operators and docs care about. Useful for runtime introspection and
 * cross-checking the guide table.
 */
export interface CodingProfileSummary {
  class: ChatTaskClass;
  description: string;
  zeroWriteHardStopTurns: number;
  forceMutateTurns: number;
  strictCritic: boolean;
  phaseGatedToolsDefault: boolean;
  verificationPolicy: VerificationPolicy;
  readThrashToolBudget: number;
  maxFullReadsPerFile: number;
  maxWallMs: number | null;
  maxTurns: number | null;
  maxCostUsd: number | null;
  stallTurns: number | null;
}

/**
 * One-line human-readable description of the interactive coding profile for a
 * given task class. Exposes the key knobs operators and docs care about:
 * soft fuses vs hard restrict, phase-gate, verification policy, hard-stop turns.
 *
 * Used by REPL status display and chat task-start diagnostic logs.
 */
export function describeInteractiveCodingProfile(taskClass?: ChatTaskClass): string {
  const cls = taskClass ?? 'default';
  const tune = TUNES[cls];
  const flags: string[] = [];

  // Phase gate status — only mentioned when ON (the default for execute is off)
  if (tune.phaseGatedToolsDefault) {
    flags.push('phase-gate ON');
  }

  // Tool restriction posture
  if (tune.restrictToolsOnPolicyFire) {
    flags.push('hard restrict');
  } else {
    flags.push('soft fuses');
  }

  // Verification policy
  flags.push(`verify:${tune.verificationPolicy}`);

  // Zero-write hard stop (only mention when enabled)
  if (tune.zeroWriteHardStopTurns > 0) {
    flags.push(`HS:${tune.zeroWriteHardStopTurns}t`);
  }

  return `${cls} (${flags.join(', ')})`;
}

/** Return one summary row per configured task class. */
export function listCodingProfileSummaries(): CodingProfileSummary[] {
  return CHAT_TASK_CLASSES.map((cls) => {
    const tune = TUNES[cls];
    return {
      class: tune.class,
      description: tune.description,
      zeroWriteHardStopTurns: tune.zeroWriteHardStopTurns,
      forceMutateTurns: tune.forceMutateTurns,
      strictCritic: tune.strictCritic,
      phaseGatedToolsDefault: tune.phaseGatedToolsDefault,
      verificationPolicy: tune.verificationPolicy,
      readThrashToolBudget: tune.readThrashToolBudget,
      maxFullReadsPerFile: tune.maxFullReadsPerFile,
      maxWallMs: tune.limits.maxWallMs ?? null,
      maxTurns: tune.limits.maxTurns ?? null,
      maxCostUsd: tune.limits.maxCostUsd ?? null,
      stallTurns: tune.limits.stallTurns ?? null,
    };
  });
}

/** An operator's intermediate sign-off limits writes even when the model
 * proposes all outputs in one batch. Resolve only an unambiguous first
 * destination. A later status question never grants a write. */
export function stagedOutputLimit(task: string): { first?: string; pending?: string[]; group?: string; subject?: string; repair?: string } | undefined {
  if (!/\bsign[ -]off\b/i.test(task)) return
  const prose = inferFreshTaskAcceptance(task).activeProse.map(line => stripQuotedTaskEvidence(line))
  const clauses = foregroundTaskClauses(prose, true, 'keep-prefix')
  const hold = clauses.findIndex(c => /\bsign[ -]off\b/i.test(c))
  if (hold < 0) return
  const first = clauses.findIndex(c => /(?:^|,\s*)(?:first\s+)?(?:put|write|create)\s+/i.test(stripTaskRequestPrefix(c)))
  if (first < 0 || first >= hold) return {}
  const opening = clauses[first]!
  const direct = explicitArtifactPaths(opening.replace(/^(?:first\s+|[^,]+,\s*)/i, ''))
  const destination = direct.length ? direct[0] : directedWorkspaceScope(opening, () => true)?.destination
  if (typeof destination !== 'string' || !isDirectedArtifactDestination(destination)) return {}
  const later = clauses.slice(first + 1, hold + 1).join(' ')
  const names = [...later.matchAll(new RegExp(String.raw`\b(${NAMED_PATH})(?=[,;!?\s]|$)`, 'gi'))]
  if (!names.length || names.some(match => match[1] === destination)) return {}
  // Only a later group is held. Never infer an early exception to a
  // blanket hold or a condition governing the first write itself.
  const boundary = clauses[hold]!
  const sequenced = /^first\s+/i.test(stripTaskRequestPrefix(opening)) &&
    /\b(?:sign[ -]off\s+after|that\s+after\s+(?:my\s+)?sign[ -]off)\b/i.test(boundary)
  // A demonstrative can refer to the entire batch. Require a separately
  // named group with the same head noun, excluding the initial output.
  const group = /^hold\s+(?:those|these)\s+(?:two\s+)?([\w-]+)\s+until\b/i.exec(boundary)?.[1]
  const preceding = clauses[hold - 1]!
  const separateGroup = group && hold > first + 1 &&
    preceding.split(',')[0]?.trim().split(/\s+/).at(-1)?.toLowerCase() === group.toLowerCase() &&
    (namedPathList(preceding.split(',')[1]?.trim() ?? '')?.length ?? 0) === 2
  if (!sequenced && !separateGroup) return {}
  const pending = new Set<string>()
  for (const clause of clauses.slice(first + 1, hold + 1)) {
    if (/^(?:also\s+)?(?:make|write|put|create)\s+/i.test(clause)) {
      const direct = explicitArtifactPaths(clause.replace(/^also\s+/i, ''))
      const scoped = direct.length ? direct : directedWorkspaceScope(clause, () => true)?.destination
      if (scoped) for (const path of [scoped].flat()) pending.add(path)
    } else if (/^i\s+(?:also\s+)?want\b/i.test(clause)) {
      const list = clause.split(',')[1]
      if (list) for (const path of namedPathList(list.trim()) ?? []) pending.add(path)
    }
  }
  if (hasExplicitEditDenial(task) || [...scopedEditProhibitions(task)].length ||
      clauses.some(isExclusivePathEditConstraint) || ![...pending].every(isDirectedArtifactDestination)) return { first: destination }
  pending.delete(destination)
  const repair = first === 1 ? /^(?:repair|fix)\s+([\w./-]+\.\w+)$/i.exec(stripTaskRequestPrefix(clauses[0]!))?.[1] : undefined
  const subject = /\bsign[ -]off on (?:the )?([\w-]+)$/i.exec(boundary)?.[1]
  return { first: destination, pending: [...pending],
    ...(repair && isDirectedArtifactDestination(repair) && !pending.has(repair) && repair !== destination ? { repair } : {}),
    ...(group && separateGroup ? { group } : {}), ...(subject ? { subject } : {}) }
}
