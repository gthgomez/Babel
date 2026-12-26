import { classifyVerifierScope, sameVerifierArgv, satisfiesVerifierRequirement, uniqueVerifierCommands } from '../services/verifierIdentity.js'
import { mandatoryVerifierProse, requestsProjectTests } from '../config/verifierIntent.js';
import { discoverProjectTestCommands } from '../agent/projectTestDiscovery.js';
import { isLocalVerificationCommand } from '../agent/verificationTask.js';
import { chatProcessRestrictions, foregroundRestrictionProse, prohibitsForegroundCommand } from '../agent/chatForegroundCommitment.js';
import { stripVerifierWorkspaceQualifier, unwrapVerifierCommandAtom } from '../utils/processObservationRequest.js';
import { parseSingleProcessArgv } from '../utils/commandArgv.js';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { ActionStep, SwePlan } from '../schemas/agentContracts.js';
import { isVerifierCommand } from '../services/terminalStatus.js';
import { shouldUseDockerSandbox } from '../config/benchmarkContainer.js';

/** Split prose/list separators only outside literal command arguments. */
function splitCommandText(raw: string, prose: boolean): string[] {
  const parts: string[] = [];
  let start = 0; let quote = ''; let escaped = false;
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index]!;
    if (escaped) { escaped = false; continue; }
    if (char === '\\' && quote !== "'") { escaped = true; continue; }
    if (quote) { if (char === quote) quote = ''; continue; }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    const compound = !prose && raw.slice(index, index + 2) === '&&';
    const sentence = prose && /[.!?]/.test(char) && (index + 1 === raw.length || /\s/.test(raw[index + 1]!));
    if (char === '\n' || char === ';' || compound || sentence) {
      parts.push(raw.slice(start, index));
      if (compound) index++;
      start = index + 1;
    }
  }
  parts.push(raw.slice(start));
  return parts;
}

/** Keep offsets while making quoted atoms opaque to prose delimiter matching. */
function maskQuotedCommandAtoms(raw: string): string {
  let quote = ''; let escaped = false; let masked = '';
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index]!;
    if (escaped) { masked += 'X'; escaped = false; continue; }
    if (quote) {
      masked += 'X';
      if (char === quote) quote = '';
      else if (char === '\\' && quote !== "'") escaped = true;
    } else if (char === '"' || char === "'" || char === '`') { quote = char; masked += 'X'; }
    else masked += char;
  }
  return masked;
}

function splitCommandList(raw: string): string[] {
  return splitCommandText(raw, false).map(cleanCommand).filter(Boolean);
}

function trimTrailingTaskLabels(raw: string): string {
  return raw.replace(
    /\s+\b(?:Expected outcome|Allowed files?|Allowed director(?:y|ies)|Forbidden files?|Risk rating|Task id)\s*:.*$/i,
    '',
  );
}

function cleanCommand(raw: string): string {
  const operand = raw.replace(/[.。]\s*$/, '').trim();
  return unwrapVerifierCommandAtom(stripVerifierWorkspaceQualifier(operand, true));
}

