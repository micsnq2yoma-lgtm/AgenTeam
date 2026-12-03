/**
 * AgenTeam Provider id → models.dev provider id.
 *
 * models.dev (https://models.dev/api.json) is organised provider → model. The
 * catalog is matched in two steps (see `src/server/utils/models-dev-catalog.ts`):
 *
 *   1. exact: the bound models.dev provider + model id. Supplies capabilities
 *      AND prices.
 *   2. fallback: the provider-stripped model id across every models.dev
 *      provider. Supplies capabilities only — aggregators and relays charge
 *      prices that differ from the vendor's, so a fallback must never price a
 *      turn.
 *
 * `billing` decides how usage cost is labelled (T7): a `subscription` Provider
 * is billed by plan, so its cost is an "API-price equivalent" estimate bound
 * to the vendor's official API catalog, never a real charge. Coding / token
 * plans therefore bind to the vendor's API listing rather than models.dev's
 * `*-coding-plan` listings, which record a price of 0.
 *
 * Providers absent from this table (custom providers, Token Dance and other
 * aggregators without a 1:1 listing) only get fallback capabilities.
 * This table never decides which models a Provider offers and never enables a
 * protocol capability (third_party_providers.md).
 */
export type ModelBillingKind = 'metered' | 'subscription';

export interface ModelsDevProviderBinding {
  modelsDevProviderId: string;
  billing: ModelBillingKind;
}

export const MODELS_DEV_PROVIDER_BINDINGS: Readonly<Record<string, ModelsDevProviderBinding>> = {
  'anthropic-sub': { modelsDevProviderId: 'anthropic', billing: 'subscription' },
  'anthropic-api': { modelsDevProviderId: 'anthropic', billing: 'metered' },
  'codex-sub': { modelsDevProviderId: 'openai', billing: 'subscription' },
  'xai-sub': { modelsDevProviderId: 'xai', billing: 'subscription' },
  'opencode-go': { modelsDevProviderId: 'opencode-go', billing: 'subscription' },
  deepseek: { modelsDevProviderId: 'deepseek', billing: 'metered' },
  moonshot: { modelsDevProviderId: 'moonshotai-cn', billing: 'metered' },
  'moonshot-coding': { modelsDevProviderId: 'moonshotai-cn', billing: 'subscription' },
  zhipu: { modelsDevProviderId: 'zhipuai', billing: 'metered' },
  'zhipu-ai': { modelsDevProviderId: 'zhipuai', billing: 'metered' },
  minimax: { modelsDevProviderId: 'minimax-cn', billing: 'metered' },
  'xiaomi-mimo': { modelsDevProviderId: 'xiaomi', billing: 'metered' },
  'xiaomi-mimo-token-plan': { modelsDevProviderId: 'xiaomi', billing: 'subscription' },
  'google-gemini': { modelsDevProviderId: 'google', billing: 'metered' },
  volcengine: { modelsDevProviderId: 'volcengine', billing: 'subscription' },
  'volcengine-api': { modelsDevProviderId: 'volcengine', billing: 'metered' },
  siliconflow: { modelsDevProviderId: 'siliconflow-cn', billing: 'metered' },
  zenmux: { modelsDevProviderId: 'zenmux', billing: 'metered' },
  'aliyun-bailian-coding': { modelsDevProviderId: 'alibaba-cn', billing: 'subscription' },
  openrouter: { modelsDevProviderId: 'openrouter', billing: 'metered' },
};

export function getModelsDevProviderBinding(
  providerId: string | null | undefined,
): ModelsDevProviderBinding | undefined {
  if (!providerId) return undefined;
  return Object.prototype.hasOwnProperty.call(MODELS_DEV_PROVIDER_BINDINGS, providerId)
    ? MODELS_DEV_PROVIDER_BINDINGS[providerId]
    : undefined;
}
