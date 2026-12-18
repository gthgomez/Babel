/** First-run provider setup without network requests or automatic provider selection. */
import { isA11yMode } from '../ui/a11y.js'
import type { CommandEntry, PickerOptions } from '../ui/palette.js'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { isDeepStrictEqual } from 'node:util'
import { credentialAccountIds, isConnectionName, parseTokenCount, prepareUserSettingsUpdate, readUserSettings, updateUserSettings, type Connection, type UserSettings } from '../config/userSettings.js'
import { describeCredentialEdit, editProviderCredential, isEditableCredentialName, type CredentialEditResult, type InteractiveCredentialOptions } from '../config/interactiveCredential.js'
import { captureCredentialGeneration, resolvePrivateCredentialEnvPath, type CredentialSource } from '../config/envBootstrap.js'
import { resolveRuntimePaths } from '../config/runtimePaths.js'
import { connectionStatus, type SelectionSession } from './connectionSettings.js'
import { getProviderSpec, listProviderSpecs, resolveProviderSetupId, type ProviderId } from '../runners/providerRegistry.js'
import { CLI_COMMAND } from '../cli/commandName.js'
import { formatManualProviderEnvExample } from '../cli/firstRunText.js'
import { getAvailableModelCatalog, type ModelPolicyModelEntry } from '../modelPolicy.js'
import { validateProviderBaseUrl } from '../runners/providerEndpoint.js'
import { sanitizeUntrustedTerminalField } from '../ui/sanitize.js'

export interface SetupResult {
  state: 'setup_required' | 'configured_unverified' | 'action_required'
  connection: string | null
  provider: string | null
  model: string | null
}

export type ProviderSetupResult = SetupResult & {
  cancelled?: true
  partial?: { credential: 'saved_to_private_profile'; preferences: 'write_unconfirmed' }
}

/** Presence is a local prerequisite; it never proves authentication or model health. */
export function getSetupStatus(env: NodeJS.ProcessEnv = process.env, session: SelectionSession = {}, projectRoot = process.cwd()): SetupResult {
  const status = connectionStatus(session, projectRoot, env)
  return { state: status.state as SetupResult['state'], connection: status.connection, provider: status.provider, model: status.model }
}

type AskSetup = (prompt: string, allowBack?: boolean) => Promise<string>
const backChoice = '/back'
const featured = new Map<ProviderId, string>([
  ['openrouter', 'OpenRouter'], ['command-code', 'Command Code'], ['opencode-go', 'OpenCode'],
])
const setupRecommendations = new Map<ProviderId, { key: string; modelId: string; name: string }>([
  ['openrouter', { key: 'deepseek-v4.1-flash-openrouter', modelId: 'deepseek/deepseek-v4.1-flash-1017', name: 'DeepSeek Flash 4.1' }],
])

type FieldResult<T> = { kind: 'value'; value: T } | { kind: 'invalid'; message: string }
type Navigation = { kind: 'back' } | { kind: 'cancel' }
type Answer<T> = { kind: 'value'; value: T } | Navigation

const valid = <T>(value: T): { kind: 'value'; value: T } => ({ kind: 'value', value })
const invalid = (message: string): FieldResult<never> => ({ kind: 'invalid', message })

function setupFields(ask: AskSetup, write: (text: string) => void) {
  return async function field<T>(prompt: string | (() => string), validate: (raw: string) => FieldResult<T>): Promise<Answer<T>> {
    for (;;) {
      const answer = (await ask(typeof prompt === 'string' ? prompt : prompt(), true)).trim()
      if (answer.toLowerCase() === '/cancel') return { kind: 'cancel' }
      if (answer.toLowerCase() === backChoice) return { kind: 'back' }
      const result = validate(answer)
      if (result.kind === 'value') return result
      if (result.message) write(`${result.message}\n`)
    }
  }
}

type PickSetup = (choices: CommandEntry[], options?: PickerOptions) => Promise<string>

type SetupField = ReturnType<typeof setupFields>
type SetupSelection = {
  model: string
  contextWindow?: number | undefined
  maxOutputTokens?: number | undefined
  baseUrl?: string | undefined
  authentication?: Connection['authentication']
}

