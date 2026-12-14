/**
 * Immutable tool-execution identity for durable lifecycle correlation.
 *
 * A tool's identity is the original action index + provider/synthetic call id.
 * Completion order of parallel reads must never rewrite that identity.
 */

import { createHash } from 'node:crypto'
import { sha256Canonical } from '../acceptance/canonical.js'
import { parseSingleProcessArgv } from '../utils/commandArgv.js'
import type { ForegroundEffectReceipt } from './foregroundEffectReceipt.js'
import { isAuthoritativeVerifierCommand } from './completionGatePolicy.js'
import { settledNodePointReport } from './pointVerifierWitness.js'
import { hashDiscoveryContent, isDiscoveryTool } from './discoveryProgress.js'

export interface ToolExecutionIdentity {
  batchId: string
  actionIndex: number
  toolCallId: string
  idempotencyKey: string
  toolName: string
}

export interface DurableToolLogRow {
  tool: string
  target: string
  index: number
  detail?: string
  error?: string
  exit_code?: number
  /** Host-origin execution provenance; never inferred from observation text. */
  verifierExecuted?: boolean
  verifierReceiptReused?: true
  processCompleted?: boolean
  foregroundEffect?: ForegroundEffectReceipt
  verifierSemanticSignature?: string
  preDispatchNoEffect?: true
  stdout?: string
  stderr?: string
}

export interface DurableToolCallProjection {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
  actionIndex: number
}

export interface DurableToolResultProjection {
  tool_call_id: string
  tool_name: string
  content: string
  target: string
  exit_code?: number
  /** Host-origin execution provenance; never inferred from observation text. */
  verifierExecuted?: boolean
  verifierReceiptReused?: true
  verifier_stdout_digest?: string
  verifier_command_digest?: string
  verifier_passed_case_digests?: string[]
  command_digest?: string
  foreground_effect?: ForegroundEffectReceipt
  verifierSemanticSignature?: string
  preDispatchNoEffect?: true
  contentHash?: string
  /** A cached/read-limit notice injected no new discovery evidence. */
  discoverySuppressed?: boolean
  action_index: number
  batch_id: string
  identity: ToolExecutionIdentity
}

export interface DurableToolBatchProjection {
  batchId: string
  toolCalls: DurableToolCallProjection[]
  results: DurableToolResultProjection[]
  parallelCompletionReorders: number
}

export function resolveActionToolCallId(input: {
  actionIndex: number
  turn: number
  /** Host-generated identity unique to this accepted proposal, including after resume. */
  batchId?: string
  providerToolCallIds?: ReadonlyArray<string | undefined>
  streamNativeToolCallIds?: ReadonlyArray<string | undefined>
}): string {
  const fromProvider = input.providerToolCallIds?.[input.actionIndex]
  if (fromProvider) return fromProvider
  const fromStream = input.streamNativeToolCallIds?.[input.actionIndex]
  if (fromStream) return fromStream
  return `tool_call_${input.batchId ?? input.turn}_${input.actionIndex}`
}

/** Count how many log rows appear before a lower original action index. */
export function countParallelCompletionReorders(
  turnSlice: ReadonlyArray<DurableToolLogRow>,
): number {
  let reorders = 0
  for (let i = 0; i < turnSlice.length; i++) {
    for (let j = i + 1; j < turnSlice.length; j++) {
      if (turnSlice[i]!.index > turnSlice[j]!.index) reorders += 1
    }
  }
  return reorders
}

/**
 * Project durable proposal/terminal identities from the observability log.
 *
 * Always key IDs by each row's original `index`, never by slice position.
 * The positional reconstruction is retained only as a documented anti-pattern
 * for regression tests (`projectDurableToolBatchBySlicePosition`).
 */
