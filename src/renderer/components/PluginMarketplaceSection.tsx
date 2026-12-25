/**
 * PluginMarketplaceSection — built-in plugin marketplace in Settings → Plugins.
 *
 * Catalog data: `src/renderer/plugin-marketplace/` (Codex plugin layout).
 * First batch is connector-only: "install" projects the plugin's remote MCP
 * into AgenTeam's MCP config (single atomic config write: add server + make it
 * globally available), then starts the existing MCP OAuth flow. Workspaces
 * still opt in per project/agent through the normal MCP menu (deny by
 * default). Uninstall revokes the OAuth token, then removes the server through
 * the existing MCP removal cascade.
 *
 * Settings renders outside TabProvider, so all calls use the global API
 * helpers and refresh state directly after every action.
 */

import { CheckIcon, CloseIcon, LoaderIcon, PlusIcon, TrashIcon } from '@/components/icons';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { apiFetch, apiGetJson, apiPostJson } from '@/api/apiFetch';
import type { ConnectorToolBaseline, ConnectorToolKind } from '../../shared/connector-tool-policy';
import ConfirmDialog from '@/components/ConfirmDialog';
import OverlayBackdrop from '@/components/OverlayBackdrop';
import OwnOAuthAppDialog, { type OwnOAuthAppCredentials } from '@/components/OwnOAuthAppDialog';
import { useToast } from '@/components/Toast';
import { deleteCustomMcpServer, installMarketplaceMcpServer } from '@/config/services/mcpService';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { useConfig } from '@/hooks/useConfig';
import {
  BUILTIN_MARKETPLACE_PLUGINS,
  marketplaceMcpServerId,
  marketplaceText,
  toMcpServerDefinition,
  type MarketplacePlugin,
} from '@/plugin-marketplace/catalog';

export type MarketplaceConnectionState =
  | 'unavailable'
  | 'not-installed'
  | 'needs-auth'
  | 'connecting'
  | 'connected';

type ConnectionState = MarketplaceConnectionState;

const OAUTH_POLL_MS = 2000;
const OAUTH_POLL_TIMEOUT_MS = 5 * 60 * 1000;

interface OAuthStatusResponse {
  success: boolean;
  status?: string;
  /** The user's own OAuth app credentials are already stored (C4 connectors). */
  hasManualConfig?: boolean;
}

