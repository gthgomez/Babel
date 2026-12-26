import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { resolveLiveSessionAuthority } from './liveSessionBridge.js'
import { assertionWitnessTarget, revalidateAssertionWitnessTarget } from './taskAcceptanceExecutableBinding.js'
import type { AcceptanceRequirementV1 } from './taskContract.js'

const TASK = [
  "Fix formatName(input) so it returns 'Maya'.",
  'Requirements:',
  '- `npm test` must pass.',
].join('\n')

const NATIVE_GREEN = [
  '> test',
  '> node --test test/name.test.mjs',
  '',
  '✔ formats the display name (1.2ms)',
  'ℹ tests 1',
  'ℹ suites 0',
  'ℹ pass 1',
  'ℹ fail 0',
  'ℹ cancelled 0',
  'ℹ skipped 0',
  'ℹ todo 0',
  'ℹ duration_ms 12.3',
  '',
].join('\n')

const PASSING_TEST = [
  "import assert from 'node:assert/strict'",
  "import test from 'node:test'",
  "import { formatName } from '../src/name.js'",
  "const input = 'maya'",
  "test('formats the display name', () => assert.equal(formatName(input), 'Maya'))",
  '',
].join('\n')

function createFixture(content = PASSING_TEST) {
  const root = mkdtempSync(join(tmpdir(), 'babel-assertion-witness-unit-'))
  mkdirSync(join(root, 'src'))
  mkdirSync(join(root, 'test'))
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    type: 'module', scripts: { test: 'node --test test/name.test.mjs' },
  }) + '\n')
  writeFileSync(join(root, 'src/name.js'), "export function formatName(value) { return value[0].toUpperCase() + value.slice(1) }\n")
  writeFileSync(join(root, 'test/name.test.mjs'), content)
  const authority = resolveLiveSessionAuthority({ mode: 'chat', task: TASK, projectRoot: root, projectTestCommands: ['npm test'] })
  const requirement = authority.taskContract.acceptance.find(item =>
    item.verification.target?.startsWith('babel:assertion-witness:v1:'),
  )
  assert.ok(requirement)
  return { root, requirement }
}

function revalidate(root: string, requirement: AcceptanceRequirementV1, stdout = NATIVE_GREEN) {
  return revalidateAssertionWitnessTarget({
    projectRoot: root,
    command: 'npm test',
    criterion: requirement,
    frozenTarget: requirement.verification.target!,
    stdout,
  })
}

test('revalidation accepts a complete native runner report over exact frozen input bytes', () => {
  const { root, requirement } = createFixture()
  try {
    assert.equal(assertionWitnessTarget({ projectRoot: root, command: 'npm test', criterion: requirement, fs: {} }),
      requirement.verification.target)
    assert.equal(revalidate(root, requirement), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('revalidation rejects stale verifier input bytes even with a green runner report', () => {
  const { root, requirement } = createFixture()
  try {
    writeFileSync(join(root, 'test/name.test.mjs'), PASSING_TEST + '\n')
    assert.equal(revalidate(root, requirement), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('revalidation rejects a hand-written TAP footer with no distinct executed cases', () => {
  const { root, requirement } = createFixture()
  try {
    const fake = ['# tests 1', '# suites 0', '# pass 1', '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0', ''].join('\n')
    assert.equal(revalidate(root, requirement, fake), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('revalidation rejects a missing test case in the runner report', () => {
  const { root, requirement } = createFixture()
  try {
    const partial = NATIVE_GREEN.replace('✔ formats the display name (1.2ms)', '')
    assert.equal(revalidate(root, requirement, partial), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('revalidation rejects a different command identity', () => {
  const { root, requirement } = createFixture()
  try {
    assert.equal(revalidateAssertionWitnessTarget({
      projectRoot: root,
      command: 'node --test test/name.test.mjs',
      criterion: requirement,
      frozenTarget: requirement.verification.target!,
      stdout: NATIVE_GREEN.replace('> test\n> node --test test/name.test.mjs\n', ''),
    }), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
