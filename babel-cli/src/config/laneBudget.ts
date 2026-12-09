/** Reject a saved monetary ceiling only when a lane cannot enforce it. */
import { readUserSettings, resolveEffectiveSettings, type EffectiveSettings, type UserSettings } from './userSettings.js'
import { isOfflineMode, isProviderLocal } from './offlineMode.js'

/** Completed setup still requires a separate explicit hosted spending choice. */
export const SPENDING_DISABLED = 'Spending is off for hosted inference. Use /settings set budgetUsd <amount|unlimited> or babel-harness settings set budgetUsd <amount|unlimited> to enable it.'

export function isSetupSpendingOff(settings: UserSettings, budget: EffectiveSettings['budgetUsd']['value'], local: boolean): boolean {
  return settings.setup?.completed === true && budget === null && !local
}

export function assertRemoteSpendingAuthorized(projectRoot: string, route?: { provider: string; baseUrl?: string | undefined }, env: NodeJS.ProcessEnv = process.env): void {
  const settings = readUserSettings({ env })
  const effective = resolveEffectiveSettings({ projectRoot, env, settings })
  const connection = route ?? effective.connection.value
  const local = Boolean(connection && isProviderLocal(connection.provider, connection.baseUrl))
  if (isSetupSpendingOff(settings, effective.budgetUsd.value, local)) {
    throw new Error(`SPENDING_DISABLED: ${SPENDING_DISABLED}`)
  }
}

/**
 * A finite USD preference is a hard-ceiling promise. Standard Work can enforce
 * it through its owner-bound task allowance; other lanes cannot yet preauthorize
 * it and must reject the request *before* inference instead of silently
 * treating the cap as advisory. Local-only execution cannot spend remote money,
 * so offline/Ollama/loopback runs are exempt from that rejection.
 */
export function assertFiniteBudgetSupported(lane: string, projectRoot = process.env['BABEL_PROJECT_ROOT'] ?? process.cwd(), env: NodeJS.ProcessEnv = process.env): void {
  const raw = env['BABEL_CHAT_MAX_COST']
  const budget = raw === undefined ? resolveEffectiveSettings({ projectRoot, env }).budgetUsd.value : raw.trim().toLowerCase() === 'unlimited' ? 'unlimited' : Number(raw)
  if (typeof budget === 'number' && (!Number.isFinite(budget) || budget <= 0)) throw new Error('Invalid task budget; choose a positive USD amount or unlimited.')
  if (budget === null && !isOfflineMode(env)) assertRemoteSpendingAuthorized(projectRoot, undefined, env)
  if (typeof budget !== 'number') return
  const selected = resolveEffectiveSettings({ projectRoot, env }).connection.value
  const localRoute = isOfflineMode(env) || Boolean(selected && isProviderLocal(selected.provider, selected.baseUrl))
  if (localRoute) return
  throw new Error(
    `BUDGET_UNSUPPORTED: ${lane} cannot preauthorize the saved $${budget} hard ceiling before inference, ` +
      'and Babel will not accept a cap it cannot enforce. Use standard Work with its admitted task allowance, ' +
      'run a local/Ollama route with no remote spend, or explicitly save budgetUsd unlimited if you intend unbounded spending. ' +
      'Request rejected before dispatch.',
  )
}

/** Child inference must retain the existing owner-bound monetary allowance. */
export function assertChildBudgetSupported(lane: string, projectRoot: string, allowance?: { taskOwnerId?: string; parentTaskOwnerId?: string; remainingCostUsd: number | null }): void {
  if (!allowance?.taskOwnerId || !allowance.parentTaskOwnerId || allowance.remainingCostUsd === null || !Number.isFinite(allowance.remainingCostUsd)) assertFiniteBudgetSupported(lane, projectRoot)
}
