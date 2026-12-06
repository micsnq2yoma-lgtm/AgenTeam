import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  ChevronDownIcon,
  FolderUpIcon,
  LinkIcon,
  PlugIcon,
  PlusIcon,
  SearchIcon,
  SlidersIcon,
} from '@/components/icons';
import { Popover } from '@/components/ui/Popover';
import { PluginInstallDialog } from '@/components/GlobalPluginsPanel';
import PluginMarketplaceSection from '@/components/PluginMarketplaceSection';
import { useToast } from '@/components/Toast';
import { useConfig } from '@/hooks/useConfig';
import {
  clearProjectPluginOverride,
  fetchUnifiedPlugins,
  toggleUnifiedPlugin,
} from '@/api/unifiedPlugins';
import { apiFetch, apiPostJson } from '@/api/apiFetch';
import { deleteCustomMcpServer } from '@/config/services/mcpService';
import type { McpServerDefinition } from '@/config/types';
import type { BrowserResourceStatus } from '../../../shared/browserTools';
import type { OfficialToolId } from '../../../shared/official-tools';
import {
  AGENTEAM_CORE_FEATURE_SPECS,
  AGENTEAM_OPTIONAL_FEATURE_SPECS,
  AGENTEAM_SYSTEM_PLUGIN_ID,
  OFFICIAL_PLUGIN_SPECS,
  type UnifiedPluginFeature,
  type UnifiedPluginView,
} from '../../../shared/unifiedPlugin';
import {
  isProjectArchived,
  isProjectVisibleToUser,
} from '../../../shared/config-types';
import { CUSTOM_EVENTS } from '../../../shared/constants';
import {
  FeatureIcon,
  PLUGIN_STATUS_DOT_CLASS,
  PluginAvatar,
  PluginSwitch,
} from './pluginVisuals';
import {
  PluginDetailDrawer,
  type WorkspaceScopeOption,
} from './PluginDetailDrawer';
import { BotsManagementSection } from '@/features/bots/BotsPage';
import {
  getHubAccountStatus,
  getHubSkillsState,
} from '@/config/services/hubAccountService';
import { isTauriEnvironment } from '@/utils/browserMock';
import {
  filterOrgExclusiveSkills,
  OrgPluginsSection,
  type OrgHubSkill,
} from './OrgPluginsSection';

type HubView = 'team' | 'org';
export type PluginHubCategory =
  | 'all'
  | 'system'
  | 'bots'
  | 'official'
  | 'extensions'
  | 'discover';
type AddDialogMode = null | 'url' | 'local';

export interface PluginsHubPageProps {
  initialCategory?: PluginHubCategory;
  navigationNonce?: number;
  mcpServers: McpServerDefinition[];
  officialEnabledIds: OfficialToolId[];
  officialToolNeedsConfig?: Partial<Record<OfficialToolId, boolean>>;
  browserResourceStatus?: BrowserResourceStatus | null;
  onAddCustomMcp: () => void;
  onEditMcp: (server: McpServerDefinition) => void;
  onToggleOfficialTool?: (toolId: OfficialToolId, enabled: boolean) => void | Promise<void>;
  onOpenOfficialToolSettings?: (toolId: OfficialToolId) => void;
  onInstallBrowserResource?: () => void;
  onNavigateSettingsSection?: (section: 'general') => void;
}

/**
 * Fallback view built from shared specs when the sidecar `/api/plugins/unified`
 * endpoint is temporarily unreachable (e.g. cold boot or isolated unit tests).
 */
