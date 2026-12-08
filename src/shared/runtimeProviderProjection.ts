import { ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID, CODEX_SUBSCRIPTION_PROVIDER_ID, type Provider } from './config-types';
import { ANTIGRAVITY_CLI_PROVIDER_ID } from './executionTarget';
import { isRuntimeBackedProvider } from './providerExecution';
import { resolveEffectiveRuntime, type RuntimeType, type RuntimeSource } from './types/runtime';

/**
 * The Antigravity subscription provider reverse-proxies a Google account, which
 * carries account risk. It is hidden everywhere (saved settings are kept by
 * `preserveHiddenProviderSettings`, so nothing is deleted); the Antigravity CLI
 * runtime is the supported way to use a Google Gemini subscription.
 */
export const ALWAYS_HIDDEN_PROVIDER_IDS = [ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID] as const;
const LINUX_HIDDEN_PROVIDER_IDS = [CODEX_SUBSCRIPTION_PROVIDER_ID, ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID] as const;
export function platformHiddenProviderIds(platform: string): readonly string[] {
  return platform === 'linux' || platform.startsWith('linux-') ? LINUX_HIDDEN_PROVIDER_IDS : ALWAYS_HIDDEN_PROVIDER_IDS;
}

/** Project Product Provider choices through the selected Runtime's execution owners. */
export function projectProvidersForRuntime(
  providers: readonly Provider[],
  _runtime: RuntimeType,
  _selectedProviderId?: string | null,
): Provider[] {
  // Every remaining Runtime accepts all Product Providers (Integrated DSH,
  // the only filtering base, was retired).
  return [...providers];
}

/**
 * The runtime a person should be told executes a message. The carrier runtime
 * (`resolveEffectiveRuntime`) keeps Managed Codex under `builtin` for historical
 * renderer configuration, which would read as "Claude" for a Codex subscription
 * model. For display, a runtime-backed provider under an Integrated preference
 * executes on Codex, owned by the managed provider; an External CLI preference
 * ignores provider models and stays as chosen.
 */
export function describeExecutionRuntime(
  preferredRuntime: RuntimeType,
  provider: Provider | undefined,
  providerId?: string | null,
): { runtime: RuntimeType; source?: RuntimeSource } {
  if (providerId === ANTIGRAVITY_CLI_PROVIDER_ID) {
    return { runtime: 'antigravity', source: 'system-cli' };
  }
  const external = preferredRuntime !== 'builtin';
  if (!external && provider && isRuntimeBackedProvider(provider)) {
    return { runtime: 'codex', source: 'managed-provider' };
  }
  return { runtime: resolveEffectiveRuntime(preferredRuntime, undefined, undefined, provider?.id) };
}

export function isProviderModelCompatibleWithRuntime(
  _runtime: RuntimeType,
  _provider: Provider | undefined,
  _model: string | undefined,
): boolean {
  return true;
}

/**
 * The Integrated Runtime to return to when leaving a runtime-backed Provider.
 * Integrated DSH was retired, so the Claude Agent SDK is the only Integrated
 * Runtime; the arguments are kept so callers state the facts they decided on.
 */
export function resolveProviderSwitchIntegratedRuntime(_args: {
  targetProvider: Provider;
  currentSessionRuntime: RuntimeType;
  agentRuntimePreference?: unknown;
  legacyAgentRuntime?: RuntimeType;
  legacyAgentRuntimeSource?: RuntimeSource;
  legacyAgentProviderId?: string;
  configuredDefaultIntegratedRuntime?: unknown;
}): 'builtin' {
  return 'builtin';
}
