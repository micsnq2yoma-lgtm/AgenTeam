import { useAccount } from '@/features/account/useAccount';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';

import {
  BookIcon,
  ChevronRightIcon,
  GridIcon,
  LoaderIcon,
  PlugIcon,
  PluginIcon,
  SearchIcon,
  ShieldCheckIcon,
  TeamIcon,
} from '@/components/icons';
import { Popover } from '@/components/ui/Popover';
import { useToast } from '@/components/Toast';
import { fetchUnifiedPlugins } from '@/api/unifiedPlugins';
import { CUSTOM_EVENTS } from '../../../shared/constants';
import { isLiteraturePluginId } from '../../../shared/literatureConfig';
import {
  OFFICIAL_PLUGIN_SPECS,
  resolvePluginOverrideState,
  type AgentPluginOverrides,
  type UnifiedPluginView,
} from '../../../shared/unifiedPlugin';
import {
  PluginAvatar,
  PluginSwitch,
} from '@/features/plugins/pluginVisuals';
import type { ComposerPluginPickerConfig } from './pluginPickerTypes';

type CategoryId = 'all' | 'official' | 'organization' | 'mcp' | 'community';

interface CategoryDefinition {
  id: CategoryId;
  labelKey: string;
  Icon: typeof GridIcon;
}

const CATEGORIES: readonly CategoryDefinition[] = [
  { id: 'all', labelKey: 'input.pluginPicker.all', Icon: GridIcon },
  { id: 'official', labelKey: 'input.pluginPicker.official', Icon: ShieldCheckIcon },
  { id: 'organization', labelKey: 'input.pluginPicker.organization', Icon: TeamIcon },
  { id: 'mcp', labelKey: 'input.pluginPicker.mcp', Icon: PlugIcon },
  { id: 'community', labelKey: 'input.pluginPicker.community', Icon: PluginIcon },
];

const EMPTY_OVERRIDES: AgentPluginOverrides = {};

function categoryOf(plugin: UnifiedPluginView): Exclude<CategoryId, 'all'> | null {
  // Protected cards (system core, connector-only) have no per-session switch.
  if (plugin.category === 'system' || plugin.origin === 'system-core' || plugin.protected) return null;
  if (
    plugin.category === 'official'
    || plugin.origin === 'official'
    // Public Hub official Skills keep their install provenance but are
    // presented as official plugins (and use the AgenTeam stamp icon).
    || plugin.developerMeta?.hubVisibility === 'public'
    || isLiteraturePluginId(plugin.id)
  ) {
    return 'official';
  }
  if (plugin.origin === 'organization' || plugin.developerMeta?.source === 'hub-org') {
    return 'organization';
  }
  if (
    plugin.developerMeta?.wrapperKind === 'mcp-service'
    || plugin.id.startsWith('mcp:')
    || plugin.capabilities.mcpServers.length > 0
  ) {
    return 'mcp';
  }
  return 'community';
}

function pluginNeedsConfig(plugin: UnifiedPluginView): boolean {
  if (plugin.status === 'needs_config') return true;
  if (plugin.setup?.envFields?.some((field) => !field.configured)) return true;
  if (plugin.setup?.authKind === 'binary_download' && plugin.setup.resourceStatus !== 'installed') {
    return true;
  }
  if (plugin.setup?.authKind === 'mail_accounts' && plugin.setup.oauthConnected === false) {
    return true;
  }
  return false;
}

function overrideKeySet(overrides: AgentPluginOverrides | null | undefined): Set<string> {
  return new Set([...(overrides?.enabled ?? []), ...(overrides?.disabled ?? [])]);
}

function withOverride(
  current: AgentPluginOverrides,
  pluginId: string,
  enabled: boolean,
): AgentPluginOverrides {
  const enabledIds = new Set(current.enabled ?? []);
  const disabledIds = new Set(current.disabled ?? []);
  if (enabled) {
    enabledIds.add(pluginId);
    disabledIds.delete(pluginId);
  } else {
    disabledIds.add(pluginId);
    enabledIds.delete(pluginId);
  }
  return {
    ...(enabledIds.size > 0 ? { enabled: [...enabledIds] } : {}),
    ...(disabledIds.size > 0 ? { disabled: [...disabledIds] } : {}),
    ...(current.features ? { features: { ...current.features } } : {}),
  };
}

function officialSpecFor(plugin: UnifiedPluginView) {
  return OFFICIAL_PLUGIN_SPECS.find((spec) => spec.id === plugin.id);
}

