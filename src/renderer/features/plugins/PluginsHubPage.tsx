import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  ChevronDownIcon,
  FolderUpIcon,
  LinkIcon,
  LoaderIcon,
  PlugIcon,
  PlusIcon,
  SearchIcon,
} from '@/components/icons';
import { Popover } from '@/components/ui/Popover';
import { PluginInstallDialog } from '@/components/GlobalPluginsPanel';
import {
  MarketplaceDialogs,
  useMarketplaceCatalog,
} from '@/components/PluginMarketplaceSection';
import {
  BUILTIN_BOT_PLATFORM_COUNT,
  matchesBotPlatformSearch,
} from '@/components/ImSettings/BotPlatformRegistry';
import { useToast } from '@/components/Toast';
import { useConfig } from '@/hooks/useConfig';
import {
  clearProjectPluginOverride,
  fetchUnifiedPlugins,
  setSkillDisableModelInvocation,
  toggleUnifiedPlugin,
} from '@/api/unifiedPlugins';
import { apiFetch, apiPostJson } from '@/api/apiFetch';
import { deleteCustomMcpServer } from '@/config/services/mcpService';
import type { McpServerDefinition } from '@/config/types';
import {
  marketplaceMcpServerId,
  type MarketplacePlugin,
} from '@/plugin-marketplace/catalog';
import {
  isBrowserResourceReady,
  type BrowserResourceStatus,
} from '../../../shared/browserTools';
import {
  isToggleableOfficialToolId,
  type OfficialToolId,
} from '../../../shared/official-tools';
import {
  AGENTEAM_CORE_FEATURE_SPECS,
  AGENTEAM_OPTIONAL_FEATURE_SPECS,
  AGENTEAM_SYSTEM_PLUGIN_ID,
  OFFICIAL_BROWSER_PLUGIN_ID,
  OFFICIAL_PLUGIN_SPECS,
  resolveUnifiedPluginDisplayStatus,
  type PluginStatus,
  type UnifiedPluginFeature,
  type UnifiedPluginView,
} from '../../../shared/unifiedPlugin';
import {
  isProjectArchived,
  isProjectVisibleToUser,
} from '../../../shared/config-types';
import { CUSTOM_EVENTS } from '../../../shared/constants';
import {
  OfficialPluginIcon,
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
  HUB_ACCOUNT_CHANGED_EVENT,
  HUB_SKILLS_CHANGED_EVENT,
  installHubSkill,
  isHubAccountError,
  syncHubSkills,
  type HubAccountStatus,
  type HubSkillsState,
} from '@/config/services/hubAccountService';
import { isTauriEnvironment } from '@/utils/browserMock';
import { listenWithCleanup } from '@/utils/tauriListen';
import {
  filterOrgExclusiveSkills,
  getHubSkillTitle,
  hubSkillErrorKey,
  OrgPluginsSection,
  type OrgHubSkill,
} from './OrgPluginsSection';

type HubView = 'team' | 'org';

export type ActivePluginHubCategory = 'all' | 'bots' | 'official' | 'community';

/**
 * Legacy category identifiers (`system`, `extensions`, `discover`) remain accepted
 * by `initialCategory` and map smoothly onto the unified 4-category Scheme B model.
 */
export type PluginHubCategory =
  | ActivePluginHubCategory
  | 'system'
  | 'extensions'
  | 'discover';

export function normalizePluginHubCategory(
  category?: PluginHubCategory,
): ActivePluginHubCategory {
  if (!category || category === 'all') return 'all';
  if (category === 'bots') return 'bots';
  if (category === 'official' || category === 'system') return 'official';
  return 'community';
}

/**
 * Identifies organization-exclusive plugins using both local offline metadata
 * (`origin === 'organization'` / `developerMeta.source === 'hub-org'`) and
 * the online Hub catalog (`orgSkillNames`), so they never leak into the
 * Team -> Community plugins section.
 */
export function isOrganizationPlugin(
  plugin: UnifiedPluginView,
  orgSkillNames: ReadonlySet<string>,
): boolean {
  if (plugin.origin === 'organization') return true;
  if (plugin.developerMeta?.source === 'hub-org') return true;
  if (plugin.id.startsWith('skill:')) {
    const skillName = plugin.id.slice('skill:'.length);
    if (orgSkillNames.has(skillName)) return true;
  }
  if (
    plugin.developerMeta?.wrapperKind === 'single-skill' &&
    plugin.capabilities.skills.some((name) => orgSkillNames.has(name))
  ) {
    return true;
  }
  return false;
}

/**
 * A Hub catalog entry is a public official plugin only when the catalog says
 * so: `visibility: "public"`, or an explicit `team: null` / `teamId: null` on
 * older payloads. Entries whose ownership is unknown stay out of the Team tab
 * so an organization-exclusive plugin can never leak into it.
 */
