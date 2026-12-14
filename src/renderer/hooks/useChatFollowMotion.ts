import { useCallback, useLayoutEffect, useRef } from 'react';
import type { VirtuosoHandle } from 'react-virtuoso';

interface ChatFollowMotionOptions {
  scroller: HTMLElement | null;
  virtuosoRef: React.RefObject<VirtuosoHandle | null>;
  followEnabledRef: React.MutableRefObject<boolean | 'force'>;
  admitted: boolean;
  recoveryFenced: boolean;
  sessionId: string | null | undefined;
  presentationGeneration: number;
}

/** Motion only: follow intent and restoration remain owned by the scroll controller. */
export function useChatFollowMotion({
  scroller, virtuosoRef, followEnabledRef, admitted, recoveryFenced,
  sessionId, presentationGeneration,
}: ChatFollowMotionOptions) {
  const alignRef = useRef<() => void>(() => {});
  const activeRef = useRef(false);
  const commitFrameRef = useRef<number | null>(null);
  /** A scheduled tick already reads geometry; commits must not stack another read. */
  const motionFrameRef = useRef(false);

  // Commits (streaming reveals, footer growth, virtualizer corrections) only
  // request one coalesced frame. Reading scrollHeight/scrollTop and writing the
  // scroll position inside that frame removes the forced synchronous layout the
  // old dependency-less layout effect paid on every commit.
  const alignFollowingViewport = useCallback(() => {
    // No admitted scroller yet (or motion is fenced): nothing can align.
    if (!activeRef.current) return;
    if (commitFrameRef.current !== null || motionFrameRef.current) return;
    commitFrameRef.current = requestAnimationFrame(() => {
      commitFrameRef.current = null;
      alignRef.current();
    });
  }, []);

  useLayoutEffect(() => {
    if (!scroller || !admitted || recoveryFenced) return;
    const motionPreference = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const OSCILLATION_WINDOW_MS = 600;
    const MAX_OSCILLATION_REVERSALS = 4;
    let frame: number | null = null;
    let shrinkConfirmFrame: number | null = null;
    let initial = true;
    let position = scroller.scrollTop;
    let velocity = 0;
    let lastTime = 0;
    let lastWriteTarget: number | null = null;
    let lastWriteDirection: -1 | 0 | 1 = 0;
    let lastWriteTime = 0;
    let oscillationReversals = 0;
    let oscillationSettledUntil = 0;

    const cancelShrinkConfirm = () => {
      if (shrinkConfirmFrame !== null) cancelAnimationFrame(shrinkConfirmFrame);
      shrinkConfirmFrame = null;
    };
    const cancel = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      cancelShrinkConfirm();
      motionFrameRef.current = false;
      velocity = 0;
    };
    const canFollow = () => !!followEnabledRef.current && scroller.clientHeight > 0;
    const bottom = () => Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const write = (top: number): boolean => {
      const now = performance.now();
      if (oscillationSettledUntil > now) {
        return false;
      }
      if (lastWriteTarget !== null && Math.abs(top - lastWriteTarget) > 1) {
        const direction: -1 | 1 = top > lastWriteTarget ? 1 : -1;
        if (now - lastWriteTime > OSCILLATION_WINDOW_MS) {
          oscillationReversals = 0;
        } else if (lastWriteDirection !== 0 && direction !== lastWriteDirection) {
          oscillationReversals += 1;
          if (oscillationReversals >= MAX_OSCILLATION_REVERSALS) {
            oscillationSettledUntil = now + OSCILLATION_WINDOW_MS;
            oscillationReversals = 0;
            lastWriteDirection = 0;
            return false;
          }
        }
        lastWriteDirection = direction;
        lastWriteTime = now;
      }
      lastWriteTarget = top;
      virtuosoRef.current?.scrollTo({ top, behavior: 'auto' });
      return true;
    };
    const needsImmediate = (gap: number) => initial || motionPreference?.matches
      || followEnabledRef.current === 'force'
      // A whole new screen should not leave the latest output trailing offscreen.
      || gap > Math.max(480, scroller.clientHeight);

    const scheduleShrinkConfirm = () => {
      if (shrinkConfirmFrame !== null) return;
      shrinkConfirmFrame = requestAnimationFrame(() => {
        shrinkConfirmFrame = null;
        if (!canFollow()) { cancel(); return; }
        const confirmedTarget = bottom();
        const confirmedGap = confirmedTarget - scroller.scrollTop;
        if (confirmedGap < 0) {
          cancel();
          write(confirmedTarget);
        } else if (confirmedGap > 1) {
          align();
        }
      });
    };

    const tick = (now: number) => {
      frame = null;
      motionFrameRef.current = false;
      if (!canFollow()) { cancel(); return; }
      const target = bottom();
      const actual = scroller.scrollTop;
      const gap = target - actual;
      if (gap < 0) {
        // Confirm a shrink across 1 animation frame so a single-frame tail height
        // collapse never yanks the viewport back into earlier history.
        if (initial || motionPreference?.matches || followEnabledRef.current === 'force') {
          cancel();
          write(target);
        } else {
          velocity = 0;
          scheduleShrinkConfirm();
        }
        return;
      }
      cancelShrinkConfirm();
      if (needsImmediate(gap) || gap <= 1) {
        cancel();
        if (gap !== 0) write(target);
        return;
      }
      // Keep subpixel progress on engines that round scrollTop, but accept real
      // virtualizer corrections. Never integrate against stale estimated heights.
      if (Math.abs(position - actual) > 1) { position = actual; velocity = 0; }
      const dt = Math.min(0.05, Math.max(0, (now - lastTime) / 1000));
      lastTime = now;
      // Exact critically damped spring step (32/s): continuous velocity as the
      // target grows, no overshoot, and a short settling tail without frame-rate bias.
      const error = position - target;
      const momentum = velocity + 32 * error;
      const decay = Math.exp(-32 * dt);
      position = Math.min(target, Math.max(actual, target + (error + momentum * dt) * decay));
      velocity = (velocity - 32 * momentum * dt) * decay;
      if (!write(position)) {
        cancel();
        return;
      }
      frame = requestAnimationFrame(tick);
      motionFrameRef.current = true;
    };

    const align = () => {
      if (!canFollow()) { cancel(); return; }
      if (oscillationSettledUntil > performance.now()) { cancel(); return; }
      const target = bottom();
      const gap = target - scroller.scrollTop;
      if (gap < 0 && !initial && !motionPreference?.matches && followEnabledRef.current !== 'force') {
        if (frame !== null) {
          cancelAnimationFrame(frame);
          frame = null;
          motionFrameRef.current = false;
          velocity = 0;
        }
        scheduleShrinkConfirm();
        return;
      }
      cancelShrinkConfirm();
      const immediate = needsImmediate(gap) || gap < 0;
      initial = false;
      if (immediate) {
        cancel();
        if (gap !== 0 && !write(target)) {
          return;
        }
      }
      // A size notification can precede Virtuoso's padding/footer DOM commit.
      // Always reconcile that notification on the next frame, even if geometry
      // still says "at bottom" now. This is one coalesced read, not idle polling.
      if (frame === null) {
        position = scroller.scrollTop;
        velocity = 0;
        lastTime = performance.now();
        frame = requestAnimationFrame(tick);
        motionFrameRef.current = true;
      }
    };

    alignRef.current = align;
    activeRef.current = true;
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(align);
    observer?.observe(scroller);
    motionPreference?.addEventListener('change', align);
    align();
    return () => {
      activeRef.current = false;
      alignRef.current = () => {};
      cancel();
      if (commitFrameRef.current !== null) {
        cancelAnimationFrame(commitFrameRef.current);
        commitFrameRef.current = null;
      }
      observer?.disconnect();
      motionPreference?.removeEventListener('change', align);
    };
  }, [scroller, virtuosoRef, followEnabledRef, admitted, recoveryFenced, sessionId, presentationGeneration]);

  // React commits can precede virtualizer size notifications. Both update the
  // same running animation; neither starts a separate browser smooth scroll.
  useLayoutEffect(() => { alignFollowingViewport(); });
  return alignFollowingViewport;
}
