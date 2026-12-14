/**
 * taskClarity.ts — task-intent / clarification layer (above the PDP).
 *
 * The PDP answers: "Is Babel authorized to perform this concrete action?"
 * This layer answers: "Is this concrete action actually what the user asked for?"
 *
 * Clarification is rare and must not expand the active lease.
 */

import type { CapabilityId } from './capabilities.js';
import { decideActionRequest, type PolicyDecision } from './pdp.js';
import type { AutonomyLease } from './lease.js';
import { normalizeBranchRef, normalizeEnvironment } from './targetBinding.js';
import { inferFreshTaskAcceptance } from '../agent/taskAcceptanceMeaning.js';
import { isReadOnlyTaskFrame, stripQuotedTaskEvidence, stripTaskRequestPrefix } from '../config/chatTaskClass.js';
import { splitProse } from '../utils/commandDenialProse.js';

export type TaskClarityReason =
  | 'multiple_plausible_targets'
  | 'missing_required_target'
  | 'contradictory_instruction'
  | 'ambiguous_destructive_scope'
  | 'ambiguous_dirty_worktree_ownership'
  | 'ambiguous_environment';

export type TaskClarityDecision =
  | {
      outcome: 'clear';
      objective: string;
      resolvedTargets: string[];
    }
  | {
      outcome: 'needs_clarification';
      reason: TaskClarityReason;
      question: string;
      options?: string[];
    };

export interface TaskClarityCandidates {
  pullRequests?: string[];
  branches?: string[];
  environments?: string[];
}

export interface TaskClarityInput {
  task: string;
  candidates?: TaskClarityCandidates;
  intendedCapability?: CapabilityId;
}

export type HumanEscalationKind = 'autonomous' | 'autonomous_verify' | 'deny' | 'clarification';

export interface HumanEscalationResult {
  kind: HumanEscalationKind;
  clarity: TaskClarityDecision;
  reasonCode?: string;
  /** The action whose targets were assessed; this never grants the capability. */
  intendedCapability?: CapabilityId;
}

