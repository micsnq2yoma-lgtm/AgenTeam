import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  GLOBAL_SIDEBAR_DEFAULT_WIDTH,
  GLOBAL_SIDEBAR_MAX_WIDTH,
  GLOBAL_SIDEBAR_MIN_WIDTH,
  GLOBAL_SIDEBAR_RAIL_WIDTH,
  normalizeGlobalSidebarWidth,
} from '@/utils/globalSidebarPreference';

const DRAG_VELOCITY_WINDOW_MS = 60;
const DRAG_VELOCITY_FALLBACK_WINDOW_MS = 120;
const DRAG_EXPAND_THRESHOLD_PX = 115;
const DRAG_COLLAPSE_THRESHOLD_PX = 155;
const DRAG_FLICK_EXPAND_VELOCITY = 0.35;
const DRAG_FLICK_COLLAPSE_VELOCITY = -0.35;
const DRAG_FAST_COLLAPSE_VELOCITY = -0.55;
const DRAG_SETTLE_FALLBACK_MS = 240;

interface SidebarResizeHandleProps {
  expanded: boolean;
  forceRail?: boolean;
  width: number;
  onCommit: (width: number) => void;
  onStart: () => void;
  onDragCollapse?: () => void;
  onDragExpand?: (width: number) => void;
  onDragActiveChange?: (active: boolean) => void;
}

interface VelocitySample {
  x: number;
  t: number;
}

function clampDragWidth(value: number): number {
  return Math.min(GLOBAL_SIDEBAR_MAX_WIDTH, Math.max(GLOBAL_SIDEBAR_RAIL_WIDTH, Math.round(value)));
}

function computeDragProgress(dragWidth: number): number {
  const span = GLOBAL_SIDEBAR_MIN_WIDTH - GLOBAL_SIDEBAR_RAIL_WIDTH;
  if (span <= 0) return dragWidth >= GLOBAL_SIDEBAR_MIN_WIDTH ? 1 : 0;
  const raw = (dragWidth - GLOBAL_SIDEBAR_RAIL_WIDTH) / span;
  return Math.min(1, Math.max(0, raw));
}

