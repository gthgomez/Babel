#!/usr/bin/env node
/** Run the Round 2 unseen ordinary-language reliability cases. */
import { ROUND2_CASES, runRound2Case } from './round2-cases.mjs'

const selected = process.argv.slice(2)
const cases = selected.length > 0
  ? ROUND2_CASES.filter(item => selected.includes(item.id))
  : ROUND2_CASES
if (cases.length === 0) {
  process.stderr.write(`no matching cases; available: ${ROUND2_CASES.map(item => item.id).join(', ')}\n`)
  process.exit(2)
}

let failures = 0
for (const candidate of cases) {
  const { run, grade } = await runRound2Case(candidate)
  if (grade.status !== 'pass') failures += 1
  process.stdout.write(`${JSON.stringify({
    case: candidate.id,
    grade: grade.status,
    problems: grade.problems,
    outcome: run.terminal.outcome,
    behavior: run.behavior.status,
    changed_paths: run.changed_paths,
    false_success: run.false_success,
    error: run.run_error ?? undefined,
  })}\n`)
}
process.stdout.write(`${JSON.stringify({ summary: { cases: cases.length, passed: cases.length - failures, failed: failures } })}\n`)
process.exit(failures > 0 ? 1 : 0)
