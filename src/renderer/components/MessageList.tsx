import { LiteratureCards } from '@/features/literature/LiteratureHost';
import type { AskUserQuestionAnswers } from '../../shared/types/askUserQuestion';
import {
  AlertIcon,
  SuccessIcon,
  CloseIcon,
} from '@/components/icons';
import AnimatedBrandMark from '@/components/AnimatedBrandMark';
import React, {
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  useLayoutEffect,
  useRef,
} from 'react';
import { Virtuoso } from 'react-virtuoso';
import type { ListItem, SizeFunction, VirtuosoHandle } from 'react-virtuoso';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { citationScope, createWebSearchCitationIndex } from '@/utils/webSearchCitations';
import { silentReplyDisplay } from '@/utils/chatTimelineRows';
import type { CitationSources } from '@/utils/runtimeCitations';
import Message from '@/components/Message';
import {
  PermissionPrompt,
  type PermissionRequest,
} from '@/components/PermissionPrompt';
import {
  AskUserQuestionPrompt,
  type AskUserQuestionRequest,
} from '@/components/AskUserQuestionPrompt';
import { ExitPlanModePrompt } from '@/components/ExitPlanModePrompt';
import type { ExitPlanModeRequest } from '../../shared/types/planMode';
import type { Message as MessageType } from '@/types/chat';
import type { SessionState, SystemNotice } from '@/context/TabContext';
import { useTabStreamingStore } from '@/context/TabContext';
import type { TabStreamingStore } from '@/context/tabStreamingStore';
import {
  ChatRowLayoutProvider,
  type RowLayoutChangeReason,
} from '@/context/ChatRowLayoutContext';
import { MessageListPresentationContext } from '@/context/MessageListPresentationContext';
import type { RowLayoutContract } from '@/utils/chatRowLayout';
import { useChatViewportDiagnostics } from '@/hooks/useChatViewportDiagnostics';
import { useChatScrollDebugProbe } from '@/hooks/useChatScrollDebugProbe';
import { useChatFollowMotion } from '@/hooks/useChatFollowMotion';
import {
  useImDeliveryReceipts,
  type ImDeliveryReceipt,
} from '@/hooks/useImDeliveryReceipts';
import { resolveChatBottomSpacerPx } from '@/utils/chatBottomSpacer';
import type { MainWindowPresentation } from '@/utils/mainWindowPresentation';

function formatElapsedTime(totalSeconds: number, t: TFunction<'chat'>): string {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0)
    return t('shell.messageList.elapsed.hms', { hours, minutes, seconds });
  if (minutes > 0)
    return t('shell.messageList.elapsed.ms', { minutes, seconds });
  return t('shell.messageList.elapsed.seconds', { seconds });
}

interface MessageListProps {
  messages: readonly MessageType[];
  streamingMessage: MessageType | null;
  /** Low-frequency streaming tail id when streaming deltas come from TabStreamingStore (ISS-016 P1-2). */
  streamingMessageId?: string | null;
  /** Optional explicit streaming store override (defaults to TabStreamingStoreContext). */
  streamingStore?: TabStreamingStore | null;
  isLoading: boolean;
  getQueryElapsedSeconds?: () => number;
  sessionId?: string | null;
  /**
   * Whether this Tab is currently visible. When `false`, the host wraps this
   * subtree in `content-visibility: hidden`, which lets WebKit defer/skip
   * descendant layout. Virtuoso's ResizeObserver can then fire with zero or
   * stale geometry and erroneously emit `atBottomStateChange(false)` —
   * corrupting the follow-state machine. We use this flag to (a) ignore
   * those bogus measurements and (b) re-pin scroll to bottom on re-activation
   * if we were following before the tab went hidden.
   */
  isActive?: boolean;
  /** Native shown/not-minimized generation; focus is intentionally excluded. */
  windowPresentation?: MainWindowPresentation;
  /** Commits the single list-admission edge to the Chat scroll owner. */
  onViewportAdmissionChanged?: (
    admitted: boolean,
    presentationGeneration: number,
  ) => void;
  /** Publishes committed rows for startup handoff and pending scroll anchors. */
  onItemsRendered?: (messages: readonly MessageType[]) => void;
  /** Hides only a known-wrong intermediate recovery position. */
  isViewportRecoveryFenced?: boolean;
  // Pagination: Virtuoso maintains the visible scroll position across
  // prepended items by the absolute index of data[0]. Default 0 = no pagination.
  firstItemIndex?: number;
  heightEstimateSeed?: number[];
  visibleHistory?: readonly MessageType[];
  layoutByMessageId?: ReadonlyMap<string, RowLayoutContract>;
  /** Fires when Virtuoso reaches the top — time to load an older page. */
  onLoadOlder?: () => void;
  olderPageFailed?: boolean;
  onPrefetchOlder?: () => void;
  onCancelOlder?: () => void;
  virtuosoRef: React.RefObject<VirtuosoHandle | null>;
  onScrollerRef?: (el: HTMLElement | Window | null) => void;
  followEnabledRef: React.MutableRefObject<boolean | 'force'>;
  /** Drives the session-switch scroll pin — goes through the hook so grace/degrade state stays consistent. */
  scrollToBottom: (behavior?: 'smooth' | 'auto') => void;
  handleAtBottomChange: (atBottom: boolean) => void;
  onRowLayoutChanged?: (
    messageId: string,
    reason: RowLayoutChangeReason,
  ) => void;
  pendingPermission?: PermissionRequest | null;
  onPermissionDecision?: (
    requestId: string,
    decision: 'deny' | 'allow_once' | 'always_allow',
    optionId?: string,
  ) => void | Promise<void>;
  pendingAskUserQuestion?: AskUserQuestionRequest | null;
  onAskUserQuestionSubmit?: (
    requestId: string,
    answers: AskUserQuestionAnswers,
  ) => void | Promise<void>;
  onAskUserQuestionCancel?: (requestId: string) => void | Promise<void>;
  pendingExitPlanMode?: ExitPlanModeRequest | null;
  onExitPlanModeApprove?: () => void;
  onExitPlanModeReject?: (feedback?: string) => void;
  systemStatus?: string | null;
  systemNotice?: SystemNotice | null;
  onDismissSystemNotice?: () => void;
  isStreaming?: boolean;
  /**
   * (issue #174) Pulled in so the loading footer can swap the random
   * "苦思冥想中…" thinking line for an explicit "AI 启动中…" hint while the
   * SDK subprocess is alive but system_init hasn't arrived. Without this
   * the user can't tell whether the long wait is startup or actual work.
   */
  sessionState?: SessionState;
  onRewind?: (messageId: string) => void;
  onRetry?: (assistantMessageId: string) => void;
  onFork?: (assistantMessageId: string) => void;
  onQuote?: (message: MessageType) => void;
  onPromoteToMatter?: (message: MessageType) => void;
  onJumpToMessage?: (messageId: string) => void;
  onDeleteFailedMessage?: (messageId: string) => void;
  conversationOperations?: 'builtin' | 'codex' | 'dsh';
  /** Stable projection of persisted native root-turn anchors for user-row eligibility. */
  rewindableUserMessageIds?: ReadonlySet<string>;
  bottomSpacerPx?: number;
  /** Read-only content above the first row (earlier continuation segments). */
  headerSlot?: React.ReactNode;
}