export function isPublicHubSkill(skill: OrgHubSkill): boolean {
  if (skill.visibility === 'public') return true;
  if (skill.visibility === 'team') return false;
  if (Object.prototype.hasOwnProperty.call(skill, 'team')) return skill.team === null;
  if (Object.prototype.hasOwnProperty.call(skill, 'teamId')) return skill.teamId === null;
  return false;
}

type AddDialogMode = null | 'url' | 'local';

export interface PluginsHubPageProps {
  initialCategory?: PluginHubCategory;
  navigationNonce?: number;
  mcpServers: McpServerDefinition[];
  officialEnabledIds: OfficialToolId[];
  officialToolNeedsConfig?: Partial<Record<OfficialToolId, boolean>>;
  browserResourceStatus?: BrowserResourceStatus | null;
  /** Set synchronously when the install click starts, before Rust reports. */
  browserResourceInstalling?: boolean;
  onAddCustomMcp: () => void;
  onEditMcp: (server: McpServerDefinition) => void;
  onToggleOfficialTool?: (toolId: OfficialToolId, enabled: boolean) => void | Promise<void>;
  onOpenOfficialToolSettings?: (toolId: OfficialToolId) => void;
  onInstallBrowserResource?: () => void;
  onNavigateSettingsSection?: (section: 'knowledge') => void;
}

const BUILTIN_BOT_SEARCH_ITEMS: ReadonlyArray<{ key: string; name: string }> = [
  { key: 'openclaw-weixin', name: '微信' },
  { key: 'openclaw-lark', name: '飞书' },
  { key: 'wecom-openclaw-plugin', name: '企业微信' },
  { key: 'dingtalk', name: '钉钉' },
  { key: 'qqbot', name: 'QQ 机器人' },
  { key: 'telegram', name: 'Telegram' },
];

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

function statusTextForPlugin(
  status: PluginStatus,
  t: (key: string) => string,
): string {
  if (status === 'needs_config') return t('plugins.hub.status.needsConfig');
  if (status === 'error') return t('plugins.hub.status.error');
  if (status === 'disabled') return t('plugins.hub.status.disabled');
  return t('plugins.hub.status.enabled');
}

