import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { isCredentialTargetPath } from '../../authority/protectedPath.js'
import { WorkspaceTransactionManager } from '../../services/workspaceTransactions.js'
import { checkedFileBytes } from '../../utils/checkedFileRead.js'
import type { BoundChatVerifierReceipt } from '../../evidence/chatRevisionBinding.js'
import type { ChatEngineActionExecutorHost } from '../chatEngineContracts.js'
import { isDirectMutationTool } from '../mutationTools.js'
import { parseNativeNodeFooter } from '../nativeTestResultCounts.js'
import { selectReadWindow } from './readWindow.js'
import { recoveryTargetIdentity } from './recoveryIdentity.js'
import { newTestDependencies } from './testImportBridge.js'
import { sameRecoveryBinding, type RecoveryCandidateBinding, type RecoveryReadEvidence } from './workingState.js'

type PriorRead = Omit<RecoveryReadEvidence, 'binding' | 'failureSignature'>

/** A reproduction starts with new assertions, before any implementation edit. */
export interface TestFirstReproduction {
  targets: string[]
  reads: PriorRead[]
}

const hash = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex')

/**
 * A file that failed to load, or an assertion in a setup hook, can count as
 * a failed test. Require an assertion from each case's own runner diagnostic.
 */
export function failedAssertionRegistrations(output: string): { file: string; location: string }[] | undefined {
  const text = stripVTControlCharacters(output).replaceAll('\r', '')
  const counts = parseNativeNodeFooter(text)
  if (!counts?.tests_failed || counts.tests_failed > 64) return
  const rows = [...text.matchAll(/^(test at |[ \t]*location: ['"]?)([^\n]+?):(\d+):(\d+)['"]?$/gm)]
  if (rows.length !== counts.tests_failed) return
  const registrations = []
  for (const [i, match] of rows.entries()) {
    const block = text.slice(match.index, rows[i + 1]?.index)
    if (match[1] === 'test at ') {
      if (!/^test at .+\n✖ .+\n  AssertionError \[ERR_ASSERTION\]/.test(block) ||
          !/\bat (?:async )?Test\.run \(node:internal\/test_runner\//.test(block) || /\bTestHook\.run/.test(block)) return
    } else {
      // Nested error messages are user text and can contain the same labels.
      const indent = match[1]!.split('location:')[0]!
      const fields = block.split('\n' + indent + '...', 1)[0]!.split('\n')
      if (!indent || fields[1] !== indent + "failureType: 'testCodeFailure'" ||
          !fields.includes(indent + "code: 'ERR_ASSERTION'") || !fields.includes(indent + "name: 'AssertionError'")) return
    }
    registrations.push({ file: match[2]!, location: `${match[3]}:${match[4]}` })
  }
  return registrations
}

/**
 * Bind an actual failing run to the exact test addition it exercised. A prior
 * implementation edit, changed assertion, missing receipt or foreign bytes
 * leave ordinary failed-repair admission intact. Never infer a role from a path.
 */
export function observeTestFirstReproduction(
  host: ChatEngineActionExecutorHost,
  root: string,
  receipt: BoundChatVerifierReceipt,
  binding: RecoveryCandidateBinding,
  output: string,
): TestFirstReproduction | undefined {
  const state = host.workingState
  const failed = state.settledFailedVerifier
  if (host.verifierTampered !== false || host.writeCount !== 1 || state.recoveryGate || state.failureSurface ||
      !state.lastMutation || !failed || failed.command !== receipt.command || !sameRecoveryBinding(failed.candidate, binding) ||
      receipt.exit_code === 0 || receipt.stale !== false || !receipt.authority || !receipt.boundRevision ||
      host.toolCallLog.some(row => isDirectMutationTool(row.tool) && row.effect_status === 'indeterminate')) return
  const changes = host.toolCallLog.filter(row => row.effect_status === 'confirmed_change')
  const change = changes[0]
  if (changes.length !== 1 || !change || !isDirectMutationTool(change.tool) || change.exit_code !== 0 ||
      change.error || change.mutation_paths?.length !== 1) return
  const batch = host.parity.sessionEvents.events.filter(event => event.kind === 'mutation_batch').at(-1)
  const absolute = batch?.paths[0]
  if (!batch || batch.status !== 'committed' || batch.paths.length !== 1 || !absolute ||
      batch.seq >= failed.order.seq || !batch.pre_image_hashes || !batch.post_image_hashes) return
  const path = recoveryTargetIdentity(root, absolute)
  const pre = batch.pre_image_hashes[absolute]
  const post = batch.post_image_hashes[absolute]
  if (!path || isCredentialTargetPath(path) || !pre || !post || pre === post ||
      recoveryTargetIdentity(root, change.mutation_paths[0]!) !== path ||
      receipt.boundRevision.fileHashes[path] !== post || recoveryTargetIdentity(root, state.lastMutation.path) !== path) return
  const registrations = failedAssertionRegistrations(output)
  if (!registrations || registrations.some(row => recoveryTargetIdentity(root, row.file) !== path)) return
  const locations = new Set(registrations.map(row => row.location))
  if (locations.size !== registrations.length) return
  const bytes = checkedFileBytes(join(root, path), 256_000, () => recoveryTargetIdentity(root, path) === path)
  if (!bytes || hash(bytes) !== post) return
  const content = bytes.toString('utf8')
  const completeRead = (target: string, digest: string): string | undefined => host.toolCallLog.find(row =>
    row.tool === 'read_file' && row.exit_code === 0 && !row.error && !row.simulated && row.read_revision_hash === digest &&
    row.stdout !== undefined && hash(row.stdout) === digest && recoveryTargetIdentity(root, row.target) === target)?.stdout
  const original = pre === WorkspaceTransactionManager.missingPathDigest() ? '' : completeRead(path, pre)
  if (original === undefined || !content.startsWith(original)) return
  const targets = newTestDependencies({ projectRoot: root, testPath: path, content, addedOffset: original.length, locations })
  if (!targets.length) return
  const reads: PriorRead[] = []
  for (const target of targets) {
    const digest = receipt.boundRevision.fileHashes[target]
    if (!digest) return
    const text = completeRead(target, digest)
    if (text === undefined) continue
    const window = selectReadWindow(text, { kind: 'full' })
    if (window.truncated) continue
    reads.push({ target, tool: 'read_file', observationDigest: digest, window: {
      startLine: window.startLine, endLine: window.endLine, totalLines: window.totalLines,
      completeFile: true, byteTruncated: false,
    } })
  }
  return { targets, reads }
}
