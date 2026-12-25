import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { productName } from '@/assets/brand/brand';
import { AgenTeamBrandMarkIcon } from '@/components/icons';
import {
  computeElectricArcGapPx,
  computeElectricIntensity,
  drawElectricArc,
  drawElectricATMLogo,
  ELECTRIC_ARC_BLEED_X,
  ELECTRIC_ARC_CANVAS_HEIGHT,
  ELECTRIC_LOGO_CSS_SIZE,
  fitElectricCanvas,
  resolveElectricPalette,
} from './sidebarBrandElectricRenderer';

export interface SidebarBrandElectricProps {
  expanded: boolean;
  searchAvailable: boolean;
  committedWidth: number;
  brandMarkSrc: string;
  wordmarkSlot: (content: ReactNode) => ReactNode;
}

const LIGHTNING_TICK_INTERVAL_MS = 52;

function readPrefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Sidebar brand row with a stretch-activated electric easter egg:
 * - At narrow/default width (or collapsed rail), renders the calm static ATM
 *   mark and equidistant single-text ProductWordmark with zero rAF overhead.
 * - When dragged wider than the threshold, smoothly separates AGEN — T — EAM
 *   with live dual-strand white-core golden lightning and morphs the ATM mark
 *   into spiky shocked robots with triangle lightning.
 */
