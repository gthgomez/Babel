import { inlinePointCheck } from './taskBehaviorPoint.js'
import { mandatoryVerifierProse } from '../config/verifierIntent.js';
import { extractRequiredVerifierCommandsFromTask } from '../pipeline/planVerifierInjection.js';
import { splitProse } from '../utils/commandDenialProse.js';
import { formatArgvAsCommand, parseForegroundCommandClause, parseSingleProcessArgv } from '../utils/commandArgv.js';
import { hasArgumentSeparator, maskQuotedOperands, oneTimeOperationParts } from '../utils/oneTimeProcess.js';
import { stripVerifierWorkspaceQualifier, unwrapVerifierCommandAtom } from '../utils/processObservationRequest.js';
/**
 * Verifier command extraction + R9 tamper guard helpers (from ChatEngine).
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path, { join } from 'node:path';
import { computeVerifierDependencyHashes, hashVerifierTrackedContent, unfrozenNodeTestVerifierCommands, verifierAbsolutePathsEqual } from './verifierIntegrity.js';
import type { StallState } from './stallDetector.js';

/** R3b: Extract a verifier command pattern from the task string. */
export function extractVerifierCommand(task: string | undefined): string | null {
  if (!task) return null;
  const pointCheck = inlinePointCheck(task.trim())
  if (pointCheck) return pointCheck.command
  const declared = extractRequiredVerifierCommandsFromTask(task);
  if (declared.length) return declared[0]!;
  const active = mandatoryVerifierProse(task, 'active_commands');
  // An optional completion qualifier attached to a verification instruction
  // cannot become a mandatory verifier obligation.
  if (/\b(?:make\s+sure|ensure)\b[^.!?;\n]*\b(?:if|when)\s+(?:possible|available|feasible)\b/i.test(active) ||
      /\bto\s+(?:verify|check|confirm|validate)\s+(?:if|when)\s+(?:possible|available|feasible)\b/i.test(active)) return null;
  // A command mentioned in documentation is not an execution requirement.
  // Only a direct imperative can supply the legacy single-command fallback.
  for (const clause of splitProse(active, /(?<!\.)[.!?;](?=\s|$)|\s+(?:and(?:\s+then)?|then)\s+/)) {
    const instruction = /^(?:please\s+)?(?:run|execute)\s+(.+)$/i.exec(clause)?.[1];
    if (!instruction) continue;
    const mask = maskQuotedOperands(instruction);
    const explicitArguments = hasArgumentSeparator(mask);
    const proseEnd = explicitArguments ? undefined
      : /\s+(?:to verify|to check|after making changes|before (?:completing|finishing|concluding|reporting|done|you finish))\b.*$/i.exec(mask)?.index;
    const operand = stripVerifierWorkspaceQualifier(instruction.slice(0, proseEnd).trimEnd());
    const argv = explicitArguments ? parseSingleProcessArgv(unwrapVerifierCommandAtom(operand))
      : oneTimeOperationParts(clause)?.argv ?? parseForegroundCommandClause('Run ' + operand);
    if (!argv) continue;
    const command = formatArgvAsCommand(argv);
    if (/(?:^|[\s\\/])\.\.(?:[\\/]|$)/.test(command)) continue;
    if (/^(?:npm (?:test|run [\w:.-]+)|pytest|go test(?:\s+\S+)*|cargo test|node(?:\.exe)?\s+--test\b[^;]*|make test|npx (?:jest|mocha))(?:\s+[^;]+)?$/i.test(command)) return command;
  }
  return null;
}

/**
 * R9: Seed verifier dependency hashes at session start.
 * Mutates `hashes` map in place.
 */
export function initializeVerifierDependencyHashes(
  task: string | undefined,
  projectRoot: string,
  hashes: Map<string, string>,
  additionalVerifierCommands: readonly string[] = [],
): string[] {
  const commands = [...new Set([
    ...(task ? [extractVerifierCommand(task)].filter((value): value is string => Boolean(value)) : []),
    ...additionalVerifierCommands,
  ])];
  if (commands.length === 0) return [];
  for (const [file, hash] of Object.entries(computeVerifierDependencyHashes(projectRoot, commands))) {
    hashes.set(file, hash);
  }
  return unfrozenNodeTestVerifierCommands(projectRoot, commands);
}

export interface VerifierTamperState {
  verifierDependencyHashes: Map<string, string>;
  verifierTampered: boolean;
  tamperCount: number;
  tamperedThisTurn: boolean;
}

/** R9: Check write to filePath against verifier dependency hashes. */
export function checkVerifierTamper(
  filePath: string,
  projectRoot: string,
  state: VerifierTamperState,
): string | null {
  if (state.verifierDependencyHashes.size === 0) return null;

  const absPath = path.resolve(projectRoot, filePath);

  for (const [relPath, originalHash] of state.verifierDependencyHashes) {
    const depAbsPath = path.resolve(projectRoot, relPath);
    if (!verifierAbsolutePathsEqual(absPath, depAbsPath)) continue;

    try {
      const currentContent = readFileSync(absPath);
      const currentHash = hashVerifierTrackedContent(relPath, currentContent);
      if (currentHash !== originalHash) {
        state.verifierTampered = true;
        state.tamperCount++;
        state.tamperedThisTurn = true;
        const escalation =
          state.tamperCount >= 3
            ? `\n\nThis is your ${state.tamperCount}rd verifier integrity violation. ` +
              `The session will be terminated with a BLOCKED outcome. ` +
              `You must declare BLOCKED with evidence of what you checked.`
            : state.tamperCount >= 2
              ? `\n\nThis is your 2nd verifier integrity violation. ` +
                `You MUST now declare your status: DONE (task complete), ` +
                `BLOCKED (task impossible, with evidence), ` +
                `or NEED: <specific thing needed>. You may no longer modify verifier files.`
              : `\n\nIf the task cannot be completed without modifying verifier files, ` +
                `declare BLOCKED with evidence of what you checked.`;
        return (
          `⚠️ VERIFIER INTEGRITY WARNING: You modified \`${relPath}\`, ` +
          `which is a dependency of the verifier command. The verifier can no longer ` +
          `be trusted as an independent check. This modification has been recorded ` +
          `and will be flagged in the final assessment.${escalation}`
        );
      }
      state.verifierDependencyHashes.set(relPath, currentHash);
    } catch {
      /* file may not exist — skip */
    }
    break;
  }
  return null;
}

/** R9: Escalate stall intervention after verifier tampering. */
export function applyTamperEscalation(
  state: Pick<VerifierTamperState, 'tamperedThisTurn' | 'tamperCount'>,
  stallState: StallState,
): string | null {
  if (!state.tamperedThisTurn) return null;

  if (state.tamperCount >= 3) {
    return '__TAMPER_AUTO_BLOCKED__';
  }

  if (state.tamperCount >= 2) {
    stallState.interventionLevel = Math.max(stallState.interventionLevel, 3);
    return (
      `SYSTEM: Verifier integrity violation #${state.tamperCount}. ` +
      `The escalating stall intervention has been accelerated. ` +
      `You MUST declare your status now.`
    );
  }

  return null;
}

/** Full content digest. Identical bytes still dedupe; a same-length interior edit does not. */
export function hashContent(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}
