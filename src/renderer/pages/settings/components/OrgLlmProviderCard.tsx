import { useTranslation } from 'react-i18next';

import { ModelVendorIcon } from '@/components/ModelVendorIcon';
import type { Provider } from '@/config/types';

/**
 * Compact M4 read-only micro-card for an organization's model catalogue (`org:<slug>`).
 *
 * The credential and quota live on the Hub; the card only reflects the Rust
 * projection. Intentionally has no API-key input, no manage button and no
 * explanatory copy (specs/DESIGN.md).
 */
export function OrgLlmProviderCard({ provider }: { provider: Provider }) {
  const { t } = useTranslation('settings');
  const quota = provider.orgQuota;
  const exhausted = quota?.exhausted === true;
  const usedPercent = Math.max(0, Math.min(100, Number(quota?.memberDailyUsedPct ?? 0)));
  const roundedPercent = Math.round(usedPercent);
  const primaryModel = provider.models[0];

  return (
    <div
      className="flex min-w-0 flex-col justify-between gap-2.5 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-3.5"
      data-org-llm-provider={provider.id}
    >
      {/* Top row: official brand icon + quota state dot + org pill */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[var(--line)] bg-[var(--paper)]">
          <ModelVendorIcon
            modelId={primaryModel?.model || provider.vendor || provider.id}
            modelName={primaryModel?.modelName || provider.name}
            className="h-6 w-6"
          />
        </div>
        <div className="flex items-center gap-1.5">
          <span
            aria-hidden="true"
            data-org-quota-state={exhausted ? 'exhausted' : 'available'}
            className={`h-2 w-2 shrink-0 rounded-full ${
              exhausted ? 'bg-[var(--warning)]' : 'bg-[var(--success)]'
            }`}
          />
          <span className="shrink-0 rounded bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs font-medium text-[var(--ink-muted)]">
            {t('providers.orgQuota')}
          </span>
        </div>
      </div>

      {/* Middle: title + compact model list */}
      <div className="min-w-0">
        <h3 className="truncate text-sm font-semibold text-[var(--ink)]">
          {provider.name}
        </h3>
        <div className="mt-1 flex flex-col gap-0.5">
          {provider.models.map((model) => (
            <div key={model.model} className="flex min-w-0 items-center gap-1.5 text-xs text-[var(--ink-secondary)]">
              <span className="min-w-0 truncate">
                {model.modelName || model.model}
              </span>
            </div>
          ))}
        </div>
      </div>

      {/* Footer: usage line + model count */}
      <div className="flex items-center justify-between gap-2 pt-0.5">
        <p
          className={`truncate text-xs ${
            exhausted ? 'font-medium text-[var(--warning)]' : 'text-[var(--ink-muted)]'
          }`}
        >
          {exhausted
            ? t('providers.orgQuotaExhausted')
            : t('providers.orgTodayUsage', { percent: roundedPercent })}
        </p>
        {provider.models.length > 0 && (
          <span className="shrink-0 rounded bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs text-[var(--ink-muted)]">
            {t('providers.modelCount', { count: provider.models.length })}
          </span>
        )}
      </div>
    </div>
  );
}

export default OrgLlmProviderCard;
