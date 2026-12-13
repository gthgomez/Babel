import { createHash } from 'node:crypto'
import { sha256Canonical } from '../acceptance/canonical.js'
import { isCredentialTargetPath } from '../authority/protectedPath.js'
import { redactSecrets } from '../utils/redaction.js'
import type { ForegroundEffectReceipt } from './foregroundEffectReceipt.js'
import type { AcceptanceRequirementV1, TaskContractV1 } from './taskContract.js'
import { REQUESTED_LOCAL_EXECUTION_KIND } from './requestedLocalExecution.js'

const proofPrefix = 'foreground-line:v1:'
const operationPrefix = 'Requested foreground effect: '
const digest = (line: string) => createHash('sha256').update(line, 'utf8').digest('hex')

/** Require one literal job and one complete, unambiguous output assertion. */
function outputLine(request: string, job: AcceptanceRequirementV1, description: string) {
  if (!job.required || job.verification.kind !== REQUESTED_LOCAL_EXECUTION_KIND ||
      !job.description.startsWith(operationPrefix) || redactSecrets(request) !== request) return
  const command = job.description.slice(operationPrefix.length)
  const match = /^(?:please )?(?:run|execute) [\w./-]+\.(?:mjs|js|py|cjs) to (?:create|generate) ([\w./-]+) from [\w./-]+$/i.exec(command)
  const path = match?.[1]
  if (!path || isCredentialTargetPath(path) || path.split('/').some(p => !p || p === '.' || p === '..') ||
      !request.startsWith(command + '.')) return
  const tail = request.slice(command.length + 1)
  const bullet = /^\r?\nRequirements:\r?\n- (.+)$/u.exec(tail)
  const sentence = bullet ? bullet[1]! : tail.startsWith(' Make sure ') ? tail.slice(11) : ''
  if (description !== (bullet ? sentence : request)) return
  const prefix = path + (bullet ? ' must contain' : ' contains') + ' exactly the line '
  if (!sentence.startsWith(prefix)) return
  const line = /^"([^"\\\p{C}\p{Zl}\p{Zp}]{1,512})"\.?$/u.exec(sentence.slice(prefix.length))?.[1]
  if (!line) return
  // A single line may be unterminated or end with one LF or CRLF. Never trim its contents.
  const hashes = [line, line + '\n', line + '\r\n'].map(digest)
  const target = proofPrefix + sha256Canonical({ job: job.id, path, hashes })
  return { path, hashes, target }
}

/** Freeze the expectation without granting another command or suppressing any other work. */
export function bindRequestedOutputLine(
  request: string,
  criteria: readonly AcceptanceRequirementV1[],
  jobs: readonly AcceptanceRequirementV1[],
): readonly AcceptanceRequirementV1[] {
  if (jobs.length !== 1) return criteria
  const job = jobs[0]!
  // Fresh objective capture also retains the opening operation before a
  // Requirements list. This exact job already carries that obligation. Only
  // consolidate it when the complete request binds to the same literal line;
  // any additional goal or constraint still prevents this bounded adapter.
  const operation = job.description.startsWith(operationPrefix)
    ? job.description.slice(operationPrefix.length) + '.' : undefined
  const distinct = criteria.filter(item => item.description !== operation)
  const requirement = distinct[0]
  if (distinct.length !== 1 || criteria.length > 2 || !requirement?.required ||
      !requirement.verification.verifier_id.startsWith('meaning:')) return criteria
  const expected = outputLine(request, job, requirement.description)
  if (!expected) return criteria
  return [{
    ...requirement, type: 'runtime',
    verification_strategy: 'Compare the captured output of the requested process with the exact requested line.',
    verification: { kind: REQUESTED_LOCAL_EXECUTION_KIND, working_directory: '.',
      verifier_id: expected.target, target: expected.target },
  }]
}

/** Input must already be a current, ledger-backed, child-attributed observation. */
export function matchingOutputLine(
  contract: TaskContractV1, job: AcceptanceRequirementV1, receipt: ForegroundEffectReceipt,
): AcceptanceRequirementV1 | undefined {
  const output = receipt.output
  if (!output?.source || output.before !== null || receipt.criterion_id !== job.id ||
      receipt.contract_hash !== contract.contract_hash || receipt.task_id !== contract.task_id) return
  return contract.acceptance.find(item => {
    const spec = item.verification
    if (!item.required || item.type !== 'runtime' || spec.kind !== REQUESTED_LOCAL_EXECUTION_KIND ||
        !spec.target?.startsWith(proofPrefix) || spec.verifier_id !== spec.target) return false
    const expected = outputLine(contract.user_request, job, item.description)
    return expected?.target === spec.target && expected.path === output.path && expected.hashes.includes(output.after)
  })
}
