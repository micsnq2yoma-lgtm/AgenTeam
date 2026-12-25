import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRightIcon } from '@/components/icons';

export const SIDEBAR_HOVER_PREVIEW_DELAY_MS = 220;
export const SIDEBAR_HOVER_PREVIEW_LEAVE_GRACE_MS = 140;
export const SIDEBAR_HOVER_PREVIEW_CARD_WIDTH = 292;
export const SIDEBAR_HOVER_PREVIEW_DEFAULT_HEIGHT = 124;

const peerCloseListeners = new Set<(openedSessionId: string) => void>();

export function notifyHoverPreviewOpened(sessionId: string): void {
  peerCloseListeners.forEach((listener) => listener(sessionId));
}

export function subscribeHoverPreviewPeer(
  ownSessionId: string,
  onOtherOpened: () => void,
): () => void {
  const listener = (openedSessionId: string) => {
    if (openedSessionId !== ownSessionId) {
      onOtherOpened();
    }
  };
  peerCloseListeners.add(listener);
  return () => {
    peerCloseListeners.delete(listener);
  };
}

export type HoverPreviewStatusTone = 'running' | 'waiting' | 'completed' | 'error' | 'idle';

export interface HoverPreviewRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

export interface ClampHoverPreviewPositionInput {
  anchorRect: HoverPreviewRect;
  sidebarRect: { left: number; right: number };
  cardWidth?: number;
  cardHeight?: number;
  viewportWidth: number;
  viewportHeight: number;
  topMargin?: number;
  edgeMargin?: number;
  gap?: number;
}

export interface HoverPreviewPosition {
  left: number;
  top: number;
}

/**
 * Computes a viewport-safe fixed position next to the sidebar row so the hover
 * preview card never clips off-screen at 1280x800, 1440x900, or narrower widths.
 */
export function clampHoverPreviewPosition({
  anchorRect,
  sidebarRect,
  cardWidth = SIDEBAR_HOVER_PREVIEW_CARD_WIDTH,
  cardHeight = SIDEBAR_HOVER_PREVIEW_DEFAULT_HEIGHT,
  viewportWidth,
  viewportHeight,
  topMargin = 40,
  edgeMargin = 12,
  gap = 8,
}: ClampHoverPreviewPositionInput): HoverPreviewPosition {
  const maxLeft = Math.max(edgeMargin, viewportWidth - cardWidth - edgeMargin);
  const preferredLeft = sidebarRect.right + gap;
  const left = Math.max(edgeMargin, Math.min(preferredLeft, maxLeft));

  const maxTop = Math.max(topMargin, viewportHeight - cardHeight - edgeMargin);
  const centeredTop = anchorRect.top + anchorRect.height / 2 - cardHeight / 2;
  const top = Math.max(topMargin, Math.min(centeredTop, maxTop));

  return {
    left: Math.round(left),
    top: Math.round(top),
  };
}

export interface SessionHoverPreviewCardProps {
  title: string;
  teamName?: string;
  statusLabel: string;
  statusTone: HoverPreviewStatusTone;
  previewText?: string;
  relativeTime: string;
  jumpLabel: string;
  position: HoverPreviewPosition;
  anchorRect?: HoverPreviewRect;
  sidebarRect?: { left: number; right: number };
  onJump: () => void;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
}

function getStatusDotClass(tone: HoverPreviewStatusTone): string {
  switch (tone) {
    case 'running':
      return 'bg-[var(--accent)]';
    case 'waiting':
      return 'bg-[var(--warning)]';
    case 'completed':
      return 'bg-[var(--success)]';
    case 'error':
      return 'bg-[var(--error)]';
    default:
      return 'bg-[var(--ink-subtle)]';
  }
}

function getStatusTextClass(tone: HoverPreviewStatusTone): string {
  switch (tone) {
    case 'waiting':
      return 'text-[var(--warning)]';
    case 'error':
      return 'text-[var(--error)]';
    case 'completed':
      return 'text-[var(--success)]';
    default:
      return 'text-[var(--ink-muted)]';
  }
}

export function SessionHoverPreviewCard({
  title,
  teamName,
  statusLabel,
  statusTone,
  previewText,
  relativeTime,
  jumpLabel,
  position,
  anchorRect,
  sidebarRect,
  onJump,
  onMouseEnter,
  onMouseLeave,
}: SessionHoverPreviewCardProps) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [measuredPosition, setMeasuredPosition] = useState<HoverPreviewPosition | null>(null);

  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!el || typeof window === 'undefined') return;

    const recompute = () => {
      const measuredHeight = el.offsetHeight > 0 ? el.offsetHeight : SIDEBAR_HOVER_PREVIEW_DEFAULT_HEIGHT;
      const measuredWidth = el.offsetWidth > 0 ? el.offsetWidth : SIDEBAR_HOVER_PREVIEW_CARD_WIDTH;
      const next = anchorRect && sidebarRect
        ? clampHoverPreviewPosition({
            anchorRect,
            sidebarRect,
            cardWidth: measuredWidth,
            cardHeight: measuredHeight,
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
          })
        : {
            left: Math.max(12, Math.min(position.left, Math.max(12, window.innerWidth - measuredWidth - 12))),
            top: Math.max(40, Math.min(position.top, Math.max(40, window.innerHeight - measuredHeight - 12))),
          };
      setMeasuredPosition((prev) => (prev && prev.left === next.left && prev.top === next.top ? prev : next));
    };

    recompute();
    window.addEventListener('resize', recompute);
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(recompute);
      observer.observe(el);
    }
    return () => {
      window.removeEventListener('resize', recompute);
      observer?.disconnect();
    };
  }, [anchorRect, position.left, position.top, previewText, sidebarRect, statusLabel, title]);

  const effectivePosition = measuredPosition ?? position;
  const metaLine = [teamName?.trim(), relativeTime.trim()].filter(Boolean).join(' · ');

  const card = (
    <div
      ref={cardRef}
      role="tooltip"
      data-testid="session-hover-preview-card"
      data-session-hover-preview-card
      style={{
        left: `${effectivePosition.left}px`,
        top: `${effectivePosition.top}px`,
        width: `${SIDEBAR_HOVER_PREVIEW_CARD_WIDTH}px`,
      }}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onMouseDown={(event) => {
        // Never steal focus from the active editor/sidebar row when clicking inside the preview.
        event.preventDefault();
      }}
      className="motion-popover fixed z-[60] rounded-xl border border-[var(--line-strong)] bg-[var(--paper-elevated)] px-3 py-2.5 shadow-lg"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-[var(--ink)]">
          {title}
        </span>
        <span
          className={`inline-flex shrink-0 items-center gap-1.5 text-xs font-medium ${getStatusTextClass(statusTone)}`}
        >
          <span
            aria-hidden="true"
            className={`h-1.5 w-1.5 rounded-full ${getStatusDotClass(statusTone)}`}
          />
          {statusLabel}
        </span>
      </div>
      {previewText ? (
        <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-[var(--ink-secondary)]">
          {previewText}
        </p>
      ) : null}
      <div className="mt-2 flex items-center justify-between gap-2 text-xs tabular-nums text-[var(--ink-muted)]">
        <span className="min-w-0 truncate">{metaLine}</span>
        <button
          type="button"
          onClick={onJump}
          className="motion-control inline-flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-xs font-semibold text-[var(--accent)] hover:bg-[var(--hover-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
        >
          <span>{jumpLabel}</span>
          <ChevronRightIcon className="h-3 w-3 shrink-0" />
        </button>
      </div>
    </div>
  );

  if (typeof document === 'undefined') return card;
  return createPortal(card, document.body);
}
