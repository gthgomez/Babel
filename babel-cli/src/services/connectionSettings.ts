/** Shared CLI/TUI application operations for non-secret connection preferences. */
import { captureCredentialGeneration, getCredentialSource } from '../config/envBootstrap.js'
import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { getAvailableModels, loadModelPolicyConfig, readModelPolicyModels, resolveModelByKey, type ModelPolicyModelEntry } from '../modelPolicy.js'
import { buildProviderRouteReport } from '../runners/providerRouteReport.js'
import { getProviderSpec, isProviderId, listProviderSpecs } from '../runners/providerRegistry.js'
import { mergeUserPreferences, readUserSettings, resolveEffectiveSettings, updateUserSettings, type Connection, type UserPreferences } from '../config/userSettings.js'
import { assertConnectionModelAllowed, connectionModelPolicyDecision, connectionModelSelector, resolveConnectionModelAlias } from '../config/connectionModelPolicy.js'
import { checkSetupConnection, setupMetadataEndpoint } from './providerSetupCatalog.js'
import { isSetupSpendingOff } from '../config/laneBudget.js'

export interface SelectionSession { [key: string]: unknown; connection?: string; model?: string | undefined; modelsByConnection?: Record<string, string> }
export type SaveScope = 'user' | 'project'

function readConnectionModelEntries(): Record<string, ModelPolicyModelEntry> {
  return readModelPolicyModels(loadModelPolicyConfig().config)
}

/** Store only an explicit user choice; project scope remains in the private user profile. */
export function savePreferences(preferences: UserPreferences, scope: SaveScope, projectRoot = process.cwd()): void {
  if (scope === 'user') {
    updateUserSettings({ defaults: preferences })
    return
  }
  const key = resolve(projectRoot)
  updateUserSettings(settings => ({
    projects: { [key]: mergeUserPreferences(settings.projects?.[key], preferences) },
  }))
}

/** Create an account configuration without selecting it or making a network call. */
export function connectProvider(provider: string, options: {
  name?: string; model?: string; baseUrl?: string; apiKeyEnvVar?: string; contextWindow?: number; maxOutputTokens?: number; authentication?: 'api-key' | 'none'
} = {}): Connection {
  if (!isProviderId(provider)) throw new Error('Unknown provider. Use babel-harness provider list.')
  const id = options.name ?? provider
  const settings = updateUserSettings(current => {
    const previous = current.connections[id]
    if (previous && previous.provider !== provider) throw new Error('Connection name already belongs to another provider; choose another --name.')
    return { connections: { [id]: { ...previous, ...options, id, provider } } }
  })
  return settings.connections[id]!
}