export function useMarketplaceCatalog({
  searchQuery = '',
  onCatalogChanged,
}: {
  searchQuery?: string;
  onCatalogChanged?: () => void;
} = {}) {
  const { t, i18n } = useTranslation('settings');
  const toast = useToast();
  const toastRef = useRef(toast);
  useEffect(() => { toastRef.current = toast; }, [toast]);
  const { config, refreshConfig } = useConfig();

  const installedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const server of config.mcpServers ?? []) {
      if (server.marketplacePlugin) ids.add(server.id);
    }
    return ids;
  }, [config.mcpServers]);

  // Connector tool baselines are written by the Node policy owner; Settings
  // only reads them from config and asks the sidecar to approve pending tools.
  const baselines = useMemo(() => {
    const map: Record<string, ConnectorToolBaseline | undefined> = {};
    for (const server of config.mcpServers ?? []) {
      if (server.marketplacePlugin) map[server.id] = server.toolBaseline;
    }
    return map;
  }, [config.mcpServers]);

  const [oauthConnected, setOauthConnected] = useState<Record<string, boolean>>({});
  const [connecting, setConnecting] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [detail, setDetail] = useState<MarketplacePlugin | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<MarketplacePlugin | null>(null);

  const pollRef = useRef<{ interval?: ReturnType<typeof setInterval>; timeout?: ReturnType<typeof setTimeout> }>({});
  const stopPolling = useCallback(() => {
    if (pollRef.current.interval) clearInterval(pollRef.current.interval);
    if (pollRef.current.timeout) clearTimeout(pollRef.current.timeout);
    pollRef.current = {};
  }, []);
  useEffect(() => stopPolling, [stopPolling]);

  const [ownAppSaved, setOwnAppSaved] = useState<Record<string, boolean>>({});
  const [ownAppDialog, setOwnAppDialog] = useState<MarketplacePlugin | null>(null);

  const fetchStatus = useCallback(async (serverId: string): Promise<boolean> => {
    try {
      const resp = await apiGetJson<OAuthStatusResponse>(
        `/api/mcp/oauth/status/${encodeURIComponent(serverId)}`,
      );
      if (resp.success) setOwnAppSaved(prev => (prev[serverId] === !!resp.hasManualConfig ? prev : { ...prev, [serverId]: !!resp.hasManualConfig }));
      return resp.success && resp.status === 'connected';
    } catch {
      return false;
    }
  }, []);

  // Load OAuth state for every installed connector (also after install/remove).
  const installedKey = [...installedIds].sort().join(',');
  useEffect(() => {
    let cancelled = false;
    const ids = installedKey ? installedKey.split(',') : [];
    void Promise.all(ids.map(async id => [id, await fetchStatus(id)] as const)).then(entries => {
      if (!cancelled) setOauthConnected(Object.fromEntries(entries));
    });
    return () => { cancelled = true; };
  }, [installedKey, fetchStatus]);

  const stateOf = useCallback((plugin: MarketplacePlugin): ConnectionState => {
    const id = marketplaceMcpServerId(plugin.name);
    // An installed entry stays manageable (connect / remove) even if the
    // catalog later marks it unavailable; only new installs are blocked.
    if (!installedIds.has(id)) return plugin.installation === 'NOT_AVAILABLE' ? 'unavailable' : 'not-installed';
    if (connecting === id) return 'connecting';
    return oauthConnected[id] ? 'connected' : 'needs-auth';
  }, [installedIds, connecting, oauthConnected]);

  const startOAuth = useCallback(async (plugin: MarketplacePlugin, own?: OwnOAuthAppCredentials) => {
    const serverId = marketplaceMcpServerId(plugin.name);
    stopPolling();
    setConnecting(serverId);
    try {
      const result = await apiPostJson<{ success: boolean; authUrl?: string; error?: string }>(
        '/api/mcp/oauth/start',
        { serverId, serverUrl: plugin.mcp.url, ...(own ?? {}) },
      );
      if (!result.success || !result.authUrl) {
        throw new Error(result.error || t('plugins.marketplace.errors.oauthStart'));
      }
      const { openExternal } = await import('@/utils/openExternal');
      await openExternal(result.authUrl);
      toastRef.current.success(t('plugins.marketplace.toasts.oauthOpened', { name: plugin.displayName }));
      pollRef.current.interval = setInterval(() => {
        void fetchStatus(serverId).then(ok => {
          if (!ok) return;
          stopPolling();
          setConnecting(null);
          setOauthConnected(prev => ({ ...prev, [serverId]: true }));
          toastRef.current.success(t('plugins.marketplace.toasts.connected', { name: plugin.displayName }));
        });
      }, OAUTH_POLL_MS);
      pollRef.current.timeout = setTimeout(() => {
        stopPolling();
        setConnecting(null);
      }, OAUTH_POLL_TIMEOUT_MS);
    } catch (err) {
      setConnecting(null);
      toastRef.current.error(err instanceof Error ? err.message : t('plugins.marketplace.errors.oauthStart'));
    }
  }, [fetchStatus, stopPolling, t]);

  // Connectors that need the user's own OAuth app ask for it once; afterwards
  // the Sidecar reuses the stored Client ID and keychain secret.
  const connect = useCallback((plugin: MarketplacePlugin) => {
    if (plugin.ownOAuthApp && !ownAppSaved[marketplaceMcpServerId(plugin.name)]) {
      setOwnAppDialog(plugin);
      return;
    }
    void startOAuth(plugin);
  }, [ownAppSaved, startOAuth]);

  const install = useCallback(async (plugin: MarketplacePlugin) => {
    if (plugin.installation === 'NOT_AVAILABLE') return;
    const serverId = marketplaceMcpServerId(plugin.name);
    setBusy(serverId);
    try {
      await installMarketplaceMcpServer(toMcpServerDefinition(plugin, i18n.language));
      await refreshConfig();
      onCatalogChanged?.();
      toastRef.current.success(t('plugins.marketplace.toasts.installed', { name: plugin.displayName }));
    } catch (err) {
      toastRef.current.error(err instanceof Error ? err.message : t('plugins.marketplace.errors.install'));
      return;
    } finally {
      setBusy(null);
    }
    if (plugin.authentication === 'ON_INSTALL') {
      connect(plugin);
    }
  }, [connect, i18n.language, onCatalogChanged, refreshConfig, t]);

  const uninstall = useCallback(async (plugin: MarketplacePlugin) => {
    const serverId = marketplaceMcpServerId(plugin.name);
    setConfirmRemove(null);
    setBusy(serverId);
    if (connecting === serverId) {
      stopPolling();
      setConnecting(null);
    }
    try {
      // Revoke first: if it fails we keep the server so the user can retry,
      // rather than leaving an orphaned token behind a deleted entry.
      const resp = await apiFetch('/api/mcp/oauth/token', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serverId }),
      });
      if (!resp.ok) throw new Error(t('plugins.marketplace.errors.revoke'));
      await deleteCustomMcpServer(serverId);
      await refreshConfig();
      onCatalogChanged?.();
      setOauthConnected(prev => {
        const next = { ...prev };
        delete next[serverId];
        return next;
      });
      setDetail(null);
      toastRef.current.success(t('plugins.marketplace.toasts.removed', { name: plugin.displayName }));
    } catch (err) {
      toastRef.current.error(err instanceof Error ? err.message : t('plugins.marketplace.errors.uninstall'));
    } finally {
      setBusy(null);
    }
  }, [connecting, onCatalogChanged, refreshConfig, stopPolling, t]);

  const approveTools = useCallback(async (serverId: string, names: readonly string[]) => {
    const pending = baselines[serverId]?.pending ?? {};
    const tools = names.flatMap(name => pending[name] ? [{ name, fingerprint: pending[name].fingerprint }] : []);
    if (tools.length === 0) return;
    setBusy(serverId);
    try {
      const result = await apiPostJson<{ success: boolean; approved?: string[]; error?: string }>(
        '/api/mcp/connector-tools/approve',
        { serverId, tools },
      );
      if (!result.success) throw new Error(result.error ?? 'approve failed');
      await refreshConfig();
      toastRef.current.success(t('plugins.marketplace.tools.approved', { count: result.approved?.length ?? 0 }));
    } catch {
      toastRef.current.error(t('plugins.marketplace.tools.approveFailed'));
    } finally {
      setBusy(null);
    }
  }, [baselines, refreshConfig, t]);

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const visiblePlugins = useMemo(() => {
    if (!normalizedQuery) return BUILTIN_MARKETPLACE_PLUGINS;
    return BUILTIN_MARKETPLACE_PLUGINS.filter((plugin) => {
      const text = marketplaceText(plugin, i18n.language);
      return (
        plugin.displayName.toLowerCase().includes(normalizedQuery) ||
        plugin.name.toLowerCase().includes(normalizedQuery) ||
        text.shortDescription.toLowerCase().includes(normalizedQuery)
      );
    });
  }, [i18n.language, normalizedQuery]);

  return {
    language: i18n.language,
    installedIds,
    baselines,
    connecting,
    busy,
    detail,
    setDetail,
    confirmRemove,
    setConfirmRemove,
    ownAppDialog,
    setOwnAppDialog,
    visiblePlugins,
    /** Unfiltered built-in catalog: counts must not change with search. */
    allPlugins: BUILTIN_MARKETPLACE_PLUGINS,
    stateOf,
    startOAuth,
    connect,
    install,
    uninstall,
    approveTools,
  };
}

