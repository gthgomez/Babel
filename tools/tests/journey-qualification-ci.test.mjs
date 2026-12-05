// License: Apache-2.0 — see LICENSE
import assert from 'node:assert/strict'
import test from 'node:test'
import { reviewedSkip } from '../../babel-cli/scripts/required_skip_policy.mjs'

const oracle = 'src/eval/harness-journey-oracle.test.ts'
const html = 'src/eval/harness-journey-html.test.ts'

test('Linux-container exclusions bind only the four exact Windows unit resource qualifications', () => {
  const records = [
    { name: 'pinned isolated code grader measures actual values; exit-zero is not a verdict', reason: 'Isolated code qualification requires an explicitly selected local pinned image' },
    ...['candidate stdout cannot impersonate captured function values', 'captured added production helpers remain available to isolated grading', 'measurement accepts only primitives without exposing host constructors or thenable callbacks']
      .map(name => ({ name, reason: 'Requires the explicitly selected local pinned image' })),
  ]
  for (const record of records) {
    const bound = { path: oracle, ...record }
    assert.ok(reviewedSkip(bound, 'win32', 'unit', true))
    for (const platform of ['linux', 'darwin']) assert.equal(reviewedSkip(bound, platform, 'unit', true), null)
    for (const suite of ['chat-truth', 'harness-runtime']) assert.equal(reviewedSkip(bound, 'win32', suite, true), null)
    for (const change of [{ path: html }, { name: 'different control' }, { reason: 'optional' }]) assert.equal(reviewedSkip({ ...bound, ...change }, 'win32', 'unit', true), null)
  }
  assert.equal(reviewedSkip({ path: 'src/agent/chatStackCompile.test.ts', name: 'does not follow an in-project instruction symlink into a credential store', reason: 'File symlink creation unavailable on this Windows host; real symlink rejection remains unqualified here' }, 'win32', 'chat-truth', true), null)
})