function buildFallbackUnifiedPlugins(
  officialEnabledIds: readonly OfficialToolId[],
  officialToolNeedsConfig?: Partial<Record<OfficialToolId, boolean>>,
): UnifiedPluginView[] {
  const enabledOfficial = new Set(officialEnabledIds);
  const coreFeatures: UnifiedPluginFeature[] = AGENTEAM_CORE_FEATURE_SPECS.map((spec) => ({
    id: spec.id,
    name: spec.name,
    description: spec.description,
    locked: true,
    enabled: true,
    status: 'ready',
    skills: [...spec.skills],
  }));
  const optionalFeatures: UnifiedPluginFeature[] = AGENTEAM_OPTIONAL_FEATURE_SPECS.map((spec) => {
    const enabled = spec.officialToolId ? enabledOfficial.has(spec.officialToolId) : spec.defaultEnabled;
    const needsConfig = spec.officialToolId ? Boolean(officialToolNeedsConfig?.[spec.officialToolId]) : false;
    return {
      id: spec.id,
      name: spec.name,
      description: spec.description,
      locked: false,
      enabled,
      status: !enabled ? 'disabled' : needsConfig ? 'needs_config' : 'ready',
      configKind: spec.configKind,
      skills: [...spec.skills],
      officialToolId: spec.officialToolId,
    };
  });

  const systemPlugin: UnifiedPluginView = {
    id: AGENTEAM_SYSTEM_PLUGIN_ID,
    name: 'AgenTeam',
    description: '记忆 · 自动化 · 文档解析 · 视觉 · 语音 · 知识库',
    category: 'system',
    origin: 'system-core',
    enabled: true,
    effectiveEnabled: true,
    protected: true,
    capabilities: {
      skills: [...AGENTEAM_CORE_FEATURE_SPECS.flatMap((s) => s.skills)],
      commands: [],
      mcpServers: [],
      cliTools: [],
      hooks: [],
    },
    status: 'ready',
    features: [...coreFeatures, ...optionalFeatures],
    developerMeta: { wrapperKind: 'system' },
  };

  const officialPlugins: UnifiedPluginView[] = OFFICIAL_PLUGIN_SPECS.map((spec) => {
    const enabled = spec.officialToolId ? enabledOfficial.has(spec.officialToolId) : spec.defaultEnabled;
    const needsConfig = spec.officialToolId ? Boolean(officialToolNeedsConfig?.[spec.officialToolId]) : false;
    return {
      id: spec.id,
      name: spec.name,
      description: spec.description,
      category: 'official',
      origin: 'official',
      ...(spec.platforms ? { platforms: [...spec.platforms] } : {}),
      enabled,
      effectiveEnabled: enabled,
      protected: false,
      capabilities: {
        skills: [...spec.skills],
        commands: [],
        mcpServers: [...spec.mcpServerIds],
        cliTools: [...spec.cliTools],
        hooks: [],
      },
      status: !enabled ? 'disabled' : needsConfig ? 'needs_config' : 'ready',
      ...(spec.setupAuthKind ? { setup: { authKind: spec.setupAuthKind } } : {}),
      developerMeta: { wrapperKind: 'bundle' },
    };
  });

  return [systemPlugin, ...officialPlugins];
}

