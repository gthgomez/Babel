import { activeHostCheck } from '../sandboxHostCheck.js'
import { lstatSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { foregroundTaskClauses } from '../utils/commandArgv.js'
import { physicalWorkspacePath, resolveSandboxProjectPath } from '../utils/projectPath.js'
import { canonicalScopedCommand, matchesForegroundCommandLimit } from './chatForegroundCommitment.js'
import type { ChatToolAction } from './chatToolDefinitions.js'
import { relativeEditLimits } from '../utils/relative-edit-scope.js'
import { scopedEditProhibitions } from '../config/chatTaskClass.js'
import { directEditTargets } from './requestedLocalExecution.js'

interface EditDenial {
  detail: 'task-path-limit' | 'repair-prerequisite'
  observation: string
}

const editLimit = /(?:^|,\s*|\b(?:and|but)\s+)(?:please\s+)?(?:(?:only\s+(?:change|edit|modify|touch|update|fix)|(?:change|edit|modify|touch|update|fix)\s+only)\s+(.+)|(?:change|edit|modify|touch|update|fix)\s+(.+)\s+only)$/i
const pathBan = /(?:^|,\s*|\b(?:and|but)\s+)(?:please\s+)?(?:do not|don['’]t|never|must not)\s+(?:change|edit|modify|touch|update|remove|delete)\s+(.+)$/i
const repair = /^(?:and\s+)?(?:only\s+)?if\s+(.+?)\s+fails?\b[,\s]+(?:then\s+)?(?:please\s+)?(?:fix|repair|correct|resolve|change|edit|modify|patch|update)\b/i
const run = /^(?:please\s+)?(?:run|execute)\s+(.+)$/i

function commandText(command: string): string | null {
  return canonicalScopedCommand(/^`([^`]+)`$/.exec(command)?.[1] ?? command)
}

// Parse one action prerequisite for both dispatch and final assessment.
// A bare "it" must resolve to the adjacent user-named command. Never guess
// that a discovered default suite is the check the user had in mind.
function repairCondition(prose: readonly string[]): {
  command: string | null | undefined
  sole: boolean
} {
  const clauses = foregroundTaskClauses(prose, true, 'keep-prefix').flatMap(line => {
    if (!run.test(line)) return [line]
    const parts = /^(.*?)(?:,\s*|\s+)(?:(?:and|then)\s+)?((?:if\s+|(?:fix|repair|correct|resolve)\s+.+\bonly if\b|fix\s+(?:any|the)\s+(?:test\s+)?failures\b).*)$/i.exec(line)
    return parts ? [parts[1]!, parts[2]!] : [line]
  })
  const commands = new Set<string | null>()
  let sole = false
  for (const [index, clause] of clauses.entries()) {
    const previous = index ? run.exec(clauses[index - 1]!)?.[1] : undefined
    const subject = repair.exec(clause)?.[1] ??
      /^(?:please\s+)?(?:fix|repair|correct|resolve|change|edit|modify|patch|update)\b.+?\bonly if\s+(.+?)\s+fails?\b/i.exec(clause)?.[1]
    if (!subject && !(previous && /^fix\s+(?:any|the)\s+(?:test\s+)?failures\b/i.test(clause))) continue
    const target = !subject || /^(?:it|they|(?:the )?(?:tests?|suite|check))$/i.test(subject) ? previous : subject
    const command = target ? commandText(target) : null
    commands.add(command)
    // A passing prerequisite cannot discharge a separate deliverable. Only
    // a final instruction to repeat this same check belongs to the condition.
    const obligation = clause.replace(/,?\s+(?:and\s+)?(?:re-?run|repeat)\s+(?:it|them|the tests?|the check)$/i, '')
    sole = index === clauses.length - 1 &&
      (index === 0 || (index === 1 && !!previous && commandText(previous) === command)) &&
      !/\b(?:also|then|and|otherwise|afterwards|regardless)\b/i.test(obligation)
  }
  return { command: commands.size > 1 ? null : commands.values().next().value, sole }
}

/** Null indicates an ambiguous or unnamed prerequisite, never permission. */
export function conditionalRepairCommand(prose: readonly string[]): string | null | undefined {
  return repairCondition(prose).command
}

/** A green baseline discharges only a standalone conditional repair. */
export function soleConditionalRepairCommand(prose: readonly string[]): string | undefined {
  const { command, sole } = repairCondition(prose)
  return sole && command ? command : undefined
}

// A filename mention is never an allowlist. Only an explicit exclusivity
// directive narrows writes. Multiple directives intersect, including amendments.
type PathLimit = { paths: string[], exclude: boolean }

function pathLimits(prose: readonly string[]): PathLimit[] {
  const limits: PathLimit[] = relativeEditLimits(prose).map(limit => ({ paths: limit.paths, exclude: false }))
  for (const clause of foregroundTaskClauses(prose, true, 'keep-prefix')) {
    const directive = clause.split(/,?\s+(?:and|then)\s+(?=(?:run|rerun|execute)\s+)/i, 1)[0]!
    const match = editLimit.exec(directive)
    const preserved = [...scopedEditProhibitions(directive)][0]?.object
    const text = match?.[1] ?? match?.[2] ?? pathBan.exec(directive)?.[1] ?? preserved ??
      /^(?:no changes? to |keep )(.+?)(?: unchanged| intact)?$/i.exec(directive)?.[1]
    if (!text || (!/^(?:README|CHANGELOG|LICENSE|Makefile|Dockerfile)$/.test(text) && !/[./\\`]/.test(text))) continue
    const targets = text.replace(/^(?:the\s+)?files?\s+/i, '').replace(/\s+to\s+.+$/i, '').split(/,\s*(?:and\s+)?|\s+(?:and|or)\s+/i)
    const paths = targets.map(target => /^(?:`([^`]+)`|"([^"]+)"|'([^']+)'|([\p{L}\p{N}_.\/\\-]+))$/u.exec(target.trim())?.slice(1).find(Boolean))
    const valid = paths.every((p): p is string => !!p && !p.split(/[\\/]/).includes('..'))
    limits.push({ paths: valid ? paths : [], exclude: valid && !match })
  }
  return limits
}

function inScope(root: string, path: string, limits: PathLimit[]): boolean {
  const absolute = resolveSandboxProjectPath(root, path, true)
  const name = relative(root, absolute)
  if (!name || name === '..' || name.startsWith('..' + sep) || isAbsolute(name)) return false
  if (!limits.every(({ paths, exclude }) => exclude !== paths.some(p => {
    const target = resolveSandboxProjectPath(root, p, true)
    return absolute === target || (/[\\/]$/.test(p) && absolute.startsWith(target + sep))
  }))) return false
  // A different destination through an alias or a shared inode defeats
  // lexical exclusivity, even if both names are inside the workspace.
  try {
    if (physicalWorkspacePath(root, absolute) !== resolve(physicalWorkspacePath(root, root), name)) return false
    const entry = lstatSync(absolute, { throwIfNoEntry: false })
    return !entry || (entry.isFile() && entry.nlink === 1)
  } catch {
    return false
  }
}

/** Apply operator constraints before all direct writes, delegated edits and opaque process effects. */
export function taskEditDenial(
  prose: readonly string[], action: ChatToolAction, root: string,
  failed: (command: string) => boolean,
): EditDenial | undefined {
  const direct = action.type === 'write_file' || action.type === 'str_replace' || action.type === 'apply_patch'
  const process = action.type === 'test_run' || action.type === 'run_command'
  if (!direct && !process && action.type !== 'mcp_request' && !(action.type === 'sub_agent' && action.mutation)) return
  const limits = pathLimits(prose)
  const snapshot = action.type === 'test_run' ? activeHostCheck() : undefined
  if (limits.length && !(snapshot && action.type === 'test_run' && snapshot.command === action.command && snapshot.root === root)) {
    const targets = direct ? directEditTargets(action) : []
    if (!targets.length || targets.some(target => !inScope(root, target.path, limits))) {
      return { detail: 'task-path-limit', observation: 'This action cannot be confined to the requested files. Nothing started. Inspect the permitted paths or explain the scope conflict.' }
    }
  }
  const condition = conditionalRepairCommand(prose)
  if (condition === undefined) return
  if (condition && process && !(action.type === 'run_command' && (action.background || action.detached)) &&
      matchesForegroundCommandLimit(condition, action.command, root, action.cwd)) return
  if (direct && condition && failed(condition)) return
  return { detail: 'repair-prerequisite', observation: condition
    ? 'The requested check must demonstrate a current failure before editing. Run the exact foreground check at the project root. If it passes, report that result without edits.'
    : 'The prerequisite for this repair is ambiguous. Inspect the project and clarify the required check before editing.' }
}