function isReadOnlyForRuntime(
  plugin: UnifiedPluginView,
  canManageExtensions: boolean,
): boolean {
  if (canManageExtensions) return false;
  const spec = officialSpecFor(plugin);
  return !(
    spec?.officialToolId
    && spec.mcpServerIds.length === 0
    && spec.skills.length === 0
  );
}

/**
 * Session snapshots are additive in the runtime: workspace/team selections
 * are merged with the Session list, never replaced by it. Mirror that union
 * here — a Session entry can turn something on early, while only an explicit
 * `pluginOverrides.disabled` can turn a team-selected plugin off.
 */
function legacySessionState(
  plugin: UnifiedPluginView,
  config: ComposerPluginPickerConfig,
): true | undefined {
  const selections = config.sessionSelections;
  if (!selections) return undefined;
  if (plugin.id.startsWith('plugin:')) {
    const rawId = plugin.id.slice('plugin:'.length);
    return selections.enabledPluginIds?.includes(rawId) ? true : undefined;
  }
  if (plugin.id.startsWith('mcp:')) {
    const mcpId = plugin.id.slice('mcp:'.length);
    return selections.mcpEnabledServers?.includes(mcpId) ? true : undefined;
  }
  const spec = officialSpecFor(plugin);
  if (spec?.officialToolId && selections.enabledOfficialToolIds?.includes(spec.officialToolId)) {
    return true;
  }
  if (spec && spec.mcpServerIds.some((id) => selections.mcpEnabledServers?.includes(id))) {
    return true;
  }
  return undefined;
}

export interface ComposerPluginPickerPopoverProps {
  open: boolean;
  onClose: () => void;
  anchorRef: RefObject<HTMLElement | null>;
  config?: ComposerPluginPickerConfig;
  knowledgeBases?: Array<{ id: string; name: string; description?: string }>;
  sessionKnowledgeBaseIds?: string[];
  onSessionKnowledgeBaseToggle?: (knowledgeBaseId: string, enabled: boolean) => void;
}

