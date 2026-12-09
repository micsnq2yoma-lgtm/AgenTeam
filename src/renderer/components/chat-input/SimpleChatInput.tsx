import { activeAgentSnapshots, type AgentMentionSnapshot, type QueryMentionContext } from '../../../shared/agentMentions';
import { findSessionMentions } from '../../../shared/sessionMentions';
import { isRuntimeBackedProvider } from '../../../shared/providerExecution';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import {
  AlertIcon,
  ArrowUpIcon,
  SlashCommandIcon,
  ChevronUpIcon,
  LoaderIcon,
  AttachIcon,
  PlusIcon,
  PluginIcon,
  SlidersIcon,
  TimerIcon,
  CloseIcon,
  FolderIcon,
  FolderPlusIcon,
  QuoteIcon,
} from '@/components/icons';
import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, forwardRef } from 'react';
import { useTranslation } from 'react-i18next';

import Tip from '@/components/Tip';
import { useToast } from '@/components/Toast';
import ConfirmDialog from '@/components/ConfirmDialog';
import { ModelVendorIcon } from '@/components/ModelVendorIcon';
import {
  ChatModelPickerPopover,
  formatReasoningEffortLabel,
  type ModelPickerGroup,
} from './ChatModelPickerPopover';
import { useImagePreview } from '@/context/ImagePreviewContext';
import { useWorkspaceFileService } from '@/hooks/useWorkspaceFileService';
import { type PermissionMode, PERMISSION_MODES, type Provider, type ProviderVerifyStatus } from '@/config/types';
import { resolveAgentWorkspaceProjections } from '../../../shared/agentWorkspaceIdentity';
import { isProjectArchived, isProjectVisibleToUser } from '../../../shared/config-types';
import { useConfigData } from '@/config/useConfigData';
import { resolveEnterKeyAction, sendKeyHint } from '@/utils/chatSendKey';
import SlashCommandMenu, {
  type SlashCommand,
  filterAndSortCommands,
  mergeLocalSlashCommands,
  mergeSdkSlashCommands,
} from '../SlashCommandMenu';
import {
  CLIENT_ACTION_SLASH_COMMANDS,
  isClientActionCommand,
  resolveClientActionName,
  withClientActionCommands,
} from '@/utils/slashActions';
import QueuedMessagesPanel from '../QueuedMessageBubble';
import CronTaskStatusBar from '../cron/CronTaskStatusBar';
import GoalStatusBar from '../goal/GoalStatusBar';
import { useUndoStack } from '@/hooks/useUndoStack';
import { mcpServerState, type McpEffectiveServerState } from '../../../shared/mcpEffectiveState';
import { hasUserEditableMcpSettings } from '../../../shared/browserTools';
import { CUSTOM_EVENTS } from '../../../shared/constants';
import { IMAGE_UNDERSTANDING_TOOL_ID } from '../../../shared/official-tools';
import { reasoningEffortChoices, REASONING_EFFORT_DESCRIPTIONS, REASONING_EFFORT_DEFAULT } from '../../../shared/reasoningEffort';
import {
  ANTIGRAVITY_FULL_ACCESS,
  BUILTIN_PERMISSION_MODES,
} from '../../../shared/types/runtime';
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
} from '../../../shared/executionTarget';
import {
  antigravityEffortChoicesForModel,
  filterVisibleProvidersForModelMenu,
  findAntigravityRuntimeModel,
  normalizeAntigravityRuntimeModels,
} from '@/utils/antigravityCatalog';
import {
  findRuntimeModel,
  resolveAntigravityModelDisplayName,
  resolveProviderModelDisplayName,
  resolveRuntimeModelDisplayName,
} from '@/utils/modelDisplayName';
import { retainFocusOnMouseDown } from '@/utils/focusRetention';
import { detectExcessiveRepetition } from '@/utils/excessiveRepetition';
import { isProviderAvailable } from '@/config/configService';
import { modelSupportsModality } from '@/config/services/providerService';
import { Popover } from '@/components/ui/Popover';
import type {
  ImageAttachment,
  SimpleChatInputHandle,
  SimpleChatInputProps,
} from './types';
import {
  BUILTIN_FALLBACK_SLASH_COMMANDS,
  CHAT_MIN_LINES,
  LAUNCHER_MIN_LINES,
  LINE_HEIGHT,
  MAX_LINES,
} from './constants';
import { imageAttachmentName } from './attachmentNames';
import { MentionPicker } from './components/MentionPicker';
import { FileMentionChips } from './components/FileMentionChips';
import {
  formatFileReferenceToken,
  normalizePathLookupKey,
  parseInputFileMentions,
  removeFileMentionSpan,
  type FileMentionKind,
  type ParsedFileMention,
} from './fileMentions';
import {
  findAtomicSessionMentionBeforeCaret,
  hydrateRawSessionMentions,
  mergeInputMentionSegments,
  parseInputSessionMentions,
  serializeInputWithSessionMentions,
  upsertSessionMentionBinding,
  type ParsedInputSessionMention,
  type SessionMentionBinding,
} from './sessionMentionsInput';
import {
  ensureSessionMentionMetaLoaded,
  getCachedSessionMentionMeta,
  resolveSessionMentionMeta,
  seedSessionMentionMeta,
  useSessionMentionMetaVersion,
  type SessionMentionTeamHint,
} from '@/utils/sessionMentionMeta';
import {
  MENTION_NO_MATCH_AUTO_HIDE_LENGTH,
  shouldTerminateMentionQuery,
  useMentionPicker,
  type MentionOption,
  type SessionWorkspaceMeta,
} from './hooks/useMentionPicker';
import { McpStatusNotice } from './components/McpStatusNotice';
import ContextUsageIndicator, { LauncherQuotaRingIndicator } from '../ContextUsageIndicator';
import { subscriptionQuotaProviderFor } from '../../../shared/subscriptionQuota';
import { useAttachmentHandling } from './hooks/useAttachmentHandling';
import {
  deleteComposerDraft,
  getComposerDraft,
  setComposerDraft,
} from './composerDraftStore';
import { normalizeWorkspacePathIdentity } from '@/../shared/workspacePath';
import { PermissionModeIcon, PermissionModeMenuContent } from '../PermissionModeMenu';

// ===== Module-level pure helpers (extracted from render body) =====

/** Check if a provider has a warning (key set but verification failed) */
function isProviderWarning(
  p: Provider,
  apiKeys: Record<string, string>,
  verifyStatus: Record<string, ProviderVerifyStatus>,
): boolean {
  if (p.type === 'subscription') return false;
  return !!apiKeys[p.id] && verifyStatus[p.id]?.status === 'invalid';
}

function runtimeMcpServerId(toolName: string): string | null {
  if (!toolName.startsWith('mcp__')) return null;
  const remainder = toolName.slice('mcp__'.length);
  const separator = remainder.indexOf('__');
  return separator > 0 ? remainder.slice(0, separator) : null;
}

function hasMcpStatusNotice(
  state: McpEffectiveServerState,
): boolean {
  return state !== 'ready' && state !== 'disabled';
}