/** Requirements/acceptance bullets name session-bound harness commands beyond global verifier prefixes. */
function pushAcceptanceRequirementLine(line: string, acceptanceCommands: string[]): void {
  const directNodeTest = line.match(
    /^\s*(?:[-*]\s*)?(node(?:\.exe)?\s+--test(?:(?!\s+(?:must|should|has\s+to|before|after)\b)\s+(?:"[^"]*"|'[^']*'|[^\s;])+)*)(?=\s+(?:must|should|has\s+to|before|after)\b|[.!?]?\s*$)/i,
  );
  if (directNodeTest?.[1]) {
    acceptanceCommands.push(cleanCommand(directNodeTest[1]));
    return;
  }
  const backtickMustPass = line.match(
    /^\s*(?:[-*]\s*)?(`[^`]+`)\s+(?:must|should|has\s+to)\s+(?:pass|succeed)/i,
  );
  if (backtickMustPass?.[1]) {
    acceptanceCommands.push(cleanCommand(backtickMustPass[1]));
    return;
  }
  const inlineMustPass = line.match(
    /^\s*(?:[-*]\s*)?(?!`)(.+?)\s+(?:must|should|has\s+to)\s+(?:pass|succeed)/i,
  );
  if (inlineMustPass?.[1]) acceptanceCommands.push(cleanCommand(inlineMustPass[1]));
}

function isAcceptanceSectionBoundCommand(command: string): boolean {
  if (isVerifierCommand(command)) return true;
  const trimmed = command.trim();
  if (!trimmed || /[;|&]/.test(trimmed)) return false;
  if (/^node(?:\.exe)?\s+(?:-e|--eval)\b/i.test(trimmed)) return false;
  if (/^node(?:\.exe)?\s+(?:["']?)(?:\.\/)?[\w./\\-]+\.(?:mjs|cjs|js)\b/i.test(trimmed)) return true;
  if (/^npm\s+run\s+[\w:./-]+/i.test(trimmed)) return true;
  return false;
}

/** Test scripts may be explicitly required without making every npm script a project verifier. */
export function isDeclaredVerifierCommand(command: string): boolean {
  return isVerifierCommand(command) || /^npm\s+run\s+test:[\w:./-]+(?:\s+[^;|&\n]+)?$/.test(command.trim())
}

/** Extract mandatory verification obligations without rewriting their argv. */
export function extractRequiredVerifierCommandsFromTask(task: string): string[] {
  task = mandatoryVerifierProse(task);
  const acceptanceCommands: string[] = [];
  const proseCommands: string[] = [];
  let inAcceptanceSection = false;
  let activeFence: { marker: '`' | '~'; length: number } | null = null;
  for (const rawLine of task.split(/\r?\n/)) {
    const fence = /^\s*(`{3,}|~{3,})/.exec(rawLine)?.[1];
    if (activeFence) {
      if (fence && fence[0] === activeFence.marker && fence.length >= activeFence.length) activeFence = null;
      continue;
    }
    if (fence) {
      activeFence = { marker: fence[0] as '`' | '~', length: fence.length };
      continue;
    }
    let line = rawLine;
    // A colon inside an argv token (e.g. test:unit) is never a section delimiter.
    const heading = rawLine.match(/^\s*(?:#{1,6}\s+)?([A-Za-z][\w -]*?)\s*:(?:\s+|$)(.*)$/)
      ?? rawLine.match(/^\s*#{1,6}\s+(.+)$/)
    if (heading) {
      inAcceptanceSection = /^(?:requirements?|acceptance(?: criteria)?)$/i.test(heading[1]!.trim());
      line = heading[2] ?? '';
    }
    // An explicit Node test command may be written as a requirement rather
    // than "Run ... before completing". Preserve the command as a verifier
    // obligation so its exact test inputs can be frozen at session admission.
    if (inAcceptanceSection) {
      const requirementLine = heading ? line : rawLine;
      if (requirementLine.trim()) pushAcceptanceRequirementLine(requirementLine, acceptanceCommands);
    }

    const match = rawLine.match(/\bVerifier commands?\s*:\s*(.+)$/i);
    if (match?.[1]) {
      proseCommands.push(...splitCommandList(trimTrailingTaskLabels(match[1])));
    }
  }
  for (const clause of splitCommandText(task, true)) {
    const masked = maskQuotedCommandAtoms(clause);
    const runBeforePattern = /\bRun\s+(.+?)\s+before\s+(?:completing|finishing|concluding|reporting|done|you\s+finish)\b/gi;
    for (const match of masked.matchAll(runBeforePattern)) {
      const offset = match.index! + /^Run\s+/i.exec(match[0])![0].length;
      if (match[1]) proseCommands.push(cleanCommand(clause.slice(offset, offset + match[1].length)));
    }
    const standaloneQuotedRun = /^\s*(?:[-*+]\s+|\d+[.)]\s+)?(?:Please\s+)?(?:Run|Execute)\s+(X+)(?=\s*(?:[.!?;]|$))/i;
    const standaloneMatch = standaloneQuotedRun.exec(masked);
    if (standaloneMatch) {
      const offset = standaloneMatch.index + /^\s*(?:[-*+]\s+|\d+[.)]\s+)?(?:Please\s+)?(?:Run|Execute)\s+/i.exec(standaloneMatch[0])![0].length;
      const length = standaloneMatch[1]?.length ?? 0;
      if (length > 0) proseCommands.push(cleanCommand(clause.slice(offset, offset + length)));
    }
    const optionalAfter = (index: number, length: number) =>
      /^\s+(?:if|when)\s+(?:possible|available|feasible)\b/i.test(clause.slice(index + length));
    const runToVerifyPattern = /\b(?:Run|Execute)\s+(.+?)\s+to\s+(?:verify|check|confirm|validate)\b/gi;
    for (const match of masked.matchAll(runToVerifyPattern)) {
      if (optionalAfter(match.index!, match[0].length)) continue;
      const offset = match.index! + /^(?:Run|Execute)\s+/i.exec(match[0])![0].length;
      if (match[1]) proseCommands.push(cleanCommand(clause.slice(offset, offset + match[1].length)));
    }
    const verifyByRunningPattern = /\b(?:Verify|Check|Validate|Confirm)\s+by\s+(?:running|executing)\s+(.+?)(?=[.!?;]|$)/gi;
    for (const match of masked.matchAll(verifyByRunningPattern)) {
      const offset = match.index! + /^(?:Verify|Check|Validate|Confirm)\s+by\s+(?:running|executing)\s+/i.exec(match[0])![0].length;
      if (match[1]) proseCommands.push(cleanCommand(clause.slice(offset, offset + match[1].length)));
    }
    const runAndSurePattern = /\b(?:Run|Execute)\s+(.+?)\s+(?:and\s+)?(?:make\s+sure|ensure)\s+(?:it|they|(?:the\s+)?(?:tests?|suite|check|checks|everything))\s+(?:pass(?:es)?|succeed)\b/gi;
    for (const match of masked.matchAll(runAndSurePattern)) {
      if (optionalAfter(match.index!, match[0].length)) continue;
      const offset = match.index! + /^(?:Run|Execute)\s+/i.exec(match[0])![0].length;
      if (match[1]) proseCommands.push(cleanCommand(clause.slice(offset, offset + match[1].length)));
    }
    // Ordinary inline check wording ("ensure `npm test` passes", "make sure
    // `node --test ...` passes") is an explicit demand for that exact command.
    const ensurePassPattern = /\b(?:ensure|make\s+sure)\s+(?:that\s+)?X+\s+(?:must\s+|shall\s+)?pass(?:es)?\b/gi;
    for (const match of masked.matchAll(ensurePassPattern)) {
      const verb = /\b(?:ensure|make\s+sure)\s+(?:that\s+)?/i.exec(match[0])![0].length
      const rawCommand = clause.slice(match.index! + verb, match.index! + match[0].length)
        .replace(/\s+(?:must\s+|shall\s+)?pass(?:es)?\b.*$/i, '')
      if (rawCommand.trim()) proseCommands.push(cleanCommand(rawCommand))
    }
    const verifierIsPattern = /\bverifier\s+(?:is|:)\s*(.+)/gi;
    for (const match of masked.matchAll(verifierIsPattern)) {
      const offset = match.index! + /^verifier\s+(?:is|:)\s*/i.exec(match[0])![0].length;
      if (match[1]) proseCommands.push(cleanCommand(clause.slice(offset, offset + match[1].length)));
    }
  }
  const parseable = (command: string): boolean => {
    if (parseSingleProcessArgv(command) === null) return false
    return !/(?:^|[\s\\/])\.\.(?:[\\/]|$)/.test(command)
  }
  return uniqueVerifierCommands([
    ...acceptanceCommands.filter((command) => isAcceptanceSectionBoundCommand(command) && parseable(command)),
    ...proseCommands.filter(isDeclaredVerifierCommand).filter(parseable),
  ]);
}

function looksLikeTestCommand(command: string): boolean {
  return /\b(npm\s+test|node\s+--test|pnpm\s+test|yarn\s+test|pytest|jest|vitest|cargo\s+test|go\s+test)\b/i.test(
    command,
  );
}

function discoverDefaultVerifierCommands(projectRoot: string): string[] {
  const packagePath = join(projectRoot, 'package.json');
  if (!existsSync(packagePath)) {
    return [];
  }
  try {
    const parsed = JSON.parse(readFileSync(packagePath, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const scripts = parsed.scripts ?? {};
    const commands: string[] = [];
    if (typeof scripts['test'] === 'string' && scripts['test'].trim().length > 0) {
      commands.push('npm test');
    }
    if (typeof scripts['typecheck'] === 'string' && scripts['typecheck'].trim().length > 0) {
      commands.push('npm run typecheck');
    }
    return commands;
  } catch {
    return [];
  }
}

export interface ProjectSuiteRequest {
  /** Null when the operator requests a suite but the workspace has no recognized full runner. */
  command: string | null;
}

export function resolveProjectSuiteRequest(task: string, projectRoot: string): ProjectSuiteRequest | null {
  if (!requestsProjectTests(mandatoryVerifierProse(task, 'intent'))) return null;

  const prose = foregroundRestrictionProse(task);
  const restrictions = chatProcessRestrictions(prose);
  const suite = discoverProjectTestCommands(projectRoot).find(({ command, source }) =>
    (source === 'package.json scripts.test' || command === 'make test') &&
    isLocalVerificationCommand(command) && classifyVerifierScope(command) === 'full' &&
    !prohibitsForegroundCommand(prose, restrictions, command, projectRoot));
  if (!suite) return { command: null };
  const namedSuite = extractRequiredVerifierCommandsFromTask(task).find(command =>
    satisfiesVerifierRequirement(suite.command, command) && !prohibitsForegroundCommand(prose, restrictions, command, projectRoot));
  return { command: namedSuite ?? suite.command };
}

export function plannedVerificationCommandsFromPlan(plan: SwePlan | null | undefined): string[] {
  return (plan?.minimal_action_set ?? [])
    .filter((step) => {
      const tool = String(step.tool ?? '');
      const target = String(step.target ?? '');
      if (tool === 'test_run') {
        return true;
      }
      // Recognise both explicit verifier commands (test, check, verify, lint,
      // typecheck, build) AND synthesized content-read verification commands
      // (type <file> on Windows, cat <file> on Linux/Mac) injected by
      // synthesizeVerifierCommandsFromWriteTargets.
      return (
        tool === 'shell_exec' &&
        (/\b(test|check|verify|lint|typecheck|build)\b/i.test(target) ||
          /^(?:type|cat)\s+\S/i.test(target))
      );
    })
    .map((step) => String(step.target ?? ''));
}

export function hasPlannedProjectSuite(plan: SwePlan, command: string): boolean {
  const steps = plan.minimal_action_set;
  const lastWrite = steps.map(step => step.tool).lastIndexOf('file_write');
  return steps.slice(lastWrite + 1).some(step =>
    (step.tool === 'test_run' || step.tool === 'shell_exec') && sameVerifierArgv(step.target, command));
}

export function hasImplementationVerificationStrategy(plan: SwePlan | null | undefined): boolean {
  if (plannedVerificationCommandsFromPlan(plan).length > 0) {
    return true;
  }
  return (plan?.minimal_action_set ?? []).some((step) => {
    const text = `${step.description ?? ''} ${step.target ?? ''} ${step.verification ?? ''}`;
    return /\b(verif|test|check|lint|typecheck|build)/i.test(text);
  });
}

function buildVerificationStep(command: string, stepNumber: number, requestedSuite: boolean): ActionStep {
  const tool = looksLikeTestCommand(command) ? 'test_run' : 'shell_exec';
  return {
    step: stepNumber,
    description: `Auto-injected verification: ${command}`,
    tool,
    target: command,
    rationale: requestedSuite ? 'Run the requested project test suite on the completed changes.'
      : 'Verifier auto-injected from task text or package.json before file edits unlock.',
    reversible: true,
    verification: `Exit code 0 for ${command}`,
  };
}

// ─── Synthesized verification from file-write targets ──────────────────────────
//
// When a plan includes file_write steps but no verification commands can be
// discovered from the task text or package.json, we synthesize content-verification
// steps that read back the written files. This prevents the counter-agent critique
// from blocking trivial plans (e.g. "Create X.txt containing Y") that cheap-tier
// planner models often produce without verification.

const TEXT_FILE_EXTENSION_FOR_SYNTHESIS =
  /\.(?:c|cc|cpp|cs|css|csv|gd|go|h|hpp|html|java|js|jsx|json|kt|log|md|mjs|ps1|py|rb|rs|sh|sql|svg|ts|tsx|txt|xml|yaml|yml)$/i;

function synthContentReadCommand(target: string): string {
  // Use a cross-platform content-read command that the executor sandbox allows.
  // On Windows: `type file`; elsewhere: `cat file`.
  // No quotes — cmd.exe /c type resolves the filename relative to the working
  // directory, and quoting interferes with argument parsing through spawn.
  const cmd = process.platform === 'win32' && !shouldUseDockerSandbox() ? 'type' : 'cat';
  // Normalize backslashes to forward slashes to avoid triggering the shell
  // operator check in sandbox.ts (backslash is a path separator on Windows,
  // not a shell metacharacter).
  const normalizedTarget = target.replace(/\\/g, '/');
  return `${cmd} ${normalizedTarget}`;
}

function synthesizeVerifierCommandsFromWriteTargets(plan: SwePlan): string[] {
  return (plan.minimal_action_set ?? [])
    .filter((step) => String(step.tool ?? '') === 'file_write')
    .map((step) => String(step.target ?? '').trim())
    .filter((target) => target.length > 0 && TEXT_FILE_EXTENSION_FOR_SYNTHESIS.test(target))
    .map((target) => synthContentReadCommand(target));
}

function buildSynthesizedVerificationStep(command: string, stepNumber: number): ActionStep {
  return {
    step: stepNumber,
    description: `Verify file content: ${command}`,
    tool: 'shell_exec',
    target: command,
    rationale: 'Auto-injected file-content verification synthesized from plan write targets.',
    reversible: true,
    verification: 'Verify written file content is present and readable (exit code 0).',
  };
}

export function injectVerificationStepsIntoPlan(
  plan: SwePlan,
  task: string,
  projectRoot: string | null,
  projectSuite = projectRoot ? resolveProjectSuiteRequest(task, projectRoot) : null,
): { plan: SwePlan; injected: boolean; commands: string[] } {
  const suiteCommand = projectSuite?.command;
  if (plan.plan_type !== 'IMPLEMENTATION_PLAN' && !(suiteCommand && plan.plan_type === 'EVIDENCE_REQUEST')) {
    return { plan, injected: false, commands: [] };
  }
  const actionSet = [...plan.minimal_action_set];
  const lastWriteIndex = actionSet.map(step => step.tool).lastIndexOf('file_write');
  const explicitCommands = extractRequiredVerifierCommandsFromTask(task);
  let commands: string[];
  if (suiteCommand) {
    commands = uniqueVerifierCommands([...explicitCommands, suiteCommand])
      .filter(command => !hasPlannedProjectSuite(plan, command));
  } else {
    if (plannedVerificationCommandsFromPlan(plan).length > 0) return { plan, injected: false, commands: [] };
    commands = explicitCommands;
    if (commands.length === 0 && projectRoot) commands = discoverDefaultVerifierCommands(projectRoot);
    // Keep a structural check for small file-creation plans without a test runner.
    if (commands.length === 0) commands = synthesizeVerifierCommandsFromWriteTargets(plan);
  }
  if (projectRoot && commands.length) {
    const prose = foregroundRestrictionProse(task);
    const restrictions = chatProcessRestrictions(prose);
    commands = commands.filter(command => !prohibitsForegroundCommand(prose, restrictions, command, projectRoot));
  }
  if (commands.length === 0) {
    return { plan, injected: false, commands: [] };
  }

  const isSynthesized = commands.every((cmd) => /^(?:type|cat) /.test(cmd));
  const firstWriteIndex = actionSet.findIndex((step) => step.tool === 'file_write');

  // A requested suite must exercise the finished patch. Legacy default verifiers
  // still establish the baseline, and content reads follow the written files.
  const insertIndex = suiteCommand ? actionSet.length
    : isSynthesized && lastWriteIndex >= 0 ? lastWriteIndex + 1
      : !isSynthesized && firstWriteIndex >= 0 ? firstWriteIndex : actionSet.length;

  const verificationSteps = commands.map((command, index) =>
    isSynthesized
      ? buildSynthesizedVerificationStep(command, insertIndex + index + 1)
      : buildVerificationStep(command, insertIndex + index + 1, Boolean(suiteCommand)),
  );
  actionSet.splice(insertIndex, 0, ...verificationSteps);
  const renumbered = actionSet.map((step, index) => ({
    ...step,
    step: index + 1,
  }));

  return {
    plan: {
      ...plan,
      minimal_action_set: renumbered,
    },
    injected: true,
    commands,
  };
}
