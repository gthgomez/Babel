// License: Apache-2.0 — see LICENSE
import assert from 'node:assert/strict'
import { test } from 'node:test'

let collectFailureReport, summarizeFailures
try {
  ({ collectFailureReport, summarizeFailures } = await import('../ci-failure.mjs'))
} catch (error) {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
}

const repo = 'gthgomez/Babel'
const head = 'a'.repeat(40)
const base = 'b'.repeat(40)
const at = seconds => `2026-11-27T13:00:${String(seconds).padStart(2, '0')}Z`
const owner = { id: 1195300304, full_name: repo }
const pr = {
  id: 903, number: 591, state: 'open', draft: false,
  head: { sha: head, ref: 'codex/repair', repo: owner },
  base: { sha: base, ref: 'main', repo: owner },
}
const association = {
  id: pr.id, number: pr.number, head: pr.head, base: pr.base,
}
const run = {
  id: 46004826999, workflow_id: 258744217, name: 'Public Release Gate',
  path: '.github/workflows/typecheck.yml', event: 'pull_request', check_suite_id: 33,
  head_sha: head, head_branch: pr.head.ref, head_repository: owner, repository: owner,
  run_attempt: 1, pull_requests: [association], status: 'completed', conclusion: 'failure',
  created_at: at(0), run_started_at: at(0),
}
const input = { repo, pr: pr.number, head, run: run.id, attempt: 1 }

function step(name, seconds, number = 3) {
  return { name, number, started_at: at(seconds - 1), completed_at: at(seconds), status: 'completed', conclusion: 'failure' }
}

function job(id, name, steps, extra = {}) {
  return {
    id, name, run_id: run.id, run_attempt: 1, head_sha: head, workflow_name: 'Public Release Gate',
    status: 'completed', conclusion: 'failure', created_at: at(1), started_at: at(2),
    completed_at: at(steps.length ? Number(steps.at(-1).completed_at.slice(17, 19)) + 1 : 55), steps, labels: ['ubuntu-latest'],
    runner_group_name: 'GitHub Actions', runner_id: 103,
    ...extra,
  }
}

const proxyText = '2026-11-27T13:00:11.200Z Error: BABEL_CONSUMER_NPM_PROXY must be an absolute HTTP(S) URL'
const setupText = '2026-11-27T13:00:04.100Z ##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.'
const consumerName = 'consumer-artifact (ubuntu-latest, Node 24)'
const consumer = job(101, consumerName, [step('Verify consumer artifact', 12)])
const secondConsumer = job(102, 'consumer-artifact (macos-latest, Node 24)', [step('Verify consumer artifact', 14)])
const unit = job(103, 'unit-shards (windows-latest, 1)', [
  { ...step('Run complete unit shard', 40), started_at: at(22) },
  step('Validate complete unit TAP inventory', 42, 4),
])
const aggregate = job(104, 'windows-portability', [step('Require every coverage dependency to succeed', 50)], { started_at: at(49) })
const setup = job(105, 'platform-core (ubuntu-latest)', [step('Set up job', 5, 1)])

function githubFixture({ jobs = [setup, aggregate], runs = [run], detail = run, latest = detail,
  refreshedPr = pr, log = setupText, reportedJobs = jobs.length } = {}) {
  let pullReads = 0
  return {
    getJson(endpoint) {
      const root = `repos/${repo}`
      if (endpoint === `${root}/pulls/591`) return pullReads++ === 0 ? pr : refreshedPr
      if (endpoint.startsWith(`${root}/actions/workflows/258744217/runs?`)) {
        return { total_count: runs.length, workflow_runs: runs }
      }
      if (endpoint === `${root}/actions/runs/${run.id}`) return latest
      if (endpoint === `${root}/actions/runs/${run.id}/attempts/${detail.run_attempt}`) return detail
      if (endpoint.startsWith(`${root}/actions/runs/${run.id}/attempts/${detail.run_attempt}/jobs?`)) {
        return { total_count: reportedJobs, jobs }
      }
      throw new Error('unexpected fixture endpoint')
    },
    getJobLog() { return log },
  }
}

