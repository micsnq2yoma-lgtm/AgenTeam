#!/usr/bin/env node
/**
 * ISS-022 PR C — Mutation Canary Suite (Lock 1).
 *
 * Self-tests `qa/harness/assertions.mjs` against 4 built-in known-bad HTML/DOM
 * snapshots rendered via real `jsdom` DOM trees (no regex parsing, no hardcoded
 * hit results):
 *   1. Floating ball overlapping send button (`intersectionAreaPx2 > 0` AND
 *      real z-order `elementsFromPoint` hit interception).
 *   2. 10px illegal small text (`fontSizePx < 12`).
 *   3. 24px card height mismatch (`deltaPx > 2`).
 *   4. `loading` regression flicker (`loading: false -> true` + drift).
 *
 * Contract: 4/4 known-bad cases MUST be caught (`caught === 4 && missed === 0`).
 * If ANY known-bad case slips through, overall verdict is `BLOCKED`.
 */

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import {
  assertAntiFlickerTemporal,
  assertCardGridAndNoOverflow,
  assertNoIllegalOverlap,
  assertTypographyAndHitTargets,
} from './assertions.mjs';

function parsePx(value, fallback = 0) {
  if (typeof value !== 'string' || value.trim().length === 0) return fallback;
  const match = value.trim().match(/^(-?\d+(?:\.\d+)?)px$/i);
  return match ? Number(match[1]) : fallback;
}

function getElementRect(el) {
  const left = parsePx(el.style.left, 0);
  const top = parsePx(el.style.top, 0);
  const width = parsePx(el.style.width, 0);
  const height = parsePx(el.style.height, 0);
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
  };
}

function getElementZIndex(el) {
  const raw = el.style.zIndex;
  if (!raw || raw === 'auto') return 0;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Deterministic DOM-backed `elementsFromPoint(doc, x, y)` using real JSDOM
 * element geometry, `pointer-events`, `display`/`visibility`, `z-index`,
 * and DOM paint order (later siblings paint on top at equal z-index).
 */
export function elementsFromPointInDom(doc, x, y) {
  const candidates = [];
  const allElements = Array.from(doc.body.querySelectorAll('*'));
  allElements.forEach((el, domIndex) => {
    if (el.style.display === 'none' || el.style.visibility === 'hidden') return;
    if (el.style.pointerEvents === 'none') return;
    const rect = getElementRect(el);
    if (rect.width <= 0 || rect.height <= 0) return;
    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
      candidates.push({ el, zIndex: getElementZIndex(el), domIndex });
    }
  });
  candidates.sort((a, b) => {
    if (b.zIndex !== a.zIndex) return b.zIndex - a.zIndex;
    return b.domIndex - a.domIndex;
  });
  return candidates.map((entry) => entry.el);
}

/**
 * Evaluate overlap + real `elementsFromPoint` hit interception on an HTML DOM.
 */
