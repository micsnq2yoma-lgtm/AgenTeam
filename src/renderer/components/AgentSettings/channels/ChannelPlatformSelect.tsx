// Channel platform selector — matches original PlatformSelect 2-column grid style
// Includes promoted plugins and "install new plugin" dashed card
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import {
  DownloadIcon,
  LoaderIcon,
  PluginIcon,
  TrashIcon,
} from '@/components/icons';
import { isTauriEnvironment } from '@/utils/browserMock';
import { useToast } from '@/components/Toast';
import ConfirmDialog from '@/components/ConfirmDialog';
import type { ChannelType } from '../../../../shared/types/agent';
import type { InstalledPlugin } from '../../../../shared/types/im';
import { upsertInstalledPlugin } from '../../ImSettings/pluginInstallState';
import { PROMOTED_PLUGINS } from '../../ImSettings/promotedPlugins';
import telegramIcon from '../../ImSettings/assets/telegram.png';
import dingtalkIcon from '../../ImSettings/assets/dingtalk.svg';

interface PlatformEntry {
  id: ChannelType;
  name: string;
  description: string;
  icon?: string;
  iconElement?: React.ReactNode;
  plugin?: InstalledPlugin;
}

function staticPlatforms(t: TFunction<'settings'>): PlatformEntry[] {
  return [
  { id: 'telegram', name: 'Telegram', description: t('agentSettings.channels.telegramDescription'), icon: telegramIcon },
  // 内置飞书已被官方 OpenClaw 插件替代（在 PROMOTED_PLUGINS 中），新用户不再显示
  { id: 'dingtalk', name: '钉钉', description: t('agentSettings.channels.dingtalkDescription'), icon: dingtalkIcon },
  ];
}

interface ChannelPlatformSelectProps {
  onSelect: (platform: ChannelType) => void;
  onCancel?: () => void;
}

