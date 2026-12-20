import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { LoaderIcon } from '@/components/icons';
import { useToast } from '@/components/Toast';
import {
  beginPlaudConnect,
  cancelPlaudConnect,
  completePlaudConnect,
  disconnectPlaud,
  getPlaudStatus,
  isPlaudError,
  onPlaudStatusChanged,
  syncPlaudNow,
  type PlaudRegion,
  type PlaudStatus,
} from '@/config/services/plaudConnectorService';
import { useConfig } from '@/hooks/useConfig';
import { openExternal } from '@/utils/openExternal';

const KNOWN_ERRORS = new Set([
  'auth_required',
  'egress_blocked',
  'network_unreachable',
  'timeout',
  'rate_limited',
  'protocol_error',
  'keychain_unavailable',
  'busy',
]);

const CARD = 'rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-3.5';
const BUTTON =
  'inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--line)] px-3 py-1.5 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)] disabled:opacity-50';
const PRIMARY =
  'inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[var(--button-primary-bg)] px-3 py-1.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50';

function errorKey(code: string | null | undefined): string {
  return code && KNOWN_ERRORS.has(code) ? code : 'generic';
}

/**
 * Plaud recording connector, embedded in the Plaud card's drawer. Connecting
 * hands authorization to Rust; from then on Rust syncs summaries and
 * transcripts into Records in the background. The Agent has no Plaud tools.
 */
export function PlaudConnectorSection() {
  const { t, i18n } = useTranslation('settings');
  const toast = useToast();
  const { config } = useConfig();
  const cnPreview = Boolean(config.enablePlaudCnPreview);

  const [status, setStatus] = useState<PlaudStatus | null>(null);
  const [region, setRegion] = useState<PlaudRegion>('ai');
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const revision = useRef(0);

  const refresh = useCallback(async () => {
    const r = ++revision.current;
    try {
      const next = await getPlaudStatus();
      if (r === revision.current) setStatus(next);
    } catch {
      // Status is advisory; the next change event retries.
    }
  }, []);

  useEffect(() => {
    void refresh();
    const controller = new AbortController();
    void onPlaudStatusChanged(() => void refresh(), controller.signal);
    return () => controller.abort();
  }, [refresh]);

  const showError = useCallback(
    (error: unknown) => {
      if (isPlaudError(error) && error.code === 'cancelled') return;
      toast.error(t(`plaudConnector.errors.${errorKey(isPlaudError(error) ? error.code : null)}`));
    },
    [t, toast],
  );

  const run = useCallback(
    async (action: () => Promise<void>) => {
      if (busy) return;
      setBusy(true);
      try {
        await action();
      } catch (error) {
        showError(error);
      } finally {
        setBusy(false);
        void refresh();
      }
    },
    [busy, refresh, showError],
  );

  /** Only ever started by a click: an expired authorization never opens a browser. */
  const connect = (target: PlaudRegion) =>
    run(async () => {
      const { authorizationUrl } = await beginPlaudConnect(target);
      setWaiting(true);
      try {
        await openExternal(authorizationUrl);
        setStatus(await completePlaudConnect());
        toast.success(t('plaudConnector.toasts.connected'));
      } finally {
        setWaiting(false);
      }
    });

  const syncNow = () =>
    run(async () => {
      const report = await syncPlaudNow();
      toast.success(t('plaudConnector.toasts.synced', { imported: report.imported, updated: report.updated }));
    });

  const disconnect = () =>
    run(async () => {
      setStatus(await disconnectPlaud());
    });

  const connected = status?.connected === true;
  const reauthorize = connected && status.reauthorizationRequired;
  const activeRegion: PlaudRegion = status?.region ?? (cnPreview ? region : 'ai');
  const syncing = busy || status?.syncing === true;
  const lastSync = status?.lastSyncAtMs
    ? new Date(status.lastSyncAtMs).toLocaleString(i18n.language)
    : null;

  const dotClass = !connected
    ? 'bg-[var(--ink-subtle)]'
    : reauthorize || status.lastError
      ? 'bg-[var(--warning)]'
      : 'bg-[var(--success)]';
  const statusText = !connected
    ? t('plaudConnector.status.disconnected')
    : reauthorize
      ? t('plaudConnector.status.reauthorize')
      : t('plaudConnector.status.connected');

  return (
    <section className={CARD} data-plaud-connector aria-label="Plaud">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-sm text-[var(--ink)]">
          <span className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} aria-hidden="true" />
          <span data-plaud-status>{statusText}</span>
          {connected && cnPreview && (
            <span className="text-xs text-[var(--ink-muted)]">
              {t(`plaudConnector.regions.${activeRegion}`)}
            </span>
          )}
        </div>
        {connected && (
          <span className="shrink-0 text-xs text-[var(--ink-muted)]" data-plaud-imported>
            {t('plaudConnector.importedCount', { count: status.importedCount })}
          </span>
        )}
      </div>

      {connected && (lastSync || (status.lastError && !reauthorize)) && (
        <p className="mt-1.5 text-xs text-[var(--ink-muted)]">
          {status.lastError && !reauthorize
            ? t(`plaudConnector.errors.${errorKey(status.lastError)}`)
            : t('plaudConnector.lastSync', { time: lastSync })}
        </p>
      )}

      {!connected && cnPreview && (
        <div
          className="mt-2.5 flex flex-wrap gap-1.5"
          role="radiogroup"
          aria-label={t('plaudConnector.regionLabel')}
        >
          {(['ai', 'cn'] as const).map((value) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={region === value}
              data-plaud-region={value}
              disabled={busy}
              onClick={() => setRegion(value)}
              className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                region === value
                  ? 'border-[var(--accent)] bg-[var(--accent)]/10 text-[var(--accent)]'
                  : 'border-[var(--line)] text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
              }`}
            >
              {t(`plaudConnector.regions.${value}`)}
            </button>
          ))}
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        {waiting ? (
          <>
            <span className="mr-auto inline-flex items-center gap-1.5 text-xs text-[var(--ink-muted)]">
              <LoaderIcon className="h-3 w-3 animate-spin" />
              {t('plaudConnector.waiting')}
            </span>
            <button type="button" className={BUTTON} onClick={() => void cancelPlaudConnect()}>
              {t('plaudConnector.actions.cancel')}
            </button>
          </>
        ) : !connected ? (
          <button
            type="button"
            className={PRIMARY}
            disabled={busy}
            onClick={() => void connect(activeRegion)}
          >
            {t('plaudConnector.actions.connect')}
          </button>
        ) : (
          <>
            <button type="button" className={BUTTON} disabled={busy} onClick={() => void disconnect()}>
              {t('plaudConnector.actions.disconnect')}
            </button>
            {reauthorize ? (
              <button
                type="button"
                className={PRIMARY}
                disabled={busy}
                onClick={() => void connect(activeRegion)}
              >
                {t('plaudConnector.actions.reconnect')}
              </button>
            ) : (
              <button
                type="button"
                className={PRIMARY}
                disabled={syncing}
                onClick={() => void syncNow()}
              >
                {syncing && <LoaderIcon className="h-3 w-3 animate-spin" />}
                {t('plaudConnector.actions.syncNow')}
              </button>
            )}
          </>
        )}
      </div>
    </section>
  );
}