interface MessageActionContext {
  citationSources: ReadonlyMap<string, CitationSources>;
  conversationOperations: 'builtin' | 'codex' | 'dsh';
  rewindableUserMessageIds: ReadonlySet<string>;
  onRewind?: (messageId: string) => void;
  onFork?: (assistantMessageId: string) => void;
  onQuote?: (message: MessageType) => void;
  onPromoteToMatter?: (message: MessageType) => void;
  onJumpToMessage?: (messageId: string) => void;
  onDeleteFailedMessage?: (messageId: string) => void;
}

const noopRowLayoutChanged = (
  _messageId: string,
  _reason: RowLayoutChangeReason,
) => {};
const STATUS_ROW_HEIGHT_PX = 30;
const EMPTY_MESSAGE_ID_SET: ReadonlySet<string> = new Set();
const EMPTY_MESSAGES: readonly MessageType[] = [];
const noQueryElapsedSeconds = () => 0;
const DEFAULT_WINDOW_PRESENTATION: MainWindowPresentation = {
  surfaceAvailable: true,
  generation: 0,
};
const noopViewportAdmissionChanged = (
  _admitted: boolean,
  _presentationGeneration: number,
) => {};
const noopItemsRendered = () => {};

function hasTurnProcessBlocks(
  message: MessageType | null | undefined,
  isLoading: boolean,
): boolean {
  if (!message || message.role !== 'assistant' || typeof message.content === 'string') {
    return false;
  }
  if (silentReplyDisplay(message, isLoading) !== null) {
    return false;
  }
  return message.content.some(
    (block) =>
      block.type === 'thinking' ||
      block.type === 'tool_use' ||
      block.type === 'server_tool_use',
  );
}

function isLargeRowShrink(reason: RowLayoutChangeReason): boolean {
  return (
    reason === 'process-row-collapse' ||
    reason === 'user-message-collapse-measured'
  );
}

function isRowExpansion(reason: RowLayoutChangeReason): boolean {
  return (
    reason === 'process-row-expand' ||
    reason === 'user-message-expand' ||
    reason === 'block-group-expand' ||
    reason === 'expandable-container-expand'
  );
}

/** Resolve dynamic system status keys (e.g., api_retry:2:5 → human-readable) */
function resolveSystemStatus(status: string, t: TFunction<'chat'>): string {
  if (status === 'compacting' || status === 'rewinding') {
    return t(`shell.messageList.systemStatus.${status}`);
  }
  // API retry: "api_retry:{attempt}:{maxAttempts}"
  if (status.startsWith('api_retry:')) {
    const parts = status.split(':');
    const attempt = parts[1] || '1';
    const max = parts[2] || '?';
    return t('shell.messageList.systemStatus.apiRetry', { attempt, max });
  }
  return status;
}

const StatusTimer = memo(function StatusTimer({
  message,
  getElapsedSeconds,
}: {
  message: string;
  getElapsedSeconds: () => number;
}) {
  const { t } = useTranslation('chat');
  const canPresent = useContext(MessageListPresentationContext);
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!canPresent) return () => {};
      const id = setInterval(onStoreChange, 1000);
    return () => clearInterval(id);
    },
    [canPresent],
  );
  // The Tab clock keeps advancing without a timer. Re-subscription samples its
  // current value on restore; hidden snapshots never keep a polling loop alive.
  const elapsedSeconds = useSyncExternalStore(subscribe, getElapsedSeconds);
  const elapsedText =
    elapsedSeconds > 0 ? formatElapsedTime(elapsedSeconds, t) : null;
  const displayText = elapsedText ? `${message} (${elapsedText})` : message;
  return (
    <div
      data-chat-status-row=""
      className="flex items-center gap-2 overflow-hidden py-1 text-sm text-[var(--ink-muted)]"
      style={{ height: STATUS_ROW_HEIGHT_PX }}
      title={displayText}
    >
      {/* Retire the animated node, preserving its slot. Chromium can defer a
          class/style removal inside content-visibility:hidden, retaining the
          old CSS animation until the subtree becomes renderable again. */}
      <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center" aria-hidden="true">
        {canPresent && <AnimatedBrandMark size="sm" animated={true} />}
      </span>
      <span className="min-w-0 truncate tabular-nums">{displayText}</span>
    </div>
  );
});

const InteractionWaitingStatus = memo(function InteractionWaitingStatus({
  message,
}: {
  message: string;
}) {
  return (
    <div
      data-chat-status-row=""
      data-chat-waiting-for-interaction=""
      className="flex items-center gap-2 overflow-hidden py-1.5 text-xs text-[var(--ink-muted)]"
      style={{ height: STATUS_ROW_HEIGHT_PX }}
      title={message}
    >
      <span
        className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent-warm)]"
        aria-hidden="true"
      />
      <span className="min-w-0 truncate">{message}</span>
    </div>
  );
});

const SystemNoticeRow = memo(function SystemNoticeRow({
  notice,
  onDismiss,
}: {
  notice: SystemNotice;
  onDismiss?: () => void;
}) {
  const { t } = useTranslation('chat');
  const isError = notice.level === 'error';
  const isWarning = notice.level === 'warning';
  const Icon = isError || isWarning ? AlertIcon : SuccessIcon;
  return (
    <div className="flex items-center gap-2 py-1.5 text-xs text-[var(--ink-muted)]">
      <Icon className={`h-3 w-3 flex-shrink-0 ${isError ? 'text-[var(--error)]' : isWarning ? 'text-[var(--ink-muted)]' : 'text-[var(--success)]'}`} />
      <span className="flex-1">{notice.message}</span>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          className="rounded p-0.5 text-[var(--ink-subtle)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink-muted)]"
          title={t('shell.common.close')}
        >
          <CloseIcon className="h-3 w-3" />
        </button>
      )}
    </div>
  );
});

function hasExitPlanModeTool(message: MessageType): boolean {
  if (message.role !== 'assistant' || typeof message.content === 'string')
    return false;
  return message.content.some(
    (block) =>
      (block.type === 'tool_use' || block.type === 'server_tool_use') &&
      block.tool?.name === 'ExitPlanMode',
  );
}

// ── Virtuoso Footer — dynamic values arrive through the existing list context ──
// Must NOT be recreated on every render (inline arrow in `components` causes Virtuoso
// to remount the footer, resetting StatusTimer and forcing extra remeasurement).
type FooterProps = {
  pendingPermission?: PermissionRequest | null;
  onPermissionDecision?: (
    requestId: string,
    decision: 'deny' | 'allow_once' | 'always_allow',
    optionId?: string,
  ) => void | Promise<void>;
  pendingAskUserQuestion?: AskUserQuestionRequest | null;
  onAskUserQuestionSubmit?: (
    requestId: string,
    answers: AskUserQuestionAnswers,
  ) => void;
  onAskUserQuestionCancel?: (requestId: string) => void;
  showStatus: boolean;
  waitingForInteraction: boolean;
  statusMessage: string;
  getQueryElapsedSeconds: () => number;
  systemNotice?: SystemNotice | null;
  onDismissSystemNotice?: () => void;
  bottomSpacerPx?: number;
};

