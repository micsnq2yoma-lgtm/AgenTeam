/** Settings → Chatbot Bot platform registry and workspace entry flow. */

import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import {
  DownloadIcon,
  LoaderIcon,
  PluginIcon,
  RefreshIcon,
  TrashIcon,
} from '@/components/icons';
import { isTauriEnvironment } from '@/utils/browserMock';
import { useToast } from '@/components/Toast';
import ConfirmDialog from '@/components/ConfirmDialog';
import type { Project } from '@/config/types';
import type { AgentConfig, ChannelType } from '../../../shared/types/agent';
import type { InstalledPlugin } from '../../../shared/types/im';
import { upsertInstalledPlugin } from './pluginInstallState';
import { PROMOTED_PLUGINS, type PromotedPlugin } from './promotedPlugins';
import AgentWorkspacePickerDialog from '@/components/AgentWorkspacePickerDialog';
import { getBotWorkspaceCandidates } from './botWorkspaceSelection';
import telegramIcon from './assets/telegram.png';
import dingtalkIcon from './assets/dingtalk.svg';

interface PlatformEntry {
  id: ChannelType;
  name: string;
  description: string;
  icon?: string;
  iconElement?: ReactNode;
  deprecationNotice?: string;
  plugin?: InstalledPlugin;
}

interface BotPlatformRegistryProps {
  projects: readonly Project[];
  agents?: readonly AgentConfig[];
  defaultWorkspacePath?: string;
  compactGrid?: boolean;
  hideTitle?: boolean;
  searchQuery?: string;
  showInstallTrigger?: boolean;
  onAddToWorkspace: (platform: ChannelType, project: Project) => void;
}

const COMPACT_PROMOTED_ORDER = [
  'openclaw-weixin',
  'openclaw-lark',
  'wecom-openclaw-plugin',
  'dingtalk',
  'qqbot',
  'telegram',
] as const;

const COMPACT_SEARCH_ALIASES: Record<string, readonly string[]> = {
  'openclaw-weixin': ['weixin', 'wechat', '微信'],
  'openclaw-lark': ['feishu', 'lark', '飞书'],
  'wecom-openclaw-plugin': ['wecom', 'qiwei', '企业微信'],
  dingtalk: ['dingtalk', 'dingding', '钉钉'],
  qqbot: ['qq', 'qqbot', 'qq 机器人', 'qq机器人'],
  telegram: ['telegram', 'tg'],
};

function countChannelsForPlatform(
  agents: readonly AgentConfig[] | undefined,
  platformId: ChannelType,
): { total: number; enabled: number } {
  let total = 0;
  let enabled = 0;
  for (const agent of agents ?? []) {
    for (const ch of agent.channels ?? []) {
      const matched =
        ch.type === platformId ||
        (platformId === 'openclaw:openclaw-lark' && ch.type === 'feishu');
      if (!matched) continue;
      total += 1;
      if (ch.enabled) enabled += 1;
    }
  }
  return { total, enabled };
}

export function matchesBotPlatformSearch(key: string, displayName: string, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  if (displayName.toLowerCase().includes(q) || key.toLowerCase().includes(q)) return true;
  const aliases = COMPACT_SEARCH_ALIASES[key];
  return Boolean(aliases?.some((alias) => alias.includes(q)));
}

export const BUILTIN_BOT_PLATFORM_COUNT = COMPACT_PROMOTED_ORDER.length;

function staticPlatforms(t: TFunction<'settings'>): PlatformEntry[] {
  return [
    {
      id: 'telegram',
      name: 'Telegram',
      description: t('agentSettings.channels.telegramDescription'),
      icon: telegramIcon,
    },
    // The legacy built-in Feishu channel remains readable for compatibility,
    // but new setup uses the promoted official OpenClaw plugin.
    {
      id: 'dingtalk',
      name: '钉钉',
      description: t('agentSettings.channels.dingtalkDescription'),
      icon: dingtalkIcon,
    },
  ];
}