test('groups only confirmed matrix causes and retains a separate Windows failure', () => {
  assert.equal(typeof summarizeFailures, 'function', 'failure summarizer is missing')
  const windowsText = [
    '2026-11-27T13:00:26.500Z not ok 286 - src/agent/patchCompensation.test.ts :: process interruption after restoration preserves uncertain cold history and a retained capture',
    '2026-11-27T13:00:26.501Z   ---',
    "2026-11-27T13:00:26.501Z   error: \"EBUSY: resource busy or locked, rmdir 'local-fixture'\"",
    "2026-11-27T13:00:26.502Z   code: 'EBUSY'",
    '2026-11-27T13:00:26.503Z   ...',
  ].join('\n')
  const result = summarizeFailures(run, [aggregate, unit, secondConsumer, consumer], new Map([
    [101, proxyText + '\nexample-raw-output-never-returned'], [102, proxyText.replace('11.200', '13.200')], [103, windowsText],
  ]))
  assert.deepEqual(result.roots.map(root => [root.kind, root.occurrences.map(entry => entry.jobId)]), [
    ['consumer-proxy-default', [101, 102]],
    ['windows-compensation-cleanup', [103]],
  ])
  assert.equal(result.firstFailure.observedAt, '2026-11-27T13:00:11.200Z')
  assert.equal(result.firstFailure.elapsedSeconds, 11.2)
  assert.deepEqual(result.suppressed.map(entry => entry.reason).sort(), ['coverage-aggregate', 'unit-tap-follow-up'])
  assert.equal(result.roots[0].reproduction.argv[0], 'node')
  assert.equal(result.roots[1].reproduction.platform, 'windows')
  assert.equal(result.roots[1].reproduction.argv.at(-1), 'src/agent/patchCompensation.test.ts')
  assert.doesNotMatch(JSON.stringify(result), /example-raw-output|local-fixture/)
})

test('plain job metadata exposes a completed failed step in a still-running job', () => {
  assert.equal(typeof summarizeFailures, 'function', 'failure summarizer is missing')
  const inProgress = { ...consumer, status: 'in_progress', conclusion: null, completed_at: null }
  const result = summarizeFailures({ ...run, status: 'in_progress', conclusion: null }, [inProgress, secondConsumer])
  assert.deepEqual(result.roots.map(root => root.kind), ['failed-step', 'failed-step'])
  assert.equal(result.firstFailure.observedAt, at(12))
  assert.equal(result.roots[0].reproduction, null)
})

test('retains a dependent coverage failure when no upstream evidence is visible', () => {
  assert.equal(typeof summarizeFailures, 'function', 'failure summarizer is missing')
  const result = summarizeFailures(run, [aggregate])
  assert.equal(result.roots[0].kind, 'coverage-failure-without-upstream-evidence')
  assert.deepEqual(result.suppressed, [])
  const unrelated = job(106, 'linux-desktop-package', [step('Package Linux desktop', 40)])
  assert.equal(summarizeFailures(run, [aggregate, unrelated]).roots.length, 2)
})

test('requires a current PR head and rejects newer run or attempt changes', () => {
  assert.equal(typeof collectFailureReport, 'function', 'live failure collector is missing')
  const newerRun = { ...run, id: run.id + 1, created_at: at(1) }
  const cases = [
    [input, { latest: { ...run, run_attempt: 2 } }, /changed|stale/i],
    [input, { refreshedPr: { ...pr, head: { ...pr.head, sha: base } } }, /changed|stale/i],
    [input, { runs: [run, newerRun] }, /changed|stale/i],
    [input, { runs: [run, { ...newerRun, pull_requests: [] }] }, /workflow|run/i],
    [input, { runs: [{ ...run, event: 'pull_request_target' }] }, /workflow|run/i],
    [input, { detail: { ...run, path: '.github/workflows/other.yml' } }, /workflow|run/i],
    [input, { jobs: [{ ...setup, head_sha: base }] }, /job/i],
    [input, { reportedJobs: 4 }, /incomplete/i],
  ]
  for (const [selection, overrides, error] of cases) {
    assert.throws(() => collectFailureReport(selection, githubFixture(overrides)), error)
  }
})

test('one explicit native retry is advisory for an unambiguous hosted setup interruption', () => {
  assert.equal(typeof collectFailureReport, 'function', 'live failure collector is missing')
  const snapshot = githubFixture()
  assert.equal(collectFailureReport(input, snapshot).retry, null)
  const report = collectFailureReport({ ...input, retryGuidance: true }, snapshot)
  assert.equal(report.roots[0].kind, 'hosted-runner-interruption')
  assert.equal(report.retry.maxAttempts, 1)
  assert.deepEqual(report.retry.argv, ['gh', 'run', 'rerun', String(run.id), '--job', '105', '--repo', repo])
  assert.deepEqual(report.identity, { repository: repo, pr: pr.number, head, base, workflowId: run.workflow_id, runId: run.id, attempt: 1 })
})

