import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withExecutionPolicyChoice } from '../config/executionPolicySelection.js'
import { runWithLiveExecution } from '../localTools.js'
import { buildExecutorToolCallEntry, executeExecutorTool } from '../pipeline/executorToolDispatch.js'
import type { ToolCallLog } from '../schemas/agentContracts.js'

/** Run a real check through Deep's policy, kernel and dispatcher in a disposable workspace. */
export async function runDeepCheck(
  projectRoot: string,
  command: string,
  step = 1,
  expected = 0,
  workingDirectory = '.',
): Promise<ToolCallLog> {
  const req = { tool: 'test_run' as const, command, working_directory: workingDirectory }
  const runDir = mkdtempSync(join(tmpdir(), 'babel-check-run-'))
  const toolResult = await withExecutionPolicyChoice({ profile: 'host_native', source: 'explicit', expectedBoundary: 'host' },
    () => runWithLiveExecution(() => executeExecutorTool(req, {
      runId: randomUUID(), agentId: 'executor', projectRoot, babelRoot: projectRoot, runDir,
    }))).finally(() => rmSync(runDir, { recursive: true, force: true }))
  assert.equal(toolResult.exit_code, expected, toolResult.stderr)
  return buildExecutorToolCallEntry({ req, toolResult, step })
}
