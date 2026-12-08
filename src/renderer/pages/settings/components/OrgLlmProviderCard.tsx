import { useTranslation } from 'react-i18next';

import { ModelVendorIcon } from '@/components/ModelVendorIcon';
import type { Provider } from '@/config/types';

/**
 * Read-only card for an organization's model catalogue (`org:<slug>`).
 *
 * The credential and quota live on the Hub; the card only reflects the Rust
 * projection. It intentionally has no API-key input, no manage button and no
 * explanatory copy — the title, quota pill, model list and one quota line say
 * everything (specs/DESIGN.md).
 */
export function OrgLlmProviderCard({ provider }: { provider: Provider }) {
  const { t } = useTranslation('settings');
  const quota = provider.orgQuota;
  const exhausted = quota?.exhausted === true;
  const usedPercent = Math.max(0, Math.min(100, Number(quota?.memberDailyUsedPct ?? 0)));
  const roundedPercent = Math.round(usedPercent);

  return (
    <div
      className="min-w-0 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-5"
      data-org-llm-provider={provider.id}
    >
      <div className="mb-4 flex items-center gap-2">
        <span
          aria-hidden="true"
          data-org-quota-state={exhausted ? 'exhausted' : 'available'}
          className={`h-2 w-2 shrink-0 rounded-full ${
            exhausted ? 'bg-[var(--warning)]' : 'bg-[var(--success)]'
          }`}
        />
        <h3 className="min-w-0 truncate text-lg font-semibold text-[var(--ink)]">
          {provider.name}
        </h3>
        <span className="shrink-0 rounded bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs font-medium text-[var(--ink-muted)]">
          {t('providers.orgQuota')}
        </span>
      </div>

      <div className="flex flex-col gap-1.5">
        {provider.models.map((model) => (
          <div key={model.model} className="flex min-w-0 items-center gap-2 text-sm">
            <ModelVendorIcon
              modelId={model.model}
              modelName={model.modelName}
              className="h-4 w-4"
            />
            <span className="min-w-0 truncate font-medium text-[var(--ink)]">
              {model.modelName || model.model}
            </span>
          </div>
        ))}
      </div>

      <p
        className={`mt-3 text-xs ${
          exhausted ? 'font-medium text-[var(--warning)]' : 'text-[var(--ink-muted)]'
        }`}
      >
        {exhausted
          ? t('providers.orgQuotaExhausted')
          : t('providers.orgTodayUsage', { percent: roundedPercent })}
      </p>
    </div>
  );
}

export default OrgLlmProviderCard;