export function ComposerPluginPickerPopover({
  open,
  onClose,
  anchorRef,
  config,
  knowledgeBases = [],
  sessionKnowledgeBaseIds = [],
  onSessionKnowledgeBaseToggle,
}: ComposerPluginPickerPopoverProps) {
  const { t } = useTranslation('chat');
  const toast = useToast();
  const [plugins, setPlugins] = useState<UnifiedPluginView[]>([]);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [activeCategory, setActiveCategory] = useState<CategoryId>('all');
  const [search, setSearch] = useState('');
  const [overrides, setOverrides] = useState<AgentPluginOverrides>(
    config?.sessionOverrides ?? EMPTY_OVERRIDES,
  );
  const [pendingId, setPendingId] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const mode = config?.mode ?? 'workspace';
  const agentId = config?.agentId ?? null;
  const workspacePath = config?.workspacePath ?? null;
  const canManageExtensions = config?.canManageExtensions !== false;

  useEffect(() => {
    if (!open) return;
    setOverrides(config?.sessionOverrides ?? EMPTY_OVERRIDES);
    setActiveCategory('all');
    setSearch('');
  }, [open, config?.sessionOverrides]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setLoaded(false);
    setError(null);
    if (!agentId && !workspacePath) {
      setPlugins([]);
      setLoading(false);
      return () => {
        cancelled = true;
      };
    }
    fetchUnifiedPlugins({
      agentId: agentId ?? undefined,
      workspacePath: workspacePath ?? undefined,
    })
      .then((response) => {
        if (cancelled) return;
        if (!response.success || !response.plugins) {
          setError(response.error ?? t('input.pluginPicker.error'));
          setPlugins([]);
          return;
        }
        setPlugins(response.plugins);
        setLoaded(true);
      })
      .catch((reason) => {
        if (cancelled) return;
        setError(reason instanceof Error ? reason.message : t('input.pluginPicker.error'));
        setPlugins([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, agentId, workspacePath, refreshNonce, t]);

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => searchRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const { status: account } = useAccount();
  const visiblePlugins = useMemo(
    () => plugins.filter(plugin => {
      const category = categoryOf(plugin);
      if (category !== 'organization') return category !== null;
      const slug = plugin.developerMeta?.teamSlug;
      return Boolean(slug && account?.state === 'signedIn' && account.teams?.some(team => team.slug === slug));
    }),
    [plugins, account],
  );

  const grouped = useMemo(() => {
    const groups: Record<Exclude<CategoryId, 'all'>, UnifiedPluginView[]> = {
      official: [],
      organization: [],
      mcp: [],
      community: [],
    };
    for (const plugin of visiblePlugins) {
      const category = categoryOf(plugin);
      if (category) groups[category].push(plugin);
    }
    return groups;
  }, [visiblePlugins]);

  const activePlugins = useMemo(() => {
    const base = activeCategory === 'all' ? visiblePlugins : grouped[activeCategory];
    const query = search.trim().toLowerCase();
    if (!query) return base;
    return base.filter((plugin) => (
      plugin.name.toLowerCase().includes(query)
      || plugin.description.toLowerCase().includes(query)
      || plugin.id.toLowerCase().includes(query)
    ));
  }, [activeCategory, grouped, search, visiblePlugins]);

  const enabledCount = useMemo(
    () => visiblePlugins.filter((plugin) => {
      const explicit = resolvePluginOverrideState(plugin.id, overrides);
      if (explicit === 'enabled') return true;
      if (explicit === 'disabled') return false;
      const legacy = legacySessionState(plugin, config ?? { mode });
      if (legacy !== undefined) return legacy;
      return plugin.effectiveEnabled;
    }).length,
    [config, mode, overrides, visiblePlugins],
  );

  const overriddenIds = useMemo(() => overrideKeySet(overrides), [overrides]);

  useEffect(() => {
    if (!open || !loaded || error) return;
    config?.onEnabledCountChange?.(enabledCount);
  }, [config, enabledCount, error, loaded, open]);

  const handleToggle = async (plugin: UnifiedPluginView, enabled: boolean) => {
    if (!config?.onToggle || pendingId) return;
    if (isReadOnlyForRuntime(plugin, canManageExtensions)) return;
    const previous = overrides;
    const optimistic = withOverride(previous, plugin.id, enabled);
    setOverrides(optimistic);
    setPendingId(plugin.id);
    try {
      const result = await config.onToggle(plugin.id, enabled);
      if (!result.ok) {
        setOverrides(previous);
        toast.error(result.error ?? t('input.pluginPicker.toggleFailed'));
        return;
      }
      setOverrides(result.overrides ?? optimistic);
      if (mode === 'workspace') {
        setRefreshNonce((value) => value + 1);
      }
    } catch (reason) {
      setOverrides(previous);
      toast.error(reason instanceof Error ? reason.message : t('input.pluginPicker.toggleFailed'));
    } finally {
      setPendingId(null);
    }
  };

  const handleReset = async () => {
    if (!config?.onReset) return;
    const previous = overrides;
    setOverrides(EMPTY_OVERRIDES);
    try {
      const result = await config.onReset();
      if (!result.ok) {
        setOverrides(previous);
        toast.error(result.error ?? t('input.pluginPicker.resetFailed'));
        return;
      }
      setOverrides(result.overrides ?? EMPTY_OVERRIDES);
      setRefreshNonce((value) => value + 1);
      toast.success(t('input.pluginPicker.resetDone'));
    } catch (reason) {
      setOverrides(previous);
      toast.error(reason instanceof Error ? reason.message : t('input.pluginPicker.resetFailed'));
    }
  };

  const openPluginSettings = () => {
    onClose();
    window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_SETTINGS, {
      detail: { section: 'plugins' },
    }));
  };

  const statusFor = (plugin: UnifiedPluginView, enabled: boolean) => {
    if (pluginNeedsConfig(plugin)) {
      return {
        label: t('input.pluginPicker.statusNeedsConfig'),
        dotClass: 'bg-[var(--warning)]',
        textClass: 'text-[var(--warning)]',
      };
    }
    if (overriddenIds.has(plugin.id)) {
      return {
        label: t('input.pluginPicker.statusSessionOverride'),
        dotClass: 'bg-[var(--accent)]',
        textClass: 'text-[var(--accent)]',
      };
    }
    if (plugin.projectOverrides?.state) {
      return {
        label: t('input.pluginPicker.statusTeamOverride'),
        dotClass: 'bg-[var(--accent)]',
        textClass: 'text-[var(--accent)]',
      };
    }
    return enabled
      ? {
          label: t('input.pluginPicker.statusEnabled'),
          dotClass: 'bg-[var(--success)]',
          textClass: 'text-[var(--ink-muted)]',
        }
      : {
          label: t('input.pluginPicker.statusDisabled'),
          dotClass: 'bg-[var(--ink-faint)]',
          textClass: 'text-[var(--ink-muted)]',
        };
  };

  const isEnabled = (plugin: UnifiedPluginView): boolean => {
    const explicit = resolvePluginOverrideState(plugin.id, overrides);
    if (explicit === 'enabled') return true;
    if (explicit === 'disabled') return false;
    if (mode === 'session') {
      const legacy = legacySessionState(plugin, config ?? { mode });
      if (legacy !== undefined) return legacy;
    }
    return plugin.effectiveEnabled;
  };

  const categoryLabel = (category: CategoryId): string => (
    t(CATEGORIES.find((item) => item.id === category)?.labelKey ?? 'input.pluginPicker.all')
  );

  const activeLabel = categoryLabel(activeCategory);
  const showKnowledge = activeCategory === 'all' && !search.trim() && knowledgeBases.length > 0;

  if (!open) return null;

  return (
    <Popover
      open={open}
      onClose={onClose}
      anchorRef={anchorRef}
      placement="top-start"
      offset={8}
      maxHeight="min(460px, calc(100dvh - 24px))"
      unstyled
    >
      <div
        data-plugin-picker-panel
        aria-label={t('input.pluginPicker.title')}
        className="composer-toolbar-menu-enter flex h-[443px] max-h-[calc(100dvh-24px)] w-[536px] max-w-[calc(100vw-16px)] overflow-hidden rounded-2xl border border-[var(--line-strong)] bg-[var(--paper-elevated)] text-[var(--ink)] shadow-xl"
      >
        <nav
          role="toolbar"
          aria-orientation="vertical"
          aria-label={t('input.pluginPicker.categoriesAria')}
          className="flex w-[152px] shrink-0 flex-col border-r border-[var(--line)] bg-[var(--paper-inset)]/45 py-1 pl-2"
        >
          <div className="flex min-h-0 flex-1 flex-col gap-0.5">
            {CATEGORIES.map(({ id, labelKey, Icon }) => {
              const active = activeCategory === id;
              const count = id === 'all' ? visiblePlugins.length : grouped[id].length;
              return (
                <button
                  key={id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setActiveCategory(id)}
                  className={`relative grid h-[34px] w-full grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-2 rounded-lg pl-2 pr-3 text-left text-xs transition-colors ${
                    active
                      ? 'bg-[var(--accent)]/10 font-semibold text-[var(--ink)]'
                      : 'font-medium text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
                  }`}
                >
                  <Icon
                    aria-hidden="true"
                    className={`h-4 w-4 shrink-0 ${active ? 'text-[var(--ink)]' : 'text-[var(--ink-subtle)]'}`}
                  />
                  <span className="min-w-0 truncate">{t(labelKey)}</span>
                  <span className={`text-xs tabular-nums ${active ? 'text-[var(--accent)]' : 'text-[var(--ink-muted)]'}`}>
                    {count}
                  </span>
                  {active && (
                    <span
                      aria-hidden="true"
                      className="absolute bottom-[7px] right-0 top-[7px] w-[2.5px] rounded-l-full bg-[var(--accent)]"
                    />
                  )}
                </button>
              );
            })}
          </div>
        </nav>

        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-11 shrink-0 items-center justify-between gap-2.5 px-4">
            <span className="min-w-0 truncate text-sm font-semibold tracking-[-0.01em]">
              {mode === 'session' ? t('input.toolsHeader') : t('input.pluginPicker.title')}
            </span>
            <span className="flex shrink-0 items-center gap-2.5">
              <span className="inline-flex h-[21px] items-center gap-1.5 rounded-full bg-[var(--success)]/10 px-2 text-xs font-semibold tabular-nums text-[var(--success)]">
                <i aria-hidden="true" className="h-1 w-1 rounded-full bg-current" />
                {t('input.pluginPicker.enabledCount', { count: enabledCount })}
              </span>
              <button
                type="button"
                onClick={openPluginSettings}
                className="inline-flex items-center gap-0.5 rounded text-xs font-medium text-[var(--ink-muted)] transition-colors hover:text-[var(--accent)]"
              >
                {t('input.managePlugins')}
                <ChevronRightIcon aria-hidden="true" className="h-2.5 w-2.5" />
              </button>
            </span>
          </div>

          <div className="flex h-[38px] shrink-0 items-center gap-1.5 border-b border-[var(--line)] px-4 text-[var(--ink-muted)]">
            <SearchIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            <input
              ref={searchRef}
              value={search}
              aria-label={t('input.pluginPicker.search')}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={t('input.pluginPicker.search')}
              className="min-w-0 flex-1 bg-transparent text-xs text-[var(--ink)] outline-none placeholder:text-[var(--ink-muted)]"
            />
          </div>

          <div className="flex shrink-0 items-baseline justify-between px-4 pb-1 pt-2">
            <span className="text-xs font-semibold tracking-[0.02em] text-[var(--ink-muted)]">
              {activeCategory === 'all'
                ? t('input.pluginPicker.allPlugins')
                : activeLabel}
            </span>
            <span className="text-xs tabular-nums text-[var(--ink-muted)]">
              {t('input.pluginPicker.itemCount', { count: activePlugins.length })}
            </span>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-2">
            {loading ? (
              <div className="flex h-full items-center justify-center gap-2 text-xs text-[var(--ink-muted)]">
                <LoaderIcon aria-hidden="true" className="h-4 w-4 animate-spin" />
                {t('input.pluginPicker.loading')}
              </div>
            ) : error ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center">
                <span className="text-xs text-[var(--ink-muted)]">{error}</span>
                <button
                  type="button"
                  onClick={() => setRefreshNonce((value) => value + 1)}
                  className="text-xs font-semibold text-[var(--accent)]"
                >
                  {t('input.pluginPicker.retry')}
                </button>
              </div>
            ) : activePlugins.length === 0 ? (
              <div className="flex h-full items-center justify-center text-xs text-[var(--ink-muted)]">
                {t('input.pluginPicker.empty')}
              </div>
            ) : (
              <div className="flex flex-col gap-px">
                {activePlugins.map((plugin) => {
                  const enabled = isEnabled(plugin);
                  const status = statusFor(plugin, enabled);
                  const readOnly = isReadOnlyForRuntime(plugin, canManageExtensions);
                  const pending = pendingId === plugin.id;
                  return (
                    <div
                      key={plugin.id}
                      data-plugin-row={plugin.id}
                      className="flex h-9 items-center gap-2 rounded-lg px-2 transition-colors hover:bg-[var(--hover-bg)]"
                    >
                      <PluginAvatar plugin={plugin} size="xs" />
                      <span className="min-w-0 flex-1 truncate text-sm font-medium">
                        {plugin.name}
                      </span>
                      <span
                        className={`inline-flex shrink-0 items-center gap-1 text-xs font-medium ${status.textClass}`}
                      >
                        <i aria-hidden="true" className={`h-1 w-1 rounded-full ${status.dotClass}`} />
                        {status.label}
                      </span>
                      <PluginSwitch
                        checked={enabled}
                        disabled={readOnly || pending}
                        ariaLabel={plugin.name}
                        title={readOnly ? t('input.pluginPicker.readOnly') : plugin.description}
                        onChange={(next) => {
                          void handleToggle(plugin, next);
                        }}
                      />
                    </div>
                  );
                })}
              </div>
            )}

            {showKnowledge && (
              <div className="mt-1 flex flex-col gap-px">
                <div className="flex items-center justify-between px-2 pb-1 pt-1.5">
                  <span className="text-xs font-semibold tracking-[0.02em] text-[var(--ink-muted)]">
                    {t('input.knowledgeHeader')}
                  </span>
                  <span className="text-xs tabular-nums text-[var(--ink-muted)]">
                    {knowledgeBases.length}
                  </span>
                </div>
                {knowledgeBases.map((knowledgeBase) => (
                  <div
                    key={knowledgeBase.id}
                    className="flex h-9 items-center gap-2 rounded-lg px-2 transition-colors hover:bg-[var(--hover-bg)]"
                  >
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--line)] bg-[var(--paper-inset)] text-[var(--accent-warm)]">
                      <BookIcon aria-hidden="true" className="h-[17px] w-[17px]" />
                    </span>
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">
                      {knowledgeBase.name}
                    </span>
                    <PluginSwitch
                      checked={sessionKnowledgeBaseIds.includes(knowledgeBase.id)}
                      ariaLabel={knowledgeBase.name}
                      title={knowledgeBase.description}
                      onChange={(next) => onSessionKnowledgeBaseToggle?.(knowledgeBase.id, next)}
                    />
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="flex h-[34px] shrink-0 items-center justify-between gap-3 border-t border-[var(--line)] px-4 text-xs text-[var(--ink-muted)]">
            <span className="min-w-0 truncate">
              {!canManageExtensions
                ? t('input.pluginPicker.readOnly')
                : mode === 'session'
                  ? t('input.pluginPicker.sessionScope')
                  : t('input.pluginPicker.workspaceScope')}
            </span>
            {config?.onReset && (
              <button
                type="button"
                onClick={() => void handleReset()}
                className="font-semibold text-[var(--accent)] transition-opacity hover:opacity-80"
              >
                {t('input.pluginPicker.resetTeam')}
              </button>
            )}
          </div>
        </div>
      </div>
    </Popover>
  );
}