export function PluginsHubPage({
  initialCategory,
  navigationNonce,
  mcpServers,
  officialEnabledIds,
  officialToolNeedsConfig,
  browserResourceStatus,
  browserResourceInstalling = false,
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
  const [category, setCategory] = useState<ActivePluginHubCategory>(() =>
    normalizePluginHubCategory(initialCategory),
  );
  const [teamSearchQuery, setTeamSearchQuery] = useState('');
  const [orgSearchQuery, setOrgSearchQuery] = useState('');
  const [orgPluginCount, setOrgPluginCount] = useState<number | null>(null);
  const [orgSkillNames, setOrgSkillNames] = useState<ReadonlySet<string>>(() => new Set());
  const [hubSkillsState, setHubSkillsState] = useState<HubSkillsState | null>(null);
  const [hubSignedIn, setHubSignedIn] = useState(false);
  const [installingHubSkill, setInstallingHubSkill] = useState<string | null>(null);
  const hubSyncInFlightRef = useRef(false);

  useEffect(() => {
    if (initialCategory) {
      setView('team');
      setCategory(normalizePluginHubCategory(initialCategory));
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

  // Pre-fetch the Hub catalog on desktop so the topbar badge, the community
  // exclusion filter and the public official plugins in the Team tab all
  // reflect joined organizations and the public catalog immediately.
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    const controller = new AbortController();
    let latestTeams: NonNullable<HubAccountStatus['teams']> = [];
    let latestSignedIn = false;

    const applyOrgItems = (skills: readonly OrgHubSkill[], teams: NonNullable<HubAccountStatus['teams']>) => {
      if (controller.signal.aborted) return;
      if (teams.length === 0) {
        setOrgPluginCount(null);
        setOrgSkillNames(new Set());
        return;
      }
      const orgItems = filterOrgExclusiveSkills(skills, teams);
      setOrgPluginCount(orgItems.length);
      setOrgSkillNames(new Set(orgItems.map((item) => item.skill.name)));
    };

    const applyHubCatalog = async () => {
      if (!latestSignedIn) {
        if (!controller.signal.aborted) setHubSkillsState(null);
        return;
      }
      try {
        const state = await getHubSkillsState();
        if (controller.signal.aborted) return;
        setHubSkillsState(state);
        if (state.checkedAt === null && !hubSyncInFlightRef.current) {
          hubSyncInFlightRef.current = true;
          try {
            const synced = await syncHubSkills();
            if (!controller.signal.aborted) setHubSkillsState(synced);
          } catch {
            // Cached catalog stays on screen; install actions surface their own errors.
          } finally {
            hubSyncInFlightRef.current = false;
          }
        }
      } catch {
        if (!controller.signal.aborted) setHubSkillsState(null);
      }
    };

    const applyAccount = async (account: HubAccountStatus) => {
      if (controller.signal.aborted) return;
      latestSignedIn = account.state === 'signedIn';
      latestTeams = latestSignedIn ? (account.teams ?? []) : [];
      setHubSignedIn(latestSignedIn);
      if (latestTeams.length === 0) {
        applyOrgItems([], []);
      } else {
        try {
          const state = await getHubSkillsState();
          applyOrgItems((state.skills ?? []) as OrgHubSkill[], latestTeams);
        } catch {
          // Non-blocking badge/filter hint; offline local metadata still filters org plugins.
        }
      }
      await applyHubCatalog();
    };

    void (async () => {
      await listenWithCleanup<HubAccountStatus>(
        HUB_ACCOUNT_CHANGED_EVENT,
        (event) => {
          if (controller.signal.aborted) return;
          void applyAccount(event.payload);
        },
        controller.signal,
      ).catch(() => {});

      await listenWithCleanup<HubSkillsState>(
        HUB_SKILLS_CHANGED_EVENT,
        (event) => {
          if (controller.signal.aborted) return;
          setHubSkillsState(event.payload);
          applyOrgItems((event.payload.skills ?? []) as OrgHubSkill[], latestTeams);
        },
        controller.signal,
      ).catch(() => {});

      if (!controller.signal.aborted) {
        try {
          await applyAccount(await getHubAccountStatus());
        } catch {
          // Non-blocking badge/filter hint; offline local metadata still filters org plugins.
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, []);

  const browserResourceReady = isBrowserResourceReady(browserResourceStatus);

  // Names of every public Skill the signed-in Hub catalog offers. Installed
  // copies are tagged as public official plugins so cards and the drawer use
  // the AgenTeam family-stamp icon even when the local SKILL.md predates the
  // `visibility` frontmatter field.
  const publicHubCatalogSkillNames = useMemo(() => {
    const names = new Set<string>();
    for (const skill of hubSkillsState?.skills ?? []) {
      if (isPublicHubSkill(skill as OrgHubSkill)) names.add(skill.name);
    }
    return names;
  }, [hubSkillsState]);

  // Synchronize official tool enabled state from config into the AgenTeam system plugin
  // so toggling Vision / Speech / Knowledge reflects immediately. Every plugin
  // derives its status from the same shared readiness policy the composer
  // popover uses, so `needs_config` never differs across entry points.
  const enrichedPlugins = useMemo(() => {
    const enabledOfficial = new Set(officialEnabledIds);
    return plugins.map((plugin) => {
      let next = plugin;
      if (plugin.id !== AGENTEAM_SYSTEM_PLUGIN_ID) {
        const nextStatus = resolveUnifiedPluginDisplayStatus(plugin, {
          enabled: plugin.effectiveEnabled,
          browserResourceReady: browserResourceStatus != null ? browserResourceReady : null,
        });
        if (nextStatus !== plugin.status) next = { ...plugin, status: nextStatus };
      } else if (plugin.id === AGENTEAM_SYSTEM_PLUGIN_ID && plugin.features) {
        const features = plugin.features.map((feature) => {
          if (feature.id === 'authoring') {
            return {
              ...feature,
              name: t('plugins.authoring.name'),
              description: t('plugins.authoring.description'),
            };
          }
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
        next = { ...plugin, features };
      }

      const skillName = next.id.startsWith('skill:') ? next.id.slice('skill:'.length) : null;
      if (skillName && publicHubCatalogSkillNames.has(skillName)) {
        next = {
          ...next,
          developerMeta: {
            ...(next.developerMeta ?? { wrapperKind: 'single-skill' }),
            hubVisibility: 'public',
          },
        };
      }
      return next;
    });
  }, [
    browserResourceReady,
    browserResourceStatus,
    officialEnabledIds,
    officialToolNeedsConfig,
    plugins,
    publicHubCatalogSkillNames,
    t,
  ]);

  const marketplace = useMarketplaceCatalog({
    searchQuery: teamSearchQuery,
    onCatalogChanged: () => void loadPlugins(),
  });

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

  // Installed plugins indexed by Skill name so a public Hub entry can reuse the
  // local plugin card (switch, detail drawer) instead of rendering a duplicate.
  const localPluginBySkillName = useMemo(() => {
    const map = new Map<string, UnifiedPluginView>();
    for (const plugin of enrichedPlugins) {
      if (plugin.id.startsWith('skill:')) {
        map.set(plugin.id.slice('skill:'.length), plugin);
      }
      for (const skillName of plugin.capabilities.skills) {
        if (!map.has(skillName)) map.set(skillName, plugin);
      }
    }
    return map;
  }, [enrichedPlugins]);

  const publicHubPlugins = useMemo<OrgHubSkill[]>(() => {
    if (!hubSignedIn || !hubSkillsState) return [];
    return (hubSkillsState.skills ?? [])
      .filter((skill) => {
        const hubSkill = skill as OrgHubSkill;
        if (!isPublicHubSkill(hubSkill)) return false;
        if (hubSkill.status === 'notInCatalog') return false;
        if (orgSkillNames.has(hubSkill.name)) return false;
        const localPlugin = localPluginBySkillName.get(hubSkill.name);
        // Already shipped inside a built-in official plugin: nothing to install.
        if (localPlugin && (localPlugin.category === 'official' || localPlugin.origin === 'official')) {
          return false;
        }
        return true;
      })
      .map((skill) => skill as OrgHubSkill);
  }, [hubSignedIn, hubSkillsState, localPluginBySkillName, orgSkillNames]);

  const publicHubSkillNames = useMemo(
    () => new Set(publicHubPlugins.map((skill) => skill.name)),
    [publicHubPlugins],
  );

  const extensionPlugins = useMemo(
    () =>
      regularPlugins.filter(
        (p) =>
          (p.category === 'community' || p.category === 'custom') &&
          !isOrganizationPlugin(p, orgSkillNames) &&
          // Public Hub plugins are rendered in the Official grid; never twice.
          !p.capabilities.skills.some((skillName) => publicHubSkillNames.has(skillName)),
      ),
    [orgSkillNames, publicHubSkillNames, regularPlugins],
  );

  const matchesSearch = useCallback(
    (plugin: UnifiedPluginView) => {
      if (!normalizedQuery) return true;
      if (
        plugin.name.toLowerCase().includes(normalizedQuery) ||
        plugin.description.toLowerCase().includes(normalizedQuery) ||
        plugin.id.toLowerCase().includes(normalizedQuery)
      ) {
        return true;
      }
      if (plugin.id === AGENTEAM_SYSTEM_PLUGIN_ID) {
        if (t('plugins.hub.coreName').toLowerCase().includes(normalizedQuery)) return true;
        return (plugin.features ?? []).some(
          (feature) =>
            feature.name.toLowerCase().includes(normalizedQuery) ||
            feature.description.toLowerCase().includes(normalizedQuery),
        );
      }
      return false;
    },
    [normalizedQuery, t],
  );

  // Unified AgenTeam Official category = AgenTeam Core card first + standalone official plugins.
  const allOfficialEntries = useMemo(
    () => (systemPlugin ? [systemPlugin, ...officialPlugins] : officialPlugins),
    [officialPlugins, systemPlugin],
  );

  const filteredOfficialEntries = useMemo(
    () => allOfficialEntries.filter(matchesSearch),
    [allOfficialEntries, matchesSearch],
  );

  const filteredPublicHubPlugins = useMemo(() => {
    if (!normalizedQuery) return publicHubPlugins;
    return publicHubPlugins.filter(
      (skill) =>
        getHubSkillTitle(skill).toLowerCase().includes(normalizedQuery) ||
        skill.name.toLowerCase().includes(normalizedQuery) ||
        skill.description.toLowerCase().includes(normalizedQuery),
    );
  }, [normalizedQuery, publicHubPlugins]);

  // Community category = installed community/custom plugins first + uninstalled built-in Marketplace connectors (deduplicated).
  const installedMarketplaceMcpIds = useMemo(() => {
    const ids = new Set<string>(marketplace.installedIds);
    for (const plugin of extensionPlugins) {
      if (plugin.id.startsWith('mcp:')) ids.add(plugin.id.slice('mcp:'.length));
      for (const mcpId of plugin.capabilities.mcpServers) ids.add(mcpId);
    }
    return ids;
  }, [extensionPlugins, marketplace.installedIds]);

  const filteredInstalledCommunity = useMemo(
    () => extensionPlugins.filter(matchesSearch),
    [extensionPlugins, matchesSearch],
  );

  const filteredUninstalledMarketplace = useMemo(
    () =>
      marketplace.visiblePlugins.filter(
        (plugin) => !installedMarketplaceMcpIds.has(marketplaceMcpServerId(plugin.name)),
      ),
    [installedMarketplaceMcpIds, marketplace.visiblePlugins],
  );

  // Tab counts describe the whole catalog, independent of the search query.
  const totalCommunityCount = useMemo(() => {
    let uninstalledTotal = 0;
    for (const plugin of marketplace.allPlugins) {
      if (!installedMarketplaceMcpIds.has(marketplaceMcpServerId(plugin.name))) {
        uninstalledTotal += 1;
      }
    }
    return extensionPlugins.length + uninstalledTotal;
  }, [extensionPlugins.length, installedMarketplaceMcpIds, marketplace.allPlugins]);

  const matchingBuiltinBotsCount = useMemo(() => {
    if (!normalizedQuery) return BUILTIN_BOT_PLATFORM_COUNT;
    return BUILTIN_BOT_SEARCH_ITEMS.filter((item) =>
      matchesBotPlatformSearch(item.key, item.name, teamSearchQuery),
    ).length;
  }, [normalizedQuery, teamSearchQuery]);

  const showBotsSection =
    (category === 'all' || category === 'bots') &&
    (!normalizedQuery || matchingBuiltinBotsCount > 0);
  const showOfficialSection =
    (category === 'all' || category === 'official') &&
    (filteredOfficialEntries.length > 0 || filteredPublicHubPlugins.length > 0);
  const showCommunitySection =
    (category === 'all' || category === 'community') &&
    (filteredInstalledCommunity.length > 0 || filteredUninstalledMarketplace.length > 0);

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
      if (plugin.id === AGENTEAM_SYSTEM_PLUGIN_ID) return;
      // Enabling the managed browser before its Chromium kernel exists would
      // persist an unusable plugin. Route that click into the detail drawer and
      // kick off the Rust-owned install instead of silently flipping a switch.
      //
      // Deliberately STOP here: toggling the plugin at install time writes
      // config and makes the server defer an active-session restart, which the
      // user perceives as the app restarting mid-download. The install alone
      // changes nothing the running Session consumes; the switch stays off
      // until the resource is ready and the user enables it on purpose.
      if (
        plugin.id === OFFICIAL_BROWSER_PLUGIN_ID &&
        enabled &&
        !browserResourceReady
      ) {
        setSelectedPluginId(plugin.id);
        if (browserResourceStatus && onInstallBrowserResource) {
          onInstallBrowserResource();
        }
        return;
      }
      // A needs_config plugin must be configured before it can be enabled;
      // route the switch click to the drawer that owns configuration.
      if (plugin.status === 'needs_config') {
        setSelectedPluginId(plugin.id);
        return;
      }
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
    [
      browserResourceReady,
      browserResourceStatus,
      loadPlugins,
      markBusy,
      onInstallBrowserResource,
      refreshConfig,
      t,
    ],
  );

  const handleToggleFeature = useCallback(
    async (feature: UnifiedPluginFeature, enabled: boolean) => {
      if (feature.locked) return;
      // Vision / Speech are backed by `enabledOfficialToolIds` settings, but
      // Knowledge is binding-controlled and never appears in that list. Only
      // delegate toggleable official tools; everything else goes through the
      // unified plugin toggle so the switch is not a silent no-op.
      if (
        isToggleableOfficialToolId(feature.officialToolId) &&
        onToggleOfficialTool
      ) {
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

  const handleToggleDisableModelInvocation = useCallback(
    async (plugin: UnifiedPluginView, disableModelInvocation: boolean) => {
      markBusy(plugin.id, true);
      try {
        const resp = await setSkillDisableModelInvocation({
          pluginId: plugin.id,
          disableModelInvocation,
        });
        if (!resp.success) {
          toastRef.current.error(resp.error || t('plugins.errors.toggle'));
          return;
        }
        await loadPlugins();
      } catch {
        toastRef.current.error(t('plugins.errors.toggle'));
      } finally {
        markBusy(plugin.id, false);
      }
    },
    [loadPlugins, markBusy, t],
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
        // Knowledge bases are managed on the Launcher's Knowledge page, not in
        // Settings; `knowledge` is handled by the app-level OPEN_SETTINGS
        // listener which focuses the Launcher in knowledge mode. Close the
        // drawer first: it is portaled to <body>, so leaving it open would
        // float a stale drawer over the page we just navigated to.
        setSelectedPluginId(null);
        if (onNavigateSettingsSection) {
          onNavigateSettingsSection('knowledge');
        } else {
          window.dispatchEvent(
            new CustomEvent(CUSTOM_EVENTS.OPEN_SETTINGS, {
              detail: { section: 'knowledge' },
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

  const handleInstallHubSkill = useCallback(
    async (skill: OrgHubSkill) => {
      if (installingHubSkill !== null) return;
      const title = getHubSkillTitle(skill);
      setInstallingHubSkill(skill.name);
      try {
        const nextState = await installHubSkill(skill.name);
        setHubSkillsState(nextState);
        toastRef.current.success(
          t(
            skill.status === 'updateAvailable'
              ? 'plugins.toasts.updatedHubSkill'
              : 'plugins.toasts.installedHubSkill',
            { name: title },
          ),
        );
        await refreshConfig();
        await loadPlugins();
      } catch (err) {
        toastRef.current.error(
          isHubAccountError(err) ? t(hubSkillErrorKey(err.code)) : t('hubAccount.errors.generic'),
        );
      } finally {
        setInstallingHubSkill(null);
      }
    },
    [installingHubSkill, loadPlugins, refreshConfig, t],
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

  const totalTeamCatalogCount =
    BUILTIN_BOT_PLATFORM_COUNT +
    allOfficialEntries.length +
    publicHubPlugins.length +
    totalCommunityCount;
  const activeSearchQuery = view === 'team' ? teamSearchQuery : orgSearchQuery;
  const searchPlaceholder =
    view === 'team'
      ? t('plugins.hub.searchTeamPlaceholder')
      : t('plugins.hub.searchOrgPlaceholder');

  const coreShortStatus = useMemo(() => {
    const optional = (systemPlugin?.features ?? []).filter((f) => !f.locked);
    if (optional.length === 0) return t('plugins.hub.coreShortStatus');
    const shortNames = optional
      .slice(0, 3)
      .map((f) => f.name.replace(/理解|识别/g, '').trim())
      .filter(Boolean);
    return shortNames.length > 0 ? shortNames.join(' · ') : t('plugins.hub.coreShortStatus');
  }, [systemPlugin?.features, t]);

  const renderUnifiedCard = (plugin: UnifiedPluginView) => {
    const isCore = plugin.id === AGENTEAM_SYSTEM_PLUGIN_ID;
    const isDisabled = !plugin.enabled && !isCore;
    const displayName = isCore ? t('plugins.hub.coreName') : plugin.name;
    const statusLabel = isCore
      ? coreShortStatus
      : statusTextForPlugin(plugin.status, t);

    return (
      <div
        key={plugin.id}
        role="button"
        tabIndex={0}
        data-plugin-card={plugin.id}
        onClick={() => setSelectedPluginId(plugin.id)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setSelectedPluginId(plugin.id);
          }
        }}
        className={`group flex h-16 cursor-pointer items-center justify-between gap-2.5 rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-3 shadow-xs transition-colors hover:border-[var(--line-strong)] ${
          isDisabled ? 'opacity-70' : ''
        }`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <PluginAvatar plugin={plugin} size="sm" />
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-sm font-semibold text-[var(--ink)]">{displayName}</h3>
            <div className="mt-0.5 flex items-center gap-1.5 text-xs text-[var(--ink-muted)]">
              <span
                data-plugin-status-dot={plugin.status}
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${PLUGIN_STATUS_DOT_CLASS[plugin.status]}`}
                aria-hidden="true"
              />
              <span className="truncate">{statusLabel}</span>
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setSelectedPluginId(plugin.id);
            }}
            aria-label={t('plugins.hub.configureFeatureAria', { name: displayName })}
            className="inline-flex h-7 shrink-0 items-center rounded-lg border border-[var(--line-strong)] bg-[var(--paper)] px-2.5 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--accent)] hover:text-[var(--ink)]"
          >
            {t('plugins.hub.configure')}
          </button>
          {isCore ? (
            <span className="shrink-0 px-1 text-xs font-medium text-[var(--ink-subtle)]">
              {t('plugins.hub.builtinBadge')}
            </span>
          ) : (
            <PluginSwitch
              checked={plugin.enabled && plugin.status !== 'needs_config'}
              disabled={busyIds.has(plugin.id)}
              ariaLabel={t('plugins.hub.togglePluginAria', { name: displayName })}
              onChange={(next) => void handleToggleGlobal(plugin, next)}
            />
          )}
        </div>
      </div>
    );
  };

  const renderMarketplaceCard = (plugin: MarketplacePlugin) => {
    const serverId = marketplaceMcpServerId(plugin.name);
    const state = marketplace.stateOf(plugin);
    const busy = marketplace.busy === serverId;
    const isWorking = busy || state === 'connecting';
    const isUnavailable = state === 'unavailable';
    const statusLabel = isWorking
      ? state === 'connecting'
        ? t('plugins.marketplace.state.connecting')
        : t('plugins.marketplace.state.working')
      : isUnavailable
        ? t('plugins.marketplace.state.unavailable')
        : t('plugins.hub.status.notInstalled');

    return (
      <div
        key={`marketplace:${plugin.name}`}
        role="button"
        tabIndex={0}
        data-marketplace-card={plugin.name}
        onClick={() => marketplace.setDetail(plugin)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            marketplace.setDetail(plugin);
          }
        }}
        className="group flex h-16 cursor-pointer items-center justify-between gap-2.5 rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-3 shadow-xs transition-colors hover:border-[var(--line-strong)]"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-md bg-[var(--paper-elevated)] p-1.5 ring-1 ring-[var(--line)]">
            <img
              src={plugin.logoUrl}
              alt=""
              className="h-full w-full object-contain"
              draggable={false}
            />
          </span>
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-sm font-semibold text-[var(--ink)]">{plugin.displayName}</h3>
            <div className="mt-0.5 flex items-center gap-1.5 text-xs text-[var(--ink-muted)]">
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  isWorking ? 'bg-[var(--warning)]' : 'bg-[var(--ink-subtle)]'
                }`}
                aria-hidden="true"
              />
              <span className="truncate">{statusLabel}</span>
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center">
          {isUnavailable ? (
            <span className="px-1 text-xs font-medium text-[var(--ink-subtle)]">
              {t('plugins.marketplace.state.unavailable')}
            </span>
          ) : (
            <button
              type="button"
              disabled={isWorking}
              onClick={(e) => {
                e.stopPropagation();
                void marketplace.install(plugin);
              }}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-[var(--line-strong)] bg-[var(--paper-elevated)] px-2.5 text-xs font-semibold text-[var(--ink)] transition-colors hover:border-[var(--accent)] hover:bg-[var(--accent-warm-subtle)] hover:text-[var(--accent)] disabled:opacity-50"
            >
              {isWorking && <LoaderIcon className="h-3 w-3 animate-spin" />}
              {isWorking
                ? t('plugins.marketplace.state.working')
                : t('plugins.marketplace.actions.install')}
            </button>
          )}
        </div>
      </div>
    );
  };

  const renderPublicHubCard = (skill: OrgHubSkill) => {
    const localPlugin = localPluginBySkillName.get(skill.name);
    const title = getHubSkillTitle(skill);
    const isInstalling = installingHubSkill === skill.name;
    const installsBlocked = installingHubSkill !== null || hubSkillsState?.trustedKeys === false;
    const canUpdate = skill.status === 'updateAvailable';
    const canInstall = skill.status === 'notInstalled' || skill.status === 'conflict';
    const isInstalled = skill.status === 'installed' || canUpdate;
    const version = skill.currentVersion ?? skill.installedVersion;
    const statusLabel = canUpdate
      ? t('plugins.hub.hubSkill.updateAvailable')
      : isInstalled
        ? t('plugins.hub.hubSkill.installed')
        : t('plugins.hub.status.notInstalled');
    const dotStatus: PluginStatus = canUpdate ? 'needs_config' : isInstalled ? 'ready' : 'disabled';
    const openDetail = () => {
      if (localPlugin) setSelectedPluginId(localPlugin.id);
    };

    return (
      <div
        key={`hub:${skill.name}`}
        data-hub-public-plugin-card={skill.name}
        role={localPlugin ? 'button' : undefined}
        tabIndex={localPlugin ? 0 : undefined}
        onClick={localPlugin ? openDetail : undefined}
        onKeyDown={
          localPlugin
            ? (e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  openDetail();
                }
              }
            : undefined
        }
        className={`group flex h-16 items-center justify-between gap-2.5 rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-3 shadow-xs transition-colors hover:border-[var(--line-strong)] ${
          localPlugin ? 'cursor-pointer' : ''
        }`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span data-hub-public-plugin-icon={skill.name}>
            <OfficialPluginIcon pluginId={`skill:${skill.name}`} />
          </span>
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-sm font-semibold text-[var(--ink)]">{title}</h3>
            <div className="mt-0.5 flex items-center gap-1.5 text-xs text-[var(--ink-muted)]">
              <span
                data-plugin-status-dot={dotStatus}
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${PLUGIN_STATUS_DOT_CLASS[dotStatus]}`}
                aria-hidden="true"
              />
              <span className="truncate">
                {version ? `v${version} · ` : ''}
                {statusLabel}
              </span>
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {canInstall && (
            <button
              type="button"
              disabled={installsBlocked}
              aria-label={t('plugins.hub.hubSkill.installNamed', { name: title })}
              onClick={(e) => {
                e.stopPropagation();
                void handleInstallHubSkill(skill);
              }}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-[var(--line-strong)] bg-[var(--paper-elevated)] px-2.5 text-xs font-semibold text-[var(--ink)] transition-colors hover:border-[var(--accent)] hover:bg-[var(--accent-warm-subtle)] hover:text-[var(--accent)] disabled:opacity-50"
            >
              {isInstalling && <LoaderIcon className="h-3 w-3 animate-spin" />}
              {isInstalling
                ? t('plugins.hub.hubSkill.installing')
                : t('plugins.hub.hubSkill.install')}
            </button>
          )}
          {canUpdate && (
            <button
              type="button"
              disabled={installsBlocked}
              aria-label={t('plugins.hub.hubSkill.updateNamed', { name: title })}
              onClick={(e) => {
                e.stopPropagation();
                void handleInstallHubSkill(skill);
              }}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-[var(--line-strong)] bg-[var(--paper-elevated)] px-2.5 text-xs font-medium text-[var(--ink)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-50"
            >
              {isInstalling && <LoaderIcon className="h-3 w-3 animate-spin" />}
              {isInstalling
                ? t('plugins.hub.hubSkill.installing')
                : t('plugins.hub.hubSkill.update')}
            </button>
          )}
          {localPlugin && (
            <PluginSwitch
              checked={localPlugin.enabled}
              disabled={busyIds.has(localPlugin.id)}
              ariaLabel={t('plugins.hub.hubSkill.toggleAria', { name: title })}
              onChange={(next) => void handleToggleGlobal(localPlugin, next)}
            />
          )}
        </div>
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
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-6 py-3.5 sm:px-8">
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
                {totalTeamCatalogCount}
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
      <div className="mx-auto max-w-6xl px-6 py-5 sm:px-8">
        {view === 'team' ? (
          <div className="space-y-6">
            {/* 4-item Team Plugin Secondary Category Filter Pills */}
            <div
              className="flex flex-wrap items-center gap-2"
              role="tablist"
              aria-label={t('plugins.hub.categories.aria')}
              data-plugins-category-filter
            >
              {(
                [
                  { id: 'all' as const, label: t('plugins.hub.categories.all') },
                  { id: 'bots' as const, label: t('plugins.hub.categories.bots') },
                  { id: 'official' as const, label: t('plugins.hub.categories.official') },
                  { id: 'community' as const, label: t('plugins.hub.categories.community') },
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
                        ? 'border-[var(--line-strong)] bg-[var(--paper-elevated)] font-semibold text-[var(--ink)] shadow-xs'
                        : 'border-transparent bg-transparent text-[var(--ink-muted)] hover:border-[var(--line)] hover:bg-[var(--paper-elevated)]/60 hover:text-[var(--ink)]'
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>

            {/* Category 1: IM 聊天机器人 */}
            {showBotsSection && (
              <section className="space-y-3" data-plugins-bots-section>
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-semibold text-[var(--ink)]">
                    {t('plugins.hub.categories.bots')}
                  </h3>
                  <span className="rounded-full bg-[var(--paper-inset)] px-2 py-0.5 text-xs font-medium tabular-nums text-[var(--ink-muted)]">
                    {matchingBuiltinBotsCount}
                  </span>
                </div>
                <BotsManagementSection embedded compactGrid searchQuery={teamSearchQuery} />
              </section>
            )}

            {/* Category 2: AgenTeam 官方插件 (Core + Standalone Official Plugins in unified 3-col grid) */}
            {showOfficialSection && (
              <section className="space-y-3" data-plugins-official-section>
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-semibold text-[var(--ink)]">
                    {t('plugins.hub.categories.official')}
                  </h3>
                  <span className="rounded-full bg-[var(--accent-warm-subtle)] px-2 py-0.5 text-xs font-medium text-[var(--accent)]">
                    {t('plugins.hub.officialBadge')}
                  </span>
                  <span className="rounded-full bg-[var(--paper-inset)] px-2 py-0.5 text-xs font-medium tabular-nums text-[var(--ink-muted)]">
                    {filteredOfficialEntries.length + filteredPublicHubPlugins.length}
                  </span>
                </div>
                <div
                  className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3"
                  data-plugins-grid="official"
                >
                  {filteredOfficialEntries.map((plugin) => renderUnifiedCard(plugin))}
                  {filteredPublicHubPlugins.map((skill) => renderPublicHubCard(skill))}
                </div>
              </section>
            )}

            {/* Category 3: 社区插件 (Installed Extensions + Built-in Marketplace Connectors in unified 3-col grid) */}
            {showCommunitySection && (
              <section className="space-y-3" data-plugins-community-section>
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-semibold text-[var(--ink)]">
                    {t('plugins.hub.categories.community')}
                  </h3>
                  <span className="rounded-full bg-[var(--paper-inset)] px-2 py-0.5 text-xs font-medium tabular-nums text-[var(--ink-muted)]">
                    {filteredInstalledCommunity.length + filteredUninstalledMarketplace.length}
                  </span>
                </div>
                <div
                  className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3"
                  data-plugins-grid="community"
                >
                  {filteredInstalledCommunity.map((plugin) => renderUnifiedCard(plugin))}
                  {filteredUninstalledMarketplace.map((plugin) => renderMarketplaceCard(plugin))}
                </div>
              </section>
            )}

            {/* Empty state when active team filter/search has no matching cards */}
            {!showBotsSection && !showOfficialSection && !showCommunitySection && (
              <div className="rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] px-4 py-10 text-center text-sm text-[var(--ink-muted)]">
                {t('plugins.hub.emptySearch')}
              </div>
            )}
          </div>
        ) : (
          <OrgPluginsSection
            searchQuery={orgSearchQuery}
            installedPlugins={enrichedPlugins}
            busyIds={busyIds}
            onTogglePlugin={handleToggleGlobal}
            onSelectPlugin={(plugin) => setSelectedPluginId(plugin.id)}
            onPluginCatalogChanged={() => {
              void refreshConfig();
              void loadPlugins();
            }}
            onOrgPluginCountChange={setOrgPluginCount}
            onOrgSkillNamesChange={setOrgSkillNames}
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
          browserResourceInstalling={browserResourceInstalling}
          busy={busyIds.has(selectedPlugin.id)}
          onClose={() => setSelectedPluginId(null)}
          onToggleGlobal={handleToggleGlobal}
          onToggleDisableModelInvocation={handleToggleDisableModelInvocation}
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

      {/* Marketplace Detail / Own OAuth App / Uninstall Confirm Dialogs */}
      <MarketplaceDialogs catalog={marketplace} />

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