export function projectDurableToolBatch(input: {
  turnSlice: ReadonlyArray<DurableToolLogRow>
  actions?: ReadonlyArray<Record<string, unknown>>
  /** Complete executor feedback in request order; never substitute UI detail for a supplied observation. */
  observationsByActionIndex?: ReadonlyArray<string>
  turn: number
  batchId?: string
  providerToolCallIds?: ReadonlyArray<string | undefined>
  streamNativeToolCallIds?: ReadonlyArray<string | undefined>
  contentHashFor?: (toolName: string, content: string) => string | undefined
}): DurableToolBatchProjection {
  const batchId = input.batchId ?? `batch_${input.turn}`
  const toolCalls: DurableToolCallProjection[] = []
  const results: DurableToolResultProjection[] = []

  for (const row of input.turnSlice) {
    const actionIndex = row.index
    const toolCallId = resolveActionToolCallId({
      actionIndex,
      turn: input.turn,
      ...(input.batchId ? { batchId: input.batchId } : {}),
      ...(input.providerToolCallIds ? { providerToolCallIds: input.providerToolCallIds } : {}),
      ...(input.streamNativeToolCallIds
        ? { streamNativeToolCallIds: input.streamNativeToolCallIds }
        : {}),
    })
    const action = input.actions?.[actionIndex]
    const argsObj: Record<string, unknown> = action
      ? Object.fromEntries(Object.entries(action).filter(([key]) => key !== 'type'))
      : { target: row.target }
    const content = input.observationsByActionIndex === undefined
      ? row.stdout ?? row.stderr ?? row.detail ?? ''
      : input.observationsByActionIndex[actionIndex]
    if (typeof content !== 'string') throw new Error('DURABLE_TOOL_OBSERVATION_MISSING')
    const identity: ToolExecutionIdentity = {
      batchId,
      actionIndex,
      toolCallId,
      idempotencyKey: toolCallId,
      toolName: row.tool,
    }
    toolCalls.push({
      id: toolCallId,
      type: 'function',
      function: { name: row.tool, arguments: JSON.stringify(argsObj) },
      actionIndex,
    })
    const discoverySuppressed = isDiscoveryTool(row.tool) &&
      (row.detail === 'cached' || row.detail === 'read_limit')
    const hashed = discoverySuppressed ? undefined :
      (input.contentHashFor ?? hashDiscoveryContent)(row.tool, content)
    const verifierFacts = row.verifierExecuted && row.processCompleted && row.exit_code === 0 && typeof row.stdout === 'string'
      ? { verifier_stdout_digest: createHash('sha256').update(row.stdout).digest('hex'),
          verifier_command_digest: createHash('sha256').update(row.target).digest('hex'),
          verifier_passed_case_digests: settledNodePointReport(row.stdout) ?? [] } : undefined
    const foregroundArgv = row.foregroundEffect && parseSingleProcessArgv(row.target)
    results.push({
      tool_call_id: toolCallId,
      tool_name: row.tool,
      content,
      target: row.target,
      ...(row.verifierExecuted !== undefined ? { verifierExecuted: row.verifierExecuted } : {}),
      ...(row.verifierReceiptReused && !row.verifierExecuted && !row.processCompleted && !row.error
        ? { verifierReceiptReused: true as const } : {}),
      ...verifierFacts,
      ...(foregroundArgv && row.foregroundEffect ? {
        command_digest: sha256Canonical(foregroundArgv), foreground_effect: row.foregroundEffect,
      } : {}),
      ...(row.verifierSemanticSignature ? { verifierSemanticSignature: row.verifierSemanticSignature } : {}),
      ...(row.preDispatchNoEffect === true ? { preDispatchNoEffect: true as const } : {}),
      ...(row.exit_code !== undefined ? { exit_code: row.exit_code } : {}),
      ...(hashed !== undefined ? { contentHash: hashed } : {}),
      ...(discoverySuppressed ? { discoverySuppressed: true } : {}),
      action_index: actionIndex,
      batch_id: batchId,
      identity,
    })
  }

  toolCalls.sort((left, right) => left.actionIndex - right.actionIndex)
  return {
    batchId,
    toolCalls,
    results,
    parallelCompletionReorders: countParallelCompletionReorders(input.turnSlice),
  }
}

/**
 * Historical (buggy) projection: treat slice position as the action index.
 * Kept only so tests can prove the incident topology fails the lifecycle validator.
 */
export function projectDurableToolBatchBySlicePosition(input: {
  turnSlice: ReadonlyArray<DurableToolLogRow>
  turn: number
  providerToolCallIds?: ReadonlyArray<string | undefined>
  streamNativeToolCallIds?: ReadonlyArray<string | undefined>
}): DurableToolBatchProjection {
  const fakeRows = input.turnSlice.map((row, position) => ({ ...row, index: position }))
  return projectDurableToolBatch({
    turnSlice: fakeRows,
    turn: input.turn,
    ...(input.providerToolCallIds ? { providerToolCallIds: input.providerToolCallIds } : {}),
    ...(input.streamNativeToolCallIds
      ? { streamNativeToolCallIds: input.streamNativeToolCallIds }
      : {}),
  })
}

/** Progress requires host execution provenance and a recognized verifier identity. */
export function executedVerifierProgressSignature(results: ReadonlyArray<{
  tool_name: string; target?: string; content?: string; exit_code?: number; verifierExecuted?: boolean; verifierSemanticSignature?: string
}>): string | null {
  const relevant = results.filter(r => ['run_command', 'test_run', 'shell_exec'].includes(r.tool_name) &&
    r.verifierExecuted === true && isAuthoritativeVerifierCommand(r.target) && typeof r.verifierSemanticSignature === 'string' && r.verifierSemanticSignature.length > 0)
  return relevant.length === 0 ? null : relevant.map(r => r.verifierSemanticSignature).join('|')
}