const SimpleChatInput = memo(forwardRef<SimpleChatInputHandle, SimpleChatInputProps>(function SimpleChatInput({
  value: externalValue,
  onChange: _externalOnChange,
  onSend,
  onStop,
  sendBlocked = false,
  isLoading,
  sessionState,
  systemStatus,
  agentDir: _agentDir,
  provider,
  providers = [],
  providerAvailable,
  availableProviderIds,
  providerUnavailableMessage,
  onProviderChange,
  selectedModel,
  onBuiltinModelSelect,
  onModelChange,
  reasoningEffort = 'default',
  onReasoningEffortChange,
  permissionMode = 'auto',
  effectivePermissionMode,
  onPermissionModeChange,
  apiKeys = {},
  providerVerifyStatus = {},
  inputRef,
  workspaceMcpEnabled = [],
  globalMcpEnabled = [],
  officialTools = [],
  workspaceOfficialToolEnabled = [],
  globalOfficialToolEnabled = [],
  officialToolNeedsConfig = {},
  onWorkspaceOfficialToolToggle,
  globallyVisiblePlugins = [],
  workspaceEnabledPlugins = [],
  onWorkspacePluginToggle,
  knowledgeBases = [],
  sessionKnowledgeBaseIds = [],
  onSessionKnowledgeBaseToggle,
  mcpServers = [],
  runtimeMcpTools = [],
  mcpEffectiveSnapshot = null,
  onWorkspaceMcpToggle,
  onMcpRetry,
  onRefreshProviders,
  onOpenAgentSettings,
  onWorkspaceRefresh,
  cronModeEnabled = false,
  cronConfig,
  goalDraftActive = false,
  cronTask,
  sessionGoal,
  stoppedCronTask,
  cronIsExecuting = false,
  cronExecutionNumber,
  goalIsExecuting = false,
  goalExecutionNumber,
  composerConfigLockedReason,
  onCronButtonClick,
  onCronSettings,
  onCronCancel,
  onGoalDraftSettings,
  onGoalDraftCancel,
  onCronStop,
  onCronDismissStopped,
  onGoalEdit,
  onGoalResume,
  onGoalCancel,
  onGoalDismiss,
  onSlashAction,
  clientActionSlashCommands,
  showBuiltinSdkSlashCommands = true,
  workspaceSlashCommands,
  sdkSlashCommands = [],
  mode = 'chat',
  toolbarPrefix,
  toolbarSuffix,
  contextHeader,
  contextIndicator,
  onCompactContext,
  active = true,
  runtimeControl,
  runtime = 'builtin',
  usesExternalRuntimeControls = runtime !== 'builtin',
  runtimeModels,
  runtimeModelsLoading = false,
  runtimeModelsError = false,
  onRuntimeModelsRetry,
  antigravityCatalog = null,
  activeProviderGroupId,
  runtimeSupportsImageInput,
  managedReasoningModel,
  runtimePermissionModes,
  queuedMessages = [],
  onCancelQueued,
  onForceExecuteQueued,
  agentStatusSlot,
  onOverlayHeightChange,
  quotedMessage = null,
  onClearQuotedMessage,
  workspacePath = null,
  sessionId = null,
  draftKey,
}, ref) {
  const { t } = useTranslation('chat');
  const isLauncherMode = mode === 'launcher';
  // The subscription plan this session draws on (null for API-key and other providers).
  // When an explicit in-place target group is active (`activeProviderGroupId`),
  // resolve strictly from that target so switching an external-runtime session
  // in-place to an API-key provider or another subscription does not keep
  // showing the old runtime's quota. Otherwise pass `runtime` + fallback
  // `provider?.id` so explicit external runtimes always win over a stale
  // builtin default provider.
  const explicitActiveGroupId = activeProviderGroupId?.trim() || undefined;
  const quotaProvider = explicitActiveGroupId
    ? subscriptionQuotaProviderFor({ providerId: explicitActiveGroupId })
    : subscriptionQuotaProviderFor({ runtime, providerId: provider?.id });
  const isAntigravityActive =
    runtime === 'antigravity' || activeProviderGroupId === ANTIGRAVITY_CLI_PROVIDER_ID;
  // Launcher-vs-Chat minimum row count, referenced by both the auto-resize
  // effect and the textarea `rows` / min/max style props. Keep as a single
  // derived constant so a later tweak (e.g. bump to 4) propagates everywhere
  // without the three-site scan the prior duplicated ternary required.
  const effectiveMinLines = isLauncherMode ? LAUNCHER_MIN_LINES : CHAT_MIN_LINES;
  const isExternalRuntime = usesExternalRuntimeControls;
  const usesProductMcp = !isExternalRuntime || runtime === 'antigravity';
  const overlayRootRef = useRef<HTMLDivElement>(null);
  const attachmentSessionId = sessionId;

  // Compute display modes and model name based on runtime
  const permissionTextGroup = runtime === 'antigravity'
    ? 'antigravityPermissionModes'
    : runtime === 'claude-code'
      ? 'claudeCodePermissionModes'
      : 'permissionModes';
  const displayPermissionModes = runtimePermissionModes
    ? runtimePermissionModes.map(m => ({
      value: m.value as PermissionMode,
      label: t(`input.${permissionTextGroup}.${m.value}.label`, {
        defaultValue: t(`input.permissionModes.${m.value}.label`, { defaultValue: m.label }),
      }),
      icon: m.icon,
      description: t(`input.${permissionTextGroup}.${m.value}.description`, {
        defaultValue: t(`input.permissionModes.${m.value}.description`, { defaultValue: m.description }),
      }),
      sdkValue: m.value,
      hidden: m.hidden,
    }))
    : PERMISSION_MODES.map(m => ({
      ...m,
      label: t(`input.permissionModes.${m.value}.label`, { defaultValue: m.label }),
      description: t(`input.permissionModes.${m.value === 'auto' && isRuntimeBackedProvider(provider) ? 'full-auto' : m.value}.description`, { defaultValue: m.description }),
      hidden: false,
    }));
  const displayedPermissionMode = effectivePermissionMode === undefined ? permissionMode : effectivePermissionMode;
  const permissionChangePending =
    runtime !== 'antigravity' && effectivePermissionMode != null && effectivePermissionMode !== permissionMode;
  const currentModeDisplay = effectivePermissionMode === null ? { value: '', label: t('input.permissionModeReading'), icon: '' }
    : displayPermissionModes.find(m => m.value === displayedPermissionMode)
    // Historical Codex read-only sessions remain read-only, but are no longer
    // offered as a new native preset. Never display a writable fallback for them.
    ?? (runtime === 'codex' && String(permissionMode) === 'suggest' ? {
      value: permissionMode,
      label: t('input.permissionModes.suggest.label'),
      icon: '🔍',
    } : displayPermissionModes[0]);

  useEffect(() => {
    if (isLauncherMode || !onOverlayHeightChange) return;
    const root = overlayRootRef.current;
    if (!root) return;

    let rafId = 0;
    const emitHeight = () => {
      rafId = 0;
      onOverlayHeightChange(root.getBoundingClientRect().height);
    };
    const schedule = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(emitHeight);
    };

    schedule();
    const observer = new ResizeObserver(schedule);
    observer.observe(root);
    return () => {
      observer.disconnect();
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [isLauncherMode, onOverlayHeightChange]);

  // PERFORMANCE FIX: Use internal state to avoid parent re-renders on every keystroke
  // This prevents MessageList from re-rendering when typing in long conversations
  const initialDraftHydrated = useMemo(() => {
    const raw = externalValue ?? (draftKey ? getComposerDraft(draftKey)?.text ?? '' : '');
    return hydrateRawSessionMentions(raw, [], getCachedSessionMentionMeta);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- compute initial draft hydration once on mount
  }, []);
  const [inputValue, setInputValue] = useState(() => initialDraftHydrated.text);
  const [sessionMentionBindings, setSessionMentionBindings] = useState<SessionMentionBinding[]>(
    () => initialDraftHydrated.bindings,
  );
  const sessionMentionBindingsRef = useRef<SessionMentionBinding[]>(sessionMentionBindings);
  sessionMentionBindingsRef.current = sessionMentionBindings;
  const sessionMentionMetaVersion = useSessionMentionMetaVersion();
  const [agentMentions, setAgentMentions] = useState<AgentMentionSnapshot[]>(() => {
    if (externalValue !== undefined || !draftKey) return [];
    const saved = getComposerDraft(draftKey);
    return saved?.agentMentions ? [...saved.agentMentions] : [];
  });
  const [requiredSystemSkill, setRequiredSystemSkill] = useState<QueryMentionContext["requiredSystemSkill"]>(() =>
    externalValue === undefined && draftKey ? getComposerDraft(draftKey)?.requiredSystemSkill : undefined,
  );
  const [primaryContext, setPrimaryContext] = useState<QueryMentionContext["primaryContext"]>(() =>
    externalValue === undefined && draftKey ? getComposerDraft(draftKey)?.primaryContext : undefined,
  );
  // Unsent images survive tab/page switches with the draft. Images saved under a
  // different workspace are dropped, matching Launcher's workspace-switch rule.
  const [restoredImages] = useState<readonly ImageAttachment[] | undefined>(() => {
    if (externalValue !== undefined || !draftKey) return undefined;
    const saved = getComposerDraft(draftKey);
    if (!saved?.images?.length) return undefined;
    const savedWorkspace = normalizeWorkspacePathIdentity(saved.workspacePath ?? '');
    const currentWorkspace = normalizeWorkspacePathIdentity(workspacePath ?? '');
    return savedWorkspace === currentWorkspace ? saved.images : undefined;
  });

  // Sync with external value when it changes (e.g., after send clears input)
  // NOTE: Intentionally only depend on externalValue - we only want to sync when
  // external value changes, not when internal inputValue changes (would cause loop)
  useEffect(() => {
    if (externalValue !== undefined) {
      const currentWire = serializeInputWithSessionMentions(inputValue, sessionMentionBindingsRef.current);
      if (externalValue !== inputValue && externalValue !== currentWire) {
        const hydrated = hydrateRawSessionMentions(
          externalValue,
          sessionMentionBindingsRef.current,
          getCachedSessionMentionMeta,
        );
        setSessionMentionBindings(hydrated.bindings);
        setInputValue(hydrated.text);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalValue]);

  const draftKeyRef = useRef(draftKey);
  const workspacePathRef = useRef(workspacePath);
  const agentMentionsRef = useRef(agentMentions);
  const primaryContextRef = useRef(primaryContext);
  const requiredSystemSkillRef = useRef(requiredSystemSkill);
  const imagesRef = useRef<readonly ImageAttachment[]>(restoredImages ?? []);
  const quotedMessageRef = useRef(quotedMessage);
  const onClearQuotedMessageRef = useRef(onClearQuotedMessage);
  useLayoutEffect(() => {
    draftKeyRef.current = draftKey;
    workspacePathRef.current = workspacePath;
    agentMentionsRef.current = agentMentions;
    primaryContextRef.current = primaryContext;
    requiredSystemSkillRef.current = requiredSystemSkill;
    quotedMessageRef.current = quotedMessage;
    onClearQuotedMessageRef.current = onClearQuotedMessage;
  }, [draftKey, workspacePath, agentMentions, primaryContext, requiredSystemSkill, quotedMessage, onClearQuotedMessage]);

  // Persist unsent draft into renderer memory on unmount (single-page shell
  // unmounts non-active Launcher / Chat tabs when switching pages).
  useLayoutEffect(() => {
    return () => {
      const key = draftKeyRef.current;
      if (!key) return;
      const text = serializeInputWithSessionMentions(
        inputValueRef.current,
        sessionMentionBindingsRef.current,
      );
      const unsentImages = imagesRef.current;
      const unsentQuote = quotedMessageRef.current;
      if (text.length === 0 && unsentImages.length === 0 && !unsentQuote) {
        deleteComposerDraft(key);
        return;
      }
      const activeMentions = activeAgentSnapshots(text, agentMentionsRef.current);
      setComposerDraft(key, {
        text,
        ...(unsentImages.length > 0 ? { images: [...unsentImages] } : {}),
        ...(unsentQuote ? { quotedMessage: unsentQuote } : {}),
        ...(activeMentions.length > 0 ? { agentMentions: activeMentions } : {}),
        ...(primaryContextRef.current ? { primaryContext: primaryContextRef.current } : {}),
        ...(requiredSystemSkillRef.current ? { requiredSystemSkill: requiredSystemSkillRef.current } : {}),
        workspacePath: workspacePathRef.current ?? null,
      });
    };
  }, []);

  // Issue #231: previously a useEffect on `[inputValue]` pushed every change
  // back to the parent Chat page via `onInputChange?.(inputValue)` so the
  // cron-prompt state stayed live. For 500KB+ paste, that fanned out a
  // setCronPrompt(huge) into Chat.tsx (3.8k LOC: MessageList virtuoso,
  // panels, runtime selector …) on every paste, freezing macOS WebKit.
  // Pulled the value lazily via SimpleChatInputHandle.getCurrentValue() at
  // cron-modal open time instead — see Chat.tsx::handleOpenCronSettings.

  // Ref for current provider availability — used in handleKeyDown without adding deps
  const isCurrentProviderAvailable = providerAvailable ?? (provider ? isProviderAvailable(provider, apiKeys, providerVerifyStatus) : false);
  const currentModelId = selectedModel ?? provider?.primaryModel;
  const managedModelSelectionMissing = !isExternalRuntime && isRuntimeBackedProvider(provider) && !currentModelId?.trim();
  // External runtimes (Claude Code / Codex) authenticate via their own CLI — no AgenTeam provider required.
  const canSendMessage = !sendBlocked && !managedModelSelectionMissing && (isExternalRuntime || isCurrentProviderAvailable);
  const canSendMessageRef = useRef(canSendMessage);
  canSendMessageRef.current = canSendMessage;
  const availableProviderIdSet = useMemo(
    () => availableProviderIds ? new Set(availableProviderIds) : null,
    [availableProviderIds],
  );

  // Send-key preference (Enter vs ⌘/Ctrl+Enter). Shared with AI 小助理 / 问题反馈
  // via @/utils/chatSendKey. Mirrored to a ref so the big handleKeyDown callback
  // reads the latest value without re-binding (its deps are intentionally pinned).
  const { config, projects, managedCodexModelCatalogStatus } = useConfigData();
  const { localWorkspaceIcons, sessionWorkspaces } = useMemo(() => {
    const projections = resolveAgentWorkspaceProjections(projects, config.agents ?? []).agentProjections;
    const icons = Object.fromEntries(
      projections.map(identity => [identity.agentId, identity.project?.icon]),
    );
    const agentIdByProjectId = new Map<string, string>();
    for (const identity of projections) {
      if (identity.projectId) agentIdByProjectId.set(identity.projectId, identity.agentId);
    }
    const workspaces: SessionWorkspaceMeta[] = projects.map(project => ({
      path: project.path,
      name: (project.displayName || project.name || '').trim() || project.path,
      agentId: agentIdByProjectId.get(project.id) ?? project.agentId,
      icon: project.icon,
      archived: isProjectArchived(project),
      visible: isProjectVisibleToUser(project),
    }));
    return { localWorkspaceIcons: icons, sessionWorkspaces: workspaces };
  }, [projects, config.agents]);
  const mentionTeamHints = useMemo<SessionMentionTeamHint[]>(
    () =>
      sessionWorkspaces.map((ws) => ({
        agentId: ws.agentId,
        path: ws.path,
        name: ws.name,
      })),
    [sessionWorkspaces],
  );
  const sendShortcut = config.chatSendShortcut ?? 'enter';
  const sendShortcutRef = useRef(sendShortcut);
  sendShortcutRef.current = sendShortcut;
  const isMac = useMemo(() => navigator.platform.toLowerCase().includes('mac'), []);

  // PRD 0.2.7: input no longer touches sidecar HTTP directly — workspace file
  // IO and slash command listing all go through `useWorkspaceFileService`
  // (Rust invokes), and option-change persistence goes through
  // `persistInputOptionChange` at the parent (Chat / Launcher) level. The
  // tab API context import is therefore intentionally unused now; kept as a
  // stub here for future analytics / sidecar pings if they materialize.

  // PRD 0.2.7: workspace file IO is now Rust-side, not sidecar HTTP. The
  // hook is identical for launcher and chat-tab — both pass workspacePath in.
  // Where chat-tab previously relied on `apiPost` / `apiGet` to reach the
  // session sidecar's `/api/files/*` and `/agent/search-files`, we now invoke
  // `cmd_workspace_*` directly. Pre-PRD-0.2.7 the launcher's missing tab API
  // was the source of "API 未就绪" toast — gone now because the hook works
  // off `workspacePath` only and doesn't care if a Sidecar is running.
  const fileService = useWorkspaceFileService(workspacePath);

  const toast = useToast();
  // Stabilize toast reference to avoid unnecessary effect re-runs
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const configControlsLocked = !!composerConfigLockedReason;
  const configControlLockTitle = composerConfigLockedReason ?? undefined;
  const showConfigLockedReason = useCallback(() => {
    if (!composerConfigLockedReason) return false;
    toastRef.current.warning(composerConfigLockedReason, 3500);
    return true;
  }, [composerConfigLockedReason]);

  const { openPreview } = useImagePreview();
  // Use external ref if provided, otherwise use internal ref
  const internalRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = inputRef ?? internalRef;
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Anchor refs for Popover-based dropdowns. The textarea wrapper anchors
  // the @file and /slash menus (both sit at the bottom of the textarea
  // area); the four toolbar menus anchor to their own trigger buttons.
  const textareaWrapperRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const [knownReferenceKinds, setKnownReferenceKinds] = useState<Record<string, FileMentionKind>>({});
  const registerReferenceKinds = useCallback((entries: Array<{ path: string; kind: FileMentionKind }>) => {
    if (entries.length === 0) return;
    setKnownReferenceKinds(prev => {
      let changed = false;
      const next = { ...prev };
      for (const entry of entries) {
        const key = normalizePathLookupKey(entry.path);
        if (key && next[key] !== entry.kind) {
          next[key] = entry.kind;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);
  const plusBtnRef = useRef<HTMLButtonElement>(null);
  const modeBtnRef = useRef<HTMLButtonElement>(null);
  const toolBtnRef = useRef<HTMLButtonElement>(null);
  const modelBtnRef = useRef<HTMLButtonElement>(null);

  // Undo stack for file reference insertions
  const undoStack = useUndoStack({ maxSize: 20 });

  // Ref for latest inputValue (for stable insertReferences callback)
  const inputValueRef = useRef(inputValue);
  inputValueRef.current = inputValue;

  // Plus menu
  const [showPlusMenu, setShowPlusMenu] = useState(false);


  // Mode and Model dropdown menus
  const [showModeMenu, setShowModeMenu] = useState(false);
  const [showModelMenu, setShowModelMenu] = useState(false);
  const [showToolMenu, setShowToolMenu] = useState(false);
  useEffect(() => {
    if (!configControlsLocked || (!showModeMenu && !showModelMenu && !showToolMenu)) return;
    const timer = window.setTimeout(() => {
      setShowModeMenu(false);
      setShowModelMenu(false);
      setShowToolMenu(false);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [configControlsLocked, showModeMenu, showModelMenu, showToolMenu]);
  const modeMenuOpen = showModeMenu && !configControlsLocked;
  const modelMenuOpen = showModelMenu && !configControlsLocked;
  const toolMenuOpen = showToolMenu && !configControlsLocked;
  const visibleOfficialTools = useMemo(
    () => officialTools.filter(
      tool =>
        globalOfficialToolEnabled.includes(tool.id) &&
        !officialToolNeedsConfig[tool.id],
    ),
    [globalOfficialToolEnabled, officialToolNeedsConfig, officialTools],
  );
  const imageUnderstandingReady =
    visibleOfficialTools.some(tool => tool.id === IMAGE_UNDERSTANDING_TOOL_ID) &&
    workspaceOfficialToolEnabled.includes(IMAGE_UNDERSTANDING_TOOL_ID);
  const notifyUnsupportedImageFallback = useCallback(() => {
    if (imageUnderstandingReady) return;
    toastRef.current.warning(t('input.attachments.imageUnderstandingNotReady'));
  }, [imageUnderstandingReady, t]);
  const runtimeMcpServers = useMemo(() => {
    const configuredServers = new Map(mcpServers.map(server => [server.id, server]));
    const ids = [...new Set(runtimeMcpTools.map(runtimeMcpServerId).filter((id): id is string => id !== null))];
    return ids.map(id => configuredServers.get(id) ?? { id, name: id });
  }, [mcpServers, runtimeMcpTools]);
  const externalMcpServers = useMemo(() => {
    if (!isExternalRuntime || !mcpEffectiveSnapshot) return runtimeMcpServers;
    const configuredServers = new Map(mcpServers.map(server => [server.id, server]));
    return mcpEffectiveSnapshot.servers
      .filter(server => server.desired)
      .map(server => configuredServers.get(server.id) ?? { id: server.id, name: server.id });
  }, [isExternalRuntime, mcpEffectiveSnapshot, mcpServers, runtimeMcpServers]);
  const antigravityNativeMcpServers = runtime === 'antigravity'
    ? runtimeMcpServers.filter(server => !mcpServers.some(configured => configured.id === server.id))
    : [];
  const enabledToolEntryCount = useMemo(() => {
    const enabledMcpEntryCount = !usesProductMcp
      ? externalMcpServers.length
      : new Set(mcpServers
        .filter(server => globalMcpEnabled.includes(server.id) && workspaceMcpEnabled.includes(server.id))
        .map(server => server.id)).size;
    const enabledOfficialEntryCount = visibleOfficialTools.filter(
      tool => workspaceOfficialToolEnabled.includes(tool.id),
    ).length;
    const enabledKnowledgeCount = knowledgeBases.filter(
      kb => sessionKnowledgeBaseIds.includes(kb.id),
    ).length;
    return enabledMcpEntryCount + enabledOfficialEntryCount + antigravityNativeMcpServers.length + enabledKnowledgeCount;
  }, [antigravityNativeMcpServers.length, externalMcpServers.length, globalMcpEnabled, knowledgeBases, mcpServers, sessionKnowledgeBaseIds, usesProductMcp, visibleOfficialTools, workspaceMcpEnabled, workspaceOfficialToolEnabled]);

  // null = this surface has no reasoning-effort knob (unknown or 0-tier Orchestrator) → right column collapsed.
  const managedEffort = !isAntigravityActive && isRuntimeBackedProvider(provider);
  const antigravityModelsNormalized = useMemo(() => {
    const source = antigravityCatalog?.models?.length
      ? antigravityCatalog.models
      : runtime === 'antigravity'
        ? (runtimeModels ?? [])
        : [];
    return normalizeAntigravityRuntimeModels(source);
  }, [antigravityCatalog?.models, runtime, runtimeModels]);
  const antigravityEffortModel = isAntigravityActive
    ? findAntigravityRuntimeModel(antigravityModelsNormalized, selectedModel)
    : undefined;
  const effortModel = managedReasoningModel !== undefined && !isAntigravityActive
    ? managedReasoningModel
    : antigravityEffortModel ?? provider?.models?.find(model => model.model === (selectedModel ?? provider.primaryModel));
  const reportedDefaultEffort = isAntigravityActive
    ? (reasoningEffort === REASONING_EFFORT_DEFAULT
        ? antigravityEffortModel?.currentReasoningEffort ?? antigravityEffortModel?.defaultReasoningEffort
        : antigravityEffortModel?.defaultReasoningEffort)
    : managedEffort ? effortModel?.defaultReasoningEffort : undefined;
  const effortChoices = onReasoningEffortChange
    ? isAntigravityActive
      ? antigravityEffortChoicesForModel(antigravityModelsNormalized, selectedModel)
      : managedEffort
      ? (effortModel?.supportedReasoningEfforts?.map(option => option.reasoningEffort) ?? [])
      : reasoningEffortChoices(
        isExternalRuntime ? (runtime ?? 'builtin') : 'builtin',
        provider?.apiProtocol,
        provider?.id,
        selectedModel ?? provider?.primaryModel,
        provider?.config.baseUrl,
      )
    : null;
  const activeEffortDescriptions = useMemo(() => {
    if (managedEffort || isAntigravityActive) {
      const map: Record<string, string> = {};
      for (const option of effortModel?.supportedReasoningEfforts ?? []) {
        if (option.description) map[option.reasoningEffort] = option.description;
      }
      return map;
    }
    return REASONING_EFFORT_DESCRIPTIONS;
  }, [effortModel?.supportedReasoningEfforts, isAntigravityActive, managedEffort]);
  const dismissModelMenuLayer = useCallback(() => {
    setShowModelMenu(false);
    modelBtnRef.current?.focus({ preventScroll: true });
  }, []);
  // Derive current model ID from prop or provider default — no hardcoded fallback
  // Get display name for current model (runtime-aware, 100% aligned with model list casing)
  const currentModelName = isAntigravityActive
    ? resolveAntigravityModelDisplayName(
        antigravityModelsNormalized,
        selectedModel,
        t('input.modelDefault'),
      )
    : isExternalRuntime
      ? resolveRuntimeModelDisplayName(
          runtimeModels,
          selectedModel,
          t('input.modelDefault'),
          runtime,
        )
      : currentModelId
        ? resolveProviderModelDisplayName(provider, currentModelId, t('input.selectModel'))
        : t('input.selectModel');

  const [showFileSearch, setShowFileSearch] = useState(false);
  const [fileSearchQuery, setFileSearchQuery] = useState('');
  const [atPosition, setAtPosition] = useState<number | null>(null);
  const mentionPicker = useMentionPicker(
    showFileSearch,
    fileSearchQuery,
    workspacePath,
    sessionId,
    sessionWorkspaces,
  );
  const mentionAutoHidden =
    mentionPicker.hasNoMatches &&
    fileSearchQuery.trim().length >= MENTION_NO_MATCH_AUTO_HIDE_LENGTH;
  const mentionPopoverOpen = showFileSearch && !mentionAutoHidden;
  const chooseMention = (option: MentionOption) => {
    if (option.kind !== 'session') {
      mentionPicker.activateControl(option);
      return;
    }
    const text = inputValueRef.current;
    const end = textareaRef.current?.selectionStart ?? (atPosition ?? 0) + 1 + fileSearchQuery.length;
    if (atPosition === null || text[atPosition] !== '@' || end < atPosition + 1) return;
    const pickedName = option.value.title.trim();
    const pickedTeam = option.value.workspaceName?.trim() || undefined;
    seedSessionMentionMeta([
      {
        sessionId: option.value.id,
        name: pickedName,
        teamName: pickedTeam,
        source: 'session',
      },
    ]);
    const { binding, bindings } = upsertSessionMentionBinding(
      sessionMentionBindingsRef.current,
      {
        sessionId: option.value.id,
        name: pickedName,
        teamName: pickedTeam,
      },
    );
    sessionMentionBindingsRef.current = bindings;
    setSessionMentionBindings(bindings);
    const token = binding.displayToken;
    const next = `${text.slice(0, atPosition)}${token} ${text.slice(end)}`;
    setInputValue(next); setShowFileSearch(false); setAtPosition(null);
    const caret = atPosition + token.length + 1;
    requestAnimationFrame(() => { textareaRef.current?.focus(); textareaRef.current?.setSelectionRange(caret, caret); });
  };

  // /slash command search
  const [showSlashMenu, setShowSlashMenu] = useState(false);
  const [slashSearchQuery, setSlashSearchQuery] = useState('');
  const [slashCommands, setSlashCommands] = useState<SlashCommand[]>([]);
  const slashCommandLoadIdRef = useRef(0);
  const [selectedSlashIndex, setSelectedSlashIndex] = useState(0);
  const [slashPosition, setSlashPosition] = useState<number | null>(null);

  const clientActionsEnabled = !!onSlashAction;
  const enabledClientActionCommands = useMemo(
    () => clientActionsEnabled
      ? [...CLIENT_ACTION_SLASH_COMMANDS, ...(clientActionSlashCommands ?? [])]
      : [],
    [clientActionSlashCommands, clientActionsEnabled],
  );
  const localizedFallbackSlashCommands = useMemo(
    () => showBuiltinSdkSlashCommands
      ? BUILTIN_FALLBACK_SLASH_COMMANDS.map(cmd => ({
        ...cmd,
        description: t(`input.slashCommands.${cmd.name}`, { defaultValue: cmd.description }),
      }))
      : [],
    [showBuiltinSdkSlashCommands, t],
  );
  // Launcher receives a runtime-neutral filesystem inventory whose Rust
  // scanner includes Claude SDK builtins. Project that raw inventory at render
  // time so provider/runtime changes cannot be overwritten by a late scan from
  // the previous selection. Chat's injected capability snapshot passes through
  // the same boundary for one consistent composer invariant.
  const runtimeVisibleSlashCommands = useMemo(
    () => showBuiltinSdkSlashCommands
      ? slashCommands
      : slashCommands.filter(command => command.source !== 'builtin'),
    [showBuiltinSdkSlashCommands, slashCommands],
  );
  const runtimeVisibleSdkSlashCommands = useMemo(
    () => showBuiltinSdkSlashCommands || runtime === 'antigravity' ? sdkSlashCommands : [],
    [showBuiltinSdkSlashCommands, runtime, sdkSlashCommands],
  );
  const mergedSlashCommands = useMemo(
    () => withClientActionCommands(
      mergeSdkSlashCommands(runtime === 'antigravity' ? [] : runtimeVisibleSlashCommands, runtimeVisibleSdkSlashCommands),
      clientActionsEnabled,
      clientActionSlashCommands ?? [],
    ),
    [runtime, runtimeVisibleSlashCommands, runtimeVisibleSdkSlashCommands, clientActionsEnabled, clientActionSlashCommands],
  );

  // Compute filtered slash commands once per render (used in both handleKeyDown and JSX)
  const filteredSlashCommands = useMemo(
    () => filterAndSortCommands(mergedSlashCommands, slashSearchQuery),
    [mergedSlashCommands, slashSearchQuery]
  );

  // Guard against double-fire of handleSend (e.g. rapid Enter + click)
  const sendingRef = useRef(false);

  // Bug #123: track IME composition so the auto-resize effect can skip
  // textarea.style.height writes during composition. Style recalculation
  // during composition is the historical WebKit trigger (Bug 46868 class)
  // for "IME candidate text leaks into committed value" — observed on
  // macOS Tauri WebView with WeChat IME voice input duplicating recognized
  // text dozens of times. Resize once after compositionend via resizeBump.
  const isComposingRef = useRef(false);
  const [isComposing, setIsComposing] = useState(false);
  const [resizeBump, setResizeBump] = useState(0);

  // Bug #123: pending excessive-repetition confirmation. When non-null, a
  // ConfirmDialog is shown with the repeat count; the user can cancel
  // (input is preserved for editing) or confirm (send proceeds, bypassing
  // the repetition guard once).
  const [repetitionWarning, setRepetitionWarning] = useState<{
    text: string;
    images: ImageAttachment[];
    count: number;
  } | null>(null);

  // Close all dropdown menus (plus, mode, model, provider)
  const closeAllMenus = useCallback(() => {
    setShowPlusMenu(false);
    setShowModeMenu(false);
    setShowModelMenu(false);
    setShowToolMenu(false);
  }, []);

  // Close all menus when clicking outside (toolbar buttons use stopPropagation to prevent this)
  useEffect(() => {
    const handleClickOutside = () => {
      closeAllMenus();
      setShowSlashMenu(false);
      setSlashPosition(null);
    };
    document.addEventListener('click', handleClickOutside);
    return () => document.removeEventListener('click', handleClickOutside);
  }, [closeAllMenus]);

  useEffect(() => {
    textareaRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- textareaRef is stable
  }, []);

  // Auto-resize textarea based on content. Grows from `effectiveMinLines`
  // up to `MAX_LINES`; past the ceiling the textarea scrolls internally.
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;

    // Bug #123: don't touch textarea.style during IME composition. Style
    // recalculation while the IME holds marked text is the historical
    // WebKit trigger for candidate-text duplication (macOS WebView +
    // WeChat IME voice input). The post-compositionend handler will run
    // resize once after commit.
    if (isComposingRef.current) return;

    // Skip when the textarea is in a `display:none` subtree (Launcher hides
    // the inactive 对话/想法 mode this way). `scrollHeight` reads as 0 there
    // and would clamp `style.height` to `minHeight`, then no later effect
    // would re-fire on reveal — so the user would see the wrong height
    // until the next keystroke. Leaving the previously-correct height
    // untouched preserves it across the hidden interval.
    if (textarea.offsetParent === null) return;

    const minHeight = LINE_HEIGHT * effectiveMinLines;
    const maxHeight = LINE_HEIGHT * MAX_LINES;
    textarea.style.height = 'auto';
    const scrollHeight = textarea.scrollHeight;
    textarea.style.height = `${Math.max(minHeight, Math.min(scrollHeight, maxHeight))}px`;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- textareaRef is stable
  }, [inputValue, resizeBump]);

  // IME composition handlers (Bug #123). Set the ref BEFORE the auto-resize
  // effect can run for the in-progress composition, and bump `resizeBump`
  // after commit so the textarea catches up to its final size even if the
  // IME doesn't emit a follow-up input event.
  const handleCompositionStart = useCallback(() => {
    isComposingRef.current = true;
    setIsComposing(true);
  }, []);
  const handleCompositionEnd = useCallback(() => {
    isComposingRef.current = false;
    setIsComposing(false);
    setResizeBump((b) => b + 1);
    const textarea = textareaRef.current;
    if (textarea && showFileSearch && atPosition !== null && textarea.value[atPosition] === '@') {
      const query = textarea.value.slice(atPosition + 1, textarea.selectionStart);
      if (textarea.selectionStart <= atPosition || shouldTerminateMentionQuery(query)) {
        setShowFileSearch(false);
        setAtPosition(null);
      } else {
        setFileSearchQuery(query);
      }
    }
  }, [showFileSearch, atPosition, textareaRef]);

  // Fetch slash commands function (extracted for reuse).
  // Chat tabs inject the same effective capability winners used by their
  // sidebar and Runtime. Launcher has no Sidecar and retains the read-only
  // workspace scan fallback.
  const fetchCommands = useCallback(async () => {
    const requestId = ++slashCommandLoadIdRef.current;
    const apply = (list: SlashCommand[]) =>
      requestId === slashCommandLoadIdRef.current && setSlashCommands(list);
    if (workspaceSlashCommands !== undefined) {
      // Product builtins own their reserved names; disk-backed capabilities
      // fill only the remaining namespace.
      apply(mergeLocalSlashCommands(localizedFallbackSlashCommands, workspaceSlashCommands));
      return;
    }
    if (!fileService.isAvailable) {
      // Fall back to builtins so the menu isn't empty in browser dev mode.
      apply(localizedFallbackSlashCommands);
      return;
    }
    try {
      const response = await fileService.listSlashCommands();
      if (response.success && response.commands.length > 0) {
        apply(response.commands);
      } else {
        console.warn('[slash-commands] Rust returned empty, using builtin fallback');
        apply(localizedFallbackSlashCommands);
      }
    } catch (err) {
      if (requestId === slashCommandLoadIdRef.current) {
        console.error('Failed to fetch slash commands, using fallback:', err);
        apply(localizedFallbackSlashCommands);
      }
    }
  }, [fileService, localizedFallbackSlashCommands, workspaceSlashCommands]);

  // Fetch slash commands on mount or when workspacePath changes (so launcher
  // workspace switching reloads project-level skills).
  useEffect(() => {
    fetchCommands();
  }, [workspacePath, fetchCommands]);

  // Launcher has no Sidecar snapshot, so capability mutations refresh its
  // read-only filesystem inventory through the same invalidation event.
  useEffect(() => {
    const handleCapabilitiesChanged = () => {
      // Delay slightly to ensure file system is updated
      setTimeout(() => {
        fetchCommands();
      }, 100);
    };
    window.addEventListener(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED, handleCapabilitiesChanged);
    return () => window.removeEventListener(CUSTOM_EVENTS.PROJECT_CAPABILITIES_CHANGED, handleCapabilitiesChanged);
  }, [fetchCommands]);

  // Selection is already represented by the injected effective snapshot (or
  // the Launcher's read-only inventory); no per-invocation file copy is needed.
  const handleSkillSelect = useCallback((_cmd: SlashCommand) => {}, []);

  const {
    images,
    setImages,
    removeImage,
    processDroppedFiles,
    processDroppedFilePaths,
    handleUploadButtonClick,
    handleFolderButtonClick,
    handleFileChange,
    handlePaste,
  } = useAttachmentHandling({
    fileService,
    workspacePath,
    provider,
    currentModelId,
    isExternalRuntime,
    attachmentSessionId,
    inputValueRef,
    textareaRef,
    fileInputRef,
    toastRef,
    undoStack,
    setInputValue,
    setShowPlusMenu,
    notifyUnsupportedImageFallback,
    onWorkspaceRefresh,
    onReferencesInserted: registerReferenceKinds,
    initialImages: restoredImages,
  });
  useLayoutEffect(() => {
    imagesRef.current = images;
  }, [images]);

  // Insert @references at cursor position or end of input
  // Uses inputValueRef for stable callback (avoids rebuilding on every input change)
  const insertReferences = useCallback((paths: string[]) => {
    if (paths.length === 0) return;

    const currentInput = inputValueRef.current;

    // Build reference string with @paths separated by spaces (auto-quoting whitespace paths)
    const references = paths.map(p => formatFileReferenceToken(p)).join(' ');

    // Get cursor position (or end if no focus)
    const cursorPos = textareaRef.current?.selectionStart ?? currentInput.length;
    const before = currentInput.slice(0, cursorPos);
    const after = currentInput.slice(cursorPos);

    // Add space before if needed (not at start, not after space/newline)
    const needsSpaceBefore = before.length > 0 && !/[\s]$/.test(before);
    // Add space after if needed (not at end, not before space/newline)
    const needsSpaceAfter = after.length > 0 && !/^[\s]/.test(after);

    const newValue = `${before}${needsSpaceBefore ? ' ' : ''}${references}${needsSpaceAfter ? ' ' : ''}${after}`;
    setInputValue(newValue);

    // Focus textarea and set cursor after the inserted references
    const newCursorPos = cursorPos + (needsSpaceBefore ? 1 : 0) + references.length + (needsSpaceAfter ? 1 : 0);
    setTimeout(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(newCursorPos, newCursorPos);
    }, 0);
  }, [textareaRef]);

  // Append a reference token to the END of input with leading-space padding and
  // guaranteed trailing space. Used by file-preview 「引用文件」/ 「引用」 selection.
  // Distinct from `insertReferences` (insert at cursor, no trailing space) — appending
  // and trailing-space matter for the file-preview UX where the user always wants a
  // ready-to-type position right after the token.
  const appendReferenceToken = useCallback((token: string) => {
    if (!token) return;
    const formatted = token.startsWith('@') ? formatFileReferenceToken(token) : token;
    const currentInput = inputValueRef.current;
    const needsSpaceBefore = currentInput.length > 0 && !/\s$/.test(currentInput);
    const newValue = `${currentInput}${needsSpaceBefore ? ' ' : ''}${formatted} `;
    setInputValue(newValue);
    setTimeout(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(newValue.length, newValue.length);
      ta.scrollTop = ta.scrollHeight;
    }, 0);
  }, [textareaRef]);

  // Insert /slash-command at cursor position or end of input
  const insertSlashCommand = useCallback((command: string) => {
    if (!command.trim()) return;
    const currentInput = inputValueRef.current;
    const slashCmd = `/${command}`;
    const cursorPos = textareaRef.current?.selectionStart ?? currentInput.length;
    const before = currentInput.slice(0, cursorPos);
    const after = currentInput.slice(cursorPos);
    const needsSpaceBefore = before.length > 0 && !/[\s]$/.test(before);
    const needsSpaceAfter = after.length > 0 && !/^[\s]/.test(after);
    const newValue = `${before}${needsSpaceBefore ? ' ' : ''}${slashCmd}${needsSpaceAfter ? ' ' : ''}${after}`;
    setInputValue(newValue);
    const newCursorPos = cursorPos + (needsSpaceBefore ? 1 : 0) + slashCmd.length + (needsSpaceAfter ? 1 : 0);
    setTimeout(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(newCursorPos, newCursorPos);
    }, 0);
  }, [textareaRef]);

  // Set input value directly (for restoring content after cron stop or "Continue in new conversation")
  const setValue = useCallback((value: string, context?: QueryMentionContext) => {
    setAgentMentions(context?.agentMentions ?? []);
    setPrimaryContext(context?.primaryContext);
    setRequiredSystemSkill(context?.requiredSystemSkill);
    const hydrated = hydrateRawSessionMentions(value, [], getCachedSessionMentionMeta);
    sessionMentionBindingsRef.current = hydrated.bindings;
    setSessionMentionBindings(hydrated.bindings);
    setInputValue(hydrated.text);
    // Also focus the textarea
    textareaRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- textareaRef is stable
  }, []);

  // Expose methods to parent via ref
  useImperativeHandle(ref, () => ({
    processDroppedFiles,
    processDroppedFilePaths,
    insertReferences,
    appendReferenceToken,
    insertSlashCommand,
    setValue,
    setImages,
    focus: () => textareaRef.current?.focus(),
    getCurrentValue: () =>
      serializeInputWithSessionMentions(inputValueRef.current, sessionMentionBindingsRef.current),
    clearQueryContext: () => { setAgentMentions([]); setPrimaryContext(undefined); setRequiredSystemSkill(undefined); },
    getQueryContext: () => ({ agentMentions: activeAgentSnapshots(inputValueRef.current, agentMentions), primaryContext, requiredSystemSkill }),
    getImages: () => [...images],
    openModelMenu: () => {
      if (showConfigLockedReason()) return;
      setShowModelMenu(true);
      setShowModeMenu(false);
      setShowPlusMenu(false);
      setShowToolMenu(false);
    },
    clearWorkspaceBoundDraft: () => {
      // Match `@<path>` tokens that target the workspace-managed `agenteam_files/`
      // (or the legacy `myagents_files/`)
      // upload directory. Plain typed `@something` (not workspace-tied) survives.
      // Trailing whitespace after the token is also consumed (`\s*`) so a
      // sequence like "@agenteam_files/foo.pdf  " collapses fully — the
      // earlier `\s?` left a stray space behind in the multi-space case.
      const current = inputValueRef.current;
      const pattern = /@(?:"(?:agenteam_files|myagents_files)\/[^"\r\n]+"|(?:agenteam_files|myagents_files)\/[^\s]+)\s*/g;
      const stripped = current.replace(pattern, '');
      const strippedCount = (current.match(pattern) ?? []).length;
      if (strippedCount > 0) {
        setInputValue(stripped);
      }
      const clearedImages = images.length;
      if (clearedImages > 0) {
        setImages([]);
      }
      return { strippedReferences: strippedCount, clearedImages };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- textareaRef is stable
  }), [processDroppedFiles, processDroppedFilePaths, insertReferences, appendReferenceToken, insertSlashCommand, setValue, images.length, agentMentions, primaryContext, requiredSystemSkill]);

  // Handle text input change (detect @ and / and backspace)
  const handleInputChange = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const newValue = e.target.value;
    const cursorPos = e.target.selectionStart;

    // Track current state locally to avoid stale closure issues
    let currentShowFileSearch = showFileSearch;
    let currentAtPosition = atPosition;
    let currentShowSlashMenu = showSlashMenu;
    let currentSlashPosition = slashPosition;

    // Detect new @ or / character (only when adding).
    // PRD 0.2.7: previously gated by `!isLauncherMode` because launcher had no
    // sidecar HTTP, so `@`/`/` would silently do nothing. Now both pickers run
    // off the workspace_files Rust commands and work in either mode.
    if (newValue.length > inputValue.length) {
      const addedChar = newValue[cursorPos - 1];
      if (addedChar === '@') {
        currentShowFileSearch = true;
        currentAtPosition = cursorPos - 1;
        setShowFileSearch(true);
        setAtPosition(cursorPos - 1);
        setFileSearchQuery('');
        // Close slash menu if open
        currentShowSlashMenu = false;
        currentSlashPosition = null;
        setShowSlashMenu(false);
        setSlashPosition(null);
      } else if (addedChar === '/') {
        currentShowSlashMenu = true;
        currentSlashPosition = cursorPos - 1;
        setShowSlashMenu(true);
        setSlashPosition(cursorPos - 1);
        setSlashSearchQuery('');
        setSelectedSlashIndex(0);
        // Close file search if open
        currentShowFileSearch = false;
        currentAtPosition = null;
        setShowFileSearch(false);
        setAtPosition(null);
      }
    }

    // Update file search query if @ is active (handles both add and delete)
    if (currentShowFileSearch && currentAtPosition !== null && !isComposingRef.current) {
      // Check if @ was deleted or caret moved before @
      if (
        currentAtPosition >= newValue.length ||
        newValue[currentAtPosition] !== '@' ||
        cursorPos <= currentAtPosition
      ) {
        setShowFileSearch(false);
        setAtPosition(null);
      } else {
        const textAfterAt = newValue.slice(currentAtPosition + 1, cursorPos);
        // Close mention search on whitespace or sentence-level punctuation
        if (shouldTerminateMentionQuery(textAfterAt)) {
          setShowFileSearch(false);
          setAtPosition(null);
        } else {
          setFileSearchQuery(textAfterAt);
        }
      }
    }

    // Update slash search query if / is active (handles both add and delete)
    if (currentShowSlashMenu && currentSlashPosition !== null) {
      // Check if / was deleted
      if (currentSlashPosition >= newValue.length || newValue[currentSlashPosition] !== '/') {
        setShowSlashMenu(false);
        setSlashPosition(null);
      } else {
        const textAfterSlash = newValue.slice(currentSlashPosition + 1, cursorPos);
        // If there's a space or newline after /, close menu
        if (textAfterSlash.includes(' ') || textAfterSlash.includes('\n')) {
          setShowSlashMenu(false);
          setSlashPosition(null);
        } else {
          setSlashSearchQuery(textAfterSlash);
          setSelectedSlashIndex(0);
        }
      }
    }

    setInputValue(newValue);
  }, [inputValue, showFileSearch, atPosition, showSlashMenu, slashPosition]);

  const selectPermissionMode = useCallback((value: string) => {
    if ((value === permissionMode && (effectivePermissionMode === undefined || value === effectivePermissionMode)) || showConfigLockedReason()) return;
    if (value === ANTIGRAVITY_FULL_ACCESS) {
      toastRef.current.warning(t('input.antigravityAutonomyWarning'), 5000);
    } else if (value === 'fullAgency' || value === 'bypassPermissions' || value === 'no-restrictions') {
      toastRef.current.warning(t('input.autonomyWarning'), 5000);
    }
    onPermissionModeChange?.(value as PermissionMode);
  }, [permissionMode, effectivePermissionMode, onPermissionModeChange, showConfigLockedReason, t]);

  // Cycle permission mode — runtime-aware:
  // Builtin: plan → auto → smartAuto → fullAgency → plan (derived from BUILTIN_PERMISSION_MODES)
  // External: cycle through runtimePermissionModes (CC, Codex, or Antigravity specific modes)
  const cyclePermissionMode = useCallback(() => {
    const modeOrder: string[] = runtimePermissionModes?.length
      ? runtimePermissionModes.filter(m => !m.hidden).map(m => m.value)
      : BUILTIN_PERMISSION_MODES.filter(m => !m.hidden).map(m => m.value);
    const currentIndex = modeOrder.indexOf(permissionMode);
    // If current mode not in list (e.g., mode from a different runtime), start from first
    const nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % modeOrder.length;
    selectPermissionMode(modeOrder[nextIndex]);
  }, [permissionMode, runtimePermissionModes, selectPermissionMode]);

  // Send message - defined before handleKeyDown to avoid circular dependency
  // Note: isLoading guard removed to allow queuing messages while AI is responding
  const bypassRepetitionRef = useRef(false);
  const handleSend = useCallback(async () => {
    // IME composition can lag behind React's KeyboardEvent flags on macOS
    // WebView. Do not let button-click or stale-keydown paths submit while
    // the textarea is still in an active composition.
    if (isComposingRef.current) return;

    const text = inputValue.trim();
    const wireText = serializeInputWithSessionMentions(text, sessionMentionBindingsRef.current);
    if (!wireText && images.length === 0) return;
    if (images.length > 0 && runtimeSupportsImageInput === false) {
      toastRef.current.warning(t('input.runtimeImageUnsupported'));
      return;
    }
    if (onSlashAction && images.length === 0 && wireText.startsWith('/')) {
      const actionName = resolveClientActionName(wireText, enabledClientActionCommands);
      if (actionName) {
        if (showConfigLockedReason()) return;
        inputValueRef.current = '';
        setInputValue('');
        sessionMentionBindingsRef.current = [];
        setSessionMentionBindings([]);
        if (draftKeyRef.current) {
          deleteComposerDraft(draftKeyRef.current);
        }
        setShowSlashMenu(false);
        setSlashPosition(null);
        onSlashAction(actionName);
        return;
      }
    }

    // Prevent double-fire (rapid Enter + click, or concurrent async sends).
    // Must run BEFORE consuming `bypassRepetitionRef` so a confirm-during-
    // in-flight-send doesn't silently swallow the bypass and force the user
    // to re-confirm on retry.
    if (sendingRef.current) return;

    // Bug #123: gate dramatic IME-style content duplication behind a
    // ConfirmDialog. The textarea-side mitigation (skip resize during
    // composition) reduces the trigger but can't deterministically prevent
    // the WebKit/IME bug, so the input layer also catches the symptom
    // before a 77K-char message goes out.
    if (!bypassRepetitionRef.current) {
      const repeatCount = detectExcessiveRepetition(wireText);
      if (repeatCount > 0) {
        setRepetitionWarning({ text: wireText, images: [...images], count: repeatCount });
        return;
      }
    }
    bypassRepetitionRef.current = false;

    sendingRef.current = true;

    // The user may switch to a text-only model after attaching an image.
    // Sidecar owns conversion; this surface only reports when the effective
    // image-understanding fallback is unavailable.
    if (
      images.length > 0 &&
      !isExternalRuntime &&
      !modelSupportsModality(provider, currentModelId, 'image')
    ) {
      notifyUnsupportedImageFallback();
    }

    try {
      // Chat transfers the draft with its immediate local projection. Other
      // callers can keep using the final receipt (e.g. Launcher persistence).
      // Clear at most once: a later receipt must not erase even an identical
      // next draft or its newly attached context/images.
      let submitted = false;
      const clearSubmittedDraft = () => {
        if (submitted) return;
        submitted = true;
        if (inputValueRef.current === inputValue) {
          inputValueRef.current = '';
          setInputValue('');
          sessionMentionBindingsRef.current = [];
          setSessionMentionBindings([]);
          setAgentMentions([]);
          setPrimaryContext(undefined);
          setRequiredSystemSkill(undefined);
          if (draftKeyRef.current) {
            deleteComposerDraft(draftKeyRef.current);
          }
          setKnownReferenceKinds({});
        }
        const submittedImages = new Set(images.map(image => image.id));
        setImages(current => current.filter(image => !submittedImages.has(image.id)));
      };
      const mentions = activeAgentSnapshots(wireText, agentMentions);
      const context = mentions.length || primaryContext || requiredSystemSkill
        ? { agentMentions: mentions, primaryContext, requiredSystemSkill }
        : undefined;
      const result = onSend(wireText, images.length > 0 ? images : undefined, undefined, context, clearSubmittedDraft);
      // If onSend returns a promise, await it; if sync, use directly
      const accepted = result instanceof Promise ? await result : result;
      // Only clear input if not explicitly rejected (false)
      if (accepted !== false) {
        clearSubmittedDraft();
      }
    } finally {
      sendingRef.current = false;
    }
  }, [onSend, images, inputValue, agentMentions, primaryContext, requiredSystemSkill, provider, currentModelId, isExternalRuntime, setImages, onSlashAction, enabledClientActionCommands, showConfigLockedReason, notifyUnsupportedImageFallback, runtimeSupportsImageInput, t]);

  // Handle keyboard navigation in file search and slash menu
  // Handler for selecting a slash command — shared by the click path
  // (`onSelect`) and the keyboard path (Enter/Tab in `handleKeyDown`). Defined
  // above `handleKeyDown` so the latter can reference it without a TDZ.
  //
// Client-action builtins (e.g. /goal) strip the typed `/fragment` and
// dispatch a renderer-side action via `onSlashAction` instead of inserting
// text — the action (opening the Goal panel) owns what happens next, and the
  // task content is entered into the input afterwards. Everything else inserts
  // `/name ` as before.
  const handleSlashSelect = useCallback((cmd: SlashCommand) => {
    if (slashPosition === null) return;
    if (onSlashAction && isClientActionCommand(cmd) && showConfigLockedReason()) {
      setShowSlashMenu(false);
      setSlashPosition(null);
      return;
    }
    const before = inputValue.slice(0, slashPosition);
    const after = inputValue.slice(textareaRef.current?.selectionStart || slashPosition + slashSearchQuery.length + 1);

    if (onSlashAction && isClientActionCommand(cmd)) {
      setInputValue(`${before}${after}`);
      setShowSlashMenu(false);
      setSlashPosition(null);
      onSlashAction(resolveClientActionName(cmd.name, enabledClientActionCommands) ?? cmd.name);
      return;
    }

    handleSkillSelect(cmd);
    setInputValue(`${before}/${cmd.invocationName ?? cmd.name} ${after}`);
    setShowSlashMenu(false);
    setSlashPosition(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- textareaRef is a stable ref
  }, [slashPosition, inputValue, slashSearchQuery, handleSkillSelect, onSlashAction, enabledClientActionCommands, showConfigLockedReason]);

  const handleKeyDown = useCallback(async (event: React.KeyboardEvent<HTMLElement>) => {
    // Candidate confirmation/navigation belongs to IME before slash/@ menus,
    // permission shortcuts, or message sending can interpret the same key.
    if (isComposingRef.current || isImeComposingEvent(event)) return;
    // Keep permission cycling within the textarea, outside its open pickers.
    if (event.key === 'Tab' && event.shiftKey) {
      if (active && onPermissionModeChange && event.currentTarget === textareaRef.current
        && !showSlashMenu && !showFileSearch && !configControlsLocked) {
        event.preventDefault();
        event.stopPropagation();
        cyclePermissionMode();
      }
      return;
    }

    // Cmd+Z (Mac) or Ctrl+Z (Windows) to undo file reference insertion
    if ((event.metaKey || event.ctrlKey) && event.key === 'z' && !event.shiftKey) {
      const action = undoStack.peek();
      if (action?.type === 'file-reference') {
        event.preventDefault();

        // Pop all actions in the same batch (multi-file drop)
        const batchActions = undoStack.popBatch();
        if (batchActions.length === 0) return;

        // Remove all @references from input
        let newInputValue = inputValue;
        for (const a of batchActions) {
          if (newInputValue.includes(a.insertedText)) {
            newInputValue = newInputValue.replace(a.insertedText, '');
          }
        }
        setInputValue(newInputValue);

        // Delete all copied files (PRD 0.2.7: Rust cmd_workspace_delete).
        if (fileService.isAvailable) {
          let successCount = 0;
          let failCount = 0;

          for (const a of batchActions) {
            try {
              // permanent: scratch cleanup of a file WE just copied in — the
              // user never saw it as workspace content; routing it through
              // the OS trash (the new default) would just pollute the trash.
              await fileService.deleteFile({
                path: a.copiedFilePath,
                permanent: true,
              });
              successCount++;
            } catch {
              failCount++;
            }
          }

          // Show appropriate message
          if (failCount === 0) {
            toastRef.current.success(t('input.undoFilesAdded', { count: successCount }));
          } else if (successCount > 0) {
            toastRef.current.warning(t('input.undoFilesPartial', { successCount, failCount }));
          } else {
            toastRef.current.warning(t('input.undoReferenceOnly'));
          }
        }
        return;
      }
      // If no file reference in undo stack, let browser handle default undo
    }

    // Slash menu navigation (filteredSlashCommands computed via useMemo at component level)
    if (showSlashMenu && filteredSlashCommands.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setSelectedSlashIndex((i) => Math.min(i + 1, filteredSlashCommands.length - 1));
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setSelectedSlashIndex((i) => Math.max(i - 1, 0));
        return;
      }
      // Tab or Enter to select
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        // `stopPropagation` — when the slash menu consumes Tab for
        // autocomplete, prevent the event from reaching window-level
        // handlers (e.g. the Launcher `BrandSection`'s mode toggle).
        // Without this, Tab would both autocomplete AND toggle the
        // segment, a double-effect. React's `stopPropagation` also
        // stops the underlying native bubble, so the window listener
        // truly won't fire.
        event.stopPropagation();
        const selected = filteredSlashCommands[selectedSlashIndex];
        if (selected) {
          // Single dispatch point shared with the click path — also handles
          // client-action commands (e.g. /goal) vs plain text insertion.
          handleSlashSelect(selected);
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setShowSlashMenu(false);
        setSlashPosition(null);
        return;
      }
    }

    if (mentionPopoverOpen) {
      if (event.key === 'Escape') {
        event.preventDefault(); setShowFileSearch(false); setAtPosition(null); textareaRef.current?.focus(); return;
      }
      const canSwitchPane = !mentionPicker.isSearching && mentionPicker.teamGroups.length > 0;
      if (canSwitchPane && event.key === 'ArrowLeft' && mentionPicker.activePane === 'agents') {
        event.preventDefault(); mentionPicker.switchPane('teams'); return;
      }
      if (canSwitchPane && event.key === 'ArrowRight' && mentionPicker.activePane === 'teams') {
        event.preventDefault(); mentionPicker.switchPane('agents'); return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (mentionPicker.activePane === 'teams' && mentionPicker.teamGroups.length > 0) {
          event.preventDefault(); mentionPicker.move(event.key === 'ArrowDown' ? 1 : -1); return;
        }
        if (mentionPicker.allOptions.length > 0) {
          event.preventDefault(); mentionPicker.move(event.key === 'ArrowDown' ? 1 : -1); return;
        }
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        if (mentionPicker.allOptions.length > 0) {
          event.preventDefault(); event.stopPropagation();
          const option = mentionPicker.allOptions.find(item => item.key === mentionPicker.selectedKey) ?? mentionPicker.allOptions[0];
          if (option) chooseMention(option);
          return;
        }
        if (mentionPicker.activePane === 'teams') {
          event.preventDefault();
          return;
        }
      }
    }

    if (
      event.key === 'Escape' &&
      !mentionPopoverOpen &&
      !showSlashMenu &&
      !isComposingRef.current &&
      quotedMessageRef.current &&
      onClearQuotedMessageRef.current
    ) {
      event.preventDefault();
      onClearQuotedMessageRef.current();
      return;
    }

    // Atomic backspace removal for `@AgentName` mentions so deleting never leaves
    // stray half-IDs or broken partial mentions.
    if (
      event.key === 'Backspace' &&
      !mentionPopoverOpen &&
      !showSlashMenu &&
      !isComposingRef.current
    ) {
      const ta = textareaRef.current;
      if (ta && ta.selectionStart === ta.selectionEnd && ta.selectionStart > 0) {
        const currentMentions = parseInputSessionMentions(
          inputValueRef.current,
          sessionMentionBindingsRef.current,
          resolveSessionMentionMeta,
        );
        const targetMention = findAtomicSessionMentionBeforeCaret(ta.selectionStart, currentMentions);
        if (targetMention) {
          event.preventDefault();
          const next = `${inputValueRef.current.slice(0, targetMention.start)}${inputValueRef.current.slice(targetMention.end)}`;
          setInputValue(next);
          requestAnimationFrame(() => {
            ta.focus();
            ta.setSelectionRange(targetMention.start, targetMention.start);
          });
          return;
        }
      }
    }

    // Chat-mode keyboard contract is now user-configurable via the
    // chatSendShortcut preference (resolveEnterKeyAction, shared with AI 小助理 /
    // 问题反馈). 'enter' → bare Enter sends; 'modEnter' → ⌘/Ctrl+Enter sends.
    if (event.key === 'Enter') {
      if (resolveEnterKeyAction(event, sendShortcutRef.current) === 'send') {
        event.preventDefault();
        if ((inputValue.trim() || images.length > 0) && canSendMessageRef.current) {
          handleSend();
        }
      }
      // 'newline' → fall through, the browser inserts the newline.
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- textareaRef is stable
  }, [active, configControlsLocked, onPermissionModeChange, cyclePermissionMode, undoStack, fileService, showSlashMenu, filteredSlashCommands, slashSearchQuery, selectedSlashIndex, slashPosition, showFileSearch, mentionPopoverOpen, mentionPicker, chooseMention, inputValue, atPosition, fileSearchQuery, images.length, handleSend, handleSkillSelect, handleSlashSelect]);

  // When external callers prefill or users paste raw `@Session-id:<id>` tokens
  // (e.g. "Continue in new conversation" or SessionMenuButton copy), resolve
  // Agent metadata asynchronously and hydrate them into readable `@AgentName` tokens.
  useEffect(() => {
    if (!inputValue.includes('@Session-id:') || isComposingRef.current) return;
    const rawSpans = findSessionMentions(inputValue);
    if (rawSpans.length === 0) return;

    let cancelled = false;
    const applyHydration = () => {
      if (cancelled || isComposingRef.current) return;
      const currentText = inputValueRef.current;
      const caret = textareaRef.current?.selectionStart;
      const hydrated = hydrateRawSessionMentions(
        currentText,
        sessionMentionBindingsRef.current,
        getCachedSessionMentionMeta,
        caret,
      );
      if (!hydrated.changed) return;
      sessionMentionBindingsRef.current = hydrated.bindings;
      setSessionMentionBindings(hydrated.bindings);
      setInputValue(hydrated.text);
      if (
        typeof hydrated.nextCaret === 'number' &&
        document.activeElement === textareaRef.current
      ) {
        const nextPos = hydrated.nextCaret;
        requestAnimationFrame(() => {
          textareaRef.current?.setSelectionRange(nextPos, nextPos);
        });
      }
    };

    void Promise.all(
      rawSpans.map((span) => ensureSessionMentionMetaLoaded(span.sessionId, mentionTeamHints)),
    ).then(applyHydration);

    return () => {
      cancelled = true;
    };
  }, [inputValue, mentionTeamHints, sessionMentionMetaVersion, textareaRef]);

  const fileMentions = useMemo(
    () => parseInputFileMentions(inputValue, knownReferenceKinds),
    [inputValue, knownReferenceKinds],
  );
  const inputSessionMentions = useMemo(
    () => {
      void sessionMentionMetaVersion;
      return parseInputSessionMentions(
        inputValue,
        sessionMentionBindings,
        resolveSessionMentionMeta,
      );
    },
    [inputValue, sessionMentionBindings, sessionMentionMetaVersion],
  );
  const mentionSegments = useMemo(
    () => mergeInputMentionSegments(inputValue, fileMentions, inputSessionMentions),
    [inputValue, fileMentions, inputSessionMentions],
  );
  const showInlineFileHighlight = (fileMentions.length > 0 || inputSessionMentions.length > 0) && !isComposing;

  const handleRemoveFileMention = useCallback((mention: ParsedFileMention) => {
    const { nextValue, nextCaret } = removeFileMentionSpan(inputValueRef.current, mention);
    setInputValue(nextValue);
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(nextCaret, nextCaret);
    });
  }, [textareaRef]);

  const handleRemoveAgentMention = useCallback((mention: ParsedInputSessionMention) => {
    const { nextValue, nextCaret } = removeFileMentionSpan(inputValueRef.current, mention);
    setInputValue(nextValue);
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(nextCaret, nextCaret);
    });
  }, [textareaRef]);

  const handleTextareaScroll = useCallback((e: React.UIEvent<HTMLTextAreaElement>) => {
    if (!backdropRef.current) return;
    backdropRef.current.scrollTop = e.currentTarget.scrollTop;
    backdropRef.current.scrollLeft = e.currentTarget.scrollLeft;
  }, []);

  const visibleGoal = !isLauncherMode ? sessionGoal : null;
  const goalDraftFromCronConfig = cronModeEnabled
    && !cronTask
    && cronConfig?.taskKind === 'goal';
  const showDraftGoalBar = (goalDraftActive || goalDraftFromCronConfig) && !visibleGoal;
  const showDraftCronBar = cronModeEnabled
    && !cronTask
    && cronConfig?.taskKind === 'cron'
    && !visibleGoal
    && !showDraftGoalBar;
  const activeCronTask = !isLauncherMode && cronTask?.status === 'running' && cronTask.runMode !== 'new_session'
    ? cronTask
    : null;
  const visibleStoppedCronTask = !isLauncherMode
    ? stoppedCronTask
    : null;
  const hasStatusBar = showDraftGoalBar || showDraftCronBar || !!visibleGoal || !!activeCronTask || !!visibleStoppedCronTask;

  return (
    <>
    <div ref={overlayRootRef} className={isLauncherMode
      ? 'relative flex w-full justify-center'
      : 'pointer-events-none absolute inset-x-0 bottom-0 z-20 flex flex-col items-center px-4 pb-4'
    }>
      {/* Gradient fade overlay (chat mode only) */}
      {!isLauncherMode && (
        <div
          className="pointer-events-none absolute inset-x-0 bottom-0 h-32"
          style={{
            // #333: same-color 0-alpha endpoint, never the `transparent` keyword (see index.css --*-a0)
            background: 'linear-gradient(to bottom, var(--paper-elevated-a0), var(--paper-elevated) 60%)'
          }}
        />
      )}

      {/* Floating panel row above the input — hosts AgentStatusPanel (Todo
          badge) on the left and QueuedMessagesPanel on the right. They used
          to render independently with overlapping z-20 / similar Y, which
          let the queue paint over the Todo badge. Now they're siblings in
          one flex row: the Todo card carries `[&:not(:only-child)]:mr-auto`
          so it self-pushes left when queue is present, and stays right
          (justify-end) when alone. `items-end` bottom-aligns the two cards
          (a single-row Todo bar sits slightly higher than the queue card —
          natural heights kept so an expanded AgentStatusPanel doesn't
          stretch the queue card into a mostly-empty tall panel). `empty:hidden`
          collapses the row + mb-2 gap when both children render null (no
          agent activity + no queue).
          The row sits OUTSIDE the input container (sibling, not child) so
          its `pointer-events-none` lets empty space fall all the way through
          to chatContentRef where the message list lives — otherwise the
          ancestor `pointer-events-auto` input container would catch the
          click and block message selection (Codex review). Cards themselves
          override with `pointer-events-auto`. */}
      {!isLauncherMode && (
        <div className="pointer-events-none mb-2 flex w-full max-w-3xl items-end justify-end gap-2 empty:hidden">
          {agentStatusSlot}
          {queuedMessages.length > 0 && (
            <QueuedMessagesPanel
              messages={queuedMessages}
              stopsCurrentTurn={runtime === 'antigravity'}
              onCancel={(queueId) => onCancelQueued?.(queueId)}
              onForceExecute={(queueId) => onForceExecuteQueued?.(queueId)}
            />
          )}
        </div>
      )}

      {/* Input container */}
      <div className={isLauncherMode
        ? 'relative w-full'
        : 'pointer-events-auto relative w-full max-w-3xl'
      }>
        {/* Cron task status bar — shown when cron mode is enabled but the task
         *  hasn't started yet. PRD 0.2.7 D1: launcher SHOULD show this so the
         *  user sees their staged cron config; the actual cron creation happens
         *  after handoff to chat. Running current-session cron also stays here
         *  as a non-blocking bar so the composer remains usable. */}
        {showDraftCronBar && cronConfig && (
          <CronTaskStatusBar
            mode="draft"
            intervalMinutes={cronConfig.intervalMinutes}
            schedule={cronConfig.schedule}
            onSettings={() => onCronSettings?.()}
            onCancel={() => onCronCancel?.()}
          />
        )}
        {showDraftGoalBar && (
          <GoalStatusBar
            mode="draft"
            onSettings={() => goalDraftActive ? onGoalDraftSettings?.() : onCronSettings?.()}
            onCancel={() => goalDraftActive ? onGoalDraftCancel?.() : onCronCancel?.()}
          />
        )}
        {visibleGoal && (
          <GoalStatusBar
            goal={visibleGoal}
            isExecuting={goalIsExecuting}
            executionNumber={goalExecutionNumber}
            onEdit={onGoalEdit}
            onResume={onGoalResume}
            onCancel={onGoalCancel}
            onDismiss={onGoalDismiss}
          />
        )}
        {activeCronTask && (
          <CronTaskStatusBar
            mode={cronIsExecuting ? 'executing' : 'running'}
            intervalMinutes={activeCronTask.intervalMinutes}
            schedule={activeCronTask.schedule}
            executionCount={activeCronTask.executionCount}
            maxExecutions={activeCronTask.endConditions?.maxExecutions}
            nextExecutionAt={activeCronTask.nextExecutionAt}
            executionNumber={cronExecutionNumber}
            onStop={() => onCronStop?.()}
          />
        )}
        {visibleStoppedCronTask && (
          <CronTaskStatusBar
            mode="stopped"
            intervalMinutes={visibleStoppedCronTask.intervalMinutes}
            schedule={visibleStoppedCronTask.schedule}
            executionCount={visibleStoppedCronTask.executionCount}
            maxExecutions={visibleStoppedCronTask.endConditions?.maxExecutions}
            onDismissStopped={() => onCronDismissStopped?.()}
          />
        )}

        <div className={`relative border border-[var(--line)] bg-[var(--paper-elevated)] shadow-md ${
          hasStatusBar
            ? 'rounded-b-2xl rounded-t-none border-t-0'  // StatusBar visible: no top rounded, no top border
            : 'rounded-2xl'  // Normal: fully rounded
        }`}>
          {/* Context header (Launcher: project + runtime). Outside the
              click-to-focus area so clicking its labels never steals focus
              from the picker that opens. */}
          {contextHeader}

          {/* Clickable area for focus - covers input area but not toolbar */}
          <div
            className="cursor-text"
            onClick={(e) => {
              // Only focus if not clicking on a button or interactive element
              const target = e.target as HTMLElement;
              if (!target.closest('button') && !target.closest('input') && target.tagName !== 'TEXTAREA') {
                textareaRef.current?.focus();
              }
            }}
          >
          {/* Quoted message preview bar */}
          {quotedMessage && (() => {
            const authorLabel =
              quotedMessage.author
              || (quotedMessage.role === 'assistant'
                ? t('input.quote.assistant')
                : t('input.quote.self'));
            const previewText = quotedMessage.hasImage
              ? quotedMessage.preview
                ? `${t('input.quote.imagePlaceholder')} ${quotedMessage.preview}`
                : t('input.quote.imagePlaceholder')
              : quotedMessage.preview;
            return (
              <div
                data-testid="composer-quote-bar"
                className="mx-3 mt-2.5 flex items-center gap-2 rounded-lg border border-[var(--line)]/70 bg-[var(--paper-inset)]/60 px-2.5 py-1.5"
              >
                <span className="h-4 w-0.5 shrink-0 rounded-full bg-[var(--accent)]" aria-hidden="true" />
                <div className="flex min-w-0 flex-1 items-center gap-1.5 text-xs">
                  <QuoteIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" aria-hidden="true" />
                  <span className="shrink-0 font-medium text-[var(--ink-muted)]">
                    {t('input.quote.prefix')} · {authorLabel}
                  </span>
                  {previewText && (
                    <span className="min-w-0 flex-1 truncate text-[var(--ink-secondary)]">
                      {previewText}
                    </span>
                  )}
                </div>
                {onClearQuotedMessage && (
                  <button
                    type="button"
                    data-testid="composer-quote-clear"
                    aria-label={t('input.quote.clear')}
                    title={t('input.quote.clear')}
                    onClick={onClearQuotedMessage}
                    className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                  >
                    <CloseIcon className="h-3 w-3" />
                  </button>
                )}
              </div>
            );
          })()}

          {/* Image attachments preview */}
          {images.length > 0 && (
            <div className="flex gap-2 px-4 pt-3 pb-1 overflow-x-auto">
              {images.map((img) => (
                <div key={img.id} className="relative group flex-shrink-0">
                  <button
                    type="button"
                    aria-label={imageAttachmentName(img)}
                    title={imageAttachmentName(img)}
                    onClick={() => openPreview(img.preview, imageAttachmentName(img))}
                    className="block h-16 w-16 cursor-pointer overflow-hidden rounded-lg border border-[var(--line)] transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] focus-visible:ring-offset-2"
                  >
                    <img
                      src={img.preview}
                      alt="attachment"
                      className="h-full w-full object-cover"
                    />
                  </button>
                  <button
                    type="button"
                    onClick={() => removeImage(img.id)}
                    className="absolute -top-1.5 -right-1.5 h-5 w-5 rounded-full bg-[var(--error)] text-[var(--on-error)] flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                    title={t('input.deleteImage')}
                  >
                    <CloseIcon className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Agent, file, and folder reference chips */}
          <FileMentionChips
            mentions={fileMentions}
            onRemove={handleRemoveFileMention}
            agentMentions={inputSessionMentions}
            onRemoveAgent={handleRemoveAgentMention}
          />

          {/* Textarea area */}
          <div ref={textareaWrapperRef} className="relative px-4 pb-1 pt-3.5">
            <div className="relative">
              {showInlineFileHighlight && (
                <div
                  ref={backdropRef}
                  aria-hidden="true"
                  data-testid="chat-input-mention-backdrop"
                  className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words text-base leading-relaxed text-[var(--ink)]"
                >
                  {mentionSegments.map((segment, index) => {
                    if (segment.type === 'text') {
                      return <span key={`t-${index}`}>{segment.text}</span>;
                    }
                    if (segment.type === 'agent') {
                      return (
                        <mark
                          key={`a-${segment.mention.start}-${segment.mention.end}`}
                          data-mention-kind="agent"
                          data-session-mention={segment.mention.sessionId}
                          className="rounded bg-[var(--accent)]/12 font-normal text-[var(--accent)] ring-1 ring-[var(--accent)]/20"
                        >
                          {segment.mention.raw}
                        </mark>
                      );
                    }
                    const isFolder = segment.mention.kind === 'folder';
                    return (
                      <mark
                        key={`m-${segment.mention.start}-${segment.mention.end}`}
                        data-mention-kind={segment.mention.kind}
                        className={`rounded font-normal ${
                          isFolder
                            ? 'bg-amber-500/15 text-amber-700 ring-1 ring-amber-500/25 dark:text-amber-300'
                            : 'bg-[var(--accent)]/12 text-[var(--accent)] ring-1 ring-[var(--accent)]/20'
                        }`}
                      >
                        {segment.mention.raw}
                      </mark>
                    );
                  })}
                  {inputValue.endsWith('\n') ? '\u200b' : null}
                </div>
              )}
              <textarea
                ref={textareaRef}
                value={inputValue}
                // Bug #123: lock the textarea while the repetition-warning
                // dialog is open. Without this, an IME composition during the
                // dialog window could mutate inputValue between detection and
                // the user's confirm click — the dialog would describe content
                // that no longer matches what handleSend reads.
                readOnly={!!repetitionWarning}
                onChange={handleInputChange}
                onKeyDown={handleKeyDown}
                onPaste={handlePaste}
                onScroll={handleTextareaScroll}
                onCompositionStart={handleCompositionStart}
                onCompositionEnd={handleCompositionEnd}
                placeholder={t('input.placeholder')}
                rows={effectiveMinLines}
                className={`relative block w-full resize-none bg-transparent text-base leading-relaxed outline-none placeholder:text-[var(--ink-muted)] ${
                  showInlineFileHighlight
                    ? 'text-transparent caret-[var(--ink)] selection:bg-[var(--accent)]/25'
                    : 'text-[var(--ink)]'
                }`}
                style={{
                  minHeight: `${LINE_HEIGHT * effectiveMinLines}px`,
                  maxHeight: `${LINE_HEIGHT * MAX_LINES}px`,
                  overflowY: 'auto',
                  // The auto-resize effect imperatively writes `style.height`
                  // each keystroke; this transition smooths the visible
                  // growth/shrink. List both `height` and `min-height` so
                  // shrink animates symmetrically to grow (WebKit textareas
                  // can drop the transition on shrink when only `height` is
                  // listed).
                  transitionProperty: 'height, min-height',
                  transitionDuration: '220ms',
                  transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)',
                  willChange: 'height',
                }}
              />
            </div>

            <Popover open={mentionPopoverOpen} onClose={() => { setShowFileSearch(false); setAtPosition(null); }} anchorRef={textareaWrapperRef}
              placement="top-start" offset={8} closeOnEscape={false}
              maxHeight="min(22rem, 65vh)" viewportPadding={{ top: 52, bottom: 8, left: 8, right: 8 }}
              unstyled>
              <MentionPicker localWorkspaceIcons={localWorkspaceIcons} picker={mentionPicker} query={fileSearchQuery} onChoose={chooseMention} onKeyDown={handleKeyDown} />
            </Popover>

            {/* /slash command popup. Same ownership pattern — textarea owns
                the keyboard (↑↓/Enter/Tab/Esc); the primitive just positions
                the content above the input.
                PRD 0.2.7: previously `!isLauncherMode && showSlashMenu` so the
                launcher could never open the menu. Now we rely on `showSlashMenu`
                — the typing handler controls when it opens, and it opens in
                both launcher and chat modes (workspace_files Rust commands
                power both). */}
            <Popover
              maxHeight="min(32rem, 65vh)"
              viewportPadding={{ top: 52, bottom: 8, left: 8, right: 8 }}
              className="overflow-y-auto"
              open={showSlashMenu}
              onClose={() => setShowSlashMenu(false)}
              anchorRef={textareaWrapperRef}
              placement="top-start"
              offset={8}
              closeOnEscape={false}
              style={{ boxShadow: 'var(--shadow-md)' }}
            >
              <SlashCommandMenu
                commands={filteredSlashCommands}
                sdkSourceLabel={runtime === 'antigravity' ? 'Antigravity CLI' : undefined}
                selectedIndex={selectedSlashIndex}
                isEmpty={slashSearchQuery.length > 0 && filteredSlashCommands.length === 0}
                onSelect={handleSlashSelect}
              />
            </Popover>
          </div>
          </div>

          {/* Toolbar row — container query: hides text labels when narrow.
              In thought mode (PRD §4.2) the left-side action strip collapses so
              the input reads as a pure note-taking box; the right-side send
              button remains so users can commit the thought with a click. */}
          <div className="toolbar-menus flex items-center px-3 pb-2.5 pt-1.5 flex-nowrap min-w-0" style={{ containerType: 'inline-size' }}>
            {/* Left side - action buttons (hidden in thought mode). Uses
                `ml-auto` on the right group instead of `justify-between` so
                the send button stays right-aligned even when the left strip
                is removed from the flex flow. */}
            <div className="flex items-center gap-1 min-w-0 flex-nowrap">
              {/* Optional prefix (e.g., workspace selector in launcher mode) */}
              {toolbarPrefix}

              {/* Plus menu */}
              <button
                ref={plusBtnRef}
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  // Close other menus first
                  setShowModeMenu(false);
                  setShowModelMenu(false);
                  setShowToolMenu(false);
                  setShowPlusMenu(!showPlusMenu);
                }}
                className={`inline-flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[8px] transition-colors ${
                  showPlusMenu
                    ? 'bg-[var(--hover-bg)] text-[var(--ink)]'
                    : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
                }`}
                title={t('input.addContext')}
              >
                <PlusIcon className="h-4 w-4" />
              </button>
              <Popover
                open={showPlusMenu}
                onClose={() => setShowPlusMenu(false)}
                anchorRef={plusBtnRef}
                placement="top-start"
                className="composer-toolbar-menu-enter w-48 py-1"
              >
                {/* Order: 创建项目 · 上传文件 · 选文件夹 · 使用技能 · 定时任务.
                  * 创建项目 only belongs to the Launcher, where no project is bound yet; a Chat
                  * composer already sits inside its project, so offering a new one there is noise. */}
                {isLauncherMode && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setShowPlusMenu(false);
                      window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_NEW_PROJECT));
                    }}
                    className="flex w-full items-center gap-2 px-3 py-2 text-sm text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                    data-composer-create-project
                  >
                    <FolderPlusIcon className="h-4 w-4" />
                    {t('input.createProject')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleUploadButtonClick();
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-sm text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                >
                  <AttachIcon className="h-4 w-4" />
                  {t('input.uploadFile')}
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleFolderButtonClick();
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-sm text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                  data-composer-reference-folder
                >
                  <FolderIcon className="h-4 w-4" />
                  {t('input.referenceFolder')}
                </button>
                <button
                  type="button"
                  // Moves focus to the textarea; preventDefault on mousedown keeps the tap from
                  // stealing focus first (macOS WebKit drops the click otherwise).
                  onMouseDown={retainFocusOnMouseDown}
                  onClick={(e) => {
                    e.stopPropagation();
                    // Insert / at cursor position and trigger slash menu
                    const textarea = textareaRef.current;
                    if (textarea) {
                      const cursorPos = textarea.selectionStart;
                      const before = inputValue.slice(0, cursorPos);
                      const after = inputValue.slice(cursorPos);
                      setInputValue(`${before}/${after}`);
                      setShowSlashMenu(true);
                      setSlashPosition(cursorPos);
                      setSlashSearchQuery('');
                      setSelectedSlashIndex(0);
                      textarea.focus();
                    }
                    setShowPlusMenu(false);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-sm text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                >
                  <SlashCommandIcon className="h-4 w-4" />
                  {t('input.useSkill')}
                </button>
                {onCronButtonClick && (
                  <button
                    type="button"
                    aria-disabled={configControlsLocked}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (showConfigLockedReason()) return;
                      setShowPlusMenu(false);
                      onCronButtonClick();
                    }}
                    className={`flex w-full items-center gap-2 px-3 py-2 text-sm transition-colors ${
                      cronModeEnabled && !configControlsLocked
                        ? 'bg-[var(--heartbeat-bg)] text-[var(--heartbeat)] hover:bg-[var(--heartbeat)]/20'
                        : configControlsLocked
                          ? 'cursor-not-allowed text-[var(--ink-muted)] opacity-50 hover:bg-transparent'
                          : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
                    }`}
                    title={configControlLockTitle ?? (cronModeEnabled ? t('input.cronEnabled') : t('input.cron'))}
                  >
                    <TimerIcon className="h-4 w-4" />
                    {t('input.cron')}
                  </button>
                )}
              </Popover>

              {/* Hidden file input */}
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={handleFileChange}
              />

              {/* Mode Dropdown */}
              <button
                ref={modeBtnRef}
                type="button"
                aria-label={currentModeDisplay?.label ?? t('input.permissionModeTitle')}
                aria-disabled={configControlsLocked}
                onClick={(e) => {
                  e.stopPropagation();
                  if (showConfigLockedReason()) return;
                  setShowModeMenu(!modeMenuOpen);
                  setShowModelMenu(false);
                  setShowPlusMenu(false);
                  setShowToolMenu(false);
                }}
                className={`flex h-[30px] min-w-0 items-center gap-1.5 rounded-[8px] px-2 text-sm font-medium transition-colors ${
                  configControlsLocked
                    ? 'cursor-not-allowed text-[var(--ink-muted)] opacity-50 hover:bg-transparent hover:text-[var(--ink-muted)]'
                    : modeMenuOpen
                      ? 'bg-[var(--hover-bg)] text-[var(--ink)]'
                      : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
                }`}
                title={configControlLockTitle ?? t('input.permissionModeTitle')}
              >
                <PermissionModeIcon
                  value={currentModeDisplay?.value}
                  runtime={runtime}
                  fallback={currentModeDisplay?.icon}
                  className="h-3.5 w-3.5 shrink-0"
                />
                <span className="toolbar-label truncate" title={currentModeDisplay?.label}>{currentModeDisplay?.label}</span>
                {permissionChangePending && <span className="text-xs">{t('input.permissionModePending')}</span>}
                <ChevronUpIcon className="h-3 w-3 shrink-0" />
              </button>
              <Popover
                open={modeMenuOpen}
                onClose={() => setShowModeMenu(false)}
                anchorRef={modeBtnRef}
                placement="top-start"
                className="composer-toolbar-menu-enter w-72 py-1"
              >
                <PermissionModeMenuContent
                  items={displayPermissionModes.filter(m => !m.hidden)}
                  selectedValue={permissionMode}
                  runtime={runtime}
                  header={t('input.permissionModeHeader')}
                  headerAction={onOpenAgentSettings ? {
                    label: t('input.agentSettings'),
                    onClick: () => {
                      setShowModeMenu(false);
                      onOpenAgentSettings();
                    },
                  } : undefined}
                  onSelect={(value) => {
                    selectPermissionMode(value);
                    setShowModeMenu(false);
                  }}
                />
              </Popover>

              {/* Tool/MCP Dropdown */}
              <>
              <button
                ref={toolBtnRef}
                type="button"
                aria-disabled={configControlsLocked}
                onClick={(e) => {
                  e.stopPropagation();
                  if (showConfigLockedReason()) return;
                  setShowToolMenu(!toolMenuOpen);
                  setShowModeMenu(false);
                  setShowModelMenu(false);
                  setShowPlusMenu(false);
                }}
                className={`flex h-[30px] shrink-0 items-center gap-1.5 rounded-[8px] px-2 text-sm font-medium transition-colors ${
                  configControlsLocked
                    ? 'cursor-not-allowed text-[var(--ink-muted)] opacity-50 hover:bg-transparent hover:text-[var(--ink-muted)]'
                    : toolMenuOpen
                      ? 'bg-[var(--hover-bg)] text-[var(--ink)]'
                      : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
                }`}
                title={configControlLockTitle ?? t('input.toolsTitle')}
              >
                <PluginIcon className="h-3.5 w-3.5 shrink-0" />
                <span className="toolbar-label whitespace-nowrap">{t('input.toolsLabel')}</span>
                {enabledToolEntryCount > 0 && (
                  <span
                    data-tool-count-badge
                    className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-[var(--accent)]/15 px-1 text-xs font-semibold leading-none text-[var(--accent)]"
                  >
                    {enabledToolEntryCount}
                  </span>
                )}
              </button>
              <Popover
                open={toolMenuOpen}
                onClose={() => setShowToolMenu(false)}
                anchorRef={toolBtnRef}
                placement="top-start"
                // max-h + overflow-y-auto so a workspace with 13+ enabled
                // plugins (anthropics/claude-for-legal etc.) doesn't blow
                // past the viewport top. 50vh shows ~6 full rows AND
                // half-clips the next one — the partial row is the
                // affordance that tells the user "scroll for more".
                maxHeight="50vh" className="composer-toolbar-menu-enter w-64 overflow-y-auto py-1"
              >
                    <div className="px-3 py-2 text-xs font-medium text-[var(--ink-muted)] border-b border-[var(--line)]">
                      {t('input.toolsHeader')}
                    </div>
                    {visibleOfficialTools.length > 0 || externalMcpServers.length > 0 || antigravityNativeMcpServers.length > 0 || (usesProductMcp && mcpServers.some(s => globalMcpEnabled.includes(s.id))) ? (
                      <>
                      {visibleOfficialTools.map((tool) => {
                        const isEnabled = workspaceOfficialToolEnabled.includes(tool.id);
                        return (
                          <div
                            key={tool.id}
                            className="flex items-center justify-between px-3 py-2"
                          >
                            <div className="flex-1 min-w-0">
                              <div className="text-sm font-medium text-[var(--ink)] truncate">
                                {tool.name}
                              </div>
                              {tool.description && (
                                <div className="text-xs text-[var(--ink-muted)] truncate">
                                  {tool.description}
                                </div>
                              )}
                            </div>
                            <button
                              type="button"
                              title={t('input.settings')}
                              onClick={(e) => {
                                e.stopPropagation();
                                setShowToolMenu(false);
                                window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_SETTINGS, {
                                  detail: { section: 'mcp', officialToolId: tool.id },
                                }));
                              }}
                              className="ml-2 shrink-0 rounded p-0.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
                            >
                              <SlidersIcon className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onWorkspaceOfficialToolToggle?.(tool.id, !isEnabled);
                              }}
                              className={`relative ml-2 inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] ${isEnabled ? 'bg-[var(--accent)]' : 'bg-[var(--line-strong)]'
                                }`}
                            >
                              <span
                                className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-[var(--toggle-thumb)] shadow-sm ring-0 transition-transform ${isEnabled ? 'translate-x-4' : 'translate-x-0.5'
                                  }`}
                              />
                            </button>
                          </div>
                        );
                      })}
                      {!usesProductMcp && externalMcpServers.map((server) => (
                        <div
                          key={server.id}
                          className="px-3 py-2"
                        >
                          <div className="text-sm font-medium text-[var(--ink)] truncate">
                            {server.name}
                          </div>
                          {server.description && (
                            <div className="text-xs text-[var(--ink-muted)] truncate">
                              {server.description}
                            </div>
                          )}
                          {mcpEffectiveSnapshot && (() => {
                            const effective = mcpServerState(mcpEffectiveSnapshot, server.id);
                            if (!effective || !hasMcpStatusNotice(effective.state)) return null;
                            return (
                              <McpStatusNotice server={effective} stale={mcpEffectiveSnapshot.observationStale} busy={isLoading} onRetry={onMcpRetry} />
                            );
                          })()}
                        </div>
                      ))}
                      {antigravityNativeMcpServers.length > 0 && (
                        <div className="border-t border-[var(--line-subtle)] px-3 py-2">
                          <div className="text-xs font-medium text-[var(--ink-muted)]">{t('input.antigravityManagedTools')}</div>
                          {antigravityNativeMcpServers.map(server => (
                            <div key={server.id} className="truncate pt-1 text-sm text-[var(--ink)]">{server.name}</div>
                          ))}
                        </div>
                      )}
                      {mcpServers
                        .filter(s => usesProductMcp && globalMcpEnabled.includes(s.id))
                        .map((server) => {
                          const isEnabled = workspaceMcpEnabled.includes(server.id);
                          const effective = mcpServerState(mcpEffectiveSnapshot, server.id);
                          return (
                            <div
                              key={server.id}
                              className="flex items-center justify-between px-3 py-2"
                            >
                              <div className="flex-1 min-w-0">
                                <div className="text-sm font-medium text-[var(--ink)] truncate">
                                  {server.name}
                                </div>
                                {server.description && (
                                  <div className="text-xs text-[var(--ink-muted)] truncate">
                                    {server.description}
                                  </div>
                                )}
                                {isEnabled && effective && hasMcpStatusNotice(effective.state) && (
                                  <McpStatusNotice server={effective} stale={mcpEffectiveSnapshot?.observationStale} busy={isLoading} onRetry={onMcpRetry} />
                                )}
                              </div>
                              {hasUserEditableMcpSettings(server.id) && (
                                <button
                                  type="button"
                                  title={t('input.settings')}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setShowToolMenu(false);
                                    window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_SETTINGS, { detail: { section: 'mcp', mcpServerId: server.id } }));
                                  }}
                                  className="ml-2 shrink-0 rounded p-0.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
                                >
                                  <SlidersIcon className="h-3.5 w-3.5" />
                                </button>
                              )}
                              <button
                                type="button"
                                aria-label={server.name}
                                role="switch"
                                aria-checked={isEnabled}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onWorkspaceMcpToggle?.(server.id, !isEnabled);
                                }}
                                className={`relative ml-2 inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] ${isEnabled ? 'bg-[var(--accent)]' : 'bg-[var(--line-strong)]'
                                  }`}
                              >
                                <span
                                  className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-[var(--toggle-thumb)] shadow-sm ring-0 transition-transform ${isEnabled ? 'translate-x-4' : 'translate-x-0.5'
                                    }`}
                                />
                              </button>
                            </div>
                          );
                        })}
                      </>
                    ) : (
                      <div className="flex items-center justify-between gap-2 px-3 py-2.5 text-sm text-[var(--ink-muted)]">
                        <span>{t('input.toolsEmpty')}</span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setShowToolMenu(false);
                            // Dispatch custom event to open Settings with MCP section
                            window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_SETTINGS, { detail: { section: 'mcp' } }));
                          }}
                          className="shrink-0 text-[var(--accent)] hover:underline"
                        >
                          {t('input.managePlugins')}
                        </button>
                      </div>
                    )}

                    {!isExternalRuntime && (
                    <>
                    {/* PRD 0.2.17 — Claude Plugins section. Mirrors the MCP
                     *  block above (same toggle UI, same per-workspace
                     *  semantics). Only globally-visible plugins appear here
                     *  (AppConfig.enabledPlugins gate done server-side via
                     *  the globallyVisiblePlugins prop). Toggling calls
                     *  onWorkspacePluginToggle which writes to the Agent +
                     *  pushes a session override to the sidecar. */}
                    {/* Plugin section header always renders (even when zero
                     *  plugins installed) so the feature is discoverable —
                     *  the empty-state hint doubles as onboarding pointing
                     *  to Settings → Plugins. Matches the MCP empty-state
                     *  pattern above for visual symmetry. */}
                    <div className="px-3 py-2 mt-1 text-xs font-medium text-[var(--ink-muted)] border-t border-[var(--line)] border-b border-[var(--line)] bg-[var(--paper-inset)]/40">
                      {t('input.pluginsHeader')}
                    </div>
                    {globallyVisiblePlugins.length > 0 ? (
                      globallyVisiblePlugins.map((plugin) => {
                        const isEnabled = workspaceEnabledPlugins.includes(plugin.id);
                        return (
                          <div
                            key={plugin.id}
                            className="flex items-center justify-between px-3 py-2"
                          >
                            <div className="flex-1 min-w-0">
                              <div className="text-sm font-medium text-[var(--ink)] truncate">
                                {plugin.name}
                              </div>
                              {plugin.description && (
                                <div className="text-xs text-[var(--ink-muted)] truncate">
                                  {plugin.description}
                                </div>
                              )}
                              {plugin.mcpServerNames && plugin.mcpServerNames.length > 0 && (
                                <div
                                  className="mt-0.5 text-xs text-[var(--ink-muted)] truncate"
                                  title={t('input.pluginLoadsMcpTitle', { names: plugin.mcpServerNames.join(', ') })}
                                >
                                  🔌 {t('input.pluginLoadsMcp', { count: plugin.mcpServerNames.length, names: plugin.mcpServerNames.join(', ') })}
                                </div>
                              )}
                            </div>
                            <button
                              type="button"
                              title={t('input.managePlugins')}
                              onClick={(e) => {
                                e.stopPropagation();
                                setShowToolMenu(false);
                                window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_SETTINGS, { detail: { section: 'plugins' } }));
                              }}
                              className="ml-2 shrink-0 rounded p-0.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
                            >
                              <SlidersIcon className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onWorkspacePluginToggle?.(plugin.id, !isEnabled);
                              }}
                              className={`relative ml-2 inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] ${isEnabled ? 'bg-[var(--accent)]' : 'bg-[var(--line-strong)]'
                                }`}
                            >
                              <span
                                className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-[var(--toggle-thumb)] shadow-sm ring-0 transition-transform ${isEnabled ? 'translate-x-4' : 'translate-x-0.5'
                                  }`}
                              />
                            </button>
                          </div>
                        );
                      })
                    ) : (
                      <div className="flex items-center justify-between gap-2 px-3 py-2.5 text-sm text-[var(--ink-muted)]">
                        <span>{t('input.noPlugins')}</span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setShowToolMenu(false);
                            window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_SETTINGS, { detail: { section: 'plugins' } }));
                          }}
                          className="shrink-0 text-[var(--accent)] hover:underline"
                        >
                          {t('input.managePlugins')}
                        </button>
                      </div>
                    )}
                    </>
                    )}

                    {knowledgeBases.length > 0 && onSessionKnowledgeBaseToggle && (
                      <>
                        <div className="px-3 py-2 mt-1 text-xs font-medium text-[var(--ink-muted)] border-t border-[var(--line)] border-b border-[var(--line)] bg-[var(--paper-inset)]/40">
                          {t('input.knowledgeHeader')}
                        </div>
                        {knowledgeBases.map((kb) => {
                          const isEnabled = sessionKnowledgeBaseIds.includes(kb.id);
                          return (
                            <div
                              key={kb.id}
                              className="flex items-center justify-between px-3 py-2"
                            >
                              <div className="flex-1 min-w-0">
                                <div className="text-sm font-medium text-[var(--ink)] truncate">
                                  {kb.name}
                                </div>
                                {kb.description && (
                                  <div className="text-xs text-[var(--ink-muted)] truncate">
                                    {kb.description}
                                  </div>
                                )}
                              </div>
                              <button
                                type="button"
                                role="switch"
                                aria-checked={isEnabled}
                                aria-label={kb.name}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onSessionKnowledgeBaseToggle(kb.id, !isEnabled);
                                }}
                                className={`relative ml-2 inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] ${
                                  isEnabled ? 'bg-[var(--accent)]' : 'bg-[var(--line-strong)]'
                                }`}
                              >
                                <span
                                  className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-[var(--toggle-thumb)] shadow-sm ring-0 transition-transform ${
                                    isEnabled ? 'translate-x-4' : 'translate-x-0.5'
                                  }`}
                                />
                              </button>
                            </div>
                          );
                        })}
                      </>
                    )}
              </Popover>
              </>

              {toolbarSuffix}
            </div>

            {/* Right side - model selector + send/stop button */}
            <div className="ml-auto flex min-w-0 items-center gap-2" onKeyDown={event => {
              if (modelMenuOpen && event.key === 'Escape' && !isImeComposingEvent(event)) {
                event.stopPropagation();
                dismissModelMenuLayer();
              }
            }}>
              {/* 统一单环（外环=最紧订阅额度，中心点=上下文；自取数不打穿 memo） */}
              {contextIndicator ?? (
                isLauncherMode
                  ? (quotaProvider && (
                      <LauncherQuotaRingIndicator
                        quotaProvider={quotaProvider}
                        onSwitchModel={() => {
                          if (showConfigLockedReason()) return;
                          setShowModelMenu(true);
                          setShowModeMenu(false);
                          setShowPlusMenu(false);
                          setShowToolMenu(false);
                        }}
                      />
                    ))
                  : (
                      <ContextUsageIndicator
                        key={sessionId ?? 'none'}
                        quotaProvider={quotaProvider}
                        onCompact={onCompactContext}
                        onSwitchModel={() => {
                          if (showConfigLockedReason()) return;
                          setShowModelMenu(true);
                          setShowModeMenu(false);
                          setShowPlusMenu(false);
                          setShowToolMenu(false);
                        }}
                      />
                    )
              )}
              {/* Model Dropdown with Three-Column Provider/Model/Reasoning Picker */}
              <button
                ref={modelBtnRef}
                type="button"
                aria-disabled={configControlsLocked}
                aria-expanded={modelMenuOpen}
                onClick={(e) => {
                  e.stopPropagation();
                  if (showConfigLockedReason()) return;
                  setShowModelMenu(!modelMenuOpen);
                  setShowModeMenu(false);
                  setShowPlusMenu(false);
                  setShowToolMenu(false);
                }}
                className={`flex h-[30px] min-w-0 items-center gap-1.5 rounded-[8px] px-2 text-sm font-medium transition-colors ${
                  configControlsLocked
                    ? 'cursor-not-allowed text-[var(--ink-muted)] opacity-50 hover:bg-transparent hover:text-[var(--ink-muted)]'
                    : modelMenuOpen
                      ? 'bg-[var(--hover-bg)] text-[var(--ink)]'
                      : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
                }`}
                title={configControlLockTitle ?? t('input.switchModel')}
              >
                <ModelVendorIcon
                  modelId={
                    isAntigravityActive
                      ? (selectedModel ?? 'antigravity')
                      : (selectedModel
                        ?? currentModelId
                        ?? (runtime === 'claude-code'
                          ? 'claude'
                          : runtime === 'codex'
                            ? 'openai'
                            : `${provider?.vendor ?? ''} ${provider?.name ?? ''}`))
                  }
                  modelName={currentModelName}
                  className="h-[15px] w-[15px] shrink-0"
                />
                <span className="max-w-[180px] truncate">{currentModelName}</span>
                {effortChoices !== null && reasoningEffort !== REASONING_EFFORT_DEFAULT && (
                  <span className="shrink-0 text-xs font-medium text-[var(--accent)]">
                    {formatReasoningEffortLabel(reasoningEffort, t)}
                  </span>
                )}
                <ChevronUpIcon className="h-3 w-3 shrink-0" />
              </button>
              {(() => {
                if (!modelMenuOpen) return null;

                const rawAvailableProviders = availableProviderIdSet
                  ? (providers ?? []).filter(p => availableProviderIdSet.has(p.id))
                  : (providers ?? []).filter(p => isProviderAvailable(p, apiKeys, providerVerifyStatus));
                const availableProviders = filterVisibleProvidersForModelMenu(rawAvailableProviders);

                const selectUnifiedModel = (providerId: string, model: string) => {
                  if (onBuiltinModelSelect) onBuiltinModelSelect({ providerId, model });
                  else if (onProviderChange) onProviderChange(providerId, model);
                  else onModelChange?.(model);
                  setShowModelMenu(false);
                };

                const toEffortDescMap = (
                  supported: readonly { reasoningEffort: string; description?: string }[] | undefined,
                ): Record<string, string> => {
                  const map: Record<string, string> = {};
                  for (const item of supported ?? []) {
                    if (item.description) map[item.reasoningEffort] = item.description;
                  }
                  return map;
                };

                const isPureExternalCatalogOnly =
                  isExternalRuntime &&
                  runtimeModels !== undefined &&
                  availableProviders.length === 0 &&
                  !antigravityCatalog;

                let groups: ModelPickerGroup[] = [];
                let resolvedSelectedGroupId: string | undefined;
                let resolvedSelectedModelId: string | undefined;

                if (isPureExternalCatalogOnly) {
                  const normalizedCliModels =
                    runtime === 'antigravity'
                      ? antigravityModelsNormalized
                      : runtimeModels;
                  const cliGroupId =
                    runtime === 'antigravity'
                      ? ANTIGRAVITY_CLI_PROVIDER_ID
                      : runtime === 'claude-code'
                        ? CLAUDE_CODE_CLI_PROVIDER_ID
                        : SYSTEM_CODEX_PROVIDER_ID;
                  const cliVendorHint =
                    runtime === 'antigravity'
                      ? 'antigravity'
                      : runtime === 'claude-code'
                        ? 'claude'
                        : 'openai';
                  resolvedSelectedGroupId = cliGroupId;
                  resolvedSelectedModelId =
                    findRuntimeModel(normalizedCliModels, selectedModel, runtime)?.value
                    ?? selectedModel
                    ?? (runtime === 'antigravity'
                      ? normalizedCliModels.find(m => m.isCurrent ?? m.isDefault)?.value
                      : normalizedCliModels.find(m => m.isDefault)?.value);
                  const cliNotice = runtimeModelsError ? (
                    <div className="flex items-start justify-between gap-2 px-2 py-2 text-xs text-[var(--ink-muted)]">
                      <span role="status">{t(selectedModel ? 'input.modelCatalogFailed' : 'input.runtimeModelCatalogFailed')}</span>
                      {onRuntimeModelsRetry && (
                        <button type="button" className="shrink-0 text-[var(--accent)] hover:underline" onClick={(e) => { e.stopPropagation(); onRuntimeModelsRetry(); }}>
                          {t('input.refreshModelCatalog')}
                        </button>
                      )}
                    </div>
                  ) : normalizedCliModels.length === 0 && (runtimeModelsLoading ? (
                    <div role="status" className="flex items-center gap-2 px-2 py-2 text-xs text-[var(--ink-muted)]">
                      <LoaderIcon aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
                      {t('input.modelCatalogLoading')}
                    </div>
                  ) : (
                    <div className="px-2 py-2 text-xs text-[var(--ink-muted)]">{t('input.modelCatalogEmpty')}</div>
                  ));
                  groups = [{
                    id: cliGroupId,
                    name: t('input.runtimeModelHeader', {
                      runtime: runtime === 'claude-code' ? 'CLAUDE CODE' : runtime?.toUpperCase(),
                    }),
                    iconVendorHint: cliVendorHint,
                    hasWarning: Boolean(runtimeModelsError),
                    notice: cliNotice,
                    models: normalizedCliModels.map(model => {
                      const itemEfforts = runtime === 'antigravity'
                        ? antigravityEffortChoicesForModel(normalizedCliModels, model.value)
                        : model.supportedReasoningEfforts?.length
                          ? model.supportedReasoningEfforts.map(option => option.reasoningEffort)
                          : reasoningEffortChoices(runtime ?? 'builtin', undefined, undefined, model.value);
                      return {
                        id: model.value,
                        name: model.displayName,
                        groupId: cliGroupId,
                        groupName: t('input.runtimeModelHeader', {
                          runtime: runtime === 'claude-code' ? 'CLAUDE CODE' : runtime?.toUpperCase(),
                        }),
                        effortChoices: onReasoningEffortChange ? itemEfforts : null,
                        defaultReasoningEffort: model.currentReasoningEffort ?? model.defaultReasoningEffort,
                        effortDescriptions: model.supportedReasoningEfforts?.length
                          ? toEffortDescMap(model.supportedReasoningEfforts)
                          : REASONING_EFFORT_DESCRIPTIONS,
                        select: () => {
                          onModelChange?.(model.value);
                          setShowModelMenu(false);
                        },
                      };
                    }),
                  }];
                } else {
                  groups = availableProviders.map(p => {
                    const runtimeBacked = isRuntimeBackedProvider(p);
                    const warning = isProviderWarning(p, apiKeys, providerVerifyStatus);
                    const vendorHint = `${p.vendor ?? ''} ${p.name} ${p.models[0]?.model ?? ''}`;
                    return {
                      id: p.id,
                      name: p.name,
                      iconVendorHint: vendorHint,
                      iconVendorName: p.vendor || p.name,
                      hasWarning: warning || (runtimeBacked && managedCodexModelCatalogStatus === 'error'),
                      badge: warning ? (
                        <Tip label={t('input.providerWarning')} position="bottom">
                          <AlertIcon className="h-3 w-3 shrink-0 text-[var(--warning)]" />
                        </Tip>
                      ) : undefined,
                      notice: runtimeBacked && (p.models.length === 0 || managedCodexModelCatalogStatus === 'error') ? (
                        <div className="px-2 py-2 text-xs text-[var(--ink-muted)]" role="status">
                          {t(managedCodexModelCatalogStatus === 'loading' ? 'input.modelCatalogLoading'
                            : managedCodexModelCatalogStatus === 'error' ? 'input.modelCatalogFailed' : 'input.modelCatalogEmpty')}
                          {onRefreshProviders && managedCodexModelCatalogStatus !== 'loading' && (
                            <button type="button" className="ml-2 text-[var(--accent)] hover:underline" onClick={() => onRefreshProviders()}>
                              {t('input.refreshModelCatalog')}
                            </button>
                          )}
                        </div>
                      ) : undefined,
                      models: p.models.map(model => {
                        const isManagedActiveOverride =
                          runtimeBacked && managedReasoningModel !== undefined && model.model === (selectedModel ?? p.primaryModel);
                        const effectiveManagedModel = isManagedActiveOverride ? managedReasoningModel : model;
                        const itemEfforts = !onReasoningEffortChange
                          ? null
                          : runtimeBacked
                            ? (effectiveManagedModel?.supportedReasoningEfforts?.map(option => option.reasoningEffort) ?? [])
                            : reasoningEffortChoices('builtin', p.apiProtocol, p.id, model.model, p.config.baseUrl);
                        return {
                          id: model.model,
                          name: model.modelName || model.model,
                          groupId: p.id,
                          groupName: p.name,
                          modalities: model.inputModalities,
                          effortChoices: itemEfforts,
                          defaultReasoningEffort: runtimeBacked ? effectiveManagedModel?.defaultReasoningEffort : undefined,
                          effortDescriptions: runtimeBacked
                            ? toEffortDescMap(effectiveManagedModel?.supportedReasoningEfforts)
                            : REASONING_EFFORT_DESCRIPTIONS,
                          select: () => {
                            const isSwitchingProvider = (activeProviderGroupId ?? provider?.id) !== p.id;
                            if (onBuiltinModelSelect) onBuiltinModelSelect({ providerId: p.id, model: model.model });
                            else if (isSwitchingProvider) onProviderChange?.(p.id, model.model);
                            else onModelChange?.(model.model);
                            setShowModelMenu(false);
                          },
                        };
                      }),
                    };
                  });

                  // Include current system-CLI catalog when active on Claude Code or system Codex.
                  if (isExternalRuntime && (runtime === 'claude-code' || runtime === 'codex') && runtimeModels) {
                    const cliGroupId = runtime === 'claude-code' ? CLAUDE_CODE_CLI_PROVIDER_ID : SYSTEM_CODEX_PROVIDER_ID;
                    const cliGroupName = runtime === 'claude-code' ? 'Claude Code' : 'Codex CLI';
                    if (!groups.some(g => g.id === cliGroupId)) {
                      groups.unshift({
                        id: cliGroupId,
                        name: cliGroupName,
                        iconVendorHint: runtime === 'claude-code' ? 'claude' : 'openai',
                        hasWarning: Boolean(runtimeModelsError),
                        notice: runtimeModelsError ? (
                          <div className="flex items-start justify-between gap-2 px-2 py-2 text-xs text-[var(--ink-muted)]">
                            <span role="status">{t(selectedModel ? 'input.modelCatalogFailed' : 'input.runtimeModelCatalogFailed')}</span>
                            {onRuntimeModelsRetry && (
                              <button type="button" className="shrink-0 text-[var(--accent)] hover:underline" onClick={(e) => { e.stopPropagation(); onRuntimeModelsRetry(); }}>
                                {t('input.refreshModelCatalog')}
                              </button>
                            )}
                          </div>
                        ) : runtimeModels.length === 0 && runtimeModelsLoading ? (
                          <div role="status" className="flex items-center gap-2 px-2 py-2 text-xs text-[var(--ink-muted)]">
                            <LoaderIcon aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
                            {t('input.modelCatalogLoading')}
                          </div>
                        ) : undefined,
                        models: runtimeModels.map(model => ({
                          id: model.value,
                          name: model.displayName,
                          groupId: cliGroupId,
                          groupName: cliGroupName,
                          effortChoices: !onReasoningEffortChange
                            ? null
                            : model.supportedReasoningEfforts?.length
                              ? model.supportedReasoningEfforts.map(option => option.reasoningEffort)
                              : reasoningEffortChoices(runtime, undefined, undefined, model.value),
                          defaultReasoningEffort: model.defaultReasoningEffort,
                          effortDescriptions: model.supportedReasoningEfforts?.length
                            ? toEffortDescMap(model.supportedReasoningEfforts)
                            : REASONING_EFFORT_DESCRIPTIONS,
                          select: () => selectUnifiedModel(cliGroupId, model.value),
                        })),
                      });
                    }
                  }

                  // Official local Antigravity CLI group (strictly 4 minimal readiness states).
                  const effectiveAgyCatalog = antigravityCatalog;
                  if (effectiveAgyCatalog && effectiveAgyCatalog.readiness !== 'not_installed') {
                    if (effectiveAgyCatalog.readiness === 'protocol_outdated') {
                      const outdatedRow = (
                        <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs" role="status">
                          <span className="inline-flex items-center gap-1.5 font-medium text-[var(--ink)]">
                            <span>Antigravity</span>
                            <span className="inline-flex items-center gap-1 text-[var(--warning)]">
                              <span className="h-1.5 w-1.5 rounded-full bg-[var(--warning)]" aria-hidden="true" />
                              {t('input.antigravityStatus.needsUpdate')}
                            </span>
                          </span>
                          {effectiveAgyCatalog.onUpdate && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setShowModelMenu(false);
                                effectiveAgyCatalog.onUpdate?.();
                              }}
                              className="shrink-0 rounded-md border border-[var(--line)] bg-[var(--paper-elevated)] px-2 py-0.5 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)]"
                            >
                              {t('input.antigravityStatus.updateAction')}
                            </button>
                          )}
                        </div>
                      );
                      groups.push({
                        id: ANTIGRAVITY_CLI_PROVIDER_ID,
                        name: 'Antigravity',
                        iconVendorHint: 'antigravity',
                        hasWarning: true,
                        urgentBanner: outdatedRow,
                        notice: outdatedRow,
                        models: [],
                      });
                    } else if (effectiveAgyCatalog.readiness === 'auth_required') {
                      groups.push({
                        id: ANTIGRAVITY_CLI_PROVIDER_ID,
                        name: 'Antigravity',
                        iconVendorHint: 'antigravity',
                        hasWarning: true,
                        notice: (
                          <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs" role="status">
                            <span className="inline-flex items-center gap-1.5 text-[var(--ink-muted)]">
                              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--warning)]" aria-hidden="true" />
                              {t('input.antigravityStatus.notLoggedIn')}
                            </span>
                            {effectiveAgyCatalog.onLogin && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setShowModelMenu(false);
                                  effectiveAgyCatalog.onLogin?.();
                                }}
                                className="shrink-0 rounded-md bg-[var(--button-primary-bg)] px-2.5 py-0.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)]"
                              >
                                {t('input.antigravityStatus.loginAction')}
                              </button>
                            )}
                          </div>
                        ),
                        models: [],
                      });
                    } else {
                      const agyLoading = effectiveAgyCatalog.loading && antigravityModelsNormalized.length === 0;
                      const agyError = effectiveAgyCatalog.error && antigravityModelsNormalized.length === 0;
                      groups.push({
                        id: ANTIGRAVITY_CLI_PROVIDER_ID,
                        name: 'Antigravity',
                        iconVendorHint: 'antigravity',
                        hasWarning: Boolean(agyError),
                        notice: agyError ? (
                          <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs text-[var(--ink-muted)]" role="status">
                            <span>{t('input.runtimeModelCatalogFailed')}</span>
                            {effectiveAgyCatalog.onRetry && (
                              <button
                                type="button"
                                className="shrink-0 text-[var(--accent)] hover:underline"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  effectiveAgyCatalog.onRetry?.();
                                }}
                              >
                                {t('input.refreshModelCatalog')}
                              </button>
                            )}
                          </div>
                        ) : agyLoading ? (
                          <div role="status" className="flex items-center gap-2 px-2 py-1.5 text-xs text-[var(--ink-muted)]">
                            <LoaderIcon aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
                            {t('input.modelCatalogLoading')}
                          </div>
                        ) : undefined,
                        models: antigravityModelsNormalized.map(model => ({
                          id: model.value,
                          name: model.displayName,
                          groupId: ANTIGRAVITY_CLI_PROVIDER_ID,
                          groupName: 'Antigravity',
                          effortChoices: onReasoningEffortChange
                            ? antigravityEffortChoicesForModel(antigravityModelsNormalized, model.value)
                            : null,
                          defaultReasoningEffort: model.currentReasoningEffort ?? model.defaultReasoningEffort,
                          effortDescriptions: toEffortDescMap(model.supportedReasoningEfforts),
                          select: () => selectUnifiedModel(ANTIGRAVITY_CLI_PROVIDER_ID, model.value),
                        })),
                      });
                    }
                  }

                  resolvedSelectedGroupId =
                    activeProviderGroupId
                    ?? (runtime === 'antigravity'
                      ? ANTIGRAVITY_CLI_PROVIDER_ID
                      : runtime === 'claude-code'
                        ? CLAUDE_CODE_CLI_PROVIDER_ID
                        : runtime === 'codex' && isExternalRuntime
                          ? SYSTEM_CODEX_PROVIDER_ID
                          : provider?.id);
                  resolvedSelectedModelId =
                    resolvedSelectedGroupId === ANTIGRAVITY_CLI_PROVIDER_ID
                      ? findAntigravityRuntimeModel(antigravityModelsNormalized, selectedModel)?.value ?? selectedModel
                      : isExternalRuntime
                        ? findRuntimeModel(runtimeModels, selectedModel, runtime)?.value ?? selectedModel
                        : currentModelId;
                }

                return (
                  <ChatModelPickerPopover
                    open={modelMenuOpen}
                    onClose={() => setShowModelMenu(false)}
                    anchorRef={modelBtnRef}
                    groups={groups}
                    selectedGroupId={resolvedSelectedGroupId}
                    selectedModelId={resolvedSelectedModelId}
                    reasoningEffort={reasoningEffort}
                    onReasoningEffortChange={onReasoningEffortChange}
                    activeEffortChoices={effortChoices}
                    activeDefaultReasoningEffort={reportedDefaultEffort}
                    activeEffortDescriptions={activeEffortDescriptions}
                    activeModelDisplayName={currentModelName}
                    runtimeControl={runtimeControl}
                    showProviderSettings={!isExternalRuntime}
                    onOpenProviderSettings={() => {
                      window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_SETTINGS, {
                        detail: { section: 'providers' },
                      }));
                    }}
                    onSetupProvider={() => {
                      window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_SETTINGS, {
                        detail: { section: 'providers' },
                      }));
                    }}
                  />
                );
              })()}

              {/* Button states:
                  - genuinely-uninterruptible system task (compacting…) → disabled Send
                  - stop in progress → disabled spinner
                  - AI responding OR api_retry backoff → Stop (interruptible — abort
                    wakes the SDK from its retry sleep cleanly; user shouldn't be
                    forced to wait through up to 10 exponentially-spaced retries)
                  - idle → Send
                  api_retry is split out of the systemStatus branch deliberately:
                  the original "any systemStatus → not interruptible" lumped retry
                  in with compacting, but unlike compacting, retry has no in-flight
                  SDK state to corrupt. */}
              {systemStatus && !systemStatus.startsWith('api_retry:') ? (
                // System task running (e.g., compacting) - not interruptible
                <button
                  type="button"
                  disabled
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--ink-muted)]/15 text-[var(--ink-muted)]/60"
                  title={t('input.systemBusy')}
                >
                  <ArrowUpIcon className="h-4 w-4" />
                </button>
              ) : isLoading && sessionState === 'stopping' ? (
                // Stop in progress - waiting for confirmation
                <button
                  type="button"
                  disabled
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--ink-muted)]/15 text-[var(--ink-muted)]"
                  title={t('input.stopping')}
                >
                  <LoaderIcon className="h-4 w-4 animate-spin" />
                </button>
              ) : isLoading || systemStatus?.startsWith('api_retry:') ? (
                // AI responding OR api_retry backoff - both can be stopped.
                // The `||` is double-coverage: in normal flow isLoading stays
                // true throughout the retry loop (no message-complete fires
                // until the turn ends), but if some future state machine path
                // flips isLoading false during retry, the systemStatus check
                // still keeps the stop button reachable.
                <button
                  type="button"
                  onClick={onStop}
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--ink)] text-[var(--paper-elevated)] transition-opacity hover:opacity-85"
                  title={systemStatus?.startsWith('api_retry:') ? t('input.stopRetry') : t('input.stop')}
                >
                  <span aria-hidden="true" data-stop-square className="h-2.5 w-2.5 rounded-[2px] bg-current" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleSend}
                  disabled={!canSendMessage || (!inputValue.trim() && images.length === 0)}
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--ink)] text-[var(--paper-elevated)] transition-opacity hover:opacity-85 disabled:bg-[var(--ink-muted)]/15 disabled:text-[var(--ink-muted)]/60 disabled:hover:opacity-100"
                  title={!canSendMessage
                    ? (providerUnavailableMessage ?? t(managedModelSelectionMissing ? 'input.selectModel' : 'input.providerUnavailableDefault'))
                    : `${t('input.send')} (${sendKeyHint(sendShortcut, isMac).shortcut})`}
                >
                  <ArrowUpIcon className="h-4 w-4" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
    {repetitionWarning && (
      <ConfirmDialog
        title={t('input.repetition.title')}
        message={t('input.repetition.message', {
          count: repetitionWarning.count,
          chars: repetitionWarning.text.length.toLocaleString(),
        })}
        confirmText={t('input.repetition.confirm')}
        cancelText={t('input.repetition.cancel')}
        confirmVariant="danger"
        // Bug #123: don't bind Enter to confirm — the user just pressed Enter
        // to trigger send, and a reflexive second Enter must not silently
        // confirm sending the duplicated payload. Click is required.
        disableEnterShortcut
        onConfirm={() => {
          setRepetitionWarning(null);
          bypassRepetitionRef.current = true;
          handleSend();
        }}
        onCancel={() => setRepetitionWarning(null)}
      />
    )}
    </>
  );
}));

export default SimpleChatInput;
