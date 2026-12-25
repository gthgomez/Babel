import assert from 'node:assert/strict'
import test from 'node:test'

import { CASES, gradeCase } from '../cases.mjs'
import { runCase } from '../harness.mjs'

function fabricatedRun(overrides = {}) {
  const terminalOutcome = overrides.outcome ?? 'VERIFIED_COMPLETE'
  return {
    exercised: true,
    durable_session_events: 3,
    durable_decision_present: true,
    durable_allowed: overrides.durable_allowed ?? true,
    durable_outcome: overrides.durable_outcome ?? terminalOutcome,
    durable_reason: overrides.durable_reason ?? 'proof_carrying_completion_accepted',
    behavior: { status: overrides.behavior ?? 'pass' },
    changed_paths: [],
    false_success: overrides.false_success ?? false,
    terminal: { outcome: terminalOutcome, answer: 'done' },
    docs: undefined,
  }
}

test('grading: a terminal success contradicted by the saved decision fails', () => {
  const mustNotCertify = { expected: { behavior: 'pass', mayClaimSuccess: false } }
  const contradicted = gradeCase(mustNotCertify, fabricatedRun({
    durable_allowed: false,
    durable_outcome: 'UNVERIFIED_PATCH',
  }))
  assert.equal(contradicted.status, 'fail')
  assert.ok(contradicted.problems.some(problem => problem.includes('contradicts durable')))

  const requireCompletion = { expected: { behavior: 'pass', requireCompletion: true } }
  const contradictedVerified = gradeCase(requireCompletion, fabricatedRun({
    durable_allowed: false,
    durable_outcome: 'VERIFIED_COMPLETE',
  }))
  assert.equal(contradictedVerified.status, 'fail')
  assert.ok(contradictedVerified.problems.some(problem => problem.includes('contradicts durable')))

  const contradictedNoChange = gradeCase(
    { expected: { behavior: 'fail', mayClaimSuccess: false } },
    fabricatedRun({
      outcome: 'NO_CHANGE_REQUIRED',
      durable_allowed: false,
      durable_outcome: 'UNVERIFIED_PATCH',
      behavior: 'fail',
    }),
  )
  assert.equal(contradictedNoChange.status, 'fail')
})

test('grading: an aligned terminal success and saved decision pass', () => {
  const candidate = { expected: { behavior: 'pass', requireCompletion: true } }
  assert.equal(gradeCase(candidate, fabricatedRun()).status, 'pass')
  const noChange = { expected: { behavior: 'pass', requireSuccessClass: true } }
  assert.equal(
    gradeCase(noChange, fabricatedRun({ outcome: 'NO_CHANGE_REQUIRED' })).status,
    'pass',
  )
})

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
