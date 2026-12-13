import {
  ChatModelPickerPopover,
  formatReasoningEffortLabel,
  type ModelPickerGroup,
} from '@/components/chat-input/ChatModelPickerPopover';
import { ModelVendorIcon } from '@/components/ModelVendorIcon';
import { CODEX_SUBSCRIPTION_PROVIDER_ID } from '@/config/types';
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
} from '../../../shared/executionTarget';
import type { AgentConfigMutation } from '../../../shared/agentConfigMutation';
// WorkspaceBasicsSection — workspace name, icon, model, permission, MCP tools
// AI config (model/provider/permission/mcp) reads from AgentConfig (source of truth).
// Metadata (name/icon) writes to both Project and AgentConfig.

import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { ChevronRightIcon, LoaderIcon, ZapIcon } from '@/components/icons';
import { useConfig } from '@/hooks/useConfig';
import { useAvailableProviders } from '@/hooks/useAvailableProviders';
import { getAllMcpServers, getEnabledMcpServerIds } from '@/config/configService';
import { patchAgentConfig, patchAgentProjectConfig } from '@/config/services/agentConfigService';
import { ProjectDisplayNameConflictError } from '@/config/services/projectService';
import {
  findProjectWithDuplicateDisplayName,
  normalizeProjectDisplayName,
} from '../../../shared/projectDisplayName';
import { isProviderAvailable } from '@/config/services/providerService';
import { CUSTOM_EVENTS } from '@/../shared/constants';
import { applyBuiltinBrowserExecutionToolToggle } from '@/../shared/browserTools';
import { PERMISSION_MODES, type Project, type McpServerDefinition } from '@/config/types';
import type { AgentConfig } from '../../../shared/types/agent';
import { reasoningEffortChoices, REASONING_EFFORT_DESCRIPTIONS } from '@/../shared/reasoningEffort';
import {
  reconcileReasoningEffortForChoices,
  resolveProviderModelEffortConfig,
  resolveRuntimeModelEffortConfig,
  toEffortDescriptionMap,
} from '@/utils/modelPickerEffort';
import { DEFAULT_WORKSPACE_ICON } from '@/assets/workspace-icons';
import WorkspaceIconGrid, { WORKSPACE_ICON_GRID_PANEL_CLASS } from '../launcher/WorkspaceIconGrid';
import WorkspaceIcon from '../launcher/WorkspaceIcon';
import RuntimeSelector from '../RuntimeSelector';
import { PermissionModeIcon, PermissionModeMenuContent, type PermissionModeMenuItem } from '../PermissionModeMenu';
import { Popover } from '../ui/Popover';
import type { RuntimeType, RuntimeConfig, RuntimeProxyPolicy } from '../../../shared/types/runtime';
import { ANTIGRAVITY_FULL_ACCESS, CC_MODELS, normalizeRuntimeProxyPolicy, getRuntimePermissionModes, isAgentRuntimeSelectorAvailable, projectPermissionModeForRuntime, resolveAgentRuntimeSelection, resolveEffectiveRuntime } from '../../../shared/types/runtime';
import {
  getDefaultNewSessionPermissionMode,
  translatePermissionModeBetweenRuntimes,
} from '../../../shared/runtimeBirthFields';
import { agentUsesManagedCodexProvider, toProviderExecutionIntent } from '../../../shared/providerExecution';
import { useRuntimeModelCatalog } from '@/hooks/useRuntimeModelCatalog';
import { useRuntimeDetections } from '@/hooks/useRuntimeDetections';
import { useToast } from '@/components/Toast';
import { useBrowserResourceReady } from '@/hooks/useBrowserResourceReady';
import { MANAGED_BROWSER_MCP_ID } from '@/../shared/browserTools';
import {
  isProviderModelCompatibleWithRuntime,
  projectProvidersForRuntime,
} from '@/utils/runtimeProviderProjection';
import {
  antigravityEffortChoicesForModel,
  findAntigravityRuntimeModel,
  normalizeAntigravityRuntimeModels,
} from '@/utils/antigravityCatalog';
import {
  findRuntimeModel,
  resolveAntigravityModelDisplayName,
  resolveProviderModelDisplayName,
  resolveRuntimeModelDisplayName,
} from '@/utils/modelDisplayName';
import { resolveTeamDisplayName } from '../../../shared/projectDisplayName';

interface WorkspaceBasicsSectionProps {
  project: Project | undefined;
  agent: AgentConfig | undefined;
  agentDir: string;
}

function permissionText(mode: string | null | undefined, t: TFunction<'settings'>): PermissionModeMenuItem {
  const value = mode === 'fullAgency' || mode === 'smartAuto' || mode === 'auto' || mode === 'plan' ? mode : 'plan';
  const icon = PERMISSION_MODES.find(item => item.value === value)?.icon;
  return {
    value,
    icon,
    label: t(`agentSettings.permission.${value}`),
    description: t(`agentSettings.permission.${value}Description`),
  };
}