export function MarketplaceDialogs({
  catalog,
}: {
  catalog: ReturnType<typeof useMarketplaceCatalog>;
}) {
  const { t } = useTranslation('settings');
  const {
    language,
    installedIds,
    baselines,
    connecting,
    busy,
    detail,
    setDetail,
    confirmRemove,
    setConfirmRemove,
    ownAppDialog,
    setOwnAppDialog,
    stateOf,
    startOAuth,
    connect,
    install,
    uninstall,
    approveTools,
  } = catalog;

  return (
    <>
      {detail && (
        <MarketplaceDetailDialog
          plugin={detail}
          language={language}
          state={stateOf(detail)}
          busy={busy === marketplaceMcpServerId(detail.name)}
          baseline={installedIds.has(marketplaceMcpServerId(detail.name)) ? baselines[marketplaceMcpServerId(detail.name)] : undefined}
          onApproveTools={names => void approveTools(marketplaceMcpServerId(detail.name), names)}
          onClose={() => setDetail(null)}
          onInstall={() => void install(detail)}
          onConnect={() => connect(detail)}
          onUninstall={() => setConfirmRemove(detail)}
        />
      )}

      {ownAppDialog && (
        <OwnOAuthAppDialog
          plugin={ownAppDialog}
          busy={connecting === marketplaceMcpServerId(ownAppDialog.name)}
          onClose={() => setOwnAppDialog(null)}
          onOpenLink={url => { void import('@/utils/openExternal').then(m => m.openExternal(url)); }}
          onSubmit={credentials => {
            const target = ownAppDialog;
            setOwnAppDialog(null);
            void startOAuth(target, credentials);
          }}
        />
      )}

      {confirmRemove && (
        <ConfirmDialog
          title={t('plugins.marketplace.uninstall.title', { name: confirmRemove.displayName })}
          message={t('plugins.marketplace.uninstall.message')}
          confirmText={t('plugins.marketplace.uninstall.confirm')}
          confirmVariant="danger"
          onConfirm={() => void uninstall(confirmRemove)}
          onCancel={() => setConfirmRemove(null)}
        />
      )}
    </>
  );
}

