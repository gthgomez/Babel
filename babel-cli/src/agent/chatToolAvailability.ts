import { canonicalScopedCommand, type ChatProcessRestrictions } from './chatForegroundCommitment.js'
import type { ToolDefinition } from '../runners/base.js'
import type { TaskOperation } from '../config/chatTaskClass.js'
import { filterChatToolNamesForTask, readOnlyTaskShellCommands } from './chatReadOnly.js'
import { isAuthoritativeVerifierCommand } from './completionGatePolicy.js'
import { canUseChatLsp } from './chatLspPolicy.js'
import type {ChatExecutionScope} from './chatExecutionScope.js'

export interface ChatToolAvailability {
  executionScope?: ChatExecutionScope | undefined
  operation?: TaskOperation | undefined
  requiredVerifiers?: readonly string[] | undefined
  foregroundCommands?: readonly string[] | undefined
  processRestrictions?: ChatProcessRestrictions | undefined
  hostFallbackAllowed?: boolean | undefined
  env?: NodeJS.ProcessEnv | undefined
}

function scopeVerification(policy: ChatToolAvailability): ChatToolAvailability {
  const checks = policy.processRestrictions?.verificationOnly
  if (checks) {
    const { verification: _generic, ...processRestrictions } = policy.processRestrictions!
    return { ...policy, operation: 'READ_ONLY', requiredVerifiers: checks, processRestrictions }
  }
  return policy.processRestrictions?.verification ? { ...policy, operation: 'READ_ONLY' } : policy
}

/** Project task scope and host-process authority into every model protocol. */
export function availableChatToolNames(names: readonly string[], policy: ChatToolAvailability): string[] {
  policy = scopeVerification(policy)
  if(policy.executionScope?.kind==='conversation')return []
  const env = policy.env ?? process.env
  const restrictions = policy.processRestrictions
  const onlyCommand = restrictions?.onlyCommand
  const verifiers = policy.requiredVerifiers ?? []
  const offeredVerifiers = onlyCommand
    ? verifiers.filter(command => canonicalScopedCommand(command) === onlyCommand) : verifiers
  const taskNames = filterChatToolNamesForTask(
    names, policy.operation, offeredVerifiers, env, policy.foregroundCommands,
    policy.processRestrictions?.verification,
  )
  const allowLsp = canUseChatLsp({ hostFallbackAllowed: policy.hostFallbackAllowed === true,
    ...(policy.operation ? { operation: policy.operation } : {}), env })
  return [...new Set(taskNames)].filter(name =>
    (name !== 'lsp' || allowLsp) &&
    !((restrictions?.commands || onlyCommand === null) && ['run_command', 'test_run', 'await_command'].includes(name)) &&
    !(onlyCommand !== undefined && name === 'await_command') &&
    !(name === 'test_run' && (restrictions?.tests ||
      (onlyCommand !== undefined && !isAuthoritativeVerifierCommand(onlyCommand, offeredVerifiers)))))
}

/** Native schemas and generated text manuals share the same name projection. */
export function availableChatTools(tools: ToolDefinition[], policy: ChatToolAvailability): ToolDefinition[] {
  policy = scopeVerification(policy)
  const names = new Set(availableChatToolNames(tools.map(tool => tool.function.name), policy))
  return tools.filter(tool => names.has(tool.function.name)).map(tool => {
    const { name, parameters } = tool.function
    const restrictions = policy.processRestrictions
    const verification = restrictions?.verification
    const onlyCommand = restrictions?.onlyCommand
    const fields = (parameters as { properties?: Record<string, unknown> }).properties
    if (name === 'write_file' && verification?.allowNewFiles) {
      return { ...tool, function: { ...tool.function,
        description: 'Create a verification asset in a test/spec/verification path or a check/verify script, or correct an unchanged asset this task created. Pre-existing files and externally changed assets cannot be overwritten; implementation edits are outside this task.',
      } }
    }
    if (name === 'sub_agent' && (policy.operation === 'READ_ONLY' || restrictions?.commands || onlyCommand !== undefined)) {
      return { ...tool, function: { ...tool.function,
        description: 'Delegate a read-only investigation. The child cannot edit the project.',
        parameters: { ...parameters, properties: { ...fields, mutation: { type: 'boolean', enum: [false] } } },
      } }
    }
    if ((policy.operation !== 'READ_ONLY' && onlyCommand === undefined) || !['run_command', 'test_run'].includes(name)) return tool
    const properties = Object.fromEntries(Object.entries(fields ?? {})
      .filter(([key]) => key !== 'background' && key !== 'detached'))
    const commands = onlyCommand
      ? [onlyCommand] : readOnlyTaskShellCommands(name, policy.requiredVerifiers ?? [], policy.foregroundCommands)
    properties['command'] = verification && onlyCommand === undefined
      ? { type: 'string', description: 'A single foreground local verifier command. Existing execution permission and task restrictions still apply.' }
      : { type: 'string', enum: [...new Set(commands.map(command => command.trim()))] }
    if (onlyCommand && properties['cwd']) properties['cwd'] = { type: 'string', enum: ['.'] }
    return { ...tool, function: { ...tool.function,
      description: onlyCommand
        ? 'Propose the exact foreground command within the current task limit. Execution requires existing permission.'
        : verification
          ? 'Run a foreground local verification command. This does not authorize implementation changes, arbitrary scripts or external effects.'
          : 'Run an exact command required by the task in the foreground within the governed project scope.',
      parameters: { ...parameters, properties, additionalProperties: false },
    } }
  })
}
