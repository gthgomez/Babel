// License: Apache-2.0
// Historical observations only. The required check is the workflow's Babel CI job.
const prerequisites = [
  'Public source safety', 'Build immutable npm candidate',
  'Harness and installed CLI (ubuntu-latest)', 'Harness and installed CLI (windows-latest)',
]

// Partial refreshes can omit a terminal result even after it was observed.
function combineJob(old, job) {
  if (!old) return job
  const result = old.conclusion && !job.conclusion ? old : job
  if (!old.steps && !job.steps) return result
  const steps = new Map()
  for (const step of [...(old.steps ?? []), ...(job.steps ?? [])]) {
    const key = step.number ?? step.name
    const prior = steps.get(key)
    if (prior && (prior.name !== step.name ||
        (prior.conclusion && step.conclusion && prior.conclusion !== step.conclusion)))
      throw new Error('Conflicting step observations')
    if (!prior?.conclusion || step.conclusion) steps.set(key, step)
  }
  return { ...result, steps: [...steps.values()].sort((a, b) => (a.number ?? 0) - (b.number ?? 0)) }
}

/** Combine snapshots without erasing failures when the same run is retried. */
export function summarizeAttempts(rows) {
  const attempts = new Map()
  for (const row of rows) {
    const key = row.id + ':' + row.run_attempt
    const prior = attempts.get(key)
    const latest = !prior || (row.conclusion && !prior.conclusion) ||
      (row.conclusion === prior.conclusion && row.updated_at > prior.updated_at) ? row : prior
    if (prior && prior.head_sha !== row.head_sha) throw new Error('Conflicting run identity')
    if (prior?.conclusion && row.conclusion && prior.conclusion !== row.conclusion)
      throw new Error('Conflicting attempt conclusions')
    const jobs = prior?.jobs ?? new Map()
    for (const job of row.jobs ?? []) {
      if (job.run_id !== row.id || job.run_attempt !== row.run_attempt || job.head_sha !== row.head_sha)
        throw new Error('Mismatched job identity')
      const old = jobs.get(job.id)
      if (old?.conclusion && job.conclusion && old.conclusion !== job.conclusion)
        throw new Error('Conflicting job conclusions')
      jobs.set(job.id, combineJob(old, job))
    }
    attempts.set(key, { ...latest, jobs, prs: latest.prs ?? latest.pull_requests?.map(pr => pr.number) ?? [] })
  }
  const started = row => row.run_started_at ?? [...row.jobs.values()].map(job => job.started_at).filter(Boolean).sort()[0]
    ?? (row.run_attempt === 1 ? row.created_at : undefined)
  const sorted = [...attempts.values()].sort((a,b) =>
    (started(a) ?? 'unknown').localeCompare(started(b) ?? 'unknown') || a.id - b.id || a.run_attempt - b.run_attempt)
  return sorted.map((row, index) => {
    const jobs = [...row.jobs.values()].sort((a,b) => a.id - b.id).map(job => ({
      id: job.id, name: job.name, status: job.status ?? null, conclusion: job.conclusion,
      os: /\((ubuntu-latest|windows-latest)\)/.exec(job.name)?.[1] ?? null,
      started: job.started_at, finished: job.completed_at, url: job.html_url,
      steps: job.steps?.map(({ name, number, status, conclusion, started_at, completed_at }) =>
        ({ name, number, status, conclusion, started_at, completed_at })) ?? null,
      failedSteps: job.steps?.filter(step => step.conclusion === 'failure').map(step => step.name) ?? null,
    }))
    const aggregate = jobs.find(job => job.name === 'Babel CI')
    const inputs = jobs.filter(job => job.name !== 'Babel CI')
    const missing = row.name === 'Public Release Gate'
      ? [...prerequisites, 'Babel CI'].filter(name => !jobs.some(job => job.name === name)) : []
    const prs = row.prs
    const next = sorted.slice(index + 1).find(other => other.id === row.id || (started(row) && started(other) &&
      (other.workflow_id === row.workflow_id && other.event === row.event &&
        other.prs.some(pr => prs.includes(pr)))))
    const failed = inputs.filter(job => ['failure', 'timed_out', 'startup_failure', 'action_required'].includes(job.conclusion))
    const stepFailures = inputs.filter(job => job.failedSteps?.length).map(job => job.id)
    const observation = failed.length ? 'failed-input'
      : stepFailures.length ? 'failed-step'
      : !jobs.length ? 'no-jobs'
      : jobs.some(job => job.name.includes('matrix.os')) ? 'unexpanded'
      : row.status && row.status !== 'completed' ? 'pending'
      : missing.length ? 'missing'
      : jobs.some(job => !job.conclusion) ? 'pending'
      : inputs.some(job => job.conclusion === 'skipped') ? 'skipped'
      : inputs.some(job => job.conclusion === 'cancelled') ? 'cancelled-input'
      : 'observed'
    return {
      run: row.id, attempt: row.run_attempt, sha: row.head_sha, prs, workflow: row.name,
      started: started(row) ?? null, stepFailures, association: row.linkSource ?? null,
      status: row.status, conclusion: row.conclusion, created: row.created_at, updated: row.updated_at,
      url: row.html_url, observation, missing, failedInputs: failed.map(job => job.id),
      aggregate: aggregate?.conclusion ?? null, jobs,
      next: next ? { run: next.id, attempt: next.run_attempt, sha: next.head_sha,
        relation: row.head_sha === next.head_sha ? 'same-revision' : 'changed-head' } : null,
    }
  })
}
