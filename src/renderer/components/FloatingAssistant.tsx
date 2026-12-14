import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { useTranslation } from 'react-i18next';

import agenteamMark from '@/assets/brand/agenteam-mark.svg';
import { track } from '@/analytics';
import {
  AlertIcon,
  AttachIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  EyeOffIcon,
  HistoryIcon,
  LoaderIcon,
  PlusIcon,
  SendIcon,
  StopIcon,
  WrenchIcon,
} from '@/components/icons';
import { HelperModelPicker, resolveInitialHelperModel } from '@/components/HelperModelPicker';
import { useEgressSendBlocked } from '@/components/EgressRestriction';
import Markdown from '@/components/Markdown';
import SessionHistoryDropdown from '@/components/SessionHistoryDropdown';
import Tip from '@/components/Tip';
import { useToastOptional } from '@/components/Toast';
import type { ImageAttachment } from '@/components/SimpleChatInput';
import { createSession, getSessions } from '@/api/sessionClient';
import { ensureSessionSidecar, releaseSessionSidecar } from '@/api/tauriClient';
import { ensureSelfAwarenessWorkspace } from '@/config/configService';
import { useConfigActions } from '@/config/useConfigActions';
import { useConfigData } from '@/config/useConfigData';
import type { PermissionMode, Provider, ProviderVerifyStatus } from '@/config/types';
import { useImagePreview } from '@/context/ImagePreviewContext';
import TabProvider from '@/context/TabProvider';
import { useTabState } from '@/context/TabContext';
import { useAntigravityCatalog } from '@/hooks/useAntigravityCatalog';
import { useChatComposerKeydown } from '@/hooks/useChatComposerKeydown';
import { useHelperAgentModelDefaults } from '@/hooks/useHelperAgentModelDefaults';
import { useImageAttachments } from '@/hooks/useImageAttachments';
import { useRuntimeDetections } from '@/hooks/useRuntimeDetections';
import type { ContentBlock, Message } from '@/types/chat';
import { isTauriEnvironment } from '@/utils/browserMock';
import { sendKeyHint } from '@/utils/chatSendKey';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { ANTIGRAVITY_CLI_PROVIDER_ID } from '../../shared/executionTarget';
import {
  isRuntimeBackedProvider,
  toProviderExecutionIntent,
} from '../../shared/providerExecution';
import { createConcreteProviderRoute } from '../../shared/providerRoute';
import type { ProviderRoute } from '../../shared/providerRoute';

export const FLOATING_ASSISTANT_POS_STORAGE_KEY = 'agenteam:floating-assistant-position:v1';
export const FLOATING_ASSISTANT_POS_SCHEMA_VERSION = 2;
export const FLOATING_ASSISTANT_SESSION_STORAGE_KEY = 'agenteam:atm-assistant-session-id:v1';
export const FLOATING_TRIGGER_SIZE = 56;
export const FLOATING_DRAG_THRESHOLD_PX = 5;
const FLOATING_VIEWPORT_MARGIN = 12;
const FLOATING_PANEL_WIDTH = 400;
const FLOATING_PANEL_HEIGHT = 540;
const FLOATING_PANEL_GAP = 12;
const FLOATING_MENU_WIDTH = 176;
const FLOATING_MENU_HEIGHT = 44;
const ATM_ASSISTANT_TAB_ID = 'atm-assistant-panel';

export interface FloatingPoint {
  x: number;
  y: number;
}

export interface FloatingRatio {
  rx: number;
  ry: number;
}

export const DEFAULT_FLOATING_POSITION_RATIO: FloatingRatio = {
  rx: 1,
  ry: 0.8,
};

export interface ViewportSize {
  width: number;
  height: number;
}

interface PersistedFloatingPositionV2 {
  version: typeof FLOATING_ASSISTANT_POS_SCHEMA_VERSION;
  rx: number;
  ry: number;
}

export interface FloatingAssistantProps {
  /** Whether the floating ATM Assistant trigger is visible (defaults to true). */
  visible?: boolean;
  /** Persists hiding the floating ATM Assistant (wired to App config.showFloatingAssistant). */
  onHide?: () => Promise<void> | void;
  onNavigateToProviders?: () => void;
}

function getViewportSize(): ViewportSize {
  if (typeof window === 'undefined') {
    return { width: 1280, height: 800 };
  }
  return {
    width: Math.max(320, window.innerWidth || 1280),
    height: Math.max(320, window.innerHeight || 800),
  };
}

function getFloatingTriggerBounds(viewport: ViewportSize): {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
} {
  const minX = FLOATING_VIEWPORT_MARGIN;
  const minY = FLOATING_VIEWPORT_MARGIN;
  const maxX = Math.max(minX, viewport.width - FLOATING_TRIGGER_SIZE - FLOATING_VIEWPORT_MARGIN);
  const maxY = Math.max(minY, viewport.height - FLOATING_TRIGGER_SIZE - FLOATING_VIEWPORT_MARGIN);
  return { minX, maxX, minY, maxY };
}

