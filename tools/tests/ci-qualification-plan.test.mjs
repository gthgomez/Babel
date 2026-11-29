import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import * as planner from '../ci-merge-lane.mjs'
import { parseWorkflow } from '../ci-workflow-coverage.mjs'

const workflow = parseWorkflow(readFileSync(new URL('../../.github/workflows/typecheck.yml', import.meta.url), 'utf8'))
const pr = files => ({ event: 'pull_request', files })

test('only reviewed low-impact paths receive representative consumer coverage', () => {
  const scenarios = [
    [['docs/guides/usage.md'], 'documentation'],
    [['babel-cli/src/ui/waterfallRenderer.ts'], 'integration'],
    [['babel-cli/src/runners/providerResponseStream.ts'], 'integration'],
    [['babel-cli/src/windowsDescendantSettlement.ts'], 'comprehensive'],
    [['babel-cli/src/services/providerSetup.ts'], 'comprehensive'],
    [['babel-cli/src/ui/renderers-snapshot.test.ts'], 'integration'],
    [['babel-cli/package-lock.json'], 'comprehensive'],
    [['babel-cli/src/authority/authority.ts'], 'comprehensive'],
    [['babel-cli/src/evidence/runtime.ts'], 'comprehensive'],
    [['docs/AUTONOMY_POLICY.md'], 'comprehensive'],
    [['.agents/skills/ship/SKILL.md'], 'comprehensive'],
    [['.github/workflows/typecheck.yml'], 'comprehensive'],
    [['tools/ci-merge-lane.mjs'], 'comprehensive'],
    [['docs/unusual\npath.md'], 'comprehensive'],
    [[], 'comprehensive'],
  ]
  for (const [files, expected] of scenarios) {
    const plan = planner.planQualification(pr(files))
    assert.equal(plan.lane, expected, files.join(', '))
    assert.ok(plan.reason)
  }
  assert.equal(planner.planQualification(pr([
    'babel-cli/src/ui/waterfallRenderer.ts', 'babel-cli/package.json',
  ])).lane, 'comprehensive')
  assert.equal(planner.planQualification({ event: 'push', files: [] }).lane, 'release')
})

test('missing, older and more conservative base policy cannot grant reduced coverage', () => {
  const integrate = planner.planQualification(pr(['babel-cli/src/ui/waterfallRenderer.ts']))
  assert.equal(planner.bindQualification(integrate, null).lane, 'comprehensive')
  assert.equal(planner.bindQualification(integrate, { full: true }).lane, 'comprehensive')
  const trustFull = planner.planQualification(pr(['unknown.txt']))
  assert.equal(planner.bindQualification(integrate, trustFull).lane, 'comprehensive')
  assert.equal(planner.bindQualification(trustFull, integrate).lane, 'comprehensive')
  assert.equal(planner.bindQualification(integrate, integrate).lane, 'integration')
})

test('release matrix stays exhaustive and ordinary installs keep native platform coverage', () => {
  const full = planner.consumerMatrix('release')
  assert.deepEqual(full, {
    os: ['ubuntu-latest', 'windows-latest', 'macos-latest'],
    node: ['22.19.0', '24.13.1', '24'],
  })
  assert.deepEqual(planner.consumerMatrix('integration'), {
    os: full.os,
    node: ['24.13.1'],
  })
  assert.throws(() => planner.consumerMatrix('development'), /consumer coverage/)
})

test('draft transitions schedule feedback without making qualification eligible', () => {
  const events = workflow.on.pull_request.types
  assert.ok(events.includes('ready_for_review'))
  assert.ok(events.includes('converted_to_draft'))
  assert.equal(events.includes('labeled'), false)
  assert.equal(events.includes('unlabeled'), false)
  assert.equal(workflow.jobs['windows-portability']['runs-on'], 'ubuntu-latest')
  assert.ok(workflow.jobs['draft-feedback'].if.includes('development'))
  for (const name of ['linux-validation', 'windows-portability']) {
    const guard = workflow.jobs[name].steps[0]
    assert.match(guard.run, /development/)
  }
})

test('aggregates reject draft, failed producer and missing required platform proof', () => {
  for (const name of ['linux-validation', 'windows-portability']) {
    const { needs, steps: [guard] } = workflow.jobs[name]
    const results = Object.fromEntries(needs.map(job => [job, { result: 'success' }]))
    const execute = (lane, isDraft = 'false') => {
      const result = spawnSync('pwsh', ['-NoProfile', '-Command', guard.run], {
        env: { ...process.env, NEEDS_JSON: JSON.stringify(results), MERGE_LANE: 'full', QUALIFICATION_LANE: lane, IS_DRAFT: isDraft },
        encoding: 'utf8', timeout: 15000,
      })
      assert.ifError(result.error)
      return result
    }
    assert.match(execute('comprehensive', 'true').stderr, /Draft feedback/)
    results['consumer-build-toolchains'].result = 'skipped'
    assert.equal(execute('integration').status, 0)
    assert.match(execute('release').stderr, /consumer-build-toolchains concluded skipped/)
    results['consumer-build-toolchains'].result = 'success'
    results['consumer-candidate'].result = 'failure'
    assert.match(execute('integration').stderr, /consumer-candidate concluded failure/)
    results['consumer-candidate'].result = 'success'
    results['unit-shards'].result = 'skipped'
    assert.match(execute('integration').stderr, /unit-shards concluded skipped/)
  }
})
