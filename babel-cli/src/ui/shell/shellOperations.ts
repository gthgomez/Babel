/** Dispatch shell selections through the existing repl handlers. */

import type { ReplContext } from '../../interactive/context.js'
import type { ResumeChatSessionOutcome } from '../../interactive/chatSessionResume.js'
import { handleClear, handleMode, handleRetarget } from '../../interactive/commands/config.js'
import { handleCommand } from '../../interactive/commands.js'
import type { ShellCommand } from './shellNavigation.js'

export interface ShellResumeResult {
  readonly ok: boolean
  readonly message?: string
}

/** Injectable leaf operations; defaults are the real production handlers. */
export interface ShellOperationDependencies {
  readonly resumeChatSession?: (
    ctx: ReplContext,
    sessionId: string,
  ) => Promise<ResumeChatSessionOutcome>
}

/**
 * Clear the hosted conversation projection for a genuinely new conversation.
 *
 * The legacy `/clear` host wrote a reset sequence and kept scrollback, so it
 * only reset `chatEngine`. In the hosted shell the transcript is rendered from
 * `ctx.turns`; without clearing them the old conversation stays visible and new
 * turns append to it. `turnCounter` is preserved so turn ids stay monotonic.
 */
export function resetHostedConversation(
  ctx: Pick<
    ReplContext,
    | 'turns'
    | 'lastAssistantAnswer'
    | 'lastAssistantNext'
    | 'lastAssistantStatus'
    | 'lastResolvedTask'
    | 'lastSessionRunDir'
  >,
): void {
  ctx.turns = []
  ctx.lastAssistantAnswer = null
  ctx.lastAssistantNext = null
  ctx.lastAssistantStatus = null
  ctx.lastResolvedTask = null
  ctx.lastSessionRunDir = null
}

/** Real operations an activation can perform. */
export interface ShellCommandOperations {
  resumeSession(id: string): Promise<ShellResumeResult>
  newSession(): ShellResumeResult
  setTarget(root: string): void
  toggleDirectory(root: string): void
  runAction(command: string): Promise<void>
  setMode(mode: string): void
  setModel(model: string): void | Promise<void>
  toggleInspector(key: string): void
}

export interface ShellOperationOutcome {
  readonly command: ShellCommand['kind']
  readonly handled: boolean
  readonly message?: string
}

/** Dispatch one already-resolved shell command to its real operation. */
export async function runShellCommand(
  command: ShellCommand,
  operations: ShellCommandOperations,
): Promise<ShellOperationOutcome> {
  switch (command.kind) {
    case 'session.resume': {
      const result = await operations.resumeSession(command.id)
      return {
        command: command.kind,
        handled: result.ok,
        ...(result.message !== undefined ? { message: result.message } : {}),
      }
    }
    case 'session.new': {
      const result = operations.newSession()
      return { command: command.kind, handled: result.ok,
        ...(result.message !== undefined ? { message: result.message } : {}) }
    }
    case 'target.set':
      operations.setTarget(command.root)
      return { command: command.kind, handled: true }
    case 'project.toggle':
      operations.toggleDirectory(command.root)
      return { command: command.kind, handled: true }
    case 'mode.set':
      operations.setMode(command.mode)
      return { command: command.kind, handled: true }
    case 'model.set':
      await operations.setModel(command.model)
      return { command: command.kind, handled: true }
    case 'action.run':
      await operations.runAction(command.command)
      return { command: command.kind, handled: true }
    case 'inspector.toggle':
      operations.toggleInspector(command.key)
      return { command: command.kind, handled: true }
    case 'none':
      return { command: command.kind, handled: false, message: command.reason }
    default: {
      const exhaustive: never = command
      return { command: 'none', handled: false, message: String(exhaustive) }
    }
  }
}

export interface ShellOperationHost {
  readonly invalidate: (reason: string) => void
  /** Rebind the presentation runtime after the active thread changes. */
  readonly onSessionChanged: (threadId: string | undefined) => void
  readonly onProjectToggle?: (root: string) => void
}

/** Production operations wired to existing ReplContext handlers. */
export function createShellCommandOperations(
  ctx: ReplContext,
  host: ShellOperationHost,
  dependencies: ShellOperationDependencies = {},
): ShellCommandOperations {
  return {
    async resumeSession(id: string): Promise<ShellResumeResult> {
      const { resumeChatSession, formatResumedTerminalNotice } = await import('../../interactive/chatSessionResume.js')
      const resume = dependencies.resumeChatSession ?? resumeChatSession
      const outcome = await resume(ctx, id)
      if (outcome.ok) {
        host.onSessionChanged(ctx.chatEngine?.getEngineRunId() ?? id)
        ctx.shellRuntime?.appendNotice(formatResumedTerminalNotice(outcome.terminal, outcome.missingAcceptanceCriteria, outcome.verifierFreshness, outcome.delivery))
        return { ok: true }
      }
      return { ok: false, message: outcome.message }
    },
    newSession(): ShellResumeResult {
      if (ctx.isRunning || ctx.preparingRun) return { ok: false, message: 'Wait for the current task or preparation to settle, or cancel it, before starting a new conversation.' }
      ctx.chatEngine?.closeAdmissionStore()
      ctx.chatEngine = undefined
      ctx.lastRoutingLabel = null
      if (ctx.state) {
        delete ctx.state.savedPlanId
      }
      handleClear(ctx, [])
      if (!ctx.shellHost) {
        resetHostedConversation(ctx)
        host.onSessionChanged(undefined)
      }
      return { ok: true }
    },
    setTarget(root: string): void {
      if (root !== root.trim()) throw new Error('The selected folder name contains surrounding whitespace.')
      handleRetarget(ctx, [root], true)
      // The hosted target hook already rebound the transcript before the notice.
      if (!ctx.onTargetChanged) host.onSessionChanged(undefined)
    },
    toggleDirectory(root: string): void {
      host.onProjectToggle?.(root)
      host.invalidate('project-toggle')
    },
    setMode(mode: string): void {
      handleMode(ctx, [mode])
      host.invalidate('mode')
    },
    async setModel(model: string): Promise<void> {
      await handleCommand(ctx, `/model ${model}`)
      host.invalidate('model')
    },
    async runAction(command: string): Promise<void> {
      await handleCommand(ctx, command)
    },
    toggleInspector(): void {
      host.invalidate('inspector-toggle')
    },
  }
}