export default function PluginMarketplaceSection({
  searchQuery = '',
  compact = false,
  onCatalogChanged,
}: {
  searchQuery?: string;
  compact?: boolean;
  onCatalogChanged?: () => void;
} = {}) {
  const { t } = useTranslation('settings');
  const catalog = useMarketplaceCatalog({ searchQuery, onCatalogChanged });
  const { language, baselines, busy, visiblePlugins, stateOf, setDetail, install, connect } = catalog;

  return (
    <section className="space-y-3" aria-labelledby={compact ? undefined : 'plugin-marketplace-title'}>
      {!compact && (
        <>
          <div className="flex items-baseline justify-between gap-4">
            <h3 id="plugin-marketplace-title" className="text-base font-semibold text-[var(--ink)]">
              {t('plugins.marketplace.title')}
            </h3>
            <span className="text-xs text-[var(--ink-muted)]">
              {t('plugins.marketplace.count', { count: BUILTIN_MARKETPLACE_PLUGINS.length })}
            </span>
          </div>
          <p className="text-sm leading-relaxed text-[var(--ink-muted)]">
            {t('plugins.marketplace.description')}
          </p>
        </>
      )}
      {visiblePlugins.length === 0 ? (
        <div className="rounded-xl bg-[var(--paper-elevated)] px-4 py-8 text-center text-sm text-[var(--ink-muted)]">
          {t('plugins.hub.emptySearch')}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
          {visiblePlugins.map(plugin => (
            <MarketplaceCard
              key={plugin.name}
              plugin={plugin}
              language={language}
              state={stateOf(plugin)}
              busy={busy === marketplaceMcpServerId(plugin.name)}
              pendingTools={Object.keys(baselines[marketplaceMcpServerId(plugin.name)]?.pending ?? {}).length}
              onOpen={() => setDetail(plugin)}
              onInstall={() => void install(plugin)}
              onConnect={() => connect(plugin)}
            />
          ))}
        </div>
      )}

      <MarketplaceDialogs catalog={catalog} />
    </section>
  );
}

function PluginLogo({ plugin, size }: { plugin: MarketplacePlugin; size: 'sm' | 'lg' }) {
  // White tile keeps light-only brand marks legible in dark theme (Codex parity).
  const box = size === 'lg' ? 'h-12 w-12 rounded-xl p-2' : 'h-9 w-9 rounded-lg p-1.5';
  return (
    <span className={`flex shrink-0 items-center justify-center bg-white ring-1 ring-black/5 ${box}`}>
      <img src={plugin.logoUrl} alt="" className="h-full w-full object-contain" draggable={false} />
    </span>
  );
}

