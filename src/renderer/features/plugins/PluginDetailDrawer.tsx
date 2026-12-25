import { useCallback, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import {
  ChevronDownIcon,
  CloseIcon,
  FolderOpenIcon,
  LoaderIcon,
  LockIcon,
  SlidersIcon,
  TrashIcon,
} from '@/components/icons';
import ConfirmDialog from '@/components/ConfirmDialog';
import OverlayBackdrop from '@/components/OverlayBackdrop';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { Z_CLASS, Z_LAYER } from '@/utils/zLayers';
import {
  AGENTEAM_SYSTEM_PLUGIN_ID,
  OFFICIAL_BROWSER_PLUGIN_ID,
  OFFICIAL_INDUSTRY_BRIEF_PLUGIN_ID,
  OFFICIAL_MAIL_PLUGIN_ID,
  OFFICIAL_PLAUD_PLUGIN_ID,
  resolvePluginOverrideState,
  type AgentPluginOverrides,
  type UnifiedPluginFeature,
  type UnifiedPluginView,
} from '../../../shared/unifiedPlugin';
import {
  browserResourceProgress,
  extractBrowserResourceErrorCode,
  hasUserEditableMcpSettings,
  isBrowserResourceBusy,
  isBrowserResourceReady,
  type BrowserResourceStatus,
} from '../../../shared/browserTools';
import type { McpServerDefinition } from '@/config/types';
import { IndustryBriefSourcesSection } from './IndustryBriefSourcesSection';
import { IndustryBriefTopicsSection } from './IndustryBriefTopicsSection';
import { isLiteraturePluginId } from '../../../shared/literatureConfig';
import { LiteraturePluginConfigSection } from './LiteraturePluginConfigSection';
import { MailPluginConfigSection } from './MailPluginConfigSection';
import { PlaudConnectorSection } from './PlaudConnectorSection';
import {
  FeatureIcon,
  PLUGIN_STATUS_DOT_CLASS,
  PLUGIN_STATUS_PILL_CLASS,
  PluginAvatar,
  PluginSwitch,
} from './pluginVisuals';

export interface WorkspaceScopeOption {
  id: string;
  agentId: string;
  name: string;
  pluginOverrides?: AgentPluginOverrides;
}

export interface PluginDetailDrawerProps {
  plugin: UnifiedPluginView;
  workspaces: WorkspaceScopeOption[];
  mcpServers: McpServerDefinition[];
  browserResourceStatus?: BrowserResourceStatus | null;
  /** The install click already happened; show progress before Rust reports. */
  browserResourceInstalling?: boolean;
  busy?: boolean;
  onClose: () => void;
  onToggleGlobal: (plugin: UnifiedPluginView, enabled: boolean) => void | Promise<void>;
  onToggleDisableModelInvocation?: (
    plugin: UnifiedPluginView,
    disableModelInvocation: boolean,
  ) => void | Promise<void>;
  onToggleFeature: (feature: UnifiedPluginFeature, enabled: boolean) => void | Promise<void>;
  onConfigureFeature: (feature: UnifiedPluginFeature) => void;
  onSetWorkspaceOverride: (
    pluginId: string,
    agentId: string,
    mode: 'inherit' | 'enabled' | 'disabled',
  ) => void | Promise<void>;
  onInstallBrowserResource?: () => void;
  onMailAccountsChanged?: () => void | Promise<void>;
  onEditMcp?: (server: McpServerDefinition) => void;
  onUninstall?: (plugin: UnifiedPluginView) => void | Promise<void>;
}

export function PluginDetailDrawer({
  plugin,
  workspaces,
  mcpServers,
  browserResourceStatus,
  browserResourceInstalling = false,
  busy = false,
  onClose,
  onToggleGlobal,
  onToggleDisableModelInvocation,
  onToggleFeature,
  onConfigureFeature,
  onSetWorkspaceOverride,
  onInstallBrowserResource,
  onMailAccountsChanged,
  onEditMcp,
  onUninstall,
}: PluginDetailDrawerProps) {
  const { t } = useTranslation('settings');
  const [confirmUninstall, setConfirmUninstall] = useState(false);
  const [workspaceBusyId, setWorkspaceBusyId] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  // Sits on the drawer rung of the ladder (utils/zLayers.ts): dialogs opened
  // from here are portaled to <body> above it, so a single Cmd+W / Escape
  // press dismisses the dialog without also closing the drawer.
  useCloseLayer(() => {
    if (confirmUninstall) return false;
    onClose();
    return true;
  }, Z_LAYER.pluginDrawer);

  const isSystemCore = plugin.id === AGENTEAM_SYSTEM_PLUGIN_ID;
  const isBrowser = plugin.id === OFFICIAL_BROWSER_PLUGIN_ID;
  const isMail = plugin.id === OFFICIAL_MAIL_PLUGIN_ID;
  const isPlaud = plugin.id === OFFICIAL_PLAUD_PLUGIN_ID;
  const isIndustryBrief = plugin.id === OFFICIAL_INDUSTRY_BRIEF_PLUGIN_ID;
  const isLiterature = isLiteraturePluginId(plugin.id);

  const coreFeatures = useMemo(
    () => (plugin.features ?? []).filter((f) => f.locked),
    [plugin.features],
  );
  const optionalFeatures = useMemo(
    () => (plugin.features ?? []).filter((f) => !f.locked),
    [plugin.features],
  );

  const linkedMcpServer = useMemo(() => {
    if (plugin.id.startsWith('mcp:')) {
      const id = plugin.id.slice('mcp:'.length);
      return mcpServers.find((server) => server.id === id) ?? null;
    }
    for (const mcpId of plugin.capabilities.mcpServers) {
      const matched = mcpServers.find((server) => server.id === mcpId);
      if (matched) return matched;
    }
    return null;
  }, [mcpServers, plugin.capabilities.mcpServers, plugin.id]);

  const canUninstall =
    !isSystemCore &&
    plugin.origin !== 'official' &&
    Boolean(onUninstall);

  const hasCapabilities =
    plugin.capabilities.skills.length > 0 ||
    plugin.capabilities.commands.length > 0 ||
    plugin.capabilities.mcpServers.length > 0 ||
    plugin.capabilities.cliTools.length > 0 ||
    plugin.capabilities.hooks.length > 0;

  const openInstallPath = useCallback(async () => {
    const installPath = plugin.developerMeta?.installPath;
    if (!installPath) return;
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('cmd_open_path_external', {
        fullPath: installPath,
        workspace: null,
      });
    } catch (err) {
      console.warn('[PluginDetailDrawer] open folder failed:', err);
    }
  }, [plugin.developerMeta?.installPath]);

  const handleOverrideChange = useCallback(
    async (agentId: string, mode: 'inherit' | 'enabled' | 'disabled') => {
      setWorkspaceBusyId(agentId);
      try {
        await onSetWorkspaceOverride(plugin.id, agentId, mode);
      } finally {
        setWorkspaceBusyId(null);
      }
    },
    [onSetWorkspaceOverride, plugin.id],
  );

  const statusLabelKey =
    plugin.status === 'ready'
      ? 'plugins.hub.status.ready'
      : plugin.status === 'needs_config'
        ? 'plugins.hub.status.needsConfig'
        : plugin.status === 'error'
          ? 'plugins.hub.status.error'
          : 'plugins.hub.status.disabled';

  // Every busy state (checking/downloading/verifying/installing/updating)
  // must look busy. Only honouring `installing` left the whole Chromium
  // download looking like an untouched "not installed" row.
  const browserDownloading =
    browserResourceInstalling || isBrowserResourceBusy(browserResourceStatus);
  const browserReady = isBrowserResourceReady(browserResourceStatus);
  const browserFailed =
    !browserReady &&
    !browserDownloading &&
    (browserResourceStatus?.state === 'install_failed' ||
      browserResourceStatus?.state === 'update_failed');
  const browserProgress = browserResourceProgress(browserResourceStatus);
  // The busy phase is what the user is actually waiting on; the click itself
  // has no state yet, so it falls back to the generic download label.
  const browserBusyState = isBrowserResourceBusy(browserResourceStatus)
    ? browserResourceStatus?.state
    : null;
  const browserErrorCode = browserFailed
    ? extractBrowserResourceErrorCode(null, browserResourceStatus?.errorCode)
    : null;
  const browserErrorMessage = browserFailed
    ? t(
        browserErrorCode
          ? `toolbox.browserResource.errors.${browserErrorCode}`
          : 'toolbox.browserResource.errors.default',
      )
    : null;
  const browserStatusLabel = browserReady
    ? t('plugins.hub.browser.ready')
    : browserDownloading
      ? browserBusyState
        ? t(`toolbox.browserResource.states.${browserBusyState}`)
        : t('plugins.hub.browser.downloading')
      : browserFailed && browserResourceStatus
        ? t(`toolbox.browserResource.states.${browserResourceStatus.state}`)
        : t('plugins.hub.browser.notInstalled');
  const browserActionLabel = browserFailed
    ? browserResourceStatus?.installAuthorized
      ? t('toolbox.browserResource.retryUpdate')
      : t('toolbox.browserResource.retry')
    : t('plugins.hub.browser.install');

  return createPortal(
    <>
      <OverlayBackdrop
        onClose={onClose}
        className={`${Z_CLASS.pluginDrawer} !items-stretch !justify-end !p-0`}
      >
        <aside
          role="dialog"
          aria-modal="true"
          aria-label={plugin.name}
          data-plugin-detail-drawer={plugin.id}
          onClick={(e) => e.stopPropagation()}
          className={`flex h-full ${isLiterature ? 'w-[560px]' : isMail ? 'w-[460px]' : 'w-[420px]'} max-w-[calc(100vw-32px)] flex-col border-l border-[var(--line)] bg-[var(--paper)] shadow-2xl`}
        >
          {/* Header — minimal: 48px avatar, name + version, status capsule, switch */}
          <div className="flex items-center gap-3 border-b border-[var(--line)] px-5 py-4">
            <PluginAvatar plugin={plugin} size="lg" />
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <h2 className="truncate text-lg font-semibold text-[var(--ink)]">
                {plugin.name}
              </h2>
              {plugin.version && (
                <span className="shrink-0 rounded-full bg-[var(--paper-inset)] px-2 py-0.5 text-xs font-medium text-[var(--ink-muted)]">
                  v{plugin.version}
                </span>
              )}
              {plugin.disableModelInvocation && (
                <span
                  data-plugin-manual-only-badge
                  className="shrink-0 rounded-full bg-[var(--paper-inset)] px-2 py-0.5 text-xs font-medium text-[var(--ink-muted)]"
                >
                  {t('plugins.hub.drawer.manualOnlyBadge')}
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <span
                data-plugin-status-pill={plugin.status}
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ${PLUGIN_STATUS_PILL_CLASS[plugin.status]}`}
              >
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${PLUGIN_STATUS_DOT_CLASS[plugin.status]}`}
                  aria-hidden="true"
                />
                {t(statusLabelKey)}
              </span>
              {!isSystemCore && (
                <PluginSwitch
                  checked={plugin.enabled && plugin.status !== 'needs_config'}
                  disabled={busy || plugin.status === 'needs_config'}
                  ariaLabel={t('plugins.hub.togglePluginAria', { name: plugin.name })}
                  onChange={(next) => void onToggleGlobal(plugin, next)}
                />
              )}
              <button
                type="button"
                onClick={onClose}
                aria-label={t('plugins.hub.drawer.close')}
                className="rounded-lg p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
              >
                <CloseIcon className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Body */}
          <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
            {/* Plugins with a dedicated configuration panel keep the header minimal:
                the long Hub SKILL.md description is not repeated above the panel. */}
            {plugin.description && !isLiterature && !isPlaud && (
              <p className="text-sm leading-relaxed text-[var(--ink-secondary)]">
                {plugin.description}
              </p>
            )}

            {/* AgenTeam System Plugin — optional enhancement modules + readonly core */}
            {plugin.id === AGENTEAM_SYSTEM_PLUGIN_ID && (
              <>
                {optionalFeatures.length > 0 && (
                  <section className="space-y-2">
                    <h3 className="text-xs font-semibold text-[var(--ink-muted)]">
                      {t('plugins.hub.drawer.optionalModules')}
                    </h3>
                    <div className="space-y-2">
                      {optionalFeatures.map((feature) => (
                        <div
                          key={feature.id}
                          id={feature.officialToolId ? `official-tool-${feature.officialToolId}` : undefined}
                          data-plugin-drawer-feature={feature.id}
                          className="flex items-center gap-3 rounded-xl bg-[var(--paper-elevated)] px-3.5 py-2.5"
                        >
                          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--paper-inset)] text-[var(--ink-secondary)]">
                            <FeatureIcon featureId={feature.id} className="h-4 w-4" />
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-sm font-medium text-[var(--ink)]">
                                {feature.name}
                              </span>
                              <span
                                className={`h-1.5 w-1.5 shrink-0 rounded-full ${PLUGIN_STATUS_DOT_CLASS[feature.status]}`}
                                aria-hidden="true"
                              />
                            </div>
                            <p className="truncate text-xs text-[var(--ink-muted)]">
                              {feature.description}
                            </p>
                          </div>
                          {feature.configKind && (
                            <button
                              type="button"
                              onClick={() => onConfigureFeature(feature)}
                              className="shrink-0 rounded-lg px-2 py-1 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
                            >
                              {t('plugins.hub.configure')}
                            </button>
                          )}
                          <PluginSwitch
                            checked={feature.enabled}
                            disabled={busy}
                            ariaLabel={feature.name}
                            onChange={(next) => void onToggleFeature(feature, next)}
                          />
                        </div>
                      ))}
                    </div>
                  </section>
                )}

                {coreFeatures.length > 0 && (
                  <details className="rounded-xl bg-[var(--paper-elevated)] px-3.5 py-2.5">
                    <summary className="flex cursor-pointer list-none items-center justify-between text-xs font-semibold text-[var(--ink-muted)]">
                      <span className="inline-flex items-center gap-1.5">
                        <LockIcon className="h-3.5 w-3.5" />
                        {t('plugins.hub.drawer.coreBase', { count: coreFeatures.length })}
                      </span>
                      <ChevronDownIcon className="h-3.5 w-3.5" />
                    </summary>
                    <ul className="mt-2.5 space-y-2 border-t border-[var(--line-subtle)] pt-2.5">
                      {coreFeatures.map((feature) => (
                        <li key={feature.id} className="flex items-center justify-between gap-2 text-xs">
                          <span className="font-medium text-[var(--ink)]">{feature.name}</span>
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--success)]" aria-hidden="true" />
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </>
            )}

            {/* Browser resource / settings bridge */}
            {isBrowser && (
              <section className="space-y-2">
                <h3 className="text-xs font-semibold text-[var(--ink-muted)]">
                  {t('plugins.hub.drawer.configSection')}
                </h3>
                <div className="rounded-xl bg-[var(--paper-elevated)] px-3.5 py-3">
                  <div className="flex items-center justify-between gap-3">
                    <div
                      className="flex min-w-0 items-center gap-2 text-sm text-[var(--ink)]"
                      role="status"
                      aria-live="polite"
                    >
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          browserReady
                            ? 'bg-[var(--success)]'
                            : browserDownloading
                              ? 'bg-[var(--status-running)]'
                              : browserFailed
                                ? 'bg-[var(--error)]'
                                : 'bg-[var(--warning)]'
                        }`}
                        aria-hidden="true"
                      />
                      <span className="truncate">{browserStatusLabel}</span>
                      {browserDownloading && (
                        <span className="shrink-0 font-mono text-xs text-[var(--ink-muted)]">
                          {browserProgress}%
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {!browserReady && onInstallBrowserResource && (
                        <button
                          type="button"
                          disabled={browserDownloading}
                          aria-busy={browserDownloading}
                          aria-label={browserDownloading ? t('plugins.hub.browser.downloading') : undefined}
                          onClick={onInstallBrowserResource}
                          className="inline-flex items-center gap-1 rounded-lg bg-[var(--button-primary-bg)] px-2.5 py-1 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50"
                        >
                          {browserDownloading ? (
                            <LoaderIcon className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            browserActionLabel
                          )}
                        </button>
                      )}
                      {linkedMcpServer &&
                        onEditMcp &&
                        hasUserEditableMcpSettings(linkedMcpServer.id) && (
                          <button
                            type="button"
                            onClick={() => onEditMcp(linkedMcpServer)}
                            className="inline-flex items-center gap-1 rounded-lg bg-[var(--paper-inset)] px-2.5 py-1 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--line)]"
                          >
                            <SlidersIcon className="h-3.5 w-3.5" />
                            {t('plugins.hub.configure')}
                          </button>
                        )}
                    </div>
                  </div>
                  {browserFailed && browserErrorMessage && (
                    <p
                      className="mt-1.5 text-xs leading-relaxed text-[var(--error)]"
                      role="alert"
                    >
                      {browserErrorMessage}
                    </p>
                  )}
                  {browserDownloading && (
                    <div
                      className="mt-2 h-1.5 overflow-hidden rounded-full bg-[var(--paper-inset)]"
                      role="progressbar"
                      aria-label={t('plugins.hub.browser.downloading')}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={browserProgress}
                    >
                      <div
                        className="h-full rounded-full bg-[var(--accent)] transition-[width] duration-300"
                        style={{ width: `${Math.max(2, browserProgress)}%` }}
                      />
                    </div>
                  )}
                </div>
              </section>
            )}

            {/* Official Mail Connector — inline account configuration */}
            {isMail && (
              <MailPluginConfigSection onAccountsChanged={onMailAccountsChanged} />
            )}

            {/* Plaud recording connector — Rust-owned sync into Records */}
            {isPlaud && <PlaudConnectorSection />}

            {isIndustryBrief && <IndustryBriefTopicsSection />}
            {isIndustryBrief && <IndustryBriefSourcesSection />}
            {/* Official Literature Plugin — inline discipline & channel configuration */}
            {isLiterature && <LiteraturePluginConfigSection />}

            {/* Linked MCP / OAuth / Env config bridge */}
            {!isBrowser &&
              !isMail &&
              !isPlaud &&
              !isLiterature &&
              linkedMcpServer &&
              onEditMcp &&
              hasUserEditableMcpSettings(linkedMcpServer.id) && (
              <section className="space-y-2">
                <h3 className="text-xs font-semibold text-[var(--ink-muted)]">
                  {t('plugins.hub.drawer.configSection')}
                </h3>
                <div className="flex items-center justify-between gap-3 rounded-xl bg-[var(--paper-elevated)] px-3.5 py-3">
                  <span className="truncate text-sm text-[var(--ink)]">
                    {linkedMcpServer.name}
                  </span>
                  <button
                    type="button"
                    onClick={() => onEditMcp(linkedMcpServer)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--paper-inset)] px-2.5 py-1 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--line)]"
                  >
                    <SlidersIcon className="h-3.5 w-3.5" />
                    {t('plugins.hub.configure')}
                  </button>
                </div>
              </section>
            )}

            {/* Project scope overrides (`AgentConfig.pluginOverrides`) */}
            {!isSystemCore && workspaces.length > 0 && (
              <section className="space-y-2" data-plugin-scope-section>
                <h3 className="text-xs font-semibold text-[var(--ink-muted)]">
                  {t('plugins.hub.drawer.projectScope')}
                </h3>
                <div className="space-y-1.5">
                  {workspaces.map((ws) => {
                    const currentState = resolvePluginOverrideState(plugin.id, ws.pluginOverrides);
                    const mode: 'inherit' | 'enabled' | 'disabled' = currentState ?? 'inherit';
                    const isUpdating = workspaceBusyId === ws.agentId;
                    return (
                      <div
                        key={ws.agentId}
                        data-scope-workspace={ws.agentId}
                        className="flex items-center justify-between gap-2 rounded-xl bg-[var(--paper-elevated)] px-3 py-2"
                      >
                        <span className="min-w-0 flex-1 truncate text-sm text-[var(--ink)]">
                          {ws.name}
                        </span>
                        <div className="flex shrink-0 items-center rounded-lg bg-[var(--paper-inset)] p-0.5 text-xs">
                          {(
                            [
                              ['inherit', 'plugins.hub.scope.inherit'],
                              ['enabled', 'plugins.hub.scope.enabled'],
                              ['disabled', 'plugins.hub.scope.disabled'],
                            ] as const
                          ).map(([option, labelKey]) => {
                            const active = mode === option;
                            return (
                              <button
                                key={option}
                                type="button"
                                disabled={isUpdating}
                                aria-pressed={active}
                                onClick={() => void handleOverrideChange(ws.agentId, option)}
                                className={`rounded-md px-2 py-0.5 font-medium transition-colors ${
                                  active
                                    ? 'bg-[var(--paper-elevated)] text-[var(--ink)] shadow-sm'
                                    : 'text-[var(--ink-muted)] hover:text-[var(--ink)]'
                                }`}
                              >
                                {t(labelKey)}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Manual-only invocation toggle for globally installed single-skill plugins */}
            {plugin.developerMeta?.wrapperKind === 'single-skill' &&
              plugin.origin !== 'project-local' &&
              onToggleDisableModelInvocation && (
                <div
                  data-skill-manual-only-row
                  className="flex items-center justify-between gap-3 rounded-xl bg-[var(--paper-elevated)] px-3.5 py-2.5"
                >
                  <span className="text-sm font-medium text-[var(--ink)]">
                    {t('plugins.hub.drawer.manualOnly')}
                  </span>
                  <PluginSwitch
                    checked={Boolean(plugin.disableModelInvocation)}
                    disabled={busy}
                    ariaLabel={t('plugins.hub.drawer.manualOnlyAria', { name: plugin.name })}
                    onChange={(next) => void onToggleDisableModelInvocation(plugin, next)}
                  />
                </div>
              )}

            {/* Advanced component inventory (collapsed by default) */}
            {(hasCapabilities || plugin.developerMeta?.installPath) && (
              <div
                className="rounded-xl bg-[var(--paper-elevated)] px-3.5 py-2.5"
                data-plugin-advanced-section
              >
                <button
                  type="button"
                  aria-expanded={advancedOpen}
                  onClick={() => setAdvancedOpen((open) => !open)}
                  className="flex w-full items-center justify-between text-xs font-semibold text-[var(--ink-muted)] transition-colors hover:text-[var(--ink)]"
                >
                  <span>{t('plugins.hub.drawer.advancedComponents')}</span>
                  <ChevronDownIcon
                    className={`h-3.5 w-3.5 transition-transform ${advancedOpen ? 'rotate-180' : ''}`}
                  />
                </button>
                {advancedOpen && (
                <div className="mt-2.5 space-y-2 border-t border-[var(--line-subtle)] pt-2.5 text-xs">
                  {plugin.capabilities.skills.length > 0 && (
                    <div>
                      <span className="text-[var(--ink-muted)]">Skills: </span>
                      <span className="font-mono text-[var(--ink)]">
                        {plugin.capabilities.skills.join(', ')}
                      </span>
                    </div>
                  )}
                  {plugin.capabilities.commands.length > 0 && (
                    <div>
                      <span className="text-[var(--ink-muted)]">Commands: </span>
                      <span className="font-mono text-[var(--ink)]">
                        {plugin.capabilities.commands.join(', ')}
                      </span>
                    </div>
                  )}
                  {plugin.capabilities.mcpServers.length > 0 && (
                    <div>
                      <span className="text-[var(--ink-muted)]">MCP: </span>
                      <span className="font-mono text-[var(--ink)]">
                        {plugin.capabilities.mcpServers.join(', ')}
                      </span>
                    </div>
                  )}
                  {plugin.capabilities.cliTools.length > 0 && (
                    <div>
                      <span className="text-[var(--ink-muted)]">CLI: </span>
                      <span className="font-mono text-[var(--ink)]">
                        {plugin.capabilities.cliTools.join(', ')}
                      </span>
                    </div>
                  )}
                  {plugin.developerMeta?.installPath && (
                    <div className="flex items-center justify-between gap-2 pt-1">
                      <span className="min-w-0 truncate font-mono text-[var(--ink-muted)]">
                        {plugin.developerMeta.installPath}
                      </span>
                      <button
                        type="button"
                        onClick={() => void openInstallPath()}
                        className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-xs text-[var(--ink-muted)] hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
                      >
                        <FolderOpenIcon className="h-3.5 w-3.5" />
                        {t('plugins.hub.drawer.openFolder')}
                      </button>
                    </div>
                  )}
                </div>
                )}
              </div>
            )}
          </div>

          {/* Footer — Uninstall (non-system only) */}
          {canUninstall && (
            <div className="flex items-center justify-end border-t border-[var(--line)] px-5 py-3">
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmUninstall(true)}
                className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium text-[var(--error)] transition-colors hover:bg-[var(--error-bg)] disabled:opacity-50"
              >
                <TrashIcon className="h-4 w-4" />
                {t('plugins.hub.drawer.uninstall')}
              </button>
            </div>
          )}
        </aside>
      </OverlayBackdrop>

      {confirmUninstall && onUninstall && (
        <ConfirmDialog
          title={t('plugins.uninstall.title', { name: plugin.name })}
          message={t('plugins.hub.drawer.uninstallConfirm', { name: plugin.name })}
          confirmText={t('plugins.uninstall.confirm')}
          confirmVariant="danger"
          onConfirm={() => {
            setConfirmUninstall(false);
            void onUninstall(plugin);
          }}
          onCancel={() => setConfirmUninstall(false)}
        />
      )}
    </>,
    document.body,
  );
}