/** Report only declared non-secret fields; never dump arbitrary preference content. */
export function connectionStatus(session: SelectionSession = {}, projectRoot = process.cwd(), env: NodeJS.ProcessEnv = process.env) {
  const settings = readUserSettings({ env })
  const effective = resolveEffectiveSettings({ settings, env, session, projectRoot })
  const connection = effective.connection.value
  const spec = connection ? getProviderSpec(connection.provider) : null
  const keyName = connection?.apiKeyEnvVar ?? spec?.credentialEnvVar ?? null
  const requestedModel = effective.model.value
  let alias: { from: string; to: string; notice: string | null } | null = null
  let resolvedModel = requestedModel
  let modelPolicy: { state: 'not_applicable' | 'resolved' | 'blocked' | 'unavailable'; reason?: string } = { state: 'not_applicable' }
  if (requestedModel && connection && isProviderId(connection.provider)) {
    try {
      const models = readConnectionModelEntries()
      const resolution = resolveConnectionModelAlias(connection.provider, requestedModel, models)
      resolvedModel = resolution.providerModelId
      if (resolution.alias) alias = { ...resolution.alias, notice: null }
      const decision = connectionModelPolicyDecision(connection.provider, requestedModel, resolvedModel)
      modelPolicy = decision
        ? { state: 'blocked', reason: decision.reason }
        : { state: 'resolved' }
    } catch (error) {
      resolvedModel = null
      modelPolicy = { state: 'unavailable', reason: error instanceof Error ? error.message : 'Model policy could not be read.' }
    }
  }
  // Reveal a legacy vendor alias instead of letting a saved key imply the wrong transport.
  else if (requestedModel && (requestedModel.startsWith('connection/') || !isProviderId(connection?.provider ?? ''))) alias = null
  else if (requestedModel && !requestedModel.includes('/') && !connection) {
    try {
      const resolved = resolveModelByKey({ key: requestedModel })
      if (resolved.aliasResolvedFrom) alias = { from: resolved.aliasResolvedFrom, to: resolved.aliasResolvedTo ?? `${resolved.provider}/${resolved.providerModelId}`, notice: resolved.aliasNotice ?? null }
    } catch { /* unresolvable display stays explicit below; no invented route */ }
  }
  const report = buildProviderRouteReport({
    requestedModel,
    provider: connection?.provider ?? null,
    model: resolvedModel,
    ...(connection?.baseUrl ? { baseUrl: connection.baseUrl } : {}),
    ...(connection?.apiKeyEnvVar ? { apiKeyEnvVar: connection.apiKeyEnvVar } : {}),
    ...(connection?.authentication ? { authentication: connection.authentication } : {}),
    ...(alias?.from ? { aliasFrom: alias.from, aliasTo: alias.to, ...(alias.notice ? { aliasNotice: alias.notice } : {}) } : {}),
    budgetUsd: effective.budgetUsd.value,
    budgetSource: effective.budgetUsd.source,
    env,
  })
  const credentialReady = Boolean(connection && (connection.authentication === 'none' || !spec?.requiresCredential || (keyName && env[keyName]?.trim())))
  const configured = Boolean(connection && effective.model.value && credentialReady && report.offline.usable && modelPolicy.state !== 'blocked' && modelPolicy.state !== 'unavailable')
  const reason = modelPolicy.state === 'unavailable'
    ? 'model_policy_unavailable'
    : modelPolicy.state === 'blocked'
      ? 'enterprise_policy_blocked'
      : !connection || !effective.model.value
    ? 'setup_required'
    : !report.offline.usable
      ? 'offline_blocked'
      : !credentialReady
        ? 'credential_missing'
        : 'ready_unverified'
  return {
    state: !connection || !effective.model.value ? 'setup_required' : configured ? 'configured_unverified' : 'action_required',
    reason,
    connection: connection?.id ?? null, provider: connection?.provider ?? null, model: effective.model.value,
    endpoint: connection?.baseUrl ?? 'provider default',
    selectionSource: effective.connection.source, modelSource: effective.model.source,
    credential: {
      required: report.credential.required, variable: report.credential.variable, present: report.credential.present,
      source: report.credential.required && keyName ? getCredentialSource(env, keyName) : null,
      authentication: 'unverified',
    },
    requestedModel: report.requested_model, resolvedProvider: report.resolved_provider, resolvedModel: report.resolved_model,
    alias: report.alias,
    operations: report.operations, authorityConformance: report.capabilities.authority_conformance,
    capabilities: report.capabilities, offline: report.offline, budget: report.budget,
    connectivity: 'unverified', observedModel: null,
    modelPolicy,
    spendingOff: isSetupSpendingOff(settings, effective.budgetUsd.value, report.offline.provider_local),
    autoApply: effective.autoApply, workflow: effective.workflow, review: effective.review, budgetUsd: effective.budgetUsd,
    nextCommand: modelPolicy.state === 'unavailable' || modelPolicy.state === 'blocked'
      ? 'Fix the model policy or choose an approved model before running Work.'
      : !connection || !effective.model.value
      ? 'babel-harness setup'
      : !report.offline.usable
        ? 'Run online or select a local Ollama/loopback connection.'
        : !credentialReady
          ? 'babel-harness setup'
          : 'babel-harness work "Explain this project"',
  }
}

/** Resolve a named account or the effective connection without selecting a different provider. */
export function connectionCredential(reference: string | undefined, session: SelectionSession = {}, projectRoot = process.cwd(),
  env: NodeJS.ProcessEnv = process.env): { connection: string; variable: string } {
  const settings = readUserSettings({ env })
  const id = reference === undefined ? undefined : resolveConnectionReference(reference, env)
  const connection = id ? settings.connections[id] : resolveEffectiveSettings({ settings, env, session, projectRoot }).connection.value
  if (!connection) throw new Error('Choose a configured account from /provider list or use /setup.')
  const spec = getProviderSpec(connection.provider)
  const variable = connection.apiKeyEnvVar ?? spec.credentialEnvVar
  if (spec.authorityConformance !== 'certified' || !spec.requiresCredential || connection.authentication === 'none' || !variable) {
    throw new Error('This connection has no editable API-key reference.')
  }
  return { connection: connection.id, variable }
}

const activeConnectionChecks = new WeakMap<NodeJS.ProcessEnv, object>()

