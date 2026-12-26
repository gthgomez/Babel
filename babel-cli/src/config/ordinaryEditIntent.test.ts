import assert from 'node:assert/strict'
import { test } from 'node:test'

import { resolveTaskShape } from './chatTaskClass.js'
import { classifyChatTaskIntent } from '../agent/chatEngineTaskIntent.js'

test('ordinary paraphrased edit requests stay on the mutating path', () => {
  const requests = [
    'Could you tweak src/rates.mjs so the tax rate comes out to 0.08 instead of 0.075? Make sure `npm test` passes and keep the public API intact.',
    'Please set the tax rate in src/rates.mjs to 0.08; keep the public API unchanged; `npm test` must pass.',
    'Adjust src/rates.mjs so taxRate is 0.08.',
  ]
  for (const request of requests) {
    assert.notEqual(resolveTaskShape(request).operation, 'READ_ONLY', request)
    assert.equal(classifyChatTaskIntent(request), 'execute', request)
  }
})

test('informational and no-edit requests remain read-only', () => {
  const readOnly = [
    'What does the tax rate constant in src/rates.mjs equal? Only inspect; do not modify files.',
    'Explain the set of exports in src/rates.mjs.',
    'Review the tax rate settings without changing any files.',
  ]
  for (const request of readOnly) {
    assert.equal(resolveTaskShape(request).operation, 'READ_ONLY', request)
    assert.equal(classifyChatTaskIntent(request), 'explain', request)
  }
})
