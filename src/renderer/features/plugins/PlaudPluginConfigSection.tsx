import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { apiFetch, apiGetJson, apiPostJson } from '@/api/apiFetch';
import { ExternalIcon, LoaderIcon } from '@/components/icons';
import { useToast } from '@/components/Toast';
import { toggleMcpServerEnabled } from '@/config/services/mcpService';
import { useConfig } from '@/hooks/useConfig';
import { openExternal } from '@/utils/openExternal';
import {
  PLAUD_READONLY_SCOPES,
  PLAUD_REGIONS,
  PLAUD_SERVER_IDS,
  type PlaudRegion,
} from '../../../shared/plaudConnector';

const OAUTH_POLL_MS = 2000;
const OAUTH_POLL_TIMEOUT_MS = 5 * 60 * 1000;

const CARD = 'rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-3.5';
const BUTTON =
  'inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--line)] px-3 py-1.5 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)] disabled:opacity-50';
const PRIMARY =
  'inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[var(--button-primary-bg)] px-3 py-1.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50';

const PLAUD_ACCOUNT_SETTINGS_URLS: Readonly<Record<PlaudRegion, string>> = {
  ai: 'https://web.plaud.ai',
  cn: 'https://web.plaud.cn',
};

export interface PlaudOAuthStatusResponse {
  success: boolean;
  status?: 'disconnected' | 'connecting' | 'connected' | 'expired';
  hasToken?: boolean;
  expiresAt?: number;
  scope?: string;
  storageBackend?: 'keychain' | 'local_vault';
  clientIdHint?: string;
  accountLabel?: string;
}

/**
 * Mask an account identifier (email, phone, or client id) so PII or raw IDs
 * never appear verbatim in the drawer.
 */
export function maskPlaudAccount(raw: string | undefined | null): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (trimmed.includes('@')) {
    const [local, domain] = trimmed.split('@');
    if (!local || !domain) return '****';
    const prefix = local.length <= 2 ? local[0] : local.slice(0, 2);
    return `${prefix}***@${domain}`;
  }
  const digitsOnly = trimmed.replace(/\D/g, '');
  if (digitsOnly.length >= 7 && digitsOnly.length === trimmed.replace(/[\s+-]/g, '').length) {
    return `${digitsOnly.slice(0, 3)}****${digitsOnly.slice(-4)}`;
  }
  if (trimmed.startsWith('****')) {
    return trimmed;
  }
  if (trimmed.length <= 4) {
    return '****';
  }
  return `****${trimmed.slice(-4)}`;
}

export interface PlaudPluginConfigSectionProps {
  /** Override for the China mainland (`mcp.plaud.cn`) preview gate. Defaults to `config.enablePlaudCnPreview`. */
  enableCnPreview?: boolean;
  /** Called after OAuth connect/disconnect changes the connector state. */
  onConnectionChanged?: () => void | Promise<void>;
}

/**
 * Minimalist OAuth 2.1 + PKCE + DCR configuration section for the official
 * read-only Plaud connector embedded inside `PluginDetailDrawer`.
 */
