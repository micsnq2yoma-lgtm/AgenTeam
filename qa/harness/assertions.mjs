/**
 * ISS-022 PR C — Deterministic UI / Layout / Temporal QA Assertions.
 *
 * Aligned with `specs/DESIGN.md`, `R-13` (caret & backdrop sync), and
 * `R-14` (anti-flicker temporal probe).
 *
 * Each assertion provides:
 * 1. A pure deterministic evaluator (usable in unit tests & mutation canary).
 * 2. A Playwright `page` probe helper (when running against a live WebView2 CDP page).
 */

export const QA_ASSERTION_THRESHOLDS = Object.freeze({
  MAX_OVERLAP_AREA_PX2: 0,
  MAX_HORIZONTAL_OVERFLOW_PX: 1,
  MAX_CARD_HEIGHT_DELTA_PX: 2,
  MIN_VISIBLE_FONT_SIZE_PX: 12,
  MIN_ICON_HIT_TARGET_PX: 32,
  BACKDROP_SYNC_MAX_CHARS: 20_000,
  MAX_BACKDROP_SCROLL_DIFF_PX: 1,
  MIN_ANTI_FLICKER_WINDOW_MS: 500,
  MAX_ANTI_FLICKER_DRIFT_PX: 2,
});

/**
 * Compute axis-aligned bounding box intersection area in CSS px^2.
 */
export function computeRectIntersectionArea(rectA, rectB) {
  const xOverlap = Math.max(0, Math.min(rectA.right, rectB.right) - Math.max(rectA.left, rectB.left));
  const yOverlap = Math.max(0, Math.min(rectA.bottom, rectB.bottom) - Math.max(rectA.top, rectB.top));
  return xOverlap * yOverlap;
}

/**
 * 1. Zero Illegal Overlap Probe:
 * Verifies floating overlay (e.g. ATM floating ball) has 0 px^2 intersection
 * with protected controls (composer input, send button, attach button) AND
 * does not intercept hit-testing (`elementsFromPoint`) at protected targets.
 */
export function assertNoIllegalOverlap(snapshot) {
  const { floatingRect, protectedTargets = [] } = snapshot;
  const violations = [];

  if (!floatingRect) {
    return { ok: true, name: 'no-illegal-overlap', violations };
  }

  for (const target of protectedTargets) {
    const areaPx2 = computeRectIntersectionArea(floatingRect, target.rect);
    if (areaPx2 > QA_ASSERTION_THRESHOLDS.MAX_OVERLAP_AREA_PX2) {
      violations.push({
        targetId: target.id,
        reason: 'rect-intersection',
        intersectionAreaPx2: areaPx2,
      });
    }
    if (target.topHitBlockedByFloating === true) {
      violations.push({
        targetId: target.id,
        reason: 'elements-from-point-blocked',
        topHitId: target.topHitId ?? null,
      });
    }
  }

  return {
    ok: violations.length === 0,
    name: 'no-illegal-overlap',
    violations,
  };
}

/**
 * 2. Equal-Height Card Grid & Zero Horizontal Overflow Probe:
 * Verifies `scrollWidth <= clientWidth + 1` and per-grid card height delta <= 2 CSS px.
 */
export function assertCardGridAndNoOverflow(snapshot) {
  const { containers = [], cardGroups = [] } = snapshot;
  const violations = [];

  for (const container of containers) {
    const overflowPx = container.scrollWidth - container.clientWidth;
    if (overflowPx > QA_ASSERTION_THRESHOLDS.MAX_HORIZONTAL_OVERFLOW_PX) {
      violations.push({
        kind: 'horizontal-overflow',
        id: container.id,
        overflowPx,
        maxAllowedPx: QA_ASSERTION_THRESHOLDS.MAX_HORIZONTAL_OVERFLOW_PX,
      });
    }
  }

  for (const group of cardGroups) {
    const heights = (group.cards ?? []).map((card) => card.height).filter((h) => Number.isFinite(h));
    if (heights.length < 2) continue;
    const minHeight = Math.min(...heights);
    const maxHeight = Math.max(...heights);
    const deltaPx = maxHeight - minHeight;
    if (deltaPx > QA_ASSERTION_THRESHOLDS.MAX_CARD_HEIGHT_DELTA_PX) {
      violations.push({
        kind: 'card-height-mismatch',
        groupId: group.id,
        minHeight,
        maxHeight,
        deltaPx,
        maxAllowedPx: QA_ASSERTION_THRESHOLDS.MAX_CARD_HEIGHT_DELTA_PX,
      });
    }
  }

  return {
    ok: violations.length === 0,
    name: 'card-grid-and-no-overflow',
    violations,
  };
}

