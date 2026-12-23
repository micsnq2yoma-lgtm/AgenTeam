import { useLayoutEffect, useRef } from 'react';

import { diagnoseViewport, type ViewportState } from '@/utils/chatViewportBlankDiag';

interface Options extends ViewportState {
  scroller: HTMLElement | null;
  sessionId?: string | null;
}

// Survive a quick remount. Only anomalous sessions enter this short-lived cache.
const cooldowns = new Map<string, number>();

function sample(options: Options) {
  const { scroller, sessionId, ...state } = options;
  if (!scroller?.isConnected || document.visibilityState !== 'visible' ||
      !state.canLayoutVirtualList || state.isViewportRecoveryFenced || !state.dataLen) return;
  const list = scroller.querySelector('[data-testid="virtuoso-item-list"]');
  if (!list || getComputedStyle(scroller).visibility !== 'visible') return;
  const origin = scroller.getBoundingClientRect().top;
  // Virtuoso renders Header, List and Footer as siblings in its viewport.
  const footer = list.nextElementSibling;
  const style = getComputedStyle(list);
  const result = diagnoseViewport({
    ...state, documentVisible: true, visibilityStyle: 'visible',
    scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight,
    clientHeight: scroller.clientHeight, paddingTopPx: parseFloat(style.paddingTop) || 0,
    paddingBottomPx: parseFloat(style.paddingBottom) || 0,
    footerTopRel: footer ? footer.getBoundingClientRect().top - origin : null,
    rows: Array.from(list.querySelectorAll<HTMLElement>(':scope > [data-index]'), row => {
      const rect = row.getBoundingClientRect();
      return { index: Number(row.dataset.index), top: rect.top - origin, bottom: rect.bottom - origin };
    }),
  });
  if (!result) return;
  const now = performance.now();
  for (const [key, until] of cooldowns) if (until <= now) cooldowns.delete(key);
  const key = JSON.stringify([sessionId, result.reason]);
  if (cooldowns.has(key)) return;
  cooldowns.set(key, now + 15_000);
  console.warn('[MessageList] viewport anomaly', result);
}

export function useChatViewportDiagnostics(options: Options) {
  const latest = useRef(options);
  const schedule = useRef<() => void>(() => {});
  const { sessionId, scroller, dataLen, showStatus, isLoading, canLayoutVirtualList, isViewportRecoveryFenced } = options;
  const active = !!scroller && canLayoutVirtualList && !isViewportRecoveryFenced;

  // Keep deadlines independent of streaming renders and single-row appends.
  useLayoutEffect(() => {
    if (!active) return;
    let previousLength = 0;
    let hadStatus = false;
    let wasLoading = false;
    let first: ReturnType<typeof setTimeout> | undefined;
    let second: ReturnType<typeof setTimeout> | undefined;
    schedule.current = () => {
      const current = latest.current;
      const restored = current.dataLen > 0 &&
        (!previousLength || Math.abs(current.dataLen - previousLength) >= 20);
      const started = (current.showStatus && !hadStatus) || (current.isLoading && !wasLoading);
      previousLength = current.dataLen;
      hadStatus = current.showStatus;
      wasLoading = current.isLoading;
      if (started || restored) {
        clearTimeout(first);
        first = setTimeout(() => sample(latest.current), 1500);
      }
      if (started || !current.showStatus) clearTimeout(second);
      if (started) second = setTimeout(() => sample(latest.current), 5000);
    };
    return () => {
      schedule.current = () => {};
      clearTimeout(first);
      clearTimeout(second);
    };
  }, [active, scroller, sessionId]);

  useLayoutEffect(() => { latest.current = options; });
  useLayoutEffect(() => {
    schedule.current();
  }, [active, scroller, sessionId, dataLen, showStatus, isLoading]);
}