type SetupModels = ReturnType<typeof getAvailableModelCatalog>['models']
type SetupCatalogLabel = 'Bundled' | 'Configured'
type SetupCredential = {
  variable: string
  present: boolean
  source: CredentialSource
  editable: boolean
  accounts: string[]
}

const credentialSourceLabels: Record<CredentialSource, string> = {
  environment: 'the environment',
  opted_in_project: 'the opted-in project .env',
  private_profile: 'your private profile',
  legacy_profile: 'the legacy credential file',
  desktop: 'Babel Desktop',
  session: 'the current session',
  missing: 'missing',
}

function credentialChangeHint(credential: SetupCredential): string {
  if (credential.accounts.length > 1) return 'Choose a separate named connection to use a different key.'
  if (credential.source === 'desktop') return 'Change the selected credential in Babel Desktop, then reopen setup.'
  if (credential.source === 'session') return 'Start a new session with the intended credential, then reopen setup.'
  return `To use another key, update ${credential.variable} in ${credentialSourceLabels[credential.source]} and restart Babel.`
}

function isExactSetupModelId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 500 &&
    !id.startsWith('/') && !/[\u0000-\u0020\u007f]/.test(id)
}

function isTokenLimit(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0
}

function isBundledSetupPolicy(path: string): boolean {
  // Anchor the recommendation to the installed resources or this source checkout,
  // independently of both user policy overrides and BABEL_ROOT.
  const { resourceRoot } = resolveRuntimePaths({})
  if (path !== join(resourceRoot, 'config', 'model-policy.json')) return false
  try {
    return realpathSync(path) === join(realpathSync(resourceRoot), 'config', 'model-policy.json')
  } catch {
    return false
  }
}

function recommendedSetupModel(provider: ProviderId, models: SetupModels): { entry: ModelPolicyModelEntry; name: string } | undefined {
  const recommendation = setupRecommendations.get(provider)
  const entry = models.find(({ key }) => key === recommendation?.key)?.entry
  if (!recommendation || !entry || entry.provider !== provider || entry.model_id !== recommendation.modelId ||
    entry.experimental || entry.native_tool_use_unverified || !isTokenLimit(entry.context_window) ||
    !entry.source_url?.startsWith('https://') || !entry.verified_at || !entry.expires_at) return undefined
  const today = new Date().toISOString().slice(0, 10)
  if (!Number.isFinite(Date.parse(entry.verified_at)) || entry.verified_at > today ||
    !Number.isFinite(Date.parse(entry.expires_at)) || entry.expires_at < today) return undefined
  return { entry, name: recommendation.name }
}