function computeVelocityPxPerMs(samples: VelocitySample[], now: number): number {
  if (samples.length < 2) return 0;
  const latest = samples[samples.length - 1];
  let oldest = samples.find((sample) => now - sample.t <= DRAG_VELOCITY_WINDOW_MS);
  if (!oldest || oldest === latest) {
    const prev = samples[samples.length - 2];
    if (now - prev.t <= DRAG_VELOCITY_FALLBACK_WINDOW_MS) {
      oldest = prev;
    } else {
      return 0;
    }
  }
  const dt = latest.t - oldest.t;
  if (dt <= 0) return 0;
  return (latest.x - oldest.x) / dt;
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Owns one pointer transaction and its paint projection, never the saved preference. */
export function SidebarResizeHandle({
  expanded,
  forceRail = false,
  width,
  onCommit,
  onStart,
  onDragCollapse,
  onDragExpand,
  onDragActiveChange,
}: SidebarResizeHandleProps) {
  const { t } = useTranslation('app');
  const handleRef = useRef<HTMLDivElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const stopRef = useRef<((commit: boolean, unmount?: boolean) => void) | null>(null);
  const clearSettleRef = useRef<(() => void) | null>(null);
  const callbacks = useRef({
    onCommit,
    onStart,
    onDragCollapse,
    onDragExpand,
    onDragActiveChange,
  });
  useLayoutEffect(() => {
    callbacks.current = {
      onCommit,
      onStart,
      onDragCollapse,
      onDragExpand,
      onDragActiveChange,
    };
  }, [onCommit, onStart, onDragCollapse, onDragExpand, onDragActiveChange]);

  const canDrag = !forceRail && (expanded || Boolean(onDragExpand));

  // The immediate parent is the sidebar; its parent owns both sidebar and Tabs.
  // Publish before paint without sending per-frame state through the App tree.
  useLayoutEffect(() => {
    const shell = handleRef.current?.parentElement?.parentElement;
    if (!shell) return;
    const previous = shell.style.getPropertyValue('--global-sidebar-expanded-width');
    return () => {
      stopRef.current?.(false, true);
      clearSettleRef.current?.();
      if (previous) shell.style.setProperty('--global-sidebar-expanded-width', previous);
      else shell.style.removeProperty('--global-sidebar-expanded-width');
      shell.style.removeProperty('--global-sidebar-drag-width');
      shell.style.removeProperty('--global-sidebar-drag-progress');
      shell.removeAttribute('data-sidebar-resizing');
      shell.removeAttribute('data-sidebar-settling');
    };
  }, []);

  useLayoutEffect(() => {
    if (stopRef.current) return;
    const shell = handleRef.current?.parentElement?.parentElement;
    shell?.style.setProperty('--global-sidebar-expanded-width', `${width}px`);
  }, [width]);

  useLayoutEffect(() => {
    // Cancel an in-flight drag if an external state change switches mode or forces rail.
    if (stopRef.current) {
      stopRef.current(false);
    }
  }, [expanded, forceRail]);

  const beginDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !canDrag || stopRef.current) return;
    event.preventDefault();

    clearSettleRef.current?.();

    const handle = event.currentTarget;
    const shell = handleRef.current?.parentElement?.parentElement
      ?? handle.parentElement?.parentElement;
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const initialExpanded = expanded;
    const savedWidth = normalizeGlobalSidebarWidth(width);
    const startWidth = initialExpanded ? savedWidth : GLOBAL_SIDEBAR_RAIL_WIDTH;
    let currentWidth = startWidth;
    let frame: number | null = null;
    const samples: VelocitySample[] = [{ x: startX, t: performance.now() }];

    const previousCursor = document.body.style.cursor;
    const previousSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const paintWidth = (dragWidth: number) => {
      if (!shell) return;
      const progress = computeDragProgress(dragWidth);
      const layoutWidth = dragWidth >= GLOBAL_SIDEBAR_MIN_WIDTH
        ? dragWidth
        : (initialExpanded ? GLOBAL_SIDEBAR_MIN_WIDTH : savedWidth);
      shell.style.setProperty('--global-sidebar-drag-width', `${dragWidth}px`);
      shell.style.setProperty('--global-sidebar-drag-progress', String(progress));
      shell.style.setProperty('--global-sidebar-expanded-width', `${layoutWidth}px`);
      handle.setAttribute('aria-valuenow', String(layoutWidth));
    };

    shell?.setAttribute('data-sidebar-resizing', 'true');
    paintWidth(startWidth);
    callbacks.current.onStart();
    callbacks.current.onDragActiveChange?.(true);
    setIsDragging(true);

    const recordSample = (clientX: number) => {
      const now = performance.now();
      samples.push({ x: clientX, t: now });
      const cutoff = now - DRAG_VELOCITY_FALLBACK_WINDOW_MS;
      while (samples.length > 2 && samples[0].t < cutoff) {
        samples.shift();
      }
    };

    const schedulePaint = () => {
      if (frame === null) {
        frame = requestAnimationFrame(() => {
          frame = null;
          paintWidth(currentWidth);
        });
      }
    };

    const move = (e: globalThis.PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      recordSample(e.clientX);
      const rawWidth = startWidth + (e.clientX - startX);
      currentWidth = clampDragWidth(rawWidth);
      schedulePaint();
    };

    const stop = (commit: boolean, unmount = false) => {
      if (stopRef.current !== stop) return;
      stopRef.current = null;
      if (frame !== null) {
        cancelAnimationFrame(frame);
        frame = null;
      }
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('blur', blur);
      window.removeEventListener('keydown', keydown, true);
      handle.removeEventListener('lostpointercapture', cancel);
      if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId);
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousSelect;
      shell?.removeAttribute('data-sidebar-resizing');

      if (unmount) {
        shell?.style.removeProperty('--global-sidebar-drag-width');
        shell?.style.removeProperty('--global-sidebar-drag-progress');
        return;
      }

      setIsDragging(false);

      if (!commit) {
        shell?.style.removeProperty('--global-sidebar-drag-width');
        shell?.style.removeProperty('--global-sidebar-drag-progress');
        shell?.style.setProperty('--global-sidebar-expanded-width', `${savedWidth}px`);
        handle.setAttribute('aria-valuenow', String(savedWidth));
        callbacks.current.onDragActiveChange?.(false);
        return;
      }

      const vx = computeVelocityPxPerMs(samples, performance.now());
      const releaseWidth = currentWidth;
      let targetExpanded: boolean;
      let targetWidth: number;

      if (releaseWidth >= GLOBAL_SIDEBAR_MIN_WIDTH && vx >= DRAG_FAST_COLLAPSE_VELOCITY) {
        targetExpanded = true;
        targetWidth = normalizeGlobalSidebarWidth(releaseWidth);
      } else if (!initialExpanded) {
        if (releaseWidth > DRAG_EXPAND_THRESHOLD_PX || vx > DRAG_FLICK_EXPAND_VELOCITY) {
          targetExpanded = true;
          targetWidth = savedWidth;
        } else {
          targetExpanded = false;
          targetWidth = GLOBAL_SIDEBAR_RAIL_WIDTH;
        }
      } else if (
        callbacks.current.onDragCollapse
        && (releaseWidth < DRAG_COLLAPSE_THRESHOLD_PX || vx < DRAG_FLICK_COLLAPSE_VELOCITY)
      ) {
        targetExpanded = false;
        targetWidth = GLOBAL_SIDEBAR_RAIL_WIDTH;
      } else {
        targetExpanded = true;
        targetWidth = GLOBAL_SIDEBAR_MIN_WIDTH;
      }

      const finalExpandedWidth = targetExpanded ? targetWidth : savedWidth;
      shell?.style.setProperty('--global-sidebar-expanded-width', `${finalExpandedWidth}px`);
      handle.setAttribute('aria-valuenow', String(finalExpandedWidth));

      if (targetExpanded && !initialExpanded) {
        callbacks.current.onDragExpand?.(targetWidth);
      } else if (!targetExpanded && initialExpanded) {
        callbacks.current.onDragCollapse?.();
      } else if (targetExpanded && initialExpanded && targetWidth !== savedWidth) {
        callbacks.current.onCommit(targetWidth);
      }

      if (shell && releaseWidth !== targetWidth && !prefersReducedMotion()) {
        const aside = handleRef.current?.parentElement ?? handle.parentElement;
        shell.style.setProperty('--global-sidebar-drag-width', `${releaseWidth}px`);
        shell.style.setProperty('--global-sidebar-drag-progress', String(computeDragProgress(releaseWidth)));
        shell.setAttribute('data-sidebar-settling', 'true');

        let settleFrame: number | null = requestAnimationFrame(() => {
          settleFrame = null;
          shell.style.setProperty('--global-sidebar-drag-width', `${targetWidth}px`);
          shell.style.setProperty('--global-sidebar-drag-progress', targetExpanded ? '1' : '0');
        });

        let settleTimer: number | null = null;
        const onSettleTransitionEnd = (transitionEvent: TransitionEvent) => {
          if (transitionEvent.target !== aside || transitionEvent.propertyName !== 'width') return;
          clearSettle();
        };

        const clearSettle = () => {
          if (clearSettleRef.current !== clearSettle) return;
          clearSettleRef.current = null;
          aside?.removeEventListener('transitionend', onSettleTransitionEnd);
          if (settleFrame !== null) {
            cancelAnimationFrame(settleFrame);
            settleFrame = null;
          }
          if (settleTimer !== null) {
            window.clearTimeout(settleTimer);
            settleTimer = null;
          }
          shell.removeAttribute('data-sidebar-settling');
          shell.style.removeProperty('--global-sidebar-drag-width');
          shell.style.removeProperty('--global-sidebar-drag-progress');
          callbacks.current.onDragActiveChange?.(false);
        };

        clearSettleRef.current = clearSettle;
        aside?.addEventListener('transitionend', onSettleTransitionEnd);
        settleTimer = window.setTimeout(() => {
          settleTimer = null;
          clearSettle();
        }, DRAG_SETTLE_FALLBACK_MS);
      } else {
        shell?.removeAttribute('data-sidebar-settling');
        shell?.style.removeProperty('--global-sidebar-drag-width');
        shell?.style.removeProperty('--global-sidebar-drag-progress');
        callbacks.current.onDragActiveChange?.(false);
      }
    };

    const up = (e: globalThis.PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      recordSample(e.clientX);
      currentWidth = clampDragWidth(startWidth + (e.clientX - startX));
      stop(true);
    };
    const cancel = (e: globalThis.PointerEvent) => {
      if (e.pointerId === pointerId) stop(false);
    };
    const blur = () => stop(false);
    const keydown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      stop(false);
    };

    stopRef.current = stop;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('blur', blur);
    window.addEventListener('keydown', keydown, true);
    handle.addEventListener('lostpointercapture', cancel);
    handle.setPointerCapture(pointerId);
  };

  return <>
    <div
      ref={handleRef}
      hidden={!canDrag}
      role="separator"
      aria-orientation="vertical"
      aria-label={t('globalSidebar.resize')}
      aria-valuemin={GLOBAL_SIDEBAR_MIN_WIDTH}
      aria-valuemax={GLOBAL_SIDEBAR_MAX_WIDTH}
      aria-valuenow={width}
      tabIndex={expanded ? 0 : -1}
      title={t('globalSidebar.resizeHint')}
      data-no-drag
      className="global-sidebar-resize-handle"
      onPointerDown={beginDrag}
      onDoubleClick={() => {
        stopRef.current?.(false);
        clearSettleRef.current?.();
        onStart();
        if (expanded) {
          onCommit(GLOBAL_SIDEBAR_DEFAULT_WIDTH);
        } else {
          onDragExpand?.(GLOBAL_SIDEBAR_DEFAULT_WIDTH);
        }
      }}
      onKeyDown={(event) => {
        if (!expanded || stopRef.current || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
        const values: Record<string, number> = {
          ArrowLeft: width - 8, ArrowRight: width + 8,
          Home: GLOBAL_SIDEBAR_MIN_WIDTH, End: GLOBAL_SIDEBAR_MAX_WIDTH,
          Enter: GLOBAL_SIDEBAR_DEFAULT_WIDTH,
        };
        if (!(event.key in values)) return;
        event.preventDefault();
        event.stopPropagation();
        onStart();
        onCommit(normalizeGlobalSidebarWidth(values[event.key]));
      }}
    />
    {isDragging && createPortal(
      <div data-sidebar-resize-shield data-suppress-browser data-no-drag className="fixed inset-0 z-[9999] cursor-col-resize" />,
      document.body,
    )}
  </>;
}
