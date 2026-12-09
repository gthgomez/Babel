/** First-run provider setup without network requests or automatic provider selection. */
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { isDeepStrictEqual } from 'node:util'
import { credentialAccountIds, isConnectionName, parseBudgetUsd, parseTokenCount, prepareUserSettingsUpdate, readUserSettings, updateUserSettings, type Connection, type UserSettings } from '../config/userSettings.js'
import { describeCredentialEdit, editProviderCredential, isEditableCredentialName, type CredentialEditResult, type InteractiveCredentialOptions } from '../config/interactiveCredential.js'
import { getCredentialSource, resolvePrivateCredentialEnvPath, type CredentialSource } from '../config/envBootstrap.js'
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
type Navigation = { kind: 'back' | 'cancel' }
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

type SetupField = ReturnType<typeof setupFields>
type SetupSelection = {
  model: string
  contextWindow?: number | undefined
  maxOutputTokens?: number | undefined
  budget?: number | 'unlimited' | undefined
  replaceKey?: boolean
  baseUrl?: string | undefined
  authentication?: Connection['authentication']
}

type SetupModels = ReturnType<typeof getAvailableModelCatalog>['models']
type SetupCatalogLabel = 'Bundled' | 'Configured'
type SetupCredential = {
  variable: string
  present: boolean
  source: CredentialSource
  file: string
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

function chooseSetupModel(
  provider: ProviderId, catalogLabel: SetupCatalogLabel, models: SetupModels, remembered: string | undefined, advanced: boolean,
  field: SetupField, write: (text: string) => void,
): Promise<Answer<string>> {
  const known = [...new Set(models.map(({ entry }) => entry.model_id))]
  let query = ''
  let shown: string[] = []
  return field(() => {
    shown = known.filter(id => id.toLowerCase().includes(query)).slice(0, 8)
    if (shown.length) write(`${catalogLabel} models for ${featured.get(provider) ?? provider} (unverified):\n${shown.map((id, index) => `#${index + 1}. ${sanitizeUntrustedTerminalField(id)}\n`).join('')}`)
    else if (query) write(advanced ? 'No matching models. Search again or enter an exact model ID.\n'
      : 'No matching models. Search again, or go back to choose Advanced.\n')
    if (!advanced) return `${catalogLabel} model (#number or /search text): `
    return `Exact model ID${remembered ? ` [${sanitizeUntrustedTerminalField(remembered)}]` : ''} (#number or /search text): `
  }, answer => {
    if (answer === '/search' || answer.startsWith('/search ')) {
      query = answer.slice('/search'.length).trim().toLowerCase()
      return invalid('')
    }
    if (/^#\d+$/.test(answer)) {
      const model = shown[Number(answer.slice(1)) - 1]
      return model ? valid(model) : invalid('Choose a displayed model number.')
    }
    if (!advanced) return invalid('Choose a displayed number or use /search. Go back and choose Advanced to enter an exact ID.')
    const id = answer || remembered
    if (!isExactSetupModelId(id)) {
      return invalid('Enter an exact model ID, choose a displayed number, or use /search.')
    }
    if (!known.includes(id)) write(`Using a custom exact model ID (unverified). Use /search to look for ${catalogLabel.toLowerCase()} models.\n`)
    return valid(id)
  })
}

async function reviewSetupSelection(
  connection: Connection, draft: SetupSelection, field: SetupField, write: (text: string) => void,
  credential: SetupCredential | undefined, isNewAccount: boolean,
): Promise<Answer<boolean>> {
  let models: SetupModels = []
  let catalogLabel: SetupCatalogLabel = 'Configured'
  try {
    const catalog = getAvailableModelCatalog()
    models = catalog.models.filter(({ entry }) => entry.provider === connection.provider &&
      isExactSetupModelId(entry.model_id) && entry.enabled !== false &&
      (entry.native_tool_use !== false || connection.provider === 'ollama'))
    if (isBundledSetupPolicy(catalog.path)) catalogLabel = 'Bundled'
  } catch {
    write('The model policy could not be read. Use provider status to check local prerequisites before sending a task.\n')
  }
  const pickerModels = models.filter(({ entry }) => entry.native_tool_use_unverified !== true)
  const recommendation = catalogLabel === 'Bundled' ? recommendedSetupModel(connection.provider, models) : undefined
  const currentModel = () => isExactSetupModelId(draft.model) ? draft.model : undefined
  const preferred = () => currentModel() ?? recommendation?.entry.model_id
  const catalogLimits = (id: string) => {
    const entry = models.find(({ entry }) => entry.model_id === id)?.entry
    return {
      context: isTokenLimit(entry?.context_window) ? entry.context_window : undefined,
      output: isTokenLimit(entry?.max_output_tokens) ? entry.max_output_tokens : undefined,
    }
  }
  const knownKey = isNewAccount && credential?.present ? credential : undefined
  const canReplaceKey = credential?.source === 'private_profile' && credential.editable && credential.accounts.length < 2
  type ModelPath = 'use' | 'picker' | 'advanced'
  let modelPath: ModelPath = 'use'
  const readTokens = (raw: string, previous: number | undefined): FieldResult<number | undefined> => {
    if (!raw) return valid(previous)
    const count = parseTokenCount(raw)
    return count === undefined ? invalid('Enter a positive whole number of tokens.') : valid(count)
  }
  const endpointSteps = connection.provider === 'openai-compatible' ? [
    async () => {
      const result = await field(`Compatible API base URL${draft.baseUrl ? ` [${sanitizeUntrustedTerminalField(draft.baseUrl)}]` : ''}: `, raw => {
        try {
          const url = raw || draft.baseUrl || ''
          validateProviderBaseUrl(url)
          return valid(url)
        } catch {
          return invalid('Enter an HTTPS or loopback HTTP API URL without credentials, query or fragment.')
        }
      })
      if (result.kind !== 'value') return result
      draft.baseUrl = result.value
      return valid(true)
    },
    async () => {
      const result = await field(`Does this endpoint require an API key? ${draft.authentication === 'none' ? '[y/N]' : '[Y/n]'}: `, raw => {
        if (!raw) return valid(draft.authentication ?? 'api-key')
        if (/^(?:y|yes)$/i.test(raw)) return valid('api-key' as const)
        if (/^(?:n|no)$/i.test(raw)) return valid('none' as const)
        return invalid('Enter yes or no.')
      })
      if (result.kind !== 'value') return result
      draft.authentication = result.value
      return valid(true)
    },
  ] : []
  const steps = [
    ...endpointSteps,
    async () => {
      if (!knownKey) return valid(true)
      if (!canReplaceKey) write(`${credentialChangeHint(knownKey)}\n`)
      const options = canReplaceKey ? 'y to use existing, a to enter another, Enter to cancel' : 'y to use existing, Enter to cancel'
      const result = await field(`Use the API key from ${credentialSourceLabels[knownKey.source]} (${knownKey.variable})? [${options}]: `, raw => {
        if (/^(?:y|yes)$/i.test(raw)) return valid('existing' as const)
        if (canReplaceKey && /^(?:a|another)$/i.test(raw)) return valid('another' as const)
        if (/^(?:n|no)?$/i.test(raw)) return valid('cancel' as const)
        return invalid(canReplaceKey ? 'Enter y to use the existing key, a for another key, or /cancel.' : 'Enter y to use the existing key or /cancel.')
      })
      if (result.kind !== 'value') return result
      if (result.value === 'cancel') return { kind: 'cancel' as const }
      draft.replaceKey = result.value === 'another'
      return valid(true)
    },
    async () => {
      const model = preferred()
      const hasPicker = pickerModels.length > 0
      if (model) {
        const name = model === recommendation?.entry.model_id ? recommendation.name : sanitizeUntrustedTerminalField(model)
        const label = currentModel() ? 'current selection' : 'recommended by Babel'
        write(`${name} (${label}). Account access is unverified.\n`)
      } else {
        write(hasPicker ? 'No bundled model is recommended for this connection.\n' : 'No bundled model is available for this connection.\n')
      }
      const browse = `browse ${catalogLabel.toLowerCase()} models`
      const options = model ? `Enter to use this model, ${hasPicker ? `p to ${browse}, ` : ''}a for Advanced`
        : hasPicker ? `Enter to ${browse}, a for Advanced` : 'a for Advanced to enter an exact model ID'
      const result = await field<ModelPath>(`Model setup [${options}]: `, raw => {
        if (!raw && model) return valid('use')
        if (hasPicker && (!raw || /^(?:p|picker)$/i.test(raw))) return valid('picker')
        if (/^(?:a|advanced)$/i.test(raw)) return valid('advanced')
        return invalid(`Choose an available option (${options}).`)
      })
      if (result.kind !== 'value') return result
      modelPath = result.value
      if (modelPath === 'use' && model) draft.model = model
      return valid(true)
    },
    async () => {
      const advanced = modelPath === 'advanced'
      const result = await chooseSetupModel(connection.provider, catalogLabel, advanced ? models : pickerModels, preferred(), advanced, field, write)
      if (result.kind !== 'value') return result
      if (result.value !== draft.model) {
        draft.contextWindow = connection.contextWindow
        draft.maxOutputTokens = connection.maxOutputTokens
      }
      draft.model = result.value
      return valid(true)
    },
    async () => {
      const context = catalogLimits(draft.model).context
      const fallback = context ? ` (blank for catalog default of ${context})` : ' (blank if unknown)'
      const result = await field(`Context capacity in tokens${draft.contextWindow ? ` [${draft.contextWindow}]` : fallback}: `,
        raw => readTokens(raw, draft.contextWindow))
      if (result.kind !== 'value') return result
      draft.contextWindow = result.value
      return valid(true)
    },
    async () => {
      const limits = catalogLimits(draft.model)
      const fallback = limits.output ? ` (blank for catalog default of ${limits.output})` : ' (blank for transport default)'
      const result = await field(`Output budget in tokens${draft.maxOutputTokens ? ` [${draft.maxOutputTokens}]` : fallback}: `, raw => {
        const parsed = readTokens(raw, draft.maxOutputTokens)
        const context = draft.contextWindow ?? limits.context
        if (parsed.kind === 'value' && parsed.value !== undefined && context !== undefined && parsed.value >= context) {
          return invalid('Output budget must be smaller than context capacity.')
        }
        return parsed
      })
      if (result.kind !== 'value') return result
      draft.maxOutputTokens = result.value
      return valid(true)
    },
    async () => {
      write('Finite USD caps are supported by standard Work with conservative per-request preauthorization. Plan, thorough review and Apply currently reject finite caps before inference; offline/local routes are exempt because they cannot spend remote money. Choosing unlimited explicitly permits those lanes without a dollar ceiling.\n')
      const budget = await field(`Per-task budget in USD, or unlimited${draft.budget === undefined ? ' (explicit choice required)' : ` [${draft.budget}]`}: `, raw => {
        const value = parseBudgetUsd(raw || String(draft.budget ?? ''))
        return value === undefined ? invalid('Choose a positive budget or unlimited.') : valid(value)
      })
      if (budget.kind !== 'value') return budget
      draft.budget = budget.value
      return valid(true)
    },
  ]
  const credentialStep = endpointSteps.length
  const modelStep = credentialStep + 1
  const pickerStep = modelStep + 1
  const budgetStep = steps.length - 1
  const shouldAsk = (step: number): boolean => {
    if (step === credentialStep) return Boolean(knownKey && draft.authentication !== 'none')
    if (step === pickerStep) return modelPath !== 'use'
    if (step > pickerStep && step < budgetStep) return modelPath === 'advanced'
    return true
  }
  const move = (index: number, direction: -1 | 1): number => {
    let next = index + direction
    while (!shouldAsk(next)) next += direction
    return next
  }
  let index = move(-1, 1)
  for (;;) {
    if (index === steps.length) {
      write(`Connection: ${sanitizeUntrustedTerminalField(connection.id)} (${featured.get(connection.provider) ?? connection.provider}); model: ${sanitizeUntrustedTerminalField(draft.model)}; budget: ${draft.budget === 'unlimited' ? 'unlimited' : `$${draft.budget} per task`}.\n`)
      write("Plan is read-only by default. Ordinary Chat execution defaults to host_native, which runs eligible commands with your OS user's authority and is not an OS sandbox. Selecting a container profile such as safe_repo requires Docker and a usable sandbox image.\n")
      write('Press Esc or enter /back to revisit the model.\n')
      const usesKey = credential && draft.authentication !== 'none'
      const needsKey = usesKey && !credential.present && credential.editable && credential.accounts.length < 2
      if (usesKey) {
        write(`Credential: ${credential.variable} (effective source: ${credentialSourceLabels[credential.source]}).${draft.replaceKey ? ' A masked prompt will ask for the replacement key.' : ''}\n`)
        if (credential.accounts.length > 1) {
          write(`This key is shared by ${credential.accounts.join(', ')}. Use /provider key ${connection.id} --shared ${credential.accounts.join(',')} to replace their shared key, or create a separate named account.\n`)
        }
      }
      if (usesKey && canReplaceKey && !knownKey) write('Enter key to review saving a replacement in your private profile.\n')
      if (usesKey && credential.present && !canReplaceKey && !knownKey && credential.accounts.length < 2) {
        write(`${credentialChangeHint(credential)}\n`)
      }
      const confirmation = await field('Save this connection and budget as your user default? [y/N]: ', raw => {
        if (usesKey && canReplaceKey && !knownKey && raw.toLowerCase() === 'key') {
          draft.replaceKey = true
          return valid(true)
        }
        if (/^(?:y|yes)$/i.test(raw)) return valid(true)
        if (/^(?:n|no)?$/i.test(raw)) return valid(false)
        return invalid('Enter yes to save, no to cancel, or /back to edit.')
      })
      if (confirmation.kind === 'cancel' || (confirmation.kind === 'value' && !confirmation.value)) return confirmation
      if (confirmation.kind === 'value' && usesKey && (needsKey || (canReplaceKey && draft.replaceKey))) {
        write(`A masked prompt can save ${credential.variable} in ${credential.file}.\n`)
        const consent = await field('Save a key to your private profile using masked entry? [y/N]: ', raw =>
          /^(?:y|yes|n|no)?$/i.test(raw) ? valid(/^(?:y|yes)$/i.test(raw)) : invalid('Enter yes to continue or no to cancel.'))
        if (consent.kind !== 'back') return consent
      } else if (confirmation.kind === 'value') {
        return confirmation
      }
      if (!knownKey) draft.replaceKey = false
      index = modelPath === 'use' ? modelStep : pickerStep
      continue
    }
    const result = await steps[index]!()
    if (result.kind === 'cancel') return result
    index = move(index, result.kind === 'back' ? -1 : 1)
    if (index < 0) return { kind: 'back' }
  }
}

/** Publish the selected account, exact model and default budget only on confirmation. */
export async function runProviderSetup(options: {
  env?: NodeJS.ProcessEnv
  interactive?: boolean
  projectRoot?: string
  question?: AskSetup
  write?: (text: string) => void
  credentialInput?: InteractiveCredentialOptions
} = {}): Promise<ProviderSetupResult> {
  const env = options.env ?? process.env
  const write = options.write ?? (text => process.stderr.write(text))
  const envFile = resolvePrivateCredentialEnvPath(env)
  const projectRoot = options.projectRoot ?? env['BABEL_PROJECT_ROOT'] ?? process.cwd()
  const current = () => getSetupStatus(env, {}, projectRoot)
  const cancelled = () => ({ ...current(), cancelled: true as const })
  write('\nBabel is a coding agent that can inspect your project, make requested changes, and verify the result using the model provider you choose.\n')
  write('Setup sends no model requests. Preferences never contain API keys.\n')
  write(`Private provider file: ${envFile}\n`)
  if (!(options.interactive ?? (process.stdin.isTTY && process.stderr.isTTY && !env['CI']))) {
    write(`${formatManualProviderEnvExample(envFile)}\n`)
    write(`Or use provider list, provider connect <provider> --model <exact-id>, then provider use <connection> --save user.\n`)
    write(`Use settings set budgetUsd <amount|unlimited> to choose a budget.\n`)
    return current()
  }
  write('Enter /back or press Esc to go back. Enter /cancel or press Ctrl+C to discard the draft.\n')
  const cancellation = new AbortController()
  const onClose = () => cancellation.abort()
  let rl: ReturnType<typeof createInterface> | undefined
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
    write(`${codingProviders.map((spec, index) => `${index + 1}. ${featured.get(spec.id) ?? spec.id}\n`).join('')}0. Skip setup\n`)
    write(`Other registered providers, not yet qualified for coding: ${providers.filter(spec => !codingProviders.includes(spec) && resolveProviderSetupId(spec.id) === spec.id).map(spec => spec.id).join(', ')}. Use provider list for capabilities.\n`)
    const field = setupFields(ask, write)
    let selected: ProviderId | undefined
    let id = ''
    let saved: Connection | undefined
    let connection: Connection
    let draft: SetupSelection | undefined
    let draftConnection: string | undefined
    for (;;) {
      if (!selected) {
        const provider = await field(`Provider${old ? ` [${featured.get(old.provider) ?? old.provider}]` : ''} (number or name): `, raw => {
          if (raw === '0' || (!raw && !old)) return valid(undefined)
          const choice = /^\d+$/.test(raw) ? codingProviders[Number(raw) - 1]?.id
            : raw ? resolveProviderSetupId(raw) : old?.provider
          if (!choice) return invalid('Choose a provider by name or displayed number.')
          if (!codingProviders.some(spec => spec.id === choice)) return invalid(`${choice} is not yet qualified for coding. Choose one of the coding providers above.`)
          return valid(choice)
        })
        if (provider.kind === 'cancel' || (provider.kind === 'value' && !provider.value)) return cancelled()
        if (provider.kind !== 'value') continue
        selected = provider.value
      }
      const accounts = Object.values(previous.connections).filter(account => account.provider === selected)
      if (accounts.length) write(`Saved ${selected} accounts: ${accounts.map(account => account.id).join(', ')}\n`)
      if (!selected) return cancelled()
      const suggested = draftConnection === selected ? id : old?.provider === selected ? old.id : accounts[0]?.id ?? selected
      const name = await field(`Connection name [${suggested}]: `, raw => {
        const value = raw || suggested
        if (!isConnectionName(value)) return invalid('Use a connection name containing letters, digits, dots, underscores or hyphens and starting with a letter or digit.')
        const existing = Object.hasOwn(previous.connections, value) ? previous.connections[value] : undefined
        if (existing && existing.provider !== selected) return invalid('That connection name belongs to another provider. Choose another name.')
        if (value === '__proto__' || value === 'constructor' || value === 'prototype') return invalid('Choose another connection name.')
        return valid(value)
      })
      if (name.kind === 'cancel') return cancelled()
      if (name.kind !== 'value') {
        selected = undefined
        continue
      }
      const sameAccount = draftConnection === selected && name.value === id
      draftConnection = selected
      id = name.value
      const spec = getProviderSpec(selected)
      saved = Object.hasOwn(previous.connections, id) ? previous.connections[id] : undefined
      // A new named account must not replace a different account's credential.
      const usesDefault = spec.credentialEnvVar && credentialAccountIds(previous, spec.credentialEnvVar).length > 0
      const accountKey = !saved && (accounts.length > 0 || usesDefault) && spec.requiresCredential
        ? `BABEL_ACCOUNT_${createHash('sha256').update(`${selected}\0${id}`).digest('hex').slice(0, 32).toUpperCase()}_API_KEY`
        : undefined
      connection = { ...saved, id, provider: selected, ...(accountKey ? { apiKeyEnvVar: accountKey } : {}) }
      if (!sameAccount || !draft) {
        const remembered = (previous.defaults?.connection === id ? previous.defaults.model : undefined)
          ?? previous.defaults?.modelsByConnection?.[id] ?? saved?.model
        draft = { model: remembered ?? '', contextWindow: connection.contextWindow, maxOutputTokens: connection.maxOutputTokens, budget: previous.defaults?.budgetUsd,
          baseUrl: connection.baseUrl, authentication: connection.authentication }
      }
      const variable = connection.apiKeyEnvVar ?? spec.credentialEnvVar
      const reviewed = await reviewSetupSelection(connection, draft, field, write, spec.requiresCredential && variable ? {
        variable, present: Boolean(env[variable]?.trim()), source: getCredentialSource(env, variable), file: envFile, editable: isEditableCredentialName(variable),
        accounts: credentialAccountIds(previous, variable),
      } : undefined, !saved)
      if (reviewed.kind === 'back') continue
      if (reviewed.kind === 'cancel' || (reviewed.kind === 'value' && !reviewed.value)) {
        write(`Setup left your active connection unchanged. Run ${CLI_COMMAND} setup to try again.\n`)
        return cancelled()
      }
      break
    }
    const { model, contextWindow, maxOutputTokens, budget, replaceKey, baseUrl, authentication } = draft
    const updated = { ...connection, model, ...(baseUrl ? { baseUrl } : {}), ...(authentication ? { authentication } : {}), ...(contextWindow !== undefined ? { contextWindow } : {}), ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}) }
    if (!saved && authentication === 'none') delete updated.apiKeyEnvVar
    const settingsChange = (latest: UserSettings): Partial<UserSettings> => {
      if (!isDeepStrictEqual(latest.connections[id], saved) || !isDeepStrictEqual(latest.defaults, previous.defaults)) {
        throw new Error('Connection or default preferences changed during setup. Run setup again to review the latest settings.')
      }
      return {
        connections: { [id]: updated },
        defaults: { connection: id, model, budgetUsd: budget, modelsByConnection: { [id]: model } },
        setup: { completed: true, step: 'complete', connection: id },
      }
    }
    const spec = getProviderSpec(connection.provider)
    const variable = updated.apiKeyEnvVar ?? spec.credentialEnvVar
    let credentialChange: Extract<CredentialEditResult, { source: string }> | undefined
    prepareUserSettingsUpdate(readUserSettings({ env }), settingsChange)
    if (updated.authentication !== 'none' && spec.requiresCredential && variable && (replaceKey || !env[variable]?.trim())) {
      const accounts = credentialAccountIds(previous, variable)
      if (accounts.length > 1) return cancelled()
      if (replaceKey && getCredentialSource(env, variable) !== 'private_profile') {
        write('The credential source changed during setup. Reopen setup to review the effective source.\n')
        return cancelled()
      }
      rl?.off('close', onClose).close()
      rl = undefined
      for (;;) {
        const edited = await editProviderCredential(variable, env, {
          ...options.credentialInput, destination: 'private_profile', replace: replaceKey === true, approvedAccounts: accounts,
        })
        if (edited.kind === 'invalid') {
          write('Enter a valid API key, or press Ctrl+C to cancel.\n')
          continue
        }
        if (edited.kind === 'scope_changed') {
          write(`Credential account scope changed. Review affected accounts and retry: ${edited.accounts.join(', ') || '(none)'}.\n`)
          return cancelled()
        }
        if (!('source' in edited)) {
          write(edited.kind === 'unavailable' ? 'Masked key entry is unavailable. Set the key in the intended credential source and retry.\n'
            : 'Setup cancelled. No preferences or credentials were saved.\n')
          return cancelled()
        }
        credentialChange = edited
        write(`${describeCredentialEdit(variable, edited)}\n`)
        break
      }
    }
    try {
      updateUserSettings(settingsChange, { env })
    } catch (error) {
      if (!credentialChange?.profileChanged) throw error
      write(`Credential saved to your private Babel profile. The preference write could not be confirmed. Inspect /provider status before rerunning ${CLI_COMMAND} setup.\n`)
      return {
        state: 'action_required', connection: previousId ?? null, provider: old?.provider ?? null,
        model: previous.defaults?.model ?? old?.model ?? null,
        partial: { credential: 'saved_to_private_profile', preferences: 'write_unconfirmed' },
      }
    }
    const status = current()
    write(status.state === 'configured_unverified' ? 'Configured, connectivity unverified. No request has been sent.\n'
      : 'Preferences saved. Use /provider status to review the effective connection and local prerequisites. No request has been sent.\n')
    write(`Next: ${CLI_COMMAND} doctor for execution prerequisites, then ${CLI_COMMAND} work "Explain this project".\nCommands: /provider status, /provider key, /provider check, /model use <id>, /mode plan, /settings show, /help.\n`)
    return status
  } catch (error) {
    if (!cancellation.signal.aborted) throw error
    write(`\nSetup cancelled. Run ${CLI_COMMAND} setup or /setup to continue.\n`)
    return cancelled()
  } finally { rl?.close() }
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