async function reviewSetupModel(
  connection: Connection, draft: SetupSelection, field: SetupField, write: (text: string) => void, pick?: PickSetup,
): Promise<Answer<true>> {
  let models: SetupModels = []
  let catalogLabel: SetupCatalogLabel = 'Configured'
  try {
    const catalog = getAvailableModelCatalog()
    models = catalog.models.filter(({ entry }) => entry.provider === connection.provider &&
      isExactSetupModelId(entry.model_id) && entry.enabled !== false)
    if (isBundledSetupPolicy(catalog.path)) catalogLabel = 'Bundled'
  } catch {
    write('The model list could not be loaded. Go back to choose another service or use Advanced for manual setup.\n')
  }
  const ordinary = models.filter(({ entry }) => entry.native_tool_use_unverified !== true &&
    (entry.native_tool_use !== false || connection.provider === 'ollama'))
  const recommendation = catalogLabel === 'Bundled' ? recommendedSetupModel(connection.provider, ordinary) : undefined
  const recommendedId = recommendation?.entry.model_id
  const choices = [...new Set([...(recommendedId ? [recommendedId] : []), ...ordinary.map(({ entry }) => entry.model_id)])]
  const providerName = featured.get(connection.provider) ?? connection.provider
  let query = ''
  let shown: string[] = []
  let visibleRecommendation: typeof recommendation
  for (;;) {
    if (pick) {
      const matches = choices.filter(id => id.toLowerCase().includes(query))
      const current = matches.indexOf(draft.model)
      if (current > 0) matches.unshift(...matches.splice(current, 1))
      const suggested = recommendation && matches.includes(recommendation.entry.model_id) ? recommendation : undefined
      const group = matches.length
        ? `${catalogLabel} models for ${providerName} · Save to profile · Access unverified`
        : query ? 'No matching models. Search again or use /advanced.'
          : `No ${catalogLabel.toLowerCase()} coding models are available for ${providerName}`
      const rows = matches.map((id, i) => ({
        group, value: id, shortcut: '#' + (i + 1), verb: 'save default',
        command: suggested && id === recommendedId
          ? suggested.name + ' (recommended by Babel)' : sanitizeUntrustedTerminalField(id),
        description: id === draft.model ? 'Current' : '',
      }))
      const result = await pick([...rows,
        { group, command: 'Back', value: '/back', description: 'Change provider' },
        { group, command: 'Advanced', value: '/advanced', shortcut: '/advanced', description: 'Enter an exact model ID' },
      ], {
        requireSelection: current < 0 && (!suggested || Boolean(draft.model)),
        ...(matches.length ? { compactGroup: 'Save to profile · Access unverified' } : {}),
        footer: 'Default model (#number or search)',
      })
      if (result === '') {
        write('Choose a displayed model number, use the arrows, or type to search.\n')
        continue
      }
      if (result === '/cancel') return { kind: 'cancel' }
      if (result === '/back') return { kind: 'back' }
      if (result === '/search' || result.startsWith('/search ')) {
        query = result.slice(7).trim().toLowerCase()
        continue
      }
      if (matches.includes(result)) {
        draft.model = result
        return valid(true)
      }
      if (result !== '/advanced') return { kind: 'cancel' }
    }
    const selected = pick ? valid(null) : await field<string | null>(() => {
      shown = choices.filter(id => id.toLowerCase().includes(query)).slice(0, 8)
      visibleRecommendation = recommendedId && shown.includes(recommendedId) ? recommendation : undefined
      if (shown.length) {
        write(`${catalogLabel} models for ${providerName}. Account access is unverified.\n`)
        write(shown.map((id, index) => {
          const name = recommendation && id === recommendedId ? `${recommendation.name} (recommended by Babel) — ${id}` : id
          return `#${index + 1}. ${sanitizeUntrustedTerminalField(name)}${id === draft.model ? ' (current)' : ''}\n`
        }).join(''))
      } else {
        write(query ? 'No matching models. Search again or use /advanced.\n'
          : `No ${catalogLabel.toLowerCase()} coding models are available for ${providerName}. Use /advanced for an exact model ID.\n`)
      }
      const enterHint = visibleRecommendation ? ` [Enter for ${visibleRecommendation.name}]` : ''
      return `Default model (#number, /search text, or /advanced)${enterHint}: `
    }, raw => {
      if (raw === '/search' || raw.startsWith('/search ')) {
        query = raw.slice('/search'.length).trim().toLowerCase()
        return invalid('')
      }
      if (raw === '/advanced') return valid(null)
      if (!raw && visibleRecommendation) return valid(visibleRecommendation.entry.model_id)
      const id = /^#?\d+$/.test(raw) ? shown[Number(raw.replace(/^#/, '')) - 1] : undefined
      return id ? valid(id) : invalid('Choose a displayed model number, use /search, or open /advanced.')
    })
    if (selected.kind !== 'value') return selected
    if (selected.value !== null) {
      draft.model = selected.value
      return valid(true)
    }
    const model = await field(`Exact model ID${isExactSetupModelId(draft.model) ? ` [${sanitizeUntrustedTerminalField(draft.model)}]` : ''}: `, raw => {
      const id = raw || draft.model
      return isExactSetupModelId(id) ? valid(id) : invalid('Enter an exact model ID.')
    })
    if (model.kind === 'back') continue
    if (model.kind === 'cancel') return model
    const entry = models.find(({ entry }) => entry.model_id === model.value)?.entry
    const limit = (raw: string, previous: number | undefined): FieldResult<number | undefined> => {
      if (!raw) return valid(previous)
      const tokens = parseTokenCount(raw)
      return tokens === undefined ? invalid('Enter a positive whole number of tokens.') : valid(tokens)
    }
    const context = await field(`Context capacity in tokens${draft.contextWindow ? ` [${draft.contextWindow}]` : ' (optional)'}: `,
      raw => limit(raw, draft.contextWindow))
    if (context.kind === 'back') continue
    if (context.kind === 'cancel') return context
    const output = await field(`Output budget in tokens${draft.maxOutputTokens ? ` [${draft.maxOutputTokens}]` : ' (optional)'}: `, raw => {
      const parsed = limit(raw, draft.maxOutputTokens)
      const capacity = context.value ?? entry?.context_window
      if (parsed.kind === 'value' && parsed.value !== undefined && capacity !== undefined && parsed.value >= capacity) {
        return invalid('Output budget must be smaller than context capacity.')
      }
      return parsed
    })
    if (output.kind === 'back') continue
    if (output.kind === 'cancel') return output
    const confirmed = await field('Save this model as your default? [y/N]: ', raw =>
      /^(?:y|yes)$/i.test(raw) ? valid(true) : /^(?:n|no)?$/i.test(raw) ? valid(false) : invalid('Enter yes to save or no to cancel.'))
    if (confirmed.kind === 'back') continue
    if (confirmed.kind === 'cancel' || !confirmed.value) return { kind: 'cancel' }
    Object.assign(draft, { model: model.value, contextWindow: context.value, maxOutputTokens: output.value })
    return valid(true)
  }
}

