/** User-owned, non-secret connection preferences and their effective provenance. */
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { z } from 'zod'
import { getProviderSpec, PROVIDER_IDS } from '../runners/providerRegistry.js'
import { resolveRuntimeUserStateRoot } from './runtimePaths.js'
import { currentInvocationSettings } from './invocationSettings.js'
import { validateProviderBaseUrl } from '../runners/providerEndpoint.js'
import { isLoopbackEndpoint } from './offlineMode.js'

const loadModule = createRequire(import.meta.url)

/** Return only schema-owned text so a preference value is never echoed in an error. */
function describePreferenceIssues(issues: readonly { path: readonly (string | number | symbol)[]; message: string }[]): string {
  return issues.slice(0, 4).map(issue => {
    const path = issue.path.map(String).join('.')
    return path ? `${path}: ${issue.message}` : issue.message
  }).join('; ')
}

const name = z.string().trim().min(1).max(200).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/)
const positiveInt = z.number().int().positive()
const positiveBudget = z.union([z.number().positive(), z.literal('unlimited')])
const preferences = z.object({
  connection: name.optional(),
  model: z.string().trim().min(1).max(500).optional(),
  modelsByConnection: z.record(name, z.string().trim().min(1).max(500)).optional(),
  workflow: z.enum(['work', 'plan']).optional(),
  review: z.enum(['standard', 'thorough']).optional(),
  plans: z.object({ autoApply: z.boolean().optional() }).passthrough().optional(),
  budgetUsd: positiveBudget.optional(),
}).passthrough()
/** Validate the same identifiers and ranges used by preference writes. */
export function isConnectionName(value: string): boolean {
  return name.safeParse(value).success
}

/** Parse token counts as positive, safely representable whole numbers. */
export function parseTokenCount(value: string): number | undefined {
  const count = Number(value)
  return /^\d+$/.test(value) && Number.isSafeInteger(count) && positiveInt.safeParse(count).success ? count : undefined
}

/** Parse an explicit monetary cap or the unlimited selection. */
export function parseBudgetUsd(value: string): number | 'unlimited' | undefined {
  if (value !== 'unlimited' && !/^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return undefined
  const result = positiveBudget.safeParse(value === 'unlimited' ? value : Number(value))
  return result.success && (typeof result.data !== 'number' || Number.isFinite(result.data)) ? result.data : undefined
}

const connectionSchema = z.object({
  id: name,
  provider: z.enum(PROVIDER_IDS),
  model: z.string().trim().min(1).max(500).optional(),
  baseUrl: z.string().url().refine(value => {
    try { validateProviderBaseUrl(value); return true } catch { return false }
  }, 'Endpoint must use HTTPS (or loopback HTTP), without credentials, query or fragment.').optional(),
  apiKeyEnvVar: z.string().regex(/^[A-Z][A-Z0-9_]*$/).optional(),
  authentication: z.enum(['api-key', 'none']).optional(),
  contextWindow: positiveInt.optional(),
  maxOutputTokens: positiveInt.optional(),
}).passthrough()
const settingsSchema = z.object({
  schemaVersion: z.literal(1),
  connections: z.record(z.string(), connectionSchema),
  defaults: preferences.optional(),
  projects: z.record(z.string(), preferences).optional(),
  setup: z.object({ completed: z.boolean().optional(), step: z.string().optional() }).passthrough().optional(),
}).passthrough().superRefine((settings, ctx) => {
  // Preserve future fields, but credentials belong only in the credential service.
  const hasLiteralSecret = (value: unknown): boolean => {
    if (!value || typeof value !== 'object') return false
    return Object.entries(value).some(([key, child]) => /^(?:api_?key|access_?token|refresh_?token|password|secret|authorization|credential)$/i.test(key) || hasLiteralSecret(child))
  }
  if (hasLiteralSecret(settings)) ctx.addIssue({ code: 'custom', message: 'Store credential references, never credential values.' })
  for (const [id, connection] of Object.entries(settings.connections)) {
    if (connection.provider === 'openai-compatible' && !connection.baseUrl) ctx.addIssue({ code: 'custom', message: 'Custom compatible connections require a base URL.', path: ['connections', id] })
    if (connection.baseUrl && !['openai-compatible', 'openai', 'gemini', 'anthropic', 'ollama'].includes(connection.provider)) ctx.addIssue({ code: 'custom', message: 'This provider pins its endpoint; use an explicit compatible connection for a custom endpoint.', path: ['connections', id] })
    if (connection.baseUrl && connection.provider === 'ollama' && !isLoopbackEndpoint(connection.baseUrl)) ctx.addIssue({ code: 'custom', message: 'Ollama runs locally: its base URL must be loopback HTTP (http://localhost:11434/v1 or http://127.0.0.1:11434/v1), not a remote endpoint.', path: ['connections', id, 'baseUrl'] })
    if (connection.authentication === 'none' && connection.provider !== 'openai-compatible') ctx.addIssue({ code: 'custom', message: 'No-auth mode is only supported by explicit compatible connections.', path: ['connections', id] })
    if (id !== connection.id) ctx.addIssue({ code: 'custom', message: 'Connection key and id must match.', path: ['connections', id] })
    if (connection.contextWindow && connection.maxOutputTokens && connection.maxOutputTokens >= connection.contextWindow) {
      ctx.addIssue({ code: 'custom', message: 'Output budget must be smaller than context window.', path: ['connections', id] })
    }
  }
  for (const preference of [settings.defaults, ...Object.values(settings.projects ?? {})]) {
    if (preference?.connection && !settings.connections[preference.connection]) {
      ctx.addIssue({ code: 'custom', message: 'Selected connection does not exist.' })
    }
  }
})

export type Connection = z.infer<typeof connectionSchema>
export type UserPreferences = z.infer<typeof preferences>
export type UserSettings = z.infer<typeof settingsSchema>
export type SettingSource = 'invocation' | 'session' | 'environment' | 'project' | 'user' | 'connection' | 'built-in'
export interface EffectiveValue<T> { value: T; source: SettingSource }
export interface EffectiveSettings {
  connection: EffectiveValue<Connection | null>
  model: EffectiveValue<string | null>
  workflow: EffectiveValue<'work' | 'plan'>
  review: EffectiveValue<'standard' | 'thorough'>
  autoApply: EffectiveValue<boolean>
  budgetUsd: EffectiveValue<number | 'unlimited' | null>
}

/** Preferences live outside the project so repositories cannot set credential destinations. */
export function userSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveRuntimeUserStateRoot(env), 'preferences.json')
}

