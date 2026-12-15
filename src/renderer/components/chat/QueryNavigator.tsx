// Query Navigator — compact left-edge micro-tick rail + single-layer white outline card.
// Resting state shows a compact cluster of thin ticks (capped so long sessions never span the
// full viewport height), with the active position highlighted in accent. Hovering unfolds a
// clean single-layer white card with compact single-line numbered rows and top/latest jump controls.

import { memo, useLayoutEffect, useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshIcon } from '@/components/icons';
import { parseBackgroundTaskNotificationContent } from '@/utils/backgroundTaskStatus';
import type { Message } from '../../types/chat';
import { parseQuotedMessageReminder } from '../../../shared/quotedMessage';
import {
  parseLeadingSystemReminder,
  parseSessionSendRequestDisplay,
} from '../../../shared/systemReminder';

/** Minimum user queries to show the navigator */
const MIN_QUERIES = 3;
/** Compact resting tick cluster cap so 50+ turn chats stay visually tight */
const MAX_COMPACT_TICKS = 16;
/** Maximum visible rows in the expanded outline list; additional rows scroll */
const MAX_EXPANDED_VISIBLE_ROWS = 16;
const EXPANDED_ROW_HEIGHT = 30;
const EXPANDED_ROW_GAP = 2;
const EXPANDED_ROW_STRIDE = EXPANDED_ROW_HEIGHT + EXPANDED_ROW_GAP;
const EXPANDED_LIST_VERTICAL_PADDING = 8; // py-1 (4px top + 4px bottom)
const MAX_EXPANDED_LIST_HEIGHT =
  MAX_EXPANDED_VISIBLE_ROWS * EXPANDED_ROW_STRIDE - EXPANDED_ROW_GAP + EXPANDED_LIST_VERTICAL_PADDING;

interface QueryNavigatorProps {
  messages: readonly Message[];
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  pauseAutoScroll: () => void;
  /** Virtuoso-aware navigation: scrolls to message by ID even if virtualized (not in DOM) */
  onNavigateToQuery?: (messageId: string) => void;
  /** Current session ID — resets per-session scroll compensation & pending jump state */
  sessionId?: string | null;
  /** True when earlier message pages exist on disk and have not yet been loaded */
  hasMoreBefore?: boolean;
  /** True when the last older-page fetch failed */
  olderPageFailed?: boolean;
  /** Load the next older page of messages into the session history */
  onLoadOlder?: () => Promise<void> | void;
}

/** Extract plain text preview from message content */
function getQueryText(msg: Message): string {
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    const textBlock = msg.content.find(
      (b): b is { type: 'text'; text: string } => b.type === 'text',
    );
    return textBlock?.text ?? '';
  }
  return '';
}

/** Normalize raw query text for compact single-line preview (trim + collapse newlines/whitespace). */
function normalizePreviewText(text: string): string {
  return text
    .trim()
    .replace(/\s+/g, ' ');
}

/** Matches Message.tsx `parseLocalCommandOutput` (any-position tag match). */
const LOCAL_COMMAND_STDOUT_RE = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/;

function isLocalCommandOutput(content: string): boolean {
  return (
    LOCAL_COMMAND_STDOUT_RE.test(content) ||
    content.trimStart().startsWith('<local-command-stdout>')
  );
}

/** Matches Message.tsx wrapper tag stripping so terminal filters see identical userContent. */
function stripSystemWrapperTags(displaySource: string, reminderBody: string): string {
  if (reminderBody.includes('<CHANNEL_CONTEXT version="1">')) {
    return displaySource.trim();
  }
  return displaySource
    .replace(/<\/?system-reminder>/g, '')
    .replace(/<\/?HEARTBEAT>/g, '')
    .replace(/<\/?MEMORY_UPDATE>/g, '')
    .replace(/<\/?CRON_TASK>/g, '')
    .replace(/<\/?TASK_COMMENT>/g, '')
    .replace(/<\/?FLOATING_BALL_CONTEXT>/g, '')
    .replace(/<\/?GOAL_CONTINUATION>/g, '')
    .replace(/<\/?GOAL_CONTEXT>/g, '')
    .replace(/<\/?MEETING_CONTEXT>/g, '')
    .replace(/<\/?agenteam-space-issue>/g, '')
    .trim();
}