async function reviewCustomEndpoint(draft: SetupSelection, field: SetupField): Promise<Answer<true>> {
  const endpoint = await field(`Compatible API base URL${draft.baseUrl ? ` [${sanitizeUntrustedTerminalField(draft.baseUrl)}]` : ''}: `, raw => {
    try {
      const url = raw || draft.baseUrl || ''
      validateProviderBaseUrl(url)
      return valid(url)
    } catch {
      return invalid('Enter an HTTPS or loopback HTTP API URL without credentials, query or fragment.')
    }
  })
  if (endpoint.kind !== 'value') return endpoint
  const authentication = await field(`Does this endpoint require an API key? ${draft.authentication === 'none' ? '[y/N]' : '[Y/n]'}: `, raw => {
    if (!raw) return valid(draft.authentication ?? 'api-key')
    if (/^(?:y|yes)$/i.test(raw)) return valid('api-key' as const)
    if (/^(?:n|no)$/i.test(raw)) return valid('none' as const)
    return invalid('Enter yes or no.')
  })
  if (authentication.kind !== 'value') return authentication
  Object.assign(draft, { baseUrl: endpoint.value, authentication: authentication.value })
  return valid(true)
}

async function chooseSetupCredential(credential: SetupCredential, field: SetupField, write: (text: string) => void): Promise<Answer<boolean>> {
  if (!credential.present) return valid(true)
  const canReplace = credential.source === 'private_profile' && credential.editable && credential.accounts.length < 2
  if (!canReplace) write(`${credentialChangeHint(credential)}\n`)
  const options = canReplace ? 'y to use existing, a to enter another, /cancel' : 'y to use existing, /cancel'
  return field(`Use the API key from ${credentialSourceLabels[credential.source]} (${credential.variable})? [${options}]: `, raw => {
    if (/^(?:y|yes)$/i.test(raw)) return valid(false)
    if (canReplace && /^(?:a|another)$/i.test(raw)) return valid(true)
    if (/^(?:n|no)?$/i.test(raw)) return invalid('Use /cancel to leave setup without changing preferences.')
    return invalid(canReplace ? 'Enter y to use the existing key, a for another key, or /cancel.' : 'Enter y to use the existing key or /cancel.')
  })
}