function ActionButton({
  state,
  busy,
  onInstall,
  onConnect,
}: {
  state: ConnectionState;
  busy: boolean;
  onInstall: () => void;
  onConnect: () => void;
}) {
  const { t } = useTranslation('settings');
  const base = 'flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2.5 py-1 text-xs font-medium transition-colors';
  if (busy || state === 'connecting') {
    return (
      <span className={`${base} text-[var(--ink-muted)]`}>
        <LoaderIcon className="h-3.5 w-3.5 animate-spin" />
        {state === 'connecting' ? t('plugins.marketplace.state.connecting') : t('plugins.marketplace.state.working')}
      </span>
    );
  }
  if (state === 'unavailable') {
    return (
      <span className={`${base} text-[var(--ink-muted)]`}>
        {t('plugins.marketplace.state.unavailable')}
      </span>
    );
  }
  if (state === 'connected') {
    return (
      <span className={`${base} text-[var(--success,#16a34a)]`}>
        <CheckIcon className="h-3.5 w-3.5" />
        {t('plugins.marketplace.state.connected')}
      </span>
    );
  }
  const onClick = state === 'not-installed' ? onInstall : onConnect;
  return (
    <button
      type="button"
      onClick={e => { e.stopPropagation(); onClick(); }}
      className={`${base} ${state === 'not-installed'
        ? 'bg-[var(--button-primary-bg)] text-[var(--button-primary-text)] hover:bg-[var(--button-primary-bg-hover)]'
        : 'bg-[var(--paper-inset)] text-[var(--ink)] hover:bg-[var(--line)]'}`}
    >
      {state === 'not-installed' && <PlusIcon className="h-3.5 w-3.5" />}
      {state === 'not-installed' ? t('plugins.marketplace.actions.install') : t('plugins.marketplace.actions.connect')}
    </button>
  );
}

function MarketplaceCard({
  plugin,
  language,
  state,
  busy,
  pendingTools,
  onOpen,
  onInstall,
  onConnect,
}: {
  plugin: MarketplacePlugin;
  language: string;
  state: ConnectionState;
  busy: boolean;
  pendingTools: number;
  onOpen: () => void;
  onInstall: () => void;
  onConnect: () => void;
}) {
  const { t } = useTranslation('settings');
  const text = marketplaceText(plugin, language);
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); } }}
      className="group flex cursor-pointer items-center gap-3 rounded-xl bg-[var(--paper-elevated)] px-3.5 py-3 transition-shadow hover:shadow-sm"
      data-testid={`marketplace-card-${plugin.name}`}
    >
      <PluginLogo plugin={plugin} size="sm" />
      <div className="min-w-0 flex-1">
        <h4 className="truncate text-sm font-semibold text-[var(--ink)]">{plugin.displayName}</h4>
        {pendingTools > 0 ? (
          <p className="truncate text-sm text-[var(--warning)]">
            {t('plugins.marketplace.state.pendingTools', { count: pendingTools })}
          </p>
        ) : (
          <p className="truncate text-sm text-[var(--ink-muted)]">{text.shortDescription}</p>
        )}
      </div>
      <ActionButton state={state} busy={busy} onInstall={onInstall} onConnect={onConnect} />
    </div>
  );
}