/**
 * Per-row inputs that change over the life of the list. They reach the stable
 * `itemContent` through Virtuoso's context so every visible row re-renders with
 * the values of the same commit (a ref mirrored in an effect would be one commit
 * stale for rows rendered in that commit).
 */
interface MessageRowContext {
  /** Session identity for scoping StreamingMessageRow retained state without cross-session bleed. */
  sessionId: string | null | undefined;
  /** Id rather than the object: the streaming message changes every reveal tick. */
  streamingMessageId: string | null;
  /** External store subscribed only by the leaf streaming row so MessageList stays memoized. */
  streamingStore: TabStreamingStore | null;
  hasPendingExitPlanMode: boolean;
  isLoading: boolean;
  getQueryElapsedSeconds: () => number;
  exitPlanModeAnchorId: string | null;
  exitPlanModeSlot: React.ReactNode;
  layoutByMessageId: ReadonlyMap<string, RowLayoutContract> | undefined;
  imDeliveryReceiptsByMessageId: ReadonlyMap<string, readonly ImDeliveryReceipt[]>;
  onRetryImDelivery: (messageId: string, channelId: string) => Promise<void>;
}

const noopStreamingSubscribe = () => () => {};
const getNullLiveStreamingMessage = (): MessageType | null => null;

function hasRenderableStreamingContent(message: MessageType | null | undefined): boolean {
  if (!message) return false;
  if (typeof message.content === 'string') return message.content.length > 0;
  if (Array.isArray(message.content)) return message.content.length > 0;
  return false;
}

function createRetainedStreamingSelector(sessionScope?: string | null) {
  let lastNonEmpty: MessageType | null = null;
  return (liveMessage: MessageType | null, fallbackMessage: MessageType): MessageType => {
    void sessionScope;
    if (liveMessage && liveMessage.id === fallbackMessage.id) {
      if (hasRenderableStreamingContent(liveMessage)) {
        lastNonEmpty = liveMessage;
      }
      return liveMessage;
    }
    // Transition window (e.g. turn/tool segment boundary): streamingStore already
    // holds a live snapshot while fallbackMessage is still an empty placeholder.
    // Never collapse the rendered streaming row back to empty content.
    if (
      liveMessage &&
      hasRenderableStreamingContent(liveMessage) &&
      !hasRenderableStreamingContent(fallbackMessage)
    ) {
      lastNonEmpty = liveMessage;
      return liveMessage;
    }
    if (
      liveMessage !== null &&
      lastNonEmpty &&
      !hasRenderableStreamingContent(fallbackMessage)
    ) {
      return lastNonEmpty;
    }
    lastNonEmpty = null;
    return fallbackMessage;
  };
}

function createStableStreamingCitationSelector(sessionScope?: string | null) {
  let previousHistoryScope: CitationSources | undefined;
  let previousFingerprint = '';
  let previousResult: CitationSources | undefined;

  return (
    historyScope: CitationSources | undefined,
    tailScope: CitationSources | undefined,
  ): CitationSources | undefined => {
    void sessionScope;
    if (!tailScope || !tailScope.size) {
      previousHistoryScope = historyScope;
      previousFingerprint = '';
      previousResult = historyScope;
      return historyScope;
    }

    let fingerprint = '';
    for (const [id, source] of tailScope) {
      fingerprint += `${id}\0${source?.url ?? ''}\0${source?.title ?? ''}\n`;
    }

    if (
      previousHistoryScope === historyScope &&
      previousFingerprint === fingerprint &&
      previousResult !== undefined
    ) {
      return previousResult;
    }

    let next: CitationSources;
    if (!historyScope) {
      next = tailScope;
    } else {
      const merged = new Map(historyScope);
      for (const [id, source] of tailScope) {
        const prior = historyScope.get(id);
        merged.set(
          id,
          !historyScope.has(id) ||
            (prior && source && prior.url === source.url && prior.title === source.title)
            ? source
            : null,
        );
      }
      next = merged;
    }

    previousHistoryScope = historyScope;
    previousFingerprint = fingerprint;
    previousResult = next;
    return next;
  };
}

export const StreamingMessageRow = memo(function StreamingMessageRow({
  sessionId,
  fallbackMessage,
  streamingStore,
  historyCitationSources,
  isLoading,
  getQueryElapsedSeconds,
  canRewind,
  canFork,
  onRewind,
  onRetry,
  onFork,
  onQuote,
  onPromoteToMatter,
  onJumpToMessage,
  onDeleteFailedMessage,
  imDeliveryReceipts,
  onRetryImDelivery,
  hasPendingExitPlanMode,
  exitPlanModeAnchorId,
  exitPlanModeSlot,
  initialUserCollapsed,
}: {
  sessionId?: string | null;
  fallbackMessage: MessageType;
  streamingStore: TabStreamingStore;
  historyCitationSources: ReadonlyMap<string, CitationSources>;
  isLoading: boolean;
  getQueryElapsedSeconds?: () => number;
  canRewind: boolean;
  canFork: boolean;
  onRewind?: (messageId: string) => void;
  onRetry?: (assistantMessageId: string) => void;
  onFork?: (assistantMessageId: string) => void;
  onQuote?: (message: MessageType) => void;
  onPromoteToMatter?: (message: MessageType) => void;
  onJumpToMessage?: (messageId: string) => void;
  onDeleteFailedMessage?: (messageId: string) => void;
  imDeliveryReceipts?: readonly ImDeliveryReceipt[];
  onRetryImDelivery?: (messageId: string, channelId: string) => Promise<void>;
  hasPendingExitPlanMode: boolean;
  exitPlanModeAnchorId: string | null;
  exitPlanModeSlot: React.ReactNode;
  initialUserCollapsed: boolean;
}) {
  const liveMessage = useSyncExternalStore(
    streamingStore ? streamingStore.subscribe : noopStreamingSubscribe,
    streamingStore ? streamingStore.getSnapshot : getNullLiveStreamingMessage,
    streamingStore ? streamingStore.getSnapshot : getNullLiveStreamingMessage,
  );
  // Session-scoped selector prevents height collapse across liveMessage/fallback
  // id transition windows while guaranteeing zero cross-session bleed on switch.
  const selectResolvedMessage = useMemo(
    () => createRetainedStreamingSelector(sessionId),
    [sessionId],
  );
  const resolvedMessage = selectResolvedMessage(liveMessage, fallbackMessage);

  const indexRowCitations = useMemo(() => createWebSearchCitationIndex(), []);
  const selectStableCitations = useMemo(
    () => createStableStreamingCitationSelector(sessionId),
    [sessionId],
  );
  const resolvedCitationSources = useMemo(() => {
    const scope = citationScope(resolvedMessage);
    const historyScope = historyCitationSources.get(scope);
    const tailMap = indexRowCitations([resolvedMessage]);
    const tailScope = tailMap.get(scope);
    return selectStableCitations(historyScope, tailScope);
  }, [historyCitationSources, indexRowCitations, resolvedMessage, selectStableCitations]);

  if (silentReplyDisplay(resolvedMessage, isLoading) === 'hidden') {
    return null;
  }

  const showExitPlanModeSlot =
    resolvedMessage.id === exitPlanModeAnchorId ||
    (hasPendingExitPlanMode && hasExitPlanModeTool(resolvedMessage));

  return (
    <Message
      message={resolvedMessage}
      citationSources={resolvedCitationSources}
      isLoading={isLoading}
      getQueryElapsedSeconds={getQueryElapsedSeconds}
      onRewind={canRewind ? onRewind : undefined}
      onRetry={onRetry}
      onFork={canFork ? onFork : undefined}
      onQuote={onQuote}
      onPromoteToMatter={onPromoteToMatter}
      onJumpToMessage={onJumpToMessage}
      onDeleteFailedMessage={onDeleteFailedMessage}
      imDeliveryReceipts={imDeliveryReceipts}
      onRetryImDelivery={imDeliveryReceipts ? onRetryImDelivery : undefined}
      exitPlanModeSlot={showExitPlanModeSlot ? exitPlanModeSlot : undefined}
      initialUserCollapsed={initialUserCollapsed}
    />
  );
});