function clampUnit(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

export function clampFloatingRatio(ratio: FloatingRatio): FloatingRatio {
  return {
    rx: clampUnit(ratio.rx, DEFAULT_FLOATING_POSITION_RATIO.rx),
    ry: clampUnit(ratio.ry, DEFAULT_FLOATING_POSITION_RATIO.ry),
  };
}

export function ratioToFloatingPosition(
  ratio: FloatingRatio,
  viewport: ViewportSize,
): FloatingPoint {
  const { minX, maxX, minY, maxY } = getFloatingTriggerBounds(viewport);
  const clamped = clampFloatingRatio(ratio);
  return {
    x: Math.round(minX + clamped.rx * (maxX - minX)),
    y: Math.round(minY + clamped.ry * (maxY - minY)),
  };
}

export function floatingPositionToRatio(
  pos: FloatingPoint,
  viewport: ViewportSize,
): FloatingRatio {
  const { minX, maxX, minY, maxY } = getFloatingTriggerBounds(viewport);
  const clamped = clampFloatingTriggerPosition(pos, viewport);
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  return {
    rx: spanX <= 0 ? DEFAULT_FLOATING_POSITION_RATIO.rx : clampUnit((clamped.x - minX) / spanX, DEFAULT_FLOATING_POSITION_RATIO.rx),
    ry: spanY <= 0 ? DEFAULT_FLOATING_POSITION_RATIO.ry : clampUnit((clamped.y - minY) / spanY, DEFAULT_FLOATING_POSITION_RATIO.ry),
  };
}

export function getDefaultFloatingTriggerPosition(viewport: ViewportSize): FloatingPoint {
  return ratioToFloatingPosition(DEFAULT_FLOATING_POSITION_RATIO, viewport);
}

export function clampFloatingTriggerPosition(
  pos: FloatingPoint,
  viewport: ViewportSize,
): FloatingPoint {
  const { minX, maxX, minY, maxY } = getFloatingTriggerBounds(viewport);
  const safeX = Number.isFinite(pos.x) ? pos.x : maxX;
  const safeY = Number.isFinite(pos.y) ? pos.y : maxY;
  return {
    x: Math.round(Math.min(maxX, Math.max(minX, safeX))),
    y: Math.round(Math.min(maxY, Math.max(minY, safeY))),
  };
}

export function computeFloatingPanelPosition(
  triggerPos: FloatingPoint,
  viewport: ViewportSize,
  panelSize: { width: number; height: number } = {
    width: FLOATING_PANEL_WIDTH,
    height: FLOATING_PANEL_HEIGHT,
  },
): { left: number; top: number; width: number; height: number } {
  const width = Math.min(panelSize.width, Math.max(280, viewport.width - FLOATING_VIEWPORT_MARGIN * 2));
  const height = Math.min(panelSize.height, Math.max(320, viewport.height - FLOATING_VIEWPORT_MARGIN * 2));

  // Horizontal: open to the left of trigger if trigger is on the right half, else to the right.
  const triggerCenterX = triggerPos.x + FLOATING_TRIGGER_SIZE / 2;
  const preferredLeft =
    triggerCenterX >= viewport.width / 2
      ? triggerPos.x + FLOATING_TRIGGER_SIZE - width
      : triggerPos.x;

  // Vertical: prefer opening above trigger if enough space, else below, then clamp inside viewport.
  const spaceAbove = triggerPos.y - FLOATING_VIEWPORT_MARGIN;
  const spaceBelow = viewport.height - (triggerPos.y + FLOATING_TRIGGER_SIZE) - FLOATING_VIEWPORT_MARGIN;
  const preferredTop =
    spaceAbove >= height + FLOATING_PANEL_GAP || spaceAbove >= spaceBelow
      ? triggerPos.y - height - FLOATING_PANEL_GAP
      : triggerPos.y + FLOATING_TRIGGER_SIZE + FLOATING_PANEL_GAP;

  const maxLeft = Math.max(FLOATING_VIEWPORT_MARGIN, viewport.width - width - FLOATING_VIEWPORT_MARGIN);
  const maxTop = Math.max(FLOATING_VIEWPORT_MARGIN, viewport.height - height - FLOATING_VIEWPORT_MARGIN);

  return {
    left: Math.round(Math.min(maxLeft, Math.max(FLOATING_VIEWPORT_MARGIN, preferredLeft))),
    top: Math.round(Math.min(maxTop, Math.max(FLOATING_VIEWPORT_MARGIN, preferredTop))),
    width,
    height,
  };
}

function saveTriggerRatio(ratio: FloatingRatio): void {
  try {
    const clamped = clampFloatingRatio(ratio);
    const payload: PersistedFloatingPositionV2 = {
      version: FLOATING_ASSISTANT_POS_SCHEMA_VERSION,
      rx: clamped.rx,
      ry: clamped.ry,
    };
    window.localStorage.setItem(FLOATING_ASSISTANT_POS_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore quota/storage errors.
  }
}

function loadSavedTriggerRatio(): FloatingRatio {
  try {
    const raw = window.localStorage.getItem(FLOATING_ASSISTANT_POS_STORAGE_KEY);
    if (!raw) return DEFAULT_FLOATING_POSITION_RATIO;
    const parsed = JSON.parse(raw) as Partial<PersistedFloatingPositionV2>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.version === FLOATING_ASSISTANT_POS_SCHEMA_VERSION &&
      typeof parsed.rx === 'number' &&
      Number.isFinite(parsed.rx) &&
      typeof parsed.ry === 'number' &&
      Number.isFinite(parsed.ry) &&
      parsed.rx >= 0 &&
      parsed.rx <= 1 &&
      parsed.ry >= 0 &&
      parsed.ry <= 1
    ) {
      return { rx: parsed.rx, ry: parsed.ry };
    }
    // Self-heal legacy v0.8.12 absolute `{ x, y }` or corrupt/out-of-range records
    // so upgrading users never stay stuck with a narrow-window pixel coordinate in fullscreen.
    saveTriggerRatio(DEFAULT_FLOATING_POSITION_RATIO);
  } catch {
    // Ignore storage parse/access errors and fall back to default ratio.
  }
  return DEFAULT_FLOATING_POSITION_RATIO;
}

function loadSavedSessionId(): string | null {
  try {
    const raw = window.localStorage.getItem(FLOATING_ASSISTANT_SESSION_STORAGE_KEY)?.trim();
    return raw || null;
  } catch {
    return null;
  }
}

function saveSessionId(sessionId: string | null): void {
  try {
    if (sessionId) {
      window.localStorage.setItem(FLOATING_ASSISTANT_SESSION_STORAGE_KEY, sessionId);
    } else {
      window.localStorage.removeItem(FLOATING_ASSISTANT_SESSION_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors.
  }
}

function extractMessageText(message: Message): string {
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content
    .filter((block): block is ContentBlock => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text ?? '')
    .join('\n')
    .trim();
}

function extractToolNames(message: Message): string[] {
  if (!Array.isArray(message.content)) return [];
  const names: string[] = [];
  for (const block of message.content) {
    if ((block.type === 'tool_use' || block.type === 'server_tool_use') && block.tool?.name) {
      names.push(block.tool.name);
    }
  }
  return names;
}

interface ToolCallSummary {
  total: number;
  counts: Array<{ name: string; count: number }>;
  preview: string;
}

function summarizeToolCalls(toolNames: readonly string[]): ToolCallSummary {
  const map = new Map<string, number>();
  for (const name of toolNames) {
    map.set(name, (map.get(name) ?? 0) + 1);
  }
  const counts = Array.from(map.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count);
  const top = counts.slice(0, 3).map((item) => (item.count > 1 ? `${item.name} ×${item.count}` : item.name));
  if (counts.length > 3) {
    top.push(`+${counts.length - 3}`);
  }
  return {
    total: toolNames.length,
    counts,
    preview: top.join(' · '),
  };
}

function AssistantToolCallsAccordion({
  messageId,
  toolNames,
  isRunning,
}: {
  messageId: string;
  toolNames: readonly string[];
  isRunning: boolean;
}) {
  const { t } = useTranslation('settings');
  const [expanded, setExpanded] = useState(false);
  const summary = useMemo(() => summarizeToolCalls(toolNames), [toolNames]);

  return (
    <div className="w-full min-w-0">
      <button
        type="button"
        data-assistant-tool-summary
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full min-w-0 items-center justify-between gap-2 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 py-1.5 text-left text-xs text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          {isRunning ? (
            <LoaderIcon className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]" />
          ) : (
            <WrenchIcon className="h-3.5 w-3.5 shrink-0" />
          )}
          <span className="shrink-0 font-medium text-[var(--ink)]">
            {isRunning
              ? t('helper.toolCallsRunning', { count: summary.total })
              : t('helper.toolCallsSummary', { count: summary.total })}
          </span>
          {summary.preview && (
            <span className="min-w-0 flex-1 truncate text-[var(--ink-subtle)]">
              {summary.preview}
            </span>
          )}
        </span>
        {expanded ? (
          <ChevronDownIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-subtle)]" />
        ) : (
          <ChevronRightIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-subtle)]" />
        )}
      </button>

      {expanded && (
        <div
          data-assistant-tool-details
          className="mt-1 max-h-36 space-y-0.5 overflow-y-auto rounded-lg border border-[var(--line)] bg-[var(--paper)] p-1.5"
        >
          {toolNames.map((name, idx) => (
            <div
              key={`${messageId}-tool-${idx}`}
              data-assistant-tool-item
              className="flex items-center gap-1.5 rounded px-1.5 py-0.5 text-xs text-[var(--ink-muted)]"
            >
              <span className="w-6 shrink-0 font-mono text-[var(--ink-subtle)]">#{idx + 1}</span>
              <WrenchIcon className="h-3 w-3 shrink-0" />
              <span className="min-w-0 flex-1 truncate text-[var(--ink)]">{name}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function isInsideAssistantInteractiveLayer(
  target: EventTarget | null,
  panelEl: HTMLElement | null,
  triggerEl: HTMLElement | null,
): boolean {
  if (!(target instanceof Node)) return false;
  if (panelEl?.contains(target)) return true;
  if (triggerEl?.contains(target)) return true;
  const el = target.nodeType === Node.ELEMENT_NODE ? (target as Element) : target.parentElement;
  if (!el) return false;
  return Boolean(
    el.closest(
      '[data-floating-assistant-panel], [data-floating-assistant-trigger], [data-floating-assistant-context-menu], [data-floating-ui-portal], [data-atm-assistant-portal], [data-overlay-backdrop], [role="dialog"], [role="alertdialog"], [role="menu"]',
    ),
  );
}

function buildDirectProviderEnv(
  provider: Provider | undefined,
  apiKeys: Record<string, string>,
) {
  if (!provider || provider.type !== 'api') return undefined;
  const apiKey = apiKeys[provider.id];
  return {
    providerId: provider.id,
    providerName: provider.name,
    baseUrl: provider.config?.baseUrl,
    apiKey: apiKey || undefined,
    authType: provider.authType,
    apiProtocol: provider.apiProtocol,
    maxOutputTokens: provider.maxOutputTokens,
    maxOutputTokensParamName: provider.maxOutputTokensParamName,
    upstreamFormat: provider.upstreamFormat,
  };
}

interface PendingAssistantSend {
  sessionId: string;
  text: string;
  images: ImageAttachment[];
  model: string;
  permissionMode: PermissionMode;
  providerRoute?: ProviderRoute;
  providerEnv?: ReturnType<typeof buildDirectProviderEnv>;
}

interface FloatingAssistantChatBodyProps {
  helperAgentDir: string;
  activeSessionId: string | null;
  onActiveSessionIdChange: (nextSessionId: string | null) => void;
  onClose: () => void;
  onNavigateToProviders?: () => void;
  providers: Provider[];
  apiKeys: Record<string, string>;
  providerVerifyStatus: Record<string, ProviderVerifyStatus>;
  antigravityModels: import('../../shared/types/runtime').RuntimeModelInfo[];
  picked: { providerId: string; model: string };
  onModelChange: (providerId: string, model: string) => void;
  permissionMode: PermissionMode;
  ensureWorkspaceReady: () => Promise<string | null>;
  subPopoverOpenRef: React.MutableRefObject<boolean>;
}

function FloatingAssistantChatBody({
  helperAgentDir,
  activeSessionId,
  onActiveSessionIdChange,
  onClose,
  onNavigateToProviders,
  providers,
  apiKeys,
  providerVerifyStatus,
  antigravityModels,
  picked,
  onModelChange,
  permissionMode,
  ensureWorkspaceReady,
  subPopoverOpenRef,
}: FloatingAssistantChatBodyProps) {
  const { t } = useTranslation('settings');
  const { openPreview } = useImagePreview();
  const {
    messages,
    isLoading,
    isSessionLoading,
    agentError,
    sendMessage,
    stopResponse,
  } = useTabState();

  const [text, setText] = useState('');
  const [isPreparingSend, setIsPreparingSend] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const historyBtnRef = useRef<HTMLButtonElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const pickerOpenRef = useRef(false);
  const sendingRef = useRef(false);
  const mountedRef = useRef(true);
  const pendingSendRef = useRef<PendingAssistantSend | null>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => () => {
    mountedRef.current = false;
  }, []);

  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  useEffect(() => {
    subPopoverOpenRef.current = pickerOpenRef.current || showHistory;
  }, [showHistory, subPopoverOpenRef]);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (isImeComposingEvent(e)) return;
      if (e.key === 'Escape' && !pickerOpenRef.current && !showHistory) {
        onCloseRef.current();
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [showHistory]);

  // Auto-scroll to latest message/stream delta.
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView?.({ behavior: 'auto', block: 'end' });
  }, [messages, isLoading]);

  // Flush queued first-turn send once TabProvider has adopted the newly created sessionId.
  useEffect(() => {
    const pending = pendingSendRef.current;
    if (!pending || !activeSessionId || pending.sessionId !== activeSessionId) return;
    pendingSendRef.current = null;
    void (async () => {
      try {
        const admitted = await sendMessage(
          pending.text,
          pending.images.length > 0 ? pending.images : undefined,
          pending.permissionMode,
          pending.model,
          pending.providerEnv,
          undefined,
          undefined,
          pending.providerRoute,
        );
        if (!admitted && mountedRef.current) {
          setLocalError(t('helper.send'));
        }
      } catch (err) {
        if (mountedRef.current) {
          setLocalError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        sendingRef.current = false;
        if (mountedRef.current) setIsPreparingSend(false);
      }
    })();
  }, [activeSessionId, sendMessage, t]);

  const {
    images,
    addFile,
    removeAt,
    clear: clearImages,
    isDragging,
    dragHandlers,
    pasteHandler,
  } = useImageAttachments();

  const handleHistoryClick = useCallback(async () => {
    if (showHistory) {
      setShowHistory(false);
      return;
    }
    if (!helperAgentDir) {
      const dir = await ensureWorkspaceReady();
      if (!dir || !mountedRef.current) return;
    }
    setShowHistory(true);
  }, [showHistory, helperAgentDir, ensureWorkspaceReady]);

  const handleSelectHistorySession = useCallback(
    async (sessionId: string) => {
      setShowHistory(false);
      setLocalError(null);
      if (helperAgentDir && isTauriEnvironment()) {
        try {
          await ensureSessionSidecar(sessionId, helperAgentDir, 'tab', ATM_ASSISTANT_TAB_ID);
        } catch (err) {
          console.warn('[FloatingAssistant] Failed to ensure sidecar for history session:', err);
        }
      }
      if (mountedRef.current) {
        onActiveSessionIdChange(sessionId);
      }
    },
    [helperAgentDir, onActiveSessionIdChange],
  );

  const handleNewChat = useCallback(() => {
    setShowHistory(false);
    setLocalError(null);
    pendingSendRef.current = null;
    if (activeSessionId && isTauriEnvironment()) {
      void releaseSessionSidecar(activeSessionId, 'tab', ATM_ASSISTANT_TAB_ID).catch(() => undefined);
    }
    onActiveSessionIdChange(null);
    textareaRef.current?.focus();
  }, [activeSessionId, onActiveSessionIdChange]);

  const egressSendBlocked = useEgressSendBlocked();
  const hasContent = text.trim().length > 0 || images.length > 0;
  const hasValidModel = Boolean(picked.providerId && picked.model);
  const canSend = hasContent && hasValidModel && !isPreparingSend && !isLoading && !egressSendBlocked;
  const isMac = useMemo(() => navigator.platform.toLowerCase().includes('mac'), []);

  const handleSend = useCallback(() => {
    if (!canSend || sendingRef.current) return;
    const trimmed = text.trim();
    const attachedImages = [...images];
    sendingRef.current = true;
    setIsPreparingSend(true);
    setLocalError(null);
    track('bug_report_submit', { has_screenshot: attachedImages.length > 0 });

    void (async () => {
      try {
        const dir = helperAgentDir || (await ensureWorkspaceReady());
        if (!dir) {
          throw new Error('ATM Assistant workspace unavailable');
        }

        const isAntigravity = picked.providerId === ANTIGRAVITY_CLI_PROVIDER_ID;
        const selectedProvider = isAntigravity
          ? undefined
          : providers.find((p) => p.id === picked.providerId);

        let targetRuntime = 'builtin';
        let providerExecutionIdentity: ReturnType<typeof toProviderExecutionIntent> | undefined;
        let providerRoute: ProviderRoute | undefined;
        let providerEnv: ReturnType<typeof buildDirectProviderEnv> | undefined;

        if (isAntigravity) {
          targetRuntime = 'antigravity';
        } else if (selectedProvider && isRuntimeBackedProvider(selectedProvider)) {
          const intent = toProviderExecutionIntent(selectedProvider, picked.model);
          if (intent.kind === 'runtime-backed-provider') {
            providerExecutionIdentity = intent;
            targetRuntime = intent.runtime;
          }
        } else if (selectedProvider) {
          providerRoute = createConcreteProviderRoute(selectedProvider.id, picked.model);
          providerEnv = providerRoute
            ? undefined
            : buildDirectProviderEnv(selectedProvider, apiKeys);
        }

        setText('');
        clearImages();

        let targetSessionId = activeSessionId;
        const isBrandNew = !targetSessionId;
        if (!targetSessionId) {
          const created = await createSession(dir, targetRuntime, {
            model: picked.model,
            permissionMode,
            ...(isAntigravity
              ? {}
              : providerExecutionIdentity && providerExecutionIdentity.kind === 'runtime-backed-provider'
                ? { providerExecutionIdentity }
                : selectedProvider
                  ? { providerId: selectedProvider.id }
                  : {}),
          });
          targetSessionId = created.id;
        }

        if (isTauriEnvironment()) {
          await ensureSessionSidecar(targetSessionId, dir, 'tab', ATM_ASSISTANT_TAB_ID, {
            runtime: targetRuntime,
          });
        }

        if (isBrandNew) {
          pendingSendRef.current = {
            sessionId: targetSessionId,
            text: trimmed,
            images: attachedImages,
            model: picked.model,
            permissionMode,
            providerRoute: isAntigravity ? undefined : providerRoute,
            providerEnv: isAntigravity ? undefined : providerEnv,
          };
          if (mountedRef.current) {
            onActiveSessionIdChange(targetSessionId);
          }
          return;
        }

        const admitted = await sendMessage(
          trimmed,
          attachedImages.length > 0 ? attachedImages : undefined,
          permissionMode,
          picked.model,
          isAntigravity ? undefined : providerEnv,
          undefined,
          undefined,
          isAntigravity ? undefined : providerRoute,
        );
        if (!admitted && mountedRef.current) {
          setLocalError(t('helper.send'));
        }
        sendingRef.current = false;
        if (mountedRef.current) setIsPreparingSend(false);
      } catch (err) {
        sendingRef.current = false;
        if (mountedRef.current) {
          setIsPreparingSend(false);
          setLocalError(err instanceof Error ? err.message : String(err));
        }
      }
    })();
  }, [
    canSend,
    text,
    images,
    helperAgentDir,
    ensureWorkspaceReady,
    picked,
    providers,
    apiKeys,
    clearImages,
    activeSessionId,
    permissionMode,
    onActiveSessionIdChange,
    sendMessage,
    t,
  ]);

  const {
    onKeyDown: handleKeyDown,
    onCompositionStart,
    onCompositionEnd,
    sendShortcut,
  } = useChatComposerKeydown(handleSend);

  const submitTip = useMemo(() => {
    if (!hasContent) return { label: t('helper.emptyTip'), shortcut: undefined };
    if (!hasValidModel) return { label: t('helper.configureModelTip'), shortcut: undefined };
    return { label: t('helper.send'), shortcut: sendKeyHint(sendShortcut, isMac).shortcut };
  }, [hasContent, hasValidModel, isMac, sendShortcut, t]);

  const displayError = localError || agentError;

  return (
    <>
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between border-b border-[var(--line)] px-3.5 py-2.5">
        <div className="flex items-center gap-2">
          <img
            src={agenteamMark}
            alt=""
            aria-hidden="true"
            draggable={false}
            className="h-5 w-5 object-contain"
          />
          <span className="text-sm font-semibold text-[var(--ink)]">
            {t('helper.title')}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={handleNewChat}
            aria-label={t('helper.newChat')}
            title={t('helper.newChat')}
            className="flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
          >
            <PlusIcon className="h-3.5 w-3.5 shrink-0" />
            <span>{t('helper.newChat')}</span>
          </button>
          <button
            ref={historyBtnRef}
            type="button"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={() => void handleHistoryClick()}
            aria-label={t('helper.history')}
            title={t('helper.history')}
            className={`flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium transition-colors ${
              showHistory
                ? 'bg-[var(--paper-inset)] text-[var(--ink)]'
                : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
            }`}
          >
            <HistoryIcon className="h-3.5 w-3.5 shrink-0" />
            <span>{t('helper.history')}</span>
          </button>
          {helperAgentDir && (
            <SessionHistoryDropdown
              agentDir={helperAgentDir}
              currentSessionId={activeSessionId}
              onSelectSession={(sid) => void handleSelectHistorySession(sid)}
              isOpen={showHistory}
              onClose={() => setShowHistory(false)}
              triggerRef={historyBtnRef}
            />
          )}
          <button
            type="button"
            onClick={() => onCloseRef.current()}
            aria-label={t('common.close', { defaultValue: 'Close' })}
            className="rounded-lg p-1 text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
          >
            <CloseIcon className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* In-panel Conversation History & Live Stream */}
      <div
        data-floating-assistant-messages
        className="flex-1 space-y-3 overflow-y-auto px-3.5 py-3"
      >
        {isSessionLoading && messages.length === 0 ? (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-[var(--ink-muted)]">
            <LoaderIcon className="h-3.5 w-3.5 animate-spin" />
            <span>{t('helper.starting')}</span>
          </div>
        ) : messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2.5 text-center">
            <img
              src={agenteamMark}
              alt=""
              aria-hidden="true"
              draggable={false}
              className="h-9 w-9 object-contain opacity-85"
            />
            <p className="text-sm font-medium text-[var(--ink-muted)]">
              {t('helper.emptyHint')}
            </p>
          </div>
        ) : (
          messages.map((message, messageIdx) => {
            const bodyText = extractMessageText(message);
            const toolNames = message.role === 'assistant' ? extractToolNames(message) : [];
            const isUser = message.role === 'user';
            const isRunningMessage = !isUser && isLoading && messageIdx === messages.length - 1;
            return (
              <div
                key={message.id}
                data-assistant-message-role={message.role}
                className={`flex flex-col gap-1 ${isUser ? 'items-end' : 'items-start'}`}
              >
                {isUser ? (
                  <div className="max-w-[85%] rounded-2xl rounded-br-md bg-[var(--paper-inset)] px-3 py-2 text-sm leading-relaxed text-[var(--ink)]">
                    {bodyText && (
                      <p className="whitespace-pre-wrap break-words">{bodyText}</p>
                    )}
                    {message.attachments && message.attachments.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        {message.attachments.map((att) =>
                          att.previewUrl ? (
                            <img
                              key={att.id}
                              src={att.previewUrl}
                              alt={att.name}
                              onClick={() => openPreview(att.previewUrl!, att.name)}
                              className="h-12 w-12 cursor-pointer rounded-md border border-[var(--line)] object-cover"
                            />
                          ) : null,
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="w-full min-w-0 space-y-1.5 text-sm leading-relaxed text-[var(--ink)]">
                    {toolNames.length > 0 && (
                      <AssistantToolCallsAccordion
                        messageId={message.id}
                        toolNames={toolNames}
                        isRunning={isRunningMessage}
                      />
                    )}
                    {bodyText && <Markdown compact>{bodyText}</Markdown>}
                  </div>
                )}
              </div>
            );
          })
        )}

        {(isLoading || isPreparingSend) && (
          <div className="flex items-center gap-1.5 text-xs text-[var(--ink-muted)]">
            <LoaderIcon className="h-3.5 w-3.5 animate-spin" />
            <span>{t('helper.starting')}</span>
          </div>
        )}

        {displayError && (
          <div
            role="alert"
            className="flex items-start gap-1.5 rounded-lg border border-[var(--error)]/30 bg-[var(--error-bg)] px-2.5 py-2 text-xs text-[var(--error)]"
          >
            <AlertIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 break-words">{displayError}</span>
          </div>
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* Composer */}
      <div
        className={`relative flex shrink-0 flex-col border-t border-[var(--line)] bg-[var(--paper-elevated)] ${
          isDragging ? 'ring-2 ring-inset ring-[var(--accent-warm)]/40' : ''
        }`}
        {...dragHandlers}
      >
        <div className="px-3.5 pb-1.5 pt-2.5">
          <textarea
            ref={textareaRef}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={handleKeyDown}
            onCompositionStart={onCompositionStart}
            onCompositionEnd={onCompositionEnd}
            onPaste={pasteHandler}
            placeholder={t('helper.placeholder')}
            rows={2}
            disabled={isPreparingSend}
            className="w-full resize-none bg-transparent text-sm leading-relaxed text-[var(--ink)] placeholder:text-[var(--ink-subtle)] focus:outline-none"
          />

          {images.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-2">
              {images.map((img) => (
                <div
                  key={img.id}
                  className="group relative h-11 w-11 overflow-hidden rounded-lg border border-[var(--line)] bg-[var(--paper-inset)]"
                >
                  <img
                    src={img.preview}
                    alt={img.name ?? ''}
                    className="h-full w-full cursor-pointer object-cover"
                    onClick={() => openPreview(img.preview, img.name ?? '')}
                  />
                  <button
                    type="button"
                    onClick={() => removeAt(img.id)}
                    className="absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-[var(--ink)]/70 text-[var(--paper)] opacity-0 transition-opacity group-hover:opacity-100"
                  >
                    <CloseIcon className="h-2.5 w-2.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-[var(--line-subtle)] px-2.5 py-2">
          <div className="flex min-w-0 items-center gap-1">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              className="hidden"
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                for (const f of files) {
                  void addFile(f);
                }
                e.target.value = '';
              }}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              title={t('helper.attachImage', { defaultValue: 'Attach image' })}
              className="rounded-lg p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
            >
              <AttachIcon className="h-4 w-4" />
            </button>
            <HelperModelPicker
              providers={providers}
              apiKeys={apiKeys}
              verifyStatus={providerVerifyStatus}
              antigravityModels={antigravityModels}
              value={picked}
              onChange={onModelChange}
              onNavigateToProviders={
                onNavigateToProviders
                  ? () => {
                      onCloseRef.current();
                      onNavigateToProviders();
                    }
                  : undefined
              }
              onOpenChange={(isOpen) => {
                pickerOpenRef.current = isOpen;
                subPopoverOpenRef.current = isOpen || showHistory;
              }}
              placement="top-start"
            />
          </div>

          {isLoading ? (
            <Tip label={t('helper.stop')}>
              <button
                type="button"
                onClick={() => void stopResponse()}
                aria-label={t('helper.stop')}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--button-primary-bg)] text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)]"
              >
                <StopIcon className="h-3.5 w-3.5" />
              </button>
            </Tip>
          ) : (
            <Tip label={submitTip.label} shortcut={submitTip.shortcut}>
              <button
                type="button"
                onClick={handleSend}
                disabled={!canSend}
                aria-label={t('helper.send')}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--button-primary-bg)] text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:cursor-not-allowed disabled:opacity-40"
              >
                {isPreparingSend ? (
                  <LoaderIcon className="h-4 w-4 animate-spin" />
                ) : (
                  <SendIcon className="h-4 w-4" />
                )}
              </button>
            </Tip>
          )}
        </div>
      </div>
    </>
  );
}

interface FloatingAssistantPanelProps {
  triggerPos: FloatingPoint;
  viewport: ViewportSize;
  activeSessionId: string | null;
  onActiveSessionIdChange: (nextSessionId: string | null) => void;
  onClose: () => void;
  onNavigateToProviders?: () => void;
  triggerRef: React.RefObject<HTMLButtonElement | null>;
}

function FloatingAssistantPanel({
  triggerPos,
  viewport,
  activeSessionId,
  onActiveSessionIdChange,
  onClose,
  onNavigateToProviders,
  triggerRef,
}: FloatingAssistantPanelProps) {
  const { t } = useTranslation('settings');
  const { providers, apiKeys, providerVerifyStatus, projects, config } = useConfigData();
  const { addProject, patchProject } = useConfigActions();
  const helperDefaults = useHelperAgentModelDefaults();
  const [localOverride, setLocalOverride] = useState<{ providerId: string; model: string } | null>(null);
  const [resolvedHelperDir, setResolvedHelperDir] = useState<string>('');
  const panelRef = useRef<HTMLElement>(null);
  const subPopoverOpenRef = useRef(false);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const handleOutsidePress = (e: PointerEvent | MouseEvent) => {
      if (isInsideAssistantInteractiveLayer(e.target, panelRef.current, triggerRef.current)) {
        return;
      }
      if (subPopoverOpenRef.current) {
        return;
      }
      onCloseRef.current();
    };
    document.addEventListener('pointerdown', handleOutsidePress, true);
    document.addEventListener('mousedown', handleOutsidePress, true);
    return () => {
      document.removeEventListener('pointerdown', handleOutsidePress, true);
      document.removeEventListener('mousedown', handleOutsidePress, true);
    };
  }, [triggerRef]);
  const ensuringWorkspaceRef = useRef(false);
  const restoredInitialSessionRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => () => {
    mountedRef.current = false;
  }, []);

  const runtimeDetection = useRuntimeDetections();
  const antigravityCatalog = useAntigravityCatalog({
    detection: runtimeDetection.detections.antigravity,
    enabled: runtimeDetection.detections.antigravity.installed,
    onRedetect: runtimeDetection.retry,
  });

  const helperAgentDir = useMemo(() => {
    const helperProject = projects.find((p) => p.internal === true);
    return helperProject?.path ?? resolvedHelperDir;
  }, [projects, resolvedHelperDir]);

  const ensureWorkspaceReady = useCallback(async (): Promise<string | null> => {
    if (helperAgentDir) return helperAgentDir;
    if (ensuringWorkspaceRef.current) return null;
    ensuringWorkspaceRef.current = true;
    try {
      const project = await ensureSelfAwarenessWorkspace(projects, addProject, patchProject);
      if (project?.path && mountedRef.current) {
        setResolvedHelperDir(project.path);
        return project.path;
      }
      return project?.path ?? null;
    } finally {
      ensuringWorkspaceRef.current = false;
    }
  }, [helperAgentDir, projects, addProject, patchProject]);

  // Ensure internal self-awareness workspace and restore latest ATM Assistant session once.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const dir = helperAgentDir || (await ensureWorkspaceReady());
      if (cancelled || !dir || restoredInitialSessionRef.current) return;
      restoredInitialSessionRef.current = true;
      try {
        const sessions = await getSessions(dir);
        if (cancelled || sessions.length === 0) return;
        const preferredId = activeSessionId ?? loadSavedSessionId();
        const match = preferredId ? sessions.find((s) => s.id === preferredId) : undefined;
        const chosen = match ?? sessions[0];
        if (chosen && chosen.id !== activeSessionId) {
          if (isTauriEnvironment()) {
            await ensureSessionSidecar(chosen.id, dir, 'tab', ATM_ASSISTANT_TAB_ID).catch(() => undefined);
          }
          if (!cancelled) {
            onActiveSessionIdChange(chosen.id);
          }
        }
      } catch {
        // Ignore history lookup failures in dev/mock environments.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [helperAgentDir, ensureWorkspaceReady, activeSessionId, onActiveSessionIdChange]);

  const effectiveInitialProviderId = localOverride?.providerId ?? helperDefaults.initialProviderId;
  const effectiveInitialModel = localOverride?.model ?? helperDefaults.initialModel;

  const picked = useMemo(
    () =>
      resolveInitialHelperModel(
        providers,
        apiKeys,
        providerVerifyStatus,
        {
          providerId: effectiveInitialProviderId,
          model: effectiveInitialModel,
        },
        antigravityCatalog.models,
      ),
    [
      providers,
      apiKeys,
      providerVerifyStatus,
      effectiveInitialProviderId,
      effectiveInitialModel,
      antigravityCatalog.models,
    ],
  );

  const handleModelChange = useCallback(
    (providerId: string, model: string) => {
      setLocalOverride({ providerId, model });
      helperDefaults.onModelChange?.(providerId, model);
    },
    [helperDefaults],
  );

  const claimSessionOpeningTransition = useCallback(
    () => () => undefined,
    [],
  );

  const panelRect = useMemo(
    () => computeFloatingPanelPosition(triggerPos, viewport),
    [triggerPos, viewport],
  );

  const permissionMode: PermissionMode =
    (config?.defaultPermissionMode as PermissionMode | undefined) ?? 'fullAgency';

  return (
    <section
      ref={panelRef}
      role="dialog"
      aria-label={t('helper.title')}
      data-floating-assistant-panel
      style={{
        left: `${panelRect.left}px`,
        top: `${panelRect.top}px`,
        width: `${panelRect.width}px`,
        height: `${panelRect.height}px`,
      }}
      className="fixed z-40 flex flex-col overflow-hidden rounded-[var(--radius-xl)] border border-[var(--line-strong)] bg-[var(--paper-elevated)] shadow-xl"
    >
      <TabProvider
        tabId={ATM_ASSISTANT_TAB_ID}
        agentDir={helperAgentDir}
        sessionId={activeSessionId}
        isActive={true}
        onSessionIdChange={(nextId: string) => {
          onActiveSessionIdChange(nextId);
          return true;
        }}
        claimSessionOpeningTransition={claimSessionOpeningTransition}
      >
        <FloatingAssistantChatBody
          helperAgentDir={helperAgentDir}
          activeSessionId={activeSessionId}
          onActiveSessionIdChange={onActiveSessionIdChange}
          onClose={onClose}
          onNavigateToProviders={onNavigateToProviders}
          providers={providers}
          apiKeys={apiKeys}
          providerVerifyStatus={providerVerifyStatus}
          antigravityModels={antigravityCatalog.models}
          picked={picked}
          onModelChange={handleModelChange}
          permissionMode={permissionMode}
          ensureWorkspaceReady={ensureWorkspaceReady}
          subPopoverOpenRef={subPopoverOpenRef}
        />
      </TabProvider>
    </section>
  );
}

