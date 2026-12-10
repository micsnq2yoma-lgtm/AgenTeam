import { useTranslation } from 'react-i18next';
import { RefreshIcon } from '@/components/icons';
import { openExternal } from '@/utils/openExternal';
import {
  ANTIGRAVITY_INSTALL_DOCS_URL,
  type AntigravityCatalogView,
} from '@/utils/antigravityCatalog';

interface AntigravityCliProviderCardProps {
  catalog: AntigravityCatalogView;
  onRefresh: () => void;
  onAction?: (action: 'install' | 'update' | 'login') => void;
}

/**
 * Minimal official `Antigravity CLI` card inside Settings → Providers.
 *
 * Strictly follows `specs/DESIGN.md` minimal copy rules and §5.4 semantic
 * status dots: no explanatory subtitles or prose paragraphs — status badge +
 * single action button are self-explanatory.
 */
export function AntigravityCliProviderCard({
  catalog,
  onRefresh,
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

  return (
    <div
      data-provider-card="antigravity-cli"
      className="min-w-0 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-5"
    >
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="truncate text-lg font-semibold text-[var(--ink)]">
              Antigravity CLI
            </h3>
            {version && readiness !== 'not_installed' && (
              <span className="shrink-0 rounded bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs font-medium text-[var(--ink-muted)]">
                {version}
              </span>
            )}
          </div>
          {readiness === 'ready' && modelSummary && (
            <p className="mt-1 truncate text-xs text-[var(--ink-muted)]">
              {modelSummary}
            </p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {readiness === 'not_installed' && (
            <>
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--ink-muted)]">
                <span className="h-2 w-2 rounded-full bg-[var(--ink-subtle)]" aria-hidden="true" />
                {t('providers.antigravityCli.notInstalled')}
              </span>
              <button
                type="button"
                onClick={() => triggerAction('install')}
                className="rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-1 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)]"
              >
                {t('providers.antigravityCli.install')}
              </button>
            </>
          )}

          {readiness === 'protocol_outdated' && (
            <>
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--warning)]">
                <span className="h-2 w-2 rounded-full bg-[var(--warning)]" aria-hidden="true" />
                {t('providers.antigravityCli.needsUpdate')}
              </span>
              <button
                type="button"
                onClick={() => triggerAction('update')}
                className="rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-1 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)]"
              >
                {t('providers.antigravityCli.update')}
              </button>
            </>
          )}

          {readiness === 'auth_required' && (
            <>
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--warning)]">
                <span className="h-2 w-2 rounded-full bg-[var(--warning)]" aria-hidden="true" />
                {t('providers.antigravityCli.notLoggedIn')}
              </span>
              <button
                type="button"
                onClick={() => triggerAction('login')}
                className="rounded-lg bg-[var(--button-primary-bg)] px-3 py-1 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)]"
              >
                {t('providers.antigravityCli.login')}
              </button>
            </>
          )}

          {readiness === 'unavailable' && (
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--ink-muted)]">
              <span className="h-2 w-2 rounded-full bg-[var(--ink-subtle)]" aria-hidden="true" />
              {t('providers.antigravityCli.unavailable')}
            </span>
          )}

          {readiness === 'ready' && (
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--success)]">
              <span className="h-2 w-2 rounded-full bg-[var(--success)]" aria-hidden="true" />
              {t('providers.antigravityCli.ready')}
            </span>
          )}

          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            aria-label={t('providers.antigravityCli.refresh')}
            title={t('providers.antigravityCli.refresh')}
            className="rounded-lg p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] disabled:opacity-50"
          >
            <RefreshIcon className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>
    </div>
  );
}
