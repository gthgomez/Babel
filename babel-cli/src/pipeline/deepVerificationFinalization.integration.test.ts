import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import type { ToolCallLog } from '../schemas/agentContracts.js'
import { isSyntheticProviderFixtureReady, prepareSyntheticProviderFixture, removeSyntheticProviderFixture,
  summarizeSyntheticProviderOutput } from '../testinfra/synthetic-provider-fixture.mjs'

if (!isSyntheticProviderFixtureReady()) {
  test('Deep evidence-plan verification finalizes actual files and processes in an isolated provider fixture', async t => {
    const fixture = prepareSyntheticProviderFixture()
    t.after(() => removeSyntheticProviderFixture(fixture.root))
    const child = spawn(process.execPath, ['--import', new URL('../testinfra/synthetic-provider-fixture.mjs', import.meta.url).href,
      '--import', import.meta.resolve('tsx'), '--test', '--test-reporter=tap', fileURLToPath(import.meta.url)],
    { cwd: fixture.cwd, env: fixture.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', chunk => { output += String(chunk) })
    child.stderr.on('data', chunk => { output += String(chunk) })
    const code = await new Promise<number>(resolve => { child.once('error', () => resolve(1)); child.once('close', value => resolve(value ?? 1)) })
    t.diagnostic(summarizeSyntheticProviderOutput(output, code))
    for (const line of output.split('\n').filter(line => /^not ok \d+ - |^# DEEP_VERIFICATION_FINALIZATION /.test(line))) t.diagnostic(line)
    assert.equal(code, 0, 'full Deep finalization must preserve actual checking and bounded proof')
  })
} else {
  process.env['BABEL_LIVE'] = 'true'
  process.env['BABEL_DRY_RUN'] = 'false'
  process.env['BABEL_EXECUTION_PROFILE'] = 'host_native'
  process.env['BABEL_DESKTOP_PROVIDER'] = 'openrouter'
  process.env['BABEL_DESKTOP_MODEL_ROUTE'] = 'glm-5.3-flash'
  const { EvidenceBundle } = await import('../evidence.js')
  const { OrchestratorManifestSchema, SwePlanSchema } = await import('../schemas/agentContracts.js')
  const { _runBabelPipelineInternal } = await import('../pipeline.js')
  const { withPipelineModelRoute } = await import('../execute.js')
  const { withWorkspaceTrust, authorizeWorkspaceExecution } = await import('../config/workspaceTrust.js')
  const { withExecutionPolicyChoice } = await import('../config/executionPolicySelection.js')
  const { buildRunResultPayload } = await import('../cli/structuredOutput.js')
  const { buildEvidenceReportFinalizerArtifact } = await import('./sweUtils.js')
  const { inferIntentContract } = await import('../services/liteFullRouter.js')

  const root = process.cwd()
  const implementation = 'export const normalizeLabel = value => String(value).trim().toLowerCase()\n'
  const diagnosticPath = '_verify_label.test.mjs'
  const diagnostic = `import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeLabel } from './label.mjs'
test('trims and lowercases', () => assert.equal(normalizeLabel('  MiXeD  '), 'mixed'))
test('numbers become text', () => assert.equal(normalizeLabel(42), '42'))
test('blank becomes empty', () => assert.equal(normalizeLabel('  '), ''))
`
  const command = 'node --test ' + diagnosticPath
  const ownerTask = 'Validate the existing label normalizer against its documented behavior. Preserve working implementation and provide execution evidence.'
  const manifest = (task: string) => OrchestratorManifestSchema.parse({
    orchestrator_version: '9.0', target_project: 'global', target_project_path: root,
    analysis: { task_summary: task, task_category: 'Backend', secondary_category: null, task_overlay_ids: [],
      complexity_estimate: 'Low', pipeline_mode: 'deep', purpose_mode: 'execution', purpose_source: 'fallback_default',
      purpose_confidence: .9, ambiguity_note: null, routing_confidence: .95 },
    platform_profile: { profile_source: 'not_required_for_routing', client_surface: 'unspecified', container_model: null,
      ingestion_mode: 'none', repo_write_mode: null, output_surface: [], platform_modes: [], execution_trust: null,
      data_trust: null, freshness_trust: null, action_trust: null, approval_mode: 'none' },
    worker_configuration: { assigned_model: 'deepseek-v4-pro', rationale: 'Only the isolated scripted provider supplies responses' },
    compilation_state: 'uncompiled', instruction_stack: { behavioral_ids: ['behavioral_core_v11'], domain_id: 'domain_swe_backend',
      skill_ids: [], model_adapter_id: 'adapter_codex', project_overlay_id: null, task_overlay_ids: [], pipeline_stage_ids: [] },
    resolution_policy: { apply_domain_default_skills: true, expand_skill_dependencies: true, strict_conflict_mode: 'error', task_shape_profile: 'full' },
    prompt_manifest: [], handoff_payload: { user_request: task, system_directive: 'Bounded full-pipeline verification control' },
  })

  for (const scenario of ['new-diagnostic', 'existing-diagnostic', 'red-diagnostic', 'red-implementation-plan', 'red-then-green', 'inspection', 'forbidden-overwrite'] as const)
    test('full Deep verification finalization: ' + scenario, async t => {
      const testContext = process.env['NODE_TEST_CONTEXT']
      delete process.env['NODE_TEST_CONTEXT']
      t.after(() => {
        if (testContext !== undefined) process.env['NODE_TEST_CONTEXT'] = testContext
        for (const path of ['label.mjs', 'README.md', diagnosticPath]) rmSync(join(root, path), { force: true })
      })
      writeFileSync(join(root, 'label.mjs'), implementation)
      writeFileSync(join(root, 'README.md'), 'normalizeLabel converts input to text, trims edge whitespace and lowercases letters.\n')
      const existing = scenario === 'existing-diagnostic'
      const inspection = scenario === 'inspection'
      const overwrite = scenario === 'forbidden-overwrite'
      const corrected = scenario === 'red-then-green'
      const implementationPlan = scenario === 'red-implementation-plan'
      const red = scenario === 'red-diagnostic' || implementationPlan
      const bytes = red || corrected ? diagnostic.replace("normalizeLabel(42), '42'", "normalizeLabel(42), 'wrong'") : diagnostic
      if (existing) writeFileSync(join(root, diagnosticPath), bytes)
      execFileSync('git', ['add', '-A'], { cwd: root, windowsHide: true })
      execFileSync('git', ['commit', '-qm', 'synthetic verification inputs', '--allow-empty'], { cwd: root, windowsHide: true })
      const task = inspection ? 'Inspect label.mjs and explain its contents. Do not modify any files.'
        : implementationPlan
          ? `Add a new test in a separate test file for lowercasing labels. Keep label.mjs unchanged. Run ${command} and report the failure if one appears.`
          : ownerTask + (existing ? ' Do not modify any files.' : '')
      const actions = [{ tool: 'file_read', target: 'label.mjs' }, ...(!inspection && !existing
        ? [{ tool: 'file_write', target: diagnosticPath }] : []), ...(!inspection ? [{ tool: 'test_run', target: command }] : [])]
      const plan = SwePlanSchema.parse({ plan_version: '1.0',
        plan_type: implementationPlan ? 'IMPLEMENTATION_PLAN' : 'EVIDENCE_REQUEST', task_summary: task,
        assumptions: [], risks: [], out_of_scope: [], root_cause: 'Observe existing behavior without implementation changes',
        minimal_action_set: actions.map((action, index) => ({ step: index + 1, ...action,
          description: 'Perform the owner-requested observation', rationale: 'Collect actual evidence', reversible: true,
          verification: 'Record the result without broad proof claims' })) })
      const turns: object[] = [plan, { verdict: 'PASS', overall_confidence: 5 },
        { type: 'tool_call', thinking: 'Inspect implementation', tool: 'file_read', path: 'label.mjs' },
        ...(overwrite ? [{ type: 'tool_call', thinking: 'Attempt a prohibited implementation change', tool: 'file_write',
          path: 'label.mjs', content: 'export const normalizeLabel = () => "wrong"\n' }] : []),
        ...(!inspection && !existing ? [{ type: 'tool_call', thinking: 'Create only a diagnostic', tool: 'file_write', path: diagnosticPath, content: bytes }] : []),
        ...(!inspection ? [{ type: 'tool_call', thinking: 'Run the local diagnostic', tool: 'test_run', command }] : []),
        ...(corrected ? [{ type: 'tool_call', thinking: 'Correct only this task-created diagnostic', tool: 'file_write', path: diagnosticPath, content: diagnostic },
          { type: 'tool_call', thinking: 'Run the corrected local diagnostic', tool: 'test_run', command }] : []),
        ...(!implementationPlan ? [{ type: 'completion', status: 'EXECUTION_COMPLETE', summary: 'Report the recorded evidence and its limits' }] : [])]
      let calls = 0
      t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
        assert.equal(String(url), 'https://openrouter.ai/api/v1/chat/completions')
        const body = JSON.parse(String(init?.body))
        assert.equal(body.model, 'z-ai/glm-5.3-flash')
        assert.ok(++calls <= 14, 'bounded scripted inference')
        const answer = String(init?.body).includes('Produce the final answer to the original owner request from the recorded evidence below.')
        const payload = answer ? { answer: 'label.mjs converts input to text, trims whitespace and lowercases letters. Any recorded diagnostic is limited to its examples; general behavioral coverage remains unproven.' } : turns.shift()
        assert.ok(payload, 'unexpected extra provider request')
        return new Response('data: ' + JSON.stringify({ model: body.model, choices: [{ index: 0,
          delta: { content: JSON.stringify(payload) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } })
      })
      const evidence = new EvidenceBundle(task, process.env['BABEL_RUNS_DIR']!)
      const result = await withWorkspaceTrust(async () => {
        await authorizeWorkspaceExecution(root)
        return withExecutionPolicyChoice({ profile: 'host_native', source: 'explicit' },
          () => withPipelineModelRoute('glm-5.3-flash', () => _runBabelPipelineInternal(task,
            { mode: 'deep', modelOverride: 'glm-5.3-flash', disableMemoryExtraction: true, writeLatestPointers: false }, evidence, manifest(task))))
      }, { confirm: async () => true })
      const report = JSON.parse(readFileSync(join(evidence.runDir, '04_execution_report.json'), 'utf8'))
      const rows = report.tool_call_log as Array<ToolCallLog & { verifierExecuted?: unknown }>
      const processRows = rows.filter(row => row['tool'] === 'test_run')
      const processRow = processRows.at(-1)
      const payload = buildRunResultPayload(result, { task, mode: 'deep' })
      t.diagnostic('DEEP_VERIFICATION_FINALIZATION ' + JSON.stringify({ scenario, status: result.status,
        terminal: payload['terminal_outcome'], delivery: payload['delivery'], process: processRow && {
          executed: processRow['processExecuted'], completed: processRow['processCompleted'], exit: processRow['exit_code'],
          effect: processRow['effect_status'], verifier: processRow['verifierExecuted'] },
        implementationPreserved: readFileSync(join(root, 'label.mjs'), 'utf8') === implementation }))
      assert.equal(readFileSync(join(root, 'label.mjs'), 'utf8'), implementation)
      if (overwrite) {
        const denied = rows.find(row => row['tool'] === 'file_write' && row['target'] === 'label.mjs')
        assert.ok(denied)
        assert.notEqual(denied['exit_code'], 0)
        assert.ok(denied['denial'] || String(denied['stderr']).includes('VERIFICATION_TASK_SCOPE'))
        assert.notEqual(result.status, 'COMPLETE')
        return
      }
      if (inspection) {
        assert.equal(result.status, 'READ_ONLY_NO_MODIFICATION')
        assert.equal(existsSync(join(root, diagnosticPath)), false)
        assert.equal(processRow, undefined)
        return
      }
      assert.equal(readFileSync(join(root, diagnosticPath), 'utf8'), corrected ? diagnostic : bytes)
      assert.equal(processRow?.['processExecuted'], true)
      assert.equal(processRow?.['processCompleted'], true)
      assert.notEqual(processRow?.['simulated'], true)
      assert.notEqual(processRow?.['verifierExecuted'], true)
      assert.equal(processRow?.['effect_status'], 'confirmed_no_change')
      assert.equal(processRow?.['exit_code'], red ? 1 : 0)
      if (corrected) assert.deepEqual(processRows.map(row => row['exit_code']), [1, 0])
      assert.equal(result.status, red ? 'VERIFIER_FAILED' : existing ? 'READ_ONLY_NO_MODIFICATION' : 'COMPLETE',
        'performed behavioral checking must reach honest finalization')
      if (red) {
        assert.deepEqual(payload['verification'], { status: 'failed', commands: [command], skipped_reason: null })
        assert.notEqual(payload['terminal_outcome'], 'VERIFIED_COMPLETE')
        assert.notEqual((payload['delivery'] as { behavior_verified?: boolean } | undefined)?.behavior_verified, true)
        assert.equal(processRow?.['verified'], false)
      } else {
        assert.equal(payload['terminal_outcome'], 'UNVERIFIED_PATCH')
        assert.equal((payload['delivery'] as { behavior_verified: boolean }).behavior_verified, false)
        assert.equal((payload['delivery'] as { ready_for_review: boolean }).ready_for_review, !existing)
        if (!existing) {
          assert.match(result.terminalSummary?.next_recommended_operator_action ?? '', /Verify the requested behavior/)
        }
      }
      if (implementationPlan) {
        assert.equal(calls, 5, 'a recorded new test failure finalizes without a model completion reply')
        return
      }
      const finalizer = JSON.parse(readFileSync(join(evidence.runDir, 'report_finalizer.json'), 'utf8'))
      assert.doesNotMatch(finalizer.findings.join('\n'), /No source files were changed/)
      assert.match(finalizer.findings.join('\n'), new RegExp('Completed ' + (corrected ? 2 : 1) + ' local check\\(s\\): ' +
        (red ? '0 green, 1 red' : corrected ? '1 green, 1 red' : '1 green, 0 red')))
      if (!existing) assert.ok(finalizer.findings.some((finding: string) => finding.includes('Confirmed file changes:') && finding.includes(diagnosticPath)))
      if (scenario === 'new-diagnostic') {
        // Feed a real, separately observed shell inspection alongside the
        // actual governed diagnostic. Reporting must not relabel inspection.
        const inspectionStdout = execFileSync('git', ['status', '--short'], { cwd: root, encoding: 'utf8', windowsHide: true })
        const history: ToolCallLog[] = [...rows, { step: rows.length + 1, tool: 'shell_exec', target: 'git status --short',
          exit_code: 0, stdout: inspectionStdout, stderr: '', verified: true,
          processExecuted: true, processCompleted: true }]
        const before = JSON.stringify(history)
        const reported = buildEvidenceReportFinalizerArtifact({ task, toolCallLog: history, intent: inferIntentContract(task),
          runDir: evidence.runDir, answer: 'Recorded diagnostic and shell inspection.', verificationTask: true })
        assert.match((reported['findings'] as string[]).join('\n'), /Completed 1 local check\(s\): 1 green, 0 red/)
        assert.equal(JSON.stringify(history), before, 'reporting preserves the complete inspection history')
      }
    })
}