export default function ChannelPlatformSelect({ onSelect }: ChannelPlatformSelectProps) {
  const { t } = useTranslation('settings');
  const [installedPlugins, setInstalledPlugins] = useState<InstalledPlugin[]>([]);
  const [loading, setLoading] = useState(true);
  const [pendingUninstall, setPendingUninstall] = useState<InstalledPlugin | null>(null);
  const [autoInstallingSet, setAutoInstallingSet] = useState<Set<string>>(new Set());
  const [installNpmSpec, setInstallNpmSpec] = useState('');
  const [showInstallInput, setShowInstallInput] = useState(false);
  const [installing, setInstalling] = useState(false);
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const isMountedRef = useRef(true);
  useEffect(() => { return () => { isMountedRef.current = false; }; }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!isTauriEnvironment()) { setLoading(false); return; }
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const plugins = await invoke<InstalledPlugin[]>('cmd_list_openclaw_plugins');
        if (!cancelled) setInstalledPlugins(plugins);
      } catch { /* ignore */ }
      finally { if (!cancelled) setLoading(false); }
    })();
    return () => { cancelled = true; };
  }, []);

  const handleUninstall = useCallback(async () => {
    if (!pendingUninstall || !isTauriEnvironment()) return;
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('cmd_uninstall_openclaw_plugin', { pluginId: pendingUninstall.pluginId });
      if (!isMountedRef.current) return;
      setInstalledPlugins(prev => prev.filter(p => p.pluginId !== pendingUninstall.pluginId));
      toastRef.current.success(t('agentSettings.channels.uninstalled', { name: pendingUninstall.manifest?.name || pendingUninstall.pluginId }));
    } catch (err) {
      if (!isMountedRef.current) return;
      toastRef.current.error(String(err));
    } finally {
      if (isMountedRef.current) setPendingUninstall(null);
    }
  }, [pendingUninstall, t]);

  const handlePromotedClick = useCallback(async (promoted: typeof PROMOTED_PLUGINS[number]) => {
    const existing = installedPlugins.find(p => p.pluginId === promoted.pluginId);
    if (existing) {
      onSelect(`openclaw:${existing.pluginId}` as ChannelType);
      return;
    }
    if (autoInstallingSet.has(promoted.pluginId)) return;
    if (!isTauriEnvironment()) return;
    setAutoInstallingSet(prev => new Set(prev).add(promoted.pluginId));
    toastRef.current.info(t('agentSettings.channels.firstInstall'));
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const result = await invoke<InstalledPlugin>('cmd_install_openclaw_plugin', { npmSpec: promoted.npmSpec });
      if (!isMountedRef.current) return;
      setInstalledPlugins(prev => upsertInstalledPlugin(prev, result));
      onSelect(`openclaw:${result.pluginId}` as ChannelType);
    } catch (err) {
      if (!isMountedRef.current) return;
      toastRef.current.error(t('agentSettings.channels.installFailed', { message: String(err) }));
    } finally {
      if (isMountedRef.current) {
        setAutoInstallingSet(prev => { const next = new Set(prev); next.delete(promoted.pluginId); return next; });
      }
    }
  }, [autoInstallingSet, installedPlugins, onSelect, t]);

  const handleInstallPlugin = useCallback(async () => {
    if (!installNpmSpec.trim() || !isTauriEnvironment()) return;
    setInstalling(true);
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const result = await invoke<InstalledPlugin>('cmd_install_openclaw_plugin', { npmSpec: installNpmSpec.trim() });
      setInstalledPlugins(prev => upsertInstalledPlugin(prev, result));
      toastRef.current.success(t('agentSettings.channels.installed', { name: result.manifest?.name || result.pluginId }));
      setShowInstallInput(false);
      setInstallNpmSpec('');
    } catch (err) {
      toastRef.current.error(t('agentSettings.channels.installFailed', { message: String(err) }));
    } finally {
      setInstalling(false);
    }
  }, [installNpmSpec, t]);

  const promotedIds = new Set(PROMOTED_PLUGINS.map(p => p.pluginId));

  const pluginPlatforms: PlatformEntry[] = installedPlugins
    .filter(p => !promotedIds.has(p.pluginId))
    .map(p => ({
      id: `openclaw:${p.pluginId}` as ChannelType,
      name: p.manifest?.name || p.pluginId,
      description: p.manifest?.description || t('agentSettings.channels.communityPluginDescription', { npmSpec: p.npmSpec }),
      iconElement: (
        <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-[var(--accent-warm-subtle)]">
          <PluginIcon className="h-6 w-6 text-[var(--accent-warm)]" />
        </div>
      ),
      plugin: p,
    }));

  const allPlatforms = [...staticPlatforms(t), ...pluginPlatforms];

  return (
    <div className="space-y-6">
      {/* Header */}
      <h2 className="text-lg font-semibold text-[var(--ink)]">{t('agentSettings.channels.platformSelectTitle')}</h2>

      {/* Platform cards — 2-column grid matching original PlatformSelect */}
      <div className="grid grid-cols-2 gap-4">
        {allPlatforms.map(p => (
          <div key={p.id} className="group relative">
            <button
              onClick={() => onSelect(p.id)}
              className="flex w-full flex-col items-center gap-3 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-6 transition-all hover:border-[var(--line-strong)] hover:shadow-sm hover:translate-y-[-1px]"
            >
              {p.icon ? (
                <img src={p.icon} alt={p.name} className="h-12 w-12 rounded-xl" />
              ) : p.iconElement ? (
                p.iconElement
              ) : null}
              <p className="text-center text-sm font-medium text-[var(--ink)]">{p.name}</p>
            </button>
            {p.plugin && (
              <button
                onClick={e => { e.stopPropagation(); setPendingUninstall(p.plugin!); }}
                title={t('agentSettings.channels.uninstallPlugin')}
                className="absolute right-2 top-2 rounded-md p-1.5 text-[var(--ink-muted)] opacity-0 transition-all hover:bg-[var(--error-bg)] hover:text-[var(--error)] group-hover:opacity-100"
              >
                <TrashIcon className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        ))}

        {/* Promoted plugins */}
        {PROMOTED_PLUGINS.map(pp => {
          const isInstalling = autoInstallingSet.has(pp.pluginId);
          return (
            <button
              key={`promoted-${pp.pluginId}`}
              onClick={() => handlePromotedClick(pp)}
              disabled={isInstalling || loading}
              className="flex w-full flex-col items-center gap-3 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-6 transition-all hover:border-[var(--line-strong)] hover:shadow-sm hover:translate-y-[-1px] disabled:opacity-70"
            >
              <div className="relative">
                <img src={pp.icon} alt={pp.name} className={`h-12 w-12 rounded-xl${isInstalling ? ' opacity-40' : ''}`} />
                {isInstalling && (
                  <LoaderIcon className="absolute inset-0 m-auto h-6 w-6 animate-spin text-[var(--ink-muted)]" />
                )}
              </div>
              <p className="text-center text-sm font-medium text-[var(--ink)]">{pp.name}</p>
            </button>
          );
        })}

        {/* Install new plugin */}
        <button
          onClick={() => setShowInstallInput(true)}
          disabled={loading}
          className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-[var(--line-strong)] bg-transparent p-6 transition-all hover:border-[var(--accent-warm)] hover:bg-[var(--accent-warm-subtle)]"
        >
          {loading ? (
            <LoaderIcon className="h-6 w-6 animate-spin text-[var(--ink-muted)]" />
          ) : (
            <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-dashed border-[var(--ink-subtle)]">
              <DownloadIcon className="h-6 w-6 text-[var(--ink-muted)]" />
            </div>
          )}
          <p className="text-center text-sm font-medium text-[var(--ink-muted)]">{t('agentSettings.channels.installNewPlugin')}</p>
        </button>
      </div>

      {/* npm install input */}
      {showInstallInput && (
        <div className="flex items-center gap-2">
          <input
            type="text"
            value={installNpmSpec}
            onChange={e => setInstallNpmSpec(e.target.value)}
            onKeyDown={e => { if (isImeComposingEvent(e)) return; if (e.key === 'Enter') handleInstallPlugin(); }}
            placeholder={t('agentSettings.channels.installPlaceholder')}
            className="flex-1 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-sm text-[var(--ink)] placeholder:text-[var(--ink-subtle)] focus:border-[var(--accent)] focus:outline-none"
            autoFocus
          />
          <button
            onClick={handleInstallPlugin}
            disabled={!installNpmSpec.trim() || installing}
            className="rounded-lg bg-[var(--button-primary-bg)] px-4 py-2 text-sm font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50"
          >
            {installing ? <LoaderIcon className="h-4 w-4 animate-spin" /> : t('agentSettings.channels.install')}
          </button>
          <button
            onClick={() => { setShowInstallInput(false); setInstallNpmSpec(''); }}
            className="rounded-lg border border-[var(--line)] px-3 py-2 text-sm text-[var(--ink-muted)] hover:bg-[var(--paper-inset)]"
          >
            {t('agentSettings.channels.cancel')}
          </button>
        </div>
      )}

      {/* Uninstall confirmation */}
      {pendingUninstall && (
        <ConfirmDialog
          title={t('agentSettings.channels.uninstallConfirmTitle')}
          message={t('agentSettings.channels.uninstallConfirmMessage', { name: pendingUninstall.manifest?.name || pendingUninstall.pluginId })}
          confirmText={t('agentSettings.channels.uninstallConfirm')}
          confirmVariant="danger"
          onConfirm={handleUninstall}
          onCancel={() => setPendingUninstall(null)}
        />
      )}
    </div>
  );
}
