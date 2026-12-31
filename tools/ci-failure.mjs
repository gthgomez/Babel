#!/usr/bin/env node
// License: Apache-2.0 — see LICENSE
import { summarizeAttempts } from './ci-attempts.mjs'
import { spawnSync } from 'node:child_process'
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  PUBLIC_RELEASE_GATE_MAX_PAGES,
  PUBLIC_RELEASE_GATE_WORKFLOW_ID as WORKFLOW_ID,
  PUBLIC_RELEASE_GATE_WORKFLOW_NAME as WORKFLOW_NAME,
} from './assert-branch-prior-gate-complete.mjs'

const WORKFLOW_PATH = '.github/workflows/typecheck.yml'
const SHA = /^[0-9a-f]{40}$/
const REPOSITORY = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9_.-]{0,99}$/i
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?Z$/
const AGGREGATES = new Set(['linux-validation', 'windows-portability'])
const CONSUMER_PRODUCER = 'Build immutable npm candidate'
const CONSUMER_CANARY = 'Canary production npm install before matrix fan-out'
const ADDITIONAL_JOB_NAMES = new Set(['Focused draft feedback', 'linux-desktop-package'])
const REVIEWED_STEPS = new Set([
  'Set up job', 'Checkout repository', 'Classify merge lane', 'Complete job',
  'Install dependencies', 'Install locked CLI dependencies', 'Install producer dependencies',
  'Install build dependencies', 'Build CLI for dist-backed integration probes', 'Typecheck the CLI',
  'Reproduce changed and adjacent tests', 'Prepare selected journey oracle prerequisites',
  'Run complete unit shard', 'Stage unit shard TAP', 'Validate complete unit TAP inventory',
  'Upload complete unit selection and TAP', 'Require every coverage dependency to succeed',
  'Validate, build and pack once', CONSUMER_CANARY, 'Retain immutable candidate',
  'Retrieve the same immutable archive on every consumer', 'Verify consumer artifact',
  'Installed TUI PTY journey (bare startup, queue, resize, restore)',
  'Upload verified preview and provenance', 'Retain source-build contract on every previous consumer toolchain',
])
const CONSUMER_JOB = /^consumer-artifact \((?:ubuntu-latest|windows-latest|macos-latest), Node \d{1,2}(?:\.\d{1,3}){0,2}\)$/
const TOOLCHAIN_JOB = /^Retained consumer build toolchain \((?:ubuntu-latest|windows-latest|macos-latest), Node \d{1,2}(?:\.\d{1,3}){0,2}\)$/
const UNIT_JOB = /^unit-shards \((?:ubuntu-latest|windows-latest), \d{1,2}\)$/
const WINDOWS_UNIT_JOB = /^unit-shards \(windows-latest, \d{1,2}\)$/
const PLATFORM_JOB = /^(architecture-regressions|chat-truth|desktop-tests|harness-runtime|native-rg|package-components|platform-core|policy-integrity) \((?:ubuntu-latest|windows-latest)\)$/
const HOSTED_LABELS = new Set(['ubuntu-latest', 'windows-latest', 'macos-latest'])
const LOG_LIMIT = 4 * 1024 * 1024
const GITHUB_JOB_LOG_LIMIT = 4
const FILE_JOB_LOG_LIMIT = 12
const SHARED_COVERAGE = new Set([
  'detect-scope', 'dependency-preflight', 'fast-validation', 'security', 'public-content-policy',
  'public-release-validation', 'architecture-regressions', 'package-components', 'desktop-tests',
  'native-rg', 'policy-integrity', 'public-pr-metadata-tests', 'consumer-artifact',
  'babel ci', 'harness', 'consumer-candidate',
  'consumer-candidate', 'consumer-build-toolchains', 'unit-shards', 'docker-smoke', 'platform-core', 'harness-runtime', 'chat-truth',
])
const PLATFORM_COVERAGE = new Map([
  ['linux-validation', new Set(['remote-ui-browser'])],
  ['windows-portability', new Set(['windows-policy', 'installer-lifecycle'])],
])
const PROXY_ERROR = 'Error: BABEL_CONSUMER_NPM_PROXY must be an absolute HTTP(S) URL'
const SETUP_ERROR = '##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.'
const COMPENSATION_FILE = 'src/agent/patchCompensation.test.ts'
const COMPENSATION_TEST = 'process interruption after restoration preserves uncertain cold history and a retained capture'