test('denies retry when failure evidence is unavailable, ambiguous, user-named, or already retried', () => {
  assert.equal(typeof collectFailureReport, 'function', 'live failure collector is missing')
  const selected = { ...input, retryGuidance: true }
  const secondAttempt = { ...run, run_attempt: 2 }
  for (const overrides of [
    { log: null },
    { log: '2026-11-27T13:00:05Z ##[error]npm ETIMEDOUT' },
    { jobs: [setup, consumer] },
    { jobs: [{ ...setup, steps: [step('Set up job', 5, 3)] }] },
    { jobs: [{ ...setup, runner_group_name: 'Self-hosted' }] },
    { jobs: [setup, { ...consumer, status: 'in_progress', conclusion: null, steps: [] }] },
  ]) {
    assert.equal(collectFailureReport(selected, githubFixture(overrides)).retry, null)
  }
  const retried = githubFixture({
    runs: [secondAttempt], detail: secondAttempt, latest: secondAttempt,
    jobs: [{ ...setup, run_attempt: 2 }, { ...aggregate, run_attempt: 2 }],
  })
  assert.equal(collectFailureReport({ ...selected, attempt: 2 }, retried).retry, null)
})

test('operator-supplied log text improves diagnosis but cannot authorize retry', () => {
  assert.equal(typeof collectFailureReport, 'function', 'live failure collector is missing')
  const report = collectFailureReport({ ...input, retryGuidance: true, logDir: 'evidence' }, {
    ...githubFixture({ jobs: [consumer, setup, aggregate], log: null }),
    getSuppliedLog(dir, jobId) { return dir === 'evidence' && jobId === 101 ? proxyText : setupText },
  })
  assert.deepEqual(report.roots.map(root => root.kind), ['hosted-runner-interruption', 'consumer-proxy-default'])
  assert.equal(report.logs.source, 'operator-files')
  assert.deepEqual(report.logs.available, [105, 101])
  assert.equal(report.retry, null)
})

test('recognizes a producer canary failure when the consumer matrix never runs', () => {
  const candidate = job(107, 'Build immutable npm candidate',
    [step('Canary production npm install before matrix fan-out', 12)])
  const report = collectFailureReport({ ...input, logs: true }, githubFixture({
    jobs: [candidate, aggregate], log: proxyText,
  }))
  assert.deepEqual(report.roots.map(root => root.kind), ['consumer-proxy-default'])
  assert.equal(report.roots[0].occurrences[0].jobId, 107)
  assert.equal(report.suppressed[0].reason, 'coverage-aggregate')
  assert.equal(report.retry, null)
})

test('redacts unrecognized PR-authored names while retaining job and step identifiers', () => {
  const report = summarizeFailures(run, [
    job(108, 'token shaped example-credentials', [step('Check C:/local/private-fixture', 14)]),
  ])
  const evidence = report.firstFailure
  assert.equal(evidence.job, null)
  assert.equal(evidence.step, null)
  assert.equal(evidence.jobId, 108)
  assert.equal(evidence.stepNumber, 3)
  assert.doesNotMatch(JSON.stringify(report), /example-credentials|local\/private-fixture/)
})

test('retains an aggregate failure if the matching job finished after it started', () => {
  const earlier = { ...aggregate, started_at: at(5) }
  const summary = summarizeFailures(run, [consumer, earlier])
  assert.equal(summary.roots.length, 2)
  assert.deepEqual(summary.suppressed, [])
})

test('Windows classification requires its matching TAP diagnostic within the same step', () => {
  const title = 'not ok 286 - src/agent/patchCompensation.test.ts :: process interruption after restoration preserves uncertain cold history and a retained capture'
  const lines = [
    '  ---',
    '  error: "EBUSY: resource busy or locked, rmdir temp-fixture"',
    "  code: 'EBUSY'",
    '  ...',
  ]
  function log(first, diagnostics) {
    return [`2026-11-27T13:00:26Z ${title}`, ...diagnostics.map(line => `2026-11-27T13:00:${first}Z ${line}`)].join('\n')
  }
  for (const text of [
    log(26, ['  ---', '  ...', 'not ok 287 - another test', ...lines]),
    log(42, lines),
    log(26, lines.slice(0, -1)),
  ]) {
    const report = summarizeFailures(run, [unit], new Map([[103, text]]))
    assert.equal(report.roots[0].kind, 'failed-step')
    assert.equal(report.roots[0].reproduction, null)
  }
})
