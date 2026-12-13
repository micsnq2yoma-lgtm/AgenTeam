import { useTranslation } from 'react-i18next';
import { RefreshIcon, SlidersIcon } from '@/components/icons';
import { ModelVendorIcon } from '@/components/ModelVendorIcon';
import { openExternal } from '@/utils/openExternal';
import {
  ANTIGRAVITY_INSTALL_DOCS_URL,
  type AntigravityCatalogView,
} from '@/utils/antigravityCatalog';
import {
  ProviderCardShell,
  PROVIDER_CARD_ICON_BTN_CLASS,
  PROVIDER_CARD_PRIMARY_BTN_CLASS,
  PROVIDER_CARD_SECONDARY_BTN_CLASS,
  type ProviderCardStatusTone,
} from './ProviderCardShell';

interface AntigravityCliProviderCardProps {
  catalog: AntigravityCatalogView;
  onRefresh: () => void;
  onOpenSettings?: () => void;
  onAction?: (action: 'install' | 'update' | 'login') => void;
}

/**
 * Unified 4-slot provider card for `Antigravity CLI` inside Settings → Providers.
 */
export function AntigravityCliProviderCard({
  catalog,
  onRefresh,
  onOpenSettings,
  onAction,
}: AntigravityCliProviderCardProps) {
  const { t } = useTranslation('settings');
  const { readiness, models, version, loading } = catalog;

  const modelSummary = models
    .map((model) => model.displayName || model.value)
    .join(', ');

  const triggerAction = (action: 'install' | 'update' | 'login') => {
    if (onAction) {
      onAction(action);
      return;
    }
    void openExternal(ANTIGRAVITY_INSTALL_DOCS_URL);
  };

  const statusTone: ProviderCardStatusTone =
    readiness === 'ready'
      ? 'success'
      : readiness === 'protocol_outdated' || readiness === 'auth_required'
        ? 'warning'
        : 'idle';

  const statusTextClass =
    readiness === 'ready'
      ? 'text-[var(--ink-muted)]'
      : readiness === 'protocol_outdated' || readiness === 'auth_required'
        ? 'text-[var(--warning)]'
        : 'text-[var(--ink-muted)]';

  const statusLabel =
    readiness === 'ready'
      ? t('providers.antigravityCli.ready')
      : readiness === 'not_installed'
        ? t('providers.antigravityCli.notInstalled')
        : readiness === 'protocol_outdated'
          ? t('providers.antigravityCli.needsUpdate')
          : readiness === 'auth_required'
            ? t('providers.antigravityCli.notLoggedIn')
            : t('providers.antigravityCli.unavailable');

  return (
    <ProviderCardShell
      dataProviderCard="antigravity-cli"
      icon={<ModelVendorIcon modelId="antigravity" className="h-6 w-6" />}
      statusTone={statusTone}
      statusLabel={statusLabel}
      headerActions={
        <>
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            aria-label={t('providers.antigravityCli.refresh')}
            title={t('providers.antigravityCli.refresh')}
            className={PROVIDER_CARD_ICON_BTN_CLASS}
          >
            <RefreshIcon className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
          {onOpenSettings && (
            <button
              type="button"
              onClick={onOpenSettings}
              aria-label={t('providers.antigravityCli.settingsTitle')}
              title={t('providers.antigravityCli.settingsTitle')}
              className={PROVIDER_CARD_ICON_BTN_CLASS}
            >
              <SlidersIcon className="h-4 w-4" />
            </button>
          )}
        </>
      }
      title="Antigravity CLI"
      badge={version && readiness !== 'not_installed' ? version : undefined}
      modelsSummary={modelSummary}
      modelCount={models.length}
      modelCountLabel={t('providers.modelCount', { count: models.length })}
      footer={
        <>
          <span className={`min-w-0 flex-1 truncate text-xs ${statusTextClass}`} title={statusLabel}>
            {statusLabel}
          </span>
          {readiness === 'not_installed' ? (
            <button
              type="button"
              onClick={() => triggerAction('install')}
              className={PROVIDER_CARD_SECONDARY_BTN_CLASS}
            >
              {t('providers.antigravityCli.install')}
            </button>
          ) : readiness === 'protocol_outdated' ? (
            <button
              type="button"
              onClick={() => triggerAction('update')}
              className={PROVIDER_CARD_SECONDARY_BTN_CLASS}
            >
              {t('providers.antigravityCli.update')}
            </button>
          ) : readiness === 'auth_required' ? (
            <button
              type="button"
              onClick={() => triggerAction('login')}
              className={PROVIDER_CARD_PRIMARY_BTN_CLASS}
            >
              {t('providers.antigravityCli.login')}
            </button>
          ) : null}
        </>
      }
    />
  );
}
