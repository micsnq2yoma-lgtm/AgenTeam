import { useTranslation } from 'react-i18next';
import { RefreshIcon, SlidersIcon } from '@/components/icons';
import { ModelVendorIcon } from '@/components/ModelVendorIcon';
import { openExternal } from '@/utils/openExternal';
import {
  ANTIGRAVITY_INSTALL_DOCS_URL,
  type AntigravityCatalogView,
} from '@/utils/antigravityCatalog';

interface AntigravityCliProviderCardProps {
  catalog: AntigravityCatalogView;
  onRefresh: () => void;
  onOpenSettings?: () => void;
  onAction?: (action: 'install' | 'update' | 'login') => void;
}

/**
 * Compact M4 micro-card for `Antigravity CLI` inside Settings → Providers.
 *
 * Strictly follows `specs/DESIGN.md` minimal copy rules and §5.4 semantic
 * status dots: official vendor mark, status dot, model summary, and action button.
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

  const statusDotClass =
    readiness === 'ready'
      ? 'bg-[var(--success)]'
      : readiness === 'protocol_outdated' || readiness === 'auth_required'
        ? 'bg-[var(--warning)]'
        : 'bg-[var(--ink-subtle)]';

  const statusTextClass =
    readiness === 'ready'
      ? 'text-[var(--success)]'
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
    <div
      data-provider-card="antigravity-cli"
      className="group flex min-w-0 flex-col justify-between gap-2.5 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-3.5 transition-colors hover:border-[var(--line-strong)]"
    >
      {/* Top row: official brand mark + status dot + refresh */}
      <div className="flex items-start justify-between gap-2">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[var(--line)] bg-[var(--paper)]">
          <ModelVendorIcon modelId="antigravity" className="h-6 w-6" />
        </div>

        <div className="flex items-center gap-1.5">
          <span className={`inline-flex items-center gap-1.5 text-xs font-medium ${statusTextClass}`}>
            <span className={`h-2 w-2 rounded-full ${statusDotClass}`} aria-hidden="true" />
            {statusLabel}
          </span>
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            aria-label={t('providers.antigravityCli.refresh')}
            title={t('providers.antigravityCli.refresh')}
            className="rounded-md p-1 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] disabled:opacity-50"
          >
            <RefreshIcon className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
          {onOpenSettings && (
            <button
              type="button"
              onClick={onOpenSettings}
              aria-label={t('providers.antigravityCli.settingsTitle')}
              title={t('providers.antigravityCli.settingsTitle')}
              className="rounded-md p-1 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
            >
              <SlidersIcon className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Middle: title + version */}
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-1.5">
          <h3 className="truncate text-sm font-semibold text-[var(--ink)]">
            Antigravity CLI
          </h3>
          {version && readiness !== 'not_installed' && (
            <span className="shrink-0 rounded bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs font-medium text-[var(--ink-muted)]">
              {version}
            </span>
          )}
        </div>
      </div>

      {/* Footer: model summary + count or single action button */}
      <div className="flex min-w-0 items-center justify-between gap-2 pt-0.5">
        {readiness === 'ready' ? (
          <>
            <p className="min-w-0 flex-1 truncate text-xs text-[var(--ink-muted)]">
              {modelSummary}
            </p>
            {models.length > 0 && (
              <span className="shrink-0 rounded bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs text-[var(--ink-muted)]">
                {t('providers.modelCount', { count: models.length })}
              </span>
            )}
          </>
        ) : readiness === 'not_installed' ? (
          <button
            type="button"
            onClick={() => triggerAction('install')}
            className="rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 py-1 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)]"
          >
            {t('providers.antigravityCli.install')}
          </button>
        ) : readiness === 'protocol_outdated' ? (
          <button
            type="button"
            onClick={() => triggerAction('update')}
            className="rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 py-1 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)]"
          >
            {t('providers.antigravityCli.update')}
          </button>
        ) : readiness === 'auth_required' ? (
          <button
            type="button"
            onClick={() => triggerAction('login')}
            className="rounded-lg bg-[var(--button-primary-bg)] px-2.5 py-1 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)]"
          >
            {t('providers.antigravityCli.login')}
          </button>
        ) : (
          <span className="text-xs text-[var(--ink-subtle)]">—</span>
        )}
      </div>
    </div>
  );
}