export function evaluateOverlapHtmlInDom(html) {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`);
  const { document: doc } = dom.window;
  try {
    const floatingEl = doc.querySelector('[data-floating="true"]');
    const protectedEls = Array.from(doc.querySelectorAll('[data-protected="true"]'));

    const floatingRect = floatingEl ? getElementRect(floatingEl) : null;
    const protectedTargets = protectedEls.map((el) => {
      const rect = getElementRect(el);
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const hitStack = elementsFromPointInDom(doc, centerX, centerY);
      const topEl = hitStack[0] ?? null;
      const topHitBlockedByFloating = Boolean(
        floatingEl && topEl && (topEl === floatingEl || floatingEl.contains(topEl)),
      );
      return {
        id: el.id || el.tagName.toLowerCase(),
        rect,
        topHitBlockedByFloating,
        topHitId: topEl?.id || topEl?.tagName.toLowerCase() || null,
      };
    });

    return assertNoIllegalOverlap({ floatingRect, protectedTargets });
  } finally {
    dom.window.close();
  }
}

export const KNOWN_BAD_MUTATION_FIXTURES = Object.freeze([
  {
    id: 'canary-1-floating-overlap-send',
    description: 'ATM floating ball overlaps composer send button and intercepts center hit-test',
    html: [
      '<div id="viewport" style="left:0px;top:0px;width:1280px;height:800px;position:relative">',
      '  <button id="composer-send-btn" data-protected="true" style="left:1120px;top:720px;width:44px;height:44px;z-index:10">发送</button>',
      '  <button id="atm-floating-ball" data-floating="true" style="left:1124px;top:720px;width:54px;height:54px;z-index:50">ATM</button>',
      '</div>',
    ].join('\n'),
    evaluate(html) {
      return evaluateOverlapHtmlInDom(html);
    },
  },
  {
    id: 'canary-2-illegal-10px-text',
    description: 'Visible metadata label renders at illegal 10px font-size (< 12px DESIGN.md floor)',
    html: [
      '<div id="card-meta">',
      '  <span id="ok-title" data-text="true" style="font-size:14px">组织插件</span>',
      '  <span id="bad-caption" data-text="true" style="font-size:10px">非法超小字号说明</span>',
      '</div>',
    ].join('\n'),
    evaluate(html) {
      const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`);
      const { document: doc } = dom.window;
      try {
        const textNodes = Array.from(doc.querySelectorAll('[data-text="true"]')).map((el) => ({
          id: el.id || el.tagName.toLowerCase(),
          text: (el.textContent ?? '').trim(),
          fontSizePx: parsePx(el.style.fontSize, 14),
          visible: el.style.display !== 'none' && el.style.visibility !== 'hidden',
        }));
        return assertTypographyAndHitTargets({ textNodes, iconTargets: [] });
      } finally {
        dom.window.close();
      }
    },
  },
  {
    id: 'canary-3-card-height-mismatch-24px',
    description: 'Plugin grid cards differ in height by 24px (> 2px equal-height threshold)',
    html: [
      '<div id="org-plugins-grid" style="width:960px">',
      '  <article id="card-1" data-card="true" style="height:68px">Plugin A</article>',
      '  <article id="card-2" data-card="true" style="height:68px">Plugin B</article>',
      '  <article id="card-3" data-card="true" style="height:92px">Plugin C (stretched +24px)</article>',
      '</div>',
    ].join('\n'),
    evaluate(html) {
      const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`);
      const { document: doc } = dom.window;
      try {
        const gridEl = doc.querySelector('#org-plugins-grid');
        const gridWidth = gridEl ? parsePx(gridEl.style.width, 960) : 960;
        const cards = Array.from(doc.querySelectorAll('[data-card="true"]')).map((el) => ({
          id: el.id || el.tagName.toLowerCase(),
          height: parsePx(el.style.height, 0),
        }));
        return assertCardGridAndNoOverflow({
          containers: [{ id: 'org-plugins-grid', scrollWidth: gridWidth, clientWidth: gridWidth }],
          cardGroups: [{ id: 'org-plugins-grid', cards }],
        });
      } finally {
        dom.window.close();
      }
    },
  },
  {
    id: 'canary-4-loading-regression-flicker',
    description: 'Notification jump triggers loading regression (false -> true) and anchor jump',
    html: [
      '<section id="chat-timeline">',
      '  <div data-frame="0" data-ts="0" data-loading="true" data-settled="false" data-anchor-y="420">init</div>',
      '  <div data-frame="1" data-ts="100" data-loading="false" data-settled="true" data-anchor-y="420">loaded</div>',
      '  <div data-frame="2" data-ts="250" data-loading="true" data-settled="true" data-anchor-y="580">flicker-regression</div>',
      '  <div data-frame="3" data-ts="650" data-loading="false" data-settled="true" data-anchor-y="420">recovered</div>',
      '</section>',
    ].join('\n'),
    evaluate(html) {
      const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`);
      const { document: doc } = dom.window;
      try {
        const samples = Array.from(doc.querySelectorAll('[data-frame]')).map((el) => ({
          timestampMs: Number(el.getAttribute('data-ts')),
          loading: el.getAttribute('data-loading') === 'true',
          settled: el.getAttribute('data-settled') === 'true',
          anchorY: Number(el.getAttribute('data-anchor-y')),
        }));
        return assertAntiFlickerTemporal(samples);
      } finally {
        dom.window.close();
      }
    },
  },
]);

/**
 * Run all known-bad mutation canaries.
 * Returns `{ verdict: 'PASS' | 'BLOCKED', total, caught, missed, cases }`.
 */
export function runMutationCanarySuite(fixtures = KNOWN_BAD_MUTATION_FIXTURES) {
  const cases = fixtures.map((fixture) => {
    const assertionResult = fixture.evaluate(fixture.html);
    const caught = assertionResult.ok === false && (assertionResult.violations?.length ?? 0) > 0;
    return {
      id: fixture.id,
      description: fixture.description,
      caught,
      assertionName: assertionResult.name,
      violationCount: assertionResult.violations?.length ?? 0,
      violations: assertionResult.violations ?? [],
    };
  });

  const caughtCount = cases.filter((c) => c.caught).length;
  const missedCount = cases.length - caughtCount;
  const verdict = missedCount === 0 && cases.length > 0 ? 'PASS' : 'BLOCKED';

  return {
    verdict,
    total: cases.length,
    caught: caughtCount,
    missed: missedCount,
    cases,
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const result = runMutationCanarySuite();
  const jsonOutput = process.argv.includes('--json');
  if (jsonOutput) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `[mutation-canary] verdict=${result.verdict} (${result.caught}/${result.total} known-bad regressions caught)`,
    );
  }
  process.exit(result.verdict === 'PASS' ? 0 : 1);
}
