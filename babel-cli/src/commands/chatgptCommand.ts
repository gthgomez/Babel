import { getActiveExecutionPolicyChoice, resolveExecutionPolicyChoice } from '../config/executionPolicySelection.js'
import { constrainNewSessionPolicy, recordNewSessionPolicy, resolveResumedSessionPolicy } from '../config/sessionExecutionPolicy.js'
import { resolveEffectiveExecutionBoundary } from '../config/effectiveExecutionBoundary.js'
import { acquireSessionPolicyLease } from '../config/sessionPolicyLease.js'
import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { inspectWorkspaceTrust } from '../config/workspaceTrust.js'
import { planPolicy } from '../runners/chatgptPlan.js'
import { signIn } from '../runners/chatgptSignIn.js'
import type { ChatEvent } from '../agent/chatEngineContracts.js'

export function bindTerminalStop(terminal: ReturnType<typeof createInterface>, cancel: () => void): AbortSignal {
  const stop = new AbortController()
  const abort = () => {
    if (stop.signal.aborted) return
    stop.abort()
    cancel()
  }
  terminal.once('SIGINT', abort)
  terminal.once('close', abort)
  return stop.signal
}

export function terminalStatus(event: Pick<Extract<ChatEvent, { type: 'done' }>, 'outcome' | 'status' | 'budgetExceeded' | 'delivery'>) {
  const verified = event.delivery?.behavior_verified
  return [
    'Outcome ' + (event.outcome ?? event.status ?? 'unknown'),
    'Behavior verified ' + (verified === undefined ? 'unknown' : verified ? 'yes' : 'no'),
    ...(event.budgetExceeded ? ['Budget exhausted'] : []),
  ].join(' | ')
}

/** Interactive subscription-only AUTO. The normal ChatEngine owns all actions. */
export async function runChatGPT(options: { check?: boolean, model?: string, resume?: string }): Promise<void> {
  if (!stdin.isTTY || !stdout.isTTY) throw new Error('Sign in from an interactive terminal.')
  if (process.env.BABEL_NATIVE_TOOLS === 'disabled' || ['legacy', 'text'].includes(process.env.BABEL_TOOL_PROFILE ?? '')) {
    throw new Error('ChatGPT plan usage requires native tools.')
  }
  if (options.resume !== undefined) {
    const { isSafeChatSessionId } = await import('../interactive/execution/chatResumeHeadless.js')
    if (options.check || !isSafeChatSessionId(options.resume)) throw new Error('Invalid resume request.')
  }
  if (options.model) planPolicy(options.model)
  if (!options.check && !inspectWorkspaceTrust(process.cwd()).trusted) {
    throw new Error('Select a trusted project or use --check for model discovery only.')
  }
  const session = await signIn(url => {
    stdout.write('Continue with ChatGPT in your browser\n' + url + '\n')
  }).catch((error: unknown) => {
    const safe = ['No ChatGPT plan grant.', 'Account model catalog unavailable.', 'Sign-in timed out.', 'Sign-in declined.']
    if (error instanceof Error && safe.includes(error.message)) throw error
    throw new Error('ChatGPT sign-in or model discovery failed. No inference was requested.')
  })
  stdout.write('Available ChatGPT models — ' + (session.models.join(', ') || 'none') + '\n')
  if (!session.models.length || (options.model && !session.models.includes(options.model))) {
    throw new Error('Requested ChatGPT model unavailable for this account.')
  }
  if (options.check) return
  const terminal = createInterface({ input: stdin, output: stdout })
  let engine: import('../agent/chatEngine.js').ChatEngine | undefined
  const signal = bindTerminalStop(terminal, () => engine?.cancel())
  const ask = (prompt: string) => terminal.question(prompt, { signal })
  try {
    const model = options.model ?? (await ask('Exact model ID > ')).trim()
    if (!session.models.includes(model)) throw new Error('That model is unavailable for this account.')
    stdout.write('Check https://chatgpt.com/settings/usage for Babel. This client cannot read your balance.\n' +
      'Proceed only if paid credit use is disabled and included usage remains after pending requests.\n')
    const answer = await ask('Confirm by typing included-only or press Enter to stop > ')
    if (answer !== 'included-only') return
    const runner = session.connect(model, 12)
    const profile = process.env.BABEL_EXECUTION_PROFILE
    const active = getActiveExecutionPolicyChoice()
    const executionPolicy = options.resume
      ? resolveResumedSessionPolicy(options.resume, active?.source === 'explicit' || active?.source === 'migration' ? active.profile : undefined)
      : active ?? constrainNewSessionPolicy(resolveExecutionPolicyChoice({
      ...(profile !== undefined ? { environmentProfile: profile } : {}), defaultProfile: 'host_native',
    }))
    stdout.write(resolveEffectiveExecutionBoundary({ profile: executionPolicy.profile }).disclosure + '\n')
    const { openSessionAdmissionStore } = await import('../cli/runsLayout.js')
    const { ChatEngine } = await import('../agent/chatEngine.js')
    const settings = { projectRoot: process.cwd(), operation: 'AUTO' as const, executionProfile: 'chat' as const,
      executionPolicy, model, providerPolicy: planPolicy(model), providerRunner: runner }
    if (signal.aborted) return
    try {
      if (options.resume) {
        const { openResumedChatEngine } = await import('../interactive/execution/chatResumeHeadless.js')
        engine = await openResumedChatEngine(options.resume, { ...settings, task: '' })
      }
      while (!signal.aborted && runner.remaining > 0) {
        const text = (await ask('AUTO [' + model + ', ' + runner.remaining + ' requests left] > ')).trim()
        if (signal.aborted || !text || text === '/exit') break
        if (!engine) {
          engine = new ChatEngine({ ...settings, task: text })
          const lease = acquireSessionPolicyLease(engine.getEngineRunId())
          try {
            recordNewSessionPolicy(engine)
            const admission = openSessionAdmissionStore(engine.getEngineRunId())
            if (!admission.ok) throw new Error('Session admission unavailable. No request was sent.')
            engine.attachAdmissionStore(admission.store)
            engine.attachSessionPolicyLease(lease)
            stdout.write('Session ' + engine.getEngineRunId() + '\n')
          } catch (error) { lease.release(); throw error }
        }
        for await (const event of engine.submitMessageStream(text)) {
          if (runner.failure) throw new Error('ChatGPT plan stopped. ' + runner.failure)
          if (event.type === 'done') stdout.write(event.answer + '\n' + terminalStatus(event) + '\n')
          if (event.type === 'tool_failed') stdout.write('Tool failed — ' + event.tool +
            ' | exit ' + (event.exitCode ?? 'unknown') + ' | effect ' + (event.effect_status ?? 'unknown') + '\n')
          if (event.type === 'cancelled') { stdout.write('Outcome CANCELLED\n'); return }
          if (event.type === 'failed') throw new Error('Chat stopped (' + (event.outcome ?? event.status ?? 'failed') +
            '). Check the session before retrying.')
        }
      }
    } finally { engine?.closeAdmissionStore() }
  } catch (error) {
    if (!signal.aborted || !(error instanceof Error) || error.name !== 'AbortError') throw error
  } finally {
    engine = undefined
    terminal.close()
  }
}
