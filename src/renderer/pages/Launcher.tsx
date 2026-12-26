import { useReviewControls } from '@/features/peer-review/ReviewComposer';
import { evaluatePeerReviewSend } from '@/features/peer-review/peerReviewConfig';
import { resolveDefaultWorkspaceProject } from '@/components/launcher/WorkspaceSelector';
import { sessionRuntimePresentation } from '@/components/runtimePresentation';
import { clampEffortForProviderModel } from '@/utils/reasoningEffortClamp';
import { reasoningEffortAfterModelChange } from '../../shared/reasoningEffort';
/**
 * Launcher - Main entry page for AgenTeam
 * Lightweight new-work page. Global navigation and workspace/session history
 * live in the App Shell sidebar; this page owns only launch composition.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { perfMark } from '@/utils/perfMark';
import { RENDERER_PERF_PHASE } from '../../shared/perfTrace';

import { track } from '@/analytics';
import type { EntryIntent, Surface } from '@/analytics';
import { type ImageAttachment } from '@/components/SimpleChatInput';
import {
  deleteComposerDraft,
  LAUNCHER_DRAFT_KEY,
} from '@/components/chat-input/composerDraftStore';
import { projectTaskExecutionOverrides } from '@/utils/taskProviderProjection';
import {
  coerceRuntimeBirthPermissionMode,
  getDefaultNewSessionPermissionMode,
  mapPermissionModeAcrossRuntimes,
} from '../../shared/runtimeBirthFields';
import { useToast } from '@/components/Toast';
import { BrandSection } from '@/components/launcher';
type LauncherMode = 'chat' | 'knowledge';
import MemoryCenter from '@/features/knowledge/MemoryCenter';
import { useConfig } from '@/hooks/useConfig';
import { useBrowserResourceReady } from '@/hooks/useBrowserResourceReady';
import {
  type Project,
  type PermissionMode,
  type McpServerDefinition,
  isProjectActiveForUser,
  isProjectVisibleToUser,
} from '@/config/types';
import {
  applyBuiltinBrowserExecutionToolToggle,
  MANAGED_BROWSER_MCP_ID,
} from '../../shared/browserTools';
import { workspacePathsEqual } from '../../shared/workspacePath';
import { canManageSessionExtensions } from '../../shared/teamAi';
import { getInheritedDefaultModel } from '../../shared/providerRoute';
import { resolveAvailableDefaultModel } from '@/config/services/providerService';
import {
  getAllMcpServers,
  getEnabledMcpServerIds,
  isImageUnderstandingSelectionAvailable,
  resolveProvider,
  pairBuiltinSelection,
} from '@/config/configService';
import { resolveProviderDefaultReasoningEffort } from '../../shared/reasoningEffort';
import {
  patchAgentConfig,
  patchAgentProjectConfig,
  getAgentById,
} from '@/config/services/agentConfigService';
import { persistInputOptionChange } from '@/api/persistInputOption';
import { toggleUnifiedPlugin } from '@/api/unifiedPlugins';
import { OFFICIAL_PLUGIN_SPECS } from '../../shared/unifiedPlugin';
import { createCronTask, startCronTask } from '@/api/cronTaskClient';
import type {
  RuntimeSource,
  RuntimeType,
  RuntimePermissionMode,
} from '../../shared/types/runtime';
import {
  CC_MODELS,
  CC_PERMISSION_MODES,
  ANTIGRAVITY_PERMISSION_MODES,
  CODEX_PERMISSION_MODES,
  isAgentRuntimeSelectorAvailable,
  projectPermissionModeForRuntime,
  resolveAgentRuntimeSelection,
  resolveEffectiveRuntime,
} from '../../shared/types/runtime';
import {
  agentUsesManagedCodexProvider,
  isRuntimeBackedProvider,
  isRuntimeBackedProviderId,
  toProviderExecutionIntent,
} from '../../shared/providerExecution';
import {
  IMAGE_UNDERSTANDING_TOOL_ID,
  TOGGLEABLE_OFFICIAL_TOOLS,
  normalizeOfficialToolIds,
  type OfficialToolId,
} from '../../shared/official-tools';
import { useRuntimeModelCatalog } from '@/hooks/useRuntimeModelCatalog';
import { useRuntimeDetections } from '@/hooks/useRuntimeDetections';
import { useAntigravityCatalog } from '@/hooks/useAntigravityCatalog';
import { ANTIGRAVITY_CLI_PROVIDER_ID } from '../../shared/executionTarget';
import { ANTIGRAVITY_INSTALL_DOCS_URL, resolveAntigravityEffortForSwitch } from '@/utils/antigravityCatalog';
import { openExternal } from '@/utils/openExternal';
import {
  clearLauncherSelectionDraft,
  getLauncherSelectionDraft,
  saveLauncherSelectionDraft,
} from '@/utils/launcherSelectionDraft';
import { resolveBuiltinPermissionMode, resolveLauncherProvider } from '@/utils/optionResolve';
import {
  isProviderModelCompatibleWithRuntime,
  projectProvidersForRuntime,
  describeExecutionRuntime,
  resolveModelPickerRuntimeIdentity,
  carrierRuntimeForModelPickerIdentity,
  type ModelPickerRuntimeIdentity,
} from '@/utils/runtimeProviderProjection';
import type { InitialMessage, LaunchSessionBirthHint } from '@/types/tab';
import type { AgentConfigMutation } from '../../shared/agentConfigMutation';

interface LauncherProps {
  onLaunchProject: (
    project: Project,
    initialMessage?: InitialMessage,
    analyticsContext?: { surface?: Surface; entryIntent?: EntryIntent },
    sessionBirthHint?: LaunchSessionBirthHint,
    launchOptions?: {
      onInitialMessageCommitted?: () => void;
    },
  ) => Promise<boolean>;
  isStarting?: boolean;
  startError?: string | null;
  isActive: boolean;
  attachmentSessionId?: string | null;
  selectedWorkspacePath?: string | null;
  onWorkspaceSelectionChange?: (workspacePath: string | null) => void;
  /** One-shot generation nonce requesting Launcher to return to chat mode. */
  chatModeNonce?: number;
  onChatModeIntentConsumed?: (generation: number) => void;
  /** One-shot generation nonce requesting Launcher to open knowledge mode. */
  initialMode?: LauncherMode;
  onModeChange?: (mode: LauncherMode) => void;
  knowledgeModeNonce?: number;
  onKnowledgeModeIntentConsumed?: (generation: number) => void;
  /** Opens the app-wide New Agent panel; the launcher never registers folders itself. */
  onOpenNewAgentPanel: () => void;
  recordingBusy?: boolean;
}