export function SidebarBrandElectric({
  expanded,
  searchAvailable,
  committedWidth,
  brandMarkSrc,
  wordmarkSlot,
}: SidebarBrandElectricProps) {
  const brandRef = useRef<HTMLDivElement>(null);
  const logoCanvasRef = useRef<HTMLCanvasElement>(null);
  const ntArcSlotRef = useRef<HTMLSpanElement>(null);
  const teArcSlotRef = useRef<HTMLSpanElement>(null);
  const ntArcCanvasRef = useRef<HTMLCanvasElement>(null);
  const teArcCanvasRef = useRef<HTMLCanvasElement>(null);

  const [observedWidth, setObservedWidth] = useState<number>(committedWidth);
  const [prefersReducedMotion, setPrefersReducedMotion] = useState<boolean>(readPrefersReducedMotion);

  // Sync with committedWidth whenever preference changes (e.g. double-click reset,
  // keyboard resize, or unit test prop updates when ResizeObserver is inactive).
  useEffect(() => {
    setObservedWidth(committedWidth);
  }, [committedWidth]);

  // Track real-time sidebar width during pointer drag without re-rendering GlobalSidebar.
  useEffect(() => {
    if (!expanded || typeof ResizeObserver === 'undefined') return;
    const hostRow = brandRef.current?.parentElement;
    if (!hostRow) return;

    const initialRectWidth = Math.round(hostRow.getBoundingClientRect().width);
    if (initialRectWidth > 0) {
      setObservedWidth((prev) => (prev === initialRectWidth ? prev : initialRectWidth));
    }

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const nextWidth = Math.round(entry.contentRect.width);
      if (nextWidth > 0) {
        setObservedWidth((prev) => (prev === nextWidth ? prev : nextWidth));
      }
    });
    observer.observe(hostRow);
    return () => {
      observer.disconnect();
    };
  }, [expanded]);

  // Respect prefers-reduced-motion dynamically.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mediaQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    const handleChange = () => {
      setPrefersReducedMotion(mediaQuery.matches);
    };
    setPrefersReducedMotion(mediaQuery.matches);
    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', handleChange);
      return () => mediaQuery.removeEventListener('change', handleChange);
    }
    mediaQuery.addListener?.(handleChange);
    return () => mediaQuery.removeListener?.(handleChange);
  }, []);

  const effectiveWidth = observedWidth > 0 ? observedWidth : committedWidth;
  const intensity = computeElectricIntensity(effectiveWidth, expanded);
  const isElectricActive = intensity > 0;
  const arcGapPx = computeElectricArcGapPx(effectiveWidth, intensity);

  // Keep latest values in refs so the rAF loop stays mounted smoothly across
  // width changes while dragging without tearing down and restarting every pixel.
  const intensityRef = useRef(intensity);
  const arcGapRef = useRef(arcGapPx);
  useLayoutEffect(() => {
    intensityRef.current = intensity;
    arcGapRef.current = arcGapPx;
  }, [intensity, arcGapPx]);

  const paintElectricFrame = useCallback((tick: number) => {
    const currentIntensity = intensityRef.current;
    const currentArcGap = arcGapRef.current;
    if (currentIntensity <= 0) return;

    const isDark = typeof document !== 'undefined'
      && document.documentElement.dataset.colorScheme === 'dark';
    const accentColor = brandRef.current && typeof window !== 'undefined'
      ? window.getComputedStyle(brandRef.current).getPropertyValue('--accent').trim()
      : '';
    const pal = resolveElectricPalette(isDark, accentColor);

    const logoCanvas = logoCanvasRef.current;
    if (logoCanvas) {
      const ctx = fitElectricCanvas(logoCanvas, ELECTRIC_LOGO_CSS_SIZE, ELECTRIC_LOGO_CSS_SIZE);
      if (ctx) {
        drawElectricATMLogo(ctx, ELECTRIC_LOGO_CSS_SIZE, currentIntensity, tick, pal);
      }
    }

    const drawGapArc = (
      slotEl: HTMLSpanElement | null,
      canvas: HTMLCanvasElement | null,
      seedSalt: number,
    ) => {
      const measuredW = slotEl ? Math.round(slotEl.getBoundingClientRect().width) : 0;
      const gapW = measuredW > 0 ? measuredW : currentArcGap;
      if (!canvas || gapW <= 1) return;
      const cssW = gapW + ELECTRIC_ARC_BLEED_X * 2;
      const cssH = ELECTRIC_ARC_CANVAS_HEIGHT;
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;
      const ctx = fitElectricCanvas(canvas, cssW, cssH);
      if (!ctx) return;

      ctx.clearRect(0, 0, cssW, cssH);
      const cy = cssH / 2;
      const x1 = ELECTRIC_ARC_BLEED_X;
      const x2 = cssW - ELECTRIC_ARC_BLEED_X;
      const segments = Math.max(6, Math.min(20, Math.round(gapW / 8)));
      const forks = Math.max(2, Math.min(5, Math.round(2 + 3 * currentIntensity)));

      drawElectricArc(ctx, x1, cy, x2, cy, {
        intensity: currentIntensity,
        seed: tick * 509 + seedSalt,
        thickness: 2.55,
        amplitude: 3.8,
        segments,
        forkCount: forks,
        scale: 1,
        pal,
      });
    };

    drawGapArc(ntArcSlotRef.current, ntArcCanvasRef.current, 17);
    drawGapArc(teArcSlotRef.current, teArcCanvasRef.current, 89);
  }, []);

  useEffect(() => {
    if (!isElectricActive || prefersReducedMotion) {
      return;
    }

    let rafId: number | null = null;
    let tick = 1;
    let lastSwap = 0;

    paintElectricFrame(tick);

    const step = (now: number) => {
      if (now - lastSwap >= LIGHTNING_TICK_INTERVAL_MS) {
        tick = (tick + 1) % 100000;
        lastSwap = now;
      }
      paintElectricFrame(tick);
      rafId = requestAnimationFrame(step);
    };

    rafId = requestAnimationFrame(step);

    return () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    };
  }, [isElectricActive, paintElectricFrame, prefersReducedMotion]);

  // Under prefers-reduced-motion, paint one static snapshot per width change with zero rAF loop.
  useEffect(() => {
    if (!isElectricActive || !prefersReducedMotion) return;
    paintElectricFrame(1);
  }, [arcGapPx, intensity, isElectricActive, paintElectricFrame, prefersReducedMotion]);

  const wordmarkContent = isElectricActive ? (
    <span
      className="agenteam-wordmark global-sidebar-brand-electric-wordmark"
      role="img"
      aria-label={productName}
      data-electric-wordmark="true"
    >
      <span className="global-sidebar-brand-electric-group" aria-hidden="true">AGEN</span>
      <span
        ref={ntArcSlotRef}
        className="global-sidebar-brand-electric-arc-slot"
        aria-hidden="true"
        data-electric-arc="nt"
      >
        <canvas
          ref={ntArcCanvasRef}
          className="global-sidebar-brand-electric-arc-canvas pointer-events-none"
          style={{
            width: `${arcGapPx + ELECTRIC_ARC_BLEED_X * 2}px`,
            height: `${ELECTRIC_ARC_CANVAS_HEIGHT}px`,
          }}
        />
      </span>
      <span
        className="agenteam-wordmark-accent global-sidebar-brand-electric-accent"
        aria-hidden="true"
        style={{
          textShadow: intensity > 0.1
            ? `0 0 ${Math.round(5 * intensity)}px rgba(255, 192, 32, 0.55)`
            : undefined,
        }}
      >
        T
      </span>
      <span
        ref={teArcSlotRef}
        className="global-sidebar-brand-electric-arc-slot"
        aria-hidden="true"
        data-electric-arc="te"
      >
        <canvas
          ref={teArcCanvasRef}
          className="global-sidebar-brand-electric-arc-canvas pointer-events-none"
          style={{
            width: `${arcGapPx + ELECTRIC_ARC_BLEED_X * 2}px`,
            height: `${ELECTRIC_ARC_CANVAS_HEIGHT}px`,
          }}
        />
      </span>
      <span className="global-sidebar-brand-electric-group" aria-hidden="true">EA<span className="agenteam-wordmark-tail">M</span></span>
    </span>
  ) : (
    <span
      className="agenteam-wordmark global-sidebar-brand-static-wordmark"
      role="img"
      aria-label={productName}
      data-static-wordmark="true"
    >
      <span aria-hidden="true">A</span>
      <span aria-hidden="true">G</span>
      <span aria-hidden="true">E</span>
      <span aria-hidden="true">N</span>
      <span className="agenteam-wordmark-accent" aria-hidden="true">T</span>
      <span aria-hidden="true">E</span>
      <span aria-hidden="true">A</span>
      <span className="agenteam-wordmark-tail" aria-hidden="true">M</span>
    </span>
  );

  return (
    <div
      ref={brandRef}
      aria-hidden={!expanded && searchAvailable}
      inert={!expanded && searchAvailable}
      className={`global-sidebar-brand flex h-10 items-center text-left ${
        expanded ? 'min-w-0' : 'w-10 overflow-hidden'
      }`}
      data-global-sidebar-brand
      data-electric-active={isElectricActive ? 'true' : 'false'}
      data-electric-intensity={intensity.toFixed(2)}
    >
      <span className="global-sidebar-brand-icon-slot relative shrink-0" data-brand-mark-src={brandMarkSrc}>
        <AgenTeamBrandMarkIcon
          aria-hidden="true"
          className={`global-sidebar-brand-icon shrink-0${isElectricActive ? ' opacity-0' : ''}`}
          data-global-sidebar-brand-icon
        />
        {isElectricActive && (
          <canvas
            ref={logoCanvasRef}
            aria-hidden="true"
            className="global-sidebar-brand-electric-logo pointer-events-none"
            data-electric-logo="true"
          />
        )}
      </span>
      {wordmarkSlot(wordmarkContent)}
    </div>
  );
}