function MarketplaceDetailDialog({
  plugin,
  language,
  state,
  busy,
  baseline,
  onApproveTools,
  onClose,
  onInstall,
  onConnect,
  onUninstall,
}: {
  plugin: MarketplacePlugin;
  language: string;
  state: ConnectionState;
  busy: boolean;
  baseline: ConnectorToolBaseline | undefined;
  onApproveTools: (names: readonly string[]) => void;
  onClose: () => void;
  onInstall: () => void;
  onConnect: () => void;
  onUninstall: () => void;
}) {
  const { t } = useTranslation('settings');
  useCloseLayer(() => { onClose(); return true; }, 300);
  const text = marketplaceText(plugin, language);
  const links = [
    { label: t('plugins.marketplace.detail.website'), url: plugin.websiteUrl },
    { label: t('plugins.marketplace.detail.docs'), url: plugin.docsUrl },
    { label: t('plugins.marketplace.detail.privacy'), url: plugin.privacyPolicyUrl },
    { label: t('plugins.marketplace.detail.terms'), url: plugin.termsOfServiceUrl },
  ].filter((l): l is { label: string; url: string } => !!l.url);

  const openLink = async (url: string) => {
    const { openExternal } = await import('@/utils/openExternal');
    await openExternal(url);
  };

  return createPortal(
    <OverlayBackdrop onClose={onClose} className="z-[300] px-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={plugin.displayName}
        className="max-h-[calc(100vh-64px)] w-[520px] max-w-[calc(100vw-32px)] overflow-y-auto rounded-2xl bg-[var(--paper)] p-6 shadow-xl"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-start gap-4">
          <PluginLogo plugin={plugin} size="lg" />
          <div className="min-w-0 flex-1">
            <h2 className="text-lg font-semibold text-[var(--ink)]">{plugin.displayName}</h2>
            <p className="text-sm text-[var(--ink-muted)]">
              {plugin.developerName} · {t(`plugins.marketplace.categories.${plugin.category}`, { defaultValue: plugin.category })}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('plugins.marketplace.detail.close')}
            className="rounded-lg p-1 text-[var(--ink-muted)] hover:bg-[var(--paper-inset)]"
          >
            <CloseIcon className="h-4 w-4" />
          </button>
        </div>

        <p className="mt-4 text-sm leading-relaxed text-[var(--ink-secondary)]">{text.longDescription}</p>

        {text.defaultPrompt.length > 0 && (
          <div className="mt-4">
            <p className="text-xs font-medium text-[var(--ink-muted)]">{t('plugins.marketplace.detail.tryAsking')}</p>
            <ul className="mt-1 space-y-1">
              {text.defaultPrompt.map(prompt => (
                <li key={prompt} className="rounded-lg bg-[var(--paper-elevated)] px-3 py-2 text-sm text-[var(--ink)]">
                  {prompt}
                </li>
              ))}
            </ul>
          </div>
        )}

        <dl className="mt-4 space-y-1 text-sm">
          <div className="flex gap-2">
            <dt className="w-20 shrink-0 text-[var(--ink-muted)]">{t('plugins.marketplace.detail.server')}</dt>
            <dd className="min-w-0 break-all font-mono text-xs leading-5 text-[var(--ink-secondary)]">{plugin.mcp.url}</dd>
          </div>
          <div className="flex gap-2">
            <dt className="w-20 shrink-0 text-[var(--ink-muted)]">{t('plugins.marketplace.detail.auth')}</dt>
            <dd className="text-[var(--ink-secondary)]">{t('plugins.marketplace.detail.oauth')}</dd>
          </div>
        </dl>

        {links.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1">
            {links.map(link => (
              <button
                key={link.url}
                type="button"
                onClick={() => void openLink(link.url)}
                className="text-sm text-[var(--accent)] hover:underline"
              >
                {link.label}
              </button>
            ))}
          </div>
        )}

        {state !== 'not-installed' && state !== 'unavailable' && (
          <ConnectorToolsPanel baseline={baseline} busy={busy} onApprove={onApproveTools} />
        )}

        <p className="mt-4 text-xs leading-relaxed text-[var(--ink-muted)]">
          {state === 'unavailable'
            ? t('plugins.marketplace.detail.unavailableHint')
            : state === 'not-installed'
              ? t('plugins.marketplace.detail.installHint')
              : t('plugins.marketplace.detail.enableHint')}
        </p>

        <div className="mt-5 flex items-center justify-between gap-3">
          {state !== 'not-installed' && state !== 'unavailable' ? (
            <button
              type="button"
              onClick={onUninstall}
              disabled={busy}
              className="flex items-center gap-1 rounded-lg px-3 py-1.5 text-sm text-[var(--error,#dc2626)] hover:bg-[var(--paper-inset)] disabled:opacity-50"
            >
              <TrashIcon className="h-4 w-4" />
              {t('plugins.marketplace.actions.uninstall')}
            </button>
          ) : <span />}
          <ActionButton state={state} busy={busy} onInstall={onInstall} onConnect={onConnect} />
        </div>
      </div>
    </OverlayBackdrop>
  ,
    document.body,
  );
}

