import { join } from 'node:path'

import type { EvidenceBundle } from '../evidence.js'
import { writeLatestRunPointers } from '../pipeline/runPointers.js'
import { OpenCodeGoError } from '../runners/openCodeGoApi.js'

export const OPEN_CODE_GO_READ_TERMINAL_CATEGORY = 'opencode_go_read_terminal'

/** Explain the action required before a new OpenCode Go request can be submitted. */
export function goReadFailure(error: unknown): { code: string; action: string } {
  const code = error instanceof OpenCodeGoError ? error.code : 'GO_READ_FAILED'
  switch (code) {
    case 'AUTH_FAILURE':
      return { code, action: 'Check the OpenCode Go API key for the selected connection, then start a new request.' }
    case 'MODEL_UNAVAILABLE':
      return { code, action: 'Choose an available OpenCode Go model before starting a new request.' }
    case 'GO_QUOTA_EXHAUSTED':
      return { code, action: 'Check the OpenCode Go quota and rate limit before starting a new request.' }
    default:
      return { code, action: 'Inspect the retained run evidence before starting a new OpenCode Go request.' }
  }
}

/** A failed read run with durable inspection evidence and no resume action. */
export class OpenCodeGoReadTerminalError extends Error {
  readonly supportPath: string
  readonly recoverable = false
  readonly nextCommand: string

  constructor(message: string, readonly runDir: string) {
    super(message)
    this.name = 'OpenCodeGoReadTerminalError'
    this.supportPath = runDir
    this.nextCommand = `babel continue "${runDir}" --inspect-only`
  }
}

/** Publish inspect-only recovery for the run that already retained its provider receipts. */
export function retainOpenCodeGoReadFailure(
  evidence: EvidenceBundle,
  command: 'ask' | 'plan',
  error: unknown,
  project?: string,
): OpenCodeGoReadTerminalError {
  const { code, action } = goReadFailure(error)
  const message = `${error instanceof Error ? error.message : String(error)} ${action}`
  const status = command === 'plan' ? 'PLAN_FAILED' : 'ASK_FAILED'
  const capsule = `${command}_failure_capsule.json`
  evidence.writeDebugFile(capsule, `${JSON.stringify({
    schema_version: 1,
    failure_capsule_id: `${command}_${evidence.runId}`,
    category: OPEN_CODE_GO_READ_TERMINAL_CATEGORY,
    failure_code: code,
    retryable: false,
    condition: message,
    next_recommended_operator_action: action,
  }, null, 2)}\n`)
  evidence.writeExecutionLog({
    status: 'EXECUTION_HALTED',
    stage_status: status,
    steps_executed: 0,
    tool_call_log: [],
    pipeline_error: { halt_tag: 'TOOL_CALL_ERROR', halted_at_step: 1, condition: message },
  })
  evidence.writeDebugFile('terminal_status_summary.json', `${JSON.stringify({
    schema_version: 1,
    artifact_type: 'babel_terminal_status_summary',
    status,
    reason_category: code,
    failed_command: command,
    changed_files: [],
    change_disposition: 'none',
    rollback_mode: 'none',
    failure_capsule_path: join(evidence.runDir, capsule),
    next_recommended_operator_action: action,
    parseable_json_stdout_required: true,
    attempt_safety_summary_path: null,
    repair_attempt_timeline_path: null,
    condition_summary: message,
    verifier_contract: null,
  }, null, 2)}\n`)
  writeLatestRunPointers(evidence.runDir, project ?? 'global', { status, command })
  return new OpenCodeGoReadTerminalError(message, evidence.runDir)
}
