// Query Navigator — compact left-edge micro-tick rail + single-layer white outline card.
// Resting state shows a compact cluster of thin ticks (capped so long sessions never span the
// full viewport height), with the active position highlighted in accent. Hovering unfolds a
// clean single-layer white card with compact single-line numbered rows and top/latest jump controls.

import { memo, useLayoutEffect, useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { Message } from '../../types/chat';
import { parseLeadingSystemReminder } from '../../../shared/systemReminder';

/** Minimum user queries to show the navigator */
const MIN_QUERIES = 3;
/** Compact resting tick cluster cap so 50+ turn chats stay visually tight */
const MAX_COMPACT_TICKS = 16;
const EXPANDED_ROW_HEIGHT = 30;
const EXPANDED_ROW_GAP = 2;
const EXPANDED_ROW_STRIDE = EXPANDED_ROW_HEIGHT + EXPANDED_ROW_GAP;

interface QueryNavigatorProps {
  messages: readonly Message[];
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  pauseAutoScroll: () => void;
  /** Virtuoso-aware navigation: scrolls to message by ID even if virtualized (not in DOM) */
  onNavigateToQuery?: (messageId: string) => void;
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

/** Extract the real user query from a mixed system-reminder + user message. */
function getVisibleQueryText(text: string): string {
  const trimmed = text.trim();
  const reminder = parseLeadingSystemReminder(trimmed);
  if (reminder.hasReminder) return reminder.visibleText;
  return text;
}

/** Match Message.tsx's non-bubble system render paths. */
function isNonUserQueryMessage(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.startsWith('<local-command-stdout>') ||
    getVisibleQueryText(trimmed).trim() === ''
  );
}

/** Normalize raw query text for compact single-line preview (trim + collapse newlines/whitespace). */
function normalizePreviewText(text: string): string {
  return text
    .trim()
    .replace(/\s+/g, ' ');
}

function createQuerySelector() {
  let previous: { id: string; text: string }[] = [];
  return (messages: readonly Message[]) => {
    const next = messages.flatMap(message => {
      if (message.role !== 'user') return [];
      const text = getVisibleQueryText(getQueryText(message));
      return text.trim() && !isNonUserQueryMessage(text)
        ? [{ id: message.id, text: normalizePreviewText(text) }]
        : [];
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
}: QueryNavigatorProps) {
  const { t } = useTranslation('chat');
  const [isExpanded, setIsExpanded] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [viewport, setViewport] = useState({
    top: 0,
    height: 340,
    row: EXPANDED_ROW_HEIGHT,
    stride: EXPANDED_ROW_STRIDE,
  });

  const listRef = useRef<HTMLDivElement>(null);

  const selectQueries = useMemo(() => createQuerySelector(), []);
  const queries = useMemo(() => selectQueries(messages), [messages, selectQueries]);

  // Clamp indices to valid range (handles session switch, query list shrink)
  const queryIndices = useMemo(() => new Map(queries.map((q, i) => [q.id, i])), [queries]);
  const activeIndex = activeId ? queryIndices.get(activeId) ?? -1 : -1;
  const focusedIndex = focusedId ? queryIndices.get(focusedId) ?? -1 : -1;
  const pointedId = hoveredId ?? focusedId;
  const pointedIndex = pointedId ? queryIndices.get(pointedId) ?? -1 : -1;
  const hasRail = queries.length >= MIN_QUERIES;

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!hasRail || !isExpanded || !list) return;
    const measure = () => {
      const row = list.querySelector<HTMLElement>('button[data-query-index]')?.getBoundingClientRect().height || EXPANDED_ROW_HEIGHT;
      setViewport({
        top: list.scrollTop,
        height: list.clientHeight || 340,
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

  // Track active query via IntersectionObserver.
  // With virtualization, elements mount/unmount as the user scrolls. A MutationObserver
  // watches for child changes in the container and re-observes any new user message elements.
  const visibleIndicesRef = useRef(new Set<number>());

  useEffect(() => {
    visibleIndicesRef.current.clear();

    if (queries.length < MIN_QUERIES) return;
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
  }, [queries, queryIndices, scrollContainerRef]);

  // Auto-scroll the expanded list to keep active item visible
  useEffect(() => {
    const list = listRef.current;
    if (!isExpanded || activeIndex < 0 || !list) return;
    const top = activeIndex * viewport.stride;
    if (top < list.scrollTop || top + viewport.row > list.scrollTop + list.clientHeight) {
      list.scrollTo({ top: Math.max(0, top - (list.clientHeight - viewport.row) / 2), behavior: 'smooth' });
    }
  }, [isExpanded, activeIndex, viewport.row, viewport.stride]);

  // Navigate to a query — prefer virtuoso-aware navigation (handles virtualized messages)
  const handleQueryClick = useCallback(
    (queryId: string) => {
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

  if (queries.length < MIN_QUERIES) return null;

  const start = Math.min(queries.length - 1, Math.max(0, Math.floor(viewport.top / viewport.stride) - 3));
  const end = Math.min(queries.length, start + Math.ceil(viewport.height / viewport.stride) + 7);
  const mounted = Array.from({ length: end - start }, (_, offset) => start + offset);
  if (focusedIndex >= 0 && (focusedIndex < start || focusedIndex >= end)) mounted.push(focusedIndex);
  if (!mounted.includes(0)) mounted.unshift(0);
  if (!mounted.includes(queries.length - 1)) mounted.push(queries.length - 1);
  mounted.sort((a, b) => a - b);

  const totalListHeight = Math.max(0, queries.length * viewport.stride - EXPANDED_ROW_GAP);
  const indexWidthClass = queries.length >= 100 ? 'w-6' : 'w-[18px]';

  const tickCount = Math.min(queries.length, MAX_COMPACT_TICKS);
  const effectiveActive = activeIndex >= 0 ? activeIndex : queries.length - 1;
  const activeTickIndex = tickCount <= 1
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
            className="flex max-h-[60vh] w-64 flex-col overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--paper-elevated)] shadow-xl"
          >
            <div className="flex items-center justify-between border-b border-[var(--line)]/70 px-3 py-2 text-xs">
              <span className="font-bold text-[var(--ink)]">{t('queryNavigator.title')}</span>
              <span className="tabular-nums text-[var(--ink-muted)]">
                {effectiveActive + 1} / {queries.length}
              </span>
            </div>

            <div
              ref={listRef}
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
                onClick={() => handleQueryClick(queries[0].id)}
                className="cursor-pointer rounded-md px-1.5 py-0.5 text-xs text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
              >
                {t('queryNavigator.jumpTop')}
              </button>
              <button
                type="button"
                onClick={() => handleQueryClick(queries[queries.length - 1].id)}
                className="cursor-pointer rounded-md px-1.5 py-0.5 text-xs text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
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