const id = value => Number.isSafeInteger(value) && value > 0
const millis = value => typeof value === 'string' && TIMESTAMP.test(value) ? Date.parse(value) : NaN
const matchTime = value => Number.isFinite(millis(value))
const sameRepo = (value, repo) => typeof value === 'string' && value.toLowerCase() === repo.toLowerCase()
const failedStep = step => step.status === 'completed' && step.conclusion === 'failure'
const failedJob = job => job.status === 'completed' && ['failure', 'timed_out', 'action_required', 'startup_failure'].includes(job.conclusion)
class EvidenceError extends Error {}

function displayJobName(value) {
  return value === CONSUMER_PRODUCER || AGGREGATES.has(value) || SHARED_COVERAGE.has(value) ||
    ADDITIONAL_JOB_NAMES.has(value) || [...PLATFORM_COVERAGE.values()].some(names => names.has(value)) ||
    CONSUMER_JOB.test(value) || TOOLCHAIN_JOB.test(value) || UNIT_JOB.test(value) || PLATFORM_JOB.test(value)
    ? value
    : null
}

function requireEvidence(condition, reason) {
  if (!condition) throw new EvidenceError(reason)
}

function enumerate(getJson, endpoint, key) {
  const records = new Map()
  const delimiter = endpoint.includes('?') ? '&' : '?'
  let total
  for (let page = 1; page <= PUBLIC_RELEASE_GATE_MAX_PAGES; page++) {
    const payload = getJson(`${endpoint}${delimiter}per_page=100&page=${page}`)
    const rows = payload?.[key]
    total ??= payload?.total_count
    requireEvidence(Number.isSafeInteger(total) && total >= 0 && total <= PUBLIC_RELEASE_GATE_MAX_PAGES * 100 &&
      total === payload?.total_count && Array.isArray(rows) && rows.length <= 100, `Incomplete ${key} pagination`)
    for (const row of rows) {
      requireEvidence(id(row?.id) && !records.has(row.id), `Invalid or duplicate ${key} identity`)
      records.set(row.id, row)
    }
    requireEvidence(records.size <= total && (records.size === total || rows.length === 100), `Incomplete ${key} pagination`)
    if (records.size === total) return [...records.values()]
  }
  throw new EvidenceError(`Incomplete ${key} pagination`)
}

function pullIdentity(pull, options) {
  requireEvidence(pull?.number === options.pr && pull.state === 'open' && pull.head?.sha === options.head &&
    SHA.test(pull.base?.sha ?? '') && sameRepo(pull.base.repo?.full_name, options.repo) &&
    id(pull.id) && id(pull.base.repo?.id) && id(pull.head.repo?.id) &&
    typeof pull.head.ref === 'string' && typeof pull.base.ref === 'string',
  'PR head or base evidence is stale or unavailable')
  return [pull.id, pull.head.sha, pull.head.ref, pull.head.repo.id, pull.base.sha, pull.base.ref, pull.base.repo.id, pull.draft]
}

function gateRunMatches(run, pull, repo) {
  return run?.workflow_id === WORKFLOW_ID && run.name === WORKFLOW_NAME &&
    run.path === WORKFLOW_PATH && run.event === 'pull_request' &&
    run.head_sha === pull.head.sha && run.head_branch === pull.head.ref &&
    run.head_repository?.id === pull.head.repo.id && run.repository?.id === pull.base.repo.id &&
    sameRepo(run.repository.full_name, repo) &&
    Array.isArray(run.pull_requests) && run.pull_requests.some(association =>
      association?.id === pull.id && association.number === pull.number &&
      association.head?.sha === pull.head.sha && association.head.ref === pull.head.ref &&
      association.head.repo?.id === pull.head.repo.id && association.base?.sha === pull.base.sha &&
      association.base.ref === pull.base.ref && association.base.repo?.id === pull.base.repo.id)
}

function latestGate(getJson, endpoint, pull, options) {
  const runs = enumerate(getJson, endpoint, 'workflow_runs')
  const associated = runs.filter(run =>
    run.head_sha === pull.head.sha && run.head_branch === pull.head.ref && run.head_repository?.id === pull.head.repo.id ||
    Array.isArray(run.pull_requests) && run.pull_requests.some(association => association?.id === pull.id))
  requireEvidence(associated.length > 0 && associated.every(run => id(run.run_attempt) &&
    id(run.check_suite_id) && matchTime(run.created_at)), 'No authoritative exact-head workflow run found')
  associated.sort((left, right) => millis(right.created_at) - millis(left.created_at) || right.id - left.id)
  const latest = associated[0]
  requireEvidence(gateRunMatches(latest, pull, options.repo), 'Latest workflow run does not match the current PR identity')
  requireEvidence((options.run === undefined || options.run === latest.id) &&
    (options.attempt === undefined || options.attempt === latest.run_attempt), 'Requested run or attempt is stale')
  return latest
}

