/** One command grammar for CLI and slash connection/model/settings operations. */
import { isDeepStrictEqual } from 'node:util'
import { Command, CommanderError } from 'commander'
import { credentialAccountIds, parseBudgetUsd, readUserSettings, resolveEffectiveSettings } from '../config/userSettings.js'
import { checkSelectedConnection, connectProvider, connectionCredential, connectionStatus, invalidateConnectionChecks, listConnectionModels, listConnections, resolveConnectionReference, resolveScopedModelReference, savePreferences, selectConnection, selectModel, type SaveScope, type SelectionSession } from '../services/connectionSettings.js'
import { inspectDefaults } from '../services/defaultsInspection.js'
import { connectionModelSelector } from '../config/connectionModelPolicy.js'
import type { ReplContext } from '../interactive/context.js'
import { assertInteractiveRunAvailable } from '../interactive/context.js'
import { CommandPalette } from '../ui/palette.js'
import { withExclusiveStdin } from '../ui/inputCoordinator.js'
import { describeCredentialEdit, editProviderCredential, promptForProviderCredential } from '../config/interactiveCredential.js'
import { getCredentialSource } from '../config/envBootstrap.js'
import { getProviderSpec, resolveProviderSetupId } from '../runners/providerRegistry.js'

interface CommandHost {
  session?: SelectionSession
  projectRoot?: string
  interactive?: boolean
  emit?: (text: string) => void
  structuredEvidence?: () => object
  select?: (selection: SelectionSession) => void
  reportCredential?: (text: string) => void
  editCredential?: (edit: () => Promise<void>) => Promise<void>
  isCurrentSelection?: () => boolean
  refreshCredential?: () => void
  recordCheck?: (result: Awaited<ReturnType<typeof checkSelectedConnection>>) => void
  continueUnverified?: () => void
}

interface OutputOptions { json?: boolean }

function statusLines(result: ReturnType<typeof connectionStatus>): string[] {
  const reasons: Record<string, string> = {
    model_policy_unavailable: 'Model policy is unavailable',
    enterprise_policy_blocked: 'Model is blocked by policy',
    setup_required: 'Provider or model setup required',
    offline_blocked: 'Selected connection is unavailable offline',
    credential_missing: 'Required credential is missing',
    ready_unverified: 'Configured',
  }
  const credential = result.credential
  return [
    `Connection: ${result.connection ?? 'none selected'}${result.provider ? ` (${result.provider}, ${result.selectionSource})` : ''}`,
    `Model: ${result.model ?? 'none selected'} (${result.modelSource})`,
    credential.required ? `Credential: ${credential.variable ?? 'required'} · ${credential.present ? credential.source ?? 'present' : 'missing'}` : 'Credential: not required for the current selection',
    `${reasons[result.reason] ?? "Selection needs attention"}. Connectivity and inference unverified.`,
    `Next: ${result.nextCommand}`,
  ]
}

function checkLines(result: Awaited<ReturnType<typeof checkSelectedConnection>>, interactive: boolean): string[] {
  const messages = {
    setup_required: 'Select a connection before checking provider metadata.',
    unavailable: 'Provider metadata could not be verified.',
    offline: 'Provider metadata check unavailable in offline mode.',
    superseded: 'The connection or credential changed during the metadata check.',
    rejected: 'The provider rejected the credential at its metadata endpoint.',
    authenticated: 'The metadata endpoint accepted the credential.',
    public_catalog: 'Public catalog available. Authentication remains unverified.',
  }
  const next = 'nextCommand' in result ? result.nextCommand : undefined
  return [
    `Metadata check: ${result.connection ?? 'no connection selected'}`,
    messages[result.status],
    ...('models' in result ? [`Catalog: ${result.models.length} models · selected model ${result.modelVisibility === 'listed' ? 'listed' : 'visibility unverified'}.`] : []),
    'Inference unverified.',
    ...(next ? [interactive ? `Next: ${next}` : 'Next: Run babel-harness provider status to inspect the credential source, then update that source or repair the key from inside Babel.'] : []),
  ]
}

