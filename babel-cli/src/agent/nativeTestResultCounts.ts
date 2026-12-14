import { analyzeVerifierIdentity } from '../services/verifierIdentity.js'

/**
 * An explicit runner pass count must be positive before it can support a
 * passing-test claim. Missing counts stay unknown for runners that report only
 * totals; callers retain their existing total/skip and count-free policies.
 * Runner test counts do not establish that behavioral assertions executed.
 */
export function hasKnownNonPassingTests(counts: { tests_passed?: number }): boolean {
  return counts.tests_passed !== undefined
    && (!Number.isSafeInteger(counts.tests_passed) || counts.tests_passed <= 0)
}

function isPassingCaseName(name: string): boolean {
  return !/\.[cm]?[jt]sx?$| # (?:SKIP|TODO)\b/i.test(name)
}

function hasPassingTapCase(output: string): boolean {
  const rows = /^([ \t]*)ok \d+ - ([^\n]+)\n\1[ \t]+---\n([\s\S]*?)^\1[ \t]+\.\.\.[ \t]*$/gm
  for (const match of output.matchAll(rows)) {
    if (isPassingCaseName(match[2]!.trim()) && /^[ \t]+type: ['"]test['"][ \t]*$/m.test(match[3]!)) return true
  }
  return false
}

/**
 * Parse only a complete, arithmetically consistent native Node result footer.
 *
 * A single `ℹ tests 5` line is not enough: an ordinary script can print that
 * text without executing a runner. The seven-line footer (tests, suites, pass,
 * fail, cancelled, skipped, todo) with a consistent total is the structural
 * report Node itself emits.
 */
export function parseNativeNodeFooter(output: string, requireSettledRun = false): { tests_total: number; tests_skipped: number; tests_passed: number; tests_failed: number } | null {
  const text = output.replace(/\r/g, '').replace(/\u001b\[[0-9;]*m/g, '')
  const line = (name: string) => `(?:#|ℹ)\\s+${name}\\s+(\\d+)[ \\t]*`
  const footer = new RegExp(`^${['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo'].map(line).join('\\n')}$`, 'gm')
  const match = [...text.matchAll(footer)].at(-1)
  const countLine = /^(?:#|ℹ)\s+(?:tests|suites|pass|fail|cancelled|skipped|todo)\s+/m
  if (!match || countLine.test(text.slice(match.index! + match[0].length))) return null
  const [total, , passed, failed, cancelled, skipped, todo] = match.slice(1).map(Number)
  if (!match.slice(1).every((value) => Number.isSafeInteger(Number(value))) || total !== passed! + failed! + cancelled! + skipped! + todo!) return null
  if (requireSettledRun) {
    const preceding = text.slice(0, match.index)
    if (cancelled !== 0 || countLine.test(preceding) || (passed! > 0 && !hasPassingTapCase(preceding))) return null
  }
  return { tests_total: total!, tests_skipped: skipped!, tests_passed: passed!, tests_failed: failed! }
}

/** Preserve a complete native Node footer from a Node run or the exact Make test target. */
export function nativeNodeResultCounts(command: string, output: string): { tests_total: number; tests_skipped: number; tests_passed: number; tests_failed: number } | null {
  const family = analyzeVerifierIdentity(command)?.family
  if (family !== 'node-test' && family !== 'make-test') return null
  return parseNativeNodeFooter(output, family === 'make-test')
}
