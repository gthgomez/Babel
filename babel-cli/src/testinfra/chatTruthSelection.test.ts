import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const packageJson = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
const workflow = readFileSync(new URL('../../../.github/workflows/typecheck.yml', import.meta.url), 'utf8')

test('required Chat truth selection includes focused accounting, Chronicle and boundary regressions on both hosts', () => {
  const selector = packageJson.scripts['test:chat-truth:raw'] as string
  const files = new Set(selector.slice(selector.indexOf(' --test ') + 8).trim().split(/\s+/))
  for (const required of [
    'src/runtime/run-control.test.ts',
    'src/agent/chat-engine-stop-admission.test.ts',
    'src/agent/chatAllowanceAccounting.test.ts',
    'src/execute.test.ts',
    'src/services/costTracker.test.ts',
    'src/tools/chronicleMemory.test.ts',
    'src/services/indexer.test.ts',
    'src/services/ftsIndex.test.ts',
    'src/agent/pr242OwnerFence.test.ts',
    'src/agent/codingLoop/recoveryPlan.test.ts',
    'src/sandboxTermination.test.ts',
    'src/agent/backgroundShell.test.ts',
    'src/agent/chatBackgroundShellPolicy.test.ts',
    'src/agent/chatEngine.codingOutputContracts.test.ts',
    'src/agent/chatEngine.codingOutputContractsFreshness.test.ts',
    'src/agent/chatEngine.codingOutputContractsArtifacts.test.ts',
    'src/windowsDescendantSettlement.test.ts',
    'src/testinfra/pr242Audit.regression.test.ts',
    'src/testinfra/chatTruthSelection.test.ts',
    'src/testinfra/requiredTapSummary.test.ts',
    'src/agent/recoveryBarrierA2.test.ts',
    'src/agent/host-check.integration.test.ts',
    'src/agent/host-check-other-work.integration.test.ts',
    'src/agent/host-check-readback.integration.test.ts',
    'src/agent/host-check-verifier.integration.test.ts',
    'src/agent/host-check-silent.integration.test.ts',
    'src/agent/host-check-platform.integration.test.ts',
    'src/agent/verificationOnly.integration.test.ts',
    'src/agent/verificationOnlyReports.integration.test.ts',
    'src/agent/verificationOnlyBoundaries.integration.test.ts',
    'src/agent/verificationOnlyGenerated.integration.test.ts',
    'src/agent/verificationOnlyDiagnostic.integration.test.ts',
  ]) {
    assert.ok(files.has(required), `${required} is missing from the required selection`)
  }
  const coverage = spawnSync(process.execPath, [
    fileURLToPath(new URL('../../../tools/ci-workflow-coverage.mjs', import.meta.url)), '-',
    'npm run test:chat-truth',
    'npm run test:harness-runtime',
  ], { input: workflow, encoding: 'utf8' })
  assert.ifError(coverage.error)
  assert.equal(coverage.status, 0, coverage.stderr)
})