export function PluginsHubPage({
  initialCategory,
  navigationNonce,
  mcpServers,
  officialEnabledIds,
  officialToolNeedsConfig,
  browserResourceStatus,
  onAddCustomMcp,
  onEditMcp,
  onToggleOfficialTool,
  onOpenOfficialToolSettings,
  onInstallBrowserResource,
  onNavigateSettingsSection,
}: PluginsHubPageProps) {
  const { t } = useTranslation('settings');
  const toast = useToast();
  const toastRef = useRef(toast);
  useEffect(() => {
    toastRef.current = toast;
  }, [toast]);

  const { config, projects, refreshConfig } = useConfig();

  const [view, setView] = useState<HubView>('team');
  const [category, setCategory] = useState<PluginHubCategory>(initialCategory ?? 'all');
  const [teamSearchQuery, setTeamSearchQuery] = useState('');
  const [orgSearchQuery, setOrgSearchQuery] = useState('');
  const [orgPluginCount, setOrgPluginCount] = useState<number | null>(null);

  useEffect(() => {
    if (initialCategory) {
      setView('team');
      setCategory(initialCategory);
    }
  }, [initialCategory, navigationNonce]);
  const [plugins, setPlugins] = useState<UnifiedPluginView[]>(() =>
    buildFallbackUnifiedPlugins(officialEnabledIds, officialToolNeedsConfig),
  );
  const [selectedPluginId, setSelectedPluginId] = useState<string | null>(null);
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [showAddMenu, setShowAddMenu] = useState(false);
  const [addDialogMode, setAddDialogMode] = useState<AddDialogMode>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadPlugins = useCallback(async () => {
    try {
      const resp = await fetchUnifiedPlugins();
      if (!mountedRef.current) return;
      if (resp.success && Array.isArray(resp.plugins) && resp.plugins.length > 0) {
        setPlugins(resp.plugins);
      } else {
        setPlugins(buildFallbackUnifiedPlugins(officialEnabledIds, officialToolNeedsConfig));
      }
    } catch {
      if (!mountedRef.current) return;
      setPlugins(buildFallbackUnifiedPlugins(officialEnabledIds, officialToolNeedsConfig));
    }
  }, [officialEnabledIds, officialToolNeedsConfig]);

  useEffect(() => {
    void loadPlugins();
  }, [loadPlugins, mcpServers.length, config.mcpEnabledServers?.length]);

  useEffect(() => {
    const onChanged = () => {
      void loadPlugins();
    };
    window.addEventListener('agenteam:plugins-changed', onChanged);
    return () => window.removeEventListener('agenteam:plugins-changed', onChanged);
  }, [loadPlugins]);

  // Pre-fetch org plugin count on desktop so the topbar badge reflects joined orgs immediately.
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    let cancelled = false;
    void (async () => {
      try {
        const account = await getHubAccountStatus();
        if (cancelled) return;
        const teams = account.state === 'signedIn' ? (account.teams ?? []) : [];
        if (teams.length === 0) {
          setOrgPluginCount(null);
          return;
        }
        const state = await getHubSkillsState();
        if (cancelled) return;
        const orgItems = filterOrgExclusiveSkills((state.skills ?? []) as OrgHubSkill[], teams);
        setOrgPluginCount(orgItems.length);
      } catch {
        // Non-blocking badge hint; OrgPluginsSection handles full fetch on tab switch.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Synchronize official tool enabled state from config into the AgenTeam system plugin
  // so toggling Vision / Speech / Knowledge / Mail reflects immediately.
  const enrichedPlugins = useMemo(() => {
    const enabledOfficial = new Set(officialEnabledIds);
    return plugins.map((plugin) => {
      if (plugin.id !== AGENTEAM_SYSTEM_PLUGIN_ID || !plugin.features) return plugin;
      const features = plugin.features.map((feature) => {
        if (feature.locked || !feature.officialToolId) return feature;
        const toolId = feature.officialToolId as OfficialToolId;
        const enabled = enabledOfficial.has(toolId);
        const needsConfig = Boolean(officialToolNeedsConfig?.[toolId]);
        return {
          ...feature,
          enabled,
          status: !enabled ? 'disabled' : needsConfig ? 'needs_config' : 'ready',
        } satisfies UnifiedPluginFeature;
      });
      return { ...plugin, features };
    });
  }, [officialEnabledIds, officialToolNeedsConfig, plugins]);

  const normalizedQuery = teamSearchQuery.trim().toLowerCase();

  const systemPlugin = useMemo(
    () => enrichedPlugins.find((p) => p.id === AGENTEAM_SYSTEM_PLUGIN_ID) ?? null,
    [enrichedPlugins],
  );

  const regularPlugins = useMemo(
    () => enrichedPlugins.filter((p) => p.id !== AGENTEAM_SYSTEM_PLUGIN_ID),
    [enrichedPlugins],
  );

  const officialPlugins = useMemo(
    () => regularPlugins.filter((p) => p.category === 'official'),
    [regularPlugins],
  );

  const extensionPlugins = useMemo(
    () => regularPlugins.filter((p) => p.category === 'community' || p.category === 'custom'),
    [regularPlugins],
  );

  const matchesSearch = useCallback(
    (plugin: UnifiedPluginView) => {
      if (!normalizedQuery) return true;
      return (
        plugin.name.toLowerCase().includes(normalizedQuery) ||
        plugin.description.toLowerCase().includes(normalizedQuery) ||
        plugin.id.toLowerCase().includes(normalizedQuery)
      );
    },
    [normalizedQuery],
  );

  const filteredOfficialPlugins = useMemo(
    () => officialPlugins.filter(matchesSearch),
    [matchesSearch, officialPlugins],
  );

  const filteredExtensionPlugins = useMemo(
    () => extensionPlugins.filter(matchesSearch),
    [extensionPlugins, matchesSearch],
  );

  const showSystemPlugin = useMemo(() => {
    if (!systemPlugin) return false;
    if (category !== 'all' && category !== 'system') return false;
    if (!normalizedQuery) return true;
    return (
      systemPlugin.name.toLowerCase().includes(normalizedQuery) ||
      systemPlugin.description.toLowerCase().includes(normalizedQuery) ||
      (systemPlugin.features ?? []).some(
        (feature) =>
          feature.name.toLowerCase().includes(normalizedQuery) ||
          feature.description.toLowerCase().includes(normalizedQuery),
      )
    );
  }, [category, normalizedQuery, systemPlugin]);

  const configuredBotsCount = useMemo(
    () => (config.agents ?? []).reduce((sum, agent) => sum + (agent.channels?.length ?? 0), 0),
    [config.agents],
  );

  const showBotsSection = category === 'all' || category === 'bots';
  const showOfficialSection = category === 'all' || category === 'official';
  const showExtensionsSection = category === 'all' || category === 'extensions';
  const showDiscoverSection = category === 'discover';

  const selectedPlugin = useMemo(
    () => enrichedPlugins.find((p) => p.id === selectedPluginId) ?? null,
    [enrichedPlugins, selectedPluginId],
  );

  const workspaces = useMemo<WorkspaceScopeOption[]>(() => {
    const agentsById = new Map((config.agents ?? []).map((agent) => [agent.id, agent]));
    return projects
      .filter((project) => !isProjectArchived(project) && isProjectVisibleToUser(project) && project.agentId)
      .map((project) => {
        const agent = agentsById.get(project.agentId!);
        return {
          id: project.id,
          agentId: project.agentId!,
          name: (project.displayName || project.name || project.path).trim(),
          pluginOverrides: agent?.pluginOverrides,
        };
      });
  }, [config.agents, projects]);

  const markBusy = useCallback((id: string, active: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (active) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const handleToggleGlobal = useCallback(
    async (plugin: UnifiedPluginView, enabled: boolean) => {
      if (plugin.protected) return;
      markBusy(plugin.id, true);
      setPlugins((prev) =>
        prev.map((item) =>
          item.id === plugin.id
            ? {
                ...item,
                enabled,
                effectiveEnabled: enabled,
                status: enabled ? (item.status === 'disabled' ? 'ready' : item.status) : 'disabled',
              }
            : item,
        ),
      );
      try {
        const resp = await toggleUnifiedPlugin({
          pluginId: plugin.id,
          enabled,
          scope: 'global',
        });
        if (!resp.success) {
          toastRef.current.error(resp.error || t('plugins.errors.toggle'));
          await loadPlugins();
          return;
        }
        await refreshConfig();
        await loadPlugins();
      } catch {
        toastRef.current.error(t('plugins.errors.toggle'));
        await loadPlugins();
      } finally {
        markBusy(plugin.id, false);
      }
    },
    [loadPlugins, markBusy, refreshConfig, t],
  );

  const handleToggleFeature = useCallback(
    async (feature: UnifiedPluginFeature, enabled: boolean) => {
      if (feature.locked) return;
      if (feature.officialToolId && onToggleOfficialTool) {
        await onToggleOfficialTool(feature.officialToolId as OfficialToolId, enabled);
        await loadPlugins();
        return;
      }
      markBusy(AGENTEAM_SYSTEM_PLUGIN_ID, true);
      try {
        const resp = await toggleUnifiedPlugin({
          pluginId: AGENTEAM_SYSTEM_PLUGIN_ID,
          featureId: feature.id,
          enabled,
          scope: 'global',
        });
        if (!resp.success) {
          toastRef.current.error(resp.error || t('plugins.errors.toggle'));
          return;
        }
        await refreshConfig();
        await loadPlugins();
      } catch {
        toastRef.current.error(t('plugins.errors.toggle'));
      } finally {
        markBusy(AGENTEAM_SYSTEM_PLUGIN_ID, false);
      }
    },
    [loadPlugins, markBusy, onToggleOfficialTool, refreshConfig, t],
  );

  const handleConfigureFeature = useCallback(
    (feature: UnifiedPluginFeature) => {
      if (feature.configKind === 'vision-model' && onOpenOfficialToolSettings) {
        onOpenOfficialToolSettings('image-understanding');
        return;
      }
      if (feature.configKind === 'speech-engine' && onOpenOfficialToolSettings) {
        onOpenOfficialToolSettings('speech-recognition');
        return;
      }
      if (feature.configKind === 'knowledge-bases') {
        if (onNavigateSettingsSection) {
          onNavigateSettingsSection('general');
        } else {
          window.dispatchEvent(
            new CustomEvent(CUSTOM_EVENTS.OPEN_SETTINGS, {
              detail: { section: 'general' },
            }),
          );
        }
      }
    },
    [onNavigateSettingsSection, onOpenOfficialToolSettings],
  );

  const handleSetWorkspaceOverride = useCallback(
    async (
      pluginId: string,
      agentId: string,
      mode: 'inherit' | 'enabled' | 'disabled',
    ) => {
      try {
        if (mode === 'inherit') {
          await clearProjectPluginOverride(agentId, pluginId);
        } else {
          const resp = await toggleUnifiedPlugin({
            pluginId,
            enabled: mode === 'enabled',
            scope: 'project',
            agentId,
          });
          if (!resp.success) {
            toastRef.current.error(resp.error || t('plugins.errors.toggle'));
            return;
          }
        }
        await refreshConfig();
        await loadPlugins();
        window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED));
      } catch {
        toastRef.current.error(t('plugins.errors.toggle'));
      }
    },
    [loadPlugins, refreshConfig, t],
  );

  const handleUninstall = useCallback(
    async (plugin: UnifiedPluginView) => {
      if (plugin.protected) return;
      markBusy(plugin.id, true);
      try {
        if (plugin.id.startsWith('plugin:')) {
          const rawId = plugin.id.slice('plugin:'.length);
          const resp = await apiPostJson<{ success: boolean; error?: string }>(
            '/api/cc-plugin/uninstall',
            { id: rawId },
          );
          if (!resp.success) throw new Error(resp.error || t('plugins.errors.uninstall'));
        } else if (plugin.id.startsWith('mcp:')) {
          const mcpId = plugin.id.slice('mcp:'.length);
          await apiFetch('/api/mcp/oauth/token', {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ serverId: mcpId }),
          }).catch(() => {});
          await deleteCustomMcpServer(mcpId);
        } else if (plugin.id.startsWith('skill:')) {
          const skillName = plugin.id.slice('skill:'.length);
          const resp = await apiFetch(
            `/api/skill/${encodeURIComponent(skillName)}?scope=user`,
            { method: 'DELETE' },
          );
          if (!resp.ok) throw new Error(t('plugins.errors.uninstall'));
        } else {
          throw new Error(t('plugins.errors.uninstall'));
        }
        setSelectedPluginId((prev) => (prev === plugin.id ? null : prev));
        toastRef.current.success(t('plugins.toasts.uninstalled', { name: plugin.name }));
        await refreshConfig();
        await loadPlugins();
      } catch (err) {
        toastRef.current.error(
          err instanceof Error ? err.message : t('plugins.errors.uninstall'),
        );
      } finally {
        markBusy(plugin.id, false);
      }
    },
    [loadPlugins, markBusy, refreshConfig, t],
  );

  const installedCount = enrichedPlugins.length;
  const activeSearchQuery = view === 'team' ? teamSearchQuery : orgSearchQuery;
  const searchPlaceholder =
    view === 'team'
      ? t('plugins.hub.searchTeamPlaceholder')
      : t('plugins.hub.searchOrgPlaceholder');

  const renderPluginCard = (plugin: UnifiedPluginView, showOfficialBadge = false) => {
    const isDisabled = !plugin.enabled;
    const needsConfig = plugin.status === 'needs_config';
    const hasError = plugin.status === 'error';
    return (
      <div
        key={plugin.id}
        role="button"
        tabIndex={0}
        data-plugin-card={plugin.id}
        onClick={() => setSelectedPluginId(plugin.id)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setSelectedPluginId(plugin.id);
          }
        }}
        className={`group flex cursor-pointer items-center gap-3 rounded-xl bg-[var(--paper-elevated)] px-3.5 py-3 transition-shadow hover:shadow-sm ${
          isDisabled ? 'opacity-65' : ''
        }`}
      >
        <PluginAvatar plugin={plugin} size="sm" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <h3 className="truncate text-sm font-semibold text-[var(--ink)]">{plugin.name}</h3>
            {showOfficialBadge && (
              <span className="shrink-0 rounded-full bg-[var(--paper-inset)] px-2 py-0.5 text-xs font-medium text-[var(--ink-muted)]">
                {t('plugins.hub.officialBadge')}
              </span>
            )}
            <span
              data-plugin-status-dot={plugin.status}
              className={`h-2 w-2 shrink-0 rounded-full ${PLUGIN_STATUS_DOT_CLASS[plugin.status]}`}
              aria-hidden="true"
            />
            {needsConfig && (
              <span className="shrink-0 text-xs font-medium text-[var(--warning)]">
                {t('plugins.hub.status.needsConfig')}
              </span>
            )}
            {hasError && (
              <span className="shrink-0 text-xs font-medium text-[var(--error)]">
                {t('plugins.hub.status.error')}
              </span>
            )}
          </div>
          <p className="mt-0.5 truncate text-xs text-[var(--ink-muted)]">
            {plugin.description || t('plugins.card.noDescription')}
          </p>
        </div>
        <PluginSwitch
          checked={plugin.enabled}
          disabled={busyIds.has(plugin.id)}
          ariaLabel={t('plugins.hub.togglePluginAria', { name: plugin.name })}
          onChange={(next) => void handleToggleGlobal(plugin, next)}
        />
      </div>
    );
  };

  return (
    <div className="min-h-full" data-plugins-hub-page>
      {/* Sticky minimalist top bar — zero redundant subtitle / prose */}
      <div
        className="sticky top-0 z-20 border-b border-[var(--line)] bg-[var(--paper)]/95 backdrop-blur-sm"
        data-plugins-hub-topbar
      >
        <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-3 px-8 py-3.5">
          {/* Top-level segmented switch: 团队插件 (N) | 组织插件 (M) */}
          <div
            role="tablist"
            aria-label={t('plugins.hub.tabsAria')}
            className="inline-flex items-center rounded-lg bg-[var(--paper-inset)] p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={view === 'team'}
              data-plugins-hub-tab="team"
              onClick={() => setView('team')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
                view === 'team'
                  ? 'bg-[var(--paper-elevated)] text-[var(--ink)] shadow-sm'
                  : 'text-[var(--ink-muted)] hover:text-[var(--ink)]'
              }`}
            >
              <span>{t('plugins.hub.tabs.team')}</span>
              <span className="text-xs tabular-nums text-[var(--ink-muted)]">
                {installedCount}
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'org'}
              data-plugins-hub-tab="org"
              onClick={() => setView('org')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
                view === 'org'
                  ? 'bg-[var(--paper-elevated)] text-[var(--ink)] shadow-sm'
                  : 'text-[var(--ink-muted)] hover:text-[var(--ink)]'
              }`}
            >
              <span>{t('plugins.hub.tabs.org')}</span>
              {orgPluginCount !== null && orgPluginCount > 0 && (
                <span className="text-xs tabular-nums text-[var(--ink-muted)]">
                  {orgPluginCount}
                </span>
              )}
            </button>
          </div>

          {/* Search + primary "+ 添加" dropdown (team tab only) */}
          <div className="flex items-center gap-2">
            <div className="relative">
              <SearchIcon
                aria-hidden="true"
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]"
              />
              <input
                type="search"
                value={activeSearchQuery}
                onChange={(e) => {
                  if (view === 'team') setTeamSearchQuery(e.target.value);
                  else setOrgSearchQuery(e.target.value);
                }}
                placeholder={searchPlaceholder}
                aria-label={searchPlaceholder}
                className="h-8 w-48 rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] pl-8 pr-3 text-sm text-[var(--ink)] placeholder:text-[var(--ink-muted)] focus:border-[var(--accent)] focus:outline-none sm:w-56"
              />
            </div>

            {view === 'team' && (
              <>
                <button
                  ref={addButtonRef}
                  type="button"
                  aria-expanded={showAddMenu}
                  aria-haspopup="menu"
                  onClick={(e) => {
                    e.stopPropagation();
                    setShowAddMenu((open) => !open);
                  }}
                  className="inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg bg-[var(--button-primary-bg)] px-3 text-sm font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)]"
                >
                  <PlusIcon className="h-3.5 w-3.5" />
                  <span>{t('plugins.hub.addButton')}</span>
                  <ChevronDownIcon className="h-3 w-3 opacity-80" />
                </button>

                <Popover
                  open={showAddMenu}
                  onClose={() => setShowAddMenu(false)}
                  anchorRef={addButtonRef}
                  placement="bottom-end"
                  className="w-56 p-1"
                >
                  <div role="menu" className="space-y-0.5">
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowAddMenu(false);
                        setAddDialogMode('url');
                      }}
                      className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)]"
                    >
                      <LinkIcon className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />
                      <span className="truncate">{t('plugins.hub.addMenu.fromUrl')}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowAddMenu(false);
                        setAddDialogMode('local');
                      }}
                      className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)]"
                    >
                      <FolderUpIcon className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />
                      <span className="truncate">{t('plugins.hub.addMenu.fromLocal')}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowAddMenu(false);
                        onAddCustomMcp();
                      }}
                      className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)]"
                    >
                      <PlugIcon className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />
                      <span className="truncate">{t('plugins.hub.addMenu.customService')}</span>
                    </button>
                  </div>
                </Popover>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Main Content */}
      <div className="mx-auto max-w-4xl px-8 py-6">
        {view === 'team' ? (
          <div className="space-y-4">
              {/* Compact Secondary Category Filter Pills */}
              <div
                className="flex flex-wrap items-center gap-2"
                role="tablist"
                aria-label={t('plugins.hub.categories.aria')}
                data-plugins-category-filter
              >
                {(
                  [
                    { id: 'all' as const, label: t('plugins.hub.categories.all') },
                    ...(systemPlugin
                      ? [{ id: 'system' as const, label: `${t('plugins.hub.categories.system')} · 1` }]
                      : []),
                    {
                      id: 'bots' as const,
                      label:
                        configuredBotsCount > 0
                          ? `${t('plugins.hub.categories.bots')} · ${configuredBotsCount}`
                          : t('plugins.hub.categories.bots'),
                    },
                    {
                      id: 'official' as const,
                      label:
                        officialPlugins.length > 0
                          ? `${t('plugins.hub.categories.official')} · ${officialPlugins.length}`
                          : t('plugins.hub.categories.official'),
                    },
                    {
                      id: 'extensions' as const,
                      label:
                        extensionPlugins.length > 0
                          ? `${t('plugins.hub.categories.extensions')} · ${extensionPlugins.length}`
                          : t('plugins.hub.categories.extensions'),
                    },
                    {
                      id: 'discover' as const,
                      label: t('plugins.hub.categories.discover'),
                    },
                  ] as const
                ).map((item) => {
                  const active = category === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setCategory(item.id)}
                      data-plugins-category={item.id}
                      className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                        active
                          ? 'border-[var(--ink)] bg-[var(--ink)] text-[var(--paper)]'
                          : 'border-[var(--line)] bg-[var(--paper-elevated)] text-[var(--ink-secondary)] hover:border-[var(--line-strong)] hover:text-[var(--ink)]'
                      }`}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>

              {showDiscoverSection ? (
                <PluginMarketplaceSection
                  compact
                  searchQuery={teamSearchQuery}
                  onCatalogChanged={() => void loadPlugins()}
                />
              ) : (
                <>
                  {/* Pinned AgenTeam System Plugin Card */}
              {showSystemPlugin && systemPlugin && (
                <section
                  data-plugin-card="agenteam"
                  onClick={() => setSelectedPluginId(systemPlugin.id)}
                  className="cursor-pointer rounded-xl bg-[var(--paper-elevated)] p-4 transition-shadow hover:shadow-sm"
                >
                  <div className="flex items-center gap-3">
                    <PluginAvatar plugin={systemPlugin} size="sm" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <h2 className="truncate text-lg font-semibold text-[var(--ink)]">
                          {systemPlugin.name}
                        </h2>
                        <span className="shrink-0 rounded-full bg-[var(--paper-inset)] px-2 py-0.5 text-xs font-medium text-[var(--ink-muted)]">
                          {t('plugins.hub.systemBadge')}
                        </span>
                        <span
                          className={`h-2 w-2 shrink-0 rounded-full ${PLUGIN_STATUS_DOT_CLASS[systemPlugin.status]}`}
                          aria-hidden="true"
                        />
                      </div>
                      <p className="mt-0.5 truncate text-xs text-[var(--ink-muted)]">
                        {systemPlugin.description}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedPluginId(systemPlugin.id);
                      }}
                      className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--paper-inset)] px-2.5 py-1.5 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--line)]"
                    >
                      <SlidersIcon className="h-3.5 w-3.5" />
                      {t('plugins.hub.configure')}
                    </button>
                  </div>

                  {/* 4 optional enhancement sub-modules inside the pinned AgenTeam card */}
                  {(systemPlugin.features ?? []).some((f) => !f.locked) && (
                    <div className="mt-3.5 grid grid-cols-2 gap-2 border-t border-[var(--line-subtle)] pt-3">
                      {(systemPlugin.features ?? [])
                        .filter((feature) => !feature.locked)
                        .map((feature) => (
                          <div
                            key={feature.id}
                            id={feature.officialToolId ? `official-tool-${feature.officialToolId}` : undefined}
                            data-agenteam-feature={feature.id}
                            onClick={(e) => e.stopPropagation()}
                            className="flex items-center gap-2.5 rounded-lg bg-[var(--paper)] px-3 py-2"
                          >
                            <FeatureIcon
                              featureId={feature.id}
                              className="h-4 w-4 shrink-0 text-[var(--ink-secondary)]"
                            />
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
                            </div>
                            {feature.configKind && (
                              <button
                                type="button"
                                onClick={() => handleConfigureFeature(feature)}
                                title={t('plugins.hub.configure')}
                                aria-label={t('plugins.hub.configureFeatureAria', { name: feature.name })}
                                className="rounded-md p-1 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
                              >
                                <SlidersIcon className="h-3.5 w-3.5" />
                              </button>
                            )}
                            <PluginSwitch
                              checked={feature.enabled}
                              disabled={busyIds.has(AGENTEAM_SYSTEM_PLUGIN_ID)}
                              ariaLabel={feature.name}
                              onChange={(next) => void handleToggleFeature(feature, next)}
                            />
                          </div>
                        ))}
                    </div>
                  )}
                </section>
              )}

              {/* Chat Bots Section (unified from retired sidebar Bots entry) */}
              {showBotsSection && (
                <section className="space-y-3" data-plugins-bots-section>
                  {category === 'all' && (
                    <h3 className="text-sm font-semibold text-[var(--ink)]">
                      {t('plugins.hub.categories.bots')}
                    </h3>
                  )}
                  <BotsManagementSection embedded />
                </section>
              )}

              {/* Official Plugins Section */}
              {showOfficialSection && filteredOfficialPlugins.length > 0 && (
                <section className="space-y-3" data-plugins-official-section>
                  {category === 'all' && (
                    <h3 className="text-sm font-semibold text-[var(--ink)]">
                      {t('plugins.hub.categories.official')}
                    </h3>
                  )}
                  <div className="grid grid-cols-2 gap-3" data-plugins-grid="official">
                    {filteredOfficialPlugins.map((plugin) => renderPluginCard(plugin, true))}
                  </div>
                </section>
              )}

              {/* Community & Custom Extensions Section */}
              {showExtensionsSection && filteredExtensionPlugins.length > 0 && (
                <section className="space-y-3" data-plugins-extensions-section>
                  {category === 'all' && (
                    <h3 className="text-sm font-semibold text-[var(--ink)]">
                      {t('plugins.hub.categories.extensions')}
                    </h3>
                  )}
                  <div className="grid grid-cols-2 gap-3" data-plugins-grid="extensions">
                    {filteredExtensionPlugins.map((plugin) => renderPluginCard(plugin, false))}
                  </div>
                </section>
              )}

              {/* Empty state when active team filter/search has no matching cards */}
              {!showSystemPlugin &&
                !showBotsSection &&
                !(showOfficialSection && filteredOfficialPlugins.length > 0) &&
                !(showExtensionsSection && filteredExtensionPlugins.length > 0) && (
                  <div className="rounded-xl bg-[var(--paper-elevated)] px-4 py-10 text-center text-sm text-[var(--ink-muted)]">
                    {t('plugins.hub.emptySearch')}
                  </div>
                )}
                </>
              )}
            </div>
        ) : (
          <OrgPluginsSection
            searchQuery={orgSearchQuery}
            installedPlugins={enrichedPlugins}
            busyIds={busyIds}
            onTogglePlugin={handleToggleGlobal}
            onPluginCatalogChanged={() => {
              void refreshConfig();
              void loadPlugins();
            }}
            onOrgPluginCountChange={setOrgPluginCount}
          />
        )}
      </div>

      {/* Right-side Detail & Configuration Drawer */}
      {selectedPlugin && (
        <PluginDetailDrawer
          plugin={selectedPlugin}
          workspaces={workspaces}
          mcpServers={mcpServers}
          browserResourceStatus={browserResourceStatus}
          busy={busyIds.has(selectedPlugin.id)}
          onClose={() => setSelectedPluginId(null)}
          onToggleGlobal={handleToggleGlobal}
          onToggleFeature={handleToggleFeature}
          onConfigureFeature={handleConfigureFeature}
          onSetWorkspaceOverride={handleSetWorkspaceOverride}
          onInstallBrowserResource={onInstallBrowserResource}
          onMailAccountsChanged={() => {
            void refreshConfig();
            void loadPlugins();
          }}
          onEditMcp={onEditMcp}
          onUninstall={handleUninstall}
        />
      )}

      {/* Install from URL / GitHub or Local folder/archive */}
      {addDialogMode && (
        <PluginInstallDialog
          titleOverride={
            addDialogMode === 'local'
              ? t('plugins.hub.addMenu.fromLocal')
              : t('plugins.hub.addMenu.fromUrl')
          }
          placeholderOverride={
            addDialogMode === 'local'
              ? t('plugins.hub.localSourcePlaceholder')
              : undefined
          }
          onClose={() => setAddDialogMode(null)}
          onInstalled={() => {
            setAddDialogMode(null);
            void refreshConfig();
            void loadPlugins();
          }}
        />
      )}
    </div>
  );
}