/**
 * 3. Typography & Hit-Target Probe (specs/DESIGN.md):
 * Verifies all visible text nodes have `fontSize >= 12px` and interactive icon
 * controls have hit target `>= 32x32 px`.
 */
export function assertTypographyAndHitTargets(snapshot) {
  const { textNodes = [], iconTargets = [] } = snapshot;
  const violations = [];

  for (const node of textNodes) {
    if (node.visible === false) continue;
    if (node.fontSizePx < QA_ASSERTION_THRESHOLDS.MIN_VISIBLE_FONT_SIZE_PX) {
      violations.push({
        kind: 'font-size-below-min',
        id: node.id,
        text: node.text ?? '',
        fontSizePx: node.fontSizePx,
        minAllowedPx: QA_ASSERTION_THRESHOLDS.MIN_VISIBLE_FONT_SIZE_PX,
      });
    }
  }

  for (const target of iconTargets) {
    if (target.visible === false) continue;
    if (
      target.width < QA_ASSERTION_THRESHOLDS.MIN_ICON_HIT_TARGET_PX ||
      target.height < QA_ASSERTION_THRESHOLDS.MIN_ICON_HIT_TARGET_PX
    ) {
      violations.push({
        kind: 'hit-target-too-small',
        id: target.id,
        width: target.width,
        height: target.height,
        minAllowedPx: QA_ASSERTION_THRESHOLDS.MIN_ICON_HIT_TARGET_PX,
      });
    }
  }

  return {
    ok: violations.length === 0,
    name: 'typography-and-hit-targets',
    violations,
  };
}

/**
 * 4. Caret & Backdrop Sync Probe (R-13):
 * - At textLength <= 20,000 (e.g. 19,999 / 20,000): backdrop must be enabled
 *   and `|backdropScrollTop - inputScrollTop| <= 1`, `|backdropScrollLeft - inputScrollLeft| <= 1`.
 * - At textLength > 20,000 (e.g. 20,001): backdrop must safely disable (`backdropEnabled === false`).
 */
export function assertCaretBackdropSync(samples) {
  const violations = [];

  for (const sample of samples) {
    const {
      label,
      textLength,
      backdropEnabled,
      inputScrollTop = 0,
      backdropScrollTop = 0,
      inputScrollLeft = 0,
      backdropScrollLeft = 0,
    } = sample;

    if (textLength > QA_ASSERTION_THRESHOLDS.BACKDROP_SYNC_MAX_CHARS) {
      if (backdropEnabled !== false) {
        violations.push({
          label,
          textLength,
          reason: 'backdrop-must-disable-over-20k',
          backdropEnabled,
        });
      }
      continue;
    }

    if (backdropEnabled !== true) {
      violations.push({
        label,
        textLength,
        reason: 'backdrop-must-enable-within-20k',
        backdropEnabled,
      });
      continue;
    }

    const topDiff = Math.abs(backdropScrollTop - inputScrollTop);
    const leftDiff = Math.abs(backdropScrollLeft - inputScrollLeft);
    if (
      topDiff > QA_ASSERTION_THRESHOLDS.MAX_BACKDROP_SCROLL_DIFF_PX ||
      leftDiff > QA_ASSERTION_THRESHOLDS.MAX_BACKDROP_SCROLL_DIFF_PX
    ) {
      violations.push({
        label,
        textLength,
        reason: 'backdrop-scroll-desync',
        topDiff,
        leftDiff,
        maxAllowedPx: QA_ASSERTION_THRESHOLDS.MAX_BACKDROP_SCROLL_DIFF_PX,
      });
    }
  }

  return {
    ok: violations.length === 0,
    name: 'caret-backdrop-sync',
    violations,
  };
}

/**
 * 5. Anti-Flicker Temporal Probe (R-14):
 * - Counts `loading` regressions (`false -> true` transitions after initial load).
 * - Measures continuous >= 500ms post-settle anchor drift (`maxY - minY <= 2 CSS px`).
 */