export default function Launcher({
  onLaunchProject,
  isStarting,
  startError: _startError,
  isActive,
  attachmentSessionId,
  selectedWorkspacePath,
  onWorkspaceSelectionChange,
  chatModeNonce,
  onChatModeIntentConsumed,
  initialMode,
  knowledgeModeNonce,
  onKnowledgeModeIntentConsumed,
  onOpenNewAgentPanel,
  recordingBusy = false,
}: LauncherProps) {
  const { t } = useTranslation('launcher');
  const { t: tSettings } = useTranslation('settings');
  const toast = useToast();
  const managedBrowserReady = useBrowserResourceReady();
  const toastRef = useRef(toast);
  const {
    config,
    projects,
    providers,
    isLoading,
    error: _error,
    patchProject,
    touchProject,
    apiKeys,
    providerVerifyStatus,
    refreshProviders,
    updateConfig,
  } = useConfig();

  useEffect(() => {
    toastRef.current = toast;
  }, [toast]);

  const visibleProjects = useMemo(
    () =>
      projects.filter(isProjectVisibleToUser).filter(isProjectActiveForUser),
    [projects],
  );

  const launcherMode: LauncherMode = knowledgeModeNonce !== undefined
    ? 'knowledge'
    : chatModeNonce !== undefined ? 'chat' : initialMode ?? 'chat';
  const onChatModeIntentConsumedRef = useRef(onChatModeIntentConsumed);
  useEffect(() => {
    onChatModeIntentConsumedRef.current = onChatModeIntentConsumed;
  }, [onChatModeIntentConsumed]);
  useEffect(() => {
    if (chatModeNonce === undefined) return;
    onChatModeIntentConsumedRef.current?.(chatModeNonce);
  }, [chatModeNonce]);
  const onKnowledgeModeIntentConsumedRef = useRef(onKnowledgeModeIntentConsumed);
  useEffect(() => {
    onKnowledgeModeIntentConsumedRef.current = onKnowledgeModeIntentConsumed;
  }, [onKnowledgeModeIntentConsumed]);
  useEffect(() => {
    if (knowledgeModeNonce === undefined) return;
    onKnowledgeModeIntentConsumedRef.current?.(knowledgeModeNonce);
  }, [knowledgeModeNonce]);
  const [launchingProjectId, setLaunchingProjectId] = useState<string | null>(
    null,
  );

  // ===== Launcher-specific state for BrandSection =====

  const selectedWorkspace = useMemo(() => {
    if (selectedWorkspacePath) {
      const selected = visibleProjects.find((project) =>
        workspacePathsEqual(project.path, selectedWorkspacePath),
      );
      if (selected) return selected;
    }
    return resolveDefaultWorkspaceProject(visibleProjects, config.defaultWorkspacePath);
  }, [config.defaultWorkspacePath, selectedWorkspacePath, visibleProjects]);

  useEffect(() => {
    const resolvedPath = selectedWorkspace?.path ?? null;
    const selectionMatches =
      resolvedPath === null
        ? selectedWorkspacePath == null
        : workspacePathsEqual(resolvedPath, selectedWorkspacePath);
    if (!selectionMatches) onWorkspaceSelectionChange?.(resolvedPath);
  }, [
    onWorkspaceSelectionChange,
    selectedWorkspace?.path,
    selectedWorkspacePath,
  ]);

  // P0/P4: mark when the Launcher shell first commits, for the new-tab timeline
  // (new_tab_reveal → tab_shell_painted → tab_data_ready).
  useEffect(() => {
    perfMark(RENDERER_PERF_PHASE.tabShellPainted, { surface: 'launcher' });
  }, []);

  // A6 (instant-nav): warm the lazy Chat chunk while the user is on the
  // Launcher — opening a chat IS the Launcher's purpose, so the Launcher→Chat
  // flip should never hit a cold lazy chunk (paper Suspense flash). Only Chat,
  // NOT the whole route graph — a blind preload of every route caused the
  // WKWebView "preloaded but not used" warning storm removed in c465b2a9.
  // Idle-scheduled so it never competes with first paint.
  useEffect(() => {
    if (!isActive) return;
    // Warm the Chat chunk IMMEDIATELY (useEffect is post-paint, so this never
    // blocks the Launcher's first paint). NOT requestIdleCallback: idle keeps
    // losing the race — the Launcher's initial data fetches (task-center 6-way,
    // config) keep the thread busy, and the user clicks a workspace card within
    // ~0.7s, before the ~800ms cold Chat-chunk finishes. Measured: 1st launch
    // flip→Chat-mount ~900ms cold vs ~25ms warm. Starting the fetch the instant
    // the Launcher mounts gives it the most head start. Logs bracket the load so
    // we can see whether it beats the click. Only Chat (not the route graph).
    let cancelled = false;
    console.log('[Launcher] Chat-chunk preload START');
    void import('@/pages/Chat')
      .then(() => {
        if (!cancelled) console.log('[Launcher] Chat-chunk preload DONE');
      })
      .catch(() => {
        /* non-fatal: the real lazy() retries on open */
      });
    return () => {
      cancelled = true;
    };
  }, [isActive]);

  const initialSelectionDraft = getLauncherSelectionDraft(selectedWorkspace?.id);
  const [launcherPermissionMode, setLauncherPermissionMode] =
    useState<PermissionMode>(
      () =>
        initialSelectionDraft?.hasPermissionMode && initialSelectionDraft.permissionMode
          ? initialSelectionDraft.permissionMode
          : config.defaultPermissionMode,
    );
  const [launcherProviderId, setLauncherProviderId] = useState<
    string | undefined
  >(() =>
    initialSelectionDraft?.hasProviderId
      ? initialSelectionDraft.providerId
      : undefined,
  );
  const [launcherSelectedModel, setLauncherSelectedModel] = useState<
    string | undefined
  >(() =>
    initialSelectionDraft?.hasModel
      ? initialSelectionDraft.model
      : undefined,
  );
  // #324 — 推理强度 setting ('default' | level). Seeded from the agent in the
  // workspace-sync effect below; persisted via persistInputOptionChange.
  const [codexFastMode, setCodexFastMode] = useState(false);
  const [launcherReasoningEffort, setLauncherReasoningEffort] =
    useState<string>(() =>
      initialSelectionDraft?.hasReasoningEffort && initialSelectionDraft.reasoningEffort
        ? initialSelectionDraft.reasoningEffort
        : 'default',
    );
  // An explicit Model Picker choice owns the Runtime that executes this message.
  // The Agent's saved Runtime preference only seeds which models are offered; a
  // pick such as `Codex (订阅) → GPT-6-Astra` must switch the executor instead of
  // sending a Codex model to the still-selected Antigravity session.
  const [launcherModelPick, setLauncherModelPick] = useState<
    { providerId: string } | undefined
  >(() =>
    initialSelectionDraft?.hasProviderId && initialSelectionDraft.providerId
      ? { providerId: initialSelectionDraft.providerId }
      : undefined,
  );

  // Runtime state — adapts model/permission selectors when workspace uses external runtime
  const runtimeSelectorAvailable = isAgentRuntimeSelectorAvailable();

  const runtimeDetection = useRuntimeDetections();
  const runtimeDetections = runtimeDetection.detections;

  // MCP state
  const [launcherMcpServers, setLauncherMcpServers] = useState<
    McpServerDefinition[]
  >([]);
  const [launcherGlobalMcpEnabled, setLauncherGlobalMcpEnabled] = useState<
    string[]
  >([]);
  const [launcherWorkspaceMcpEnabled, setLauncherWorkspaceMcpEnabled] =
    useState<string[]>([]);
  // PRD 0.2.17 — Launcher's per-session plugin selection. Default seeded
  // from launcherLastUsed once config loads (effect below); transient
  // selection is carried into the new Tab via InitialMessage.
  const [launcherEnabledPlugins, setLauncherEnabledPlugins] = useState<
    string[]
  >([]);
  const [launcherOfficialToolEnabled, setLauncherOfficialToolEnabled] =
    useState<OfficialToolId[]>([]);
  const launcherGlobalOfficialToolEnabled = useMemo(
    () => normalizeOfficialToolIds(config.enabledOfficialToolIds ?? []),
    [config.enabledOfficialToolIds],
  );

  // Resolve AgentConfig for selected workspace (source of truth for AI settings)
  const selectedAgent = useMemo(() => {
    if (!selectedWorkspace?.agentId) return undefined;
    return getAgentById(config, selectedWorkspace.agentId);
  }, [selectedWorkspace?.agentId, config]);

  // Ref for runtimeConfig — avoids stale closure in rapid write-back handlers
  const runtimeConfigRef = useRef(selectedAgent?.runtimeConfig);
  runtimeConfigRef.current = selectedAgent?.runtimeConfig;

  const inheritedDefaultSelection = getInheritedDefaultModel(
    config.defaultModelSelection,
    selectedAgent?.model,
    selectedWorkspace?.model,
  );
  const availableDefault = resolveAvailableDefaultModel(
    inheritedDefaultSelection,
    providers,
    apiKeys,
    providerVerifyStatus,
  );

  // Two runtime values (see specs/handoff/launcher-runtime-selection-design.md):
  //  - selectedRuntime: the Agent's saved Runtime, re-read after every write.
  //  - launcherRuntime: who really executes this message. An explicitly picked
  //    Model Picker item owns the executor, and `persistLauncherSelection` writes
  //    Runtime + source + Provider + model + effort + permission in one Atomic
  //    Agent write, so the saved Runtime can never disagree with the picker.
  const selectedRuntime = resolveAgentRuntimeSelection(selectedAgent, config.defaultIntegratedRuntime);
  const selectedRuntimeIsExternal = selectedRuntime !== 'builtin';
  // An Agent that never chose a Runtime follows Settings. In that case the
  // global default *model* owns the executor: otherwise changing the default
  // model from DeepSeek to Antigravity/Codex while the Default Agent
  // Environment is an external CLI left the launcher on the previous model.
  const agentDeclaresRuntime = Boolean(
    selectedAgent?.runtimePreference
    || (typeof selectedAgent?.runtime === 'string' && selectedAgent.runtime.trim().length > 0),
  );
  const inheritedDefaultOwnsRuntime = !agentDeclaresRuntime && Boolean(inheritedDefaultSelection);
  const inheritedRuntimeAllowed = !selectedRuntimeIsExternal || inheritedDefaultOwnsRuntime;
  const inheritedAntigravityModel = inheritedRuntimeAllowed
    && inheritedDefaultSelection?.providerId === ANTIGRAVITY_CLI_PROVIDER_ID
    && runtimeDetections.antigravity.installed
    && runtimeDetections.antigravity.reason !== 'protocol-mismatch'
    ? inheritedDefaultSelection.model
    : undefined;
  // The inherited default model only counts when the preferred runtime can take it.
  const builtinDefaultModel = inheritedRuntimeAllowed && availableDefault
    && isProviderModelCompatibleWithRuntime(selectedRuntime, availableDefault.provider, availableDefault.model)
    ? availableDefault.model
    : undefined;
  const defaultModel = inheritedAntigravityModel ?? builtinDefaultModel;
  const defaultModelProviderId = inheritedAntigravityModel
    ? ANTIGRAVITY_CLI_PROVIDER_ID
    : (builtinDefaultModel ? availableDefault?.provider.id : undefined);
  // The global default's thinking tier is part of the same selection.
  const defaultModelReasoningEffort = defaultModel
    ? inheritedDefaultSelection?.reasoningEffort
    : undefined;
  const workspaceProviderId = selectedRuntime === 'antigravity'
    ? ANTIGRAVITY_CLI_PROVIDER_ID
    : selectedRuntimeIsExternal
      ? undefined
      : (selectedAgent?.providerId ?? selectedWorkspace?.providerId ?? config.defaultProviderId);
  const providerId = launcherProviderId ?? defaultModelProviderId ?? workspaceProviderId;
  const launcherProviders = useMemo(
    () => projectProvidersForRuntime(providers, selectedRuntime, providerId),
    [providers, selectedRuntime, providerId],
  );
  // Only providers with valid credentials are selected.
  const launcherProvider = useMemo(
    () => resolveProvider(providerId, launcherProviders, apiKeys, providerVerifyStatus),
    [providerId, launcherProviders, apiKeys, providerVerifyStatus],
  );
  // The Runtime that executes this message, derived from the item the picker is
  // showing. An explicit pick always owns it; an inherited seed only owns it when
  // the seed is itself a CLI family or a Managed Codex Provider — an ordinary
  // Product Provider seed must not silently override a saved CLI preference.
  const launcherPickedProvider = launcherModelPick
    ? providers.find((p) => p.id === launcherModelPick.providerId)
    : undefined;
  const launcherExplicitIdentity = launcherModelPick
    ? resolveModelPickerRuntimeIdentity(launcherModelPick.providerId, launcherPickedProvider)
    : undefined;
  const launcherInheritedIdentity = (() => {
    const identity = resolveModelPickerRuntimeIdentity(providerId, launcherProvider);
    if (!identity) return undefined;
    if (identity.source !== undefined) return identity;
    // A product Provider normally seeds only the model, not the executor. It
    // owns the executor when it *is* the global default selection and the
    // Agent declares no Runtime of its own.
    const isInheritedDefaultProvider =
      inheritedDefaultOwnsRuntime
      && defaultModelProviderId !== undefined
      && providerId === defaultModelProviderId;
    return isInheritedDefaultProvider ? identity : undefined;
  })();
  const launcherSelectionIdentity = launcherExplicitIdentity ?? launcherInheritedIdentity;
  const launcherAntigravityPicked = providerId === ANTIGRAVITY_CLI_PROVIDER_ID;
  const launcherRuntime: RuntimeType = launcherSelectionIdentity
    ? (carrierRuntimeForModelPickerIdentity(launcherSelectionIdentity) ?? 'builtin')
    : resolveEffectiveRuntime(selectedRuntime, undefined, undefined, launcherProvider?.id);
  const effectiveLauncherRuntime: RuntimeType =
    launcherSelectionIdentity?.source === 'system-cli'
      ? launcherSelectionIdentity.runtime
      : launcherRuntime;
  const effectiveLauncherIsExternal = effectiveLauncherRuntime !== 'builtin';
  // What a person is told executes this message (Managed Codex is carried by `builtin` internally).
  const executionDisplay: { runtime: RuntimeType; source?: RuntimeSource } =
    launcherSelectionIdentity ?? describeExecutionRuntime(
      selectedRuntime,
      launcherProvider,
      launcherProvider?.id,
    );
  const executionDisplayName = sessionRuntimePresentation(executionDisplay.runtime, executionDisplay.source).name;
  // DSH uses the shared AgentRuntime process path, but its Provider, model,
  // permission and extension selections remain Product-owned. Keep that
  // separate from user-managed CLI configuration.
  const isExternalRuntime = launcherRuntime !== 'builtin';
  const usesManagedCodexProvider = !effectiveLauncherIsExternal && isRuntimeBackedProvider(launcherProvider);
  // The same runtime-scoped value drives the menu and the new Session handoff.
  // Translate semantically across runtimes so switching runtime on a new task
  // preserves full-autonomy / plan / approval intent instead of dropping to a
  // hardcoded conservative fallback.
  const effectiveLauncherPermissionMode = (
    projectPermissionModeForRuntime(launcherPermissionMode, effectiveLauncherRuntime)
      ?? mapPermissionModeAcrossRuntimes(launcherPermissionMode, effectiveLauncherRuntime)
      ?? getDefaultNewSessionPermissionMode(effectiveLauncherRuntime, config.defaultPermissionMode)
  ) as PermissionMode;
  // Codex and Antigravity models come from their CLI; Claude Code's are static.
  const runtimeModelCatalog = useRuntimeModelCatalog(
    executionDisplay.runtime === 'codex' ? 'codex'
      : effectiveLauncherRuntime === 'antigravity' ? 'antigravity' : undefined,
    true,
    executionDisplay.source === 'managed-provider' ? 'managed-provider' : 'system-cli',
  );
  const antigravityCatalog = useAntigravityCatalog({
    detection: runtimeDetections.antigravity,
    enabled: runtimeDetections.antigravity.installed,
    externalModels: effectiveLauncherRuntime === 'antigravity' ? runtimeModelCatalog.models : undefined,
    onRedetect: runtimeDetection.retry,
  });
  const launcherRuntimeModels = effectiveLauncherRuntime === 'claude-code' ? CC_MODELS : runtimeModelCatalog.models;
  const launcherRuntimePermissionModes: RuntimePermissionMode[] | undefined =
    effectiveLauncherRuntime === 'antigravity' ? ANTIGRAVITY_PERMISSION_MODES
      : effectiveLauncherRuntime === 'claude-code'
        ? CC_PERMISSION_MODES
        : effectiveLauncherRuntime === 'codex'
          ? CODEX_PERMISSION_MODES
          : undefined;

  const effectiveLauncherModel = launcherSelectedModel
    ?? (launcherAntigravityPicked
      ? inheritedAntigravityModel
      : (launcherProvider?.id === defaultModelProviderId ? builtinDefaultModel : undefined));
  // When an unavailable saved provider falls back to another builtin provider,
  // the stale saved model must not be displayed next to the fallback provider
  // (nor paired with its subscription quota). Show the same paired model that
  // handleBrandSend actually sends.
  const pairedBuiltinModel =
    !effectiveLauncherIsExternal && launcherProvider && !isRuntimeBackedProvider(launcherProvider)
      ? pairBuiltinSelection(launcherProvider, effectiveLauncherModel)?.model
      : undefined;
  const displayedLauncherModel = pairedBuiltinModel ?? effectiveLauncherModel;
  const launcherProviderModelIncomplete =
    !effectiveLauncherIsExternal && isRuntimeBackedProvider(launcherProvider) &&
      !(effectiveLauncherModel ?? launcherProvider?.primaryModel)?.trim();
  const imageUnderstandingConfiguredForInput = useMemo(() => {
    return isImageUnderstandingSelectionAvailable(
      providers,
      apiKeys,
      providerVerifyStatus,
      config.officialToolSettings,
    );
  }, [apiKeys, config.officialToolSettings, providerVerifyStatus, providers]);
  const launcherOfficialToolNeedsConfig = useMemo(
    () => ({
      [IMAGE_UNDERSTANDING_TOOL_ID]: !imageUnderstandingConfiguredForInput,
    }),
    [imageUnderstandingConfiguredForInput],
  );

  // Load MCP servers when workspace changes
  useEffect(() => {
    const load = async () => {
      try {
        const servers = await getAllMcpServers();
        const enabled = await getEnabledMcpServerIds();
        setLauncherMcpServers(servers);
        setLauncherGlobalMcpEnabled(enabled);
        setLauncherWorkspaceMcpEnabled(
          selectedAgent?.mcpEnabledServers ??
            selectedWorkspace?.mcpEnabledServers ??
            [],
        );
      } catch (err) {
        console.warn('[Launcher] Failed to load MCP servers:', err);
      }
    };
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedWorkspace?.id]);

  // Refresh MCP local state when tab becomes active (inactive → active transition).
  // Config/projects/providers/apiKeys are shared via ConfigProvider and auto-sync.
  // MCP servers are local state, so we reload them from disk on tab activation.
  const prevIsActiveRef = useRef(isActive);
  useEffect(() => {
    const wasInactive = !prevIsActiveRef.current;
    prevIsActiveRef.current = isActive;
    if (!wasInactive || !isActive) return;

    void (async () => {
      try {
        const servers = await getAllMcpServers();
        const enabled = await getEnabledMcpServerIds();
        setLauncherMcpServers(servers);
        setLauncherGlobalMcpEnabled(enabled);
      } catch (err) {
        console.warn(
          '[Launcher] Failed to reload MCP servers on activation:',
          err,
        );
      }
    })();
  }, [isActive]);

  // PRD 0.2.17 — Launcher plugin toggle (local state only; persisted via
  // launcherLastUsed at send time and carried to the new Tab via
  // InitialMessage.enabledPluginIds). No disk write here — Launcher
  // has no Agent context to write the per-Agent enable list against.
  const handleLauncherPluginToggle = useCallback(
    (pluginId: string, enabled: boolean) => {
      setLauncherEnabledPlugins((prev) =>
        enabled ? [...prev, pluginId] : prev.filter((id) => id !== pluginId),
      );
    },
    [],
  );

  /**
   * Launcher has no Session yet: the unified picker edits the workspace/team
   * defaults that new Sessions inherit. The legacy Claude-plugin handoff list
   * stays in sync so a launch does not override the just-saved selection.
   */
  const handleLauncherUnifiedPluginToggle = useCallback(
    async (pluginId: string, enabled: boolean) => {
      const agentId = selectedWorkspace?.agentId;
      if (!agentId) return { ok: false };
      const result = await toggleUnifiedPlugin({
        pluginId,
        enabled,
        scope: 'project',
        agentId,
      });
      if (!result.success) return { ok: false, error: result.error };
      if (pluginId.startsWith('plugin:')) {
        const rawId = pluginId.slice('plugin:'.length);
        setLauncherEnabledPlugins((prev) => (
          enabled
            ? [...new Set([...prev, rawId])]
            : prev.filter((id) => id !== rawId)
        ));
      } else if (pluginId.startsWith('mcp:')) {
        const mcpId = pluginId.slice('mcp:'.length);
        setLauncherWorkspaceMcpEnabled((prev) => (
          enabled
            ? [...new Set([...prev, mcpId])]
            : prev.filter((id) => id !== mcpId)
        ));
      }
      const officialSpec = OFFICIAL_PLUGIN_SPECS.find((spec) => spec.id === pluginId);
      if (officialSpec) {
        if (officialSpec.mcpServerIds.length > 0) {
          setLauncherWorkspaceMcpEnabled((prev) => {
            const next = new Set(prev);
            if (enabled) next.add(officialSpec.mcpServerIds[0]!);
            else officialSpec.mcpServerIds.forEach((id) => next.delete(id));
            return [...next];
          });
        }
        if (officialSpec.officialToolId) {
          setLauncherOfficialToolEnabled((prev) => {
            const next = new Set(prev);
            if (enabled) next.add(officialSpec.officialToolId!);
            else next.delete(officialSpec.officialToolId!);
            return normalizeOfficialToolIds([...next]);
          });
        }
      }
      return { ok: true };
    },
    [selectedWorkspace?.agentId],
  );

  const handleLauncherOfficialToolToggle = useCallback(
    (toolId: OfficialToolId, enabled: boolean) => {
      setLauncherOfficialToolEnabled((prev) => {
        const newEnabled = normalizeOfficialToolIds(
          enabled ? [...prev, toolId] : prev.filter((id) => id !== toolId),
        );
        if (selectedWorkspace) {
          void persistInputOptionChange({
            workspaceId: selectedWorkspace.id,
            agentId: selectedWorkspace.agentId ?? null,
            isExternalRuntime,
            fields: { enabledOfficialToolIds: newEnabled },
            patchProject,
            patchAgentConfig,
            patchAgentProjectConfig,
          });
        }
        return newEnabled;
      });
    },
    [
      selectedWorkspace,
      patchProject,
      isExternalRuntime,
    ],
  );

  // Handle workspace MCP toggle — delegates to the shared dual-write helper
  // (PRD 0.2.7) so launcher and chat-tab persist identical fields.
  const handleWorkspaceMcpToggle = useCallback(
    (serverId: string, enabled: boolean) => {
      if (
        serverId === MANAGED_BROWSER_MCP_ID &&
        enabled &&
        !managedBrowserReady
      ) {
        toastRef.current.warning(
          tSettings('toolbox.browserResource.installFirst'),
        );
        return;
      }
      setLauncherWorkspaceMcpEnabled((prev) => {
        const newEnabled = applyBuiltinBrowserExecutionToolToggle(
          prev,
          serverId,
          enabled,
          managedBrowserReady,
        );
        if (selectedWorkspace) {
          void persistInputOptionChange({
            workspaceId: selectedWorkspace.id,
            agentId: selectedWorkspace.agentId ?? null,
            isExternalRuntime,
            fields: { mcpEnabledServers: newEnabled },
            patchProject,
            patchAgentConfig,
            patchAgentProjectConfig,
            // Launcher has no Sidecar — sidecar push happens after handoff.
          });
        }
        return newEnabled;
      });
    },
    [
      selectedWorkspace,
      patchProject,
      isExternalRuntime,
      managedBrowserReady,
      tSettings,
    ],
  );

  // Restore launcherLastUsed settings once config finishes loading from disk.
  // useState initializers run before async config load completes (config = DEFAULT_CONFIG
  // at that point), so we must sync saved values via effect after isLoading becomes false.
  const lastUsedAppliedRef = useRef(false);
  useEffect(() => {
    if (isLoading || lastUsedAppliedRef.current) return;
    lastUsedAppliedRef.current = true;
    const lastUsed = config.launcherLastUsed;
    if (!lastUsed) return;
    const existingDraft = getLauncherSelectionDraft(selectedWorkspace?.id);
    if (lastUsed.permissionMode && !existingDraft?.hasPermissionMode)
      setLauncherPermissionMode(lastUsed.permissionMode);
    // #234: launcherLastUsed is a global, workspace-agnostic snapshot of the
    // last provider/model the user picked from the launcher. Restoring it
    // verbatim shadows the selected agent's CURRENT default (the launcherProvider
    // memo prefers launcherProviderId), so after the user changes an Agent's
    // provider in Settings (e.g. MiniMax → DeepSeek) the launcher kept opening
    // sessions on the stale provider → request timeouts. Only restore the cached
    // provider/model when it's still consistent with the agent default; otherwise
    // the agent default wins (and the stale model is dropped with it).
    const resolved = resolveLauncherProvider({
      lastUsedProviderId: lastUsed.providerId,
      lastUsedModel: lastUsed.model,
      agentProviderId: selectedAgent?.providerId,
      agentModel: selectedAgent?.model,
      workspaceProviderId: selectedWorkspace?.providerId,
      workspaceModel: selectedWorkspace?.model,
      defaultProviderId: config.defaultProviderId,
    });
    if (!defaultModel && !selectedWorkspace) {
      if (resolved.providerId && !existingDraft?.hasProviderId) setLauncherProviderId(resolved.providerId);
      if (resolved.model && !existingDraft?.hasModel) setLauncherSelectedModel(resolved.model);
    }
    if (lastUsed.mcpEnabledServers)
      setLauncherWorkspaceMcpEnabled(lastUsed.mcpEnabledServers);
    if (lastUsed.enabledPluginIds)
      setLauncherEnabledPlugins(lastUsed.enabledPluginIds);
    if (lastUsed.enabledOfficialToolIds)
      setLauncherOfficialToolEnabled(
        normalizeOfficialToolIds(lastUsed.enabledOfficialToolIds),
      );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one-time restore; selected agent/workspace read at apply time, intentionally not deps
  }, [isLoading, config.launcherLastUsed]);

  // Extract runtimeConfig primitives for stable useEffect deps (avoid object reference)
  const agentRuntimeModel = (
    selectedAgent?.runtimeConfig as { model?: string } | undefined
  )?.model;
  const agentRuntimePermMode = (
    selectedAgent?.runtimeConfig as { permissionMode?: string } | undefined
  )?.permissionMode;
  const agentRuntimeReasoningEffort = (
    selectedAgent?.runtimeConfig as { reasoningEffort?: string } | undefined
  )?.reasoningEffort;

  // Sync launcher settings from selected workspace's per-project config.
  // Declared AFTER launcherLastUsed effect so project settings take priority on initial load.
  // Priority: project setting > global default (launcherLastUsed is global, not per-workspace)
  // Depends on individual fields (not just .id) so it re-runs when Chat's patchProject updates them.
  // NOTE (#234): when a workspace is selected this effect is the primary author
  // of launcherProviderId (always agent → project default), so it already keeps
  // the launcher current after an agent-provider change. The consistency check
  // in the launcherLastUsed restore effect above is load-bearing for the
  // no-workspace / pre-this-effect window — both must agree; don't "simplify"
  // by deleting one.
  const prevSyncedWorkspaceIdRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (isLoading || !selectedWorkspace) return;
    const prevWorkspaceId = prevSyncedWorkspaceIdRef.current;
    const sameWorkspace = prevWorkspaceId === selectedWorkspace.id;
    prevSyncedWorkspaceIdRef.current = selectedWorkspace.id;
    // Switching to a different workspace clears any draft override from the previous workspace.
    if (prevWorkspaceId !== undefined && !sameWorkspace) {
      clearLauncherSelectionDraft(prevWorkspaceId);
      setLauncherModelPick(undefined);
    }
    const selectionDraft = getLauncherSelectionDraft(selectedWorkspace.id);
    // Seed only from committed workspace settings while a picker change is being saved.
    const workspaceRuntime = resolveEffectiveRuntime(selectedRuntime, undefined, undefined, workspaceProviderId);
    // For external runtimes, model and permission come from runtimeConfig.
    // Branch on selectedRuntimeIsExternal so a stale builtin/subscription providerId
    // on the agent cannot hijack an external-CLI team back into the builtin branch.
    if (selectedRuntimeIsExternal) {
      if (selectionDraft?.hasModel) {
        setLauncherSelectedModel(selectionDraft.model);
      } else {
        setLauncherSelectedModel(agentRuntimeModel ?? undefined);
      }
      if (selectionDraft?.hasPermissionMode && selectionDraft.permissionMode) {
        setLauncherPermissionMode(selectionDraft.permissionMode);
      } else {
        setLauncherPermissionMode((prev) =>
          (projectPermissionModeForRuntime(agentRuntimePermMode, workspaceRuntime)
            ?? (sameWorkspace ? mapPermissionModeAcrossRuntimes(prev, workspaceRuntime) : undefined)
            ?? mapPermissionModeAcrossRuntimes(
              selectedAgent?.permissionMode ?? selectedWorkspace.permissionMode,
              workspaceRuntime,
            )
            ?? getDefaultNewSessionPermissionMode(workspaceRuntime, config.defaultPermissionMode)) as PermissionMode,
        );
      }
      if (selectionDraft?.hasReasoningEffort && selectionDraft.reasoningEffort) {
        setLauncherReasoningEffort(selectionDraft.reasoningEffort);
      } else {
        setLauncherReasoningEffort(
          defaultModelReasoningEffort ?? agentRuntimeReasoningEffort ?? 'default',
        );
      }
    } else {
      if (selectionDraft?.hasPermissionMode && selectionDraft.permissionMode) {
        setLauncherPermissionMode(selectionDraft.permissionMode);
      } else {
        setLauncherPermissionMode((prev) =>
          workspaceRuntime === 'builtin'
            ? (sameWorkspace
                ? (mapPermissionModeAcrossRuntimes(prev, 'builtin') as PermissionMode | undefined)
                : undefined)
              ?? resolveBuiltinPermissionMode({
                projectSynced: false,
                statePermissionMode: 'auto',
                agentPermissionMode: selectedAgent?.permissionMode,
                projectPermissionMode: selectedWorkspace.permissionMode,
                defaultPermissionMode: config.defaultPermissionMode,
              })
            : (projectPermissionModeForRuntime(selectedAgent?.permissionMode, workspaceRuntime)
              ?? projectPermissionModeForRuntime(selectedWorkspace.permissionMode, workspaceRuntime)
              ?? (sameWorkspace ? mapPermissionModeAcrossRuntimes(prev, workspaceRuntime) : undefined)
              ?? mapPermissionModeAcrossRuntimes(
                selectedAgent?.permissionMode ?? selectedWorkspace.permissionMode,
                workspaceRuntime,
              )
              ?? getDefaultNewSessionPermissionMode(workspaceRuntime, config.defaultPermissionMode)) as PermissionMode,
        );
      }
      const resolvedWorkspaceModel = selectionDraft?.hasModel
        ? selectionDraft.model
        : (selectedAgent?.model ?? selectedWorkspace.model ?? defaultModel ?? undefined);
      setLauncherSelectedModel(resolvedWorkspaceModel);
      const resolvedWorkspaceProviderId = selectionDraft?.hasProviderId
        ? selectionDraft.providerId
        : (selectedAgent?.providerId ?? selectedWorkspace.providerId ?? defaultModelProviderId ?? config.defaultProviderId);
      const resolvedWorkspaceProvider = providers.find((p) => p.id === resolvedWorkspaceProviderId);
      const rawRestoredEffort = selectionDraft?.hasReasoningEffort && selectionDraft.reasoningEffort
        ? selectionDraft.reasoningEffort
        : (() => {
            // A project without its own effort uses its provider's 自定义默认设置.
            const providerDefaultEffort = resolveProviderDefaultReasoningEffort(
              config.providerDefaultReasoningEfforts,
              defaultModelProviderId ?? selectedAgent?.providerId ?? selectedWorkspace.providerId ?? config.defaultProviderId,
            );
            return (
              defaultModelReasoningEffort
              ?? (isRuntimeBackedProviderId(defaultModelProviderId ?? workspaceProviderId) ? agentRuntimeReasoningEffort : selectedAgent?.reasoningEffort)
              ?? providerDefaultEffort
              ?? 'default'
            );
          })();
      setLauncherReasoningEffort(
        resolvedWorkspaceProvider && !isRuntimeBackedProvider(resolvedWorkspaceProvider)
          ? clampEffortForProviderModel({
              effort: rawRestoredEffort,
              provider: resolvedWorkspaceProvider,
              model: resolvedWorkspaceModel,
            })
          : rawRestoredEffort,
      );
    }
    if (selectionDraft?.hasProviderId) {
      // A saved draft is an explicit pick too: it owns the Runtime it belongs to.
      setLauncherModelPick(selectionDraft.providerId ? { providerId: selectionDraft.providerId } : undefined);
      setLauncherProviderId(selectionDraft.providerId);
    } else {
      // Values seeded from committed Agent/Project settings are preferences, not
      // picks; only CLI families and Managed Codex own the Runtime on their own.
      setLauncherModelPick(undefined);
      if (selectedRuntimeIsExternal) {
        // An external-runtime team owns its executor (e.g. Antigravity CLI); do not let a
        // stale builtin/subscription providerId left on the agent hijack the Launcher picker.
        setLauncherProviderId(
          selectedRuntime === 'antigravity' ? ANTIGRAVITY_CLI_PROVIDER_ID : undefined,
        );
      } else {
        setLauncherProviderId(
          defaultModelProviderId ?? selectedAgent?.providerId ?? selectedWorkspace.providerId ?? undefined,
        );
      }
    }
    setLauncherWorkspaceMcpEnabled(
      selectedAgent?.mcpEnabledServers ??
        selectedWorkspace.mcpEnabledServers ??
        [],
    );
    setLauncherOfficialToolEnabled(
      normalizeOfficialToolIds(
        selectedAgent?.enabledOfficialToolIds ??
          selectedWorkspace.enabledOfficialToolIds ??
          [],
      ),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- depend on specific agent/project fields, not object ref
  }, [
    isLoading,
    selectedWorkspace?.id,
    selectedAgent?.permissionMode,
    selectedAgent?.model,
    selectedAgent?.providerId,
    selectedAgent?.mcpEnabledServers,
    selectedAgent?.enabledOfficialToolIds,
    selectedAgent?.reasoningEffort,
    agentRuntimeModel,
    agentRuntimePermMode,
    agentRuntimeReasoningEffort,
    selectedWorkspace?.permissionMode,
    selectedWorkspace?.model,
    selectedWorkspace?.providerId,
    selectedWorkspace?.mcpEnabledServers,
    selectedWorkspace?.enabledOfficialToolIds,
    config.defaultPermissionMode,
    defaultModel,
    defaultModelProviderId,
    defaultModelReasoningEffort,
    inheritedDefaultOwnsRuntime,
    config.defaultIntegratedRuntime,
    config.defaultProviderId,
    config.providerDefaultReasoningEfforts,
    isExternalRuntime,
    workspaceProviderId,
    selectedRuntime,
  ]);

  // Write-back handlers: persist Launcher setting changes to the selected project

  const handleLauncherPermissionModeChange = useCallback(
    (mode: PermissionMode) => {
      setLauncherPermissionMode(mode);
      saveLauncherSelectionDraft(selectedWorkspace?.id, { permissionMode: mode });
      if (selectedWorkspace) {
        const model = launcherSelectedModel ?? launcherProvider?.primaryModel;
        const intent =
          usesManagedCodexProvider && launcherProvider && model
            ? toProviderExecutionIntent(launcherProvider, model)
            : undefined;
        void persistInputOptionChange({
          workspaceId: selectedWorkspace.id,
          agentId: selectedWorkspace.agentId ?? null,
          isExternalRuntime,
          fields:
            intent?.kind === 'runtime-backed-provider'
              ? { runtimeBackedProviderContext: intent, permissionMode: mode }
              : { permissionMode: mode },
          patchProject,
          patchAgentConfig,
          patchAgentProjectConfig,
        });
      }
    },
    [
      selectedWorkspace,
      patchProject,
      isExternalRuntime,
      launcherSelectedModel,
      launcherProvider,
      usesManagedCodexProvider,
    ],
  );

  // Permission intent travels with the Runtime: Claude `auto` is not Codex
  // `never`, so translate instead of carrying the old vocabulary across.
  const launcherPermissionModeFor = useCallback(
    (runtime: RuntimeType): PermissionMode =>
      (projectPermissionModeForRuntime(launcherPermissionMode, runtime)
        ?? mapPermissionModeAcrossRuntimes(launcherPermissionMode, runtime)
        ?? getDefaultNewSessionPermissionMode(runtime, config.defaultPermissionMode)) as PermissionMode,
    [launcherPermissionMode, config.defaultPermissionMode],
  );

  // Persist one Model Picker choice as the Agent's execution intent in a single
  // write: Runtime + Runtime source + Provider + model + effort + permission.
  // No future Session may keep executing on the Runtime the pick replaced.
  const persistLauncherSelection = useCallback(
    (args: {
      providerId: string | undefined;
      model: string | undefined;
      reasoningEffort: string;
      identity: ModelPickerRuntimeIdentity | undefined;
    }) => {
      if (!selectedWorkspace) return;
      const provider = args.providerId
        ? providers.find((p) => p.id === args.providerId)
        : undefined;
      const common = {
        workspaceId: selectedWorkspace.id,
        agentId: selectedWorkspace.agentId ?? null,
        patchProject,
        patchAgentConfig,
        patchAgentProjectConfig,
      };
      if (args.identity?.source === 'managed-provider') {
        const intent = provider && args.model
          ? toProviderExecutionIntent(provider, args.model)
          : undefined;
        void persistInputOptionChange({
          ...common,
          isExternalRuntime: false,
          fields: intent?.kind === 'runtime-backed-provider'
            ? { runtimeBackedProviderSelection: intent, reasoningEffort: args.reasoningEffort }
            : { reasoningEffort: args.reasoningEffort },
        });
        return;
      }
      if (args.identity?.source === 'system-cli') {
        void persistInputOptionChange({
          ...common,
          isExternalRuntime: true,
          fields: {
            executionRuntime: {
              runtime: args.identity.runtime,
              runtimeSource: 'system-cli',
            },
            runtimeModel: args.model ?? null,
            reasoningEffort: args.reasoningEffort,
            permissionMode: launcherPermissionModeFor(args.identity.runtime),
            // A leftover Managed Codex carrier would otherwise resolve the
            // Launcher back to Codex on the next read.
            providerId: agentUsesManagedCodexProvider(selectedAgent) ? null : undefined,
          },
        });
        return;
      }
      void persistInputOptionChange({
        ...common,
        isExternalRuntime: false,
        fields: {
          executionRuntime: { runtime: 'builtin' },
          ...(provider && args.model
            ? { builtinSelection: { providerId: provider.id, model: args.model } }
            : { providerId: args.providerId ?? undefined, builtinModel: args.model ?? null }),
          reasoningEffort: args.reasoningEffort,
          permissionMode: launcherPermissionModeFor('builtin'),
        },
      });
    },
    [selectedWorkspace, selectedAgent, providers, launcherPermissionModeFor, patchProject],
  );

  const handleLauncherModelChange = useCallback(
    (model: string | undefined) => {
      const pickedProviderId = launcherProvider?.id ?? providerId;
      if (pickedProviderId) setLauncherModelPick({ providerId: pickedProviderId });
      const identity = resolveModelPickerRuntimeIdentity(pickedProviderId, launcherProvider);
      setLauncherSelectedModel(model);
      const targetModelEntity = launcherProvider?.models?.find(item => item.model === model);
      const nextEffort = launcherRuntime === 'antigravity'
        ? 'default'
        : targetModelEntity?.hideReasoningEffort === true || targetModelEntity?.supportsThinking === false
        ? 'default'
        : targetModelEntity?.supportedReasoningEfforts !== undefined
        ? (() => {
            const allowed = targetModelEntity.supportedReasoningEfforts
              .map(option => option.reasoningEffort.trim())
              .filter(Boolean);
            if (allowed.length === 0) return 'default';
            if (launcherReasoningEffort === 'default' || allowed.includes(launcherReasoningEffort)) {
              return launcherReasoningEffort;
            }
            const defaultTier = targetModelEntity.defaultReasoningEffort?.trim();
            return defaultTier && allowed.includes(defaultTier) ? defaultTier : allowed[0];
          })()
        : usesManagedCodexProvider
        ? reasoningEffortAfterModelChange(launcherReasoningEffort, targetModelEntity)
        : launcherReasoningEffort;
      setLauncherReasoningEffort(nextEffort);
      saveLauncherSelectionDraft(selectedWorkspace?.id, {
        setModel: true,
        model,
        reasoningEffort: nextEffort,
      });
      if (nextEffort !== launcherReasoningEffort) toastRef.current.info(t('chat:input.reasoningModelReset'));
      persistLauncherSelection({
        providerId: pickedProviderId,
        model,
        reasoningEffort: nextEffort,
        identity,
      });
    },
    [
      selectedWorkspace,
      launcherProvider,
      launcherReasoningEffort,
      launcherRuntime,
      usesManagedCodexProvider,
      persistLauncherSelection,
      providerId,
      t,
    ],
  );

  // #324 — 推理强度 write-back. Same dual-write shape as model/permission;
  // no live sidecar in launcher, so disk persistence is the whole job (the
  // handed-off Chat tab seeds from the agent and pushes on connect).
  const handleLauncherReasoningEffortChange = useCallback(
    (effort: string) => {
      setLauncherReasoningEffort(effort);
      saveLauncherSelectionDraft(selectedWorkspace?.id, { reasoningEffort: effort });
      const model = launcherSelectedModel ?? launcherProvider?.primaryModel;
      const intent = usesManagedCodexProvider && launcherProvider && model
        ? toProviderExecutionIntent(launcherProvider, model) : undefined;
      if (selectedWorkspace) {
        void persistInputOptionChange({
          workspaceId: selectedWorkspace.id,
          agentId: selectedWorkspace.agentId ?? null,
          isExternalRuntime,
          fields: { reasoningEffort: effort, ...(intent?.kind === 'runtime-backed-provider' ? { runtimeBackedProviderContext: intent } : {}) },
          patchProject,
          patchAgentConfig,
          patchAgentProjectConfig,
        });
      }
    },
    [
      selectedWorkspace,
      patchProject,
      isExternalRuntime,
      launcherSelectedModel, launcherProvider, usesManagedCodexProvider,
    ],
  );

  // PRD 0.2.7 D6: Runtime change in launcher persists to Agent.runtime so the
  // next Chat session boots in the chosen runtime. No live sidecar to fork —
  // the next handoff creates a fresh sidecar with the persisted runtime.
  const handleLauncherRuntimeChange = useCallback(
    async (runtime: RuntimeType) => {
      if (!selectedWorkspace?.agentId) {
        toastRef.current.warning(t('toasts.runtimeNeedsAgent'));
        return;
      }
      if (runtime === selectedRuntime && !launcherModelPick) return;
      try {
        // The Runtime selector is authoritative: the model that pinned another
        // executor is dropped, so the picker re-seeds from the chosen Runtime.
        setLauncherModelPick(undefined);
        setLauncherSelectedModel(undefined);
        setLauncherProviderId(undefined);
        // buildRuntimeChangePatch scrubs cross-runtime non-portable fields
        // (source / model / permissionMode / additionalArgs). All 4
        // runtime-change callsites funnel through this helper. See doc in
        // shared/types/runtime.ts. A Managed Codex carrier is not a Product
        // Provider, so leaving it also clears the Provider/model pair that
        // would otherwise resolve the Launcher back to Codex.
        const mutation: AgentConfigMutation = { runtime };
        if (agentUsesManagedCodexProvider(selectedAgent)) {
          mutation.providerId = undefined;
          mutation.model = undefined;
        }
        await patchAgentConfig(selectedWorkspace.agentId, mutation);
        clearLauncherSelectionDraft(selectedWorkspace.id);
      } catch (err) {
        console.error('[Launcher] runtime change failed:', err);
        toastRef.current.error(t('toasts.runtimeSwitchFailed'));
      }
    },
    [selectedWorkspace?.id, selectedWorkspace?.agentId, selectedAgent, selectedRuntime, launcherModelPick, t],
  );

  const selectedAgentReasoningEffort = selectedAgent?.reasoningEffort;
  const hasSelectedAgent = !!selectedAgent;
  const providerDefaultReasoningEfforts = config.providerDefaultReasoningEfforts;
  const handleLauncherProviderChange = useCallback(
    (providerId: string | undefined, targetModel?: string) => {
      const newProvider = providerId
        ? providers.find((p) => p.id === providerId)
        : undefined;
      // The pick owns the executor from this point on.
      setLauncherModelPick(providerId ? { providerId } : undefined);
      const identity = resolveModelPickerRuntimeIdentity(providerId, newProvider);
      // A model that needs another executor switches the displayed runtime. Say so,
      // both when it leaves the saved preference and when it returns to it.
      const next = identity ?? describeExecutionRuntime(selectedRuntime, newProvider, providerId);
      const nextName = sessionRuntimePresentation(next.runtime, next.source).name;
      if (nextName !== executionDisplayName) {
        toastRef.current.info(next.runtime === selectedRuntime && !next.source
          ? t('toasts.runtimeBackToPreferred', { runtime: nextName })
          : t('toasts.runtimeSwitchedByModel', { runtime: nextName }));
      }
      setLauncherProviderId(providerId);
      let model: string | undefined;
      let nextEffort: string;
      if (providerId === ANTIGRAVITY_CLI_PROVIDER_ID) {
        model =
          targetModel ??
          antigravityCatalog.models.find((m) => m.isCurrent ?? m.isDefault)?.value ??
          antigravityCatalog.models[0]?.value;
        nextEffort = model
          ? resolveAntigravityEffortForSwitch({
              model,
              currentEffort: launcherReasoningEffort,
              models: antigravityCatalog.models,
            })
          : launcherReasoningEffort;
      } else {
        model = targetModel ?? newProvider?.primaryModel;
        // Without a project-level effort, follow the newly chosen provider's default.
        // Runtime-backed providers (Codex subscription) also honor their 自定义默认设置.
        nextEffort = newProvider && isRuntimeBackedProvider(newProvider)
          ? reasoningEffortAfterModelChange(
              resolveProviderDefaultReasoningEffort(providerDefaultReasoningEfforts, providerId) ?? launcherReasoningEffort,
              newProvider.models?.find(item => item.model === model),
            )
          : clampEffortForProviderModel({
              effort:
                selectedAgentReasoningEffort
                ?? resolveProviderDefaultReasoningEffort(providerDefaultReasoningEfforts, providerId)
                ?? (hasSelectedAgent ? 'default' : launcherReasoningEffort),
              provider: newProvider,
              model,
              runtime: 'builtin',
            });
      }
      if (model) setLauncherSelectedModel(model);
      setLauncherReasoningEffort(nextEffort);
      saveLauncherSelectionDraft(selectedWorkspace?.id, {
        setProviderId: true,
        providerId,
        ...(model ? { setModel: true, model } : {}),
        reasoningEffort: nextEffort,
      });
      if (nextEffort !== launcherReasoningEffort) toastRef.current.info(t('chat:input.reasoningModelReset'));
      persistLauncherSelection({ providerId, model, reasoningEffort: nextEffort, identity });
    },
    [
      selectedWorkspace,
      providers,
      antigravityCatalog.models,
      launcherReasoningEffort,
      t,
      selectedAgentReasoningEffort,
      providerDefaultReasoningEfforts,
      hasSelectedAgent,
      selectedRuntime,
      executionDisplayName,
      persistLauncherSelection,
    ],
  );

  // Promote a project to the global default workspace. Same code path as
  // Settings → 通用设置 → 默认工作区 (`updateConfig({ defaultWorkspacePath })`)
  // — keeps the WorkspaceSelector dropdown in sync with the existing config
  // surface so a change made here shows up in Settings on next open and
  // vice versa. Failure is non-fatal — toast a warning but keep the dropdown
  // usable; the user can retry.
  const handleSetDefault = useCallback(
    async (project: Project) => {
      try {
        await updateConfig({ defaultWorkspacePath: project.path });
      } catch (err) {
        console.error('[Launcher] failed to set default workspace:', err);
        toastRef.current.warning(t('toasts.setDefaultFailed'));
      }
    },
    [t, updateConfig],
  );

  const reviewControls = useReviewControls({
    sessionId: null, workspacePath: selectedWorkspace?.path, messages: [], disabled: isStarting,
  }, () => {
    if (selectedWorkspace) return true;
    toastRef.current.error(t('toasts.selectWorkspaceFirst'));
    return false;
  });
  const { review } = reviewControls;

  // Handle send from BrandSection — `cron` is the launcher-staged cron config
  // (PRD 0.2.7 D1); when present, Chat's autoSend dispatches startCronTask
  // instead of sendMessage.
  const handleBrandSend = useCallback(
    async (
      text: string,
      images?: ImageAttachment[],
      cron?: import('@/types/tab').InitialMessageCron,
      context?: import('../../shared/agentMentions').QueryMentionContext,
      onSubmitted?: () => void,
    ): Promise<boolean> => {
      if (!selectedWorkspace) {
        toastRef.current.error(t('toasts.selectWorkspaceFirst'));
        return false;
      }
      if (launcherProviderModelIncomplete) {
        toastRef.current.warning(t('toasts.selectCompatibleProviderModel'));
        return false;
      }

      // PRD 0.2.3 + cross-review: split provider/model by runtime dimension. For builtin,
      // pairBuiltinSelection enforces model ∈ provider.models — closing the
      // "stale agent.model paired with first-available fallback provider" hole when the
      // primary provider's key was deleted between agent setup and send.
      const launcherModelForProvider =
        effectiveLauncherModel ?? launcherProvider?.primaryModel;
      const providerExecutionIntent =
        !effectiveLauncherIsExternal && launcherProvider && launcherModelForProvider
          ? toProviderExecutionIntent(
              launcherProvider,
              launcherModelForProvider,
            )
          : undefined;
      const runtimeBackedProviderIdentity =
        providerExecutionIntent?.kind === 'runtime-backed-provider'
          ? providerExecutionIntent
          : undefined;
      const builtinSelection =
        !effectiveLauncherIsExternal &&
        launcherProvider &&
        !isRuntimeBackedProvider(launcherProvider)
          ? pairBuiltinSelection(launcherProvider, launcherModelForProvider)
          : undefined;
      const runtimeModel = effectiveLauncherIsExternal
        ? effectiveLauncherModel
        : runtimeBackedProviderIdentity?.model;
      // PRD 0.2.17 — only carry plugins that are still globally visible
      // (Settings 开关 ON) to avoid silently re-enabling hidden plugins
      // when Launcher's last-used list is older than the current visibility
      // state.
      const launcherVisiblePluginIds = new Set(
        (config.plugins ?? [])
          .filter((p) => config.enabledPlugins?.[p.id] === true)
          .map((p) => p.id),
      );
      const carriedEnabledPlugins = launcherEnabledPlugins.filter((id) =>
        launcherVisiblePluginIds.has(id),
      );
      const carriedOfficialTools = launcherOfficialToolEnabled.filter(
        (id) =>
          launcherGlobalOfficialToolEnabled.includes(id) &&
          (id !== IMAGE_UNDERSTANDING_TOOL_ID ||
            imageUnderstandingConfiguredForInput),
      );

      const effectiveInitialEffort = !effectiveLauncherIsExternal
        && launcherProvider
        && !isRuntimeBackedProvider(launcherProvider)
        ? clampEffortForProviderModel({
            effort: launcherReasoningEffort,
            provider: launcherProvider,
            model: builtinSelection?.model ?? launcherModelForProvider,
            runtime: effectiveLauncherRuntime,
            inputUsesExternalRuntimeControls: false,
            managedProviderRuntimeActive: false,
          })
        : launcherReasoningEffort;

      const check = evaluatePeerReviewSend({
        armed: review.armed && !cron, hasAttachments: !!images?.length, activeExecutingRun: null,
      });
      if (check.kind === 'reject') {
        toastRef.current.error(t(check.reasonKey, { ns: 'chat' }));
        return false;
      }
      if (check.kind === 'start_review' && !review.linkedCandidate) {
        review.openSetup();
        return false;
      }
      const initialMessage: InitialMessage = {
        peerReview: check.kind === 'start_review' && review.linkedCandidate
          ? { teamId: review.linkedCandidate.teamId, roundMode: review.roundMode } : undefined,
        agentMentions:context?.agentMentions,
        text,
        images,
        permissionMode: effectiveLauncherPermissionMode,
        mcpEnabledServers: launcherWorkspaceMcpEnabled.filter((id) =>
          launcherGlobalMcpEnabled.includes(id),
        ),
        ...(carriedEnabledPlugins.length > 0
          ? { enabledPluginIds: carriedEnabledPlugins }
          : {}),
        enabledOfficialToolIds: carriedOfficialTools,
        ...(builtinSelection ? { builtinSelection } : {}),
        ...(effectiveLauncherIsExternal ? { systemCliRuntime: effectiveLauncherRuntime as 'claude-code' | 'codex' | 'antigravity' } : {}),
        ...(runtimeModel ? { runtimeModel } : {}),
        ...(runtimeBackedProviderIdentity
          ? { providerExecutionIdentity: runtimeBackedProviderIdentity }
          : {}),
        // #324 — hand-carry: don't bet the async agent-config write wins
        // the race against the new tab's mount/seed.
        ...(executionDisplay.runtime === 'codex' && codexFastMode ? { codexFastMode } : {}),
        ...(effectiveInitialEffort !== 'default'
          ? { reasoningEffort: effectiveInitialEffort }
          : {}),
        ...(cron ? { cron } : {}),
      };

      // Persist launcher settings for next app launch
      updateConfig({
        launcherLastUsed: {
          providerId: launcherAntigravityPicked ? ANTIGRAVITY_CLI_PROVIDER_ID : launcherProvider?.id,
          model: builtinSelection?.model ?? displayedLauncherModel,
          permissionMode: effectiveLauncherPermissionMode,
          mcpEnabledServers: launcherWorkspaceMcpEnabled,
          enabledPluginIds: launcherEnabledPlugins,
          enabledOfficialToolIds: launcherOfficialToolEnabled,
        },
      }).catch((err) =>
        console.warn('[Launcher] Failed to save launcherLastUsed:', err),
      );

      setLaunchingProjectId(selectedWorkspace.id);
      touchProject(selectedWorkspace.id).catch(() => {});

      // Bug 1 fix — "新开对话" launcher cron should NOT pop a chat tab.
      // The modal's promise to the user: "创建独立定时任务，不占用当前对话".
      // Chat.tsx already has the in-chat equivalent (line ~2056: when
      // `executionTarget === 'new_task'` it creates a standalone task and
      // toasts "定时任务已创建" instead of dispatching as a chat message).
      // Mirror that behavior here so the launcher path honors the same
      // user-visible promise.
      //
      // Path:
      //   1. createCronTask with a freshly-minted standalone session id
      //      (matches `cron-standalone-<uuid>` convention from Chat.tsx)
      //   2. startCronTask (persists running and arms the scheduler)
      //   3. toast + clear loading; stay on launcher
      // Failure → fall through to the regular tab-launch path so the user
      // doesn't lose their input — same recovery contract Chat.tsx
      // autoSend uses.
      if (cron?.taskKind === 'cron' && cron.executionTarget === 'new_task') {
        try {
          const standaloneSessionId = `cron-standalone-${crypto.randomUUID()}`;
          // Send provider identity only. TaskStore never persists
          // credential env; a new execution Session resolves it live.
          //
          // External runtimes don't carry a providerId (they manage
          // their own provider via their CLI). When the runtime is
          // external, providerId is undefined → sidecar follows the
          // agent's runtime resolution.
          const launcherProviderId =
            !isExternalRuntime && launcherProvider
              ? launcherProvider.id
              : undefined;
          const cronExecution = projectTaskExecutionOverrides({
            providers,
            runtime: launcherRuntime,
            providerId: launcherProviderId,
            model: builtinSelection?.model ?? runtimeModel,
            runtimeConfig: isExternalRuntime
              ? runtimeConfigRef.current
              : undefined,
          });
          const cronPermissionMode = coerceRuntimeBirthPermissionMode(
            effectiveLauncherPermissionMode,
            cronExecution.runtime ?? launcherRuntime,
          );
          const created = await createCronTask({
            workspacePath: selectedWorkspace.path,
            sessionId: standaloneSessionId,
            prompt: text,
            intervalMinutes: cron.intervalMinutes,
            endConditions: cron.endConditions,
            runMode: 'new_session',
            notifyEnabled: cron.notifyEnabled,
            schedule: cron.schedule,
            notification: cron.notification,
            delivery: cron.delivery,
            name: cron.name,
            permissionMode: cronPermissionMode,
            model: cronExecution.model,
            providerId: cronExecution.providerId,
            runtime: cronExecution.runtime,
            runtimeConfig: cronExecution.runtimeConfig,
            // A standalone Task has no existing Session, so the
            // launcher's MCP selection initializes its first Session.
            mcpEnabledServers: launcherWorkspaceMcpEnabled,
          });
          await startCronTask(created.id);
          track('launcher_cron_create_standalone', {
            interval_minutes: cron.intervalMinutes,
            schedule_kind: cron.schedule.kind,
          });
          toastRef.current.success(t('toasts.standaloneCronCreated'));
          clearLauncherSelectionDraft(selectedWorkspace.id);
          setLaunchingProjectId(null);
          return true;
        } catch (err) {
          console.error(
            '[Launcher] Failed to create standalone cron task:',
            err,
          );
          toastRef.current.error(
            t('toasts.createCronFailed', {
              message: err instanceof Error ? err.message : String(err),
            }),
          );
          setLaunchingProjectId(null);
          return false;
        }
      }

      return onLaunchProject(
        selectedWorkspace,
        initialMessage,
        {
          surface: 'launcher_input',
          entryIntent: 'send_message',
        },
        undefined,
        {
          onInitialMessageCommitted: () => {
            if (initialMessage.peerReview && !review.pinned) review.setArmed(false);
            onSubmitted?.();
            deleteComposerDraft(LAUNCHER_DRAFT_KEY);
            clearLauncherSelectionDraft(selectedWorkspace.id);
          },
        },
      );
    },
    [
      review,
      selectedWorkspace,
      launcherProvider,
      effectiveLauncherPermissionMode,
      effectiveLauncherModel,
      displayedLauncherModel,
      launcherReasoningEffort,
      launcherWorkspaceMcpEnabled,
      launcherGlobalMcpEnabled,
      launcherEnabledPlugins,
      launcherOfficialToolEnabled,
      launcherGlobalOfficialToolEnabled,
      imageUnderstandingConfiguredForInput,
      config.plugins,
      config.enabledPlugins,
      isExternalRuntime,
      launcherRuntime,
      launcherAntigravityPicked,
      effectiveLauncherIsExternal,
      codexFastMode,
      executionDisplay.runtime,
      effectiveLauncherRuntime,
      launcherProviderModelIncomplete,
      providers,
      t,
      touchProject,
      onLaunchProject,
      updateConfig,
    ],
  );

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--paper)] text-[var(--ink)]">
      {/* The chat side stays mounted (a hidden main) so a draft survives a trip to the knowledge page. */}
      <main className={`min-h-0 flex-1 overflow-hidden ${launcherMode === 'chat' ? 'flex' : 'hidden'}`}>
        <BrandSection
          projects={visibleProjects}
          selectedProject={selectedWorkspace}
          defaultWorkspacePath={config.defaultWorkspacePath}
          onSelectWorkspace={(project) => {
            if (project.id !== selectedWorkspace?.id) {
              clearLauncherSelectionDraft();
            }
            onWorkspaceSelectionChange?.(project.path);
          }}
          onAddFolder={onOpenNewAgentPanel}
          onSetDefaultWorkspace={handleSetDefault}
          reviewEntry={reviewControls.entry()}
          reviewPanel={reviewControls.panel}
          onSend={handleBrandSend}
          recordingBusy={recordingBusy}
          attachmentSessionId={attachmentSessionId}
          isStarting={
            launchingProjectId === selectedWorkspace?.id && isStarting
          }
          provider={launcherProvider}
          providers={launcherProviders}
          selectedModel={displayedLauncherModel}
          onProviderChange={handleLauncherProviderChange}
          onModelChange={handleLauncherModelChange}
          codexFastMode={codexFastMode}
          onCodexFastModeChange={setCodexFastMode}
          managedCodexModels={executionDisplay.runtime === 'codex' && executionDisplay.source === 'managed-provider' ? runtimeModelCatalog.models : undefined}
          reasoningEffort={launcherReasoningEffort}
          onReasoningEffortChange={handleLauncherReasoningEffortChange}
          permissionMode={effectiveLauncherPermissionMode}
          onPermissionModeChange={handleLauncherPermissionModeChange}
          apiKeys={apiKeys}
          providerVerifyStatus={providerVerifyStatus}
          workspaceMcpEnabled={launcherWorkspaceMcpEnabled}
          globalMcpEnabled={launcherGlobalMcpEnabled}
          mcpServers={launcherMcpServers}
          onWorkspaceMcpToggle={handleWorkspaceMcpToggle}
          officialTools={TOGGLEABLE_OFFICIAL_TOOLS}
          workspaceOfficialToolEnabled={launcherOfficialToolEnabled}
          globalOfficialToolEnabled={launcherGlobalOfficialToolEnabled}
          officialToolNeedsConfig={launcherOfficialToolNeedsConfig}
          onWorkspaceOfficialToolToggle={handleLauncherOfficialToolToggle}
          // PRD 0.2.17 — same plugin props as Chat. Source from
          // AppConfig (Layer 1 visibility gate); Layer 2 is
          // Launcher's transient selection (handed off to new
          // Tab via InitialMessage.enabledPluginIds).
          globallyVisiblePlugins={(config.plugins ?? [])
            .filter((p) => config.enabledPlugins?.[p.id] === true)
            .map((p) => ({
              id: p.id,
              name: p.name,
              description: p.description,
            }))}
          workspaceEnabledPlugins={launcherEnabledPlugins}
          onWorkspacePluginToggle={handleLauncherPluginToggle}
          pluginPicker={{
            mode: 'workspace',
            agentId: selectedWorkspace?.agentId ?? null,
            workspacePath: selectedWorkspace?.path ?? null,
            sessionSelections: {
              enabledPluginIds: launcherEnabledPlugins,
              mcpEnabledServers: launcherWorkspaceMcpEnabled,
              enabledOfficialToolIds: launcherOfficialToolEnabled,
            },
            canManageExtensions: canManageSessionExtensions(
              effectiveLauncherRuntime ?? 'builtin',
              isRuntimeBackedProvider(launcherProvider)
                ? 'managed-provider'
                : effectiveLauncherIsExternal
                  ? 'system-cli'
                  : undefined,
            ),
            onToggle: handleLauncherUnifiedPluginToggle,
          }}
          onRefreshProviders={refreshProviders}
          runtime={
            effectiveLauncherRuntime !== 'builtin' ? effectiveLauncherRuntime : undefined
          }
          usesExternalRuntimeControls={effectiveLauncherIsExternal}
          runtimeModels={
            effectiveLauncherIsExternal
              ? (effectiveLauncherRuntime === 'antigravity' ? antigravityCatalog.models : launcherRuntimeModels)
              : undefined
          }
          runtimeModelsLoading={runtimeModelCatalog.loading}
          runtimeModelsError={runtimeModelCatalog.error}
          onRuntimeModelsRetry={runtimeModelCatalog.retry}
          activeProviderGroupId={
            launcherAntigravityPicked ? ANTIGRAVITY_CLI_PROVIDER_ID : undefined
          }
          antigravityCatalog={{
            readiness: antigravityCatalog.readiness,
            models: antigravityCatalog.models,
            version: antigravityCatalog.version,
            loading: antigravityCatalog.loading,
            error: antigravityCatalog.error,
            onRetry: antigravityCatalog.refresh,
            onLogin: () => {
              void openExternal(ANTIGRAVITY_INSTALL_DOCS_URL);
            },
            onUpdate: () => {
              void openExternal(ANTIGRAVITY_INSTALL_DOCS_URL);
            },
          }}
          runtimePermissionModes={
            effectiveLauncherIsExternal
              ? launcherRuntimePermissionModes
              : undefined
          }
          /* Runtime selector lives inside the model picker popover header. */
          runtimeSelectorAvailable={runtimeSelectorAvailable}
          runtimeDetections={runtimeDetections}
          runtimeDetecting={runtimeDetection.detecting}
          runtimeDetectionFailed={runtimeDetection.detectionFailed}
          onRuntimeDetectAgain={runtimeDetection.retry}
          onRuntimeChange={handleLauncherRuntimeChange}
          activeRuntime={executionDisplay.runtime}
          activeRuntimeLabel={executionDisplay.source ? executionDisplayName : undefined}
          savedRuntime={selectedRuntime}
          isActive={isActive && launcherMode === 'chat'}
        />
      </main>
      {launcherMode === 'knowledge' && (
        <div className="min-h-0 flex-1 overflow-hidden">
          <MemoryCenter isActive={isActive} />
        </div>
      )}
    </div>
  );
}
