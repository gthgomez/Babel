import { isReadOnlyTaskFrame, stripQuotedTaskEvidence } from '../config/chatTaskClass.js'
import { createHash } from 'node:crypto'
import { relative, resolve } from 'node:path'
import { hashFinalRevisionFile } from '../authority/finalRevision.js'
import { classifyIntendedWriteOutcome, loadEffectLedgerWithDiagnostics } from '../executor/effectLedger.js'
import type { ChatEngineStreamingLoopHost } from './chatEngineContracts.js'

type ReportHost = Pick<ChatEngineStreamingLoopHost, 'engineRunDir' | 'parity' | 'options' | 'toolCallLog'>

const digest = (text: string): string => createHash('sha256').update(text).digest('hex')

/** A prior post-image supports reporting only. Never import it into execution
 * state, verifier custody or the current submission's mutation count. */
export function priorEditReport(host: ReportHost, answer: string, request = ''): { supportedPath?: string; discrepancy?: string } {
  const root = host.options.projectRoot
  if (!root || !host.parity.eventLog.events.some(event => event.kind === 'assistant_tool_calls' &&
      event.turn_id !== host.parity.turnId && event.tool_calls.some(call => call.function.name === 'write_file'))) return {}
  let ledger
  try {
    ledger = loadEffectLedgerWithDiagnostics(host.engineRunDir)
  } catch {
    // A missing or unsafe history cannot support a prior edit.
    return {}
  }
  if (ledger.malformedLines) return {}
  const effect = ledger.records.at(-1)
  if (effect?.status !== 'completed' || effect.toolName !== 'write_file' || !effect.toolCallId ||
      effect.turnId === host.parity.turnId || effect.sessionId !== host.parity.sessionEvents.session_id ||
      effect.targetPaths.length !== 1) return {}
  const path = effect.targetPaths[0]!
  const name = relative(root, path)
  const hash = effect.intendedDigest
  if (!hash || !effect.postImageHashes?.[path] ||
      classifyIntendedWriteOutcome(hash, effect.preImageHashes, effect.postImageHashes) !== 'real_change' ||
      !name || name.startsWith('..')) return {}
  const event = [...host.parity.eventLog.events].reverse().find(item => item.kind === 'assistant_tool_calls' &&
    item.turn_id === effect.turnId && item.tool_calls.some(call => call.id === effect.toolCallId))
  if (event?.kind !== 'assistant_tool_calls') return {}
  const call = event.tool_calls.find(item => item.id === effect.toolCallId && item.function.name === effect.toolName)
  if (!call) return {}
  let args: { path?: unknown; content?: unknown }
  try { args = JSON.parse(call.function.arguments) } catch { return {} }
  if (typeof args?.path !== 'string' || resolve(root, args.path) !== path ||
      typeof args.content !== 'string' || digest(args.content) !== hash) return {}
  const value = args.content.trim()
  if (!value || value.length > 256 || value.includes('\n')) return {}
  // Bind direct scalar reports to the named file. A later human edit cannot
  // invalidate history or turn an old write into evidence of current bytes.
  const normalized = answer.replace(/[`*"“”]/g, '')
  const start = normalized.indexOf(name)
  const mismatch = { discrepancy: 'The reported change conflicts with the last confirmed write. Compare the original tool arguments with the report and distinguish later updates.' }
  if (start < 0) {
    // An elliptical follow-up may omit the path. Do not extend permission
    // to claim a mutation of a different named artifact.
    if (isReadOnlyTaskFrame(request) && /\bchang\w*\b/i.test(request) &&
        /\bwritten\b/i.test(normalized) && !normalized.includes(value)) return mismatch
    return {}
  }
  if (start && !/\s/.test(normalized[start - 1]!)) return {}
  const suffix = normalized.slice(start + name.length)
  const historical = /^\s+(?:from\s+(.+?)\s+)?to\s+(.+?)(?:[.!;](?:\s|$)|\n|$)/i.exec(suffix)
  const matches = (text: string, hash: string | null | undefined): boolean =>
    ['', '\n', '\r\n'].some(end => digest(text + end) === hash)
  if (historical && (historical[2] !== value || (historical[1] &&
      !matches(historical[1], effect.preImageHashes?.[path])))) return mismatch
  // A value can precede its path. Bind the scalar to the same clause.
  const prefix = normalized.slice(0, start).split(/[.!?;]\s+|\n/).at(-1) ?? ''
  const preceding = /\bedit\b.*?\s+(\S+)\s+in\s+$/i.exec(prefix)
  if (preceding && preceding[1] !== value) return mismatch
  const present = /^(?:\s+|.*?\bit\s+)(?:(?:now|currently)\s+contains|contains|is now)\s+(.+?)(?:[.!;](?:\s|$)|\n|$)/i.exec(suffix)
  if (present) {
    const read = [...host.toolCallLog].reverse().find(row => row.tool === 'read_file' && resolve(root, row.target) === path &&
      !row.error && !row.simulated && row.readCoverage?.completeFile && row.read_revision_hash)
    const current = read?.read_revision_hash
    if (!current || !matches(present[1]!, current) ||
        hashFinalRevisionFile(root, name) !== current) {
      return { discrepancy: 'The stated current contents lack a matching current read. Recheck the file or describe only the confirmed prior edit.' }
    }
  }
  return historical || preceding ? { supportedPath: name } : {}
}

/** Bind numeric observations to the evidence requested, never to the mere
 * presence of a tool call. A calculation needs no external observation. */
export function unsupportedObservation(request: string, answer: string, executed = false): string | undefined {
  const active = stripQuotedTaskEvidence(request)
  const source = active !== request && /[:：]\s*["“]/u.test(request) && isReadOnlyTaskFrame(active)
  const observation = /\b(?:observed|measured|result|output)\b/i.test(active) || /\b(?:observed|measured)\s+(?:result|output|value)\b/i.test(answer)
  if (!source && (!observation || executed)) return
  const numbers = (text: string): string[] => text.match(/(?<![\p{L}\p{N}_])[-+]?\d+(?:\.\d+)?(?![\p{L}\p{N}_])/gu) ?? []
  const supplied = new Set(numbers(request))
  const prose = answer.replace(/^\s*\d+[.)]\s+/gm, '')
  if (!numbers(prose).some(n => !supplied.has(n))) return
  return 'No observation supports the reported numeric result. Use the supplied material, address all parts of the request, and explain any missing evidence.'
}