export default function WorkspaceBasicsSection({ project, agent, agentDir }: WorkspaceBasicsSectionProps) {
  const { t } = useTranslation('settings');
  const { t: tChat } = useTranslation('chat');
  const { config, projects = [], providers, apiKeys, providerVerifyStatus, patchProject, refreshConfig } = useConfig();
  // Only credentialed providers — the picker must not expose a provider
  // the user can't actually use, and must match the Chat model switcher's
  // "available" set (see useAvailableProviders for rationale).
  const credentialedProviders = useAvailableProviders();
  const toast = useToast();
  const managedBrowserReady = useBrowserResourceReady();
  // Derive canonical name from project — use as initializer key to reset input
  const canonicalName = useMemo(
    () => resolveTeamDisplayName({ project, agent, workspacePath: agentDir }),
    [agent, agentDir, project],
  );
  const [name, setName] = useState(canonicalName);
  const [nameSubmitError, setNameSubmitError] = useState<string | null>(null);
  const [openPopup, setOpenPopup] = useState<'icon' | 'model' | 'effort' | 'permission' | 'mcp' | 'plugins' | null>(null);
  const [mcpServers, setMcpServers] = useState<McpServerDefinition[]>([]);
  const [globalEnabledMcp, setGlobalEnabledMcp] = useState<string[]>([]);
  const isMountedRef = useRef(true);
  const pendingModelPatchRef = useRef<{ patch: AgentConfigMutation; notifyOnFailure?: boolean } | null>(null);
  const modelButtonRef = useRef<HTMLButtonElement>(null);
  const permissionButtonRef = useRef<HTMLButtonElement>(null);
  const effortButtonRef = useRef<HTMLButtonElement>(null);
  const toolsButtonRef = useRef<HTMLButtonElement>(null);

  const runtimeDetection = useRuntimeDetections();
  // Unset Agents follow the root default; explicit choices remain authoritative.
  const agentRuntimeConfig = agent?.runtimeConfig as RuntimeConfig | undefined;
  // The Agent's saved preference. A model that needs another executor changes currentRuntime, never this.
  const selectedRuntime = resolveAgentRuntimeSelection(agent, config.defaultIntegratedRuntime);
  const usesManagedCodexProvider = agentUsesManagedCodexProvider(agent);
  const effectiveProviderId = agent?.providerId ?? project?.providerId;
  const currentRuntime = resolveEffectiveRuntime(selectedRuntime, undefined, undefined, effectiveProviderId);
  const runtimeSelectorAvailable = isAgentRuntimeSelectorAvailable();
  const usesExternalCliConfiguration = selectedRuntime !== 'builtin';
  const usesProductConfiguration = !usesExternalCliConfiguration;
  const isAntigravity = currentRuntime === 'antigravity';
  const isClaudeCode = usesExternalCliConfiguration && currentRuntime === 'claude-code';
  const isSystemCodex = usesExternalCliConfiguration && currentRuntime === 'codex';
  const antigravityCatalog = useRuntimeModelCatalog(isAntigravity ? 'antigravity' : undefined, openPopup === 'model');
  const codexCatalog = useRuntimeModelCatalog(isSystemCodex ? 'codex' : undefined, openPopup === 'model');
  const availableProviders = useMemo(
    () => projectProvidersForRuntime(credentialedProviders, selectedRuntime, effectiveProviderId),
    [credentialedProviders, selectedRuntime, effectiveProviderId],
  );

  // Sync name when canonical name changes externally
  useEffect(() => {
    setName(canonicalName);
  }, [canonicalName]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => { isMountedRef.current = false; };
  }, []);

  const handleRuntimeChange = useCallback(async (runtime: RuntimeType) => {
    if (!agent) return;
    try {
      // buildRuntimeChangePatch scrubs cross-runtime non-portable fields
      // (model / permissionMode / additionalArgs) — see its doc in
      // shared/types/runtime.ts. Keep all 4 runtime-change callsites
      // funneling through this single helper.
      await patchAgentConfig(agent.id, { runtime });
      refreshConfig();
      const label = runtime === 'antigravity' ? 'Antigravity CLI' : runtime === 'claude-code' ? 'Claude Code'
        : runtime === 'codex' ? 'Codex'
        : 'AgenTeam';
      toast.success(t('agentSettings.basics.runtimeChanged', { label }));
    } catch (err) {
      console.error('[runtime] Failed to save runtime:', err);
    }
  }, [agent, refreshConfig, t, toast]);

  // Load globally available MCP servers
  useEffect(() => {
    void (async () => {
      const [servers, enabled] = await Promise.all([
        getAllMcpServers(),
        getEnabledMcpServerIds(),
      ]);
      if (isMountedRef.current) {
        setMcpServers(servers);
        setGlobalEnabledMcp(enabled);
      }
    })();
  }, []);

  const availableMcpServers = mcpServers.filter(s => globalEnabledMcp.includes(s.id));

  // Save workspace metadata (name, icon) to Project + AgentConfig
  const saveProjectMeta = useCallback(async (updates: Partial<Pick<Project, 'displayName' | 'icon'>>) => {
    if (!project) return;
    const agentPatch: Partial<Omit<AgentConfig, 'id'>> = {};
    if (updates.displayName !== undefined) agentPatch.name = updates.displayName || project.name;
    if (updates.icon !== undefined) agentPatch.icon = updates.icon;
    if (agent && Object.keys(agentPatch).length > 0) {
      await patchAgentProjectConfig(agent.id, agentPatch, project.id, updates);
    } else {
      await patchProject(project.id, updates);
    }
    await refreshConfig();
  }, [project, agent, patchProject, refreshConfig]);

  // Save AI config (model, provider, permission, mcp, plugins).
  // AgentConfig is the single source of truth when available; fallback to Project for non-agent workspaces.
  const saveAgentConfig = useCallback(async (updates: AgentConfigMutation) => {
    const projectSync: Partial<Omit<Project, 'id'>> = {};
    if (updates.providerId !== undefined) projectSync.providerId = updates.providerId;
    if (updates.model !== undefined) projectSync.model = updates.model;
    if (updates.permissionMode !== undefined) {
      projectSync.permissionMode = updates.permissionMode as Project['permissionMode'];
    }
    if (updates.mcpEnabledServers !== undefined) projectSync.mcpEnabledServers = updates.mcpEnabledServers;
    if (updates.enabledPluginIds !== undefined) projectSync.enabledPluginIds = updates.enabledPluginIds;
    if (agent && project && Object.keys(projectSync).length > 0) {
      await patchAgentProjectConfig(agent.id, updates, project.id, projectSync);
    } else {
      if (agent) await patchAgentConfig(agent.id, updates);
      if (project && Object.keys(projectSync).length > 0) await patchProject(project.id, projectSync);
    }
    await refreshConfig();
  }, [agent, project, patchProject, refreshConfig]);

  const duplicateNameProject = useMemo(() => {
    if (!project) return undefined;
    const trimmed = name.trim();
    if (!trimmed) return undefined;
    if (normalizeProjectDisplayName(trimmed) === normalizeProjectDisplayName(canonicalName)) {
      return undefined;
    }
    return findProjectWithDuplicateDisplayName(projects, trimmed, project.id);
  }, [canonicalName, name, project, projects]);

  const nameError = duplicateNameProject
    ? t('agentSettings.basics.duplicateNameError')
    : nameSubmitError;

  const handleNameBlur = useCallback(() => {
    const trimmed = name.trim();
    const currentName = resolveTeamDisplayName({ project, agent, workspacePath: agentDir });
    if (!trimmed || trimmed === currentName) {
      setNameSubmitError(null);
      return;
    }
    if (duplicateNameProject) {
      return;
    }
    void saveProjectMeta({ displayName: trimmed }).catch((err: unknown) => {
      if (err instanceof ProjectDisplayNameConflictError) {
        setNameSubmitError(t('agentSettings.basics.duplicateNameError'));
      } else {
        throw err;
      }
    });
  }, [agent, agentDir, duplicateNameProject, name, project, saveProjectMeta, t]);

  const handleIconSelect = useCallback((iconId: string) => {
    // Stays open: the avatar is a style + character pair picked in two clicks.
    void saveProjectMeta({ icon: iconId });
  }, [saveProjectMeta]);

  const scheduleModelPatch = useCallback((patch: AgentConfigMutation, notifyOnFailure?: boolean) => {
    pendingModelPatchRef.current = { patch, notifyOnFailure };
    queueMicrotask(() => {
      const pending = pendingModelPatchRef.current;
      if (!pending) return;
      pendingModelPatchRef.current = null;
      const promise = saveAgentConfig(pending.patch);
      if (pending.notifyOnFailure) {
        void promise.catch(() => toast.warning(tChat('shell.toasts.configPartiallySaved')));
      } else {
        void promise;
      }
    });
  }, [saveAgentConfig, toast, tChat]);

  const handleModelSelect = useCallback((providerId: string, model: string) => {
    const provider = availableProviders.find(p => p.id === providerId) ?? providers.find(p => p.id === providerId);
    if (!provider) return;
    const intent = toProviderExecutionIntent(provider, model);
    const modelEntity = provider.models?.find(item => item.model === model);
    const effortConfig = resolveProviderModelEffortConfig(provider, modelEntity ?? { model });
    if (intent.kind === 'runtime-backed-provider') {
      const currentEffort = agent?.runtimeConfig?.reasoningEffort as string | undefined;
      const effort = reconcileReasoningEffortForChoices(currentEffort, effortConfig.effortChoices, {
        defaultReasoningEffort: effortConfig.defaultReasoningEffort,
        emptyValue: 'default',
      });
      if (effort === 'default' && currentEffort && currentEffort !== 'default') {
        toast.info(tChat('input.reasoningModelReset'));
      }
      scheduleModelPatch({ runtimeBackedProviderSelection: intent, reasoningEffort: effort });
    } else {
      const currentEffort = agent?.reasoningEffort;
      const nextEffort = reconcileReasoningEffortForChoices(currentEffort, effortConfig.effortChoices, {
        defaultReasoningEffort: effortConfig.defaultReasoningEffort,
        emptyValue: 'default',
      });
      const patch: AgentConfigMutation = { providerId, model };
      if (currentEffort && nextEffort !== currentEffort) {
        patch.reasoningEffort = nextEffort;
      }
      scheduleModelPatch(patch);
    }
    setOpenPopup(null);
  }, [agent?.reasoningEffort, agent?.runtimeConfig, availableProviders, providers, scheduleModelPatch, toast, tChat]);

  const handlePermissionSelect = useCallback((mode: string) => {
    if (mode === ANTIGRAVITY_FULL_ACCESS) toast.warning(tChat('input.antigravityAutonomyWarning'), 5000);
    const builtinEquivalent = translatePermissionModeBetweenRuntimes(
      mode,
      isAntigravity ? 'antigravity' : 'builtin',
      'builtin',
    ) as AgentConfig['permissionMode'] | undefined;
    const patch = isAntigravity
      ? {
          ...(builtinEquivalent ? { permissionMode: builtinEquivalent } : {}),
          runtimeConfigPatch: { permissionMode: mode },
        }
      : {
          permissionMode: mode as AgentConfig['permissionMode'],
          ...(agent?.runtimeConfig?.permissionMode ? { runtimeConfigPatch: { permissionMode: undefined } } : {}),
        };
    void saveAgentConfig(patch).catch(() => toast.warning(tChat('shell.toasts.configPartiallySaved')));
    setOpenPopup(null);
  }, [agent?.runtimeConfig?.permissionMode, isAntigravity, saveAgentConfig, toast, tChat]);

  const handleExternalModelSelect = useCallback((model?: string, nextEffortChoices?: readonly string[] | null, nextDefaultEffort?: string) => {
    const currentEffort = agentRuntimeConfig?.reasoningEffort;
    const nextEffort = model
      ? reconcileReasoningEffortForChoices(currentEffort, nextEffortChoices ?? null, {
          defaultReasoningEffort: nextDefaultEffort,
          emptyValue: 'default',
        })
      : 'default';
    scheduleModelPatch({ runtimeConfigPatch: { model, reasoningEffort: nextEffort } }, true);
    setOpenPopup(null);
  }, [agentRuntimeConfig?.reasoningEffort, scheduleModelPatch]);

  // #324 — Persist reasoning effort on AgentConfig (builtin) or runtimeConfig (external / managed Codex).
  const handleEffortSelect = useCallback((effort: string) => {
    const pending = pendingModelPatchRef.current;
    if (pending) {
      if (pending.patch.runtimeConfigPatch) {
        pending.patch = {
          ...pending.patch,
          runtimeConfigPatch: { ...pending.patch.runtimeConfigPatch, reasoningEffort: effort },
        };
      } else {
        pending.patch = { ...pending.patch, reasoningEffort: effort };
      }
      setOpenPopup(null);
      return;
    }
    void saveAgentConfig(usesManagedCodexProvider || usesExternalCliConfiguration
      ? { runtimeConfigPatch: { reasoningEffort: effort } }
      : { reasoningEffort: effort });
    setOpenPopup(null);
  }, [saveAgentConfig, usesExternalCliConfiguration, usesManagedCodexProvider]);

  const handleMcpToggle = useCallback((serverId: string) => {
    const current = agent?.mcpEnabledServers || [];
    const enabled = !current.includes(serverId);
    if (serverId === MANAGED_BROWSER_MCP_ID && enabled && !managedBrowserReady) {
      toast.warning(t('toolbox.browserResource.installFirst'));
      return;
    }
    const newEnabled = applyBuiltinBrowserExecutionToolToggle(
      current,
      serverId,
      enabled,
      managedBrowserReady,
    );
    void saveAgentConfig({ mcpEnabledServers: newEnabled });
  }, [agent?.mcpEnabledServers, managedBrowserReady, saveAgentConfig, t, toast]);

  // PRD 0.2.17 — Claude plugin enable list. Same two-layer model as MCP:
  // candidate pool = AppConfig.plugins ∩ enabledPlugins (Layer 1 visibility
  // gate from Settings); per-Agent enable list is the subset chosen here.
  const visiblePlugins = useMemo(
    () => (config.plugins ?? []).filter(p => config.enabledPlugins?.[p.id] === true),
    [config.plugins, config.enabledPlugins],
  );
  const effectiveEnabledPlugins = agent?.enabledPluginIds ?? project?.enabledPluginIds;
  const enabledPluginNames = visiblePlugins
    .filter(p => effectiveEnabledPlugins?.includes(p.id))
    .map(p => p.name);
  const pluginSummary = enabledPluginNames.length === 0
    ? t('agentSettings.basics.noPluginsSummary')
    : enabledPluginNames.length <= 2
      ? enabledPluginNames.join(' / ')
      : `${enabledPluginNames.slice(0, 2).join(' / ')} +${enabledPluginNames.length - 2}`;

  const handlePluginToggle = useCallback((pluginId: string) => {
    const current = agent?.enabledPluginIds ?? project?.enabledPluginIds ?? [];
    const newEnabled = current.includes(pluginId)
      ? current.filter(id => id !== pluginId)
      : [...current, pluginId];
    void saveAgentConfig({ enabledPluginIds: newEnabled });
  }, [agent?.enabledPluginIds, project?.enabledPluginIds, saveAgentConfig]);

  // Derived display values — read from AgentConfig (source of truth), fallback to Project.
  //
  // The summary label shows the PERSISTED provider, not an availability-
  // resolved fallback: if a saved providerId no longer has credentials
  // (e.g. user removed the API key), we still display that name so the
  // closed button matches what's on disk. The picker popup below surfaces
  // only available providers — so the user can see "oh, this is stale"
  // and pick something valid — and we annotate the summary with a small
  // "⚠ 暂不可用" hint when the saved provider fails `isProviderAvailable`.
  // This is cheaper than an automatic rewrite and keeps persistence as
  // the single source of truth for what was actually saved.
  const effectiveModel = agent?.model ?? project?.model;
  const selectedProvider = providers.find(p => p.id === effectiveProviderId);
  const isSelectedProviderAvailable = selectedProvider
    ? isProviderAvailable(selectedProvider, apiKeys, providerVerifyStatus)
      && isProviderModelCompatibleWithRuntime(
        currentRuntime,
        selectedProvider,
        effectiveModel ?? selectedProvider.primaryModel,
      )
    : true;
  const modelName = resolveProviderModelDisplayName(
    selectedProvider,
    effectiveModel ?? selectedProvider?.primaryModel,
    t('agentSettings.basics.notSet'),
  );
  const providerName = selectedProvider?.name || t('agentSettings.basics.defaultProvider');

  const openProviderSettings = useCallback(() => {
    window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_SETTINGS, {
      detail: { section: 'providers' },
    }));
    setOpenPopup(null);
  }, []);

  const effectivePermissionMode = isAntigravity
    ? projectPermissionModeForRuntime(agentRuntimeConfig?.permissionMode, currentRuntime)
      ?? getDefaultNewSessionPermissionMode(currentRuntime, config.defaultPermissionMode)
    : projectPermissionModeForRuntime(agent?.permissionMode, currentRuntime)
      ?? projectPermissionModeForRuntime(project?.permissionMode, currentRuntime)
      ?? getDefaultNewSessionPermissionMode(currentRuntime, config.defaultPermissionMode);
  const permissionTextKey = isAntigravity ? 'antigravityPermissionModes' : 'permissionModes';
  const permissionModeChoices = isAntigravity
    ? getRuntimePermissionModes(currentRuntime).map(mode => ({
        ...mode,
        label: tChat(`input.${permissionTextKey}.${mode.value}.label`, { defaultValue: mode.label }),
        description: tChat(`input.${permissionTextKey}.${mode.value}.description`, { defaultValue: mode.description }),
      }))
    : PERMISSION_MODES.map(mode => permissionText(mode.value, t));
  const permissionMode = permissionModeChoices.find(mode => mode.value === effectivePermissionMode)
    ?? permissionModeChoices[0]!;

  // #324 — agent-level 推理强度 default (builtin; no project fallback — the
  // agent is the only storage for this field).
  const effectiveReasoningEffort = (usesManagedCodexProvider ? agentRuntimeConfig?.reasoningEffort : agent?.reasoningEffort) ?? 'default';
  const effortModel = selectedProvider?.models?.find(model => model.model === (effectiveModel ?? selectedProvider.primaryModel));
  const defaultEffortLabel = usesManagedCodexProvider && effortModel?.defaultReasoningEffort
    ? `${t('agentSettings.basics.defaultValue')} (${effortModel.defaultReasoningEffort})`
    : t('agentSettings.basics.defaultValue');
  const effectiveReasoningEffortChoices = usesManagedCodexProvider
    ? effortModel?.supportedReasoningEfforts?.map(option => option.reasoningEffort) ?? []
    : reasoningEffortChoices(
    currentRuntime,
    selectedProvider?.apiProtocol,
    selectedProvider?.id,
    effectiveModel ?? undefined,
    selectedProvider?.config.baseUrl,
  );
  const visibleReasoningEffortChoices = effectiveReasoningEffortChoices;
  const activeProductEffortDescriptions = useMemo(
    () => (usesManagedCodexProvider
      ? toEffortDescriptionMap(effortModel?.supportedReasoningEfforts)
      : REASONING_EFFORT_DESCRIPTIONS),
    [effortModel?.supportedReasoningEfforts, usesManagedCodexProvider],
  );

  const effectiveMcpServers = agent?.mcpEnabledServers ?? project?.mcpEnabledServers;
  const enabledMcpNames = availableMcpServers
    .filter(s => effectiveMcpServers?.includes(s.id))
    .map(s => s.name);
  const mcpSummary = enabledMcpNames.length === 0
    ? t('agentSettings.basics.noToolsSummary')
    : enabledMcpNames.length <= 2
      ? enabledMcpNames.join(' / ')
      : `${enabledMcpNames.slice(0, 2).join(' / ')} +${enabledMcpNames.length - 2}`;

  if (!project) {
    return <p className="text-sm text-[var(--ink-subtle)]">{t('agentSettings.general.missingWorkspace')}</p>;
  }

  return (
    <div className="space-y-3">
      {/* Name + Icon — single row: [label] [icon] [input] */}
      <div>
        <div className="relative flex items-center gap-3">
          <label className="w-16 shrink-0 text-sm text-[var(--ink-muted)]">{t('agentSettings.basics.name')}</label>
          <button
            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border transition-colors ${
              openPopup === 'icon'
                ? 'border-[var(--accent)] bg-[var(--accent-warm-muted)]'
                : 'border-[var(--line)] hover:border-[var(--line-strong)]'
            }`}
            onClick={() => setOpenPopup(openPopup === 'icon' ? null : 'icon')}
            title={t('agentSettings.basics.chooseIcon')}
          >
            <WorkspaceIcon icon={project.icon || DEFAULT_WORKSPACE_ICON} size={22} />
          </button>
          <input
            className={`flex-1 rounded-lg border bg-[var(--paper)] px-3 py-1.5 text-sm text-[var(--ink)] placeholder:text-[var(--ink-subtle)] focus:outline-none ${
              nameError
                ? 'border-[var(--error)] focus:border-[var(--error)]'
                : 'border-[var(--line)] focus:border-[var(--accent)]'
            }`}
            aria-invalid={nameError ? true : undefined}
            value={name}
            onChange={e => {
              setNameSubmitError(null);
              setName(e.target.value);
            }}
            onBlur={handleNameBlur}
            onKeyDown={e => { if (isImeComposingEvent(e)) return; if (e.key === 'Enter') e.currentTarget.blur(); }}
            placeholder={t('agentSettings.basics.workspaceNamePlaceholder')}
          />

          {openPopup === 'icon' && (
            <>
              <div className="fixed inset-0 z-40" onMouseDown={(e) => { if (e.target === e.currentTarget) setOpenPopup(null); }} />
              <div className={`absolute left-20 top-10 z-50 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] shadow-lg ${WORKSPACE_ICON_GRID_PANEL_CLASS}`}>
                <WorkspaceIconGrid value={project.icon} onSelect={handleIconSelect} />
              </div>
            </>
          )}
        </div>
        {nameError && (
          <p className="mt-1 pl-[76px] text-xs text-[var(--error)]" role="alert">
            {nameError}
          </p>
        )}
      </div>

      {/* Workspace path — read-only */}
      <div className="flex items-center gap-3">
        <label className="w-16 shrink-0 text-sm text-[var(--ink-muted)]">{t('agentSettings.basics.workspace')}</label>
        <span className="flex-1 truncate rounded-lg px-3 py-1.5 text-sm text-[var(--ink-subtle)]" title={agentDir}>
          {agentDir}
        </span>
      </div>

      {/* Runtime (v0.1.59) — only visible when multi-agent runtime is enabled in developer settings */}
      {runtimeSelectorAvailable && (
        <>
          <div className="flex items-center gap-3">
            <label className="w-16 shrink-0 text-sm text-[var(--ink-muted)]">{t('agentSettings.basics.runtime')}</label>
            <div className="min-w-0 flex-1">
              <RuntimeSelector
                value={selectedRuntime}
                detections={runtimeDetection.detections}
                detecting={runtimeDetection.detecting}
                detectionFailed={runtimeDetection.detectionFailed}
                onDetectAgain={runtimeDetection.retry}
                onChange={handleRuntimeChange}
                variant="panel"
              />
            </div>
          </div>

          {/* Issue #194 — proxy policy for external runtime subprocess.
              Only relevant when the agent runs an external CLI (Codex / CC),
              so hidden for builtin. */}
          {usesExternalCliConfiguration && agent && (() => {
            // Read current policy; default to 'agenteam' for backwards compat.
            // runtimeConfig is on AgentConfig as a free-form record — keep the
            // narrow `as` cast so we don't expand its public schema unnecessarily.
            // Legacy disk values (the removed `'direct'` from 0.2.16 dev) fall
            // through the literal narrowing and read as default `'agenteam'`,
            // matching the server-side `resolveAgentEnvPolicy` validator.
            const rc = (agent.runtimeConfig as Record<string, unknown> | undefined) ?? {};
            const rawPolicy = (rc.envPolicy as { proxy?: unknown } | undefined)?.proxy;
            const proxyMode: RuntimeProxyPolicy =
              normalizeRuntimeProxyPolicy(rawPolicy) ?? 'agenteam';

            const onSelect = (next: RuntimeProxyPolicy) => {
              void patchAgentConfig(agent.id, { runtimeConfigPatch: { envPolicy: { proxy: next } } });
            };

            const radio = (
              value: RuntimeProxyPolicy,
              label: string,
            ) => (
              <label
                key={value}
                className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-xs transition-colors ${
                  proxyMode === value
                    ? 'border-[var(--accent-warm)] bg-[var(--accent-warm-subtle)]'
                    : 'border-[var(--line)] hover:border-[var(--line-strong)]'
                }`}
              >
                <input
                  type="radio"
                  name={`proxy-policy-${agent.id}`}
                  value={value}
                  checked={proxyMode === value}
                  onChange={() => onSelect(value)}
                  className="shrink-0"
                />
                <span className="font-medium text-[var(--ink)]">{label}</span>
              </label>
            );

            return (
              <div className="flex items-center gap-3">
                <label className="w-16 shrink-0 text-sm text-[var(--ink-muted)]">{t('agentSettings.basics.networkProxy')}</label>
                <div className="flex-1 grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {radio('agenteam', t('agentSettings.basics.proxyAgenTeam'))}
                  {radio('terminal', t('agentSettings.basics.proxyTerminal'))}
                </div>
              </div>
            );
          })()}
        </>
      )}

      {/* Product provider/model configuration is shared by Builtin and DSH. */}
      {usesProductConfiguration && (
      <div className="relative flex items-center gap-3">
        <label className="w-16 shrink-0 text-sm text-[var(--ink-muted)]">{t('agentSettings.basics.model')}</label>
        <button
          type="button"
          ref={modelButtonRef}
          aria-expanded={openPopup === 'model'}
          aria-haspopup="dialog"
          className="flex flex-1 items-center justify-between gap-2 rounded-lg border border-[var(--line)] px-3 py-1.5 text-left text-sm text-[var(--ink)] transition-colors hover:border-[var(--line-strong)]"
          onClick={() => setOpenPopup(openPopup === 'model' ? null : 'model')}
        >
          <span className="flex min-w-0 items-center gap-2">
            {effectiveModel && (
              <ModelVendorIcon
                modelId={effectiveModel}
                modelName={modelName}
                className="h-4 w-4 shrink-0"
              />
            )}
            <span className="truncate">{providerName} / {modelName}</span>
            {visibleReasoningEffortChoices && visibleReasoningEffortChoices.length > 0 && effectiveReasoningEffort !== 'default' && (
              <span className="shrink-0 rounded bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs text-[var(--ink-muted)]">
                {formatReasoningEffortLabel(effectiveReasoningEffort, tChat)}
              </span>
            )}
            {!isSelectedProviderAvailable && selectedProvider && (
              // Saved provider lost credentials — warn the user inline so
              // they don't hit a runtime error when a message fires.
              <span
                className="shrink-0 rounded px-1.5 py-0.5 text-xs font-medium text-[var(--warning)]"
                title={t('agentSettings.basics.providerUnavailableTitle')}
              >
                ⚠ {t('agentSettings.basics.unavailable')}
              </span>
            )}
          </span>
          <ChevronRightIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-subtle)]" />
        </button>

        <ChatModelPickerPopover
          open={openPopup === 'model'}
          onClose={() => setOpenPopup(null)}
          anchorRef={modelButtonRef}
          placement="bottom-start"
          groups={availableProviders.map<ModelPickerGroup>((p) => {
            const iconVendorHint =
              p.id === CODEX_SUBSCRIPTION_PROVIDER_ID
                ? 'openai'
                : (p.models[0]?.model || p.vendor || p.id);
            return {
              id: p.id,
              name: p.name,
              iconVendorHint,
              iconVendorName: p.name,
              models: p.models.map((m) => {
                const effort = resolveProviderModelEffortConfig(p, m);
                return {
                  id: m.model,
                  name: m.modelName || m.model,
                  groupId: p.id,
                  groupName: p.name,
                  modalities: m.inputModalities,
                  effortChoices: effort.effortChoices,
                  defaultReasoningEffort: effort.defaultReasoningEffort,
                  effortDescriptions: effort.effortDescriptions,
                  select: () => {
                    handleModelSelect(p.id, m.model);
                  },
                };
              }),
            };
          })}
          selectedGroupId={effectiveProviderId ?? undefined}
          selectedModelId={effectiveModel ?? undefined}
          reasoningEffort={effectiveReasoningEffort}
          onReasoningEffortChange={handleEffortSelect}
          activeEffortChoices={visibleReasoningEffortChoices}
          activeDefaultReasoningEffort={effortModel?.defaultReasoningEffort}
          activeEffortDescriptions={activeProductEffortDescriptions}
          activeModelDisplayName={modelName}
          showProviderSettings
          onOpenProviderSettings={() => {
            setOpenPopup(null);
            openProviderSettings();
          }}
          onSetupProvider={() => {
            setOpenPopup(null);
            openProviderSettings();
          }}
        />
      </div>
      )}

      {usesExternalCliConfiguration && agent && (() => {
        const externalEffort = agentRuntimeConfig?.reasoningEffort ?? 'default';
        if (isAntigravity) {
          const normalizedAgyModels = normalizeAntigravityRuntimeModels(antigravityCatalog.models);
          const selectedAgyModel = agentRuntimeConfig?.model
            ? findAntigravityRuntimeModel(normalizedAgyModels, agentRuntimeConfig.model)
            : undefined;
          const selectedAgyValue = selectedAgyModel?.value ?? agentRuntimeConfig?.model;
          const agyDisplayName = resolveAntigravityModelDisplayName(
            normalizedAgyModels,
            agentRuntimeConfig?.model,
            t('agentSettings.basics.defaultModel'),
          );
          const agyEffortConfig = selectedAgyModel
            ? resolveRuntimeModelEffortConfig('antigravity', selectedAgyModel, normalizedAgyModels)
            : {
                effortChoices: agentRuntimeConfig?.model
                  ? antigravityEffortChoicesForModel(normalizedAgyModels, agentRuntimeConfig.model)
                  : null,
                defaultReasoningEffort: undefined,
                effortDescriptions: REASONING_EFFORT_DESCRIPTIONS,
              };
          const agyGroups: ModelPickerGroup[] = [{
            id: ANTIGRAVITY_CLI_PROVIDER_ID,
            name: 'Antigravity',
            iconVendorHint: 'antigravity',
            hasWarning: Boolean(antigravityCatalog.error),
            notice: antigravityCatalog.error ? (
              <div className="flex items-start justify-between gap-2 px-2 py-2 text-xs text-[var(--ink-muted)]">
                <span role="status">{tChat('input.runtimeModelCatalogFailed')}</span>
                <button type="button" className="shrink-0 text-[var(--accent)] hover:underline" onClick={antigravityCatalog.retry}>
                  {tChat('input.refreshModelCatalog')}
                </button>
              </div>
            ) : antigravityCatalog.loading && normalizedAgyModels.length === 0 ? (
              <div role="status" className="flex items-center gap-2 px-2 py-2 text-xs text-[var(--ink-muted)]">
                <LoaderIcon aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
                {tChat('input.modelCatalogLoading')}
              </div>
            ) : undefined,
            models: normalizedAgyModels.map((model) => {
              const effort = resolveRuntimeModelEffortConfig('antigravity', model, normalizedAgyModels);
              return {
                id: model.value,
                name: model.displayName,
                groupId: ANTIGRAVITY_CLI_PROVIDER_ID,
                groupName: 'Antigravity',
                effortChoices: effort.effortChoices,
                defaultReasoningEffort: effort.defaultReasoningEffort,
                effortDescriptions: effort.effortDescriptions,
                select: () => handleExternalModelSelect(model.value, effort.effortChoices, effort.defaultReasoningEffort),
              };
            }),
          }];
          return (
            <div className="relative flex items-center gap-3">
              <label className="w-16 shrink-0 text-sm text-[var(--ink-muted)]">{t('agentSettings.basics.model')}</label>
              <button
                type="button"
                ref={modelButtonRef}
                aria-expanded={openPopup === 'model'}
                aria-haspopup="dialog"
                className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg border border-[var(--line)] px-3 py-1.5 text-left text-sm text-[var(--ink)] hover:border-[var(--line-strong)]"
                onClick={() => setOpenPopup(openPopup === 'model' ? null : 'model')}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <ModelVendorIcon
                    modelId={agentRuntimeConfig?.model || 'antigravity'}
                    modelName={agyDisplayName}
                    className="h-4 w-4 shrink-0"
                  />
                  <span className="truncate">{agyDisplayName}</span>
                  {agyEffortConfig.effortChoices && agyEffortConfig.effortChoices.length > 0 && externalEffort !== 'default' && (
                    <span className="shrink-0 rounded bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs text-[var(--ink-muted)]">
                      {formatReasoningEffortLabel(externalEffort, tChat)}
                    </span>
                  )}
                </span>
                <ChevronRightIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-subtle)]" />
              </button>
              <ChatModelPickerPopover
                open={openPopup === 'model'}
                onClose={() => setOpenPopup(null)}
                anchorRef={modelButtonRef}
                placement="bottom-start"
                groups={agyGroups}
                selectedGroupId={agentRuntimeConfig?.model ? ANTIGRAVITY_CLI_PROVIDER_ID : undefined}
                selectedModelId={selectedAgyValue}
                reasoningEffort={externalEffort}
                onReasoningEffortChange={handleEffortSelect}
                activeEffortChoices={agyEffortConfig.effortChoices}
                activeDefaultReasoningEffort={agyEffortConfig.defaultReasoningEffort}
                activeEffortDescriptions={agyEffortConfig.effortDescriptions}
                activeModelDisplayName={agyDisplayName}
                topAction={{
                  label: t('agentSettings.basics.defaultModel'),
                  icon: <ZapIcon aria-hidden="true" className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />,
                  selected: !agentRuntimeConfig?.model,
                  onSelect: () => handleExternalModelSelect(undefined),
                }}
              />
            </div>
          );
        }

        if (isClaudeCode || isSystemCodex) {
          const runtimeKey: RuntimeType = isClaudeCode ? 'claude-code' : 'codex';
          const groupId = isClaudeCode ? CLAUDE_CODE_CLI_PROVIDER_ID : SYSTEM_CODEX_PROVIDER_ID;
          const groupName = isClaudeCode ? 'Claude Code' : 'Codex CLI';
          const iconVendorHint = isClaudeCode ? 'claude' : 'openai';
          const rawModels = isClaudeCode
            ? CC_MODELS.filter((m) => m.value.trim().length > 0)
            : codexCatalog.models;
          const selectedModelInfo = agentRuntimeConfig?.model
            ? findRuntimeModel(rawModels, agentRuntimeConfig.model, runtimeKey)
            : undefined;
          const selectedModelValue = selectedModelInfo?.value ?? agentRuntimeConfig?.model;
          const extDisplayName = agentRuntimeConfig?.model
            ? resolveRuntimeModelDisplayName(rawModels, agentRuntimeConfig.model, agentRuntimeConfig.model, runtimeKey)
            : t('agentSettings.basics.defaultModel');
          const extEffortConfig = selectedModelInfo
            ? resolveRuntimeModelEffortConfig(runtimeKey, selectedModelInfo)
            : {
                effortChoices: agentRuntimeConfig?.model
                  ? reasoningEffortChoices(runtimeKey, undefined, undefined, agentRuntimeConfig.model)
                  : null,
                defaultReasoningEffort: undefined,
                effortDescriptions: REASONING_EFFORT_DESCRIPTIONS,
              };
          const extGroups: ModelPickerGroup[] = [{
            id: groupId,
            name: groupName,
            iconVendorHint,
            hasWarning: isSystemCodex && Boolean(codexCatalog.error),
            notice: isSystemCodex && codexCatalog.error ? (
              <div className="flex items-start justify-between gap-2 px-2 py-2 text-xs text-[var(--ink-muted)]">
                <span role="status">{tChat('input.runtimeModelCatalogFailed')}</span>
                <button type="button" className="shrink-0 text-[var(--accent)] hover:underline" onClick={codexCatalog.retry}>
                  {tChat('input.refreshModelCatalog')}
                </button>
              </div>
            ) : isSystemCodex && codexCatalog.loading && rawModels.length === 0 ? (
              <div role="status" className="flex items-center gap-2 px-2 py-2 text-xs text-[var(--ink-muted)]">
                <LoaderIcon aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
                {tChat('input.modelCatalogLoading')}
              </div>
            ) : undefined,
            models: rawModels.map((model) => {
              const effort = resolveRuntimeModelEffortConfig(runtimeKey, model);
              return {
                id: model.value,
                name: model.displayName || model.value,
                groupId,
                groupName,
                effortChoices: effort.effortChoices,
                defaultReasoningEffort: effort.defaultReasoningEffort,
                effortDescriptions: effort.effortDescriptions,
                select: () => handleExternalModelSelect(model.value, effort.effortChoices, effort.defaultReasoningEffort),
              };
            }),
          }];
          return (
            <div className="relative flex items-center gap-3">
              <label className="w-16 shrink-0 text-sm text-[var(--ink-muted)]">{t('agentSettings.basics.model')}</label>
              <button
                type="button"
                ref={modelButtonRef}
                aria-expanded={openPopup === 'model'}
                aria-haspopup="dialog"
                className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg border border-[var(--line)] px-3 py-1.5 text-left text-sm text-[var(--ink)] hover:border-[var(--line-strong)]"
                onClick={() => setOpenPopup(openPopup === 'model' ? null : 'model')}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <ModelVendorIcon
                    modelId={agentRuntimeConfig?.model || iconVendorHint}
                    modelName={extDisplayName}
                    className="h-4 w-4 shrink-0"
                  />
                  <span className="truncate">{extDisplayName}</span>
                  {extEffortConfig.effortChoices && extEffortConfig.effortChoices.length > 0 && externalEffort !== 'default' && (
                    <span className="shrink-0 rounded bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs text-[var(--ink-muted)]">
                      {formatReasoningEffortLabel(externalEffort, tChat)}
                    </span>
                  )}
                </span>
                <ChevronRightIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-subtle)]" />
              </button>
              <ChatModelPickerPopover
                open={openPopup === 'model'}
                onClose={() => setOpenPopup(null)}
                anchorRef={modelButtonRef}
                placement="bottom-start"
                groups={extGroups}
                selectedGroupId={agentRuntimeConfig?.model ? groupId : undefined}
                selectedModelId={selectedModelValue}
                reasoningEffort={externalEffort}
                onReasoningEffortChange={handleEffortSelect}
                activeEffortChoices={extEffortConfig.effortChoices}
                activeDefaultReasoningEffort={extEffortConfig.defaultReasoningEffort}
                activeEffortDescriptions={extEffortConfig.effortDescriptions}
                activeModelDisplayName={extDisplayName}
                topAction={{
                  label: t('agentSettings.basics.defaultModel'),
                  icon: <ZapIcon aria-hidden="true" className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />,
                  selected: !agentRuntimeConfig?.model,
                  onSelect: () => handleExternalModelSelect(undefined),
                }}
              />
            </div>
          );
        }

        return null;
      })()}

      {(usesProductConfiguration || isAntigravity) && (
      <div className="relative flex items-center gap-3">
        <label className="w-16 shrink-0 text-sm text-[var(--ink-muted)]">{t('agentSettings.basics.permission')}</label>
        <button
          ref={permissionButtonRef}
          className="flex flex-1 items-center justify-between rounded-lg border border-[var(--line)] px-3 py-1.5 text-left text-sm text-[var(--ink)] transition-colors hover:border-[var(--line-strong)]"
          onClick={() => setOpenPopup(openPopup === 'permission' ? null : 'permission')}
        >
          <span className="flex items-center gap-1.5">
            <PermissionModeIcon
              value={permissionMode.value}
              runtime={currentRuntime}
              fallback={permissionMode.icon}
              className="h-4 w-4 shrink-0"
            />
            {permissionMode.label}
          </span>
          <ChevronRightIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-subtle)]" />
        </button>

        <Popover
          open={openPopup === 'permission'}
          onClose={() => setOpenPopup(null)}
          anchorRef={permissionButtonRef}
          placement="bottom-start"
          className="composer-toolbar-menu-enter w-72 py-1"
        >
          <PermissionModeMenuContent
            items={permissionModeChoices.filter(mode => !('hidden' in mode && mode.hidden))}
            selectedValue={permissionMode.value}
            runtime={currentRuntime}
            header={tChat('input.permissionModeHeader')}
            onSelect={handlePermissionSelect}
          />
        </Popover>
      </div>
      )}

      {/* #324 推理强度 — hidden only for external CLI runtimes. */}
      {usesProductConfiguration && visibleReasoningEffortChoices !== null && (
      <div className="relative flex items-center gap-3">
        <label className="w-16 shrink-0 text-sm text-[var(--ink-muted)]">{t('agentSettings.basics.reasoningEffort')}</label>
        <button
          ref={effortButtonRef}
          aria-expanded={openPopup === 'effort'}
          className="flex flex-1 items-center justify-between rounded-lg border border-[var(--line)] px-3 py-1.5 text-left text-sm text-[var(--ink)] transition-colors hover:border-[var(--line-strong)]"
          onClick={() => setOpenPopup(openPopup === 'effort' ? null : 'effort')}
        >
          <span>{effectiveReasoningEffort === 'default' ? defaultEffortLabel : effectiveReasoningEffort}</span>
          <ChevronRightIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-subtle)]" />
        </button>

        <Popover
          open={openPopup === 'effort'}
          onClose={() => setOpenPopup(null)}
          anchorRef={effortButtonRef}
          placement="bottom-start"
          className="max-h-[300px] w-[280px] overflow-y-auto overscroll-contain rounded-xl p-2"
        >
          {['default', ...(visibleReasoningEffortChoices ?? [])].map(level => (
            <button
              key={level}
              className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-left transition-colors ${
                effectiveReasoningEffort === level
                  ? 'bg-[var(--accent-warm-muted)] text-[var(--accent-warm)]'
                  : 'text-[var(--ink)] hover:bg-[var(--hover-bg)]'
              }`}
              onClick={() => handleEffortSelect(level)}
            >
              <span className="shrink-0 text-sm font-medium">{level === 'default' ? defaultEffortLabel : level}</span>
              <span title={usesManagedCodexProvider ? effortModel?.supportedReasoningEfforts?.find(option => option.reasoningEffort === level)?.description : undefined} className="ml-3 min-w-0 truncate text-xs text-[var(--ink-muted)]">
                {usesManagedCodexProvider ? effortModel?.supportedReasoningEfforts?.find(option => option.reasoningEffort === level)?.description ?? '' : t(`agentSettings.reasoning.descriptions.${level}`, {
                  defaultValue: REASONING_EFFORT_DESCRIPTIONS[level] ?? '',
                })}
              </span>
            </button>
          ))}
        </Popover>
      </div>
      )}

      {/* Antigravity accepts the workspace selection at native Session creation. */}
      {(usesProductConfiguration || currentRuntime === 'antigravity') && (
      <div className="relative flex items-center gap-3">
        <label className="w-16 shrink-0 text-sm text-[var(--ink-muted)]">{t('agentSettings.basics.tools')}</label>
        <button
          ref={toolsButtonRef}
          aria-expanded={openPopup === 'mcp'}
          className="flex flex-1 items-center justify-between rounded-lg border border-[var(--line)] px-3 py-1.5 text-left text-sm text-[var(--ink)] transition-colors hover:border-[var(--line-strong)]"
          onClick={() => setOpenPopup(openPopup === 'mcp' ? null : 'mcp')}
        >
          <span className="truncate">{mcpSummary}</span>
          <ChevronRightIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-subtle)]" />
        </button>

        <Popover
          open={openPopup === 'mcp'}
          onClose={() => setOpenPopup(null)}
          anchorRef={toolsButtonRef}
          placement="bottom-start"
          className="max-h-[300px] w-[320px] overflow-y-auto overscroll-contain rounded-xl p-2"
        >
          {availableMcpServers.length === 0 ? (
            <p className="px-3 py-2 text-xs text-[var(--ink-subtle)]">
              {t('agentSettings.basics.noGlobalTools')}
            </p>
          ) : (
            availableMcpServers.map(server => {
              const checked = effectiveMcpServers?.includes(server.id) ?? false;
              return (
                <label
                  key={server.id}
                  className="flex cursor-pointer items-center gap-3 rounded-lg p-2 transition-colors hover:bg-[var(--hover-bg)]"
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => handleMcpToggle(server.id)}
                    className="h-4 w-4 rounded border-[var(--line)]"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm text-[var(--ink)]">{server.name}</p>
                    {server.description && (
                      <p className="truncate text-xs text-[var(--ink-muted)]">{server.description}</p>
                    )}
                  </div>
                </label>
              );
            })
          )}
        </Popover>
      </div>
      )}

      {/* Plugins (PRD 0.2.17) — same shape as MCP row above. Hidden for
       *  external CLI runtimes (CC/Codex manage their own plugins).
       *  Renders nothing when no plugin is globally visible — avoids an
       *  empty "未启用插件" row for users who haven't installed any. */}
      {usesProductConfiguration && visiblePlugins.length > 0 && (
      <div className="relative flex items-center gap-3">
        <label className="w-16 shrink-0 text-sm text-[var(--ink-muted)]">{t('agentSettings.basics.plugins')}</label>
        <button
          className="flex flex-1 items-center justify-between rounded-lg border border-[var(--line)] px-3 py-1.5 text-left text-sm text-[var(--ink)] transition-colors hover:border-[var(--line-strong)]"
          onClick={() => setOpenPopup(openPopup === 'plugins' ? null : 'plugins')}
        >
          <span className="truncate">{pluginSummary}</span>
          <ChevronRightIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-subtle)]" />
        </button>

        {openPopup === 'plugins' && (
          <>
            <div className="fixed inset-0 z-40" onMouseDown={(e) => { if (e.target === e.currentTarget) setOpenPopup(null); }} />
            <div className="absolute left-20 top-0 z-50 max-h-[300px] w-[320px] overflow-y-auto overscroll-contain rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-2 shadow-lg">
              {visiblePlugins.map(plugin => {
                const checked = effectiveEnabledPlugins?.includes(plugin.id) ?? false;
                return (
                  <label
                    key={plugin.id}
                    className="flex cursor-pointer items-center gap-3 rounded-lg p-2 transition-colors hover:bg-[var(--hover-bg)]"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => handlePluginToggle(plugin.id)}
                      className="h-4 w-4 rounded border-[var(--line)]"
                    />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm text-[var(--ink)]">{plugin.name}</p>
                      {plugin.description && (
                        <p className="truncate text-xs text-[var(--ink-muted)]">{plugin.description}</p>
                      )}
                    </div>
                  </label>
                );
              })}
            </div>
          </>
        )}
      </div>
      )}
    </div>
  );
}
