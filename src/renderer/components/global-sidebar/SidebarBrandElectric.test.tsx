import { act, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import {
  GLOBAL_SIDEBAR_DEFAULT_WIDTH,
  GLOBAL_SIDEBAR_MAX_WIDTH,
  GLOBAL_SIDEBAR_MIN_WIDTH,
} from '@/utils/globalSidebarPreference';
import { SidebarBrandElectric } from './SidebarBrandElectric';
import {
  computeElectricArcGapPx,
  computeElectricIntensity,
  drawElectricArc,
  drawElectricATMLogo,
  ELECTRIC_LOGO_CSS_SIZE,
  resolveElectricPalette,
  SIDEBAR_BRAND_ELECTRIC_THRESHOLD_WIDTH,
} from './sidebarBrandElectricRenderer';

class MockResizeObserver {
  static instances: MockResizeObserver[] = [];

  private readonly callback: ResizeObserverCallback;
  observed: Element[] = [];

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    MockResizeObserver.instances.push(this);
  }

  observe(target: Element): void {
    this.observed.push(target);
  }

  unobserve(target: Element): void {
    this.observed = this.observed.filter((item) => item !== target);
  }

  disconnect(): void {
    this.observed = [];
  }

  triggerWidth(width: number): void {
    const entries = this.observed.map((target) => ({
      target,
      contentRect: { width, height: 48 } as DOMRectReadOnly,
      borderBoxSize: [],
      contentBoxSize: [],
      devicePixelContentBoxSize: [],
    })) as ResizeObserverEntry[];
    this.callback(entries, this as unknown as ResizeObserver);
  }
}

function createMockCanvasContext(): CanvasRenderingContext2D {
  return {
    save: vi.fn(),
    restore: vi.fn(),
    scale: vi.fn(),
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    arc: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    globalAlpha: 1,
    shadowColor: '',
    shadowBlur: 0,
  } as unknown as CanvasRenderingContext2D;
}

