// License: Apache-2.0 - see LICENSE
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'

const root = new URL('../../', import.meta.url)
const source = readFileSync(new URL('.github/workflows/typecheck.yml', root), 'utf8')
const { load } = createRequire(new URL('babel-cli/package.json', root))('js-yaml')
const workflow = load(source)
const requiredJobs = ['security', 'consumer-candidate', 'harness']
const gate = workflow.jobs['babel-ci']

test('Babel CI is the sole uniquely named, always evaluated result', () => {
  assert.equal(Object.values(workflow.jobs).filter(job => job.name === 'Babel CI').length, 1)
  assert.equal(gate.name, 'Babel CI')
  assert.equal(gate.if, '${{ always() }}')
  assert.deepEqual(gate.needs, requiredJobs)
  assert.equal(gate['continue-on-error'], undefined)
  assert.deepEqual(workflow.on, { pull_request: null, push: { branches: ['main'] } })
  assert.deepEqual(workflow.permissions, { contents: 'read' })
  assert.doesNotMatch(source, /pull_request_target|\bsecrets\.|\bRequireSupplementalPolicy\b|\bGITHUB_TOKEN\b/)
  for (const id of [...requiredJobs, 'babel-ci']) {
    const job = workflow.jobs[id]
    if (id !== 'babel-ci') assert.equal(job.if, undefined)
    assert.equal(job['continue-on-error'], undefined)
    for (const step of job.steps) {
      const windowsPython = id === 'harness' && step.uses?.startsWith('actions/setup-python@')
      const linuxPtyEvidence = id === 'harness' && step.name === 'Retain Linux PTY setup evidence'
      const expectedCondition = windowsPython ? "runner.os == 'Windows'"
        : linuxPtyEvidence ? "${{ always() && runner.os == 'Linux' }}" : undefined
      assert.equal(step.if, expectedCondition)
      assert.equal(step['continue-on-error'], undefined)
    }
  }
})

test('mandatory job commands cover product, artifact and security contracts', () => {
  assert.deepEqual(workflow.jobs.harness.strategy.matrix.os, ['ubuntu-latest', 'windows-latest'])
  assert.equal(workflow.jobs.harness.strategy['fail-fast'], false)
  const commands = id => workflow.jobs[id].steps.map(step => step.run).filter(Boolean).join('\n')
  for (const command of ['check-public-content-policy.ps1', 'run-public-secret-scan.ps1', '-RequireExternalScanner']) {
    assert.ok(commands('security').includes(command), command)
  }
  for (const command of ['npm run typecheck', 'npm run package:release']) {
    assert.ok(commands('consumer-candidate').includes(command), command)
  }
  assert.equal(workflow.jobs.harness.steps.find(step => step.uses?.startsWith('actions/setup-python@')).with['python-version'], '3.12')
  for (const command of ['--test src/sandbox.test.ts', 'npm run test:harness-runtime', 'npm run test:chat-truth',
    '--test src/ui/shell/shellHost.test.ts', 'npm run test:consumer-artifact']) {
    assert.ok(commands('harness').includes(command), command)
  }
})

const expectedEnv = {
  SECURITY_RESULT: 'success',
  CANDIDATE_RESULT: 'success',
  HARNESS_RESULT: 'success',
}
function runGate(overrides) {
  assert.equal(gate.steps.length, 1)
  const step = gate.steps[0]
  assert.equal(step.shell, 'bash')
  assert.deepEqual(step.env, {
    SECURITY_RESULT: '${{ needs.security.result }}',
    CANDIDATE_RESULT: '${{ needs.consumer-candidate.result }}',
    HARNESS_RESULT: '${{ needs.harness.result }}',
  })
  const result = spawnSync('bash', ['-e', '-c', step.run], {
    env: { ...process.env, ...expectedEnv, ...overrides },
    encoding: 'utf8',
  })
  assert.ifError(result.error)
  return result
}

test('aggregate passes when every mandatory job passed', () => {
  const result = runGate({})
  assert.equal(result.status, 0, result.stderr)
})

for (const key of Object.keys(expectedEnv)) {
  for (const value of ['failure', 'cancelled', 'skipped', '']) {
    test(`aggregate rejects ${key}=${JSON.stringify(value)}`, () => {
      const result = runGate({ [key]: value })
      assert.notEqual(result.status, 0)
    })
  }
}