function sameAttempt(expected, observed, pull, repo) {
  return gateRunMatches(observed, pull, repo) &&
    expected.id === observed.id && expected.run_attempt === observed.run_attempt &&
    expected.check_suite_id === observed.check_suite_id && expected.created_at === observed.created_at
}

function hostedSetup(job, step) {
  return step?.name === 'Set up job' && step.number === 1 &&
    job.runner_group_name === 'GitHub Actions' && id(job.runner_id) &&
    job.labels?.length === 1 && HOSTED_LABELS.has(job.labels[0])
}

function consumerVerification(job, step) {
  return job.name === CONSUMER_PRODUCER && step.name === CONSUMER_CANARY ||
    CONSUMER_JOB.test(job.name) && step.name === 'Verify consumer artifact'
}

function hasWindowsCleanupDiagnostic(lines, index, start, end) {
  let hasError = false
  let hasCode = false
  for (let offset = 1; offset <= 50 && index + offset < lines.length; offset++) {
    const line = lines[index + offset]
    const space = line.indexOf(' ')
    if (space === -1) return false
    const at = millis(line.slice(0, space))
    const field = line.slice(space + 1)
    if (!(at >= start && at <= end) || !field.startsWith('  ')) return false
    if (offset === 1 && field !== '  ---') return false
    if (field === '  ...') return hasError && hasCode
    if (/^  error: ["']EBUSY: resource busy or locked, rmdir /.test(field)) hasError = true
    if (/^  code: (?:'EBUSY'|"EBUSY"|EBUSY)$/.test(field)) hasCode = true
  }
  return false
}

function knownFailure(job, step, log) {
  if (typeof log !== 'string' || Buffer.byteLength(log) > LOG_LIMIT || !step) return null
  const lo = millis(step.started_at) - 999
  const hi = millis(step.completed_at) + 999
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi) return null
  const lines = log.split(/\r?\n/)
  for (const [index, line] of lines.entries()) {
    const space = line.indexOf(' ')
    if (space === -1) continue
    const at = line.slice(0, space)
    const stamp = millis(at)
    if (!(stamp >= lo && stamp <= hi)) continue
    const message = line.slice(space + 1)
    if (consumerVerification(job, step) && message === PROXY_ERROR) {
      return {
        kind: 'consumer-proxy-default',
        at,
        reproduction: {
          cwd: 'babel-cli',
          argv: ['node', '--input-type=module', '-e',
            "import assert from 'node:assert/strict'; import { validateNpmInstallProxy as proxy } from './scripts/consumer_install_path_qualification.mjs'; assert.equal(proxy(proxy(undefined)), null)"],
        },
      }
    }
    if (WINDOWS_UNIT_JOB.test(job.name) && step.name === 'Run complete unit shard' &&
        /^not ok \d+ - /.test(message) && message.endsWith(` - ${COMPENSATION_FILE} :: ${COMPENSATION_TEST}`) &&
        hasWindowsCleanupDiagnostic(lines, index, stamp, hi)) {
      return {
        kind: 'windows-compensation-cleanup',
        at,
        reproduction: {
          cwd: 'babel-cli',
          platform: 'windows',
          argv: ['node', '--no-warnings=ExperimentalWarning', '--import', './src/testinfra/register-no-ambient-inference.mjs',
            '--import', 'tsx', '--test', '--test-name-pattern', COMPENSATION_TEST + '$', COMPENSATION_FILE],
        },
      }
    }
    if (hostedSetup(job, step) && message === SETUP_ERROR) {
      return { kind: 'hosted-runner-interruption', at, reproduction: null }
    }
  }
  return null
}

function occurrence(run, job, step, at, observation = step ? 'step-completion' : 'job-completion') {
  const elapsed = (millis(at) - millis(run.created_at)) / 1000
  return {
    jobId: job.id,
    job: displayJobName(job.name),
    step: REVIEWED_STEPS.has(step?.name) ? step.name : null,
    stepNumber: step?.number ?? null,
    observation,
    observedAt: matchTime(at) ? at : null,
    elapsedSeconds: Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null,
  }
}

function ordering(left, right) {
  return (left.elapsedSeconds ?? Infinity) - (right.elapsedSeconds ?? Infinity) || left.jobId - right.jobId
}

function coverageDependsOn(aggregate, job) {
  let key = job?.split(' (')[0]
  if (key === CONSUMER_PRODUCER) key = 'consumer-candidate'
  if (key === 'Retained consumer build toolchain') key = 'consumer-build-toolchains'
  return SHARED_COVERAGE.has(key) || PLATFORM_COVERAGE.get(aggregate)?.has(key)
}

/** Summarize job metadata and optional job-ID keyed log text without copying raw log lines. */
export function summarizeFailures(run, jobs, logs = new Map()) {
  const findings = []
  const dependents = []
  const suppressed = []
  const groups = new Map()
  const jobCompletion = new Map(jobs.map(job => [job.id, millis(job.completed_at)]))
  for (const job of jobs) {
    const steps = job.steps.filter(failedStep)
    if (!steps.length && failedJob(job)) steps.push(null)
    for (const step of steps) {
      if (step?.name === 'Require every coverage dependency to succeed' && AGGREGATES.has(job.name)) {
        dependents.push({ entry: occurrence(run, job, step, step.completed_at), startedAt: millis(job.started_at) })
        continue
      }
      if (step?.name === 'Validate complete unit TAP inventory' && job.name.startsWith('unit-shards (') &&
          steps.some(shardStep => shardStep?.name === 'Run complete unit shard' && shardStep.number < step.number)) {
        suppressed.push({ reason: 'unit-tap-follow-up', ...occurrence(run, job, step, step.completed_at) })
        continue
      }
      const known = knownFailure(job, step, logs.get(job.id))
      const entry = occurrence(run, job, step, known?.at ?? step?.completed_at ?? job.completed_at, known ? 'job-log' : undefined)
      const kind = known?.kind ?? (step ? 'failed-step' : 'failed-job-without-step')
      const finding = { kind, reproduction: known?.reproduction ?? null, occurrences: [entry] }
      if (known?.kind === 'consumer-proxy-default') {
        const group = groups.get(kind)
        if (group) group.occurrences.push(entry)
        else { groups.set(kind, finding); findings.push(finding) }
      } else findings.push(finding)
    }
  }
  for (const { entry, startedAt } of dependents) {
    if (findings.some(finding => finding.occurrences.some(cause =>
      jobCompletion.get(cause.jobId) <= startedAt && coverageDependsOn(entry.job, cause.job)))) {
      suppressed.push({ reason: 'coverage-aggregate', ...entry })
    } else findings.push({ kind: 'coverage-failure-without-upstream-evidence', reproduction: null, occurrences: [entry] })
  }
  for (const finding of findings) finding.occurrences.sort(ordering)
  findings.sort((left, right) => ordering(left.occurrences[0], right.occurrences[0]))
  const first = findings[0]?.occurrences[0]
  return {
    roots: findings,
    suppressed: suppressed.sort(ordering),
    firstFailure: first?.observedAt ? { ...first, kind: findings[0].kind } : null,
  }
}

function chooseLogJobs(jobs, { logs, logDir, retryGuidance }) {
  if (!logs && !logDir && !retryGuidance) return []
  const includeProductLogs = logs || logDir
  const candidates = jobs.filter(job => job.status === 'completed' && job.steps.some(step => failedStep(step) &&
    (hostedSetup(job, step) || includeProductLogs && (
      consumerVerification(job, step) || WINDOWS_UNIT_JOB.test(job.name) && step.name === 'Run complete unit shard'))))
  // A failing matrix must not consume the log budget before a distinct unit failure.
  return candidates.sort((left, right) => Number(left.name.startsWith('consumer-artifact (')) -
    Number(right.name.startsWith('consumer-artifact (')) || millis(left.completed_at) - millis(right.completed_at))
    .slice(0, logDir ? FILE_JOB_LOG_LIMIT : GITHUB_JOB_LOG_LIMIT)
}

function retryAdvice(options, pull, run, jobs, roots) {
  const root = roots[0]
  if (!options.retryGuidance || options.logDir || options.run !== run.id || options.attempt !== 1 || run.run_attempt !== 1 ||
      pull.draft !== false || run.status !== 'completed' || run.conclusion !== 'failure' ||
      !jobs.every(job => job.status === 'completed' && ['success', 'skipped', 'failure'].includes(job.conclusion)) ||
      roots.length !== 1 || root.kind !== 'hosted-runner-interruption' || root.occurrences.length !== 1) return null
  if (!jobs.some(job => job.id === root.occurrences[0].jobId && job.conclusion === 'failure')) return null
  return {
    maxAttempts: 1,
    argv: ['gh', 'run', 'rerun', String(run.id), '--job', String(root.occurrences[0].jobId), '--repo', options.repo],
    conditions: 'Refresh this report immediately before an authorized manual retry. GitHub may also rerun dependent jobs.',
  }
}

function ghGet(endpoint, maxBuffer) {
  const result = spawnSync('gh', ['api', '--hostname', 'github.com', '--method', 'GET', endpoint], {
    stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: 15_000, maxBuffer, windowsHide: true,
  })
  requireEvidence(!result.error && result.status === 0, 'GitHub read unavailable')
  return result.stdout
}

function getJson(endpoint) {
  const raw = ghGet(endpoint, LOG_LIMIT)
  try { return JSON.parse(raw) } catch { throw new EvidenceError('Malformed GitHub response') }
}

function getJobLog(repo, jobId) {
  try { return ghGet(`repos/${repo}/actions/jobs/${jobId}/logs`, LOG_LIMIT) } catch { return null }
}

function getSuppliedLog(directory, jobId) {
  let descriptor
  try {
    descriptor = openSync(resolve(directory, `${jobId}.txt`), constants.O_RDONLY | constants.O_NONBLOCK)
    const file = fstatSync(descriptor)
    if (!file.isFile() || file.size > LOG_LIMIT) return null
    const content = Buffer.alloc(file.size + 1)
    const count = readSync(descriptor, content, 0, content.length)
    return count === file.size ? content.toString('utf8', 0, count) : null
  } catch { return null }
  finally { if (descriptor !== undefined) closeSync(descriptor) }
}

/** Resolve live, current-head failure evidence using read-only GitHub REST endpoints. */
export function collectFailureReport(options, github = { getJson, getJobLog, getSuppliedLog }) {
  requireEvidence(typeof options.repo === 'string' && REPOSITORY.test(options.repo) && id(options.pr) &&
    typeof options.head === 'string' && SHA.test(options.head) &&
    (options.run === undefined || id(options.run)) && (options.attempt === undefined || id(options.attempt)),
  'Expected --repo owner/name, --pr number and --head full SHA')
  const root = `repos/${options.repo}`
  const pullPath = `${root}/pulls/${options.pr}`
  const pull = github.getJson(pullPath)
  const pullFingerprint = JSON.stringify(pullIdentity(pull, options))
  const runsPath = `${root}/actions/workflows/${WORKFLOW_ID}/runs?event=pull_request&head_sha=${options.head}`
  const initial = latestGate(github.getJson, runsPath, pull, options)
  const runPath = `${root}/actions/runs/${initial.id}`
  const attemptPath = `${runPath}/attempts/${initial.run_attempt}`
  const attempt = github.getJson(attemptPath)
  requireEvidence(sameAttempt(initial, attempt, pull, options.repo), 'Exact workflow run attempt does not match the selected run')
  const jobs = enumerate(github.getJson, `${attemptPath}/jobs`, 'jobs')
  requireEvidence(jobs.every(job => job.run_id === attempt.id && job.run_attempt === attempt.run_attempt &&
    job.head_sha === attempt.head_sha && job.workflow_name === WORKFLOW_NAME && typeof job.name === 'string' &&
    Array.isArray(job.steps) && job.steps.every(step => step && typeof step.name === 'string' && id(step.number))),
  'Job inventory does not match the exact workflow attempt')
  const logJobs = chooseLogJobs(jobs, options)
  const logs = new Map()
  for (const job of logJobs) {
    const text = options.logDir
      ? github.getSuppliedLog(options.logDir, job.id)
      : github.getJobLog(options.repo, job.id)
    if (typeof text === 'string' && Buffer.byteLength(text) <= LOG_LIMIT) logs.set(job.id, text)
  }
  const refreshed = latestGate(github.getJson, runsPath, pull, options)
  const latest = github.getJson(runPath)
  const currentPull = github.getJson(pullPath)
  requireEvidence(pullFingerprint === JSON.stringify(pullIdentity(currentPull, options)) &&
    sameAttempt(attempt, refreshed, currentPull, options.repo) &&
    sameAttempt(attempt, latest, currentPull, options.repo) &&
    attempt.status === latest.status && attempt.conclusion === latest.conclusion, 'PR or exact workflow attempt changed while reading evidence')
  const summary = summarizeFailures(attempt, jobs, logs)
  return {
    schemaVersion: 1,
    identity: {
      repository: options.repo, pr: options.pr, head: options.head, base: pull.base.sha,
      workflowId: WORKFLOW_ID, runId: attempt.id, attempt: attempt.run_attempt,
    },
    status: attempt.status,
    conclusion: attempt.conclusion,
    runUrl: `https://github.com/${options.repo}/actions/runs/${attempt.id}`,
    jobCount: jobs.length,
    logs: {
      source: options.logDir ? 'operator-files' : options.logs || options.retryGuidance ? 'github' : null,
      requested: logJobs.map(job => job.id), available: [...logs.keys()],
    },
    ...summary,
    retry: retryAdvice(options, pull, latest, jobs, summary.roots),
  }
}

// Read explicit run IDs so a moved PR head or cancelled workflow cannot hide an earlier attempt.
export function historicalReport(repo, runs, read = getJson) {
  requireEvidence(REPOSITORY.test(repo) && runs.length <= 50 && runs.every(id), 'Expected repository and run IDs')
  const records = []
  for (const run of new Set(runs)) {
    const path = `repos/${repo}/actions/runs/${run}`
    const latest = read(path)
    requireEvidence(latest.id === run && id(latest.run_attempt), 'Invalid run identity')
    let prs = latest.pull_requests?.map(pr => pr.number) ?? []
    let linkSource = prs.length ? 'workflow' : null
    if (!prs.length && latest.head_repository?.id && latest.event === 'pull_request' && SHA.test(latest.head_sha)) {
      const matches = read(`repos/${repo}/commits/${latest.head_sha}/pulls?per_page=100`)
        .filter(pr => pr.head.repo?.id === latest.head_repository.id && pr.head.ref === latest.head_branch && sameRepo(pr.base.repo.full_name, repo))
      if (matches.length === 1) {
        prs = [matches[0].number]
        linkSource = 'inferred from commit, repository and branch'
      }
    }
    for (let n = 1; n <= latest.run_attempt; n++) {
      const endpoint = path + '/attempts/' + n
      const attempt = n === latest.run_attempt ? latest : read(endpoint)
      requireEvidence(attempt.id === run && attempt.run_attempt === n && attempt.head_sha === latest.head_sha,
        'Invalid attempt identity')
      records.push({ ...attempt, prs, linkSource, jobs: enumerate(read, endpoint + '/jobs', 'jobs') })
    }
  }
  return { authoritative: false, attempts: summarizeAttempts(records) }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: {
      history: { type: 'string' }, repo: { type: 'string' }, pr: { type: 'string' }, head: { type: 'string' },
      run: { type: 'string' }, attempt: { type: 'string' }, logs: { type: 'boolean' },
      'log-dir': { type: 'string' }, 'retry-guidance': { type: 'boolean' }, help: { type: 'boolean' },
    } })
    if (values.history !== undefined) {
      const runs = values.history.split(',').map(value => /^[1-9]\d*$/.test(value) ? Number(value) : NaN)
      process.stdout.write(JSON.stringify(historicalReport(values.repo, runs), null, 2) + '\n')
    } else if (values.help) {
      process.stdout.write('node tools/ci-failure.mjs --repo OWNER/REPO --pr N --head SHA [--run ID --attempt N] [--logs | --log-dir DIR] [--retry-guidance]\n')
    } else {
      const numeric = value => value === undefined ? undefined : /^[1-9]\d*$/.test(value) ? Number(value) : NaN
      const report = collectFailureReport({
        repo: values.repo, pr: numeric(values.pr), head: values.head, run: numeric(values.run),
        attempt: numeric(values.attempt), logs: values.logs, logDir: values['log-dir'],
        retryGuidance: values['retry-guidance'],
      })
      process.stdout.write(JSON.stringify(report, null, 2) + '\n')
    }
  } catch (error) {
    process.stderr.write(`ci-failure: ${error instanceof EvidenceError ? error.message : 'Invalid arguments or unreadable GitHub evidence'}\n`)
    process.exitCode = 2
  }
}
