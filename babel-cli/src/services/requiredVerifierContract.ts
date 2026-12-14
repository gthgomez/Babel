import { join } from 'node:path';
import { deepVerifierRejection, type DeepVerifierContext } from '../authority/deepVerifier.js'
import { isFinalRevisionMutation } from '../authority/finalRevision.js'
import { decodeCommand } from '../authority/commandDecoder.js';

import { extractRequiredVerifierCommandsFromTask, isDeclaredVerifierCommand } from '../pipeline/planVerifierInjection.js'
import type { ToolCallLog } from '../schemas/agentContracts.js';
import { isVerifierCommand, type TerminalStatus } from './terminalStatus.js';
import {
  sameVerifierArgv,
  uniqueVerifierCommands,
  satisfiesVerifierRequirement,
} from './verifierIdentity.js';

export type VerifierState =
  | 'planned'
  | 'running'
  | 'passed'
  | 'failed'
  | 'skipped_optional'
  | 'skipped_due_to_prior_required_failure'
  | 'skipped_forbidden'
  | 'missing';

export type VerifierSource = 'user_required' | 'discovered' | 'default_project' | 'optional';

export interface VerifierExecutionRecord {
  step: number;
  tool: 'shell_exec' | 'test_run';
  command: string;
  state: Exclude<
    VerifierState,
    'planned' | 'running' | 'skipped_optional' | 'skipped_due_to_prior_required_failure'
  >;
  exitCode: number;
  stdoutSummary: string | null;
  stderrSummary: string | null;
  selected: boolean;
}

export interface VerifierContractEntry {
  id: string;
  command: string;
  cwd: string | null;
  required: boolean;
  state: VerifierState;
  exitCode: number | null;
  stdoutSummary: string | null;
  stderrSummary: string | null;
  startedAt: string | null;
  endedAt: string | null;
  skipReason: string | null;
  source: VerifierSource;
  blocksComplete: boolean;
  executionHistory: VerifierExecutionRecord[];
}

export interface VerifierContractSummary {
  schema_version: 1;
  artifact_type: 'babel_verifier_execution_summary';
  requiredVerifierCount: number;
  requiredVerifierPassedCount: number;
  requiredVerifierFailedCount: number;
  requiredVerifierSkippedCount: number;
  verifierCompletionSatisfied: boolean;
  missingRequiredVerifiers: string[];
  skippedRequiredVerifiers: string[];
  failedRequiredVerifiers: string[];
  completionBlockingStatus: TerminalStatus | null;
  verifiers: VerifierContractEntry[];
}

export interface VerifierContractArtifacts {
  plan: {
    schema_version: 1;
    artifact_type: 'babel_verifier_plan';
    verifiers: VerifierContractEntry[];
  };
  summary: VerifierContractSummary;
  artifactPaths: {
    verifier_plan: string;
    verifier_execution_summary: string;
  };
}

function invalidatesEarlierChecks(entry: ToolCallLog, plan: readonly VerifierContractEntry[]): boolean {
  if (entry.mutation_paths?.length) return true
  if (entry.exit_code !== 0) return false
  if (entry.tool === 'file_write') return true
  if (entry.tool !== 'shell_exec' && entry.tool !== 'test_run') return false
  // A named script is a check only within the plan that admitted that exact argv.
  return !isVerifierCommand(entry.target) && !plan.some(row => row.required && sameVerifierArgv(row.command, entry.target))
    && decodeCommand(entry.target).semantic !== 'read_local'
}

