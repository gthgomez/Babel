import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('Go Plan recovery keeps the failed run identity and its dispatch receipts', async t => {
  const fixture = mkdtempSync(join(tmpdir(), 'babel-plan-go-terminal-'))
  const projectRoot = join(fixture, 'project')
  const runsDir = join(fixture, 'runs')
  mkdirSync(projectRoot)
  const environment = {
    BABEL_STATE_DIR: fixture,
    BABEL_RUNS_DIR: runsDir,
    BABEL_OPENCODE_GO_API_KEY: 'fixture-go-key',
  }
  const previous = Object.keys(environment).map(key => [key, process.env[key]] as const)
  Object.assign(process.env, environment)
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(fixture, { recursive: true, force: true })
  })
  const { updateUserSettings } = await import('../../config/userSettings.js')
  const { buildRecoveryAssessment } = await import('../../services/recovery.js')
  const { resumeExecution } = await import('../../services/resumeExecution.js')
  const { runPlanLane } = await import('./planLane.js')
  const modelId = 'deepseek-v4.1-flash'
  updateUserSettings({ connections: { fixture: { id: 'fixture', provider: 'opencode-go', model: modelId } } })

  for (const [status, code, advice] of [
    [401, 'AUTH_FAILURE', /check.*API key/i],
    [404, 'MODEL_UNAVAILABLE', /choose.*available.*model/i],
    [429, 'GO_QUOTA_EXHAUSTED', /check.*quota.*rate limit/i],
  ] as const) {
    await t.test(`HTTP ${status}`, async scenario => {
      const stages: string[] = []
      scenario.mock.method(globalThis, 'fetch', async (url: string, request: RequestInit) => {
        assert.equal(url, 'https://opencode.ai/zen/go/v1/chat/completions')
        const body = JSON.parse(String(request.body))
        assert.equal(body.model, modelId)
        const isDiscovery = JSON.stringify(body.messages).includes('# Babel Lite Read-Only Discovery')
        stages.push(isDiscovery ? 'discovery' : 'planning')
        if (!isDiscovery) return new Response('{}', { status })
        const chunk = {
          model: modelId,
          choices: [{ index: 0, delta: { content: JSON.stringify({
            actions: [{ type: 'finish', summary: 'Mock discovery complete.', verification: [] }],
          }) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
        }
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        })
      })
      let runDir: string | undefined
      await assert.rejects(runPlanLane({
        task: 'Plan a small change.',
        model: `connection/fixture/${modelId}`,
        projectRoot,
        freshOpenCodeGoReadTask: true,
      }), error => {
        assert.ok(error instanceof Error)
        assert.match(error.message, advice)
        assert.ok('runDir' in error && typeof error.runDir === 'string')
        runDir = error.runDir
        return true
      })
      assert.ok(runDir)
      for (const run of [runDir, 'latest']) {
        const recovery = buildRecoveryAssessment({ run, runsDir })
        assert.equal(recovery.run_dir, runDir)
        assert.equal(recovery.classification, 'requires_user_decision')
        assert.equal(recovery.failed_command, 'plan')
        assert.equal(recovery.failure_code, code)
        assert.equal(recovery.retryable, false)
        assert.match(recovery.reason, advice)
        assert.match(recovery.next_command ?? '', /--inspect-only$/)
        const resume = await resumeExecution({ run })
        assert.equal(resume.status, 'RESUME_NOT_RESUMABLE')
        assert.equal(resume.action, null)
        assert.match(resume.reason, advice)
      }
      assert.deepEqual(stages, ['discovery', 'planning'])
      const ledger = JSON.parse(readFileSync(join(runDir, 'cost_ledger.json'), 'utf8'))
      assert.deepEqual(ledger.entries.map((entry: { prompt_tokens: number | null }) => entry.prompt_tokens), [12, null])
      assert.equal(ledger.entries[1].estimated_cost_usd, null)
      assert.equal(ledger.entries[1].cost_precision, 'unknown')
    })
  }
})