export function assertAntiFlickerTemporal(samples) {
  const violations = [];
  if (!Array.isArray(samples) || samples.length < 2) {
    violations.push({
      reason: 'insufficient-samples',
      sampleCount: Array.isArray(samples) ? samples.length : 0,
    });
    return {
      ok: false,
      name: 'anti-flicker-temporal',
      loadingRegressions: 0,
      anchorDriftPx: 0,
      settledWindowMs: 0,
      violations,
    };
  }

  let loadingRegressions = 0;
  let seenLoaded = false;
  for (let i = 0; i < samples.length; i += 1) {
    const isLoading = Boolean(samples[i].loading);
    if (!isLoading) {
      seenLoaded = true;
    } else if (seenLoaded) {
      loadingRegressions += 1;
    }
  }

  if (loadingRegressions > 0) {
    violations.push({
      reason: 'loading-regression-detected',
      loadingRegressions,
    });
  }

  // Partition into contiguous settled runs where `loading === false` and `settled === true`.
  // Any `loading === true` or `settled !== true` sample breaks continuity so a flicker
  // in the middle cannot be masked by global min/max timestamps.
  const contiguousRuns = [];
  let currentRun = [];
  for (const sample of samples) {
    if (sample.settled === true && !sample.loading) {
      currentRun.push(sample);
    } else if (currentRun.length > 0) {
      contiguousRuns.push(currentRun);
      currentRun = [];
    }
  }
  if (currentRun.length > 0) {
    contiguousRuns.push(currentRun);
  }

  let longestSettledWindowMs = 0;
  let maxRunDriftPx = 0;
  let hasQualifyingSettledRun = false;

  for (const run of contiguousRuns) {
    if (run.length < 2) continue;
    const timestamps = run.map((s) => s.timestampMs);
    const runWindowMs = Math.max(...timestamps) - Math.min(...timestamps);
    const ys = run.map((s) => s.anchorY);
    const runDriftPx = Math.max(...ys) - Math.min(...ys);

    if (runWindowMs > longestSettledWindowMs) {
      longestSettledWindowMs = runWindowMs;
    }
    if (runDriftPx > maxRunDriftPx) {
      maxRunDriftPx = runDriftPx;
    }
    if (runWindowMs >= QA_ASSERTION_THRESHOLDS.MIN_ANTI_FLICKER_WINDOW_MS) {
      hasQualifyingSettledRun = true;
    }
    if (runDriftPx > QA_ASSERTION_THRESHOLDS.MAX_ANTI_FLICKER_DRIFT_PX) {
      violations.push({
        reason: 'post-settle-anchor-drift',
        anchorDriftPx: runDriftPx,
        maxAllowedPx: QA_ASSERTION_THRESHOLDS.MAX_ANTI_FLICKER_DRIFT_PX,
      });
    }
  }

  if (contiguousRuns.length === 0) {
    violations.push({
      reason: 'no-settled-window',
      settledSampleCount: 0,
    });
  } else if (!hasQualifyingSettledRun) {
    violations.push({
      reason: 'settled-window-too-short',
      settledWindowMs: longestSettledWindowMs,
      minRequiredMs: QA_ASSERTION_THRESHOLDS.MIN_ANTI_FLICKER_WINDOW_MS,
    });
  }

  return {
    ok: violations.length === 0,
    name: 'anti-flicker-temporal',
    loadingRegressions,
    anchorDriftPx: maxRunDriftPx,
    settledWindowMs: longestSettledWindowMs,
    violations,
  };
}

/**
 * Live Playwright CDP Page Probe for Zero Illegal Overlap.
 */
export async function probeNoIllegalOverlapOnPage(page, selectors) {
  const snapshot = await page.evaluate(({ floatingSelector, protectedSelectors }) => {
    const floatingEl = document.querySelector(floatingSelector);
    if (!floatingEl) {
      return { floatingRect: null, protectedTargets: [] };
    }
    const f = floatingEl.getBoundingClientRect();
    const floatingRect = { left: f.left, top: f.top, right: f.right, bottom: f.bottom };
    const protectedTargets = [];
    for (const sel of protectedSelectors) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const hitStack = typeof document.elementsFromPoint === 'function' ? document.elementsFromPoint(cx, cy) : [];
      const topEl = hitStack[0] ?? null;
      const topHitBlockedByFloating = Boolean(topEl && (topEl === floatingEl || floatingEl.contains(topEl)));
      protectedTargets.push({
        id: sel,
        rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
        topHitBlockedByFloating,
        topHitId: topEl?.id ?? topEl?.tagName ?? null,
      });
    }
    return { floatingRect, protectedTargets };
  }, selectors);

  return assertNoIllegalOverlap(snapshot);
}

/**
 * Live Playwright CDP Page Probe for Equal-Height Card Grids & Overflow.
 */
export async function probeCardGridAndOverflowOnPage(page, selectors) {
  const snapshot = await page.evaluate(({ containerSelectors, cardGroupSelectors }) => {
    const containers = containerSelectors
      .map((sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        return { id: sel, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
      })
      .filter(Boolean);

    const cardGroups = cardGroupSelectors.map(({ id, cardSelector }) => {
      const cards = Array.from(document.querySelectorAll(cardSelector)).map((el, idx) => ({
        id: `${id}#${idx}`,
        height: el.getBoundingClientRect().height,
      }));
      return { id, cards };
    });

    return { containers, cardGroups };
  }, selectors);

  return assertCardGridAndNoOverflow(snapshot);
}
