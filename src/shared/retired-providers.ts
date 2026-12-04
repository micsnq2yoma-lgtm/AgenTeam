/**
 * Providers removed from the product. Their ids may still appear in a user's
 * config.json from an older version; `purgeRetiredProviders` removes every
 * trace, including the stored API key, so no orphaned credential is left on
 * disk. Agents or sessions that still name a retired provider fall back the
 * same way as for a deleted custom provider.
 */
export const RETIRED_PROVIDER_IDS: readonly string[] = ['tokendance', 'opencode-go'];

const PER_PROVIDER_MAPS = [
  'providerApiKeys',
  'providerVerifyStatus',
  'presetCustomModels',
  'presetRemovedModels',
  'providerPrimaryModels',
] as const;

const PROVIDER_ID_LISTS = ['providerOrder', 'disabledProviderIds'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

  return changed;
}
