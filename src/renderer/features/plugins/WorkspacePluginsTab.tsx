import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  ChevronDownIcon,
  CloseIcon,
  LoaderIcon,
  PlusIcon,
} from '@/components/icons';
import { Popover } from '@/components/ui/Popover';
import { useToast } from '@/components/Toast';
import { apiPostJson } from '@/api/apiFetch';
import { useTabApiOptional } from '@/context/TabContext';
import { useConfig } from '@/hooks/useConfig';
import {
  clearProjectPluginOverride,
  fetchUnifiedPlugins,
  toggleUnifiedPlugin,
} from '@/api/unifiedPlugins';
import {
  AGENTEAM_SYSTEM_PLUGIN_ID,
  resolvePluginOverrideState,
  type UnifiedPluginView,
} from '../../../shared/unifiedPlugin';
import { CUSTOM_EVENTS } from '../../../shared/constants';
import { normalizeWorkspacePathIdentity } from '../../../shared/workspacePath';
import {
  PLUGIN_STATUS_DOT_CLASS,
  PluginAvatar,
  PluginSwitch,
} from './pluginVisuals';

interface WorkspacePluginsTabProps {
  agentDir: string;
  refreshKey?: number;
  onSelectLocalSkill?: (name: string, scope: 'user' | 'project', isNewSkill?: boolean) => void;
}

/**
 * Project-scoped Plugins tab inside `WorkspaceConfigPanel`.
 *
 * Eliminates duplicating the global plugin catalog inside every project:
 * renders ONLY (1) project-local repository plugins and (2) explicit per-project
 * overrides (`AgentConfig.pluginOverrides`), plus a compact "+ 添加特例" picker.
 */