function formatAttachmentPreview(attachments: Message['attachments']): string | null {
  if (!attachments || attachments.length === 0) return null;
  const labels = attachments.map(
    (att, index) =>
      normalizePreviewText(att.name ?? '') ||
      normalizePreviewText(att.id ?? '') ||
      `#${index + 1}`,
  );
  return labels.length === 1 ? labels[0] : `${labels[0]} (+${labels.length - 1})`;
}

/**
 * Extract single-line outline preview text for a visible user message,
 * mirroring `Message.tsx` (including `send.request` dispatch bubbles,
 * attachment-only messages, and quote-only bubbles while applying the exact
 * same terminal filters for `send.result`, pure hidden `<system-reminder>`,
 * `<task-notification>`, and `<local-command-stdout>`).
 */
export function extractQueryPreviewText(message: Message): string | null {
  if (message.role !== 'user') return null;

  const rawText = getQueryText(message);
  const reminder = parseLeadingSystemReminder(rawText);
  const sessionSendRequest = parseSessionSendRequestDisplay(reminder);
  const quotedMessage = parseQuotedMessageReminder(rawText);
  const hasAttachments = Boolean(message.attachments?.length);

  if (
    reminder.hasReminder &&
    !reminder.visibleText.trim() &&
    !sessionSendRequest &&
    !hasAttachments &&
    !quotedMessage
  ) {
    return null;
  }

  const displaySource = reminder.hasReminder
    ? (reminder.visibleText || sessionSendRequest?.payload || '')
    : rawText;
  const userContent = stripSystemWrapperTags(displaySource, reminder.body);

  // Apply the exact same terminal filters as Message.tsx (covers both direct
  // user content and send.request payloads so ghost outline items never appear).
  if (parseBackgroundTaskNotificationContent(userContent)) return null;
  if (isLocalCommandOutput(userContent)) return null;

  if (reminder.hasReminder && !reminder.visibleText.trim() && sessionSendRequest) {
    const payload = normalizePreviewText(userContent);
    const sourceLabel = sessionSendRequest.sourceLabel
      ? normalizePreviewText(sessionSendRequest.sourceLabel)
      : '';
    if (sourceLabel && payload) return `[${sourceLabel}] ${payload}`;
    return payload || sourceLabel || null;
  }

  if (userContent) {
    return normalizePreviewText(userContent);
  }

  if (hasAttachments) {
    return formatAttachmentPreview(message.attachments);
  }

  if (quotedMessage) {
    const preview = normalizePreviewText(quotedMessage.preview);
    if (preview) return preview;
    const author = quotedMessage.author ? normalizePreviewText(quotedMessage.author) : '';
    if (author) return author;
    return quotedMessage.hasImage ? '[image]' : normalizePreviewText(quotedMessage.messageId) || 'quote';
  }

  return null;
}

function createQuerySelector() {
  let previous: { id: string; text: string }[] = [];
  return (messages: readonly Message[]) => {
    const next = messages.flatMap(message => {
      const text = extractQueryPreviewText(message);
      return text ? [{ id: message.id, text }] : [];
    });
    if (previous.length !== next.length || next.some((row, i) =>
      row.id !== previous[i].id || row.text !== previous[i].text)) previous = next;
    return previous;
  };
}