export default function BotPlatformRegistry({
  projects,
  agents,
  defaultWorkspacePath,
  compactGrid = false,
  hideTitle = false,
  searchQuery = '',
  showInstallTrigger = true,
  onAddToWorkspace,
}: BotPlatformRegistryProps) {
  const { t } = useTranslation('settings');
  const [installedPlugins, setInstalledPlugins] = useState<InstalledPlugin[]>([]);
  const [loading, setLoading] = useState(true);
  const [pendingUninstall, setPendingUninstall] = useState<InstalledPlugin | null>(null);
  const [autoInstallingSet, setAutoInstallingSet] = useState<Set<string>>(new Set());
  const [installNpmSpec, setInstallNpmSpec] = useState('');
  const [showInstallInput, setShowInstallInput] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [updatingSet, setUpdatingSet] = useState<Set<string>>(new Set());
  const [workspacePlatform, setWorkspacePlatform] = useState<ChannelType | null>(null);
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const isMountedRef = useRef(true);

  useEffect(() => () => { isMountedRef.current = false; }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (!isTauriEnvironment()) {
        setLoading(false);
        return;
      }
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const plugins = await invoke<InstalledPlugin[]>('cmd_list_openclaw_plugins');
        if (!cancelled) setInstalledPlugins(plugins);
      } catch (error) {
        console.warn('[BotPlatformRegistry] Failed to load plugins:', error);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const handleUninstall = useCallback(async () => {
    if (!pendingUninstall || !isTauriEnvironment()) return;
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('cmd_uninstall_openclaw_plugin', { pluginId: pendingUninstall.pluginId });
      if (!isMountedRef.current) return;
      setInstalledPlugins(prev => prev.filter(plugin => plugin.pluginId !== pendingUninstall.pluginId));
      toastRef.current.success(t('agentSettings.botRegistry.uninstalled', {
        name: pendingUninstall.manifest?.name || pendingUninstall.pluginId,
      }));
    } catch (error) {
      if (isMountedRef.current) {
        toastRef.current.error(t('agentSettings.botRegistry.uninstallFailed', { message: String(error) }));
      }
    } finally {
      if (isMountedRef.current) setPendingUninstall(null);
    }
  }, [pendingUninstall, t]);

  const handlePromotedInstall = useCallback(async (
    promoted: PromotedPlugin,
    openPickerAfter = false,
  ) => {
    if (installedPlugins.some(plugin => plugin.pluginId === promoted.pluginId)
      || autoInstallingSet.has(promoted.pluginId)
      || !isTauriEnvironment()) return;
    setAutoInstallingSet(prev => new Set(prev).add(promoted.pluginId));
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const result = await invoke<InstalledPlugin>('cmd_install_openclaw_plugin', {
        npmSpec: promoted.npmSpec,
      });
      if (!isMountedRef.current) return;
      setInstalledPlugins(prev => upsertInstalledPlugin(prev, result));
      toastRef.current.success(t('agentSettings.botRegistry.promotedInstalled', { name: promoted.name }));
      if (openPickerAfter) {
        setWorkspacePlatform(`openclaw:${promoted.pluginId}`);
      }
    } catch (error) {
      if (isMountedRef.current) {
        toastRef.current.error(t('agentSettings.botRegistry.installFailed', { message: String(error) }));
      }
    } finally {
      if (isMountedRef.current) {
        setAutoInstallingSet(prev => {
          const next = new Set(prev);
          next.delete(promoted.pluginId);
          return next;
        });
      }
    }
  }, [autoInstallingSet, installedPlugins, t]);

  const handleInstallPlugin = useCallback(async () => {
    if (!installNpmSpec.trim() || !isTauriEnvironment()) return;
    setInstalling(true);
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const result = await invoke<InstalledPlugin>('cmd_install_openclaw_plugin', {
        npmSpec: installNpmSpec.trim(),
      });
      if (!isMountedRef.current) return;
      setInstalledPlugins(prev => upsertInstalledPlugin(prev, result));
      toastRef.current.success(t('agentSettings.botRegistry.installed', {
        name: result.manifest?.name || result.pluginId,
      }));
      setShowInstallInput(false);
      setInstallNpmSpec('');
    } catch (error) {
      if (isMountedRef.current) {
        toastRef.current.error(t('agentSettings.botRegistry.installFailed', { message: String(error) }));
      }
    } finally {
      if (isMountedRef.current) setInstalling(false);
    }
  }, [installNpmSpec, t]);

  const handleUpdatePlugin = useCallback(async (npmSpec: string, pluginId: string) => {
    if (!isTauriEnvironment()) return;
    setUpdatingSet(prev => new Set(prev).add(pluginId));
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const result = await invoke<InstalledPlugin>('cmd_install_openclaw_plugin', { npmSpec });
      if (!isMountedRef.current) return;
      setInstalledPlugins(prev => upsertInstalledPlugin(prev, result));
      const restart = await invoke<{ restarted: number; failed: number }>(
        'cmd_restart_channels_using_plugin',
        { pluginId },
      );
      if (!isMountedRef.current) return;
      const version = result.packageVersion
        ? t('agentSettings.botRegistry.installedWithVersion', { version: result.packageVersion })
        : t('agentSettings.botRegistry.latestVersion');
      if (restart.failed > 0) {
        toastRef.current.error(t('agentSettings.botRegistry.updatedWithFailedRestart', {
          version,
          count: restart.failed,
        }));
      } else if (restart.restarted > 0) {
        toastRef.current.success(t('agentSettings.botRegistry.updatedWithRestart', {
          version,
          count: restart.restarted,
        }));
      } else {
        toastRef.current.success(t('agentSettings.botRegistry.updated', { version }));
      }
    } catch (error) {
      if (isMountedRef.current) {
        toastRef.current.error(t('agentSettings.botRegistry.updateFailed', { message: String(error) }));
      }
    } finally {
      if (isMountedRef.current) {
        setUpdatingSet(prev => {
          const next = new Set(prev);
          next.delete(pluginId);
          return next;
        });
      }
    }
  }, [t]);

  const promotedIds = useMemo(() => new Set(PROMOTED_PLUGINS.map(plugin => plugin.pluginId)), []);
  const pluginPlatforms: PlatformEntry[] = useMemo(() => installedPlugins
    .filter(plugin => !promotedIds.has(plugin.pluginId))
    .map(plugin => ({
      id: `openclaw:${plugin.pluginId}` as ChannelType,
      name: plugin.manifest?.name || plugin.pluginId,
      description: plugin.manifest?.description || t(
        'agentSettings.botRegistry.communityPluginDescription',
        { npmSpec: plugin.npmSpec },
      ),
      iconElement: (
        <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-[var(--accent-warm-subtle)]">
          <PluginIcon className="h-6 w-6 text-[var(--accent-warm)]" />
        </div>
      ),
      plugin,
    })), [installedPlugins, promotedIds, t]);
  const allPlatforms = [...staticPlatforms(t), ...pluginPlatforms];

  const compactItems = useMemo(() => {
    if (!compactGrid) return [];
    const promotedById = new Map(PROMOTED_PLUGINS.map((item) => [item.pluginId, item]));
    const staticById = new Map(staticPlatforms(t).map((item) => [item.id, item]));
    const installedById = new Map(installedPlugins.map((item) => [item.pluginId, item]));

    type CompactBotCardItem = {
      key: string;
      channelType: ChannelType;
      name: string;
      icon?: string;
      promoted?: PromotedPlugin;
      installedPlugin?: InstalledPlugin;
      isCustomPlugin?: boolean;
    };

    const items: CompactBotCardItem[] = [];
    for (const key of COMPACT_PROMOTED_ORDER) {
      const promoted = promotedById.get(key);
      if (promoted) {
        items.push({
          key,
          channelType: `openclaw:${promoted.pluginId}`,
          name: promoted.pluginId === 'qqbot' ? t('plugins.hub.bots.qqBotName') : promoted.name,
          icon: promoted.icon,
          promoted,
          installedPlugin: installedById.get(promoted.pluginId),
        });
        continue;
      }
      const stat = staticById.get(key as ChannelType);
      if (stat) {
        items.push({
          key,
          channelType: stat.id,
          name: stat.name,
          icon: stat.icon,
        });
      }
    }
    for (const custom of pluginPlatforms) {
      items.push({
        key: custom.id,
        channelType: custom.id,
        name: custom.name,
        installedPlugin: custom.plugin,
        isCustomPlugin: true,
      });
    }
    return items.filter((item) => matchesBotPlatformSearch(item.key, item.name, searchQuery));
  }, [compactGrid, installedPlugins, pluginPlatforms, searchQuery, t]);

  const versionControls = (plugin: InstalledPlugin) => (
    <>
      {plugin.packageVersion && (
        <span className="text-xs font-medium text-[var(--success)]">
          {t('agentSettings.botRegistry.installedWithVersion', { version: plugin.packageVersion })}
        </span>
      )}
      <button
        type="button"
        onClick={() => void handleUpdatePlugin(plugin.npmSpec, plugin.pluginId)}
        disabled={updatingSet.has(plugin.pluginId)}
        className="rounded-full p-1 text-[var(--ink-muted)] hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] disabled:opacity-50"
        title={t('agentSettings.botRegistry.checkUpdates')}
      >
        <RefreshIcon className={`h-3 w-3 ${updatingSet.has(plugin.pluginId) ? 'animate-spin' : ''}`} />
      </button>
    </>
  );

  if (compactGrid) {
    return (
      <div data-bot-registry-compact>
        {compactItems.length > 0 && (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3" data-plugins-grid="bots">
            {compactItems.map((item) => {
              const counts = countChannelsForPlatform(agents, item.channelType);
              const isInstalling = item.promoted ? autoInstallingSet.has(item.promoted.pluginId) : false;
              const isUpdating = item.installedPlugin ? updatingSet.has(item.installedPlugin.pluginId) : false;
              const busy = isInstalling || isUpdating;
              const dotClass = counts.enabled > 0
                ? 'bg-[var(--success)]'
                : counts.total > 0
                  ? 'bg-[var(--warning)]'
                  : 'bg-[var(--ink-subtle)]';
              const statusLabel = isInstalling
                ? t('agentSettings.botRegistry.installing')
                : counts.enabled > 0
                  ? t('plugins.hub.bots.onlineCount', { count: counts.enabled })
                  : counts.total > 0
                    ? t('plugins.hub.bots.boundCount', { count: counts.total })
                    : t('plugins.hub.bots.unbound');

              const handleConfigure = () => {
                if (busy) return;
                if (item.promoted && !item.installedPlugin) {
                  if (isTauriEnvironment()) {
                    void handlePromotedInstall(item.promoted, true);
                  } else {
                    setWorkspacePlatform(item.channelType);
                  }
                  return;
                }
                setWorkspacePlatform(item.channelType);
              };

              return (
                <div
                  key={item.key}
                  role="button"
                  tabIndex={0}
                  data-bot-card={item.key}
                  onClick={handleConfigure}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleConfigure();
                    }
                  }}
                  className="group relative flex h-[68px] cursor-pointer items-center justify-between gap-2.5 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] px-3.5 shadow-[0_1px_2px_rgba(28,22,18,0.03)] transition-all hover:border-[var(--line-strong)] hover:shadow-sm"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    {item.icon ? (
                      <span className="flex h-[38px] w-[38px] shrink-0 items-center justify-center overflow-hidden rounded-[10px] bg-white ring-1 ring-black/8 dark:ring-white/10">
                        <img
                          src={item.icon}
                          alt={item.name}
                          className="h-full w-full object-cover"
                          draggable={false}
                        />
                      </span>
                    ) : (
                      <span className="flex h-[38px] w-[38px] shrink-0 items-center justify-center rounded-[10px] border border-[var(--line)] bg-[var(--accent-warm-subtle)] text-[var(--accent-warm)]">
                        <PluginIcon className="h-[18px] w-[18px]" />
                      </span>
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-semibold text-[var(--ink)]">{item.name}</p>
                      <div className="mt-0.5 flex items-center gap-1.5 text-xs text-[var(--ink-muted)]">
                        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} aria-hidden="true" />
                        <span className="truncate">{statusLabel}</span>
                      </div>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {item.isCustomPlugin && item.installedPlugin && (
                      <>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleUpdatePlugin(item.installedPlugin!.npmSpec, item.installedPlugin!.pluginId);
                          }}
                          disabled={isUpdating}
                          title={t('agentSettings.botRegistry.checkUpdates')}
                          className="rounded-md p-1 text-[var(--ink-muted)] opacity-0 transition-opacity hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] group-hover:opacity-100 disabled:opacity-50"
                        >
                          <RefreshIcon className={`h-3.5 w-3.5 ${isUpdating ? 'animate-spin' : ''}`} />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setPendingUninstall(item.installedPlugin!);
                          }}
                          title={t('agentSettings.botRegistry.uninstallPlugin')}
                          className="rounded-md p-1 text-[var(--ink-muted)] opacity-0 transition-opacity hover:bg-[var(--error-bg)] hover:text-[var(--error)] group-hover:opacity-100"
                        >
                          <TrashIcon className="h-3.5 w-3.5" />
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleConfigure();
                      }}
                      className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-[var(--line-strong)] bg-[var(--paper)] px-2.5 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--ink)] disabled:opacity-50"
                    >
                      {busy && <LoaderIcon className="h-3 w-3 animate-spin" />}
                      {busy ? t('agentSettings.botRegistry.installing') : t('plugins.hub.configure')}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {showInstallTrigger && !showInstallInput && (
          <div className="mt-2.5 flex justify-end">
            <button
              type="button"
              onClick={() => setShowInstallInput(true)}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] disabled:opacity-50"
            >
              <DownloadIcon className="h-3.5 w-3.5" />
              <span>{t('agentSettings.botRegistry.installCommunityPlugin')}</span>
            </button>
          </div>
        )}

        {showInstallInput && (
          <div className="mt-3 flex items-center gap-2">
            <input
              type="text"
              value={installNpmSpec}
              onChange={event => setInstallNpmSpec(event.target.value)}
              onKeyDown={event => { if (isImeComposingEvent(event)) return; if (event.key === 'Enter') void handleInstallPlugin(); }}
              placeholder={t('agentSettings.botRegistry.installPlaceholder')}
              className="flex-1 rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-3 py-1.5 text-sm text-[var(--ink)] placeholder:text-[var(--ink-subtle)] focus:border-[var(--accent)] focus:outline-none"
              autoFocus
            />
            <button
              type="button"
              onClick={() => void handleInstallPlugin()}
              disabled={!installNpmSpec.trim() || installing}
              className="rounded-lg bg-[var(--button-primary-bg)] px-3.5 py-1.5 text-xs font-medium text-[var(--button-primary-text)] disabled:opacity-50"
            >
              {installing ? <LoaderIcon className="h-3.5 w-3.5 animate-spin" /> : t('agentSettings.botRegistry.install')}
            </button>
            <button
              type="button"
              onClick={() => { setShowInstallInput(false); setInstallNpmSpec(''); }}
              className="rounded-lg border border-[var(--line)] px-3 py-1.5 text-xs text-[var(--ink-muted)] hover:bg-[var(--paper-inset)]"
            >
              {t('agentSettings.botRegistry.cancel')}
            </button>
          </div>
        )}

        {workspacePlatform && (
          <AgentWorkspacePickerDialog
            projects={getBotWorkspaceCandidates(projects, defaultWorkspacePath)}
            title={t('agentSettings.botRegistry.selectWorkspaceTitle')}
            description={t('agentSettings.botRegistry.selectWorkspaceDescription')}
            emptyLabel={t('agentSettings.botRegistry.noWorkspaceAvailable')}
            onClose={() => setWorkspacePlatform(null)}
            onSelect={project => {
              const platform = workspacePlatform;
              setWorkspacePlatform(null);
              onAddToWorkspace(platform, project);
            }}
          />
        )}

        {pendingUninstall && (
          <ConfirmDialog
            title={t('agentSettings.botRegistry.uninstallConfirmTitle')}
            message={t('agentSettings.botRegistry.uninstallConfirmMessage', {
              name: pendingUninstall.manifest?.name || pendingUninstall.pluginId,
            })}
            confirmText={t('agentSettings.botRegistry.uninstallConfirm')}
            confirmVariant="danger"
            onConfirm={handleUninstall}
            onCancel={() => setPendingUninstall(null)}
          />
        )}
      </div>
    );
  }

  return (
    <div>
      {!hideTitle && (
        <h2 className="text-lg font-semibold text-[var(--ink)]">{t('agentSettings.botRegistry.title')}</h2>
      )}

      <div className="mt-5 grid grid-cols-2 gap-4 sm:grid-cols-3">
        {allPlatforms.map(platform => (
          <div
            key={platform.id}
            className="group relative flex min-h-40 flex-col items-center gap-3 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-5"
          >
            {platform.icon
              ? <img src={platform.icon} alt={platform.name} className="h-12 w-12 rounded-xl" />
              : platform.iconElement}
            <div className="flex items-center justify-center gap-1.5">
              <p className="text-sm font-medium text-[var(--ink)]">{platform.name}</p>
              {platform.plugin && versionControls(platform.plugin)}
            </div>
            {platform.deprecationNotice && (
              <p className="text-center text-xs text-[var(--warning)]">⚠ {platform.deprecationNotice}</p>
            )}
            <button
              type="button"
              onClick={() => setWorkspacePlatform(platform.id)}
              className="mt-auto rounded-lg border border-[var(--line-strong)] px-3 py-1.5 text-xs font-medium text-[var(--ink)] transition-colors hover:border-[var(--accent)] hover:bg-[var(--accent-warm-subtle)] hover:text-[var(--accent)]"
            >
              {t('agentSettings.botRegistry.addToWorkspace')}
            </button>
            {platform.plugin && (
              <button
                type="button"
                onClick={() => setPendingUninstall(platform.plugin!)}
                title={t('agentSettings.botRegistry.uninstallPlugin')}
                className="absolute right-2 top-2 rounded-md p-1.5 text-[var(--ink-muted)] opacity-0 transition-all hover:bg-[var(--error-bg)] hover:text-[var(--error)] group-hover:opacity-100"
              >
                <TrashIcon className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        ))}

        {PROMOTED_PLUGINS.map(promoted => {
          const installedPlugin = installedPlugins.find(plugin => plugin.pluginId === promoted.pluginId);
          const isInstalling = autoInstallingSet.has(promoted.pluginId);
          const isUpdating = updatingSet.has(promoted.pluginId);
          return (
            <div
              key={promoted.pluginId}
              className="group relative flex min-h-40 flex-col items-center gap-3 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-5"
            >
              <img src={promoted.icon} alt={promoted.name} className="h-12 w-12 rounded-xl" />
              <div className="flex items-center justify-center gap-1.5">
                <p className="text-sm font-medium text-[var(--ink)]">{promoted.name}</p>
                {installedPlugin && versionControls(installedPlugin)}
              </div>
              {installedPlugin ? (
                <button
                  type="button"
                  onClick={() => setWorkspacePlatform(`openclaw:${promoted.pluginId}`)}
                  className="mt-auto rounded-lg border border-[var(--line-strong)] px-3 py-1.5 text-xs font-medium text-[var(--ink)] transition-colors hover:border-[var(--accent)] hover:bg-[var(--accent-warm-subtle)] hover:text-[var(--accent)]"
                >
                  {t('agentSettings.botRegistry.addToWorkspace')}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handlePromotedInstall(promoted)}
                  disabled={isInstalling || isUpdating || loading}
                  className="mt-auto flex items-center gap-1.5 rounded-lg bg-[var(--button-primary-bg)] px-3 py-1.5 text-xs font-medium text-[var(--button-primary-text)] disabled:opacity-50"
                >
                  {(isInstalling || isUpdating) && <LoaderIcon className="h-3 w-3 animate-spin" />}
                  {isInstalling || isUpdating
                    ? t('agentSettings.botRegistry.installing')
                    : t('agentSettings.botRegistry.install')}
                </button>
              )}
            </div>
          );
        })}

        <button
          type="button"
          onClick={() => setShowInstallInput(true)}
          disabled={loading}
          className="flex min-h-40 flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-[var(--line-strong)] p-5 transition-all hover:border-[var(--accent-warm)] hover:bg-[var(--accent-warm-subtle)]"
        >
          {loading ? (
            <LoaderIcon className="h-6 w-6 animate-spin text-[var(--ink-muted)]" />
          ) : (
            <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-dashed border-[var(--ink-subtle)]">
              <DownloadIcon className="h-6 w-6 text-[var(--ink-muted)]" />
            </div>
          )}
          <p className="text-center text-sm font-medium text-[var(--ink-muted)]">
            {t('agentSettings.botRegistry.installCommunityPlugin')}
          </p>
        </button>
      </div>

      {showInstallInput && (
        <div className="mt-4 flex items-center gap-2">
          <input
            type="text"
            value={installNpmSpec}
            onChange={event => setInstallNpmSpec(event.target.value)}
            onKeyDown={event => { if (isImeComposingEvent(event)) return; if (event.key === 'Enter') void handleInstallPlugin(); }}
            placeholder={t('agentSettings.botRegistry.installPlaceholder')}
            className="flex-1 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-sm text-[var(--ink)] placeholder:text-[var(--ink-subtle)] focus:border-[var(--accent)] focus:outline-none"
            autoFocus
          />
          <button
            type="button"
            onClick={() => void handleInstallPlugin()}
            disabled={!installNpmSpec.trim() || installing}
            className="rounded-lg bg-[var(--button-primary-bg)] px-4 py-2 text-sm font-medium text-[var(--button-primary-text)] disabled:opacity-50"
          >
            {installing ? <LoaderIcon className="h-4 w-4 animate-spin" /> : t('agentSettings.botRegistry.install')}
          </button>
          <button
            type="button"
            onClick={() => { setShowInstallInput(false); setInstallNpmSpec(''); }}
            className="rounded-lg border border-[var(--line)] px-3 py-2 text-sm text-[var(--ink-muted)] hover:bg-[var(--paper-inset)]"
          >
            {t('agentSettings.botRegistry.cancel')}
          </button>
        </div>
      )}

      {workspacePlatform && (
        <AgentWorkspacePickerDialog
          projects={getBotWorkspaceCandidates(projects, defaultWorkspacePath)}
          title={t('agentSettings.botRegistry.selectWorkspaceTitle')}
          description={t('agentSettings.botRegistry.selectWorkspaceDescription')}
          emptyLabel={t('agentSettings.botRegistry.noWorkspaceAvailable')}
          onClose={() => setWorkspacePlatform(null)}
          onSelect={project => {
            const platform = workspacePlatform;
            setWorkspacePlatform(null);
            onAddToWorkspace(platform, project);
          }}
        />
      )}

      {pendingUninstall && (
        <ConfirmDialog
          title={t('agentSettings.botRegistry.uninstallConfirmTitle')}
          message={t('agentSettings.botRegistry.uninstallConfirmMessage', {
            name: pendingUninstall.manifest?.name || pendingUninstall.pluginId,
          })}
          confirmText={t('agentSettings.botRegistry.uninstallConfirm')}
          confirmVariant="danger"
          onConfirm={handleUninstall}
          onCancel={() => setPendingUninstall(null)}
        />
      )}
    </div>
  );
}
