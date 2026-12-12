import { createHash } from 'node:crypto'
import { isAuthoritativeVerifierCommand, parseExecutedTestCounts, parseStructuredVerifierCommand, strictCountPolicy } from '../agent/completionGatePolicy.js'
import { hasKnownNonPassingTests } from '../agent/nativeTestResultCounts.js'
import type { ToolCallLog } from '../schemas/agentContracts.js'
import { resolveDeclaredTestCommand } from '../services/declaredTestCommand.js'
import { analyzeVerifierIdentity } from '../services/verifierIdentity.js'

/** The host records the command and result digest with both physical input snapshots. */
export type DeepVerifierRevision = NonNullable<ToolCallLog['verifier_revision']>

export type DeepVerifierContext = { projectRoot: string; revision: string | null }

type Attempt = {
  target: string
  stdout?: string | undefined
  stderr?: string | undefined
  exit_code?: number | undefined
  simulated?: boolean | undefined
  processExecuted?: boolean | undefined
  processCompleted?: boolean | undefined
  verifier_revision?: DeepVerifierRevision | undefined
}

/** Prevent associating a genuine measurement with a different command or report. */
export function deepVerifierResultDigest(entry: Attempt): string {
  return createHash('sha256').update(JSON.stringify([
    entry.target, entry.exit_code, entry.stdout, entry.stderr,
  ])).digest('hex')
}

// Node can emit a native green footer for an empty file or an unmatched
// name filter. Those runs report the file itself as the only passing case.
function hasNodeTestCase(output: string): boolean {
  const lines = output.replace(/\u001b\[[0-9;]*m/g, '').split(/\r?\n/)
  return lines.some(line => {
    const name = /^\s*✔ (.+) \([\d.]+ms\)$/.exec(line)?.[1] ??
      /^\s*ok \d+ - (.+)$/.exec(line)?.[1]
    return name && !/\.[cm]?[jt]sx?$| # (?:SKIP|TODO)\b/i.test(name)
  })
}

const countedRunners = new Set(['node-test', 'pytest', 'unittest', 'jest', 'vitest', 'mocha'])

/**
 * A diagnostic exit zero is insufficient for a Deep test obligation. Both the
 * summary and publication consume this assessment of the selected attempt.
 */
export function deepVerifierRejection(entry: Attempt, current: DeepVerifierContext): string | null {
  if (entry.simulated || entry.processExecuted !== true || entry.processCompleted !== true ||
      entry.exit_code !== 0 || !isAuthoritativeVerifierCommand(entry.target, [entry.target]))
    return 'required_verifier_execution_unproven'
  const receipt = entry.verifier_revision
  if (!receipt || receipt.schema_version !== 1 || receipt.result_digest !== deepVerifierResultDigest(entry))
    return 'required_verifier_receipt_unavailable'
  if (!current.revision || !receipt.before || !receipt.after) return 'required_verifier_inputs_unavailable'
  if (receipt.before !== receipt.after) return 'inputs_changed_during_required_verifier'
  if (receipt.after !== current.revision) return 'inputs_changed_after_required_verifier'
  if (strictCountPolicy(entry.target) === 'count_free') return null
  const invocation = analyzeVerifierIdentity(entry.target)
  const command = invocation?.family.startsWith('npm-')
    ? resolveDeclaredTestCommand(current.projectRoot, entry.target, { includeNamedScripts: true })
    : entry.target
  const runner = command && analyzeVerifierIdentity(command)
  if (!command || !runner || !countedRunners.has(runner.family) || !isAuthoritativeVerifierCommand(command))
    return 'required_verifier_test_count_unproven'
  const output = `${entry.stdout ?? ''}\n${entry.stderr ?? ''}`
  if (runner.family === 'node-test' &&
      (parseStructuredVerifierCommand(command)?.args[0] !== '--test' || !hasNodeTestCase(output)))
    return 'required_verifier_test_count_unproven'
  const counts = parseExecutedTestCounts(output, command)
  if (!counts || !Number.isSafeInteger(counts.tests_total) || counts.tests_total <= 0 ||
      !Number.isSafeInteger(counts.tests_skipped) || counts.tests_skipped < 0 ||
      counts.tests_skipped >= counts.tests_total || hasKnownNonPassingTests(counts) ||
      (counts.tests_failed ?? 0) > 0) return 'required_verifier_test_count_unproven'
  return null
}