/** Missing preferences represent a fresh profile; malformed files are reported without rewriting them. */
export function readUserSettings(options: { path?: string; env?: NodeJS.ProcessEnv } = {}): UserSettings {
  const path = options.path ?? userSettingsPath(options.env)
  if (!existsSync(path)) return { schemaVersion: 1, connections: {} }
  const info = lstatSync(path)
  if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024) throw new Error('Babel preferences are not a safe regular file.')
  let value: unknown
  try { value = JSON.parse(readFileSync(path, 'utf8')) } catch { throw new Error('Babel preferences contain invalid JSON; preserve the file and repair it before saving.') }
  const result = settingsSchema.safeParse(value)
  if (!result.success) throw new Error(`Babel preferences are invalid or use an unsupported version (${describePreferenceIssues(result.error.issues)}); preserve the file and repair it before saving.`)
  return result.data
}

type UserSettingsChange = Partial<UserSettings> | ((current: UserSettings) => Partial<UserSettings>)

/** Merge a preference scope, retaining the outgoing account's exact selection from older profiles. */
export function mergeUserPreferences(current: UserPreferences | undefined, change: UserPreferences): UserPreferences {
  const next = { ...current, ...change }
  const switchedAccount = change.connection !== undefined && change.connection !== current?.connection
  const outgoing = switchedAccount && current?.connection && current.model
    ? { [current.connection]: current.model }
    : undefined
  if (switchedAccount && !('model' in change)) delete next.model
  if (outgoing || change.modelsByConnection) {
    next.modelsByConnection = { ...current?.modelsByConnection, ...outgoing, ...change.modelsByConnection }
  }
  if (change.plans) next.plans = { ...current?.plans, ...change.plans }
  return next
}

/** Merge and validate a settings change without writing the profile. */
export function prepareUserSettingsUpdate(current: UserSettings, change: UserSettingsChange): UserSettings {
  const update = typeof change === 'function' ? change(current) : change
  const candidate = {
    ...current, ...update,
    connections: { ...current.connections, ...update.connections },
    defaults: mergeUserPreferences(current.defaults, update.defaults ?? {}),
    projects: { ...current.projects, ...update.projects },
    setup: { ...current.setup, ...update.setup },
  }
  const result = settingsSchema.safeParse(candidate)
  if (!result.success) throw new Error(`Invalid Babel preference update (${describePreferenceIssues(result.error.issues)}); previous preferences were preserved.`)
  return result.data
}

/** Serialize a profile operation that depends on the current account references. */
export function withUserSettingsWriteLease<T>(work: (path: string) => T, options: { path?: string; env?: NodeJS.ProcessEnv } = {}): T {
  const path = options.path ?? userSettingsPath(options.env)
  // Read-only settings paths do not need SQLite or a profile owner marker.
  const { acquireProfileWriteLease, ProfileWriteLeaseError } = loadModule('./profileWriteLease.js') as typeof import('./profileWriteLease.js')
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  let release: () => void
  try {
    release = acquireProfileWriteLease(path)
  } catch (error) {
    if (error instanceof ProfileWriteLeaseError && error.reason === 'busy') {
      throw new Error('Babel preferences are locked. If another Babel process is writing, retry after it finishes. If the lock persists, preserve the ownership record and inspect the profile.', { cause: error })
    }
    throw error
  }
  try { return work(path) } finally { release() }
}