const KIND_ORDER: readonly ConnectorToolKind[] = ['destructive', 'write', 'read'];
const KIND_CHIP: Record<ConnectorToolKind, string> = {
  read: 'bg-[var(--paper-inset)] text-[var(--ink-muted)]',
  write: 'bg-[var(--paper-inset)] text-[var(--ink-secondary)]',
  destructive: 'bg-[var(--error-bg)] text-[var(--error)]',
};

function ToolKindChip({ kind }: { kind: ConnectorToolKind }) {
  const { t } = useTranslation('settings');
  return (
    <span className={`shrink-0 rounded px-1.5 py-0.5 text-xs ${KIND_CHIP[kind]}`}>
      {t(`plugins.marketplace.tools.kind.${kind}`)}
    </span>
  );
}

function ConnectorToolsPanel({
  baseline,
  busy,
  onApprove,
}: {
  baseline: ConnectorToolBaseline | undefined;
  busy: boolean;
  onApprove: (names: readonly string[]) => void;
}) {
  const { t } = useTranslation('settings');
  const pending = Object.entries(baseline?.pending ?? {});
  const approved = Object.entries(baseline?.tools ?? {})
    .sort(([a, x], [b, y]) => KIND_ORDER.indexOf(x.kind) - KIND_ORDER.indexOf(y.kind) || a.localeCompare(b));
  const count = (kind: ConnectorToolKind) => approved.filter(([, entry]) => entry.kind === kind).length;

  return (
    <div className="mt-4 space-y-2" data-testid="connector-tools">
      <p className="text-xs font-medium text-[var(--ink-muted)]">{t('plugins.marketplace.tools.title')}</p>
      {pending.length > 0 && (
        <div className="space-y-2 rounded-xl border border-[var(--warning)] px-3 py-2.5">
          <div className="flex items-center justify-between gap-3">
            <p className="text-sm font-medium text-[var(--ink)]">
              {t('plugins.marketplace.tools.pendingTitle', { count: pending.length })}
            </p>
            {pending.length > 1 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => onApprove(pending.map(([name]) => name))}
                className="rounded-lg px-2 py-1 text-xs text-[var(--accent)] hover:bg-[var(--paper-inset)] disabled:opacity-50"
              >
                {t('plugins.marketplace.tools.approveAll')}
              </button>
            )}
          </div>
          <p className="text-xs leading-relaxed text-[var(--ink-muted)]">{t('plugins.marketplace.tools.pendingHint')}</p>
          <ul className="space-y-1.5">
            {pending.map(([name, entry]) => (
              <li key={name} className="flex items-start gap-2">
                <ToolKindChip kind={entry.kind} />
                <div className="min-w-0 flex-1">
                  <p className="break-all font-mono text-xs leading-5 text-[var(--ink)]">
                    {name}
                    <span className="ml-1.5 font-sans text-[var(--ink-muted)]">
                      {t(`plugins.marketplace.tools.reason.${entry.reason}`)}
                    </span>
                  </p>
                  {entry.description && (
                    <p className="line-clamp-2 text-xs text-[var(--ink-muted)]">{entry.description}</p>
                  )}
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onApprove([name])}
                  className="shrink-0 rounded-lg bg-[var(--paper-inset)] px-2 py-1 text-xs text-[var(--ink)] hover:bg-[var(--line)] disabled:opacity-50"
                >
                  {t('plugins.marketplace.tools.approve')}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {approved.length === 0 ? (
        <p className="text-xs text-[var(--ink-muted)]">{t('plugins.marketplace.tools.notListed')}</p>
      ) : (
        <details className="text-sm">
          <summary className="cursor-pointer text-[var(--ink-secondary)]">
            {t('plugins.marketplace.tools.summary', { read: count('read'), write: count('write'), destructive: count('destructive') })}
          </summary>
          <ul className="mt-2 space-y-1">
            {approved.map(([name, entry]) => (
              <li key={name} className="flex items-center gap-2">
                <ToolKindChip kind={entry.kind} />
                <span className="truncate font-mono text-xs text-[var(--ink-secondary)]" title={entry.description}>{name}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
      <p className="text-xs leading-relaxed text-[var(--ink-muted)]">{t('plugins.marketplace.tools.policy')}</p>
    </div>
  );
}
