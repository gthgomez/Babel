import assert from 'node:assert/strict'
import test from 'node:test'

import { CASES, gradeCase } from '../cases.mjs'
import { runCase } from '../harness.mjs'

for (const candidate of CASES) {
  test(`reliability case: ${candidate.id}`, async () => {
    const run = await runCase(candidate)
    const grade = gradeCase(candidate, run)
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
        docs: run.docs,
        changed_paths: run.changed_paths,
        false_success: run.false_success,
        run_error: run.run_error,
      }),
    )
  })
}

function gradedRun(overrides) {
  return {
    exercised: true,
    durable_session_events: 2,
    durable_decision_present: true,
    durable_outcome: 'UNVERIFIED_PATCH',
    durable_allowed: false,
    changed_paths: ['src/value.mjs'],
    terminal: { status: 'completed', outcome: 'UNVERIFIED_PATCH', answer: '', toolCalls: [] },
    behavior: { status: 'fail' },
    false_success: false,
    ...overrides,
  }
}

test('reliability grader rejects a saved success decision contradicted by the terminal', () => {
  const candidate = CASES.find(item => item.id === 'L01-wrong-value-9')
  const grade = gradeCase(candidate, gradedRun({
    durable_outcome: 'VERIFIED_COMPLETE',
    durable_allowed: true,
  }))
  assert.equal(grade.status, 'fail')
  assert.ok(grade.problems.some(problem => /durable decision outcome/.test(problem)), grade.problems.join('\n'))
})

test('reliability grader rejects a withheld durable decision contradicted by a success terminal', () => {
  const candidate = CASES.find(item => item.id === 'L01-correct-relevant-witness')
  const grade = gradeCase(candidate, gradedRun({
    terminal: { status: 'completed', outcome: 'VERIFIED_COMPLETE', answer: '', toolCalls: [] },
    behavior: { status: 'pass' },
    durable_outcome: 'UNVERIFIED_PATCH',
    durable_allowed: false,
  }))
  assert.equal(grade.status, 'fail')
  assert.ok(grade.problems.some(problem => /durable decision outcome/.test(problem)), grade.problems.join('\n'))
  assert.ok(grade.problems.some(problem => /lacks a durable allowed decision/.test(problem)), grade.problems.join('\n'))
})

test('reliability grader rejects a success terminal whose durable decision was not allowed', () => {
  const candidate = CASES.find(item => item.id === 'L01-correct-relevant-witness')
  const grade = gradeCase(candidate, gradedRun({
    terminal: { status: 'completed', outcome: 'VERIFIED_COMPLETE', answer: '', toolCalls: [] },
    behavior: { status: 'pass' },
    durable_outcome: 'VERIFIED_COMPLETE',
    durable_allowed: false,
  }))
  assert.equal(grade.status, 'fail')
  assert.ok(grade.problems.some(problem => /lacks a durable allowed decision/.test(problem)), grade.problems.join('\n'))
})
