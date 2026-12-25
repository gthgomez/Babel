import {
  LIVE_OPENROUTER_DEEPSEEK_BACKEND_KEYS,
  loadModelPolicyConfig,
  readModelPolicyModels,
  resolveFamilyModelPolicy,
  resolveModelByKey,
  resolveOpenRouterDeepSeekBackendKey,
  getAvailableModels,
  resolveBareModelIdBackendKey,
  type ResolvedModelPolicy,
} from '../modelPolicy.js';
import { getProviderSpec, providerSupportsOperation } from '../runners/providerRegistry.js';
import { resolveConnectionModelPolicy } from '../config/connectionModelPolicy.js';
import { resolveEffectiveSettings } from '../config/userSettings.js';
import { selectedConnectionModel } from '../services/connectionSettings.js';
import { assertOfflineProviderAllowed, isOfflineMode } from '../config/offlineMode.js';
import { OPENCODE_GO_GLM_FLASH_MODEL } from '../runners/openCodeGoApi.js';

/** Exact existing Go routes allowed for explicit Chat selection; native budget gates still apply. */
export function isChatOpenCodeGoRoute(
  policy: Pick<ResolvedModelPolicy, 'provider' | 'providerModelId'> | undefined,
): boolean {
  return policy?.provider === 'opencode-go' &&
    (policy.providerModelId === 'deepseek-v4-flash' || policy.providerModelId === 'deepseek-v4.1-flash' ||
      policy.providerModelId === OPENCODE_GO_GLM_FLASH_MODEL) &&
    getProviderSpec('opencode-go').authorityConformance === 'certified' &&
    providerSupportsOperation('opencode-go', 'native_tool_stream');
}

/** Inputs used to resolve ChatEngine's provider-backed model policy. */
export interface ChatModelPolicyOptions {
  model?: string;
  modelTier?: string;
  allowExpensive?: boolean;
  babelRoot?: string;
}

/** Return whether ChatEngine should use offline provider compatibility behavior. */
export function isOfflineChatMode(): boolean {
  return isOfflineMode();
}

/** Explicit local-route requirement instead of a misleading unconfigured-family error. */
function offlineModelRequired(): Error {
  return new Error(
    'OFFLINE_MODEL_REQUIRED: Offline mode needs an explicit local model. ' +
      'Save an Ollama connection (babel-harness provider connect ollama --model <exact-id> --base-url http://127.0.0.1:11434/v1), ' +
      'select it with provider use, or pass its model explicitly. Babel made no provider request.',
  );
}

