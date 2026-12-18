/**
 * Providers removed from the product. Their ids may still appear in a user's
 * config.json from an older version; `purgeRetiredProviders` removes every
 * trace, including the stored API key, so no orphaned credential is left on
 * disk. Agents or sessions that still name a retired provider fall back the
 * same way as for a deleted custom provider.
 */
export const RETIRED_PROVIDER_IDS: readonly string[] = ['tokendance', 'opencode-go', 'zenmux'];

const PER_PROVIDER_MAPS = [
  'providerApiKeys',
  'providerVerifyStatus',
  'presetCustomModels',
  'presetRemovedModels',
  'providerPrimaryModels',
  'providerDefaultReasoningEfforts',
  'providerModelAliases',
] as const;

const PROVIDER_ID_LISTS = ['providerOrder', 'disabledProviderIds'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function referencesRetiredProvider(
  value: Record<string, unknown>,
  retired: Set<string>,
  keys: readonly string[],
): boolean {
  return keys.some(key => typeof value[key] === 'string' && retired.has(value[key]));
}

function purgeLegacyCustomProviders(value: unknown, retired: Set<string>): unknown {
  if (Array.isArray(value)) {
    return value.filter(entry => !(
      isRecord(entry) && referencesRetiredProvider(entry, retired, ['id', 'providerId'])
    ));
  }
  if (isRecord(value)) {
    const kept = { ...value };
    for (const id of retired) delete kept[id];
    return kept;
  }
  return value;
}

function cacheReferencesRetiredProvider(value: string, retired: Set<string>): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) {
      return parsed.some(entry => (
        isRecord(entry) && referencesRetiredProvider(entry, retired, ['id', 'providerId'])
      ));
    }
  } catch {
    // Fall through to the conservative text check for a malformed cache.
  }
  return RETIRED_PROVIDER_IDS.some(id => value.includes(id));
}

/** Mutates `config` in place; returns true when anything was removed. */
export function purgeRetiredProviders(config: Record<string, unknown>): boolean {
  const retired = new Set(RETIRED_PROVIDER_IDS);
  let changed = false;

  for (const key of PER_PROVIDER_MAPS) {
    const map = config[key];
    if (!isRecord(map)) continue;
    for (const id of retired) {
      if (id in map) {
        delete map[id];
        changed = true;
      }
    }
  }

  for (const key of PROVIDER_ID_LISTS) {
    const list = config[key];
    if (!Array.isArray(list)) continue;
    const kept = list.filter(id => !(typeof id === 'string' && retired.has(id)));
    if (kept.length !== list.length) {
      config[key] = kept;
      changed = true;
    }
  }

  for (const key of ['defaultModelSelection', 'embeddingModel'] as const) {
    const value = config[key];
    if (isRecord(value) && typeof value.providerId === 'string' && retired.has(value.providerId)) {
      delete config[key];
      changed = true;
    }
  }

  if (typeof config.defaultProviderId === 'string' && retired.has(config.defaultProviderId)) {
    delete config.defaultProviderId;
    changed = true;
  }

  const launcherLastUsed = config.launcherLastUsed;
  if (
    isRecord(launcherLastUsed)
    && typeof launcherLastUsed.providerId === 'string'
    && retired.has(launcherLastUsed.providerId)
  ) {
    delete launcherLastUsed.providerId;
    delete launcherLastUsed.model;
    changed = true;
  }

  if ('customProviders' in config) {
    const current = config.customProviders;
    const purged = purgeLegacyCustomProviders(current, retired);
    if (purged !== current) {
      const before = Array.isArray(current) ? current.length : Object.keys(current as object).length;
      const after = Array.isArray(purged) ? purged.length : Object.keys(purged as object).length;
      if (after !== before) {
        config.customProviders = purged;
        changed = true;
      }
    }
  }

  if (
    typeof config.availableProvidersJson === 'string'
    && cacheReferencesRetiredProvider(config.availableProvidersJson, retired)
  ) {
    delete config.availableProvidersJson;
    changed = true;
  }

  return changed;
}
