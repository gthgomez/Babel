import type { ChatProcessRestrictions } from './chatForegroundCommitment.js'
import type { ToolDefinition } from '../runners/base.js'
import type { TaskOperation } from '../config/chatTaskClass.js'
import { filterChatToolNamesForTask, readOnlyTaskShellCommands } from './chatReadOnly.js'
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

/** Project task scope and host-process authority into every model protocol. */
export function availableChatToolNames(names: readonly string[], policy: ChatToolAvailability): string[] {
  if(policy.executionScope?.kind==='conversation')return []
  const env = policy.env ?? process.env
  const taskNames = filterChatToolNamesForTask(
    names, policy.operation, policy.requiredVerifiers ?? [], env, policy.foregroundCommands,
  )
  const allowLsp = canUseChatLsp({ hostFallbackAllowed: policy.hostFallbackAllowed === true,
    ...(policy.operation ? { operation: policy.operation } : {}), env })
  return [...new Set(taskNames)].filter(name =>
    (name !== 'lsp' || allowLsp) &&
    !(policy.processRestrictions?.commands && ['run_command', 'test_run', 'await_command'].includes(name)) &&
    !(policy.processRestrictions?.tests && name === 'test_run'))
}

/** Native schemas and generated text manuals share the same name projection. */
export function availableChatTools(tools: ToolDefinition[], policy: ChatToolAvailability): ToolDefinition[] {
  const names = new Set(availableChatToolNames(tools.map(tool => tool.function.name), policy))
  return tools.filter(tool => names.has(tool.function.name)).map(tool => {
    if (policy.operation !== 'READ_ONLY' || !['run_command', 'test_run'].includes(tool.function.name)) return tool
    const parameters = tool.function.parameters as { properties?: Record<string, unknown> }
    const properties = Object.fromEntries(Object.entries(parameters.properties ?? {})
      .filter(([name]) => name !== 'background' && name !== 'detached'))
    const commands = readOnlyTaskShellCommands(tool.function.name, policy.requiredVerifiers ?? [], policy.foregroundCommands)
    properties['command'] = { type: 'string', enum: [...new Set(commands.map(command => command.trim()))] }
    return { ...tool, function: { ...tool.function,
      description: 'Run an exact command required by the task in the foreground within the governed project scope.',
      parameters: { ...tool.function.parameters, properties, additionalProperties: false },
    } }
  })
}
