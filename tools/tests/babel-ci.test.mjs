// License: Apache-2.0 - see LICENSE
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'

import { historicalReport } from '../ci-failure.mjs'
import { summarizeAttempts } from '../ci-attempts.mjs'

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
      const privateNode = id === 'harness' && step.name === 'Install private Linux test toolchain'
      const linuxPtyEvidence = id === 'harness' && step.name === 'Retain Linux PTY setup evidence'
      const expectedCondition = windowsPython ? "runner.os == 'Windows'"
        : privateNode ? "runner.os == 'Linux'"
        : linuxPtyEvidence ? "${{ always() && runner.os == 'Linux' }}" : undefined
      assert.equal(step.if, expectedCondition)
      assert.equal(step['continue-on-error'], undefined)
    }
  }
})

test('Linux checks use the same pinned Node version with verified, privately staged npm', () => {
  const steps = workflow.jobs.harness.steps
  const setup = steps.find(step => step.uses?.startsWith('actions/setup-node@'))
  const privateNode = steps.find(step => step.name === 'Install private Linux test toolchain')
  assert.ok(steps.indexOf(privateNode) > steps.indexOf(setup))
  assert.ok(steps.indexOf(privateNode) < steps.findIndex(step => step.run === 'npm ci --ignore-scripts'))
  const version = setup.with['node-version']
  assert.ok(privateNode.run.includes('https://nodejs.org/dist/v' + version + '/node-v' + version + '-linux-x64.tar.xz'))
  assert.match(privateNode.run, /umask 077/)
  assert.match(privateNode.run, /[0-9a-f]{64}  node\.tar\.xz' \| sha256sum --check -\s+tar -xJf node\.tar\.xz/)
  assert.ok(privateNode.run.includes('echo "$prefix/bin" >> "$GITHUB_PATH"'))
})

test('both platforms provision the native search tool before exercising discovery', () => {
  const steps = workflow.jobs.harness.steps
  const index = steps.findIndex(step => step.run?.includes('install-ci-ripgrep.ps1'))
  assert.ok(index >= 0 && index < steps.findIndex(step => step.run?.includes('test:harness-runtime')))
  const install = steps[index]
  assert.equal(install.if, undefined)
  assert.equal(install.shell, 'pwsh')
  assert.match(install.run, /LOCALAPPDATA 'Programs'.*\$HOME/)
  const script = readFileSync(new URL('tools/install-ci-ripgrep.ps1', root), 'utf8')
  assert.match(script, /Get-FileHash.*SHA256.*-ne \$expected.*throw/)
  assert.match(script, /Add-Content -LiteralPath \$env:GITHUB_PATH -Value \$directory/)
  assert.match(script, /Add-Content -LiteralPath \$env:GITHUB_ENV -Value "BABEL_CI_RIPGREP=\$binary"/)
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

test('a cancelled run retains its failed matrix input independently of the aggregate and later green retry', () => {
  const run = { id: 10, run_attempt: 1, created_at: '2026-01-01T00:00:00Z', name: 'Public Release Gate',
    conclusion: 'cancelled', head_sha: 'a'.repeat(40), prs: [12], workflow_id: 2 }
  const job = { id: 1, run_id: 10, run_attempt: 1, head_sha: run.head_sha, conclusion: 'failure',
    name: 'Harness and installed CLI (ubuntu-latest)', steps: [{ name: 'validate', conclusion: 'failure' }] }
  const aggregate = { ...job, id: 2, name: 'Babel CI' }
  const retry = { ...run, run_attempt: 2, conclusion: 'success' }
  const report = historicalReport('owner/repo', [10,10], path => {
    if (path.endsWith('/10')) return retry
    if (path.endsWith('/attempts/1')) return run
    if (path.includes('/1/jobs?')) return { total_count: 2, jobs: [job, aggregate] }
    if (path.includes('/2/jobs?')) return { total_count: 1, jobs: [{ ...job, run_attempt: 2, id: 3, conclusion: 'success', steps: [] }] }
    assert.fail(path)
  })
  assert.equal(report.authoritative, false)
  assert.equal(report.attempts.length, 2)
  const [first, second] = report.attempts
  assert.deepEqual(first.failedInputs, [1])
  assert.equal(first.aggregate, 'failure')
  assert.equal(first.next.relation, 'same-revision')
  assert.deepEqual(first.jobs[0].failedSteps, ['validate'])
  assert.equal(second.observation, 'missing')
  const changed = { ...run, id: 11, head_sha: 'b'.repeat(40), jobs: [] }
  const partial = { ...run, jobs: [aggregate] }
  const matrix = { ...run, jobs: [{ ...job, steps: [], conclusion: 'cancelled', name: 'Harness (${{ matrix.os }})' }] }
  const observations = summarizeAttempts([changed, partial, matrix, partial])
  assert.deepEqual(observations, summarizeAttempts([matrix, partial, changed]))
  assert.equal(observations[0].next.relation, 'changed-head')
  assert.equal(observations[0].observation, 'unexpanded')
  assert.deepEqual(observations[0].failedInputs, [])
  assert.equal(observations[1].observation, 'no-jobs')
  assert.throws(() => summarizeAttempts([{ ...changed, jobs: [job] }]), /identity/)
})

test('missing roles, skipped work and pending observations remain distinct', () => {
  const names = ['Public source safety', 'Build immutable npm candidate',
    'Harness and installed CLI (ubuntu-latest)', 'Harness and installed CLI (windows-latest)', 'Babel CI']
  const jobs = names.map((name, index) => ({ id: index + 1, name, run_id: 5, head_sha: 'a', run_attempt: 1,
    conclusion: index === 4 ? 'failure' : 'success' }))
  const run = { id: 5, head_sha: 'a', run_attempt: 1, name: 'Public Release Gate', jobs }
  for (const [value, expected] of [[null, 'pending'], ['skipped', 'skipped'], ['cancelled', 'cancelled-input']]) {
    const [result] = summarizeAttempts([{ ...run, jobs: [...jobs.slice(1), { ...jobs[0], conclusion: value }] }])
    assert.equal(result.observation, expected)
    assert.deepEqual(result.failedInputs, [])
    assert.equal(result.aggregate, 'failure')
  }
  assert.deepEqual(summarizeAttempts([{ ...run, jobs: jobs.slice(1) }])[0].missing, [names[0]])
})

test('a later retry follows a changed head and preserves failures inside cancelled jobs', () => {
  const first = { id: 1, run_attempt: 1, head_sha: 'a', created_at: '2026-01-01T01:00:00Z', prs: [4], workflow_id: 1 }
  const second = { ...first, id: 2, head_sha: 'b', created_at: '2026-01-01T01:05:00Z' }
  const retry = { ...first, run_attempt: 2, run_started_at: '2026-01-01T01:10:00Z' }
  const job = { id: 1, run_id: 1, run_attempt: 1, head_sha: 'a', conclusion: 'cancelled', name: 'Check' }
  const bare = { ...first, jobs: [{ ...job, steps: [] }] }
  const full = { ...first, jobs: [{ ...job, steps: [{ number: 2, conclusion: 'failure', name: 'Test' }] }] }
  const result = summarizeAttempts([retry, bare, second, full])
  assert.deepEqual(result, summarizeAttempts([full, second, bare, retry]))
  assert.deepEqual(result.map(row => row.sha), ['a', 'b', 'a'])
  assert.deepEqual(result[0].stepFailures, [1])
  assert.equal(result[0].jobs[0].conclusion, 'cancelled')
  assert.equal(result[0].jobs[0].steps[0].number, 2)
  assert.equal(result[2].next, null)
})

test('a partial refresh cannot hide the only failed step or reopen a cancelled attempt', () => {
  const run = { id: 13, run_attempt: 1, head_sha: 'abc', name: 'Public Release Gate', prs: [12] }
  const job = { id: 19, run_id: 13, run_attempt: 1, head_sha: 'abc', name: 'Build immutable npm candidate', conclusion: 'cancelled' }
  const snapshot = (conclusion, updated_at) => ({ ...run, updated_at, conclusion,
    jobs: [{ ...job, steps: [{ name: 'package', number: 4, conclusion: conclusion ? 'failure' : null }] }] })
  const done = snapshot('cancelled', '2026-01-01T10:00:00Z')
  const partial = snapshot(null, '2026-01-01T10:00:01Z')
  for (const rows of [[done, partial], [partial, done]]) {
    const [attempt] = summarizeAttempts(rows)
    assert.equal(attempt.conclusion, 'cancelled')
    assert.deepEqual(attempt.jobs[0].failedSteps, ['package'])
  }
})