/** Retire any result that started before a local connection or terminal transition. */
export function invalidateConnectionChecks(env: NodeJS.ProcessEnv = process.env): void {
  activeConnectionChecks.delete(env)
}

/** Check only the selected connection's pinned metadata endpoint, on request. */
export async function checkSelectedConnection(session: SelectionSession = {}, projectRoot = process.cwd(),
  env: NodeJS.ProcessEnv = process.env, isCurrentSelection = () => true) {
  const check = {}
  activeConnectionChecks.set(env, check)
  const settings = readUserSettings({ env })
  const effective = resolveEffectiveSettings({ settings, env, session, projectRoot })
  const connection = effective.connection.value
  const identity = { connection: connection?.id ?? null, provider: connection?.provider ?? null, inference: 'unverified' as const }
  const unverified = { authentication: 'unverified' as const, catalog: 'unavailable' as const, modelVisibility: 'unverified' as const }
  if (!connection) return { ...identity, ...unverified, status: 'setup_required' as const }
  const endpoint = setupMetadataEndpoint(connection.provider)
  if (!endpoint || (connection.baseUrl && connection.baseUrl !== endpoint)) return { ...identity, ...unverified, status: 'unavailable' as const }
  const keyName = connection.apiKeyEnvVar ?? getProviderSpec(connection.provider).credentialEnvVar
  const key = connection.authentication !== 'none' && keyName ? env[keyName]?.trim() : undefined
  const credential = keyName && connection.authentication !== 'none' ? captureCredentialGeneration(env, keyName) : undefined
  const source = credential?.source ?? null
  const checked = await checkSetupConnection(connection.provider, key, env)
  const stillSelected = (): boolean => {
    if (activeConnectionChecks.get(env) !== check || credential?.isCurrent() === false) return false
    try {
      const current = resolveEffectiveSettings({ env, session, projectRoot })
      return isCurrentSelection() && isDeepStrictEqual(current.connection.value, connection) && current.model.value === effective.model.value
    } catch {
      return false
    }
  }
  if (!stillSelected()) return { ...identity, ...unverified, status: 'superseded' as const, credentialSource: source }
  if (checked.status === 'rejected') return {
    ...identity, ...unverified, ...checked, authentication: 'rejected' as const, credentialSource: source,
    nextCommand: `/provider key ${connection.id}${source === 'environment' || source === 'opted_in_project' || source === 'legacy_profile' || source === 'session' ? ' --session' : ''}`,
  }
  if (!('models' in checked)) return { ...identity, ...unverified, ...checked, credentialSource: source }
  return {
    ...identity, ...checked, credentialSource: source,
    authentication: checked.status === 'authenticated' ? 'accepted_by_metadata_endpoint' as const : 'unverified' as const,
    catalog: checked.status === 'authenticated' ? 'account' as const : 'public' as const,
    modelVisibility: effective.model.value && checked.models.includes(effective.model.value) ? 'listed' as const : 'unverified' as const,
  }
}

/** Select a connection/model for the current session; persistence is explicit. */
export function selectConnection(id: string, session: SelectionSession, options: { save?: SaveScope; projectRoot?: string } = {}): SelectionSession {
  const connection = readUserSettings().connections[id]
  if (!connection) throw new Error('Unknown connection. Use provider list or provider connect.')
  const model = resolveEffectiveSettings({ session: { connection: id, ...(session.modelsByConnection ? { modelsByConnection: session.modelsByConnection } : {}) }, ...(options.projectRoot ? { projectRoot: options.projectRoot } : {}) }).model.value
  const selection = { connection: id, model: model ?? undefined, ...(session.modelsByConnection ? { modelsByConnection: session.modelsByConnection } : {}) }
  if (options.save) savePreferences({ connection: id, model: model ?? undefined, ...(model ? { modelsByConnection: { [id]: model } } : {}) }, options.save, options.projectRoot)
  return selection
}

/** Resolve a named connection or a provider with exactly one configured account. */
export function resolveConnectionReference(reference: string, env: NodeJS.ProcessEnv = process.env): string {
  const connections = readUserSettings({ env }).connections
  if (Object.hasOwn(connections, reference)) return reference
  const provider = reference.toLowerCase() === 'commandcode' ? 'command-code' : reference.toLowerCase()
  const matches = Object.values(connections).filter(connection => connection.provider === provider)
  if (matches.length !== 1) throw new Error(matches.length ? `Multiple ${provider} connections; choose a connection by name.` : `No configured connection for ${reference}; use /provider list or /setup.`)
  return matches[0]!.id
}