/**
 * Global floating ATM Assistant:
 * - Enlarged 56x56 card trigger with centered 36x36 official AgenTeam logo
 * - Free pointer drag with 5px click-vs-drag threshold, localStorage persistence & resize clamping
 * - Right-click context menu to hide (synced with Settings -> General toggle)
 * - In-panel persistent multi-turn conversation (never opens a new main Tab or sidebar employee)
 */
export function FloatingAssistant({
  visible = true,
  onHide,
  onNavigateToProviders,
}: FloatingAssistantProps) {
  const { t } = useTranslation('settings');
  const toast = useToastOptional();

  const [open, setOpen] = useState(false);
  const [viewport, setViewport] = useState<ViewportSize>(() => getViewportSize());
  const [ratio, setRatio] = useState<FloatingRatio>(() => loadSavedTriggerRatio());
  const [dragPosition, setDragPosition] = useState<FloatingPoint | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [contextMenuPos, setContextMenuPos] = useState<FloatingPoint | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(() => loadSavedSessionId());
  const triggerRef = useRef<HTMLButtonElement>(null);

  const position = useMemo(
    () => dragPosition ?? ratioToFloatingPosition(ratio, viewport),
    [dragPosition, ratio, viewport],
  );

  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);
  const suppressNextClickRef = useRef(false);
  const activeDragCleanupRef = useRef<(() => void) | null>(null);
  const positionRef = useRef(position);
  useEffect(() => {
    positionRef.current = position;
  }, [position]);

  useEffect(() => () => {
    activeDragCleanupRef.current?.();
    activeDragCleanupRef.current = null;
  }, []);

  const handleActiveSessionIdChange = useCallback((nextId: string | null) => {
    setActiveSessionId(nextId);
    saveSessionId(nextId);
  }, []);

  // Re-map normalized ratio to pixels whenever window resizes (fullscreen <-> windowed).
  useEffect(() => {
    const handleResize = () => {
      const nextViewport = getViewportSize();
      setViewport(nextViewport);
      setDragPosition((prev) => (prev ? clampFloatingTriggerPosition(prev, nextViewport) : null));
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // Dismiss context menu on outside click or Escape.
  useEffect(() => {
    if (!contextMenuPos) return;
    const handleDismiss = () => setContextMenuPos(null);
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setContextMenuPos(null);
    };
    window.addEventListener('mousedown', handleDismiss);
    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('mousedown', handleDismiss);
      window.removeEventListener('keydown', handleKey);
    };
  }, [contextMenuPos]);

  const handlePointerDown = useCallback((e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    setContextMenuPos(null);
    dragStateRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origX: positionRef.current.x,
      origY: positionRef.current.y,
      moved: false,
    };

    const handlePointerMove = (moveEvent: PointerEvent) => {
      const drag = dragStateRef.current;
      if (!drag || moveEvent.pointerId !== drag.pointerId) return;
      const dx = moveEvent.clientX - drag.startX;
      const dy = moveEvent.clientY - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) >= FLOATING_DRAG_THRESHOLD_PX) {
        drag.moved = true;
        setIsDragging(true);
      }
      if (drag.moved) {
        const clamped = clampFloatingTriggerPosition(
          { x: drag.origX + dx, y: drag.origY + dy },
          getViewportSize(),
        );
        positionRef.current = clamped;
        setDragPosition(clamped);
      }
    };

    const cleanupListeners = () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', finishDrag);
      window.removeEventListener('pointercancel', finishDrag);
      if (activeDragCleanupRef.current === cleanupListeners) {
        activeDragCleanupRef.current = null;
      }
    };

    const finishDrag = (endEvent: PointerEvent) => {
      const drag = dragStateRef.current;
      if (!drag || endEvent.pointerId !== drag.pointerId) return;
      cleanupListeners();
      dragStateRef.current = null;
      if (drag.moved) {
        suppressNextClickRef.current = true;
        window.setTimeout(() => {
          suppressNextClickRef.current = false;
        }, 0);
        const currentViewport = getViewportSize();
        const nextRatio = floatingPositionToRatio(positionRef.current, currentViewport);
        setRatio(nextRatio);
        setDragPosition(null);
        setIsDragging(false);
        saveTriggerRatio(nextRatio);
      }
    };

    activeDragCleanupRef.current?.();
    activeDragCleanupRef.current = cleanupListeners;
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', finishDrag);
    window.addEventListener('pointercancel', finishDrag);
  }, []);

  const handleTriggerClick = useCallback(() => {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    setContextMenuPos(null);
    setOpen((prev) => !prev);
  }, []);

  const handleContextMenu = useCallback((e: ReactMouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const vp = getViewportSize();
    const left = Math.min(
      Math.max(FLOATING_VIEWPORT_MARGIN, e.clientX),
      Math.max(FLOATING_VIEWPORT_MARGIN, vp.width - FLOATING_MENU_WIDTH - FLOATING_VIEWPORT_MARGIN),
    );
    const top = Math.min(
      Math.max(FLOATING_VIEWPORT_MARGIN, e.clientY),
      Math.max(FLOATING_VIEWPORT_MARGIN, vp.height - FLOATING_MENU_HEIGHT - FLOATING_VIEWPORT_MARGIN),
    );
    setContextMenuPos({ x: Math.round(left), y: Math.round(top) });
  }, []);

  const handleHideAssistant = useCallback(() => {
    setContextMenuPos(null);
    setOpen(false);
    if (!onHide) {
      toast?.info(t('helper.hiddenToast'));
      return;
    }
    void Promise.resolve(onHide())
      .then(() => {
        toast?.info(t('helper.hiddenToast'));
      })
      .catch(() => {
        toast?.error(t('general.saveFailedRetry'));
      });
  }, [onHide, toast, t]);

  if (!visible) {
    return null;
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-floating-assistant-trigger
        aria-label={t('helper.title')}
        title={t('helper.title')}
        onPointerDown={handlePointerDown}
        onClick={handleTriggerClick}
        onContextMenu={handleContextMenu}
        style={{
          left: `${position.x}px`,
          top: `${position.y}px`,
        }}
        className={`fixed z-30 flex h-14 w-14 select-none touch-none items-center justify-center rounded-2xl border border-[var(--line)] bg-[var(--paper-elevated)] shadow-md focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-border)] ${
          isDragging
            ? 'cursor-grabbing scale-[1.04] border-[var(--line-strong)] shadow-xl'
            : 'cursor-grab transition-all duration-200 hover:-translate-y-0.5 hover:scale-[1.03] hover:border-[var(--line-strong)] hover:shadow-lg'
        }`}
      >
        <span
          aria-hidden="true"
          className="absolute right-2 top-2 h-2 w-2 rounded-full bg-[var(--accent)] ring-2 ring-[var(--paper-elevated)]"
        />
        <img
          src={agenteamMark}
          alt=""
          aria-hidden="true"
          draggable={false}
          className="h-9 w-9 object-contain"
        />
      </button>

      {contextMenuPos && (
        <div
          role="menu"
          data-floating-assistant-context-menu
          onMouseDown={(e) => e.stopPropagation()}
          style={{
            left: `${contextMenuPos.x}px`,
            top: `${contextMenuPos.y}px`,
          }}
          className="fixed z-50 min-w-[168px] rounded-xl border border-[var(--line-strong)] bg-[var(--paper-elevated)] p-1 shadow-xl"
        >
          <button
            type="button"
            role="menuitem"
            onClick={handleHideAssistant}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)]"
          >
            <EyeOffIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
            <span>{t('helper.hideAction')}</span>
          </button>
        </div>
      )}

      {open && (
        <FloatingAssistantPanel
          triggerPos={position}
          viewport={viewport}
          activeSessionId={activeSessionId}
          onActiveSessionIdChange={handleActiveSessionIdChange}
          onClose={() => setOpen(false)}
          onNavigateToProviders={onNavigateToProviders}
          triggerRef={triggerRef}
        />
      )}
    </>
  );
}

export default FloatingAssistant;