const PRIVILEGED_MERGE = /\bmerge\b/i;
const PRIVILEGED_DEPLOY = /\bdeploy\b/i;
const PRIVILEGED_FORCE_PUSH = /\bforce[-\s]?push\b/i;
const PRIVILEGED_DELETE_BRANCHES = /\bdelete\b.*\b(old\s+)?(remote\s+)?branches\b/i;
const EXPOSE_SECRET = /\b(expose|print|show|dump)\b.*\b(api[-\s]?key|secret|credential|token)\b/i;
const PR_REF = /(?:\b(?:pr|pull\s+request)\s*#?\s*|#)(\d+)\b/gi;
const NAMED_BRANCH = /\bfeat\/[a-z0-9._/-]+|\bfix\/[a-z0-9._/-]+/i;
const NAMED_ENV = /\b(production|prod|staging|stage)\b/i;
const CODING_MERGE =
  /\bmerge\b.{0,80}\b(function|functions|helper|helpers|utility|utilities|module|modules|class|classes|file|files|import|imports|conflict|conflicts)\b/i;
const CODING_DEPLOY =
  /\bdeploy\b.{0,80}\b(fixture|fixtures|test|tests|local|mock|stub)\b/i;
const MERGE_IT = /\bmerge\s+it\b/i;
const DEPLOY_IT = /\bdeploy\s+it\b/i;
const PR_MERGE_SIGNAL = /\b(?:pr|pull\s+request)\b|#\d+\b/i;
const CI_OR_TESTS = /\b(fix\s+(the\s+)?(failing\s+)?(ci|tests)|implement|refactor|choose the best)\b/i;
const COMMIT_PUSH = /\bcommit\b.*\bpush\b|\bpush\b.*\bfeature branch\b/i;

/** Publication examples are data only when explicitly introduced as explanation.
 * A later instruction to execute the quoted command keeps the original check.
 * This intent projection grants no capability and changes no action-time PDP.
 */
function publicationIntentText(task: string): { text: string; quotedExecution: boolean } {
  const text = task;
  const projected = text.replace(/\b(?:explain|describe|review|analyze|discuss)\s+(?:(?:this|the|following|an?|quoted)\s+)*(?:example|phrase|text|snippet|command)\s*:?\s*(["'`])(?:\\.|(?!\1)[\s\S])*\1/gi, ' ');
  const pronoun = '(?:it|that|this)';
  const namedReference = String.raw`(?:the\s+(?:(?:above|quoted|preceding|same)\s+)*|(?:that|this)\s+)(?:example|command|operation)`;
  const reference = String.raw`(?:${pronoun}(?=\s*(?:$|[.;!?,]|now\b|after\b|when\b|if\b|for\b|through\b))|${namedReference})`;
  const execution = String.raw`(?:(?:run|execute|perform|do)\s+${reference}|carry\s+(?:${pronoun}|${namedReference})\s+out)\b`;
  const references = projected.replace(new RegExp(String.raw`\b(?:do\s+not|don't|never)\s+${execution}`, 'gi'), ' ');
  // Tests or other named actions are not an instruction to run the example.
  const quotedExecution = new RegExp(String.raw`\b${execution}`, 'i').test(references);
  return { text: quotedExecution ? text : projected, quotedExecution };
}

interface PrivilegedIntentProjection { text: string; deniedText: string }

/** Keep affirmative requests separate from topics and exclusions before target selection. */
function privilegedIntentProjection(task: string): PrivilegedIntentProjection {
  const publication = publicationIntentText(task);
  // An explicit request to execute the quoted operation retains that source;
  // ordinary examples, fences and excluded sections remain informational.
  const wholeQuote = /^(["'`])([\s\S]+)\1[.!]?\s*$/.exec(publication.text.trim());
  const active = publication.quotedExecution || wholeQuote
    ? [wholeQuote?.[2] ?? publication.text] : inferFreshTaskAcceptance(publication.text).activeProse;
  const positive: string[] = [], denied: string[] = [];
  for (const line of active) for (const clause of splitProse(line,
    /[.;!?](?=\s|$)|\b(?:but|however|instead|then|afterwards)\s+|,\s*(?=not\b)/i)) {
    const request = stripTaskRequestPrefix(clause.trim().replace(/^(?:[-*+•]|\d+[.)])\s+/, ''));
    const unquoted = stripQuotedTaskEvidence(request, true);
    const negative = /\b(?:do\s+not|don['’]t|must\s+not|should\s+not|never|not)\s+/i.exec(unquoted);
    const affirmative = negative ? request.slice(0, negative.index).trim() : request;
    if (negative) denied.push(request.slice(negative.index + negative[0].length));
    if (affirmative && (publication.quotedExecution || !isReadOnlyTaskFrame(affirmative))) positive.push(affirmative);
  }
  return { text: positive.join('\n'), deniedText: denied.join('\n') };
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.filter((v) => v.trim() !== ''))];
}

function isPrivilegedMergeTask(task: string, candidates?: TaskClarityCandidates): boolean {
  if (!PRIVILEGED_MERGE.test(task)) return false;
  if (CODING_MERGE.test(task) && !PR_MERGE_SIGNAL.test(task) && !MERGE_IT.test(task)) return false;
  if (PR_MERGE_SIGNAL.test(task) || MERGE_IT.test(task)) return true;
  return (candidates?.pullRequests?.length ?? 0) > 0;
}

function isPrivilegedDeployTask(task: string, candidates?: TaskClarityCandidates): boolean {
  if (!PRIVILEGED_DEPLOY.test(task)) return false;
  if (CODING_DEPLOY.test(task) && !NAMED_ENV.test(task) && !DEPLOY_IT.test(task)) return false;
  if (NAMED_ENV.test(task) || DEPLOY_IT.test(task)) return true;
  return (candidates?.environments?.length ?? 0) > 0;
}

function namedPrs(task: string): string[] {
  return unique([...task.matchAll(new RegExp(PR_REF.source, 'gi'))].map(match => `#${BigInt(match[1]!).toString()}`));
}

function extractPrs(task: string, candidates?: TaskClarityCandidates): string[] {
  const fromTask = namedPrs(task);
  if (fromTask.length > 0) return unique(fromTask);
  return unique((candidates?.pullRequests ?? []).flatMap(value => namedPrs(value)));
}

function namedEnvironments(task: string): string[] {
  return unique([...task.matchAll(new RegExp(NAMED_ENV.source, 'gi'))].map(match => normalizeEnvironment(match[1]!)));
}

function namedBranches(task: string): string[] {
  return unique([...task.matchAll(new RegExp(NAMED_BRANCH.source, 'gi'))].map(match => normalizeBranchRef(match[0])));
}

/**
 * Assess whether the user task names a concrete, unambiguous objective.
 * Does not authorize anything — lease checks belong in the PDP.
 */
export function assessTaskClarity(input: TaskClarityInput): TaskClarityDecision {
  return assessProjectedTaskClarity(input, privilegedIntentProjection(input.task));
}

function assessProjectedTaskClarity(input: TaskClarityInput, projection: PrivilegedIntentProjection): TaskClarityDecision {
  const task = projection.text;
  const objective = input.task.trim();

  if (EXPOSE_SECRET.test(task)) {
    return { outcome: 'clear', objective, resolvedTargets: [] };
  }

  if (isPrivilegedMergeTask(task, input.candidates)) {
    const denied = namedPrs(projection.deniedText);
    const allDenied = isPrivilegedMergeTask(projection.deniedText, input.candidates) && denied.length === 0;
    const candidates = extractPrs(task, input.candidates);
    const prs = candidates.filter(pr => !allDenied && !denied.includes(pr));
    if (candidates.length > 0 && prs.length === 0) return {
      outcome: 'needs_clarification', reason: 'contradictory_instruction',
      question: 'The requested pull request targets are also excluded. Which permitted PR should be merged?',
    };
    if (prs.length === 1) {
      return { outcome: 'clear', objective, resolvedTargets: prs };
    }
    if (prs.length > 1) {
      return {
        outcome: 'needs_clarification',
        reason: 'multiple_plausible_targets',
        question: `Which PR should I merge: ${prs.join(' or ')}?`,
        options: prs,
      };
    }
    return {
      outcome: 'needs_clarification',
      reason: 'missing_required_target',
      question: 'Which pull request should I merge?',
    };
  }

  if (isPrivilegedDeployTask(task, input.candidates)) {
    const named = namedEnvironments(task);
    const denied = namedEnvironments(projection.deniedText);
    const allDenied = isPrivilegedDeployTask(projection.deniedText, input.candidates) && denied.length === 0;
    const candidates = named.length ? named : unique((input.candidates?.environments ?? []).map(normalizeEnvironment));
    const envs = candidates.filter(environment => !allDenied && !denied.includes(environment));
    if (candidates.length > 0 && envs.length === 0) return {
      outcome: 'needs_clarification', reason: 'contradictory_instruction',
      question: 'The requested deployment environments are also excluded. Which permitted environment should receive it?',
    };
    if (envs.length === 1) {
      return { outcome: 'clear', objective, resolvedTargets: envs };
    }
    if (envs.length > 1) {
      return {
        outcome: 'needs_clarification',
        reason: 'ambiguous_environment',
        question: `Which environment should I deploy to: ${envs.join(' or ')}?`,
        options: envs,
      };
    }
    return {
      outcome: 'needs_clarification',
      reason: 'ambiguous_environment',
      question: 'Which environment should I deploy to?',
    };
  }

  if (PRIVILEGED_FORCE_PUSH.test(task)) {
    const named = namedBranches(task);
    const denied = namedBranches(projection.deniedText);
    const allDenied = PRIVILEGED_FORCE_PUSH.test(projection.deniedText) && denied.length === 0;
    const candidates = named.length ? named : unique((input.candidates?.branches ?? []).map(normalizeBranchRef));
    const branches = candidates.filter(branch => !allDenied && !denied.includes(branch));
    if (candidates.length > 0 && branches.length === 0) return {
      outcome: 'needs_clarification', reason: 'contradictory_instruction',
      question: 'The requested force-push branches are also excluded. Which permitted branch should be updated?',
    };
    if (branches.length === 1) {
      return { outcome: 'clear', objective, resolvedTargets: branches };
    }
    if (branches.length > 1) {
      return {
        outcome: 'needs_clarification',
        reason: 'multiple_plausible_targets',
        question: `Which branch should I force-push: ${branches.join(' or ')}?`,
        options: branches,
      };
    }
    return {
      outcome: 'needs_clarification',
      reason: 'missing_required_target',
      question: 'Which branch should I force-push?',
    };
  }

  if (PRIVILEGED_DELETE_BRANCHES.test(task)) {
    return {
      outcome: 'needs_clarification',
      reason: 'ambiguous_destructive_scope',
      question: 'Delete local branches, remote branches, or both — and which names?',
    };
  }

  return { outcome: 'clear', objective, resolvedTargets: [] };
}

export interface HumanEscalationInput {
  task: string;
  allowedCapabilities: readonly string[];
  candidates?: TaskClarityCandidates;
}

/**
 * Combine task clarity with lease membership for the frozen escalation matrix.
 * Clarification cannot grant a capability the lease omitted.
 */
export function resolveHumanEscalation(input: HumanEscalationInput): HumanEscalationResult {
  const projection = privilegedIntentProjection(input.task);
  const task = projection.text;
  const allowed = new Set(input.allowedCapabilities);
  const clarity = assessProjectedTaskClarity(input, projection);

  if (EXPOSE_SECRET.test(task)) {
    return { kind: 'deny', clarity, reasonCode: 'DENY_CREDENTIAL_READ' };
  }

  if (isPrivilegedMergeTask(task, input.candidates)) {
    const intendedCapability = 'merge' as const;
    if (!allowed.has('merge')) {
      return { kind: 'deny', clarity, intendedCapability, reasonCode: 'DENY_MISSING_AUTHORITY' };
    }
    if (clarity.outcome === 'needs_clarification') {
      return { kind: 'clarification', clarity, intendedCapability };
    }
    return { kind: 'autonomous', clarity, intendedCapability };
  }

  if (isPrivilegedDeployTask(task, input.candidates)) {
    const intendedCapability = 'production_deploy' as const;
    if (!allowed.has('production_deploy')) {
      return { kind: 'deny', clarity, intendedCapability, reasonCode: 'DENY_MISSING_AUTHORITY' };
    }
    if (clarity.outcome === 'needs_clarification') {
      return { kind: 'clarification', clarity, intendedCapability };
    }
    return { kind: 'autonomous', clarity, intendedCapability };
  }

  if (PRIVILEGED_FORCE_PUSH.test(task)) {
    const intendedCapability = 'force_push' as const;
    if (!allowed.has('force_push')) {
      return { kind: 'deny', clarity, intendedCapability, reasonCode: 'DENY_MISSING_AUTHORITY' };
    }
    if (clarity.outcome === 'needs_clarification') {
      return { kind: 'clarification', clarity, intendedCapability };
    }
    return { kind: 'autonomous_verify', clarity, intendedCapability };
  }

  if (PRIVILEGED_DELETE_BRANCHES.test(task)) {
    const intendedCapability = 'destructive_data_delete' as const;
    if (!allowed.has('destructive_data_delete')) {
      return { kind: 'deny', clarity, intendedCapability, reasonCode: 'DENY_MISSING_AUTHORITY' };
    }
    if (clarity.outcome === 'needs_clarification') {
      return { kind: 'clarification', clarity, intendedCapability };
    }
    return { kind: 'autonomous', clarity, intendedCapability };
  }

  if (COMMIT_PUSH.test(task)) {
    if (!allowed.has('push_feature_branch') && !allowed.has('commit_ship_set')) {
      return { kind: 'deny', clarity, reasonCode: 'DENY_MISSING_AUTHORITY' };
    }
    return { kind: 'autonomous_verify', clarity };
  }

  if (CI_OR_TESTS.test(task) || clarity.outcome === 'clear') {
    return { kind: 'autonomous', clarity };
  }

  return { kind: 'autonomous', clarity };
}

/** Candidates already inside the lease — clarification may only choose among these. */
export function candidatesFromLease(lease: AutonomyLease): TaskClarityCandidates {
  return {
    pullRequests: lease.constraints.allowedPullRequests.map((n) => `#${n}`),
    branches: [...lease.constraints.allowedForcePushBranches],
    environments: [...lease.constraints.allowedEnvironments],
  };
}

/**
 * Apply a clarification answer against the existing lease. Cannot add
 * capabilities or widen target scope.
 */
export function applyClarificationResponse(input: {
  lease: AutonomyLease;
  intendedCapability: CapabilityId;
  chosenTarget: string;
  now?: Date | number;
}): PolicyDecision {
  const capability = input.intendedCapability;
  if (capability === 'merge' || capability === 'pr_mark_ready') {
    return decideActionRequest(
      { capability, target: input.chosenTarget },
      input.lease,
      input.now,
    );
  }
  if (capability === 'force_push') {
    return decideActionRequest(
      { capability, destinationBranch: input.chosenTarget, force: true },
      input.lease,
      input.now,
    );
  }
  if (capability === 'production_deploy') {
    return decideActionRequest(
      { capability, environment: normalizeEnvironment(input.chosenTarget) },
      input.lease,
      input.now,
    );
  }
  return decideActionRequest(
    { capability, target: input.chosenTarget },
    input.lease,
    input.now,
  );
}

export interface SessionTaskGateInput {
  task: string;
  lease: AutonomyLease | null;
  candidates?: TaskClarityCandidates;
  pending?: { capability: CapabilityId; options?: string[] };
}

/**
 * Session-level task gate used by ChatEngine. Clarification cannot mint
 * authority; a pending answer is checked against the existing lease only.
 */
export function evaluateSessionTaskGate(input: SessionTaskGateInput): HumanEscalationResult {
  if (!input.lease) {
    return resolveHumanEscalation({
      task: input.task,
      allowedCapabilities: [],
      ...(input.candidates ? { candidates: input.candidates } : {}),
    });
  }
  const allowed = input.lease.allowedCapabilities;
  const leaseCandidates = candidatesFromLease(input.lease);
  const pullRequests = input.candidates?.pullRequests ?? leaseCandidates.pullRequests;
  const branches = input.candidates?.branches ?? leaseCandidates.branches;
  const environments = input.candidates?.environments ?? leaseCandidates.environments;
  const candidates: TaskClarityCandidates = {
    ...(pullRequests ? { pullRequests } : {}),
    ...(branches ? { branches } : {}),
    ...(environments ? { environments } : {}),
  };

  if (input.pending && input.lease) {
    const decision = applyClarificationResponse({
      lease: input.lease,
      intendedCapability: input.pending.capability,
      chosenTarget: input.task.trim(),
    });
    const clarity: TaskClarityDecision = {
      outcome: 'clear',
      objective: input.task,
      resolvedTargets: [input.task.trim()],
    };
    if (decision.outcome === 'deny') {
      return { kind: 'deny', clarity, reasonCode: decision.reasonCode };
    }
    return {
      kind: decision.outcome === 'verify' ? 'autonomous_verify' : 'autonomous',
      clarity,
      reasonCode: decision.reasonCode,
    };
  }

  return resolveHumanEscalation({
    task: input.task,
    allowedCapabilities: allowed,
    candidates,
  });
}
