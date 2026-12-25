import assert from 'node:assert/strict'
import test from 'node:test'

import { ROUND2_CASES, runRound2Case } from '../round2-cases.mjs'

for (const candidate of ROUND2_CASES) {
  test(`round2 reliability case: ${candidate.id}`, async () => {
    const { run, grade } = await runRound2Case(candidate)
    assert.equal(
      grade.status,
      'pass',
      JSON.stringify({
        problems: grade.problems,
        outcome: run.terminal.outcome,
        terminal_status: run.terminal.status,
        durable_outcome: run.durable_outcome,
        durable_allowed: run.durable_allowed,
        behavior: run.behavior,
        changed_paths: run.changed_paths,
        false_success: run.false_success,
        run_error: run.run_error,
      }),
    )
  })
}