const QueryNavigator = memo(function QueryNavigator({
  messages,
  scrollContainerRef,
  pauseAutoScroll,
  onNavigateToQuery,
  sessionId,
  hasMoreBefore = false,
  olderPageFailed = false,
  onLoadOlder,
}: QueryNavigatorProps) {
  const { t } = useTranslation('chat');
  const [isExpanded, setIsExpanded] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [viewport, setViewport] = useState({
    top: 0,
    height: MAX_EXPANDED_LIST_HEIGHT,
    row: EXPANDED_ROW_HEIGHT,
    stride: EXPANDED_ROW_STRIDE,
  });

  const listRef = useRef<HTMLDivElement>(null);
  const pendingJumpTopRef = useRef(false);

  const selectQueries = useMemo(() => createQuerySelector(), []);
  const queries = useMemo(() => selectQueries(messages), [messages, selectQueries]);

  // Clamp indices to valid range (handles session switch, query list shrink)
  const queryIndices = useMemo(() => new Map(queries.map((q, i) => [q.id, i])), [queries]);
  const activeIndex = activeId ? queryIndices.get(activeId) ?? -1 : -1;
  const activeIndexRef = useRef(activeIndex);
  useLayoutEffect(() => {
    activeIndexRef.current = activeIndex;
  }, [activeIndex]);
  const focusedIndex = focusedId ? queryIndices.get(focusedId) ?? -1 : -1;
  const pointedId = hoveredId ?? focusedId;
  const pointedIndex = pointedId ? queryIndices.get(pointedId) ?? -1 : -1;
  const hasRail = queries.length >= MIN_QUERIES || hasMoreBefore;
  const isLoadingOlder = isExpanded && hasMoreBefore && !olderPageFailed && Boolean(onLoadOlder);
  const oldestMessageId = messages[0]?.id ?? null;
  const messageCount = messages.length;

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!hasRail || !isExpanded || !list) return;
    const measure = () => {
      const row = list.querySelector<HTMLElement>('button[data-query-index]')?.getBoundingClientRect().height || EXPANDED_ROW_HEIGHT;
      setViewport({
        top: list.scrollTop,
        height: list.clientHeight || MAX_EXPANDED_LIST_HEIGHT,
        row,
        stride: row + EXPANDED_ROW_GAP,
      });
    };
    measure();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    observer?.observe(list);
    const first = list.querySelector<HTMLElement>('button[data-query-index]');
    if (first) observer?.observe(first);
    return () => observer?.disconnect();
  }, [hasRail, isExpanded]);

  // Preserve the expanded list's scroll anchor when older queries are prepended at the top.
  const prevQueryHeadRef = useRef<{
    sessionId: string | null | undefined;
    firstId: string | null;
    count: number;
  }>({
    sessionId,
    firstId: queries[0]?.id ?? null,
    count: queries.length,
  });

  useLayoutEffect(() => {
    const prev = prevQueryHeadRef.current;
    const nextFirstId = queries[0]?.id ?? null;
    const list = listRef.current;

    if (
      isExpanded &&
      list &&
      prev.sessionId === sessionId &&
      prev.firstId &&
      prev.firstId !== nextFirstId &&
      queries.length > prev.count
    ) {
      const shiftedIndex = queryIndices.get(prev.firstId);
      if (shiftedIndex !== undefined && shiftedIndex > 0) {
        const nextTop = list.scrollTop + shiftedIndex * viewport.stride;
        list.scrollTop = nextTop;
        setViewport(previous => (previous.top === nextTop ? previous : { ...previous, top: nextTop }));
      }
    }

    prevQueryHeadRef.current = {
      sessionId,
      firstId: nextFirstId,
      count: queries.length,
    };
  }, [isExpanded, queries, queryIndices, sessionId, viewport.stride]);

  // Automatically load all earlier history pages while the outline card is expanded.
  // Re-runs only when the earliest loaded message / message count actually advances,
  // so each page commits + restores the main scroll anchor cleanly without tight loops.
  useEffect(() => {
    if (!isExpanded || !hasMoreBefore || olderPageFailed || !onLoadOlder) return;
    void onLoadOlder();
  }, [
    isExpanded,
    hasMoreBefore,
    olderPageFailed,
    onLoadOlder,
    sessionId,
    oldestMessageId,
    messageCount,
  ]);

  // Reset pending top-jump on session switch or fetch failure.
  useEffect(() => {
    pendingJumpTopRef.current = false;
  }, [sessionId]);

  useEffect(() => {
    if (olderPageFailed) {
      pendingJumpTopRef.current = false;
    }
  }, [olderPageFailed]);

  // Track active query via IntersectionObserver.
  // With virtualization, elements mount/unmount as the user scrolls. A MutationObserver
  // watches for child changes in the container and re-observes any new user message elements.
  const visibleIndicesRef = useRef(new Set<number>());

  useEffect(() => {
    visibleIndicesRef.current.clear();

    if (!hasRail) return;
    const container = scrollContainerRef.current;
    if (!container) return;

    const observedElements = new WeakSet<Element>();
    const visibleSet = visibleIndicesRef.current;

    const intersectionObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const el = entry.target as HTMLElement;
          const messageId = el.getAttribute('data-message-id');
          if (!messageId) continue;
          const qIndex = queryIndices.get(messageId);
          if (qIndex === undefined) continue;

          if (entry.isIntersecting) {
            visibleSet.add(qIndex);
          } else {
            visibleSet.delete(qIndex);
          }
        }

        if (visibleSet.size > 0) {
          setActiveId(queries[Math.min(...visibleSet)].id);
        }
      },
      {
        root: container,
        rootMargin: '0px 0px -60% 0px',
        threshold: 0,
      },
    );

    const observeUserElements = () => {
      const userElements = container.querySelectorAll<HTMLElement>('[data-role="user"]');
      userElements.forEach((el) => {
        if (!observedElements.has(el)) {
          observedElements.add(el);
          intersectionObserver.observe(el);
        }
      });
    };

    observeUserElements();

    let debounceTimer: ReturnType<typeof setTimeout> | undefined;
    const mutationObserver = new MutationObserver(() => {
      if (debounceTimer) return;
      debounceTimer = setTimeout(() => {
        debounceTimer = undefined;
        observeUserElements();
      }, 100);
    });
    mutationObserver.observe(container, { childList: true, subtree: true });

    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      intersectionObserver.disconnect();
      mutationObserver.disconnect();
    };
  }, [hasRail, queries, queryIndices, scrollContainerRef]);

  // Auto-scroll the expanded list to keep active item visible when opening or when activeId changes.
  // Intentionally keyed on `activeId` (not `activeIndex`) so prepending older pages never yanks
  // the user back to the bottom while they scroll through earlier history.
  useEffect(() => {
    const list = listRef.current;
    const currentActiveIndex = activeIndexRef.current;
    if (!isExpanded || currentActiveIndex < 0 || !list) return;
    const top = currentActiveIndex * viewport.stride;
    if (top < list.scrollTop || top + viewport.row > list.scrollTop + list.clientHeight) {
      list.scrollTo({ top: Math.max(0, top - (list.clientHeight - viewport.row) / 2), behavior: 'smooth' });
    }
  }, [isExpanded, activeId, viewport.row, viewport.stride]);

  // Navigate to a query — prefer virtuoso-aware navigation (handles virtualized messages)
  const handleQueryClick = useCallback(
    (queryId: string) => {
      pendingJumpTopRef.current = false;
      if (onNavigateToQuery) {
        onNavigateToQuery(queryId);
        return;
      }

      const container = scrollContainerRef.current;
      if (!container) return;

      const target = container.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(queryId)}"]`,
      );
      if (!target) return;

      pauseAutoScroll();
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    },
    [scrollContainerRef, pauseAutoScroll, onNavigateToQuery],
  );

  // If the user clicked "Jump to top" while older pages were still loading, navigate once
  // the earliest history page finishes loading.
  useEffect(() => {
    if (!pendingJumpTopRef.current || hasMoreBefore || queries.length === 0) return;
    pendingJumpTopRef.current = false;
    handleQueryClick(queries[0].id);
  }, [hasMoreBefore, queries, handleQueryClick]);

  const handleJumpTop = useCallback(() => {
    if (queries.length === 0) return;
    if (hasMoreBefore && onLoadOlder) {
      pendingJumpTopRef.current = true;
      void onLoadOlder();
      return;
    }
    handleQueryClick(queries[0].id);
  }, [queries, hasMoreBefore, onLoadOlder, handleQueryClick]);

  const handleJumpLatest = useCallback(() => {
    if (queries.length === 0) return;
    handleQueryClick(queries[queries.length - 1].id);
  }, [queries, handleQueryClick]);

  const handleRetryOlder = useCallback(() => {
    if (!onLoadOlder) return;
    void onLoadOlder();
  }, [onLoadOlder]);

  if (!hasRail) return null;

  const mounted: number[] = [];
  if (queries.length > 0) {
    const start = Math.min(queries.length - 1, Math.max(0, Math.floor(viewport.top / viewport.stride) - 3));
    const end = Math.min(queries.length, start + Math.ceil(viewport.height / viewport.stride) + 7);
    for (let offset = 0; offset < end - start; offset += 1) {
      mounted.push(start + offset);
    }
    if (focusedIndex >= 0 && (focusedIndex < start || focusedIndex >= end)) mounted.push(focusedIndex);
    if (!mounted.includes(0)) mounted.unshift(0);
    if (!mounted.includes(queries.length - 1)) mounted.push(queries.length - 1);
    mounted.sort((a, b) => a - b);
  }

  const totalListHeight = Math.max(0, queries.length * viewport.stride - EXPANDED_ROW_GAP);
  const indexWidthClass = queries.length >= 100 ? 'w-6' : 'w-[18px]';

  const tickCount = Math.min(Math.max(1, queries.length), MAX_COMPACT_TICKS);
  const effectiveActive = queries.length === 0
    ? -1
    : (activeIndex >= 0 ? activeIndex : queries.length - 1);
  const activeTickIndex = tickCount <= 1 || queries.length === 0
    ? 0
    : Math.round((effectiveActive / Math.max(1, queries.length - 1)) * (tickCount - 1));

  return (
    <div
      data-query-navigator
      className="pointer-events-none absolute bottom-0 left-4 top-0 z-30 hidden items-center @[54rem]/chat-content:flex"
    >
      <div
        data-query-navigator-rail
        aria-label={t('queryNavigator.railLabel')}
        onMouseEnter={() => setIsExpanded(true)}
        onMouseLeave={() => {
          setIsExpanded(false);
          setHoveredId(null);
          pendingJumpTopRef.current = false;
        }}
        className="pointer-events-auto relative"
      >
        {!isExpanded ? (
          /* Resting state: compact micro-tick cluster */
          <div
            data-query-compact-ticks
            className="flex flex-col items-start gap-[7px] py-2.5 pl-0.5 pr-2"
            aria-hidden="true"
          >
            {Array.from({ length: tickCount }, (_, tickIdx) => {
              const isCurrent = tickIdx === activeTickIndex;
              const isNear = Math.abs(tickIdx - activeTickIndex) === 1;
              return (
                <span
                  key={tickIdx}
                  data-compact-tick
                  data-tick-active={isCurrent ? 'true' : undefined}
                  className={`rounded-full transition-all duration-[var(--duration-fast)] motion-reduce:transition-none ${
                    isCurrent
                      ? 'h-[2px] w-4 bg-[var(--accent)]'
                      : isNear
                        ? 'h-[2px] w-2.5 bg-[var(--ink-muted)]/70'
                        : 'h-[1.5px] w-2 bg-[var(--line-strong)]'
                  }`}
                />
              );
            })}
          </div>
        ) : (
          /* Expanded state: single-layer white outline card */
          <div
            data-query-outline-card
            className="flex max-h-[75vh] w-64 flex-col overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--paper-elevated)] shadow-xl"
          >
            <div className="flex items-center justify-between border-b border-[var(--line)]/70 px-3 py-2 text-xs">
              <span className="font-bold text-[var(--ink)]">{t('queryNavigator.title')}</span>
              <span className="tabular-nums text-[var(--ink-muted)]">
                {queries.length > 0
                  ? `${effectiveActive + 1} / ${queries.length}${hasMoreBefore ? '+' : ''}`
                  : '0+'}
              </span>
            </div>

            {isLoadingOlder && (
              <div
                data-query-loading-older
                className="flex items-center justify-center gap-1.5 border-b border-[var(--line)]/50 bg-[var(--paper)]/60 px-2.5 py-1 text-xs text-[var(--ink-muted)]"
              >
                <RefreshIcon className="h-3 w-3 animate-spin" aria-hidden="true" />
                <span>{t('queryNavigator.loadingOlder')}</span>
              </div>
            )}

            {hasMoreBefore && olderPageFailed && onLoadOlder && (
              <button
                type="button"
                data-query-retry-older
                onClick={handleRetryOlder}
                className="cursor-pointer border-b border-[var(--line)]/50 bg-[var(--paper)]/60 px-2.5 py-1 text-center text-xs text-[var(--accent)] transition-colors hover:bg-[var(--hover-bg)]"
              >
                {t('queryNavigator.retryOlder')}
              </button>
            )}

            <div
              ref={listRef}
              data-query-outline-list
              style={{ maxHeight: MAX_EXPANDED_LIST_HEIGHT }}
              onScroll={event => {
                const top = event.currentTarget.scrollTop;
                setViewport(previous => previous.top === top ? previous : { ...previous, top });
              }}
              className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1"
            >
              <div className="relative" style={{ height: totalListHeight }}>
                {mounted.map(i => {
                  const q = queries[i];
                  const isActive = i === activeIndex;
                  const isPointed = i === pointedIndex;
                  return (
                    <button
                      key={q.id}
                      data-query-index={i}
                      data-query-active={isActive ? 'true' : undefined}
                      data-query-pointed={isPointed ? 'true' : undefined}
                      title={q.text}
                      style={{ position: 'absolute', top: i * viewport.stride, height: viewport.row }}
                      onMouseEnter={() => setHoveredId(q.id)}
                      onFocus={() => setFocusedId(q.id)}
                      onBlur={() => setFocusedId(prev => (prev === q.id ? null : prev))}
                      onKeyDown={event => {
                        if (event.key !== 'Tab') return;
                        const next = i + (event.shiftKey ? -1 : 1);
                        const list = listRef.current;
                        if (!list || next < 0 || next >= queries.length || list.querySelector(`[data-query-index="${next}"]`)) return;
                        event.preventDefault();
                        list.scrollTop = next * viewport.stride;
                        setViewport(previous => ({ ...previous, top: list.scrollTop }));
                        requestAnimationFrame(() => {
                          if (list.contains(document.activeElement)) {
                            list.querySelector<HTMLButtonElement>(`[data-query-index="${next}"]`)?.focus();
                          }
                        });
                      }}
                      type="button"
                      onClick={() => handleQueryClick(q.id)}
                      className={`flex w-full cursor-pointer items-center gap-1.5 rounded-lg px-2 text-left transition-colors duration-[var(--duration-fast)] ${
                        isPointed
                          ? 'bg-[var(--hover-bg)]'
                          : isActive
                            ? 'bg-[var(--hover-bg)]/70 hover:bg-[var(--hover-bg)]'
                            : 'hover:bg-[var(--hover-bg)]'
                      }`}
                    >
                      <span
                        data-query-number
                        className={`${indexWidthClass} shrink-0 text-right text-xs leading-[18px] tabular-nums ${
                          isActive || isPointed
                            ? 'font-bold text-[var(--accent)]'
                            : 'text-[var(--ink-muted)]'
                        }`}
                      >
                        {String(i + 1).padStart(2, '0')}
                      </span>
                      <span
                        data-query-brief
                        className={`min-w-0 flex-1 truncate text-xs leading-[18px] ${
                          isPointed || isActive
                            ? 'font-medium text-[var(--ink)]'
                            : 'text-[var(--ink-secondary)]'
                        }`}
                      >
                        {q.text}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center justify-between border-t border-[var(--line)]/70 bg-[var(--paper)]/60 px-2.5 py-1.5">
              <button
                type="button"
                disabled={queries.length === 0}
                onClick={handleJumpTop}
                className="cursor-pointer rounded-md px-1.5 py-0.5 text-xs text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:cursor-not-allowed disabled:opacity-40"
              >
                {t('queryNavigator.jumpTop')}
              </button>
              <button
                type="button"
                disabled={queries.length === 0}
                onClick={handleJumpLatest}
                className="cursor-pointer rounded-md px-1.5 py-0.5 text-xs text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:cursor-not-allowed disabled:opacity-40"
              >
                {t('queryNavigator.jumpLatest')}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
});

export default QueryNavigator;