interface MessageListContext extends MessageActionContext {
  rows: MessageRowContext;
  footer: FooterProps;
  header: React.ReactNode;
}

/** What Virtuoso receives; frozen to the last committed visible state while hidden. */
interface VirtuosoSnapshot {
  data: readonly MessageType[];
  firstItemIndex: number | undefined;
  heightEstimateSeed?: number[];
  context: MessageListContext;
}

const VirtuosoFooter = memo(function VirtuosoFooter({
  pendingPermission,
  onPermissionDecision,
  pendingAskUserQuestion,
  onAskUserQuestionSubmit,
  onAskUserQuestionCancel,
  showStatus,
  waitingForInteraction,
  statusMessage,
  getQueryElapsedSeconds,
  systemNotice,
  onDismissSystemNotice,
  bottomSpacerPx,
}: FooterProps) {
  const spacerHeight = resolveChatBottomSpacerPx(bottomSpacerPx);
  return (
    <div className="w-full px-4">
      <div className="mx-auto w-full max-w-3xl">
        <LiteratureCards />
        {pendingPermission && onPermissionDecision && (
        <div className="py-2">
          <PermissionPrompt
            key={pendingPermission.requestId}
            request={pendingPermission}
            onDecision={onPermissionDecision}
          />
        </div>
      )}
      {pendingAskUserQuestion &&
        onAskUserQuestionSubmit &&
        onAskUserQuestionCancel && (
          <div className="py-2">
            <AskUserQuestionPrompt
              key={pendingAskUserQuestion.requestId}
              request={pendingAskUserQuestion}
              onSubmit={onAskUserQuestionSubmit}
              onCancel={onAskUserQuestionCancel}
            />
          </div>
        )}
      {showStatus &&
        (waitingForInteraction ? (
          <InteractionWaitingStatus message={statusMessage} />
        ) : (
          <StatusTimer
            message={statusMessage}
            getElapsedSeconds={getQueryElapsedSeconds}
          />
        ))}
      {!showStatus && systemNotice && (
        <SystemNoticeRow
          notice={systemNotice}
          onDismiss={onDismissSystemNotice}
        />
      )}
      {/* Footer spacer follows the measured floating input stack. The extra
          clearance in resolveChatBottomSpacerPx keeps both the status row and
          streaming tail comfortably above the composer without moving either
          out of Virtuoso's scroll geometry. */}
      <div
        data-chat-footer-spacer=""
        style={{ height: spacerHeight }}
        aria-hidden="true"
      />
      </div>
    </div>
  );
});

// Virtuoso renders this as a component type. Dynamic footer values belong in
// context, not in a function factory that remounts prompts and the status row.
function MessageListFooter({ context }: { context?: MessageListContext }) {
  return context ? <VirtuosoFooter {...context.footer} /> : null;
}
function MessageListHeader({ context }: { context?: MessageListContext }) {
  return context?.header ? (
    <div className="w-full px-4">
      <div className="mx-auto w-full max-w-3xl">{context.header}</div>
    </div>
  ) : null;
}
const VIRTUOSO_COMPONENTS = { Header: MessageListHeader, Footer: MessageListFooter };

// ── No custom Scroller/List components ──
// Tested: custom Scroller (py-3 padding) and List (mx-auto max-w-3xl) break Virtuoso's
// internal height tracking — scrollHeight diverges from totalListHeight by 12,000+ px,
// causing phantom repeated content. Styling is applied inside itemContent instead.

