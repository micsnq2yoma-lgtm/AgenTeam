import { ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID, CODEX_SUBSCRIPTION_PROVIDER_ID, type Provider } from './config-types';
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
} from './executionTarget';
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

/** The executor a Model Picker item belongs to. */
export interface ModelPickerRuntimeIdentity {
  /** Runtime that really executes the turn. */
  runtime: RuntimeType;
  /** How that Runtime is supplied: a CLI on PATH or the Managed Codex engine. */
  source?: RuntimeSource;
}

/**
 * Execution owner of one explicitly picked Model Picker item.
 *
 * The saved Runtime preference only decides which models the picker offers by
 * default. Once a person picks an item, that item owns the turn: a CLI family
 * runs on its CLI, `Codex (订阅)` runs on the Managed Codex engine, and every
 * ordinary Product Provider runs on the Integrated Claude SDK. Callers use this
 * to switch Runtime + Runtime source + Provider + model together instead of
 * sending a Codex model to Antigravity (ACP `Unknown model ID`).
 *
 * Returns `undefined` only when there is no Provider to attribute.
 */
export function resolveModelPickerRuntimeIdentity(
  providerId: string | null | undefined,
  provider?: Provider,
): ModelPickerRuntimeIdentity | undefined {
  if (!providerId) return undefined;
  if (providerId === ANTIGRAVITY_CLI_PROVIDER_ID) {
    return { runtime: 'antigravity', source: 'system-cli' };
  }
  if (providerId === SYSTEM_CODEX_PROVIDER_ID) {
    return { runtime: 'codex', source: 'system-cli' };
  }
  if (providerId === CLAUDE_CODE_CLI_PROVIDER_ID) {
    return { runtime: 'claude-code', source: 'system-cli' };
  }
  if (providerId === CODEX_SUBSCRIPTION_PROVIDER_ID || (provider && isRuntimeBackedProvider(provider))) {
    return { runtime: 'codex', source: 'managed-provider' };
  }
  return { runtime: 'builtin' };
}

/**
 * The Runtime slot that stores this selection in Agent/Project configuration.
 * A Managed Codex Provider keeps its historical `builtin` carrier; everything
 * else is stored under the Runtime that executes it.
 */
export function carrierRuntimeForModelPickerIdentity(
  identity: ModelPickerRuntimeIdentity | undefined,
): RuntimeType | undefined {
  if (!identity) return undefined;
  return identity.source === 'managed-provider' ? 'builtin' : identity.runtime;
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
