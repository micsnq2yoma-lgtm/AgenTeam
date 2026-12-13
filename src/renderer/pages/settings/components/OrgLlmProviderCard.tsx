import { useTranslation } from 'react-i18next';

import { ModelVendorIcon } from '@/components/ModelVendorIcon';
import type { Provider } from '@/config/types';
import { ProviderCardShell } from './ProviderCardShell';

/**
 * Read-only 4-slot provider card for an organization's model catalogue (`org:<slug>`).
 *
 * The credential and quota live on the Hub; the card only reflects the Rust
 * projection. Intentionally has zero inputs, zero buttons, and zero explanatory
 * copy (`specs/DESIGN.md`).
 */
export function OrgLlmProviderCard({ provider }: { provider: Provider }) {
  const { t } = useTranslation('settings');
  const quota = provider.orgQuota;
  const exhausted = quota?.exhausted === true;
  const rawUsedPct = quota?.memberDailyUsedPct;
  const hasUsedPct = typeof rawUsedPct === 'number' && Number.isFinite(rawUsedPct);
  const clampedPercent = hasUsedPct ? Math.max(0, Math.min(100, rawUsedPct)) : null;
  const roundedPercent = clampedPercent !== null ? Math.round(clampedPercent) : null;
  const primaryModel = provider.models[0];
  const modelSummary = provider.models
    .map((model) => model.modelName || model.model)
    .join(', ');

  const statusLabel = exhausted
    ? t('providers.orgQuotaExhausted')
    : t('providers.orgQuota');

  const usageLabel = exhausted
    ? t('providers.orgQuotaExhausted')
    : roundedPercent !== null
      ? t('providers.orgTodayUsage', { percent: roundedPercent })
      : '—';

  return (
    <ProviderCardShell
      dataOrgLlmProvider={provider.id}
      icon={
        <ModelVendorIcon
          modelId={primaryModel?.model || provider.vendor || provider.id}
          modelName={primaryModel?.modelName || provider.name}
          className="h-6 w-6"
        />
      }
      statusTone={exhausted ? 'warning' : 'success'}
      statusLabel={statusLabel}
      statusDotOrgQuotaState={exhausted ? 'exhausted' : 'available'}
      title={provider.name}
      badge={t('providers.orgQuota')}
      modelsSummary={modelSummary}
      modelCount={provider.models.length}
      modelCountLabel={t('providers.modelCount', { count: provider.models.length })}
      footer={
        <>
          <span
            className={`min-w-0 flex-1 truncate text-xs ${
              exhausted
                ? 'font-medium text-[var(--warning)]'
                : roundedPercent !== null
                  ? 'text-[var(--ink-muted)]'
                  : 'text-[var(--ink-subtle)]'
            }`}
            title={usageLabel}
          >
            {usageLabel}
          </span>
          {clampedPercent !== null && (
            <div
              aria-hidden="true"
              className="h-1.5 w-16 shrink-0 overflow-hidden rounded-full bg-[var(--paper-inset)]"
            >
              <div
                className={`h-full rounded-full ${
                  exhausted ? 'bg-[var(--warning)]' : 'bg-[var(--accent)]'
                }`}
                style={{ width: `${clampedPercent}%` }}
              />
            </div>
          )}
        </>
      }
    />
  );
}

export default OrgLlmProviderCard;
