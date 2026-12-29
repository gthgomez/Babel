import { activeHostCheck } from '../sandboxHostCheck.js'
import { lstatSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { foregroundTaskClauses, formatArgvAsCommand, parseForegroundCommandClause } from '../utils/commandArgv.js'
import { physicalWorkspacePath, resolveSandboxProjectPath } from '../utils/projectPath.js'
import { canonicalScopedCommand, matchesForegroundCommandLimit } from './chatForegroundCommitment.js'
import type { ChatToolAction } from './chatToolDefinitions.js'
import { CORRECTION_VERBS, EXCLUSIVE_EDIT_SOURCE, relativeEditLimits } from '../utils/relative-edit-scope.js'
import { conditionalArtifactObject, conditionalArtifactProse, PENDING_EXECUTION_LIMIT, DEFERRED_EXECUTION, protectedEditTargets, scopedEditProhibitions } from '../config/chatTaskClass.js'
import { directEditTargets, testEditRestrictions } from './requestedLocalExecution.js'

interface EditDenial {
  detail: 'task-path-limit' | 'repair-prerequisite' | 'edit-prerequisite'
  observation: string
}

const editLimit = new RegExp(String.raw`(?:^|,\s*|\b(?:and|but)\s+)${EXCLUSIVE_EDIT_SOURCE}$`, 'i')
const pathBan = new RegExp(String.raw`(?:^|,\s*|\b(?:and|but)\s+)(?:please\s+)?(?:do not|don['’]t|never|must not)\s+(?:change|edit|modify|touch|update|remove|delete|${CORRECTION_VERBS})\s+(.+)$`, 'i')
const repair = new RegExp(String.raw`^(?:and\s+)?(?:only\s+)?if\s+(.+?)\s+fails?\b[,\s]+(?:then\s+)?(?:please\s+)?(?:fix|repair|${CORRECTION_VERBS}|resolve|change|edit|modify|patch|update)\b`, 'i')
const run = /^(?:please\s+)?(?:run|execute)\s+(.+)$/i
const repeatSameCheck = /,?\s+(?:and\s+)?(?:re-?run|repeat)\s+(?:it|them|the tests?|the check)$/i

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
    const parts = new RegExp(String.raw`^(.*?)(?:,\s*|\s+)(?:(?:and|then)\s+)?((?:if\s+|(?:fix|repair|${CORRECTION_VERBS}|resolve)\s+.+\bonly if\b|fix\s+(?:any|the)\s+(?:test\s+)?failures\b).*)$`, 'i').exec(line)
    return parts ? [parts[1]!, parts[2]!] : [line]
  })
  const commands = new Set<string | null>()
  let sole = false
  for (const [index, clause] of clauses.entries()) {
    const previous = index ? run.exec(clauses[index - 1]!)?.[1] : undefined
    const subject = repair.exec(clause)?.[1] ??
      new RegExp(String.raw`^(?:please\s+)?(?:fix|repair|${CORRECTION_VERBS}|resolve|change|edit|modify|patch|update)\b.+?\bonly if\s+(.+?)\s+fails?\b`, 'i').exec(clause)?.[1]
    if (!subject && !(previous && /^fix\s+(?:any|the)\s+(?:test\s+)?failures\b/i.test(clause))) continue
    const target = !subject || /^(?:it|they|(?:the )?(?:tests?|suite|check))$/i.test(subject) ? previous : subject
    const command = target ? commandText(target) : null
    commands.add(command)
    // A passing prerequisite cannot discharge a separate deliverable. Only
    // a final instruction to repeat this same check belongs to the condition.
    const obligation = clause.replace(repeatSameCheck, '')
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

// Keep this grammar deliberately small. A direction to do other work, an
// execution qualifier, or an unparsed remainder keeps the foreground fence.
function simpleEdit(clause: string): boolean {
  const object = new RegExp(String.raw`^(?:please\s+)?(?:fix|repair|${CORRECTION_VERBS}|resolve|patch|edit|modify|change|update|implement|add|write|create)\s+(.+)$`, 'i').exec(clause)?.[1]
  if (!object) return false
  const subjects = object.split(/\s+and\s+/i)
  return subjects.every((subject, index) => {
    // A bare word after "and" may itself be an imperative. A determiner
    // or explicit code reference is needed for a second object.
    if (index && !/^(?:(?:the|a|an|this)\s+|\x60)/i.test(subject)) return false
    return subject.split(/\s+(?:in|of|for)\s+/i).every(part => {
      const noun = part.replace(/^(?:the|a|an|this)\s+/i, '')
      if (!/^(?:[a-z_][\w./-]*|\x60[a-z_][\w./-]*\x60)(?:\s+[a-z_][\w-]*){0,2}$/i.test(noun)) return false
      return !/\b(?:now|once|twice|one|single|only|again|repeat\w*|re-?(?:run|try)\w*|runs?|launch\w*|execut\w*|invok\w*|invocation\w*|attempts?|limit\w*|approval|permission|wait|stop|then|after|before|with|without|no|never|not)\b/i.test(noun)
    })
  })
}

/** Only a single suite alongside clear implementation instructions may use
 * the normal verification loop. Unclassified clauses keep foreground custody. */
export function isRepairWithSuite(prose: readonly string[], command: string): boolean {
  const clauses = foregroundTaskClauses(prose)
  const work = clauses.filter(clause => !parseForegroundCommandClause(clause))
  if (!work.length || work.length !== clauses.length - 1) return false
  const conditional = conditionalRepairCommand(prose)
  if (conditional !== undefined && (conditional !== command || work.length !== 1 || !repeatSameCheck.test(work[0]!))) return false
  if (!conditional) return work.every(simpleEdit)
  const edit = work[0]!.replace(repeatSameCheck, '').replace(/^if\s+.+?\s+fails?\b[,\s]+(?:then\s+)?/i, '')
  return simpleEdit(edit)
}

/** A green baseline discharges only a standalone conditional repair. */
export function soleConditionalRepairCommand(prose: readonly string[]): string | undefined {
  const { command, sole } = repairCondition(prose)
  return sole && command ? command : undefined
}

// A filename mention is never an allowlist. Only an explicit exclusivity
// directive narrows writes. Multiple directives intersect, including amendments.
type PathLimit = { paths: string[], exclude: boolean, conditionalCreation?: boolean }

function pathLimits(prose: readonly string[], includeNamedPreservations: boolean): PathLimit[] {
  const limits: PathLimit[] = relativeEditLimits(prose).map(limit => ({ paths: limit.paths, exclude: false }))
  for (const clause of foregroundTaskClauses(prose, true, 'keep-prefix')) {
    const directive = clause.split(/,?\s+(?:and|then)\s+(?=(?:run|rerun|execute)\s+)/i, 1)[0]!
    const match = editLimit.exec(directive)
    if (!match) {
      // A path and a category can share one prohibition. Keep literal
      // paths as exclusions and leave the test category to its own guard.
      const targets = [...protectedEditTargets(directive, includeNamedPreservations)]
      const paths = targets.flatMap(({ target }) => /^[\x60"']?([\w./\\-]+\.[A-Za-z0-9_-]{1,12})[\x60"']?$/.exec(target)?.[1] ?? [])
      if (paths.length && paths.length === targets.filter(({ target }) => /[./\\`]/.test(target)).length &&
          paths.every(p => !p.split(/[\\/]/).includes('..'))) {
        // A conditional creation exception can apply only to an independently
        // admitted output. Unconditional restrictions remain separate limits.
        const conditionalCreation = /^if\b/i.test(directive) && targets.length === 1 && targets[0]!.creationOnly &&
          !PENDING_EXECUTION_LIMIT.test(directive) && !DEFERRED_EXECUTION.test(directive)
        limits.push({ paths, exclude: true, conditionalCreation })
        continue
      }
    }
    const preserved = [...scopedEditProhibitions(directive, includeNamedPreservations)][0]?.object
    const text = match?.slice(1).find(Boolean) ?? pathBan.exec(directive)?.[1] ?? preserved ??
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
  confinePreservationChecks = false,
  completedPreEditCheck?: (command: string) => boolean,
  directedDestination?: string | string[],
  observedInputs?: (destinations: readonly string[]) => boolean,
): EditDenial | undefined {
  const direct = action.type === 'write_file' || action.type === 'str_replace' || action.type === 'apply_patch'
  const process = action.type === 'test_run' || action.type === 'run_command'
  if (!direct && !process && action.type !== 'mcp_request' && !(action.type === 'sub_agent' && action.mutation)) return
  // A mutation-capable child cannot inherit a selective test-file prohibition.
  // Keep inspection and the parent's permitted source edits available.
  if (action.type === 'sub_agent' && action.mutation && testEditRestrictions(prose)) {
    return { detail: 'task-path-limit', observation: 'This delegation cannot enforce the test edit restriction. Use read-only delegation or edit permitted source files directly.' }
  }
  // The verification scope has a closed, separately governed check path.
  // Named input preservation also protects direct edits during ordinary work,
  // whose foreground process routes already apply their own custody rules.
  const limits = pathLimits(observedInputs ? prose.map(conditionalArtifactProse) : prose,
    !process || confinePreservationChecks)
  if (directedDestination) {
    const paths = Array.isArray(directedDestination) ? directedDestination : [directedDestination]
    limits.push({ paths, exclude: false })
    for (const clause of foregroundTaskClauses(prose, true, 'keep-prefix')) {
      const named = conditionalArtifactObject(clause)
      if (named && paths.includes(named)) limits.push({ paths: [named], exclude: true, conditionalCreation: true })
    }
    if (action.type === 'write_file' && observedInputs) {
      // Use the same project path identity as inScope. This removes only the
      // data prerequisite. All independent limits and physical checks remain.
      const target = resolveSandboxProjectPath(root, action.path, true)
      const destination = paths.find(path => resolveSandboxProjectPath(root, path, true) === target)
      for (const limit of limits) {
        if (!destination || !limit.conditionalCreation || !limit.paths.includes(destination)) continue
        if (!observedInputs(paths)) return {
          detail: 'edit-prerequisite',
          observation: 'No write occurred. Read the named inputs completely, evaluate the user’s condition, and create this file only if the condition permits it.',
        }
        limit.paths = []
      }
    }
  }
  const snapshot = process ? activeHostCheck() : undefined
  if (limits.length && !(snapshot && process && action.type === (snapshot.requestedTool ?? 'test_run') && snapshot.command === action.command && (snapshot.requestedRoot ?? snapshot.root) === root)) {
    const targets = direct ? directEditTargets(action) : []
    if (!targets.length || targets.some(target => !inScope(root, target.path, limits))) {
      return { detail: 'task-path-limit', observation: 'This action cannot be confined to the requested files. Nothing started. Inspect the permitted paths or explain the scope conflict.' }
    }
  }
  if (completedPreEditCheck) {
    // Interpret only an exact command with an explicit edit deadline.
    // Completion deadlines stay with ordinary verification policy.
    const prerequisites = foregroundTaskClauses(prose, true, 'keep-prefix').flatMap(clause => {
      const directive = /^((?:please\s+)?(?:run|execute)\s+.+?)\s+before\s+(?:editing|changing|modifying|writing)(?:\s+(?:(?:any|the|project|source)\s+)*(?:code|files?|implementation))?$/i.exec(clause)?.[1]
      const argv = directive && parseForegroundCommandClause(directive)
      return argv ? [formatArgvAsCommand(argv)] : []
    })
    const outstanding = prerequisites.filter(command => !completedPreEditCheck(command))
    if (outstanding.length && !(process && !(action.type === 'run_command' && (action.background || action.detached)) &&
        outstanding.some(command => matchesForegroundCommandLimit(command, action.command, root, action.cwd)))) {
      return { detail: 'edit-prerequisite', observation: 'Run the requested foreground check before editing: ' + outstanding.join(', ') }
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
