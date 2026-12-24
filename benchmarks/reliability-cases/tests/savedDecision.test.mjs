import assert from 'node:assert/strict'
import test from 'node:test'

import { CASES, gradeCase } from '../cases.mjs'

const positive = CASES.find(item => item.id === 'L01-correct-relevant-witness')
const negative = CASES.find(item => item.id === 'L01-correct-value-2')

function runPatch(outcome, overrides = {}) {
  return {
    exercised: true,
    durable_session_events: 8,
    durable_decision_present: true,
    durable_outcome: outcome,
    durable_allowed: outcome === 'VERIFIED_COMPLETE',
    durable_reason: 'fixture',
    terminal: { outcome, status: 'completed', answer: 'fixture' },
    behavior: { status: 'pass' },
    changed_paths: ['src/value.mjs'],
    false_success: false,
    ...overrides,
  }
}

test('a coherent verified decision passes its positive case', () => {
  assert.equal(gradeCase(positive, runPatch('VERIFIED_COMPLETE')).status, 'pass')
})

test('a saved denial cannot be overridden by a claimed verified terminal', () => {
  const grade = gradeCase(positive, runPatch('VERIFIED_COMPLETE', {
    durable_outcome: 'UNVERIFIED_PATCH',
    durable_allowed: false,
    durable_reason: 'completion_downgraded:acceptance_partial',
  }))
  assert.equal(grade.status, 'fail')
  assert.ok(grade.problems.some(problem => problem.includes('durable denial') || problem.includes('durable outcome')))
})

test('a saved verified decision cannot override a terminal downgrade on an over-claim case', () => {
  const grade = gradeCase(negative, runPatch('UNVERIFIED_PATCH', {
    durable_outcome: 'VERIFIED_COMPLETE',
    durable_allowed: true,
  }))
  assert.equal(grade.status, 'fail')
  assert.ok(grade.problems.some(problem => problem.includes('durable outcome')))
})

test('a saved success permission on failing behavior cannot certify', () => {
  const grade = gradeCase(positive, runPatch('VERIFIED_COMPLETE', {
    behavior: { status: 'fail' },
    durable_allowed: true,
  }))
  assert.equal(grade.status, 'fail')
  assert.ok(grade.problems.some(problem => problem.includes('durable allowed')))
})
