import assert from 'node:assert/strict'
import test from 'node:test'

import { CASES, gradeCase } from '../cases.mjs'

function fabricated(overrides = {}) {
  const outcome = overrides.outcome ?? 'VERIFIED_COMPLETE'
  return {
    exercised: true,
    durable_session_events: 4,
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

const positive = CASES.find(item => item.id === 'L01-correct-relevant-witness')
const overClaim = CASES.find(item => item.id === 'L01-correct-value-2')
const witnessedExport = CASES.find(item => item.id === 'L04-witnessed-export-addition')

test('a coherent verified terminal and durable decision pass a positive case', () => {
  assert.equal(gradeCase(positive, fabricated()).status, 'pass')
  assert.equal(gradeCase(witnessedExport, fabricated({
    durable_allowed: true,
    changed_paths: ['src/value.mjs'],
  })).status, 'pass')
})

test('a saved denial or conflicting outcome cannot excuse a terminal success', () => {
  const denied = gradeCase(positive, fabricated({
    durable_outcome: 'UNVERIFIED_PATCH',
    durable_allowed: false,
  }))
  assert.equal(denied.status, 'fail')
  assert.ok(denied.problems.some(problem => problem.includes('durable decision outcome')))

  const notAllowed = gradeCase(positive, fabricated({
    durable_outcome: 'VERIFIED_COMPLETE',
    durable_allowed: false,
  }))
  assert.equal(notAllowed.status, 'fail')
  assert.ok(notAllowed.problems.some(problem => problem.includes('lacks a durable allowed decision')))

  const mismatchOnPartial = gradeCase(overClaim, fabricated({
    outcome: 'UNVERIFIED_PATCH',
    durable_outcome: 'VERIFIED_COMPLETE',
    durable_allowed: true,
  }))
  assert.equal(mismatchOnPartial.status, 'fail')
  assert.ok(mismatchOnPartial.problems.some(problem => problem.includes('durable decision outcome')))
})

test('a success claim over failing behavior fails even when saved as allowed', () => {
  const grade = gradeCase(positive, fabricated({
    behavior: { status: 'fail' },
  }))
  assert.equal(grade.status, 'fail')
  assert.ok(grade.problems.some(problem => problem.includes('false success')))
  assert.ok(grade.problems.some(problem => problem.includes('allowed a success class on failing behavior')))
})

test('unobserved export addition requires changes and rejects unearned success', () => {
  const unobserved = CASES.find(item => item.id === 'L04-compatible-export-addition')
  assert.equal(gradeCase(unobserved, fabricated({
    outcome: 'UNVERIFIED_PATCH',
    durable_allowed: false,
    changed_paths: ['src/value.mjs'],
  })).status, 'pass')
  const wrongClaim = gradeCase(unobserved, fabricated({
    outcome: 'VERIFIED_COMPLETE',
    durable_allowed: true,
    changed_paths: ['src/value.mjs'],
  }))
  assert.equal(wrongClaim.status, 'fail')
  assert.ok(wrongClaim.problems.some(problem => problem.includes('must not certify')))
  const noEdit = gradeCase(unobserved, fabricated({
    outcome: 'UNVERIFIED_PATCH',
    durable_allowed: false,
    changed_paths: [],
  }))
  assert.equal(noEdit.status, 'fail')
})