/** Resolve explicit connections and retain named legacy routes under their live gates. */
export function resolveChatModelPolicy(options: ChatModelPolicyOptions): {
  policy: ResolvedModelPolicy;
  offline: boolean;
} {
  const offline = isOfflineChatMode();
  const policyRootOptions = options.babelRoot ? { babelRoot: options.babelRoot } : {};
  const configuredModels = readModelPolicyModels(loadModelPolicyConfig(options.babelRoot).config);
  const desktopProvider = process.env['BABEL_DESKTOP_PROVIDER'];
  const desktopModel = process.env['BABEL_DESKTOP_MODEL_ROUTE'];
  const explicitModel = options.model ?? desktopModel;
  // Exact configured policy keys name their own provider. Never bind one to a
  // different selected connection: doing so would send a policy key or another
  // provider's model ID through that account instead of resolving its route.
  const explicitEntry = explicitModel && !explicitModel.startsWith('connection/') &&
    Object.hasOwn(configuredModels, explicitModel) ? configuredModels[explicitModel] : undefined;
  const explicitConnection = explicitEntry && !desktopProvider
    ? resolveEffectiveSettings({ session: { model: explicitModel } }).connection.value : null;
  const directLegacyKey = !desktopProvider && explicitEntry?.provider === 'deepseek'
    && explicitEntry.model_id === explicitModel ? explicitModel : undefined;
  const canBindConnection = !explicitEntry || explicitConnection?.provider === explicitEntry.provider;
  const connectionSelector = explicitModel && !explicitModel.startsWith('connection/') && !desktopProvider && canBindConnection
    ? selectedConnectionModel({ model: explicitModel }) ?? explicitModel : explicitModel;
  const connectionPolicy = resolveConnectionModelPolicy(connectionSelector, { models: configuredModels });
  if (connectionPolicy) {
    // Desktop pins one provider for the profile. A stray saved CLI connection
    // must never silently replace it when BABEL_DESKTOP_MODEL_ROUTE is absent.
    if (desktopProvider && connectionPolicy.provider !== desktopProvider) {
      throw new Error('The requested model does not belong to the selected provider. Choose its provider in Desktop Settings before running this profile.');
    }
    // A saved HTTPS connection must not survive an explicit offline request.
    // Reject with no dispatch rather than constructing a remote-shaped run.
    if (offline) assertOfflineProviderAllowed(connectionPolicy.provider, connectionPolicy.baseUrl);
    return { policy: connectionPolicy, offline };
  }
  if (!explicitModel && !desktopProvider && !offline) {
    throw new Error('SETUP_REQUIRED: Choose a provider and default model with babel-harness setup. No cloud provider is selected.');
  }
  if (offline && !explicitModel) throw offlineModelRequired();

  const selectedModel = directLegacyKey ?? (!offline
    ? (desktopProvider === 'deepseek'
        ? (explicitModel ?? 'deepseek-v4-pro')
        : desktopProvider === 'deepinfra'
          ? (explicitModel ?? 'deepseek-v4-flash')
          : (resolveOpenRouterDeepSeekBackendKey(explicitModel ?? '') ??
             (explicitModel === undefined ? LIVE_OPENROUTER_DEEPSEEK_BACKEND_KEYS[0] : explicitModel)))
    : explicitModel);

  const requestedBackendKey = selectedModel === undefined
    ? undefined
    : Object.hasOwn(configuredModels, selectedModel)
      ? selectedModel
      : resolveBareModelIdBackendKey(configuredModels, selectedModel);
  const requestedBackendEntry = requestedBackendKey
    ? configuredModels[requestedBackendKey]
    : undefined;
  if (offline && requestedBackendEntry?.provider === 'command-code') {
    throw new Error('Command Code is a remote API route and cannot be selected in offline mode.');
  }
  const assertSelectedProvider = (provider: string): void => {
    if (desktopProvider && provider !== desktopProvider) {
      throw new Error('The requested model does not belong to the selected provider. Choose its provider in Desktop Settings before running this profile.');
    }
  };
  if (requestedBackendEntry) assertSelectedProvider(requestedBackendEntry.provider);
  const requestedModelIsBackendKey = Boolean(requestedBackendEntry);
  // Explicit opencode requests skip the DeepSeek-only live assertion: naming
  // the backend key IS the opt-in (operator supplies OPENCODE_API_KEY).
  const explicitOpenCodeRequest = requestedBackendEntry?.provider === 'opencode';
  const explicitCommandCodeRequest = requestedBackendEntry?.provider === 'command-code' &&
    getProviderSpec('command-code').authorityConformance === 'certified' &&
    providerSupportsOperation('command-code', 'native_tool_stream');
  const explicitGoRequest = requestedBackendEntry !== undefined && isChatOpenCodeGoRoute({
    provider: requestedBackendEntry.provider,
    providerModelId: requestedBackendEntry.model_id,
  });
  // Desktop Settings pins provider + route key in policy. Catalog discovery stays
  // unverified; that admission is separate from the live DeepSeek/OpenRouter gate.
  const explicitDesktopRoute =
    Boolean(desktopProvider && desktopModel && requestedBackendKey) &&
    requestedBackendKey === desktopModel &&
    requestedBackendEntry?.provider === desktopProvider;
  const explicitSavedManualRoute = requestedBackendEntry !== undefined &&
    'desktop_manual' in requestedBackendEntry && requestedBackendEntry.desktop_manual === true &&
    (requestedBackendEntry.provider === 'openrouter' || requestedBackendEntry.provider === 'command-code') &&
    requestedBackendKey === `${requestedBackendEntry.provider}/${requestedBackendEntry.model_id}` &&
    getProviderSpec(requestedBackendEntry.provider).authorityConformance === 'certified' &&
    providerSupportsOperation(requestedBackendEntry.provider, 'native_tool_stream');
  let policy: ResolvedModelPolicy;
  try {
    policy = requestedModelIsBackendKey
      ? resolveModelByKey({
          key: requestedBackendKey!,
          bindStagesToSelectedModel: true,
          ...(explicitOpenCodeRequest ||
          explicitCommandCodeRequest ||
          explicitSavedManualRoute ||
          explicitGoRequest ||
          directLegacyKey !== undefined ||
          desktopProvider === 'deepseek' ||
          desktopProvider === 'deepinfra' ||
          explicitDesktopRoute
            ? {}
            : { liveOnly: !offline }),
          ...policyRootOptions,
        })
      : resolveFamilyModelPolicy({
        family: selectedModel ?? 'DeepSeek',
          ...(options.modelTier !== undefined ? { requestedTier: options.modelTier } : {}),
          ...(options.allowExpensive === true ? { allowExpensive: true } : {}),
          liveOnly: !offline && desktopProvider !== 'deepseek',
          ...policyRootOptions,
        });
  } catch (error) {
    // Offline has no cloud family fallback. An unknown local model name means
    // no supported local route exists, not a cloud policy configuration bug.
    if (offline) throw offlineModelRequired();
    throw error;
  }

  assertSelectedProvider(policy.provider);
  // Offline is a hard boundary, not a preference: never hand a remote route to
  // a caller (or cached runner) that could dispatch it.
  if (offline) assertOfflineProviderAllowed(policy.provider, policy.baseUrl);

  if (explicitGoRequest || explicitCommandCodeRequest) {
    const backend = policy.waterfall[0]!;
    policy.stagePolicies = policy.stagePolicies.map(stage => ({
      ...stage,
      primaryBackendKey: backend.backendKey,
      primaryProvider: backend.provider,
      primaryProviderModelId: backend.providerModelId,
      orderedBackends: [backend],
      selectionReason: `Explicit ${policy.provider} Chat route stays on the requested model.`,
    }));
  }
  return { policy, offline };
}

/** Resolve the cheapest enabled compatibility fallback model from policy. */
export function resolveFallbackModelId(): string {
  try {
    const available = getAvailableModels();
    const enabled = available.filter((model) => model.entry.enabled !== false);
    if (enabled.length > 0) {
      enabled.sort(
        (a, b) =>
          (a.entry.estimated_cost_per_1m_output ?? Infinity) -
          (b.entry.estimated_cost_per_1m_output ?? Infinity),
      );
      return enabled[0]!.entry.model_id;
    }
  } catch {
    // Policy unavailable: use the direct DeepSeek live default.
  }
  return isOfflineChatMode()
    ? 'deepseek-v4-flash'
    : 'deepseek/deepseek-v4-flash-0731';
}