/** Produce the planned obligations and their execution summary from one task. */
export function buildVerifierContractArtifacts(input: {
  task: string;
  toolCallLog?: readonly ToolCallLog[];
  runDir: string;
  /** Scope-resolved verifiers (e.g. small-fix lane) not spelled out in task text. */
  additionalRequiredVerifiers?: readonly string[];
  /** Simplified Chat requires fresh verification after writes or other effectful commands. */
  requirePostMutationVerification?: boolean;
}): VerifierContractArtifacts {
  const planned = buildVerifierPlan(input.task, input.additionalRequiredVerifiers ?? []);
  const log = input.toolCallLog ?? [];
  let lastMutation = -1;
  if (input.requirePostMutationVerification) {
    for (let index = log.length - 1; index >= 0; index--) {
      const entry = log[index]!;
      if (invalidatesEarlierChecks(entry, planned)) {
        lastMutation = index;
        break;
      }
    }
  }
  const executed = reconcileVerifierPlan(planned, log.slice(lastMutation + 1));
  const summary = summarizeVerifierContract(executed);
  return {
    plan: {
      schema_version: 1,
      artifact_type: 'babel_verifier_plan',
      verifiers: planned,
    },
    summary,
    artifactPaths: {
      verifier_plan: join(input.runDir, 'verifier_plan.json'),
      verifier_execution_summary: join(input.runDir, 'verifier_execution_summary.json'),
    },
  };
}

export function buildVerifierPlan(
  task: string,
  additionalRequiredVerifiers: readonly string[] = [],
  projectSuiteCommand?: string | null,
): VerifierContractEntry[] {
  const required = uniqueVerifierCommands([
    ...extractRequiredVerifierCommandsFromTask(task),
    ...additionalRequiredVerifiers.filter(isDeclaredVerifierCommand),
    ...(projectSuiteCommand ? [projectSuiteCommand] : []),
  ]);
  const optional = extractOptionalVerifierCommands(task).filter(
    (command) => !required.some((item) => sameVerifierArgv(item, command)),
  );
  return [
    ...required.map((command, index) =>
      makePlannedEntry(command, index + 1, true, 'user_required'),
    ),
    ...optional.map((command, index) =>
      makePlannedEntry(command, required.length + index + 1, false, 'optional'),
    ),
  ];
}

export function reconcileVerifierPlan(
  plan: readonly VerifierContractEntry[],
  toolCallLog: readonly ToolCallLog[],
  deepRevision?: DeepVerifierContext,
): VerifierContractEntry[] {
  const required = plan.filter(item => item.required).map(item => item.command)
  let lastMutation = -1
  if (deepRevision !== undefined) {
    for (let i = toolCallLog.length - 1; i >= 0; i--) {
      if (isFinalRevisionMutation(toolCallLog[i]!, required)) { lastMutation = i; break }
    }
  }
  const commandEntries = toolCallLog.filter(entry => entry.tool === 'shell_exec' || entry.tool === 'test_run')
  const rejection = (entry: ToolCallLog): string | null => {
    if (entry.simulated || entry.processExecuted === false || entry.processCompleted === false)
      return 'required_verifier_execution_unproven'
    if (deepRevision === undefined) return null
    if (lastMutation > toolCallLog.indexOf(entry)) return 'mutation_after_required_verifier'
    return deepVerifierRejection(entry, deepRevision)
  }
  const stateOf = (entry: ToolCallLog): VerifierExecutionRecord['state'] => entry.denial ? 'skipped_forbidden'
    : entry.exit_code !== 0 ? 'failed' : rejection(entry) ? 'missing' : 'passed'
  let priorRequiredFailed = false;
  return plan.map((entry) => {
    // Explicit Deep commands need exact argv. A default discovery run gives
    // no evidence that the named file or filtered case was exercised.
    const matches = commandEntries.filter(item =>
      sameVerifierArgv(entry.command, item.target) || (deepRevision === undefined &&
        isVerifierCommand(item.target) && satisfiesVerifierRequirement(entry.command, item.target)))
    const finalMatch = matches.at(-1);
    if (!finalMatch) {
      if (!entry.required) {
        return {
          ...entry,
          state: 'skipped_optional',
          skipReason: 'Optional verifier was not run.',
        };
      }
      if (priorRequiredFailed) {
        return {
          ...entry,
          state: 'skipped_due_to_prior_required_failure',
          skipReason: 'Skipped because an earlier required verifier failed.',
          blocksComplete: true,
        };
      }
      return {
        ...entry,
        state: 'missing',
        skipReason: 'Required verifier was planned but no matching tool execution was recorded.',
        blocksComplete: true,
      };
    }

    const state = stateOf(finalMatch)
    if (entry.required && state !== 'passed') {
      priorRequiredFailed = true;
    }
    return {
      ...entry,
      cwd: null,
      state,
      exitCode: finalMatch.exit_code,
      stdoutSummary: summarizeVerifierStream(finalMatch.stdout),
      stderrSummary: summarizeVerifierStream(finalMatch.stderr),
      startedAt: null,
      endedAt: null,
      skipReason: state === 'skipped_forbidden'
        ? (finalMatch.denial?.message ?? 'Required verifier was forbidden by tool policy.')
        : state === 'missing' ? rejection(finalMatch) : null,
      blocksComplete: entry.required && state !== 'passed',
      executionHistory: matches.map((match) => {
        return {
          step: match.step,
          tool: match.tool as 'shell_exec' | 'test_run',
          command: match.target,
          state: stateOf(match),
          exitCode: match.exit_code,
          stdoutSummary: summarizeVerifierStream(match.stdout),
          stderrSummary: summarizeVerifierStream(match.stderr),
          selected: match === finalMatch,
        };
      }),
    };
  });
}