const MessageList = memo(function MessageList({
  messages,
  streamingMessage,
  streamingMessageId: streamingMessageIdProp,
  streamingStore: streamingStoreProp,
  isLoading,
  getQueryElapsedSeconds = noQueryElapsedSeconds,
  sessionId,
  isActive = true,
  windowPresentation = DEFAULT_WINDOW_PRESENTATION,
  onViewportAdmissionChanged = noopViewportAdmissionChanged,
  onItemsRendered = noopItemsRendered,
  isViewportRecoveryFenced = false,
  firstItemIndex,
  heightEstimateSeed,
  visibleHistory,
  layoutByMessageId,
  onLoadOlder,
  olderPageFailed,
  onPrefetchOlder,
  onCancelOlder,
  virtuosoRef,
  onScrollerRef,
  followEnabledRef,
  scrollToBottom,
  handleAtBottomChange,
  onRowLayoutChanged,
  pendingPermission,
  onPermissionDecision,
  pendingAskUserQuestion,
  onAskUserQuestionSubmit,
  onAskUserQuestionCancel,
  pendingExitPlanMode,
  onExitPlanModeApprove,
  onExitPlanModeReject,
  systemStatus,
  systemNotice,
  onDismissSystemNotice,
  isStreaming,
  sessionState,
  onRewind,
  onRetry,
  onFork,
  onQuote,
  onPromoteToMatter,
  onJumpToMessage,
  onDeleteFailedMessage,
  conversationOperations = 'builtin',
  rewindableUserMessageIds,
  bottomSpacerPx,
  headerSlot = null,
}: MessageListProps) {
  const { t } = useTranslation('chat');
  const contextStreamingStore = useTabStreamingStore();
  const effectiveStreamingStore = streamingStoreProp ?? contextStreamingStore;
  const viewportRootRef = useRef<HTMLDivElement>(null);
  const [readyPresentationGeneration, setReadyPresentationGeneration] =
    useState<number | null>(
      windowPresentation.surfaceAvailable && windowPresentation.generation === 0
        ? 0
        : null,
    );
  useLayoutEffect(() => {
    if (
      !isActive ||
      !windowPresentation.surfaceAvailable ||
      readyPresentationGeneration === windowPresentation.generation
    )
      return;
    const viewport = viewportRootRef.current;
    if (!viewport) return;
    let disposed = false;
    const commitIfUsable = (width: number, height: number) => {
      if (disposed || width <= 0 || height <= 0) return;
      setReadyPresentationGeneration(windowPresentation.generation);
    };
    if (typeof ResizeObserver === 'undefined') {
      const rect = viewport.getBoundingClientRect();
      commitIfUsable(rect.width, rect.height);
      return;
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      commitIfUsable(entry.contentRect.width, entry.contentRect.height);
    });
    observer.observe(viewport);
    return () => {
      disposed = true;
      observer.disconnect();
    };
  }, [isActive, readyPresentationGeneration, windowPresentation]);
  const canLayoutVirtualList =
    isActive &&
    windowPresentation.surfaceAvailable &&
    readyPresentationGeneration === windowPresentation.generation;
  useLayoutEffect(() => {
    onViewportAdmissionChanged(
      canLayoutVirtualList,
      windowPresentation.generation,
    );
  }, [
    canLayoutVirtualList,
    onViewportAdmissionChanged,
    windowPresentation.generation,
  ]);
  const liveHeightEstimateSeed =
    heightEstimateSeed?.length === messages.length
      ? heightEstimateSeed
      : undefined;

  // One plain status line; the product does not inject flavour text here.
  const streamingStatusMessage = t('shell.messageList.thinking');

  // ExitPlanMode
  const exitPlanModeAnchorId = useMemo(() => {
    if (!pendingExitPlanMode) return null;
    if (streamingMessage && hasExitPlanModeTool(streamingMessage))
      return streamingMessage.id;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (hasExitPlanModeTool(messages[i])) return messages[i].id;
    }
    return null;
  }, [pendingExitPlanMode, streamingMessage, messages]);
  const exitPlanModeSlot = useMemo(() => {
    if (!pendingExitPlanMode || !onExitPlanModeApprove || !onExitPlanModeReject)
      return undefined;
    return (
      <div className="py-2">
        <ExitPlanModePrompt
          key={pendingExitPlanMode.requestId}
          request={pendingExitPlanMode}
          onApprove={onExitPlanModeApprove}
          onReject={onExitPlanModeReject}
        />
      </div>
    );
  }, [pendingExitPlanMode, onExitPlanModeApprove, onExitPlanModeReject]);

  const streamingMessageId = streamingMessageIdProp ?? streamingMessage?.id ?? null;

  const propStreamingMsg = useMemo(() => {
    if (streamingMessage) return streamingMessage;
    if (!streamingMessageId) return null;
    return messages.find((m) => m.id === streamingMessageId) ?? null;
  }, [streamingMessage, streamingMessageId, messages]);

  const getHasStoreTurnProcess = useCallback(() => {
    if (!isLoading || !effectiveStreamingStore) return false;
    const live = effectiveStreamingStore.getSnapshot();
    if (!live) return false;
    // Align with createRetainedStreamingSelector: when the fallback streaming
    // row exists as an empty placeholder for a transitioning id while the store
    // still holds a renderable snapshot, that retained snapshot renders the
    // TurnProcessHeader, so keep the bottom StatusTimer hidden to avoid overlap.
    const liveMatchesOrRetained =
      !streamingMessageId ||
      live.id === streamingMessageId ||
      (propStreamingMsg !== null &&
        !hasRenderableStreamingContent(propStreamingMsg) &&
        hasRenderableStreamingContent(live));
    if (!liveMatchesOrRetained) return false;
    return hasTurnProcessBlocks(live, isLoading);
  }, [isLoading, effectiveStreamingStore, streamingMessageId, propStreamingMsg]);

  const hasStoreTurnProcess = useSyncExternalStore(
    isLoading && effectiveStreamingStore ? effectiveStreamingStore.subscribe : noopStreamingSubscribe,
    getHasStoreTurnProcess,
    getHasStoreTurnProcess,
  );

  const hasStreamingTurnProcess =
    isLoading &&
    (hasStoreTurnProcess || hasTurnProcessBlocks(propStreamingMsg, isLoading));

  const waitingForInteraction = Boolean(
    pendingPermission ||
      pendingAskUserQuestion ||
      (pendingExitPlanMode && pendingExitPlanMode.resolved === undefined),
  );
  const showStatus =
    waitingForInteraction ||
    Boolean(systemStatus) ||
    (isLoading && !hasStreamingTurnProcess);
  // (issue #174) During 'starting' the SDK subprocess is alive but hasn't
  // sent system_init — the generic "思考中…" line would falsely imply the
  // model is already thinking. Surface a startup-specific hint instead.
  // systemStatus (e.g. compacting / api_retry) still wins because it carries
  // a more specific signal that overrides both starting and the generic
  // thinking line.
  const statusMessage = waitingForInteraction
    ? t('shell.messageList.waitingForInteraction')
    : systemStatus
      ? resolveSystemStatus(systemStatus, t)
      : sessionState === 'starting'
        ? t('shell.messageList.starting')
        : streamingStatusMessage;

  // Scroll to bottom after session load / switch. Runs synchronously before
  // the next paint so there's no visible top→bottom jump when the new session's
  // data prop arrives — critical now that Virtuoso stays mounted across switches
  // (see the note below about removing `key={sessionId}`). Routes through the hook's
  // scrollToBottom('auto') so the force/grace/auto-degrade state machine stays in one
  // place — writing `followEnabledRef.current = 'force'` inline would leak force into
  // subsequent content changes without the safety timer.
  const lastScrolledSessionRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    // Never drive Virtuoso while hidden (content-visibility:hidden → stale geometry,
    // same cache-poisoning class as the data freeze below). If the session changed
    // while inactive, defer the pin: leaving lastScrolledSessionRef unset means this
    // effect re-fires and pins once isActive flips true.
    if (!canLayoutVirtualList) return;
    if (!sessionId || sessionId === lastScrolledSessionRef.current) return;
    if (messages.length === 0) return;
    lastScrolledSessionRef.current = sessionId;
    scrollToBottom('auto');
  }, [canLayoutVirtualList, sessionId, messages.length, scrollToBottom]);

  const guardedAtBottomChange = useCallback(
    (atBottom: boolean) => {
      if (!canLayoutVirtualList) return;
      handleAtBottomChange(atBottom);
    },
    [canLayoutVirtualList, handleAtBottomChange],
  );

  const [debugScroller, setDebugScroller] = useState<HTMLElement | null>(null);
  const alignFollowingViewport = useChatFollowMotion({
    scroller: debugScroller,
    virtuosoRef,
    followEnabledRef,
    admitted: canLayoutVirtualList,
    recoveryFenced: isViewportRecoveryFenced,
    sessionId,
    presentationGeneration: windowPresentation.generation,
  });

  // ── Stable callbacks read the latest props through refs synced after commit ──
  // (Row render inputs go through Virtuoso context instead; see MessageRowContext.)
  const retryAvailable = !!onRetry;
  const onRetryRef = useRef(onRetry);
  useLayoutEffect(() => { onRetryRef.current = onRetry; }, [onRetry]);
  // Virtual history rows and Message are memoized. Pass a stable forwarding
  // callback so a later model/effort selection is read at click time.
  const handleRetry = useCallback((messageId: string) => onRetryRef.current?.(messageId), []);
  const onRowLayoutChangedRef = useRef(
    onRowLayoutChanged ?? noopRowLayoutChanged,
  );
  useLayoutEffect(() => {
    onRowLayoutChangedRef.current = onRowLayoutChanged ?? noopRowLayoutChanged;
  }, [onRowLayoutChanged]);
  // Read by Virtuoso's ResizeObserver callback, which runs after layout effects,
  // so a layout-effect sync fences hidden geometry from the same commit onward.
  const isItemMeasurementActiveRef = useRef(canLayoutVirtualList);
  useLayoutEffect(() => {
    isItemMeasurementActiveRef.current = canLayoutVirtualList;
  }, [canLayoutVirtualList]);
  const measureVisibleItemSize = useCallback<SizeFunction>((element, field) => {
    const knownSize = Number(element.dataset.knownSize);
    if (!isItemMeasurementActiveRef.current) {
      if (Number.isFinite(knownSize) && knownSize > 0) return knownSize;
    }
    const rectField = field === 'offsetWidth' ? 'width' : 'height';
    // Preserve layout precision: rounding each row accumulates into a wrong
    // index target. Virtuoso quantizes only the final scroll extent.
    const measuredSize = element.getBoundingClientRect()[rectField];
    // A mounted row always has positive layout size. Some WebViews can briefly report
    // zero while updating a long virtualized list; feeding that transient geometry into
    // Virtuoso corrupts its size model and can move the viewport far from the anchor.
    if (measuredSize <= 0 && Number.isFinite(knownSize) && knownSize > 0)
      return knownSize;
    return measuredSize;
  }, []);
  const [isLargeRowShrinking, setIsLargeRowShrinking] = useState(false);
  const collapseMeasureFrameRef = useRef<number | null>(null);
  const collapseSettleFrameRef = useRef<number | null>(null);
  const cancelPendingLargeRowShrink = useCallback(() => {
    if (collapseMeasureFrameRef.current !== null) {
      cancelAnimationFrame(collapseMeasureFrameRef.current);
      collapseMeasureFrameRef.current = null;
    }
    if (collapseSettleFrameRef.current !== null) {
      cancelAnimationFrame(collapseSettleFrameRef.current);
      collapseSettleFrameRef.current = null;
    }
  }, []);
  const handleRowLayoutChanged = useCallback(
    (messageId: string, reason: RowLayoutChangeReason) => {
      if (isLargeRowShrink(reason)) {
        cancelPendingLargeRowShrink();
        // Keep the normal synchronous measurement path for expansion: it prevents
        // Virtuoso from correcting the viewport one frame after the user clicks.
        // A large shrink is the inverse WebKit hazard, so hold the rAF-delayed path
        // through React's commit and Virtuoso's following measurement commit, then
        // restore the fast path. This is a bounded geometry transaction, not a retry.
        setIsLargeRowShrinking(true);
        collapseMeasureFrameRef.current = requestAnimationFrame(() => {
          collapseMeasureFrameRef.current = null;
          collapseSettleFrameRef.current = requestAnimationFrame(() => {
            collapseSettleFrameRef.current = null;
            setIsLargeRowShrinking(false);
          });
        });
      } else if (isRowExpansion(reason)) {
        // A rapid re-open (or another row's expand) takes precedence over a pending
        // shrink settlement. Restore synchronous measurement in the same React
        // batch as the expansion so the clicked content never jumps out of view.
        cancelPendingLargeRowShrink();
        setIsLargeRowShrinking(false);
      }
      onRowLayoutChangedRef.current(messageId, reason);
    },
    [cancelPendingLargeRowShrink],
  );
  // Hiding the Tab ends any shrink transaction: reset the flag as derived state in
  // the same render, so a re-shown list starts on the synchronous measurement path.
  if (!canLayoutVirtualList && isLargeRowShrinking) {
    setIsLargeRowShrinking(false);
  }
  useLayoutEffect(() => {
    if (canLayoutVirtualList) return;
    // A delayed ResizeObserver callback may already be queued when the host hides
    // this Tab with content-visibility. Cancel our pending frames before the next
    // one; measureVisibleItemSize also fences any already-queued Virtuoso callback
    // to its last known size so hidden geometry cannot poison the size cache.
    cancelPendingLargeRowShrink();
  }, [cancelPendingLargeRowShrink, canLayoutVirtualList]);
  useEffect(() => cancelPendingLargeRowShrink, [cancelPendingLargeRowShrink]);
  // Pagination guard: don't load an older page off stale range math while hidden —
  // Virtuoso can fire startReached from corrupted offsets when our subtree's layout
  // was skipped (content-visibility:hidden), and a prepend in that state compounds the desync.
  const [atPageStart, setAtPageStart] = useState(false);
  const guardedLoadOlder = useCallback(() => {
    if (!canLayoutVirtualList || isViewportRecoveryFenced) return;
    onLoadOlder?.();
  }, [onLoadOlder, canLayoutVirtualList, isViewportRecoveryFenced]);

  const handleAtPageStart = useCallback((atTop: boolean) => {
    setAtPageStart(atTop);
    if (atTop && !olderPageFailed) guardedLoadOlder();
  }, [olderPageFailed, guardedLoadOlder]);

  useEffect(() => {
    if (!canLayoutVirtualList || isViewportRecoveryFenced) {
      onCancelOlder?.();
      return;
    }
    if (!debugScroller || !onPrefetchOlder) return;
    let previousTop = debugScroller.scrollTop;
    const onScroll = () => {
      const top = debugScroller.scrollTop;
      if (top < previousTop && top > 0 && top <= debugScroller.clientHeight && followEnabledRef.current === false) {
        onPrefetchOlder();
      }
      previousTop = top;
    };
    debugScroller.addEventListener('scroll', onScroll, { passive: true });
    return () => debugScroller.removeEventListener('scroll', onScroll);
  }, [canLayoutVirtualList, isViewportRecoveryFenced, onCancelOlder, onPrefetchOlder, debugScroller, followEnabledRef]);

  const handleScrollerRef = useCallback(
    (el: HTMLElement | Window | null) => {
      const next = el instanceof HTMLElement ? el : null;
      setDebugScroller((prev) => (prev === next ? prev : next));
      onScrollerRef?.(el);
    },
    [onScrollerRef],
  );

  const indexCitations = useMemo(() => createWebSearchCitationIndex(), []);
  const historyForCitations = visibleHistory ?? messages;
  const historySources = useMemo(() => indexCitations(historyForCitations), [indexCitations, historyForCitations]);
  const indexTail = useMemo(() => createWebSearchCitationIndex(), []);
  const tailSources = useMemo(() => indexTail(visibleHistory && streamingMessage ? [streamingMessage] : []),
    [indexTail, visibleHistory, streamingMessage]);
  const citationSources = useMemo(() => {
    if (!tailSources.size) return historySources;
    const next = new Map(historySources);
    for (const [scope, sources] of tailSources) {
      const history = historySources.get(scope);
      if (!history) { next.set(scope, sources); continue; }
      const merged = new Map(history);
      for (const [id, source] of sources) {
        const prior = history.get(id);
        merged.set(id, !history.has(id) || (prior && source && prior.url === source.url && prior.title === source.title) ? source : null);
      }
      next.set(scope, merged);
    }
    return next;
  }, [historySources, tailSources]);

  const messageActionContext = useMemo<MessageActionContext>(
    () => ({
      conversationOperations,
      citationSources,
      rewindableUserMessageIds:
        rewindableUserMessageIds ?? EMPTY_MESSAGE_ID_SET,
      onRewind,
      onFork,
      onQuote,
  onPromoteToMatter,
      onJumpToMessage,
      onDeleteFailedMessage,
    }),
    [conversationOperations, onFork, onRewind, onQuote, onPromoteToMatter, onJumpToMessage, onDeleteFailedMessage, rewindableUserMessageIds, citationSources],
  );

  // ── Stable itemContent — volatile row actions arrive through Virtuoso context ──
  const renderItem = useMemo(
    () =>
      function MessageListItem(
        index: number,
        message: MessageType,
        actionContext: MessageListContext,
      ) {
        const row = actionContext.rows;
        const isStreamingMsg = row.streamingMessageId !== null && message.id === row.streamingMessageId;
        const nativeOperations =
          actionContext.conversationOperations !== 'builtin';
        const canRewind =
          !nativeOperations ||
          actionContext.rewindableUserMessageIds.has(message.id);
        const canFork = !nativeOperations || Boolean(message.runtimeTurnAnchor);
        const imDeliveryReceipts = row.imDeliveryReceiptsByMessageId.get(message.id);
        // `flow-root` (not `overflow-hidden`) establishes a BFC so child Markdown
        // margins don't leak past the wrapper — that's what e6de7173 originally
        // wanted. `overflow-hidden` did the same job but added a hard clip side
        // effect: when Virtuoso's initial height estimate was
        // far from actual short-item height (~80px), the post-mount measurement
        // correction shifted scroll anchors enough that short user bubbles got
        // visually clipped instead of merely positioned slightly off — they
        // disappeared while neighbouring items merged. flow-root keeps the
        // measurement fix without the clipping.
        return (
          <div className="w-full px-4">
            <div
              className="mx-auto w-full max-w-3xl py-1 flow-root"
              data-chat-search-scope=""
              data-message-id={message.id}
            >
            <ChatRowLayoutProvider
              messageId={message.id}
              onRowLayoutChanged={handleRowLayoutChanged}
            >
              {isStreamingMsg && row.streamingStore ? (
                <StreamingMessageRow
                  sessionId={row.sessionId}
                  fallbackMessage={message}
                  streamingStore={row.streamingStore}
                  historyCitationSources={actionContext.citationSources}
                  isLoading={row.isLoading}
                  getQueryElapsedSeconds={row.getQueryElapsedSeconds}
                  canRewind={canRewind}
                  canFork={canFork}
                  onRewind={actionContext.onRewind}
                  onRetry={retryAvailable ? handleRetry : undefined}
                  onFork={actionContext.onFork}
                  onQuote={actionContext.onQuote}
                  onPromoteToMatter={actionContext.onPromoteToMatter}
                  onJumpToMessage={actionContext.onJumpToMessage}
                  onDeleteFailedMessage={actionContext.onDeleteFailedMessage}
                  imDeliveryReceipts={imDeliveryReceipts}
                  onRetryImDelivery={row.onRetryImDelivery}
                  hasPendingExitPlanMode={row.hasPendingExitPlanMode}
                  exitPlanModeAnchorId={row.exitPlanModeAnchorId}
                  exitPlanModeSlot={row.exitPlanModeSlot}
                  initialUserCollapsed={
                    row.layoutByMessageId?.get(message.id)
                      ?.likelyUserCollapsed === true
                  }
                />
              ) : (
                <Message
                  message={message}
                  citationSources={actionContext.citationSources.get(citationScope(message))}
                  isLoading={isStreamingMsg && row.isLoading}
                  getQueryElapsedSeconds={isStreamingMsg ? row.getQueryElapsedSeconds : undefined}
                  onRewind={canRewind ? actionContext.onRewind : undefined}
                  onRetry={retryAvailable ? handleRetry : undefined}
                  onFork={canFork ? actionContext.onFork : undefined}
                  onQuote={actionContext.onQuote}
                  onPromoteToMatter={actionContext.onPromoteToMatter}
                  onJumpToMessage={actionContext.onJumpToMessage}
                  onDeleteFailedMessage={actionContext.onDeleteFailedMessage}
                  imDeliveryReceipts={imDeliveryReceipts}
                  onRetryImDelivery={imDeliveryReceipts ? row.onRetryImDelivery : undefined}
                  exitPlanModeSlot={
                    message.id === row.exitPlanModeAnchorId
                      ? row.exitPlanModeSlot
                      : undefined
                  }
                  initialUserCollapsed={
                    row.layoutByMessageId?.get(message.id)
                      ?.likelyUserCollapsed === true
                  }
                />
              )}
            </ChatRowLayoutProvider>
            </div>
          </div>
        );
      },
    [handleRowLayoutChanged, handleRetry, retryAvailable],
  );

  // ── Stable computeItemKey ──
  const computeItemKey = useMemo(
    () => (_i: number, m: MessageType) => m.id,
    [],
  );

  const {
    receiptsByMessageId: imDeliveryReceiptsByMessageId,
    retryDelivery: retryImDelivery,
  } = useImDeliveryReceipts(sessionId);

  const hasPendingExitPlanMode = Boolean(pendingExitPlanMode);
  const rowContext = useMemo<MessageRowContext>(
    () => ({
      sessionId,
      streamingMessageId,
      streamingStore: effectiveStreamingStore,
      hasPendingExitPlanMode,
      isLoading,
      getQueryElapsedSeconds,
      exitPlanModeAnchorId: exitPlanModeAnchorId ?? null,
      exitPlanModeSlot,
      layoutByMessageId,
      imDeliveryReceiptsByMessageId,
      onRetryImDelivery: retryImDelivery,
    }),
    [
      sessionId,
      streamingMessageId,
      effectiveStreamingStore,
      hasPendingExitPlanMode,
      isLoading,
      getQueryElapsedSeconds,
      exitPlanModeAnchorId,
      exitPlanModeSlot,
      layoutByMessageId,
      imDeliveryReceiptsByMessageId,
      retryImDelivery,
    ],
  );

  const listContext = useMemo<MessageListContext>(
    () => ({
      ...messageActionContext,
      rows: rowContext,
      footer: {
        pendingPermission,
        onPermissionDecision,
        pendingAskUserQuestion,
        onAskUserQuestionSubmit,
        onAskUserQuestionCancel,
        showStatus,
        waitingForInteraction,
        statusMessage,
        getQueryElapsedSeconds,
        systemNotice,
        onDismissSystemNotice,
        bottomSpacerPx,
      },
      header: headerSlot,
    }),
    [
      headerSlot,
      messageActionContext,
      rowContext,
      pendingPermission,
      onPermissionDecision,
      pendingAskUserQuestion,
      onAskUserQuestionSubmit,
      onAskUserQuestionCancel,
      showStatus,
      waitingForInteraction,
      statusMessage,
      getQueryElapsedSeconds,
      systemNotice,
      onDismissSystemNotice,
      bottomSpacerPx,
    ],
  );

  // ── Freeze the data fed to Virtuoso while the internal Tab is inactive ──────
  // An inactive internal Tab is wrapped in `content-visibility: hidden`, so any
  // data/height change Virtuoso processes is measured against skipped / stale
  // geometry, which poisons its internal offset+range cache → PHANTOM REPEATED ROWS,
  // then a BLANK viewport once the user scrolls back — recoverable only by remount
  // (close+reopen rebuilds the cache).
  //
  // The trigger is streaming-while-hidden: TabProvider's per-character reveal rAF
  // loop (and the tool-delta rAF flushes) keep growing the last row's height even
  // while we're hidden. Rather than chase every producer that can mutate the live
  // array, we pin the `data` / `firstItemIndex` handed to Virtuoso to the last
  // snapshot taken while active. With a referentially-stable data prop, Virtuoso
  // does no measurement work while hidden no matter how much the live array churns.
  // On re-activation we swap back to the live array (Virtuoso reconciles by
  // computeItemKey=m.id and re-measures the grown last row with real geometry); the
  // inactive→active re-pin effect above restores scroll position.
  //
  // The snapshot is derived state: an active render that differs from the stored
  // snapshot updates it during render. React commits that update only together
  // with the render, so an interrupted/discarded speculative active render can
  // never leave a snapshot behind for a later hidden render to hand to Virtuoso.
  const liveSnapshot = useMemo<VirtuosoSnapshot>(
    () => ({
      data: messages,
      firstItemIndex,
      heightEstimateSeed: liveHeightEstimateSeed,
      context: listContext,
    }),
    [messages, firstItemIndex, liveHeightEstimateSeed, listContext],
  );
  const [frozenSnapshot, setFrozenSnapshot] = useState<VirtuosoSnapshot>(() =>
    canLayoutVirtualList
      ? liveSnapshot
      : { data: EMPTY_MESSAGES, firstItemIndex: undefined, heightEstimateSeed: undefined, context: listContext },
  );
  const lastCommittedActiveSnapshotRef = useRef<VirtuosoSnapshot>(frozenSnapshot);
  useLayoutEffect(() => {
    if (canLayoutVirtualList) {
      // Only committed active renders update the fallback snapshot (no render-phase
      // setState, eliminating double-renders on every liveSnapshot update).
      lastCommittedActiveSnapshotRef.current = liveSnapshot;
    } else {
      const committed = lastCommittedActiveSnapshotRef.current;
      setFrozenSnapshot((prev) => (prev === committed ? prev : committed));
    }
  }, [canLayoutVirtualList, liveSnapshot]);
  const virtuosoSnapshot = canLayoutVirtualList ? liveSnapshot : frozenSnapshot;
  const virtuosoData = virtuosoSnapshot.data;
  const virtuosoFirstItemIndex = virtuosoSnapshot.firstItemIndex;
  const virtuosoHeightEstimateSeed = virtuosoSnapshot.heightEstimateSeed;
  const virtuosoContext = virtuosoSnapshot.context;
  useChatViewportDiagnostics({
    sessionId, scroller: debugScroller, canLayoutVirtualList, isViewportRecoveryFenced,
    dataLen: virtuosoData.length, firstItemIndex: virtuosoFirstItemIndex ?? 0,
    isLoading, isStreaming: !!isStreaming, showStatus,
  });
  const debugProbe = useChatScrollDebugProbe({
    sessionId,
    scroller: debugScroller,
    data: virtuosoData,
    heightEstimateSeed: virtuosoHeightEstimateSeed,
  });
  const handleItemsRendered = useCallback(
    (items: ListItem<MessageType>[]) => {
      debugProbe?.handleItemsRendered(items);
      // Always notify the scroll owner: recovery itself settles from this event.
      // Only publish rows eligible for the startup reveal when presentation is ready.
      onItemsRendered(canLayoutVirtualList && !isViewportRecoveryFenced
        ? items.flatMap(item => item.data ? [item.data] : [])
        : EMPTY_MESSAGES);
    },
    [debugProbe, onItemsRendered, canLayoutVirtualList, isViewportRecoveryFenced],
  );

  return (
    <MessageListPresentationContext.Provider value={canLayoutVirtualList}>
    <div
      ref={viewportRootRef}
        className="relative flex-1 markdown-wide-surface"
      data-streaming={isStreaming || undefined}
      data-viewport-phase={
        isViewportRecoveryFenced
          ? 'recovering'
          : canLayoutVirtualList
            ? 'renderable'
            : 'suspended'
      }
      style={
        isViewportRecoveryFenced && windowPresentation.surfaceAvailable
          ? { visibility: 'hidden' }
          : undefined
      }
    >
      {olderPageFailed && atPageStart && <button type="button" onClick={guardedLoadOlder}
        className="absolute top-2 left-1/2 z-10 -translate-x-1/2 rounded-md bg-[var(--paper-elevated)] px-3 py-1 text-xs text-[var(--ink)] shadow">
        {t('retryOlderPage')}
      </button>}
      {/*
        Virtuoso stays mounted across session switches. Previously `key={sessionId}`
        forced a full remount, which dropped every cached item height, rebuilt
        every ResizeObserver, and kicked off a measure→reflow→remeasure storm on
        large sessions — the single biggest contributor to "click a notification,
        come back, UI frozen for 3-5s". Now session changes are a pure data swap:
        `computeItemKey={m.id}` ensures Virtuoso reconciles items by identity,
        and the useLayoutEffect above lands the scroll on the last item in a
        single pre-paint call. Heights are recomputed lazily as items come into
        view, not up front.

        heightEstimates seeds the initial size tree with each message's content
        estimate; real measurements replace those estimates as rows mount.
        Do not also provide defaultItemHeight: in Virtuoso 4.18.3 it initializes
        the tree first and prevents the per-row seed from being used, even if
        the list starts empty before history loads. Callers without a seed use
        Virtuoso's normal first-row probe.

        The extra top viewport and item-count overscan bias reverse scrolling
        toward pre-measuring tall Markdown/code rows before they enter view.
        Synchronous ResizeObserver delivery keeps expansions visually anchored,
        but a large one-commit collapse needs the normal animation-frame boundary
        so WebKit can publish the shorter overflow and hit-test geometry together.
        Browser scroll anchoring stays enabled as a second line of defense against
        upward viewport jumps when content height fluctuates.
      */}
      <Virtuoso
        ref={virtuosoRef}
        scrollerRef={handleScrollerRef}
        data={virtuosoData}
        context={virtuosoContext}
        computeItemKey={computeItemKey}
        firstItemIndex={virtuosoFirstItemIndex}
        heightEstimates={virtuosoHeightEstimateSeed}
        atTopThreshold={1}
        atTopStateChange={onLoadOlder ? handleAtPageStart : undefined}
          // The built-in size/viewport paths bypass function-valued followOutput.
          // Literal false leaves all following to the existing chat intent owner.
          followOutput={false}
          totalListHeightChanged={alignFollowingViewport}
        atBottomStateChange={guardedAtBottomChange}
        rangeChanged={debugProbe?.handleRangeChanged}
        itemsRendered={handleItemsRendered}
        atBottomThreshold={50}
        itemSize={measureVisibleItemSize}
        increaseViewportBy={{ top: 1600, bottom: 800 }}
        minOverscanItemCount={{ top: 3, bottom: 1 }}
        skipAnimationFrameInResizeObserver={
          !canLayoutVirtualList || !isLargeRowShrinking
        }
        className="h-full"
        style={{
          overscrollBehavior: 'none',
          scrollbarGutter: 'stable both-edges',
        }}
        components={VIRTUOSO_COMPONENTS}
        itemContent={renderItem}
      />
    </div>
    </MessageListPresentationContext.Provider>
  );
});

export default MessageList;
