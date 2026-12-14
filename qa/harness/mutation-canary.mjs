#!/usr/bin/env node
/**
 * ISS-022 PR C — Mutation Canary Suite (Lock 1).
 *
 * Self-tests `qa/harness/assertions.mjs` against 4 built-in known-bad HTML/DOM
 * snapshots to prove the QA detector actually catches regressions rather than
 * returning false-green PASSes:
 *   1. Floating ball overlapping send button (`intersectionAreaPx2 > 0`).
 *   2. 10px illegal small text (`fontSizePx < 12`).
 *   3. 24px card height mismatch (`deltaPx > 2`).
 *   4. `loading` regression flicker (`loading: false -> true` + drift).
 *
 * Contract: 4/4 known-bad cases MUST be caught (`caught === 4 && missed === 0`).
 * If ANY known-bad case slips through, overall verdict is `BLOCKED`.
 */

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertAntiFlickerTemporal,
  assertCardGridAndNoOverflow,
  assertNoIllegalOverlap,
  assertTypographyAndHitTargets,
} from './assertions.mjs';

function parseInlineStyle(styleText = '') {
  const map = {};
  for (const part of styleText.split(';')) {
    const idx = part.indexOf(':');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim().toLowerCase();
    const val = part.slice(idx + 1).trim();
    if (key) map[key] = val;
  }
  return map;
}

function parsePx(value, fallback = 0) {
  if (typeof value !== 'string') return fallback;
  const match = value.match(/(-?\d+(?:\.\d+)?)px/i);
  return match ? Number(match[1]) : fallback;
}

function extractElementsByTag(html) {
  const elements = [];
  const regex = /<([a-z0-9-]+)([^>]*)>([^<]*)(?=<)/gi;
  let match = regex.exec(html);
  while (match) {
    const [, tag, attrText, textContent] = match;
    const attrs = {};
    const attrRe = /([a-z0-9_-]+)\s*=\s*"([^"]*)"/gi;
    let attrMatch = attrRe.exec(attrText);
    while (attrMatch) {
      attrs[attrMatch[1].toLowerCase()] = attrMatch[2];
      attrMatch = attrRe.exec(attrText);
    }
    elements.push({
      tag: tag.toLowerCase(),
      attrs,
      style: parseInlineStyle(attrs.style ?? ''),
      text: textContent.trim(),
    });
    match = regex.exec(html);
  }
  return elements;
}

export const KNOWN_BAD_MUTATION_FIXTURES = Object.freeze([
  {
    id: 'canary-1-floating-overlap-send',
    description: 'ATM floating ball overlaps composer send button',
    html: [
      '<div id="viewport" style="width:1280px;height:800px;position:relative">',
      '  <button id="composer-send-btn" data-protected="true" style="left:1120px;top:720px;width:44px;height:44px">发送</button>',
      '  <button id="atm-floating-ball" data-floating="true" style="left:1132px;top:724px;width:54px;height:54px">ATM</button>',
      '</div>',
    ].join('\n'),
    evaluate(html) {
      const els = extractElementsByTag(html);
      const floating = els.find((el) => el.attrs['data-floating'] === 'true');
      const protectedEls = els.filter((el) => el.attrs['data-protected'] === 'true');

      const toRect = (el) => {
        const left = parsePx(el.style.left);
        const top = parsePx(el.style.top);
        const width = parsePx(el.style.width);
        const height = parsePx(el.style.height);
        return { left, top, right: left + width, bottom: top + height };
      };

      const floatingRect = floating ? toRect(floating) : null;
      const protectedTargets = protectedEls.map((el) => ({
        id: el.attrs.id ?? el.tag,
        rect: toRect(el),
        topHitBlockedByFloating: true,
        topHitId: floating?.attrs.id ?? 'atm-floating-ball',
      }));

      return assertNoIllegalOverlap({ floatingRect, protectedTargets });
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
      const els = extractElementsByTag(html);
      const textNodes = els
        .filter((el) => el.attrs['data-text'] === 'true')
        .map((el) => ({
          id: el.attrs.id ?? el.tag,
          text: el.text,
          fontSizePx: parsePx(el.style['font-size'], 14),
          visible: true,
        }));
      return assertTypographyAndHitTargets({ textNodes, iconTargets: [] });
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
      const els = extractElementsByTag(html);
      const cards = els
        .filter((el) => el.attrs['data-card'] === 'true')
        .map((el) => ({
          id: el.attrs.id ?? el.tag,
          height: parsePx(el.style.height),
        }));
      return assertCardGridAndNoOverflow({
        containers: [{ id: 'org-plugins-grid', scrollWidth: 960, clientWidth: 960 }],
        cardGroups: [{ id: 'org-plugins-grid', cards }],
      });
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
      const els = extractElementsByTag(html);
      const samples = els
        .filter((el) => el.attrs['data-frame'] !== undefined)
        .map((el) => ({
          timestampMs: Number(el.attrs['data-ts']),
          loading: el.attrs['data-loading'] === 'true',
          settled: el.attrs['data-settled'] === 'true',
          anchorY: Number(el.attrs['data-anchor-y']),
        }));
      return assertAntiFlickerTemporal(samples);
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