/** Save the chosen account and model while preserving existing preferences. */
export async function runProviderSetup(options: {
  env?: NodeJS.ProcessEnv
  interactive?: boolean
  projectRoot?: string
  pick?: PickSetup
  question?: AskSetup
  write?: (text: string) => void
  reportOutcome?: (text: string) => void
  credentialInput?: InteractiveCredentialOptions
} = {}): Promise<ProviderSetupResult> {
  const env = options.env ?? process.env
  const write = options.write ?? (text => process.stderr.write(text))
  const envFile = resolvePrivateCredentialEnvPath(env)
  const projectRoot = options.projectRoot ?? env['BABEL_PROJECT_ROOT'] ?? process.cwd()
  const current = () => getSetupStatus(env, {}, projectRoot)
  const report = options.reportOutcome ?? write
  const cancelled = (message?: string) => {
    if (message) report(message)
    else options.reportOutcome?.('Setup cancelled. Preferences unchanged.')
    return { ...current(), cancelled: true as const }
  }
  write('\nBabel is a coding agent that can inspect your project, make requested changes, and verify the result using the model provider you choose.\n')
  write('Pick a provider and default model. A new API key is saved to your private profile when you pick a model. No model requests are sent.\n')
  write(`Private provider file: ${envFile}\n`)
  if (!(options.interactive ?? (process.stdin.isTTY && process.stderr.isTTY && !env['CI']))) {
    write(`${formatManualProviderEnvExample(envFile)}\n`)
    write(`Or use provider list, provider connect <provider> --model <exact-id>, then provider use <connection> --save user.\n`)
    return current()
  }

  const cancellation = new AbortController()
  const onClose = () => cancellation.abort()
  let rl: ReturnType<typeof createInterface> | undefined
  const interactivePicker = !options.question && !options.credentialInput && process.stdin.isTTY &&
    process.stdout.isTTY && process.stderr.isTTY && process.stdout.rows >= 8 && process.stdout.columns >= 44 &&
    !isA11yMode() && env['TERM'] !== 'dumb'
  write(options.pick || interactivePicker
    ? 'Esc cancels a menu or goes back in a text field. Ctrl+C cancels setup.\n'
    : 'Enter /back or press Esc to go back. Enter /cancel or press Ctrl+C to discard the draft.\n')
  // On Windows, toggling cooked mode between adjacent pickers can break the
  // next console read with EPIPE. Borrow raw mode for the setup interaction.
  const originalRaw = interactivePicker && !options.pick && process.platform === 'win32'
    ? Boolean(process.stdin.isRaw) : undefined
  const pick: PickSetup | undefined = options.pick ?? (interactivePicker ? async (choices, pickerOptions) => {
    rl?.off('close', onClose).close()
    rl = undefined
    if (originalRaw !== undefined && !process.stdin.isRaw) process.stdin.setRawMode(true)
    const { CommandPalette } = await import('../ui/palette.js')
    return await CommandPalette.choose(undefined, choices, pickerOptions) ?? '/cancel'
  } : undefined)
  const ask: AskSetup = options.question ?? (async (prompt, allowBack) => {
    if (!rl) {
      rl = createInterface({ input: process.stdin, output: process.stderr })
      rl.on('SIGINT', onClose).on('close', onClose)
    }
    if (!allowBack) return rl.question(prompt, { signal: cancellation.signal })
    const terminal = rl
    const back = new AbortController()
    const onKeypress = (_: string, key?: { name?: string; sequence?: string }) => {
      // Readline sets meta on the bare Escape timeout. Match its bytes to exclude chords.
      if (key?.name !== 'escape' || key.sequence !== '\x1b') return
      terminal.write(undefined, { name: 'u', ctrl: true })
      back.abort()
    }
    process.stdin.on('keypress', onKeypress)
    try {
      return await terminal.question(prompt, { signal: AbortSignal.any([cancellation.signal, back.signal]) })
    } catch (error) {
      if (!back.signal.aborted || cancellation.signal.aborted) throw error
      write('\n')
      return backChoice
    } finally {
      process.stdin.off('keypress', onKeypress)
    }
  })
  try {
    const previous = readUserSettings({ env })
    const previousId = typeof previous.setup?.['connection'] === 'string' ? previous.setup['connection'] : previous.defaults?.connection
    const old = previousId ? previous.connections[previousId] : undefined
    const providers = listProviderSpecs()
    const qualified = providers.filter(spec => spec.authorityConformance === 'certified' && spec.operations.includes('native_tool_stream'))
    const codingProviders = [...[...featured.keys()].flatMap(id => qualified.filter(spec => spec.id === id)),
      ...qualified.filter(spec => !featured.has(spec.id))]
    if (!pick) write(`${codingProviders.map((spec, index) => `${index + 1}. ${featured.get(spec.id) ?? spec.id}\n`).join('')}0. Skip setup\n`)
    if (!pick) write(`Other registered providers, not yet qualified for coding: ${providers.filter(spec => !codingProviders.includes(spec) && resolveProviderSetupId(spec.id) === spec.id).map(spec => spec.id).join(', ')}. Use provider list for capabilities.\n`)
    const field = setupFields(ask, write)
    for (;;) {
      const group = 'Choose an AI service'
      const providersField = pick ? setupFields(async () => {
        const rows = [...codingProviders]
          .sort((a, b) => Number(b.id === old?.provider) - Number(a.id === old?.provider))
          .map(({ id }, i) => ({
          command: featured.get(id) ?? id, value: id, group, shortcut: String(i + 1),
          description: old?.provider === id ? 'Current' : id === 'command-code' || id === 'openrouter'
            ? 'Use your API key · messages may use your allowance' : '',
        }))
        return pick([...rows, { group, command: 'Skip setup', shortcut: '0', value: '0', description: 'Leave settings unchanged' }])
      }, write) : field
      const provider = await providersField(`Provider${old ? ` [${featured.get(old.provider) ?? old.provider}]` : ''} (number or name): `, raw => {
        if (raw === '0' || (!raw && !old)) return valid(undefined)
        const choice = /^\d+$/.test(raw) ? codingProviders[Number(raw) - 1]?.id
          : raw ? resolveProviderSetupId(raw) : old?.provider
        if (!choice) return invalid('Choose a provider by name or displayed number.')
        if (!codingProviders.some(spec => spec.id === choice)) return invalid(`${choice} is not yet qualified for coding. Choose one of the coding providers above.`)
        return valid(choice)
      })
      if (provider.kind === 'cancel' || (provider.kind === 'value' && !provider.value)) return cancelled()
      if (provider.kind !== 'value') continue
      const selected = provider.value!
      const accounts = Object.values(previous.connections).filter(account => account.provider === selected)
      let id = old?.provider === selected ? old.id : accounts[0]?.id ?? selected
      let askName = accounts.length > 0 || (Object.hasOwn(previous.connections, id) && previous.connections[id]?.provider !== selected)
      if (pick && accounts.length) {
        const group = 'Choose an account'
        const ordered = [...accounts].sort((a, b) => Number(b.id === id) - Number(a.id === id))
        const account = await pick([
          ...ordered.map((entry, index) => ({
            group, command: sanitizeUntrustedTerminalField(entry.id), value: entry.id,
            description: entry.id === old?.id ? 'Current' : 'Saved account', shortcut: String(index + 1),
          })),
          { group, command: 'Add account', value: '/add', description: 'Create a named connection' },
          { group, command: 'Back', value: '/back', description: 'Choose another service' },
        ])
        if (account === '/back') continue
        askName = account === '/add'
        if (!askName) {
          if (!accounts.some(entry => entry.id === account)) return cancelled()
          id = account
        }
      }
      if (askName) {
        if (accounts.length) write(`Saved ${selected} accounts: ${accounts.map(account => account.id).join(', ')}\n`)
        const suggested = pick ? '' : id
        const name = await field(`Connection name [${suggested}]: `, raw => {
          const value = raw || suggested
          if (!isConnectionName(value) || ['__proto__', 'constructor', 'prototype'].includes(value)) return invalid('Choose another connection name.')
          const existing = Object.hasOwn(previous.connections, value) ? previous.connections[value] : undefined
          if (pick && existing) return invalid('This account already exists. Choose a different name.')
          if (existing && existing.provider !== selected) return invalid('That connection name belongs to another provider. Choose another name.')
          return valid(value)
        })
        if (name.kind === 'cancel') return cancelled()
        if (name.kind !== 'value') continue
        id = name.value
      }
      const spec = getProviderSpec(selected)
      const saved = Object.hasOwn(previous.connections, id) ? previous.connections[id] : undefined
      const usesDefault = spec.credentialEnvVar && credentialAccountIds(previous, spec.credentialEnvVar).length > 0
      const accountKey = !saved && (accounts.length > 0 || usesDefault) && spec.requiresCredential
        ? `BABEL_ACCOUNT_${createHash('sha256').update(`${selected}\0${id}`).digest('hex').slice(0, 32).toUpperCase()}_API_KEY`
        : undefined
      const connection: Connection = { ...saved, id, provider: selected, ...(accountKey ? { apiKeyEnvVar: accountKey } : {}) }
      const remembered = (previous.defaults?.connection === id ? previous.defaults.model : undefined)
        ?? previous.defaults?.modelsByConnection?.[id] ?? saved?.model
      const draft: SetupSelection = { model: remembered ?? '', contextWindow: connection.contextWindow, maxOutputTokens: connection.maxOutputTokens,
        baseUrl: connection.baseUrl, authentication: connection.authentication }
      if (selected === 'openai-compatible') {
        const endpoint = await reviewCustomEndpoint(draft, field)
        if (endpoint.kind === 'cancel') return cancelled()
        if (endpoint.kind === 'back') continue
      }
      const settingsChange = (latest: UserSettings): Partial<UserSettings> => {
        if (!isDeepStrictEqual(Object.hasOwn(latest.connections, id) ? latest.connections[id] : undefined, saved) ||
          !isDeepStrictEqual(latest.defaults, previous.defaults)) {
          throw new Error('Connection or default preferences changed during setup. Run setup again to review the latest settings.')
        }
        const { model, contextWindow, maxOutputTokens, baseUrl, authentication } = draft
        const updated = { ...connection, model, ...(baseUrl ? { baseUrl } : {}), ...(authentication ? { authentication } : {}),
          ...(contextWindow !== undefined ? { contextWindow } : {}), ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}) }
        if (!saved && authentication === 'none') delete updated.apiKeyEnvVar
        return {
          connections: { [id]: updated },
          defaults: { connection: id, model, modelsByConnection: { [id]: model } },
          setup: { completed: true, step: 'complete', connection: id },
        }
      }
      const variable = connection.apiKeyEnvVar ?? spec.credentialEnvVar
      const generation = draft.authentication !== 'none' && spec.requiresCredential && variable ? captureCredentialGeneration(env, variable) : undefined
      const credential: SetupCredential | undefined = generation && variable ? {
        variable, present: Boolean(env[variable]?.trim()), source: generation.source, editable: isEditableCredentialName(variable),
        accounts: credentialAccountIds(previous, variable),
      } : undefined
      let reviewed: Answer<true> | undefined
      const reviewModel = async (): Promise<boolean> => {
        reviewed = await reviewSetupModel(connection, draft, field, write, pick)
        if (reviewed.kind !== 'value') return false
        prepareUserSettingsUpdate(readUserSettings({ env }), settingsChange)
        return true
      }
      let credentialChange: Extract<CredentialEditResult, { source: string }> | undefined
      if (credential) {
        const credentialField = pick ? setupFields(async prompt => {
          const group = prompt.trim()
          const rows: CommandEntry[] = [{
            group, command: 'Use existing key', description: selected, value: 'y', shortcut: 'y',
            compactDescription: credentialSourceLabels[credential.source],
          }]
          const replace = credential.source === 'private_profile' && credential.editable && credential.accounts.length < 2
          if (replace) {
            rows.push({ group, command: 'Enter another key', description: 'Replace after model selection', value: 'a', shortcut: 'a' })
          } else {
            rows.push({ group, command: 'How to change the key', description: credentialChangeHint(credential), value: 'a', shortcut: 'a' })
          }
          const choices = [...rows, { group, command: 'No', shortcut: 'n', value: '/back', description: 'Back to providers' }]
          const options = { requireSelection: true, compactGroup: `Use ${credential.variable}?` }
          let answer = await pick(choices, options)
          while (!replace && answer === 'a') {
            const hint = credential.accounts.length > 1 ? 'Use a separate named connection'
              : credential.source === 'desktop' ? 'Change the key in Babel Desktop'
              : credential.source === 'session' ? 'Start a new session with the new key'
              : 'Update the key and restart Babel'
            answer = await pick(choices, { ...options, prompt: hint })
          }
          return answer
        }, write) : field
        const choice = await chooseSetupCredential(credential, credentialField, write)
        if (choice.kind === 'cancel') return cancelled()
        if (choice.kind === 'back') continue
        if (choice.value) {
          if (credential.accounts.length > 1 || !credential.editable) {
            return cancelled('Use /provider key to review the credential source and affected accounts before retrying setup.\n')
          }
          write(pick
            ? 'Use the API key from your service account. Saved privately after model selection. Your task stays here.\n'
            : `Enter the API key for ${credential.variable}. Your key is masked and saved only when you pick a default model.\n`)
          rl?.off('close', onClose).close()
          rl = undefined
          for (;;) {
            const edited = await editProviderCredential(credential.variable, env, {
              ...options.credentialInput, destination: 'private_profile', replace: credential.present, approvedAccounts: credential.accounts,
              confirmBeforeSaving: reviewModel,
            })
            if (edited.kind === 'invalid') {
              write('Enter a valid API key, or press Ctrl+C to cancel.\n')
              continue
            }
            if (edited.kind === 'scope_changed') {
              return cancelled('Credential account scope changed. Use /provider status and reopen setup.\n')
            }
            if (!('source' in edited)) {
              if (reviewed?.kind === 'back') break
              return cancelled(edited.kind === 'unavailable' ? 'Masked key entry is unavailable or the key source changed. Review the credential source and retry.\n'
                : 'Setup cancelled. No preferences or credentials were saved.\n')
            }
            credentialChange = edited
            report(`${describeCredentialEdit(credential.variable, edited)}\n`)
            break
          }
        } else {
          await reviewModel()
          if (generation?.isCurrent() === false) {
            return cancelled('The API key changed during setup. Review the effective source and reopen setup.\n')
          }
        }
      } else await reviewModel()
      if (reviewed?.kind === 'back') continue
      if (reviewed?.kind !== 'value') return cancelled()
      try {
        updateUserSettings(settingsChange, { env })
      } catch (error) {
        if (!credentialChange?.profileChanged) throw error
        report(`Credential saved to your private Babel profile. The preference write could not be confirmed. Inspect /provider status before rerunning ${CLI_COMMAND} setup.\n`)
        return {
          state: 'action_required', connection: previousId ?? null, provider: old?.provider ?? null,
          model: previous.defaults?.model ?? old?.model ?? null,
          partial: { credential: 'saved_to_private_profile', preferences: 'write_unconfirmed' },
        }
      }
      const status = current()
      report(status.state === 'configured_unverified' ? 'Configured, connectivity unverified. No request has been sent.\n'
        : 'Preferences saved. Use /provider status to review the effective connection. No request has been sent.\n')
      return status
    }
  } catch (error) {
    if (!cancellation.signal.aborted) throw error
    return cancelled(`\nSetup cancelled. Run ${CLI_COMMAND} setup or /setup to continue.\n`)
  } finally {
    try { rl?.close() } finally {
      if (originalRaw !== undefined && Boolean(process.stdin.isRaw) !== originalRaw) {
        process.stdin.setRawMode(originalRaw)
      }
    }
  }
}

/** Contain unexpected setup failures at the caller's command boundary after terminal release. */
export async function runSetupCommand(
  setup: () => Promise<ProviderSetupResult>, write: (text: string) => void = text => process.stderr.write(text),
): Promise<ProviderSetupResult | undefined> {
  try {
    return await setup()
  } catch {
    write(`Setup could not complete. Use ${CLI_COMMAND} provider status or /provider status to review your active settings before retrying.\n`)
    return undefined
  }
}