function scope(value: string | undefined): SaveScope | undefined {
  if (value === undefined) return undefined
  if (value !== 'user' && value !== 'project') throw new Error('--save must be user or project.')
  return value
}

function authorizeCredentialAccounts(variable: string, accounts: readonly string[], shared: string | undefined): void {
  if (accounts.length < 2 && shared === undefined) return
  if (accounts.length < 2) throw new Error(`Credential ${variable} is no longer shared. Review the account and retry without --shared.`)
  const disclosed = accounts.join(', ')
  const authorized = shared?.split(',').map(account => account.trim()).sort()
  if (!isDeepStrictEqual(authorized, accounts)) {
    throw new Error(`Credential ${variable} is used by these saved accounts: ${disclosed}. To change this shared key, specify --shared ${accounts.join(',')} exactly. For an independent key, use setup to create a separate named account.`)
  }
}

/** Register the same grammar on a real CLI or a temporary slash parser. */
export function registerConnectionCommands(program: Command, host: CommandHost = {}): void {
  const write = host.emit ?? (text => process.stdout.write(`${text}\n`))
  const emit = (options: OutputOptions, value: object, human: () => string[]): void => {
    write(options.json
      ? JSON.stringify({ ...value, ...host.structuredEvidence?.() }, null, 2)
      : human().map(line => line.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')).join('\n'))
  }
  const jsonOption = (command: Command) => command.option('--json', 'Emit structured JSON')
  const selectionOptions = (command: Command) => command.option('--save <scope>', 'Persist explicitly: user or project').option('--json', 'Emit structured JSON')
  const requireScope = (save: SaveScope | undefined): void => {
    if (!host.interactive && !save) throw new Error('Use --save user|project to retain a CLI selection. Inside Babel, /provider use and /model use change only the current session.')
  }
  const provider = program.command('provider').description('Manage provider connections and credential references')
  jsonOption(provider.command('list').description('List providers, capabilities and configured connections')).action((options: OutputOptions) => {
    const result = listConnections()
    emit(options, result, () => [
      'Configured connections',
      ...(result.connections.length ? result.connections.map(item => `  ${item.id} · ${item.provider} · ${item.model ?? 'no default model'}`) : ['  None. Run setup to add one.']),
      `Providers: ${result.providers.map(item => item.id).join(', ')}`,
    ])
  })
  const showStatus = (options: OutputOptions) => {
    const result = connectionStatus(host.session, host.projectRoot)
    emit(options, result, () => statusLines(result))
  }
  jsonOption(provider.command('status').description('Show exact selection and local prerequisites; no network request')).action(showStatus)
  jsonOption(provider.command('check').description('Request account or public catalog metadata for the selected connection'))
    .action(async (options: OutputOptions) => {
      const result = await checkSelectedConnection(host.session, host.projectRoot, process.env, host.isCurrentSelection)
      host.recordCheck?.(result)
      if (!host.interactive || result.status !== 'superseded') emit(options, result, () => checkLines(result, host.interactive === true))
    })
  if (host.continueUnverified) {
    provider.command('continue').description('Allow chat with the current unverified connection').action(host.continueUnverified)
  }
  if (!host.interactive) {
    provider.command('key <provider>').description('Add or replace a provider’s default key in your private CLI profile using masked entry')
      .option('--shared <accounts>', 'Authorize the exact comma-separated list of affected accounts')
      .action(async (id: string, options: { shared?: string }) => {
        const providerId = resolveProviderSetupId(id)
        if (!providerId) throw new Error('Choose an exact provider ID from provider list.')
        const spec = getProviderSpec(providerId)
        if (spec.authorityConformance !== 'certified' || !spec.requiresCredential || !spec.credentialEnvVar) {
          throw new Error('Choose a certified provider with a default API key from provider list.')
        }
        const variable = spec.credentialEnvVar
        const accounts = credentialAccountIds(readUserSettings(), variable)
        authorizeCredentialAccounts(variable, accounts, options.shared)
        if (accounts.length > 1) process.stderr.write(`Affected accounts: ${accounts.join(', ')}.\n`)
        process.stderr.write(`Add or replace ${variable} for ${providerId === 'opencode-go' ? 'OpenCode' : providerId} in your private CLI profile. No request is sent.\n`)
        if (!await promptForProviderCredential(variable, process.env, { replace: true, approvedAccounts: accounts })) {
          throw new Error('Open a standalone interactive CLI terminal to enter your key.')
        }
        process.stderr.write(`Remove or update any ${variable} override in your shell or opted-in project before the next launch. Connectivity is unverified.\n`)
      })
  }
  if (host.editCredential) {
    const withTerminal = host.editCredential
    const report = host.reportCredential ?? ((message: string) => process.stderr.write(message))
    provider.command('key [connection]').description('Edit the selected account credential using masked input')
      .option('--session', 'Replace the active key for this Babel process only')
      .option('--remove', 'Remove this key from the private profile')
      .option('--shared <accounts>', 'Authorize the exact comma-separated list of affected accounts')
      .action(async (reference: string | undefined, options: { session?: boolean; remove?: boolean; shared?: string }) => {
        invalidateConnectionChecks()
        await withTerminal(async () => {
          if (options.session && options.remove) {
            report('Choose either --session or --remove.\n')
            return
          }
          let target: ReturnType<typeof connectionCredential>
          let accounts: ReturnType<typeof credentialAccountIds>
          try {
            target = connectionCredential(reference, host.session, host.projectRoot)
            accounts = credentialAccountIds(readUserSettings(), target.variable)
          } catch (error) {
            if (!host.reportCredential) throw error
            report('Could not resolve an editable account. Check /provider list or use /setup.\n')
            return
          }
          const { connection, variable } = target
          try {
            authorizeCredentialAccounts(variable, accounts, options.shared)
          } catch (error) {
            report(`${(error as Error).message}\n`)
            return
          }
          const source = getCredentialSource(process.env, variable)
          const destination = options.session ? 'session' : 'private_profile'
          const action = options.remove ? 'Remove from private profile' : options.session ? 'Replace for this session only' : 'Save in private profile'
          process.stderr.write(`${action}: ${connection} uses ${variable} (effective source: ${source}). No request is sent.\n`)
          if (accounts.length > 1) process.stderr.write(`Affected accounts: ${accounts.join(', ')}.\n`)
          try {
            const result = await editProviderCredential(variable, process.env, {
              destination, replace: true, approvedAccounts: accounts, ...(options.remove ? { remove: true } : {}),
            })
            if (result.kind === 'invalid') report('Enter a valid key using /provider key again. The credential was not changed.\n')
            else if (result.kind === 'cancelled') report('Credential editing cancelled.\n')
            else if (result.kind === 'unavailable') report('This credential is managed externally or masked input is unavailable. Review /provider status.\n')
            else if (result.kind === 'scope_changed') report(`Credential account scope changed. Review affected accounts and retry: ${result.accounts.join(', ') || '(none)'}.\n`)
            else if ('source' in result) {
              if (result.activeChanged) host.refreshCredential?.()
              report(`${describeCredentialEdit(variable, result)}\n`)
            }
          } catch {
            report('Credential editing failed. Use /provider status to inspect the effective source and check the private profile before retrying.\n')
          }
        })
      })
  }
  provider.command('connect <provider>').description('Save a provider connection; use setup for masked credential entry')
    .option('--name <id>', 'Connection name; supports multiple accounts for one provider')
    .option('--model <id>', 'Exact provider model ID')
    .option('--base-url <url>', 'Explicit compatible endpoint base URL')
    .option('--api-key-env <name>', 'Credential environment variable name, never its value')
    .option('--no-auth', 'Explicitly use a custom compatible endpoint without authentication; price remains unknown')
    .option('--context-window <tokens>', 'Declared context capacity', Number)
    .option('--max-output-tokens <tokens>', 'Output token budget', Number)
    .option('--json', 'Emit structured JSON')
    .action((providerId: string, options: OutputOptions & { name?: string; model?: string; baseUrl?: string; apiKeyEnv?: string; contextWindow?: number; maxOutputTokens?: number; auth?: boolean }) => {
      const { json, ...connectionOptions } = options
      const connection = connectProvider(providerId, { ...connectionOptions, ...(options.auth === false ? { authentication: 'none' as const } : {}), ...(options.apiKeyEnv ? { apiKeyEnvVar: options.apiKeyEnv } : {}) })
      const nextCommand = host.interactive ? `/provider use ${connection.id}` : `babel-harness provider use ${connection.id} --save user`
      emit(json ? { json } : {}, { saved: true, connection: connection.id, provider: connection.provider, model: connection.model ?? null,
        nextCommand: `babel-harness provider use ${connection.id} --save user`, connectivity: 'unverified' }, () => [
        `Saved user connection ${connection.id} (${connection.provider}) · ${connection.model ?? 'no default model'}.`,
        'Connectivity unverified.', `Next: ${nextCommand}`,
      ])
    })
  selectionOptions(provider.command('use <connection>').description('Select a configured connection; save scope is explicit'))
    .action((id: string, options: OutputOptions & { save?: string }) => {
      const save = scope(options.save)
      requireScope(save)
      const next = selectConnection(id, host.session ?? {}, { ...(save ? { save } : {}), ...(host.projectRoot ? { projectRoot: host.projectRoot } : {}) })
      host.select?.(next)
      emit(options, { selected: next.connection, model: next.model ?? null, scope: save ?? 'session', connectivity: 'unverified' }, () => [
        `Selected connection ${next.connection} · ${next.model ?? 'no model selected'} (${save ?? 'session'} scope).`,
        'Connectivity unverified.',
      ])
    })
  const model = program.command('model').description('Choose an exact model on the selected connection')
  jsonOption(model.command('list').description('List known models; manual exact IDs are accepted')).action((options: OutputOptions) => {
    const result = listConnectionModels(host.session, host.projectRoot)
    emit(options, result, () => [
      `Local model catalog · ${result.connection ?? 'no connection selected'}`,
      ...(result.models.length ? result.models.map(item => `  ${item.id}`) : ['  No known models.']),
      `Use an exact model ID with ${host.interactive ? '/model use <exact-model-id>' : 'babel-harness model use <exact-model-id> --save user|project'}.`,
    ])
  })
  jsonOption(model.command('show').description('Show requested model, provider and selection source')).action(showStatus)
  selectionOptions(model.command('use <model>').description('Select an exact model ID without changing provider'))
    .action((id: string, options: OutputOptions & { save?: string }) => {
      const save = scope(options.save)
      requireScope(save)
      const next = selectModel(id, host.session ?? {}, { ...(save ? { save } : {}), ...(host.projectRoot ? { projectRoot: host.projectRoot } : {}) })
      host.select?.(next)
      emit(options, { selected: next.model, connection: next.connection, scope: save ?? 'session', observedModel: null }, () => [
        `Selected model ${next.model} on ${next.connection} (${save ?? 'session'} scope). Inference unverified.`,
      ])
    })
  const settings = program.command('settings').description('Inspect effective settings and save explicit preferences')
  jsonOption(settings.command('show').description('Show values, source and scope')).action((options: OutputOptions) => {
    const result = inspectDefaults(host.session, host.projectRoot)
    const { connection, model, workflow, review, autoApply, budgetUsd } = result.effective
    emit(options, result, () => [
      `Connection: ${connection.value?.id ?? 'none selected'} (${connection.source})`,
      `Model: ${model.value ?? 'none selected'} (${model.source})`,
      `Workflow: ${workflow.value} (${workflow.source}) · review: ${review.value} (${review.source})`,
      `Plan auto-apply: ${autoApply.value ? 'on' : 'off'} (${autoApply.source})`,
      `Budget: ${budgetUsd.value === null ? 'unset' : typeof budgetUsd.value === 'number' ? `USD ${budgetUsd.value}` : budgetUsd.value} (${budgetUsd.source})`,
      `Use ${host.interactive ? '/settings show --json' : 'babel-harness settings show --json'} for runtime limits and other details.`,
    ])
  })
  settings.command('set <key> <value>').description('Save workflow, review, plans.autoApply or budgetUsd in private preferences')
    .option('--save <scope>', 'Save scope: user or project', 'user')
    .option('--json', 'Emit structured JSON')
    .action((key: string, value: string, options: OutputOptions & { save: string }) => {
      const save = scope(options.save)!
      if (key === 'workflow') {
        if (value !== 'work' && value !== 'plan') throw new Error('workflow must be work or plan.')
        savePreferences({ workflow: value }, save, host.projectRoot)
      } else if (key === 'review') {
        if (value !== 'standard' && value !== 'thorough') throw new Error('review must be standard or thorough.')
        savePreferences({ review: value }, save, host.projectRoot)
      } else if (key === 'plans.autoApply') {
        if (value !== 'true' && value !== 'false') throw new Error('plans.autoApply must be true or false.')
        savePreferences({ plans: { autoApply: value === 'true' } }, save, host.projectRoot)
      } else if (key === 'budgetUsd') {
        const budget = parseBudgetUsd(value)
        if (budget === undefined) throw new Error('budgetUsd must be a positive number or unlimited.')
        savePreferences({ budgetUsd: budget }, save, host.projectRoot)
      } else throw new Error('Unknown setting. Use workflow, review, plans.autoApply or budgetUsd; provider/model have their own commands.')
      emit(options, { saved: key, value, scope: save }, () => [`Saved ${key} = ${value} (${save} scope).`])
    })
}

/** Derive the exact account/model selection used by interactive connection commands. */
export function connectionSession(ctx: ReplContext): SelectionSession {
  const parts = ctx.state.model?.startsWith('connection/') ? ctx.state.model.split('/') : []
  return ctx.state.modelSource && ctx.state.modelSource !== 'session' ? {} : { ...(ctx.state.connectionId ? { connection: ctx.state.connectionId } : {}), ...(parts.length > 2 ? { model: parts.slice(2).join('/') } : {}), ...(ctx.state.modelsByConnection ? { modelsByConnection: ctx.state.modelsByConnection } : {}) }
}

/** Run shared command definitions inside the current TUI session. */
export async function handleConnectionCommand(ctx: ReplContext, name: 'provider' | 'model' | 'settings', args: string[]): Promise<void> {
  if (name === 'settings' && args.length && args[0] !== 'show') assertInteractiveRunAvailable(ctx)
  if (name !== 'settings' && (!args.length || !(name === 'provider' ? ['list', 'status'] : ['list', 'show']).includes(args[0]!))) assertInteractiveRunAvailable(ctx)
  const program = new Command().name('babel-harness').exitOverride()
  program.configureOutput({ writeOut: text => console.log(text), writeErr: text => console.error(text) })
  let session = connectionSession(ctx)
  try {
    if (name === 'provider' && args.length === 1 && !['list', 'status', 'check', 'key', 'use', 'connect', 'continue'].includes(args[0]!)) {
      args = ['use', resolveConnectionReference(args[0]!)]
    } else if (name === 'model' && args.length === 1 && !['list', 'show', 'use'].includes(args[0]!)) {
      let reference = args[0]!
      const colon = reference.indexOf(':')
      if (colon > 0 && !reference.slice(0, colon).includes('/')) {
        const id = resolveConnectionReference(reference.slice(0, colon))
        session = selectConnection(id, session, { projectRoot: ctx.resolveCurrentTarget().targetRoot ?? process.cwd() })
        reference = reference.slice(colon + 1)
      }
      args = ['use', resolveScopedModelReference(reference, session, ctx.resolveCurrentTarget().targetRoot ?? process.cwd())]
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Selection failed.')
    return
  }
  if (args.length === 0 && name !== 'settings' && process.stdin.isTTY && process.stdout.isTTY) {
    const root = ctx.resolveCurrentTarget().targetRoot ?? process.cwd()
    const status = connectionStatus(session, root)
    const choices = name === 'provider'
      ? listConnections().connections.map(item => ({ command: item.id, description: item.provider, group: 'Connections' }))
      : [...new Set([...(status.model ? [status.model] : []), ...listConnectionModels(session, root).models.map(item => item.id)])]
        .map(id => ({ command: id, description: status.connection ?? '', group: 'Models' }))
    if (choices.length === 0) {
      console.log(name === 'provider' ? 'No configured connections. Use /setup to connect a provider.' : 'No known models for this connection. Use /model use <exact-model-id>.')
      return
    }
    const choose = () => CommandPalette.choose(ctx, choices)
    const selected = ctx.withExclusiveTerminal ? await ctx.withExclusiveTerminal(`${name}-picker`, choose) : await withExclusiveStdin(choose, ctx.rl)
    if (!selected) return
    args = ['use', selected]
  }
  const projectRoot = ctx.resolveCurrentTarget().targetRoot ?? process.cwd()
  const initialSelection = structuredClone(session)
  registerConnectionCommands(program, {
    interactive: true, session, projectRoot,
    isCurrentSelection: () => isDeepStrictEqual(connectionSession(ctx), initialSelection) &&
      (ctx.resolveCurrentTarget().targetRoot ?? process.cwd()) === projectRoot,
    ...(ctx.connectionReadiness ? {
      recordCheck: result => ctx.connectionReadiness?.recordCheck(result),
      continueUnverified: () => {
        if (!ctx.connectionReadiness?.continueUnverified()) console.log('This action is only available when authentication is unknown. Use /provider status or /provider check.')
      },
    } : {}),
    emit: text => console.log(text),
    structuredEvidence: () => name === 'settings' && (!args.length || args[0] === 'show')
      ? { runInstructionManifest: ctx.chatEngine?.getInstructionManifest() ?? null }
      : name !== 'settings' ? { lastInvocation: ctx.chatEngine?.getProviderSelectionStatus() ?? null } : {},
    // Both provider forms use line-oriented/foreign terminal input and share
    // the setup lease's viewport preparation and synchronous return frame.
    ...(ctx.shellRuntime ? { reportCredential: (text: string) => ctx.shellRuntime?.appendNotice(text) } : {}),
    editCredential: edit => ctx.withExclusiveTerminal
      ? ctx.withExclusiveTerminal('provider-setup', edit)
      : withExclusiveStdin(edit, ctx.rl),
    refreshCredential: () => {
      ctx.chatEngine?.closeAdmissionStore?.()
      ctx.chatEngine = undefined
    },
    select: selection => {
      invalidateConnectionChecks()
      ctx.chatEngine?.closeAdmissionStore?.()
      ctx.chatEngine = undefined
      if (selection.connection) ctx.state.connectionId = selection.connection
      if (selection.modelsByConnection) ctx.state.modelsByConnection = selection.modelsByConnection
      if (selection.connection && selection.model) {
        ctx.state.model = connectionModelSelector(selection.connection, selection.model)
        ctx.state.resolvedModelId = selection.model
      } else { delete ctx.state.model; delete ctx.state.resolvedModelId }
      ctx.state.modelSource = 'session'
      ctx.state.readinessState = connectionStatus(selection, ctx.resolveCurrentTarget().targetRoot).state as NonNullable<typeof ctx.state.readinessState>
      delete ctx.state.savedPlanId
      ctx.saveSessionState()
    },
  })
  try { await program.parseAsync(['node', 'babel-agent', name, ...(args.length ? args : [name === 'provider' ? 'status' : name === 'model' ? 'show' : 'show'])]) }
  catch (error) {
    if (error instanceof CommanderError && error.code === 'commander.helpDisplayed') return
    console.error(error instanceof Error ? error.message : 'Command failed.')
  }
}