/** Read, validate and replace preferences under one process-recoverable writer lease. */
export function updateUserSettings(change: UserSettingsChange, options: { path?: string; env?: NodeJS.ProcessEnv } = {}): UserSettings {
  return withUserSettingsWriteLease(path => {
    const candidate = prepareUserSettingsUpdate(readUserSettings({ ...options, path }), change)
    const temporary = `${path}.${randomUUID()}.tmp`
    writeFileSync(temporary, `${JSON.stringify(candidate, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    renameSync(temporary, path)
    return candidate
  }, options)
}

/** Return all saved connections that use the given credential reference. */
export function credentialAccountIds(settings: UserSettings, variable: string): string[] {
  return Object.values(settings.connections).filter(connection => {
    const spec = getProviderSpec(connection.provider)
    return connection.authentication !== 'none' && spec.requiresCredential &&
      (connection.apiKeyEnvVar ?? spec.credentialEnvVar) === variable
  }).map(connection => connection.id).sort()
}

/** Resolve selection once; environment credentials never choose a provider. */
export function resolveEffectiveSettings(options: {
  settings?: UserSettings
  env?: NodeJS.ProcessEnv
  projectRoot?: string
  session?: UserPreferences
  invocation?: UserPreferences
} = {}): EffectiveSettings {
  const env = options.env ?? process.env
  const settings = options.settings ?? readUserSettings({ env })
  const layers: Array<[SettingSource, UserPreferences | undefined]> = [
    ['invocation', options.invocation ?? currentInvocationSettings()], ['session', options.session],
    ['environment', { ...(env['BABEL_CONNECTION'] ? { connection: env['BABEL_CONNECTION'] } : {}), ...(env['BABEL_MODEL'] ? { model: env['BABEL_MODEL'] } : {}), ...(env['BABEL_CHAT_MAX_COST'] ? { budgetUsd: env['BABEL_CHAT_MAX_COST'] === 'unlimited' ? 'unlimited' as const : Number(env['BABEL_CHAT_MAX_COST']) } : {}) }],
    ['project', options.projectRoot ? settings.projects?.[resolve(options.projectRoot)] : undefined],
    ['user', settings.defaults],
  ]
  const field = <K extends keyof UserPreferences>(key: K, fallback: NonNullable<UserPreferences[K]> | null): EffectiveValue<NonNullable<UserPreferences[K]> | null> => {
    for (const [source, layer] of layers) if (layer?.[key] !== undefined) return { value: layer[key] as NonNullable<UserPreferences[K]>, source }
    return { value: fallback, source: 'built-in' }
  }
  const selected = field('connection', null)
  const connection = selected.value ? settings.connections[String(selected.value)] : undefined
  if (selected.value && !connection) throw new Error('Selected Babel connection is unavailable. Use babel-harness provider list or setup.')
  const model: EffectiveValue<string | null> = { value: null, source: 'built-in' }
  const connectionLayer = layers.findIndex(([source]) => source === selected.source)
  if (connection) for (const [index, [source, layer]] of layers.entries()) {
    if (typeof layer?.model === 'string' && (index <= connectionLayer || layer.connection === connection.id)) {
      model.value = layer.model; model.source = source; break
    }
    const remembered = layer?.modelsByConnection?.[connection.id]
    if (typeof remembered === 'string') { model.value = remembered; model.source = source; break }
  }
  if (model.value === null && connection?.model) { model.value = connection.model; model.source = 'connection' }
  // Only private user/project preferences may grant automatic application.
  const trusted = options.projectRoot ? settings.projects?.[resolve(options.projectRoot)] : undefined
  const autoApply = trusted?.plans?.autoApply ?? settings.defaults?.plans?.autoApply ?? false
  return {
    connection: { value: connection ? { id: connection.id, provider: connection.provider,
      ...(connection.model ? { model: connection.model } : {}), ...(connection.baseUrl ? { baseUrl: connection.baseUrl } : {}),
      ...(connection.apiKeyEnvVar ? { apiKeyEnvVar: connection.apiKeyEnvVar } : {}), ...(connection.authentication ? { authentication: connection.authentication } : {}),
      ...(connection.contextWindow ? { contextWindow: connection.contextWindow } : {}), ...(connection.maxOutputTokens ? { maxOutputTokens: connection.maxOutputTokens } : {}) } : null, source: selected.source }, model,
    workflow: field('workflow', 'work') as EffectiveValue<'work' | 'plan'>,
    review: field('review', 'standard') as EffectiveValue<'standard' | 'thorough'>,
    autoApply: { value: autoApply, source: trusted?.plans?.autoApply !== undefined ? 'project' : settings.defaults?.plans?.autoApply !== undefined ? 'user' : 'built-in' },
    budgetUsd: field('budgetUsd', null) as EffectiveSettings['budgetUsd'],
  }
}
