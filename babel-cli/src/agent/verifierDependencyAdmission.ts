/**
 * Admission-side custody for accepted verification inputs. Project discovery
 * supplies diagnostic tools; discovery alone does not make a test immutable.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hashVerifierTrackedContent } from './verifierIntegrity.js';
import { inferFreshTaskAcceptance } from './taskAcceptanceMeaning.js';
import {
  canonicalCommandFromFrozenVerification,
  contractMeaningVerifierCommands,
  explicitCriterionVerifierCommands,
} from './taskAcceptanceExecutableBinding.js';
import { initializeVerifierDependencyHashes } from './chatEngineVerifierSession.js';
import { verifierCommandInputFiles } from './verifierCommandInputs.js';
import { discoveredPointInputs } from './pointVerifierWitness.js'
import type { AcceptanceRequirementV1, TaskContractV1 } from './taskContract.js';
import { advisoryDocsTargetErrors } from './advisoryDocsGoal.js';
import { publicApiPreservationViolation, requestedExportNames } from './publicApiPreservation.js';
import { explicitNodeTestFileArgs } from './completionGatePolicy.js';
import { normalizeVerifierCustodyKey } from './verifierCustodyAdmission.js';

/** Identify accepted verifier custody strictly from the retained contract. */
export function contractHasVerifierCustody(contract: TaskContractV1): boolean {
  if (contract.verifier_requirements.length > 0 || contractVerifierCommands(contract.acceptance).length > 0 ||
      contractMeaningCommands(contract.acceptance).length > 0) return true;
  // A declared direct test can have path protection even when no executable
  // criterion was bound. Ordinary path locks or discovery alone do not qualify.
  const protectedPaths = new Set(contract.protected_paths.map(normalizeVerifierCustodyKey));
  const explicit = explicitCriterionVerifierCommands(inferFreshTaskAcceptance(contract.user_request));
  return explicit.some(command => explicitNodeTestFileArgs(command)?.some(path =>
    protectedPaths.has(normalizeVerifierCustodyKey(path))));
}

/** Commands frozen by executable acceptance criteria already admitted to the contract. */
export function contractVerifierCommands(
  acceptance: readonly AcceptanceRequirementV1[] | undefined,
): string[] {
  const commands: string[] = [];
  for (const requirement of acceptance ?? []) {
    const command = canonicalCommandFromFrozenVerification(requirement.verification);
    if (command) commands.push(command);
  }
  return [...new Set(commands)];
}

/** Meaning-derived executable criteria only; used for the tamper fail-closed check. */
export function contractMeaningCommands(
  acceptance: readonly AcceptanceRequirementV1[] | undefined,
): string[] {
  return contractMeaningVerifierCommands(acceptance ?? []);
}

export function admissionVerifierFreezeCommands(input: {
  task: string;
  /** Explicit user/host verifier obligations, excluding discovery fallback. */
  resolvedVerifierCommands: readonly string[];
  /** Compatibility input: discovery alone never grants verifier custody. */
  discoveredTestCommands: readonly string[];
  /** Meaning-derived executable criteria already frozen by admission (witness/relevance). */
  meaningVerifierCommands?: readonly string[];
}): string[] {
  const meaning = inferFreshTaskAcceptance(input.task);
  return [...new Set([
    ...input.resolvedVerifierCommands,
    ...explicitCriterionVerifierCommands(meaning),
    ...(input.meaningVerifierCommands ?? []),
  ])];
}

/** Seed ChatEngine verifier dependency hashes at admission (terminal wiring only). */
export function seedChatVerifierDependencyHashes(input: {
  task: string;
  projectRoot: string;
  hashes: Map<string, string>;
  resolvedVerifierCommands: readonly string[];
  discoveredTestCommands: readonly string[];
  meaningVerifierCommands?: readonly string[];
}): boolean {
  const commands = admissionVerifierFreezeCommands({
    task: input.task,
    resolvedVerifierCommands: input.resolvedVerifierCommands,
    discoveredTestCommands: input.discoveredTestCommands,
    ...(input.meaningVerifierCommands ? { meaningVerifierCommands: input.meaningVerifierCommands } : {}),
  });
  const unfrozen = initializeVerifierDependencyHashes(
    input.task,
    input.projectRoot,
    input.hashes,
    commands,
  );
  // A verifier that bound a requirement must freeze its actual inputs. The
  // global size check is insufficient because package.json is always hashed;
  // a glob script's executed test file would otherwise be neither watched nor
  // protected. Fail closed per admitted command.
  for (const command of input.meaningVerifierCommands ?? []) {
    const files = verifierCommandInputFiles(input.projectRoot, command)
      .filter(file => file !== 'package.json');
    if (files.length === 0) {
      // A fixed npm entry can also bind the complete default Node suite.
      // Seed the same closure that identifies its protected cases. Mere
      // project discovery remains diagnostic and never reaches this branch.
      const suite = discoveredPointInputs(input.projectRoot, command)
      if (!suite) return true
      for (const [path, digest] of suite) {
        if (input.hashes.has(path) && input.hashes.get(path) !== digest) return true
        input.hashes.set(path, digest)
      }
    }
    // The meaning-bound command's own inputs must be seeded into the custody
    // map before checking for conflicts: an npm script's resolved test files
    // are not enumerated by the generic command-hash scanner.
    for (const file of files) {
      let content: Buffer | string
      try { content = readFileSync(join(input.projectRoot, file)) } catch { return true }
      const digest = hashVerifierTrackedContent(file, content)
      if (input.hashes.has(file) && input.hashes.get(file) !== digest) return true
      input.hashes.set(file, digest)
    }
  }
  return unfrozen.length > 0;
}

/** Check admitted preservation and advisory target descriptions. */
export function contractPreservationErrors(
  contract: TaskContractV1 | undefined,
  projectRoot: string | null | undefined,
): string[] {
  if (!contract || !projectRoot) return [];
  const errors = advisoryDocsTargetErrors(contract.acceptance);
  const publicApi = publicApiPreservationViolation({
    records: contract.provenance.records,
    projectRoot,
    requestedExports: requestedExportNames(contract.user_request),
  });
  if (publicApi) errors.push(publicApi);
  return errors;
}