describe('SidebarBrandElectric', () => {
  let nextRafId = 1;
  let rafSpy: MockInstance<(callback: FrameRequestCallback) => number>;
  let cancelRafSpy: MockInstance<(handle: number) => void>;
  let originalResizeObserver: typeof ResizeObserver | undefined;
  let originalMatchMedia: typeof window.matchMedia | undefined;
  let reducedMotionMatches = false;

  beforeEach(() => {
    nextRafId = 1;
    reducedMotionMatches = false;
    MockResizeObserver.instances = [];
    originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion') ? reducedMotionMatches : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => nextRafId++);
    cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
  });

  afterEach(() => {
    rafSpy.mockRestore();
    cancelRafSpy.mockRestore();
    if (originalResizeObserver) {
      globalThis.ResizeObserver = originalResizeObserver;
    }
    if (originalMatchMedia) {
      window.matchMedia = originalMatchMedia;
    }
  });

  function renderBrand(props: { expanded?: boolean; committedWidth?: number } = {}) {
    const { expanded = true, committedWidth = GLOBAL_SIDEBAR_DEFAULT_WIDTH } = props;
    return render(
      <div data-global-sidebar-brand-row>
        <SidebarBrandElectric
          expanded={expanded}
          searchAvailable={false}
          committedWidth={committedWidth}
          brandMarkSrc="/brand-mark.svg"
          wordmarkSlot={(content) => (
            <span
              className="theme-product-wordmark global-sidebar-copy min-w-0 truncate text-sm font-medium"
              aria-hidden={!expanded}
              data-global-sidebar-brand-name
            >
              {content}
            </span>
          )}
        />
      </div>,
    );
  }

  it('stays completely static with zero rAF overhead at narrow and default widths', () => {
    const { container, rerender } = renderBrand({ committedWidth: GLOBAL_SIDEBAR_MIN_WIDTH });

    for (const width of [
      GLOBAL_SIDEBAR_MIN_WIDTH,
      GLOBAL_SIDEBAR_DEFAULT_WIDTH,
      SIDEBAR_BRAND_ELECTRIC_THRESHOLD_WIDTH,
    ]) {
      rerender(
        <div data-global-sidebar-brand-row>
          <SidebarBrandElectric
            expanded
            searchAvailable={false}
            committedWidth={width}
            brandMarkSrc="/brand-mark.svg"
            wordmarkSlot={(content) => (
              <span
                className="theme-product-wordmark global-sidebar-copy min-w-0 truncate text-sm font-medium"
                aria-hidden={false}
                data-global-sidebar-brand-name
              >
                {content}
              </span>
            )}
          />
        </div>,
      );

      const brand = container.querySelector('[data-global-sidebar-brand]');
      const icon = container.querySelector('[data-global-sidebar-brand-icon]');
      expect(brand).toHaveAttribute('data-electric-active', 'false');
      expect(brand).toHaveAttribute('data-electric-intensity', '0.00');
      expect(icon).not.toHaveClass('opacity-0');
      expect(container.querySelector('[data-electric-logo]')).toBeNull();
      expect(container.querySelector('[data-electric-arc="nt"]')).toBeNull();
      expect(container.querySelector('[data-electric-arc="te"]')).toBeNull();
      const staticWordmark = screen.getByRole('img', { name: 'AgenTeam' });
      expect(staticWordmark).toBeInTheDocument();
      expect(staticWordmark).toHaveAttribute('data-static-wordmark', 'true');
      expect(staticWordmark).toHaveClass('global-sidebar-brand-static-wordmark');
      expect(staticWordmark.textContent).toBe('AGENTEAM');
    }

    expect(rafSpy).not.toHaveBeenCalled();
  });

  it('never activates electric arcs or rAF while collapsed even with a wide saved width', () => {
    const { container } = renderBrand({
      expanded: false,
      committedWidth: GLOBAL_SIDEBAR_MAX_WIDTH,
    });

    const brand = container.querySelector('[data-global-sidebar-brand]');
    expect(brand).toHaveAttribute('data-electric-active', 'false');
    expect(container.querySelector('[data-electric-logo]')).toBeNull();
    expect(container.querySelector('[data-electric-arc="nt"]')).toBeNull();
    expect(container.querySelector('[data-electric-arc="te"]')).toBeNull();
    expect(rafSpy).not.toHaveBeenCalled();
  });

  it('activates N-T and T-E arcs plus shocked ATM logo when stretched beyond threshold and preserves brand DOM contracts', () => {
    const { container } = renderBrand({ committedWidth: GLOBAL_SIDEBAR_DEFAULT_WIDTH });
    const initialIcon = container.querySelector('[data-global-sidebar-brand-icon]');
    const observer = MockResizeObserver.instances[0];
    expect(observer).toBeDefined();

    act(() => {
      observer.triggerWidth(420);
    });

    const brand = container.querySelector('[data-global-sidebar-brand]');
    const brandName = container.querySelector('[data-global-sidebar-brand-name]') as HTMLElement;
    expect(brand).toHaveAttribute('data-electric-active', 'true');
    expect(Number(brand?.getAttribute('data-electric-intensity'))).toBeGreaterThan(0.5);

    // Original icon DOM node stays mounted (no unmount/remount churn)
    expect(container.querySelector('[data-global-sidebar-brand-icon]')).toBe(initialIcon);
    expect(initialIcon).toHaveClass('opacity-0');

    expect(container.querySelector('[data-electric-logo="true"]')).toBeInTheDocument();
    const ntSlot = container.querySelector('[data-electric-arc="nt"]') as HTMLElement;
    const teSlot = container.querySelector('[data-electric-arc="te"]') as HTMLElement;
    expect(ntSlot).toBeInTheDocument();
    expect(teSlot).toBeInTheDocument();
    // Arc slots rely on flex-1 layout (no hardcoded inline pixel width) to flush-align with the nav tray.
    expect(ntSlot.style.width).toBe('');
    expect(teSlot.style.width).toBe('');
    // Electric mode renders only a single wordmark node (no duplicate sr-only ProductWordmark ghost).
    const electricWordmark = within(brandName).getByRole('img', { name: 'AgenTeam' });
    expect(electricWordmark).toHaveAttribute('data-electric-wordmark', 'true');
    expect(brandName.querySelectorAll('.agenteam-wordmark')).toHaveLength(1);
    expect(brandName.querySelector('.sr-only')).toBeNull();
    expect((brandName.textContent ?? '').match(/AGEN/g)).toHaveLength(1);
    expect(rafSpy).toHaveBeenCalledTimes(1);

    // Dragging back to default narrow width immediately cancels rAF and restores calm state
    act(() => {
      observer.triggerWidth(GLOBAL_SIDEBAR_DEFAULT_WIDTH);
    });

    expect(brand).toHaveAttribute('data-electric-active', 'false');
    expect(initialIcon).not.toHaveClass('opacity-0');
    expect(container.querySelector('[data-electric-logo]')).toBeNull();
    expect(container.querySelector('[data-electric-arc="nt"]')).toBeNull();
    expect(container.querySelector('[data-electric-arc="te"]')).toBeNull();
    expect(cancelRafSpy).toHaveBeenCalledWith(1);
  });

  it('cancels the active animation frame on unmount without leaking', () => {
    const { unmount } = renderBrand({ committedWidth: GLOBAL_SIDEBAR_MAX_WIDTH });
    expect(rafSpy).toHaveBeenCalledTimes(1);

    unmount();
    expect(cancelRafSpy).toHaveBeenCalledWith(1);
  });

  it('respects prefers-reduced-motion by rendering statically without starting a rAF loop', () => {
    reducedMotionMatches = true;
    const { container } = renderBrand({ committedWidth: GLOBAL_SIDEBAR_MAX_WIDTH });

    const brand = container.querySelector('[data-global-sidebar-brand]');
    expect(brand).toHaveAttribute('data-electric-active', 'true');
    expect(container.querySelector('[data-electric-logo="true"]')).toBeInTheDocument();
    const ntSlot = container.querySelector('[data-electric-arc="nt"]') as HTMLElement;
    const teSlot = container.querySelector('[data-electric-arc="te"]') as HTMLElement;
    expect(ntSlot).toBeInTheDocument();
    expect(teSlot).toBeInTheDocument();
    // Arc slots rely on flex-1 layout (no hardcoded inline pixel width) to flush-align with the nav tray.
    expect(ntSlot.style.width).toBe('');
    expect(teSlot.style.width).toBe('');
    expect(container.querySelector('.agenteam-wordmark-tail')).toHaveTextContent('M');
    expect(rafSpy).not.toHaveBeenCalled();
  });

  it('computes monotonic intensity/gap values and renders dual-strand white-core golden lightning & shocked ATM mark', () => {
    expect(computeElectricIntensity(224, true)).toBe(0);
    expect(computeElectricIntensity(256, true)).toBe(0);
    expect(computeElectricIntensity(SIDEBAR_BRAND_ELECTRIC_THRESHOLD_WIDTH, true)).toBe(0);
    expect(computeElectricIntensity(480, false)).toBe(0);

    const midIntensity = computeElectricIntensity(372, true);
    const maxIntensity = computeElectricIntensity(480, true);
    expect(midIntensity).toBeGreaterThan(0);
    expect(midIntensity).toBeLessThan(maxIntensity);
    expect(maxIntensity).toBe(1);

    expect(computeElectricArcGapPx(256, 0)).toBe(0);
    expect(computeElectricArcGapPx(372, midIntensity)).toBeGreaterThan(0);
    expect(computeElectricArcGapPx(480, maxIntensity)).toBeGreaterThan(
      computeElectricArcGapPx(372, midIntensity),
    );

    const ctx = createMockCanvasContext();
    const lightPal = resolveElectricPalette(false, '#B85C38');
    const darkPal = resolveElectricPalette(true);
    expect(lightPal.goldMain).toBe('#FFB800');
    expect(lightPal.goldBright).toBe('#FFD426');
    expect(lightPal.coreWhite).toBe('#FFFFFF');
    expect(darkPal.darkBotShockRim).not.toBeNull();

    drawElectricArc(ctx, 4, 18, 84, 18, {
      intensity: 1,
      seed: 526,
      pal: lightPal,
    });
    expect(ctx.fill).toHaveBeenCalled();
    expect(ctx.stroke).toHaveBeenCalled();

    drawElectricATMLogo(ctx, 44, 1, 3, darkPal);
    expect(ctx.clearRect).toHaveBeenCalledWith(0, 0, 44, 44);
    expect(ctx.arc).toHaveBeenCalled();
  });

  it('keeps the electric logo canvas at the 5%-shrunk brand scale on every frame', () => {
    expect(ELECTRIC_LOGO_CSS_SIZE).toBeCloseTo(48 * 0.95, 5);
    expect(ELECTRIC_LOGO_CSS_SIZE).toBe(45.6);

    const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue(createMockCanvasContext());
    try {
      const { container } = renderBrand({ committedWidth: GLOBAL_SIDEBAR_MAX_WIDTH });
      const logoCanvas = container.querySelector('[data-electric-logo="true"]') as HTMLCanvasElement;
      expect(logoCanvas).toBeInTheDocument();
      // jsdom devicePixelRatio is 1: the fitted backing store must match the CSS box exactly.
      expect(logoCanvas.width).toBe(Math.round(ELECTRIC_LOGO_CSS_SIZE));
      expect(logoCanvas.height).toBe(Math.round(ELECTRIC_LOGO_CSS_SIZE));
      expect(logoCanvas.width).toBe(46);
    } finally {
      getContextSpy.mockRestore();
    }
  });
});
