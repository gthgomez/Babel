import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { BABEL_RUNS_DIR } from '../../cli/constants.js'
import { assertFiniteBudgetSupported } from '../../config/laneBudget.js'
import { assertOfflineProviderAllowed } from '../../config/offlineMode.js'
import { resolveModelByKey, type ResolvedModelPolicy } from '../../modelPolicy.js'
import { OpenCodeGoBudget, OpenCodeGoBudgetError } from '../../runners/openCodeGoBudget.js'
import { getRunAbortSignal } from '../../runtime/runCancellation.js'
import { getExecutionContext } from '../executionContext.js'

export interface OpenCodeGoReadTask {
  model: string
  ownerId: string
  projectRoot: string
  task: string
  command: 'plan' | 'ask'
  assertCurrent(): void
  runnerOptions(route: ResolvedModelPolicy): { budget: OpenCodeGoBudget; sessionId: string }
}

/** Bind a fresh read command's exact Go connection to one uncapped task grant. */
export async function withOpenCodeGoReadTask<T>(
  lane: string,
  input: { task: string; projectRoot?: string; model?: string; signal?: AbortSignal; freshOpenCodeGoReadTask?: boolean },
  run: (task?: OpenCodeGoReadTask) => Promise<T>,
): Promise<T> {
  const { model } = input
  const signal = getRunAbortSignal(input.signal)
  const projectRoot = input.projectRoot ?? process.env['BABEL_PROJECT_ROOT'] ?? process.cwd()
  const route = model?.startsWith('connection/')
    ? resolveModelByKey({ key: model, bindStagesToSelectedModel: true })
    : undefined
  assertFiniteBudgetSupported(lane, projectRoot, process.env, route)
  if (!input.freshOpenCodeGoReadTask || process.env['BABEL_LITE_OFFLINE'] === '1' ||
      getExecutionContext() || !route?.connectionId ||
      route.provider !== 'opencode-go' || route.providerModelId !== 'deepseek-v4.1-flash') {
    return run()
  }

  const ownerId = randomUUID()
  let active = true
  const assertCurrent = () => {
    if (!active) throw new OpenCodeGoBudgetError()
    signal?.throwIfAborted()
    assertOfflineProviderAllowed(route.provider, route.baseUrl)
    assertFiniteBudgetSupported(lane, projectRoot, process.env, route)
  }
  const budget = new OpenCodeGoBudget({
    // The shared Go budget never writes a monetary reservation for an uncapped grant.
    statePath: join(BABEL_RUNS_DIR, `go-read-${ownerId}.json`),
    jobId: ownerId,
    limitUsd: Infinity,
    currentGrant: () => {
      assertCurrent()
      return { grantId: ownerId, revision: 0, limitUsd: Infinity }
    },
  })
  try {
    assertCurrent()
    return await run({
      model: route.resolvedBackendKey,
      ownerId,
      projectRoot,
      task: input.task,
      command: lane === 'Plan' ? 'plan' : 'ask',
      assertCurrent,
      runnerOptions(current) {
        assertCurrent()
        if (current.resolvedBackendKey !== route.resolvedBackendKey ||
            current.connectionId !== route.connectionId || current.provider !== route.provider ||
            current.providerModelId !== route.providerModelId || current.baseUrl !== route.baseUrl ||
            current.authentication !== route.authentication || current.apiKeyEnvVar !== route.apiKeyEnvVar ||
            current.requestedOutputTokens !== route.requestedOutputTokens || current.contextWindow !== route.contextWindow) {
          throw new OpenCodeGoBudgetError()
        }
        return { budget, sessionId: ownerId }
      },
    })
  } finally {
    active = false
  }
}