export function summarizeVerifierContract(
  verifiers: readonly VerifierContractEntry[],
): VerifierContractSummary {
  const required = verifiers.filter((entry) => entry.required);
  const missing = required
    .filter((entry) => entry.state === 'missing')
    .map((entry) => entry.command);
  const skipped = required
    .filter(
      (entry) =>
        entry.state === 'skipped_due_to_prior_required_failure' ||
        entry.state === 'skipped_forbidden',
    )
    .map((entry) => entry.command);
  const failed = required.filter((entry) => entry.state === 'failed').map((entry) => entry.command);
  const requiredPassed = required.filter((entry) => entry.state === 'passed').length;
  const verifierCompletionSatisfied =
    required.length === 0 || required.every((entry) => entry.state === 'passed');
  return {
    schema_version: 1,
    artifact_type: 'babel_verifier_execution_summary',
    requiredVerifierCount: required.length,
    requiredVerifierPassedCount: requiredPassed,
    requiredVerifierFailedCount: failed.length,
    requiredVerifierSkippedCount: skipped.length + missing.length,
    verifierCompletionSatisfied,
    missingRequiredVerifiers: missing,
    skippedRequiredVerifiers: skipped,
    failedRequiredVerifiers: failed,
    completionBlockingStatus: verifierCompletionSatisfied
      ? null
      : missing.length > 0
        ? 'REQUIRED_VERIFIER_MISSING'
        : skipped.length > 0
          ? 'REQUIRED_VERIFIER_SKIPPED'
          : failed.length > 0
            ? 'REQUIRED_VERIFIER_FAILED'
            : 'VERIFIER_CONTRACT_UNSATISFIED',
    verifiers: [...verifiers],
  };
}

function makePlannedEntry(
  command: string,
  index: number,
  required: boolean,
  source: VerifierSource,
): VerifierContractEntry {
  return {
    id: `verifier_${String(index).padStart(2, '0')}`,
    command,
    cwd: '.',
    required,
    state: 'planned',
    exitCode: null,
    stdoutSummary: null,
    stderrSummary: null,
    startedAt: null,
    endedAt: null,
    skipReason: null,
    source,
    blocksComplete: required,
    executionHistory: [],
  };
}

function extractOptionalVerifierCommands(task: string): string[] {
  const commands: string[] = [];
  const optionalPattern = /\bRun\s+([^\n.;]+?)\s+if\s+possible\b/gi;
  for (const match of task.matchAll(optionalPattern)) {
    if (match[1]) commands.push(match[1].trim())
  }
  return uniqueVerifierCommands(commands.filter(isDeclaredVerifierCommand))
}

function summarizeVerifierStream(text: string | null | undefined): string | null {
  const normalized = String(text ?? '')
    .replace(/\x1b\[[0-9;]*m/g, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-12)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return normalized.length > 0 ? normalized.slice(0, 700) : null;
}
