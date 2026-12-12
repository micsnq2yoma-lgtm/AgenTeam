import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  GLOBAL_SIDEBAR_COLLAPSE_THRESHOLD,
  GLOBAL_SIDEBAR_DEFAULT_WIDTH,
  GLOBAL_SIDEBAR_MAX_WIDTH,
  GLOBAL_SIDEBAR_MIN_WIDTH,
  normalizeGlobalSidebarWidth,
} from '@/utils/globalSidebarPreference';

interface SidebarResizeHandleProps {
  expanded: boolean;
  forceRail?: boolean;
  width: number;
  onCommit: (width: number) => void;
  onStart: () => void;
  onDragCollapse?: () => void;
  onDragExpand?: (width: number) => void;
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
}: SidebarResizeHandleProps) {
  const { t } = useTranslation('app');
  const handleRef = useRef<HTMLDivElement>(null);
  const edgeHandleRef = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const stopRef = useRef<((commit: boolean, unmount?: boolean) => void) | null>(null);
  const dragOwnsModeRef = useRef(false);
  const callbacks = useRef({ onCommit, onStart, onDragCollapse, onDragExpand });
  useLayoutEffect(() => {
    callbacks.current = { onCommit, onStart, onDragCollapse, onDragExpand };
  }, [onCommit, onStart, onDragCollapse, onDragExpand]);
  const effectiveWidth = preview ?? width;

  // The immediate parent is the sidebar; its parent owns both sidebar and Tabs.
  // Publish before paint without sending per-frame state through the App tree.
  useLayoutEffect(() => {
    const shell = handleRef.current?.parentElement?.parentElement;
    if (!shell) return;
    const previous = shell.style.getPropertyValue('--global-sidebar-expanded-width');
    return () => {
      stopRef.current?.(false, true);
      if (previous) shell.style.setProperty('--global-sidebar-expanded-width', previous);
      else shell.style.removeProperty('--global-sidebar-expanded-width');
      shell.removeAttribute('data-sidebar-resizing');
    };
  }, []);
  useLayoutEffect(() => {
    const shell = handleRef.current?.parentElement?.parentElement;
    shell?.style.setProperty('--global-sidebar-expanded-width', `${effectiveWidth}px`);
  }, [effectiveWidth]);
  useLayoutEffect(() => {
    // Only cancel an in-flight drag if an external change (like window shrink)
    // forced rail mode; keep the pointer transaction alive when the drag itself
    // crossed the collapse threshold so the user can pull back right without releasing.
    if (!expanded && !dragOwnsModeRef.current) {
      stopRef.current?.(false);
    }
  }, [expanded]);
  useLayoutEffect(() => {
    if (forceRail) stopRef.current?.(false);
  }, [forceRail]);

  const beginDrag = (event: PointerEvent<HTMLDivElement>, origin: 'resize' | 'edge') => {
    if (event.button !== 0 || forceRail || stopRef.current) return;
    if (origin === 'resize' && !expanded) return;
    if (origin === 'edge' && expanded) return;
    event.preventDefault();

    const handle = event.currentTarget;
    const shell = handleRef.current?.parentElement?.parentElement
      ?? handle.parentElement?.parentElement;
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const initialExpanded = expanded;
    const startWidth = width;
    let nextWidth = width;
    let currentlyCollapsed = !initialExpanded;
    let frame: number | null = null;
    const previousCursor = document.body.style.cursor;
    const previousSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    if (!currentlyCollapsed) {
      shell?.setAttribute('data-sidebar-resizing', 'true');
    }
    callbacks.current.onStart();
    setIsDragging(true);
    setPreview(width);

    const schedulePreview = () => {
      if (frame === null) {
        frame = requestAnimationFrame(() => {
          frame = null;
          setPreview(nextWidth);
        });
      }
    };

    const move = (e: globalThis.PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      const rawWidth = origin === 'resize'
        ? startWidth + (e.clientX - startX)
        : Math.max(e.clientX, e.clientX - startX);

      if (!currentlyCollapsed) {
        if (
          rawWidth <= GLOBAL_SIDEBAR_COLLAPSE_THRESHOLD
          && callbacks.current.onDragCollapse
        ) {
          currentlyCollapsed = true;
          dragOwnsModeRef.current = true;
          nextWidth = GLOBAL_SIDEBAR_MIN_WIDTH;
          if (frame !== null) {
            cancelAnimationFrame(frame);
            frame = null;
          }
          shell?.removeAttribute('data-sidebar-resizing');
          callbacks.current.onDragCollapse();
          return;
        }
        nextWidth = normalizeGlobalSidebarWidth(rawWidth);
        schedulePreview();
      } else if (
        rawWidth >= GLOBAL_SIDEBAR_MIN_WIDTH
        && callbacks.current.onDragExpand
      ) {
        currentlyCollapsed = false;
        dragOwnsModeRef.current = false;
        nextWidth = normalizeGlobalSidebarWidth(rawWidth);
        shell?.setAttribute('data-sidebar-resizing', 'true');
        callbacks.current.onDragExpand(nextWidth);
        schedulePreview();
      }
    };

    const stop = (commit: boolean, unmount = false) => {
      if (stopRef.current !== stop) return;
      stopRef.current = null;
      dragOwnsModeRef.current = false;
      if (frame !== null) cancelAnimationFrame(frame);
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
      if (!unmount) {
        if (commit) {
          if (!currentlyCollapsed && nextWidth !== startWidth) {
            callbacks.current.onCommit(nextWidth);
          }
        } else if (currentlyCollapsed === initialExpanded) {
          // Roll back mode if user cancelled mid-drag after crossing threshold.
          if (initialExpanded) {
            callbacks.current.onDragExpand?.(startWidth);
          } else {
            callbacks.current.onDragCollapse?.();
          }
        }
        setPreview(null);
        setIsDragging(false);
      }
    };

    const up = (e: globalThis.PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      move(e);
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
      hidden={!expanded}
      role="separator"
      aria-orientation="vertical"
      aria-label={t('globalSidebar.resize')}
      aria-valuemin={GLOBAL_SIDEBAR_MIN_WIDTH}
      aria-valuemax={GLOBAL_SIDEBAR_MAX_WIDTH}
      aria-valuenow={effectiveWidth}
      tabIndex={expanded ? 0 : -1}
      title={t('globalSidebar.resizeHint')}
      data-no-drag
      className="global-sidebar-resize-handle"
      onPointerDown={(event) => beginDrag(event, 'resize')}
      onDoubleClick={() => { stopRef.current?.(false); onStart(); onCommit(GLOBAL_SIDEBAR_DEFAULT_WIDTH); }}
      onKeyDown={(event) => {
        if (stopRef.current || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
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
    {!expanded && !forceRail && onDragExpand && (
      <div
        ref={edgeHandleRef}
        aria-hidden="true"
        data-no-drag
        data-sidebar-edge-expand-handle
        className="global-sidebar-edge-expand-handle"
        onPointerDown={(event) => beginDrag(event, 'edge')}
      />
    )}
    {isDragging && createPortal(
      <div data-sidebar-resize-shield data-suppress-browser data-no-drag className="fixed inset-0 z-[9999] cursor-col-resize" />,
      document.body,
    )}
  </>;
}
