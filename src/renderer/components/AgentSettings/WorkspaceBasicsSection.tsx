import {
  ChatModelPickerPopover,
  formatReasoningEffortLabel,
  type ModelPickerGroup,
} from '@/components/chat-input/ChatModelPickerPopover';
import { ModelVendorIcon, resolveProviderIconHint } from '@/components/ModelVendorIcon';
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
} from '../../../shared/executionTarget';
import type { AgentConfigMutation } from '../../../shared/agentConfigMutation';
// Metadata (name/icon) writes to both Project and AgentConfig.

import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { ChevronRightIcon, LoaderIcon, ZapIcon } from '@/components/icons';
import { useConfig } from '@/hooks/useConfig';
import { useAvailableProviders } from '@/hooks/useAvailableProviders';
import { patchAgentConfig, patchAgentProjectConfig } from '@/config/services/agentConfigService';
import { ProjectDisplayNameConflictError } from '@/config/services/projectService';
import {
  findProjectWithDuplicateDisplayName,
  normalizeProjectDisplayName,
} from '../../../shared/projectDisplayName';
import { isProviderAvailable } from '@/config/services/providerService';
import { CUSTOM_EVENTS } from '@/../shared/constants';
import { PERMISSION_MODES, type Project } from '@/config/types';
import type { AgentConfig } from '../../../shared/types/agent';
import {
  reconcileReasoningEffortForChoices,
  resolveProviderModelEffortConfig,
  resolveRuntimeModelEffortConfig,
} from '@/utils/modelPickerEffort';
import { DEFAULT_WORKSPACE_ICON } from '@/assets/workspace-icons';
import WorkspaceIconGrid, { WORKSPACE_ICON_GRID_PANEL_CLASS } from '../launcher/WorkspaceIconGrid';
import WorkspaceIcon from '../launcher/WorkspaceIcon';
import { PermissionModeIcon, PermissionModeMenuContent, type PermissionModeMenuItem } from '../PermissionModeMenu';
import { Popover } from '../ui/Popover';
import type { RuntimeType, RuntimeConfig, RuntimeProxyPolicy } from '../../../shared/types/runtime';
import { ANTIGRAVITY_FULL_ACCESS, CC_MODELS, normalizeRuntimeProxyPolicy, getRuntimePermissionModes, isAgentRuntimeSelectorAvailable, projectPermissionModeForRuntime, resolveAgentRuntimeSelection, resolveEffectiveRuntime } from '../../../shared/types/runtime';
import {
  getDefaultNewSessionPermissionMode,
  translatePermissionModeBetweenRuntimes,
} from '../../../shared/runtimeBirthFields';
import { isRuntimeBackedProvider, agentUsesManagedCodexProvider, toProviderExecutionIntent } from '../../../shared/providerExecution';
import { useAntigravityCatalog } from '@/hooks/useAntigravityCatalog';
import { openExternal } from '@/utils/openExternal';
import { reasoningEffortChoices } from '../../../shared/reasoningEffort';
import { useRuntimeModelCatalog } from '@/hooks/useRuntimeModelCatalog';
import { useRuntimeDetections } from '@/hooks/useRuntimeDetections';
import { useToast } from '@/components/Toast';
import {
  isProviderModelCompatibleWithRuntime,
} from '@/utils/runtimeProviderProjection';
import {
  ANTIGRAVITY_INSTALL_DOCS_URL,
  filterVisibleProvidersForModelMenu,
  normalizeAntigravityRuntimeModels,
} from '@/utils/antigravityCatalog';
import {
  findRuntimeModel,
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
  const availableProviders = useMemo(
    () => filterVisibleProvidersForModelMenu(credentialedProviders.filter(provider => provider.models.length > 0)),
    [credentialedProviders],
  );
  const hasManagedCodex = availableProviders.some(provider => isRuntimeBackedProvider(provider));
  const toast = useToast();
  // Derive canonical name from project — use as initializer key to reset input
  const canonicalName = useMemo(
    () => resolveTeamDisplayName({ project, agent, workspacePath: agentDir }),
    [agent, agentDir, project],
  );
  const [name, setName] = useState(canonicalName);
  const [nameSubmitError, setNameSubmitError] = useState<string | null>(null);
  const [openPopup, setOpenPopup] = useState<'icon' | 'model' | 'permission' | null>(null);
  const pendingModelPatchRef = useRef<{ patch: AgentConfigMutation; notifyOnFailure?: boolean } | null>(null);
  const modelButtonRef = useRef<HTMLButtonElement>(null);
  const permissionButtonRef = useRef<HTMLButtonElement>(null);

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

  const showCli = (runtime: 'antigravity' | 'codex' | 'claude-code') =>
    !!agent && runtimeSelectorAvailable && (currentRuntime === runtime
      || (runtimeDetection.detections[runtime].installed && !(runtime === 'codex' && hasManagedCodex)));
  const antigravityCatalog = useAntigravityCatalog({
    detection: runtimeDetection.detections.antigravity,
    enabled: openPopup === 'model' && showCli('antigravity'),
    onRedetect: runtimeDetection.retry,
  });
  const codexCatalog = useRuntimeModelCatalog('codex', openPopup === 'model' && showCli('codex'));

  // Sync name when canonical name changes externally
  useEffect(() => {
    setName(canonicalName);
  }, [canonicalName]);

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

  const effectivePermissionMode = usesExternalCliConfiguration
    ? projectPermissionModeForRuntime(agentRuntimeConfig?.permissionMode, currentRuntime)
      ?? getDefaultNewSessionPermissionMode(currentRuntime, config.defaultPermissionMode)
    : projectPermissionModeForRuntime(agent?.permissionMode, currentRuntime)
      ?? projectPermissionModeForRuntime(project?.permissionMode, currentRuntime)
      ?? getDefaultNewSessionPermissionMode(currentRuntime, config.defaultPermissionMode);
  const permissionTextKey = isAntigravity ? 'antigravityPermissionModes' : 'permissionModes';
  const permissionModeChoices = usesExternalCliConfiguration
    ? getRuntimePermissionModes(currentRuntime).map(mode => ({
        ...mode,
        label: tChat(`input.${permissionTextKey}.${mode.value}.label`, { defaultValue: mode.label }),
        description: tChat(`input.${permissionTextKey}.${mode.value}.description`, { defaultValue: mode.description }),
      }))
    : PERMISSION_MODES.map(mode => permissionText(mode.value, t));
  const permissionMode = permissionModeChoices.find(mode => mode.value === effectivePermissionMode)
    ?? permissionModeChoices[0]!;


  const permissionFor = (target: RuntimeType) =>
    translatePermissionModeBetweenRuntimes(effectivePermissionMode, currentRuntime, target)
    ?? getDefaultNewSessionPermissionMode(target, config.defaultPermissionMode);

  const handleModelSelect = (providerId: string, model: string) => {
    const productSwitch: AgentConfigMutation = usesExternalCliConfiguration
      ? { runtime: 'builtin', permissionMode: permissionFor('builtin') as AgentConfig['permissionMode'] }
      : {};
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
      scheduleModelPatch({ ...productSwitch, providerId, model, runtimeBackedProviderSelection: intent, reasoningEffort: effort });
    } else {
      const currentEffort = agent?.reasoningEffort;
      const nextEffort = reconcileReasoningEffortForChoices(currentEffort, effortConfig.effortChoices, {
        defaultReasoningEffort: effortConfig.defaultReasoningEffort,
        emptyValue: 'default',
      });
      const patch: AgentConfigMutation = { ...productSwitch, providerId, model };
      if (currentEffort && nextEffort !== currentEffort) {
        patch.reasoningEffort = nextEffort;
      }
      scheduleModelPatch(patch);
    }
    setOpenPopup(null);
  };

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

  const handleExternalModelSelect = (
    runtime: RuntimeType, model?: string, choices?: readonly string[] | null, defaultReasoningEffort?: string,
  ) => {
    const switching = runtime !== currentRuntime;
    const reasoningEffort = model
      ? reconcileReasoningEffortForChoices(switching ? undefined : agentRuntimeConfig?.reasoningEffort, choices ?? null, {
          defaultReasoningEffort, emptyValue: 'default',
        })
      : 'default';
    scheduleModelPatch({
      ...(switching ? { runtime } : {}),
      runtimeConfigPatch: {
        ...(switching ? { source: 'system-cli', permissionMode: permissionFor(runtime) } : {}),
        model, reasoningEffort,
      },
    }, true);
    setOpenPopup(null);
  };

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

  const openProviderSettings = useCallback(() => {
    window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_SETTINGS, {
      detail: { section: 'providers' },
    }));
    setOpenPopup(null);
  }, []);


  const groups: ModelPickerGroup[] = availableProviders.map((p) => {
    const iconVendorHint = resolveProviderIconHint(p);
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
          hideReasoningEffort: m.hideReasoningEffort === true,
          defaultReasoningEffort: effort.defaultReasoningEffort,
          effortDescriptions: effort.effortDescriptions,
          select: () => {
            handleModelSelect(p.id, m.model);
          },
        };
      }),
    };
  });

  const { readiness } = antigravityCatalog;
  const needsUpdate = readiness === 'protocol_outdated';
  const needsAction = needsUpdate || readiness === 'auth_required';
  const cliGroups = [
    { runtime: 'claude-code', id: CLAUDE_CODE_CLI_PROVIDER_ID, name: 'Claude Code', iconVendorHint: 'claude',
      models: CC_MODELS.filter(m => m.value.trim()), catalog: undefined },
    { runtime: 'codex', id: SYSTEM_CODEX_PROVIDER_ID, name: 'Codex CLI', iconVendorHint: 'openai',
      models: codexCatalog.models, catalog: codexCatalog },
    { runtime: 'antigravity', id: ANTIGRAVITY_CLI_PROVIDER_ID, name: 'Antigravity CLI', iconVendorHint: 'antigravity',
      models: needsAction ? [] : normalizeAntigravityRuntimeModels(antigravityCatalog.models),
      catalog: {
        error: antigravityCatalog.error || readiness === 'unavailable',
        loading: antigravityCatalog.loading,
        retry: antigravityCatalog.refresh,
      } },
  ] as const;
  for (const { runtime, id, name, iconVendorHint, models, catalog } of cliGroups) {
    if (!showCli(runtime)) continue;
    const actionRequired = runtime === 'antigravity' && needsAction;
    const failed = Boolean(catalog?.error) && !models.length;
    groups.push({
      id, name, iconVendorHint,
      hasWarning: actionRequired || failed,
      notice: actionRequired ? (
        <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs" role="status">
          <span className={needsUpdate ? 'text-[var(--warning)]' : 'text-[var(--ink-muted)]'}>
            {needsUpdate ? tChat('input.antigravityStatus.needsUpdate') : tChat('input.antigravityStatus.notLoggedIn')}
          </span>
          <button type="button" className="shrink-0 text-[var(--accent)] hover:underline"
            onClick={() => void openExternal(ANTIGRAVITY_INSTALL_DOCS_URL)}>
            {needsUpdate ? tChat('input.antigravityStatus.updateAction') : tChat('input.antigravityStatus.loginAction')}
          </button>
        </div>
      ) : failed && catalog ? (
        <div className="flex items-start justify-between gap-2 px-2 py-2 text-xs text-[var(--ink-muted)]">
          <span role="status">{tChat('input.runtimeModelCatalogFailed')}</span>
          <button type="button" className="shrink-0 text-[var(--accent)] hover:underline" onClick={catalog.retry}>
            {tChat('input.refreshModelCatalog')}
          </button>
        </div>
      ) : catalog?.loading && models.length === 0 ? (
        <div role="status" className="flex items-center gap-2 px-2 py-2 text-xs text-[var(--ink-muted)]">
          <LoaderIcon aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
          {tChat('input.modelCatalogLoading')}
        </div>
      ) : undefined,
      models: models.map(model => {
        const effort = resolveRuntimeModelEffortConfig(runtime, model, models);
        return {
          id: model.value, name: model.displayName || model.value, groupId: id, groupName: name,
          ...effort,
          select: () => handleExternalModelSelect(runtime, model.value, effort.effortChoices, effort.defaultReasoningEffort),
        };
      }),
    });
  }

  const cli = cliGroups.find(group => group.runtime === currentRuntime);
  const cliModel = cli && agentRuntimeConfig?.model
    ? findRuntimeModel(cli.models, agentRuntimeConfig.model, cli.runtime) : undefined;
  const selectedProvider = cli ? undefined : providers.find(p => p.id === effectiveProviderId);
  const effectiveModel = cli ? cliModel?.value ?? agentRuntimeConfig?.model
    : agent?.model ?? project?.model ?? selectedProvider?.primaryModel;
  const providerName = cli?.name ?? selectedProvider?.name ?? t('agentSettings.basics.defaultProvider');
  const modelName = cli
    ? resolveRuntimeModelDisplayName(cli.models, effectiveModel, t('agentSettings.basics.defaultModel'), cli.runtime)
    : resolveProviderModelDisplayName(selectedProvider, effectiveModel, t('agentSettings.basics.notSet'));
  const selectedGroupId = cli?.id ?? effectiveProviderId;
  const activeModel = groups.find(group => group.id === selectedGroupId)?.models.find(model => model.id === effectiveModel);
  const effectiveReasoningEffort = ((cli || usesManagedCodexProvider)
    ? agentRuntimeConfig?.reasoningEffort : agent?.reasoningEffort) ?? 'default';
  // The native catalog loads lazily. Preserve the saved tier on the closed
  // trigger without inventing selectable tiers for an unknown ACP model.
  const activeEffortChoices = activeModel ? activeModel.effortChoices
    : cli && effectiveModel ? reasoningEffortChoices(cli.runtime, undefined, undefined, effectiveModel) : null;
  const showSavedEffort = effectiveReasoningEffort !== 'default'
    && (!!activeEffortChoices?.length || (!!cli && !!effectiveModel && !activeModel));
  const isSelectedProviderAvailable = selectedProvider
    ? isProviderAvailable(selectedProvider, apiKeys, providerVerifyStatus)
      && isProviderModelCompatibleWithRuntime(
        currentRuntime,
        selectedProvider,
        effectiveModel ?? selectedProvider.primaryModel,
      )
    : true;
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


      <h3 className="border-t border-[var(--line)] pt-3 text-sm font-medium text-[var(--ink)]">
        {t('agentSettings.basics.defaultConfig')}
      </h3>
      <div className="relative flex items-center gap-3">
        <label className="w-16 shrink-0 text-sm text-[var(--ink-muted)]">{t('agentSettings.basics.model')}</label>
        <button
          type="button"
          ref={modelButtonRef}
          aria-expanded={openPopup === 'model'}
          aria-haspopup="dialog"
          className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg border border-[var(--line)] px-3 py-1.5 text-left text-sm text-[var(--ink)] transition-colors hover:border-[var(--line-strong)]"
          onClick={() => setOpenPopup(openPopup === 'model' ? null : 'model')}
        >
          <span className="flex min-w-0 items-center gap-2">
            {(effectiveModel || cli) && (
              <ModelVendorIcon
                modelId={effectiveModel || cli?.iconVendorHint || ''}
                modelName={modelName}
                className="h-4 w-4 shrink-0"
              />
            )}
            <span className="inline-flex min-w-0 items-baseline gap-2">
              <span className="truncate">{providerName} / {modelName}</span>
              {showSavedEffort && (
                <span className="shrink-0 rounded bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs text-[var(--ink-muted)]">
                  {formatReasoningEffortLabel(effectiveReasoningEffort, tChat)}
                </span>
              )}
            </span>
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
          groups={groups}
          selectedGroupId={selectedGroupId ?? undefined}
          selectedModelId={effectiveModel}
          reasoningEffort={effectiveReasoningEffort}
          onReasoningEffortChange={handleEffortSelect}
          activeEffortChoices={activeEffortChoices}
          activeDefaultReasoningEffort={activeModel?.defaultReasoningEffort}
          activeEffortDescriptions={activeModel?.effortDescriptions}
          topAction={cli && !(isAntigravity && needsAction) ? {
            label: t('agentSettings.basics.defaultModel'),
            icon: <ZapIcon aria-hidden="true" className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />,
            selected: !effectiveModel,
            onSelect: () => handleExternalModelSelect(cli.runtime),
          } : undefined}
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
    </div>
  );
}