/** Resolve only unambiguous local catalog names; full IDs remain explicit. */
export function resolveScopedModelReference(reference: string, session: SelectionSession, projectRoot = process.cwd()): string {
  const value = reference.trim()
  if (!value) throw new Error('Choose a model from /model list or enter an exact model ID.')
  if (value.includes('/')) return value
  const ids = [...new Set(listConnectionModels(session, projectRoot).models.map(model => model.id))]
  if (ids.includes(value)) return value
  const provider = resolveEffectiveSettings({ session, projectRoot }).connection.value?.provider
  // Preserve Babel's existing deepseek-pro -> deepseek-v4-pro alias, scoped to
  // the OpenRouter catalog and reported as the exact selected API ID.
  const shortName = provider === 'openrouter' && value.toLowerCase() === 'deepseek-pro' ? 'deepseek-v4-pro' : value.toLowerCase()
  const matches = ids.filter(id => id.split('/').pop()?.toLowerCase() === shortName)
  if (matches.length !== 1) throw new Error(matches.length ? `Model ${value} is ambiguous; use its exact ID.` : `Model ${value} is not in this connection's catalog; use an exact model ID.`)
  return matches[0]!
}

/** Model IDs are scoped to a connection, never used to guess its provider. */
export function selectModel(model: string, session: SelectionSession, options: { save?: SaveScope; projectRoot?: string } = {}): SelectionSession {
  const effective = resolveEffectiveSettings({ session, ...(options.projectRoot ? { projectRoot: options.projectRoot } : {}) })
  if (!effective.connection.value) throw new Error('Select a connection with provider use before selecting a model.')
  if (!model.trim() || model.length > 500 || /[\u0000-\u001f]/.test(model)) throw new Error('An exact model ID is required.')
  const requestedModel = model.trim()
  let models: Record<string, ModelPolicyModelEntry> = {}
  try {
    models = readConnectionModelEntries()
  } catch {
    // Keep manual exact-ID selection available for policy recovery. Work resolves
    // the same configuration again and remains fail-closed until it is repaired.
  }
  const resolution = resolveConnectionModelAlias(effective.connection.value.provider, requestedModel, models)
  assertConnectionModelAllowed(effective.connection.value.provider, requestedModel, resolution.providerModelId)
  // Preserve what the user selected so later admission can re-evaluate policy
  // against both the alias and its canonical provider model identity.
  const selection = { connection: effective.connection.value.id, model: requestedModel, modelsByConnection: { ...session.modelsByConnection, [effective.connection.value.id]: requestedModel } }
  if (options.save) savePreferences({ connection: selection.connection, model: selection.model, modelsByConnection: { [selection.connection]: selection.model } }, options.save, options.projectRoot)
  return selection
}

/** Resolve the effective exact selector used by the existing model-policy entry point. */
export function selectedConnectionModel(session: SelectionSession = {}, projectRoot = process.cwd()): string | null {
  const effective = resolveEffectiveSettings({ session, projectRoot })
  return effective.connection.value && effective.model.value ? connectionModelSelector(effective.connection.value.id, effective.model.value) : null
}

/** List configured accounts and known models without live discovery. Manual exact entry stays available. */
export function listConnections() {
  return { providers: listProviderSpecs().map(spec => ({ id: spec.id, credentialVariable: spec.credentialEnvVar, operations: spec.operations, authorityConformance: spec.authorityConformance })),
    connections: Object.values(readUserSettings().connections).map(connection => ({ id: connection.id, provider: connection.provider, model: connection.model ?? null, endpoint: connection.baseUrl ?? 'provider default' })) }
}

export function listConnectionModels(session: SelectionSession = {}, projectRoot = process.cwd()) {
  const effective = resolveEffectiveSettings({ session, projectRoot })
  const provider = effective.connection.value?.provider
  return { connection: effective.connection.value?.id ?? null,
    models: getAvailableModels().filter(({ entry }) => entry.provider === provider).map(({ entry }) => ({ id: entry.model_id, contextWindow: entry.context_window ?? null, maxOutputTokens: entry.max_output_tokens ?? null,
      sourceUrl: entry.source_url ?? null, verifiedAt: entry.verified_at ?? null,
      nativeToolUse: entry.native_tool_use_unverified ? null : entry.native_tool_use ?? null, capabilities: entry.capabilities ?? [], capabilitySource: entry.native_tool_use === undefined || entry.native_tool_use_unverified ? 'unknown' : 'policy', qualification: 'unverified' })),
    manualEntry: 'model use <exact-model-id>', discovery: 'local catalog; live model discovery has not been requested' }
}