export function WorkspacePluginsTab({
  agentDir,
  refreshKey = 0,
  onSelectLocalSkill,
}: WorkspacePluginsTabProps) {
  const { t } = useTranslation('settings');
  const toast = useToast();
  const toastRef = useRef(toast);
  useEffect(() => {
    toastRef.current = toast;
  }, [toast]);

  const { config, projects, refreshConfig } = useConfig();
  const tabApi = useTabApiOptional();
  const postJson = tabApi?.apiPost ?? apiPostJson;

  const workspaceAgent = useMemo(() => {
    const normalizedDir = normalizeWorkspacePathIdentity(agentDir);
    const project = projects.find(
      (item) => normalizeWorkspacePathIdentity(item.path) === normalizedDir,
    );
    if (!project?.agentId) return null;
    return (config.agents ?? []).find((a) => a.id === project.agentId) ?? null;
  }, [agentDir, config.agents, projects]);

  const [loading, setLoading] = useState(true);
  const [plugins, setPlugins] = useState<UnifiedPluginView[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [creatingLocalSkill, setCreatingLocalSkill] = useState(false);
  const [showAddOverride, setShowAddOverride] = useState(false);
  const addOverrideBtnRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadWorkspacePlugins = useCallback(async () => {
    try {
      const resp = await fetchUnifiedPlugins({
        agentId: workspaceAgent?.id,
        workspacePath: agentDir,
      });
      if (!mountedRef.current) return;
      if (resp.success && Array.isArray(resp.plugins)) {
        setPlugins(resp.plugins);
      } else {
        setPlugins([]);
      }
    } catch {
      if (mountedRef.current) setPlugins([]);
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [agentDir, workspaceAgent?.id]);

  useEffect(() => {
    void loadWorkspacePlugins();
  }, [loadWorkspacePlugins, refreshKey]);

  const localPlugins = useMemo(
    () => plugins.filter((plugin) => plugin.origin === 'project-local'),
    [plugins],
  );

  const nonSystemGlobalPlugins = useMemo(
    () =>
      plugins.filter(
        (plugin) =>
          plugin.origin !== 'project-local' &&
          !plugin.protected &&
          plugin.id !== AGENTEAM_SYSTEM_PLUGIN_ID,
      ),
    [plugins],
  );

  const overriddenPlugins = useMemo(() => {
    const overrides = workspaceAgent?.pluginOverrides;
    return nonSystemGlobalPlugins.filter((plugin) => {
      const fromApi = plugin.projectOverrides?.state;
      const fromConfig = resolvePluginOverrideState(plugin.id, overrides);
      return (fromApi ?? fromConfig) !== null;
    });
  }, [nonSystemGlobalPlugins, workspaceAgent?.pluginOverrides]);

  const availableForOverride = useMemo(() => {
    const overriddenIds = new Set(overriddenPlugins.map((p) => p.id));
    return nonSystemGlobalPlugins.filter((p) => !overriddenIds.has(p.id));
  }, [nonSystemGlobalPlugins, overriddenPlugins]);

  const setProjectOverride = useCallback(
    async (plugin: UnifiedPluginView, enabled: boolean) => {
      if (!workspaceAgent?.id) return;
      setBusyId(plugin.id);
      try {
        const resp = await toggleUnifiedPlugin({
          pluginId: plugin.id,
          enabled,
          scope: 'project',
          agentId: workspaceAgent.id,
        });
        if (!resp.success) {
          toastRef.current.error(resp.error || t('plugins.errors.toggle'));
          return;
        }
        await refreshConfig();
        await loadWorkspacePlugins();
        window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED));
      } catch {
        toastRef.current.error(t('plugins.errors.toggle'));
      } finally {
        setBusyId(null);
      }
    },
    [loadWorkspacePlugins, refreshConfig, t, workspaceAgent?.id],
  );

  const removeProjectOverride = useCallback(
    async (pluginId: string) => {
      if (!workspaceAgent?.id) return;
      setBusyId(pluginId);
      try {
        await clearProjectPluginOverride(workspaceAgent.id, pluginId);
        await refreshConfig();
        await loadWorkspacePlugins();
        window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED));
      } catch {
        toastRef.current.error(t('plugins.errors.toggle'));
      } finally {
        setBusyId(null);
      }
    },
    [loadWorkspacePlugins, refreshConfig, t, workspaceAgent?.id],
  );

  const handleCreateLocalSkill = useCallback(async () => {
    if (!onSelectLocalSkill || creatingLocalSkill) return;
    setCreatingLocalSkill(true);
    try {
      const tempName = `new-skill-${Date.now()}`;
      const payload = {
        name: tempName,
        scope: 'project' as const,
        description: '',
        ...(agentDir ? { agentDir } : {}),
      };
      const response = await postJson<{
        success: boolean;
        error?: string;
        folderName?: string;
      }>('/api/skill/create', payload);
      if (!mountedRef.current) return;
      if (response.success) {
        const folderName = response.folderName || tempName;
        void loadWorkspacePlugins();
        window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED));
        onSelectLocalSkill(folderName, 'project', true);
      } else {
        toastRef.current.error(response.error || t('agentSettings.common.createFailed'));
      }
    } catch {
      if (mountedRef.current) {
        toastRef.current.error(t('agentSettings.common.createFailed'));
      }
    } finally {
      if (mountedRef.current) {
        setCreatingLocalSkill(false);
      }
    }
  }, [agentDir, creatingLocalSkill, loadWorkspacePlugins, onSelectLocalSkill, postJson, t]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12 text-[var(--ink-muted)]">
        <LoaderIcon className="h-5 w-5 animate-spin" />
        <span className="ml-2 text-sm">{t('plugins.loading')}</span>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-4xl space-y-6 p-6" data-workspace-plugins-tab>
      {/* Section 1: Repository-local plugins only (no global catalog duplication) */}
      <section className="space-y-3" data-workspace-local-plugins>
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-[var(--ink)]">
              {t('plugins.workspace.localTitle')}
            </h3>
            <span className="rounded-full bg-[var(--paper-inset)] px-2 py-0.5 text-xs tabular-nums text-[var(--ink-muted)]">
              {localPlugins.length}
            </span>
          </div>
          {onSelectLocalSkill && (
            <button
              type="button"
              disabled={creatingLocalSkill}
              onClick={() => void handleCreateLocalSkill()}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--paper-inset)] px-2.5 py-1 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--line)] disabled:opacity-50"
            >
              {creatingLocalSkill ? (
                <LoaderIcon className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <PlusIcon className="h-3.5 w-3.5" />
              )}
              {t('plugins.workspace.addLocal')}
            </button>
          )}
        </div>

        {localPlugins.length === 0 ? (
          <div className="rounded-xl bg-[var(--paper-elevated)] px-4 py-3 text-sm text-[var(--ink-muted)]">
            {t('plugins.workspace.localEmpty')}
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-3">
            {localPlugins.map((plugin) => {
              const skillName = plugin.capabilities.skills[0];
              return (
                <div
                  key={plugin.id}
                  data-workspace-local-card={plugin.id}
                  onClick={() => {
                    if (skillName && onSelectLocalSkill) {
                      onSelectLocalSkill(skillName, 'project');
                    }
                  }}
                  className="flex cursor-pointer items-center gap-3 rounded-xl bg-[var(--paper-elevated)] px-3.5 py-3 transition-shadow hover:shadow-sm"
                >
                  <PluginAvatar plugin={plugin} size="sm" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-sm font-semibold text-[var(--ink)]">
                        {plugin.name}
                      </span>
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${PLUGIN_STATUS_DOT_CLASS[plugin.status]}`}
                        aria-hidden="true"
                      />
                    </div>
                    <p className="mt-0.5 truncate text-xs text-[var(--ink-muted)]">
                      {plugin.description}
                    </p>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Section 2: Project-specific overrides only */}
      <section className="space-y-3" data-workspace-override-plugins>
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-[var(--ink)]">
              {t('plugins.workspace.overridesTitle')}
            </h3>
            <span className="rounded-full bg-[var(--paper-inset)] px-2 py-0.5 text-xs tabular-nums text-[var(--ink-muted)]">
              {overriddenPlugins.length}
            </span>
          </div>

          {workspaceAgent?.id && (
            <>
              <button
                ref={addOverrideBtnRef}
                type="button"
                disabled={availableForOverride.length === 0}
                onClick={(e) => {
                  e.stopPropagation();
                  setShowAddOverride((open) => !open);
                }}
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--button-primary-bg)] px-2.5 py-1 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50"
              >
                <PlusIcon className="h-3.5 w-3.5" />
                <span>{t('plugins.workspace.addOverride')}</span>
                <ChevronDownIcon className="h-3 w-3 opacity-80" />
              </button>
              <Popover
                open={showAddOverride}
                onClose={() => setShowAddOverride(false)}
                anchorRef={addOverrideBtnRef}
                placement="bottom-end"
                className="max-h-72 w-64 overflow-y-auto p-1"
              >
                <div role="menu" className="space-y-0.5">
                  {availableForOverride.map((plugin) => (
                    <button
                      key={plugin.id}
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowAddOverride(false);
                        // Override with the opposite of the global state so the exception takes effect immediately.
                        void setProjectOverride(plugin, !plugin.enabled);
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-sm text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)]"
                    >
                      <span className="min-w-0 truncate">{plugin.name}</span>
                      <span className="shrink-0 text-xs text-[var(--ink-muted)]">
                        {plugin.enabled
                          ? t('plugins.workspace.disableHere')
                          : t('plugins.workspace.enableHere')}
                      </span>
                    </button>
                  ))}
                </div>
              </Popover>
            </>
          )}
        </div>

        {overriddenPlugins.length === 0 ? (
          <div className="rounded-xl bg-[var(--paper-elevated)] px-4 py-3 text-sm text-[var(--ink-muted)]">
            {t('plugins.workspace.overridesEmpty')}
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-3">
            {overriddenPlugins.map((plugin) => {
              const effectiveEnabled =
                (plugin.projectOverrides?.state ??
                  resolvePluginOverrideState(plugin.id, workspaceAgent?.pluginOverrides)) ===
                'enabled';
              return (
                <div
                  key={plugin.id}
                  data-workspace-override-card={plugin.id}
                  className="flex items-center gap-3 rounded-xl bg-[var(--paper-elevated)] px-3.5 py-3 transition-shadow hover:shadow-sm"
                >
                  <PluginAvatar plugin={plugin} size="sm" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-sm font-semibold text-[var(--ink)]">
                        {plugin.name}
                      </span>
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          effectiveEnabled ? 'bg-[var(--success)]' : 'bg-[var(--ink-subtle)]'
                        }`}
                        aria-hidden="true"
                      />
                    </div>
                    <p className="mt-0.5 truncate text-xs text-[var(--ink-muted)]">
                      {effectiveEnabled
                        ? t('plugins.workspace.overriddenEnabled')
                        : t('plugins.workspace.overriddenDisabled')}
                    </p>
                  </div>
                  <PluginSwitch
                    checked={effectiveEnabled}
                    disabled={busyId === plugin.id}
                    ariaLabel={plugin.name}
                    onChange={(next) => void setProjectOverride(plugin, next)}
                  />
                  <button
                    type="button"
                    disabled={busyId === plugin.id}
                    onClick={() => void removeProjectOverride(plugin.id)}
                    title={t('plugins.workspace.resetOverride')}
                    aria-label={t('plugins.workspace.resetOverride')}
                    className="rounded-md p-1 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] disabled:opacity-50"
                  >
                    <CloseIcon className="h-3.5 w-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