export function PlaudPluginConfigSection({
  enableCnPreview,
  onConnectionChanged,
}: PlaudPluginConfigSectionProps) {
  const { t } = useTranslation('settings');
  const toast = useToast();
  const toastRef = useRef(toast);
  useEffect(() => {
    toastRef.current = toast;
  }, [toast]);

  const { config } = useConfig();
  const cnPreviewEnabled = enableCnPreview ?? Boolean(config.enablePlaudCnPreview);

  const visibleRegions = useMemo<readonly PlaudRegion[]>(
    () => (cnPreviewEnabled ? ['ai', 'cn'] : ['ai']),
    [cnPreviewEnabled],
  );

  // Never guess region from locale/timezone/IP; default explicitly to Global (`ai`).
  const [selectedRegion, setSelectedRegion] = useState<PlaudRegion>('ai');
  const [statuses, setStatuses] = useState<Partial<Record<PlaudRegion, PlaudOAuthStatusResponse>>>({});
  const [busy, setBusy] = useState(false);
  const [connectingRegion, setConnectingRegion] = useState<PlaudRegion | null>(null);
  const [disconnectedRegion, setDisconnectedRegion] = useState<PlaudRegion | null>(null);
  const [pendingSwitchRegion, setPendingSwitchRegion] = useState<PlaudRegion | null>(null);

  const pollRef = useRef<{
    interval?: ReturnType<typeof setInterval>;
    timeout?: ReturnType<typeof setTimeout>;
  }>({});

  const stopPolling = useCallback(() => {
    if (pollRef.current.interval) clearInterval(pollRef.current.interval);
    if (pollRef.current.timeout) clearTimeout(pollRef.current.timeout);
    pollRef.current = {};
  }, []);

  useEffect(() => stopPolling, [stopPolling]);

  const fetchRegionStatus = useCallback(async (region: PlaudRegion): Promise<PlaudOAuthStatusResponse | null> => {
    const serverId = PLAUD_SERVER_IDS[region];
    try {
      const resp = await apiGetJson<PlaudOAuthStatusResponse>(
        `/api/mcp/oauth/status/${encodeURIComponent(serverId)}`,
      );
      if (resp.success) {
        setStatuses((prev) => ({ ...prev, [region]: resp }));
        return resp;
      }
      return null;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void Promise.all(
      visibleRegions.map(async (region) => [region, await fetchRegionStatus(region)] as const),
    ).then((entries) => {
      if (cancelled) return;
      const byRegion = Object.fromEntries(entries) as Partial<
        Record<PlaudRegion, PlaudOAuthStatusResponse | null>
      >;
      if (
        cnPreviewEnabled
        && byRegion.cn?.status === 'connected'
        && byRegion.ai?.status !== 'connected'
      ) {
        setSelectedRegion('cn');
      }
    });
    return () => {
      cancelled = true;
    };
  }, [cnPreviewEnabled, fetchRegionStatus, visibleRegions]);

  // If the CN preview flag is turned off while CN was selected, fall back to Global.
  const activeRegion: PlaudRegion =
    !cnPreviewEnabled && selectedRegion === 'cn' ? 'ai' : selectedRegion;
  const activeConfig = PLAUD_REGIONS[activeRegion];
  const activeStatus = statuses[activeRegion];
  const effectiveStatus =
    connectingRegion === activeRegion
      ? 'connecting'
      : activeStatus?.status ?? 'disconnected';
  const isConnected = effectiveStatus === 'connected';
  const isExpired = effectiveStatus === 'expired';
  const isConnecting = effectiveStatus === 'connecting';

  const statusDotClass = isConnected
    ? 'bg-[var(--success)]'
    : isConnecting || isExpired
      ? 'bg-[var(--warning)]'
      : 'bg-[var(--ink-subtle)]';

  const statusTextKey = isConnected
    ? 'plaudConnector.status.connected'
    : isConnecting
      ? 'plaudConnector.status.connecting'
      : isExpired
        ? 'plaudConnector.status.expired'
        : 'plaudConnector.status.disconnected';

  const storageBackend = activeStatus?.storageBackend ?? 'keychain';
  const storageLabelKey =
    storageBackend === 'keychain'
      ? 'plaudConnector.storage.keychain'
      : 'plaudConnector.storage.localVault';

  const maskedAccount = isConnected
    ? maskPlaudAccount(activeStatus?.accountLabel ?? activeStatus?.clientIdHint)
    : null;

  const syncRegionMcpToggle = useCallback(async (targetRegion: PlaudRegion, enabled: boolean) => {
    const targetId = PLAUD_SERVER_IDS[targetRegion];
    const otherId = PLAUD_SERVER_IDS[targetRegion === 'ai' ? 'cn' : 'ai'];
    try {
      await toggleMcpServerEnabled(targetId, enabled, false);
      if (enabled) {
        await toggleMcpServerEnabled(otherId, false, false);
      }
    } catch {
      // Non-fatal in test/headless environments without Tauri config store.
    }
  }, []);

  const handleConnect = useCallback(async () => {
    if (busy || isConnecting) return;
    stopPolling();
    setBusy(true);
    setDisconnectedRegion(null);
    setPendingSwitchRegion(null);
    setConnectingRegion(activeRegion);
    try {
      const result = await apiPostJson<{ success: boolean; authUrl?: string; error?: string }>(
        '/api/mcp/oauth/start',
        {
          serverId: activeConfig.serverId,
          serverUrl: activeConfig.mcpUrl,
          scopes: [...PLAUD_READONLY_SCOPES],
        },
      );
      if (!result.success || !result.authUrl) {
        throw new Error(result.error || t('plaudConnector.errors.connectFailed'));
      }
      await openExternal(result.authUrl);
      toastRef.current.success(t('plaudConnector.toasts.oauthOpened'));

      pollRef.current.interval = setInterval(() => {
        void fetchRegionStatus(activeRegion).then(async (resp) => {
          if (resp?.status !== 'connected') return;
          stopPolling();
          setConnectingRegion(null);
          await syncRegionMcpToggle(activeRegion, true);
          await onConnectionChanged?.();
          toastRef.current.success(t('plaudConnector.toasts.connected'));
        });
      }, OAUTH_POLL_MS);

      pollRef.current.timeout = setTimeout(() => {
        stopPolling();
        setConnectingRegion(null);
      }, OAUTH_POLL_TIMEOUT_MS);
    } catch (error) {
      setConnectingRegion(null);
      toastRef.current.error(
        error instanceof Error ? error.message : t('plaudConnector.errors.connectFailed'),
      );
    } finally {
      setBusy(false);
    }
  }, [
    activeConfig.mcpUrl,
    activeConfig.serverId,
    activeRegion,
    busy,
    fetchRegionStatus,
    isConnecting,
    onConnectionChanged,
    stopPolling,
    syncRegionMcpToggle,
    t,
  ]);

  const disconnectRegion = useCallback(
    async (region: PlaudRegion) => {
      const serverId = PLAUD_SERVER_IDS[region];
      stopPolling();
      setConnectingRegion(null);
      setBusy(true);
      try {
        const resp = await apiFetch('/api/mcp/oauth/token', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ serverId }),
        });
        if (!resp.ok) {
          throw new Error(t('plaudConnector.errors.disconnectFailed'));
        }
        await syncRegionMcpToggle(region, false);
        setStatuses((prev) => ({
          ...prev,
          [region]: {
            success: true,
            status: 'disconnected',
            hasToken: false,
            storageBackend: prev[region]?.storageBackend ?? 'keychain',
          },
        }));
        setDisconnectedRegion(region);
        await onConnectionChanged?.();
        toastRef.current.success(t('plaudConnector.disconnectNotice'));
      } catch (error) {
        toastRef.current.error(
          error instanceof Error ? error.message : t('plaudConnector.errors.disconnectFailed'),
        );
      } finally {
        setBusy(false);
      }
    },
    [onConnectionChanged, stopPolling, syncRegionMcpToggle, t],
  );

  const handleSelectRegion = useCallback(
    (nextRegion: PlaudRegion) => {
      if (nextRegion === activeRegion) return;
      if (isConnected || isConnecting) {
        setPendingSwitchRegion(nextRegion);
        return;
      }
      setPendingSwitchRegion(null);
      setDisconnectedRegion(null);
      setSelectedRegion(nextRegion);
    },
    [activeRegion, isConnected, isConnecting],
  );

  const handleConfirmRegionSwitch = useCallback(async () => {
    if (!pendingSwitchRegion) return;
    const target = pendingSwitchRegion;
    await disconnectRegion(activeRegion);
    setPendingSwitchRegion(null);
    setSelectedRegion(target);
  }, [activeRegion, disconnectRegion, pendingSwitchRegion]);

  return (
    <div className="space-y-3" data-plaud-plugin-config>
      {/* Region selector — explicit choice, CN hidden unless preview gate is enabled */}
      <section className={CARD} aria-label={t('plaudConnector.regionLabel')}>
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-[var(--ink-muted)]">
            {t('plaudConnector.regionLabel')}
          </h3>
          <span
            data-plaud-readonly-badge
            className="rounded-full bg-[var(--paper-inset)] px-2 py-0.5 text-xs font-medium text-[var(--ink-muted)]"
          >
            {t('plaudConnector.readonlyBadge')}
          </span>
        </div>

        <div
          className="mt-2.5 flex flex-wrap gap-1.5"
          role="radiogroup"
          aria-label={t('plaudConnector.regionLabel')}
        >
          {visibleRegions.map((region) => {
            const active = activeRegion === region;
            const labelKey =
              region === 'ai' ? 'plaudConnector.regions.ai' : 'plaudConnector.regions.cn';
            return (
              <button
                key={region}
                type="button"
                role="radio"
                aria-checked={active}
                data-plaud-region={region}
                disabled={busy}
                onClick={() => handleSelectRegion(region)}
                className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                  active
                    ? 'border-[var(--accent)] bg-[var(--accent)]/10 text-[var(--accent)]'
                    : 'border-[var(--line)] text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
                }`}
              >
                {t(labelKey)}
              </button>
            );
          })}
        </div>

        {pendingSwitchRegion && (
          <div
            role="status"
            data-plaud-region-switch-notice
            className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--warning)]/30 bg-[var(--warning-bg)] px-2.5 py-2 text-xs text-[var(--ink)]"
          >
            <span>{t('plaudConnector.switchRegionRequiresReconnect')}</span>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={busy}
                onClick={() => setPendingSwitchRegion(null)}
                className="rounded-md px-2 py-1 text-xs font-medium text-[var(--ink-muted)] hover:bg-[var(--paper)]"
              >
                {t('plaudConnector.actions.cancel')}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleConfirmRegionSwitch()}
                className="rounded-md bg-[var(--button-primary-bg)] px-2 py-1 text-xs font-medium text-[var(--button-primary-text)] hover:bg-[var(--button-primary-bg-hover)]"
              >
                {t('plaudConnector.actions.disconnectAndSwitch')}
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Connection status, masked account, credential backend & Connect/Disconnect actions */}
      <section className={CARD} aria-label={t('plaudConnector.connectionLabel')}>
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span
                data-plaud-status-dot={effectiveStatus}
                className={`h-2 w-2 shrink-0 rounded-full ${statusDotClass}`}
                aria-hidden="true"
              />
              <span className="text-sm font-medium text-[var(--ink)]">
                {t(statusTextKey)}
              </span>
              <span
                data-plaud-storage-backend={storageBackend}
                className="rounded-full bg-[var(--paper-inset)] px-2 py-0.5 text-xs text-[var(--ink-muted)]"
              >
                {t(storageLabelKey)}
              </span>
            </div>

            {maskedAccount && (
              <p
                data-plaud-masked-account
                className="truncate font-mono text-xs text-[var(--ink-muted)]"
              >
                {maskedAccount}
              </p>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {isConnected || isExpired ? (
              <>
                {isExpired && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleConnect()}
                    className={PRIMARY}
                  >
                    {t('plaudConnector.actions.reconnect')}
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy}
                  data-plaud-disconnect-btn
                  onClick={() => void disconnectRegion(activeRegion)}
                  className={BUTTON}
                >
                  {t('plaudConnector.actions.disconnect')}
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={busy || isConnecting}
                aria-busy={isConnecting}
                data-plaud-connect-btn
                onClick={() => void handleConnect()}
                className={PRIMARY}
              >
                {isConnecting && <LoaderIcon className="h-3.5 w-3.5 animate-spin" />}
                {isConnecting
                  ? t('plaudConnector.status.connecting')
                  : t('plaudConnector.actions.connect')}
              </button>
            )}
          </div>
        </div>

        {/* Honest local-only disconnect notice */}
        {disconnectedRegion === activeRegion && !isConnected && (
          <div
            role="status"
            data-plaud-disconnect-notice
            className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 py-2 text-xs text-[var(--ink-muted)]"
          >
            <span>{t('plaudConnector.disconnectNotice')}</span>
            <button
              type="button"
              onClick={() => void openExternal(PLAUD_ACCOUNT_SETTINGS_URLS[activeRegion])}
              className="inline-flex shrink-0 items-center gap-1 font-medium text-[var(--accent)] hover:underline"
            >
              {t('plaudConnector.actions.openAccountSettings')}
              <ExternalIcon className="h-3 w-3" />
            </button>
          </div>
        )}

        {/* Minimal single-line PCS empty-state hint */}
        {isConnected && (
          <p
            data-plaud-pcs-hint
            className="mt-2.5 text-xs text-[var(--ink-muted)]"
          >
            {t('plaudConnector.pcsEmptyHint')}
          </p>
        )}
      </section>
    </div>
  );
}
