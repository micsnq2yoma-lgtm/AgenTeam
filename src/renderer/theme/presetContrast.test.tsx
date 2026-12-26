import { describe, expect, it } from 'vitest';

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'postcss';
import { themeRegistry } from './registry';
import {
  collectContractBlocks,
  collectDeclaredTokens,
  parseThemeStylesheet,
} from './stylesheet-contract';

function channel(value: number): number {
  const normalized = value / 255;
  return normalized <= 0.04045
    ? normalized / 12.92
    : ((normalized + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const value = Number.parseInt(hex.slice(1), 16);
  return 0.2126 * channel((value >> 16) & 255)
    + 0.7152 * channel((value >> 8) & 255)
    + 0.0722 * channel(value & 255);
}

function composite(color: string, background: string): string {
  if (color.length === 7) return color;
  expect(color).toMatch(/^#[a-f0-9]{8}$/i);
  const alpha = Number.parseInt(color.slice(7), 16) / 255;
  return '#' + [1, 3, 5].map(i => Math.round(
    Number.parseInt(color.slice(i, i + 2), 16) * alpha
    + Number.parseInt(background.slice(i, i + 2), 16) * (1 - alpha),
  ).toString(16).padStart(2, '0')).join('');
}

function contrast(foreground: string, background: string): number {
  const first = luminance(composite(foreground, background));
  const second = luminance(background);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

function applyBrightness(hex: string, multiplier: number): string {
  const value = Number.parseInt(hex.slice(1), 16);
  return `#${[
    (value >> 16) & 255,
    (value >> 8) & 255,
    value & 255,
  ].map(channelValue => Math.min(255, Math.round(channelValue * multiplier))
    .toString(16)
    .padStart(2, '0')).join('')}`;
}

function tokensFor(stylesheetText: string, themeId: string, scheme: 'light' | 'dark'): Map<string, string> {
  const selector = `html[data-theme-id='${themeId}'][data-color-scheme='${scheme}']`;
  const allowedSelectorLists = themeId === 'agenteam-warm'
    ? [[`html[data-color-scheme='${scheme}']`, selector]]
    : [[selector]];
  const stylesheet = parseThemeStylesheet(stylesheetText);
  return collectDeclaredTokens(collectContractBlocks(
    stylesheet.topLevelBlocks,
    selector,
    allowedSelectorLists,
    `contrast selector ${selector}`,
  ));
}

function resolvedColorToken(tokens: Map<string, string>, tokenName: string): string {
  const value = tokens.get(tokenName)!;
  const reference = value.match(/^var\((--[a-z0-9-]+)\)$/)?.[1];
  return reference ? tokens.get(reference)! : value;
}

describe('production Theme contrast', () => {
  it('pairs usage fills with percentage colors and preserves motion', () => {
    const css = readFileSync(resolve(import.meta.dirname, '../components/usage-panel.css'), 'utf8');
    expect(css).not.toContain('usage-ample');
    expect(css).not.toContain('[data-level=ample]');
    for (const level of ['steady', 'warning', 'critical']) {
      expect(css).toContain(`[data-level=${level}] { --level: var(--usage-${level}); --level-text: var(--usage-${level}-text); }`);
    }
    for (const value of ['color: var(--level-text, var(--ink))', 'background: var(--level, var(--ink))',
      'usage-draw 240ms', 'usage-enter 220ms', 'usage-grow 220ms', 'color 160ms', 'animation-delay: 160ms',
      '--veil: 0.32', '--dur: 200ms']) {
      expect(css).toContain(value);
    }
  });

  it.each(['light', 'dark'] as const)('keeps %s usage text, bars and resting gauge readable across all 3 tiers (blue/orange/red) with zero green ample tokens', scheme => {
    const indexCss = readFileSync(resolve(import.meta.dirname, '../index.css'), 'utf8');
    expect(indexCss).not.toContain('--usage-ample');
    const base = new Map<string, string>();
    parse(indexCss).walkRules(rule => {
      if (rule.selector === ':root' || rule.selector === "html[data-color-scheme='" + scheme + "']") {
        rule.walkDecls(/^--usage-/, decl => { base.set(decl.prop, decl.value); });
      }
    });
    const keys = [
      'steady', 'warning', 'critical',
      'steady-text', 'warning-text', 'critical-text',
      'track', 'gauge-track',
    ];
    const expectedByTheme: Record<string, Record<'light' | 'dark', string[]>> = {
      'agenteam-warm': {
        light: ['#1671b7', '#cb6100', '#be2a24', '#0669af', '#ac5104', '#ba2621', '#ebe7e1', '#e6e2dc'],
        dark: ['#4799e2', '#f98f2b', '#e75347', '#57a9f3', '#ff9c47', '#fe7062', '#36322d', '#383530'],
      },
      'agenteam-light': {
        light: ['#1f6fca', '#cd6204', '#c5242c', '#1166c0', '#ae5203', '#be1a26', '#e8e9eb', '#e3e4e7'],
        dark: ['#5ba3fe', '#fea454', '#fb5c59', '#7ab4fe', '#feb06f', '#fe8880', '#3c3d3f', '#3f4041'],
      },
      court: {
        light: ['#3063c6', '#bb5f05', '#b4223e', '#2759bc', '#9e4e00', '#af1b3a', '#d8dce6', '#d3d8e1'],
        dark: ['#4e83ea', '#da8714', '#d44457', '#5990f8', '#e18d21', '#eb5969', '#21242b', '#24282f'],
      },
    };
    expect(keys.map(key => base.get('--usage-' + key)?.toLowerCase())).toEqual(expectedByTheme['agenteam-warm'][scheme]);
    for (const theme of themeRegistry.getAcceptedDefinitions()) {
      expect(theme.stylesheetText, `${theme.id} must not define --usage-ample`).not.toContain('--usage-ample');
      const tokens = new Map([...base, ...tokensFor(theme.stylesheetText, theme.id, scheme)]);
      const color = (key: string) => resolvedColorToken(tokens, '--' + key);
      expect(keys.map(key => color('usage-' + key).toLowerCase()), `${theme.id}.${scheme}`).toEqual(expectedByTheme[theme.id][scheme]);
      for (const bg of [color('paper-elevated'), composite(color('usage-tint'), color('paper-elevated'))]) {
        for (const key of ['ink', 'usage-muted']) {
          expect(contrast(color(key), bg), `${theme.id}.${scheme} ${key} on ${bg}`).toBeGreaterThanOrEqual(4.5);
        }
        for (const key of ['usage-steady-text', 'usage-warning-text', 'usage-critical-text']) {
          expect(contrast(color(key), bg), `${theme.id}.${scheme} ${key} on ${bg}`).toBeGreaterThanOrEqual(4.8);
          expect(contrast(color(key), composite(color('usage-track'), bg)), `${theme.id}.${scheme} ${key} on track`).toBeGreaterThanOrEqual(3);
        }
      }
      for (const key of ['steady', 'warning', 'critical']) {
        const fill = color('usage-' + key);
        expect(contrast(fill, color('usage-track')), `${theme.id}.${scheme} ${key} on track`).toBeGreaterThanOrEqual(3.08);
        expect(contrast(fill, color('usage-gauge-track')), `${theme.id}.${scheme} ${key} on gauge-track`).toBeGreaterThanOrEqual(3.08);
      }
    }
  });

  it.each(['light', 'dark'] as const)('keeps all preset %s toasts opaque and readable', scheme => {
    const dark = scheme === 'dark';
    const base = new Map<string, string>();
    const stylesheet = parse(readFileSync(resolve(import.meta.dirname, '../index.css'), 'utf8'));
    stylesheet.walkRules(rule => {
      if (rule.selector === ':root' || rule.selector === "html[data-color-scheme='" + scheme + "']") {
        rule.walkDecls(/^--toast-/, decl => { base.set(decl.prop, decl.value); });
      }
    });
    const expected = dark
      ? ['#efefef', '#a8a8a8', '#6bbb8c', '#b0b0b0', '#d9a347', '#f08080']
      : ['#191919', '#707070', '#27784f', '#666666', '#a8690f', '#b83f3f'];
    for (const theme of themeRegistry.getAcceptedDefinitions()) {
      const tokens = new Map([...base, ...tokensFor(theme.stylesheetText, theme.id, scheme)]);
      const bg = resolvedColorToken(tokens, '--toast-bg');
      expect(bg, theme.id).toBe(dark ? '#303030' : '#ffffff');
      ['ink', 'close', 'success', 'info', 'warning', 'error'].forEach((key, index) => {
        const color = resolvedColorToken(tokens, '--toast-' + key);
        expect(color, theme.id + key).toBe(expected[index]);
        expect(contrast(color, bg)).toBeGreaterThanOrEqual(key === 'ink' ? 4.5 : 3);
      });
    }
  });

  it.each(['light', 'dark'] as const)('uses the approved %s bubble and readable channel and quote text', scheme => {
    const theme = themeRegistry.getAcceptedDefinitions().find(item => item.id === 'agenteam-light')!;
    const tokens = tokensFor(theme.stylesheetText, theme.id, scheme);
    const dark = scheme === 'dark';
    expect(Object.fromEntries(tokens)).toMatchObject({
      '--user-bubble-bg': dark ? '#2b2b2d' : 'color-mix(in srgb, var(--paper-inset) 30%, var(--paper))',
      '--user-bubble-border': dark ? '1px solid rgb(255 255 255 / 0.10)' : '1px solid var(--line-subtle)',
      '--user-quote-author': dark ? '#d6d6d8' : '#3d3d3d',
      '--user-quote-excerpt': dark ? '#a8a8a8' : '#5c5c5c',
      '--channel-badge-bg': dark ? '#1b1d21' : '#ffffff',
      '--channel-badge-text': dark ? '#d5dbe4' : '#334155',
      '--channel-badge-border': dark ? 'rgb(255 255 255 / 0.16)' : 'rgb(15 23 42 / 0.14)',
      '--channel-badge-dot-weixin': dark ? '#07c160' : '#07a854',
      '--channel-badge-dot-feishu': dark ? '#22b8cf' : '#0891a8',
      '--channel-badge-dot-wecom': dark ? '#5b93f5' : '#2f6fe0',
      '--channel-badge-dot-other': dark ? '#9ca3af' : '#747a83',
    });
    expect(contrast(tokens.get('--channel-badge-text')!, tokens.get('--channel-badge-bg')!)).toBeGreaterThanOrEqual(4.5);
    const bubbleBg = dark
      ? tokens.get('--user-bubble-bg')!
      : '#' + [1, 3, 5].map(offset => Math.round(
          Number.parseInt(tokens.get('--paper-inset')!.slice(offset, offset + 2), 16) * 0.3
          + Number.parseInt(tokens.get('--paper')!.slice(offset, offset + 2), 16) * 0.7,
        ).toString(16).padStart(2, '0')).join('');
    for (const key of ['--user-quote-author', '--user-quote-excerpt']) {
      expect(contrast(tokens.get(key)!, bubbleBg)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('applies Warm light 1-4 palette calibration and warm-brown composer shadows without altering dark mode', () => {
    const theme = themeRegistry.getAcceptedDefinitions().find(item => item.id === 'agenteam-warm')!;
    const light = tokensFor(theme.stylesheetText, theme.id, 'light');
    const dark = tokensFor(theme.stylesheetText, theme.id, 'dark');
    expect(Object.fromEntries(light)).toMatchObject({
      '--paper': '#faf9f6',
      '--paper-a0': 'rgb(250 249 246 / 0)',
      '--global-sidebar-bg': '#f5f3ee',
      '--global-sidebar-bg-a0': 'rgb(245 243 238 / 0)',
      '--paper-elevated': '#fffefb',
      '--paper-elevated-a0': 'rgb(255 254 251 / 0)',
      '--paper-inset': '#f1eee7',
      '--paper-inset-a0': 'rgb(241 238 231 / 0)',
      '--process-surface': '#fdfcf9',
      '--launcher-tray': '#f5f3ee',
      '--launcher-card': '#fffefb',
      '--ink': '#2a2723',
      '--ink-subtle': '#6e675f',
      '--accent-text': '#a34d31',
    });
    expect(contrast(light.get('--ink')!, light.get('--paper')!)).toBeGreaterThanOrEqual(14);
    expect(contrast(light.get('--ink-subtle')!, light.get('--paper')!)).toBeGreaterThanOrEqual(5.2);
    expect(contrast(light.get('--ink-subtle')!, light.get('--global-sidebar-bg')!)).toBeGreaterThanOrEqual(5.0);
    expect(contrast(light.get('--accent-text')!, light.get('--paper')!)).toBeGreaterThanOrEqual(5.4);
    // Warm dark mode stays untouched.
    expect(dark.get('--paper')).toBe('#1e1c19');
    expect(dark.get('--global-sidebar-bg')).toBe('#151311');

    const css = readFileSync(resolve(import.meta.dirname, '../index.css'), 'utf8');
    expect(css).toContain('0 2px 8px rgb(45 41 37 / 8%)');
    expect(css).toContain('0 8px 24px rgb(45 41 37 / 10%)');
    expect(css).toContain('color-mix(in srgb, var(--ink) 18%, transparent)');
  });

  it('uses white interactions on Warm light inset surfaces without whitening canvas controls', () => {
    const theme = themeRegistry.getAcceptedDefinitions().find(item => item.id === 'agenteam-warm')!;
    const tokens = tokensFor(theme.stylesheetText, theme.id, 'light');
    const css = parse(readFileSync(resolve(import.meta.dirname, '../index.css'), 'utf8'));
    const scope = "html[data-theme-id='agenteam-warm'][data-color-scheme='light']";
    for (const surface of ['.global-sidebar', '.sidebar-dynamic-island', '[data-chat-workspace-panel]', '.launcher-composer-band']) {
      const values = new Map<string, string>();
      css.walkRules(rule => {
        if (rule.selectors.includes(`${scope} ${surface}`)) {
          rule.walkDecls(decl => { values.set(decl.prop, decl.value); });
        }
      });
      expect(values.get('--hover-bg'), surface).toBe('#ffffff');
      expect(values.get('--selected-bg'), surface).toBe('#ffffff');
      if (surface.includes('sidebar')) {
        expect(values.has('--sidebar-footer-hover-bg')).toBe(false);
        expect(values.has('--peer-review-active-bg')).toBe(false);
      }
    }
    expect(tokens.get('--hover-bg')).not.toBe('#ffffff');
    for (const key of ['--ink', '--ink-secondary', '--ink-muted']) {
      expect(contrast(tokens.get(key)!, '#ffffff')).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(['light', 'dark'] as const)('keeps Warm %s bubble and accent text readable', scheme => {
    const theme = themeRegistry.getAcceptedDefinitions().find(item => item.id === 'agenteam-warm')!;
    const tokens = tokensFor(theme.stylesheetText, theme.id, scheme);
    const dark = scheme === 'dark';
    expect(tokens.get('--user-bubble-bg')).toBe(dark ? '#120f0d' : '#2a2521');
    expect(tokens.get('--file-icon-folder')).toBe(dark ? '#ae9f8d' : '#968571');
    for (const key of ['--user-bubble-ink', '--user-quote-author', '--user-quote-excerpt', '--user-bubble-link']) {
      expect(contrast(tokens.get(key)!, tokens.get('--user-bubble-bg')!)).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(tokens.get('--channel-badge-text')!, tokens.get('--channel-badge-bg')!)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokens.get('--accent-text')!, tokens.get('--paper')!)).toBeGreaterThanOrEqual(5);
    expect(contrast(tokens.get('--accent-text')!, tokens.get('--global-sidebar-bg')!)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(['light', 'dark'] as const)('styles Warm %s composer and bubble quote bars with warm accents and AA text contrast', scheme => {
    const theme = themeRegistry.getAcceptedDefinitions().find(item => item.id === 'agenteam-warm')!;
    const tokens = tokensFor(theme.stylesheetText, theme.id, scheme);
    const indexCss = readFileSync(resolve(import.meta.dirname, '../index.css'), 'utf8');

    // Decouple composer/surface quote bar from dark user-bubble quote tokens
    expect(indexCss).toContain('--quote-author: var(--composer-quote-author');
    expect(indexCss).toContain('--quote-excerpt: var(--composer-quote-excerpt');
    expect(indexCss).toContain('--quote-rule: var(--composer-quote-rule');
    expect(indexCss).toContain('.user-message-bubble .message-quote');

    const composerAuthor = tokens.get('--composer-quote-author');
    const composerExcerpt = tokens.get('--composer-quote-excerpt');
    const composerRule = tokens.get('--composer-quote-rule');
    const composerRuleHover = tokens.get('--composer-quote-rule-hover');
    const userRule = tokens.get('--user-quote-rule');
    const userRuleHover = tokens.get('--user-quote-rule-hover');

    expect(composerAuthor, `${scheme} --composer-quote-author`).toBeDefined();
    expect(composerExcerpt, `${scheme} --composer-quote-excerpt`).toBeDefined();
    expect(composerRule, `${scheme} --composer-quote-rule`).toBeDefined();
    expect(composerRuleHover, `${scheme} --composer-quote-rule-hover`).toBeDefined();
    expect(userRule, `${scheme} --user-quote-rule`).toBeDefined();
    expect(userRuleHover, `${scheme} --user-quote-rule-hover`).toBeDefined();

    // Composer quote text must be AA readable on --paper-elevated (fixes light-on-light bug)
    const composerBg = tokens.get('--paper-elevated')!;
    expect(contrast(composerAuthor!, composerBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(composerExcerpt!, composerBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(composerRule!, composerBg)).toBeGreaterThanOrEqual(3);

    // User bubble quote rule must remain clear on dark warm user bubble
    const bubbleBg = tokens.get('--user-bubble-bg')!;
    expect(contrast(userRule!, bubbleBg)).toBeGreaterThanOrEqual(3);

    // All Warm quote rules must be warm (red channel > blue channel), never cold slate/blue-gray
    for (const [label, hex] of [
      ['--composer-quote-rule', composerRule!],
      ['--composer-quote-rule-hover', composerRuleHover!],
      ['--user-quote-rule', userRule!],
      ['--user-quote-rule-hover', userRuleHover!],
    ]) {
      expect(hex.toLowerCase(), label).not.toBe('#a3abb8');
      expect(hex.toLowerCase(), label).not.toBe('#6f7886');
      const value = Number.parseInt(hex.slice(1), 16);
      const red = (value >> 16) & 255;
      const blue = value & 255;
      expect(red, `${scheme} ${label} (${hex}) must be warm (R > B)`).toBeGreaterThan(blue);
    }
  });

  it.each(['light', 'dark'] as const)('isolates %s AgenTeam Light and Court quote bars from Warm global cascade with accessible contrast', scheme => {
    const definitions = themeRegistry.getAcceptedDefinitions();
    const warm = definitions.find(item => item.id === 'agenteam-warm')!;
    const warmFallback = tokensFor(warm.stylesheetText, warm.id, scheme);
    const dark = scheme === 'dark';

    // Simulate production bundle cascade: agenteam-warm.css global scheme fallback + active optional theme
    const lightTheme = definitions.find(item => item.id === 'agenteam-light')!;
    const lightCascaded = new Map([...warmFallback, ...tokensFor(lightTheme.stylesheetText, lightTheme.id, scheme)]);

    expect(Object.fromEntries(lightCascaded)).toMatchObject({
      '--composer-quote-author': dark ? '#d6d6d8' : '#3d3d3d',
      '--composer-quote-excerpt': dark ? '#a8a8a8' : '#5c5c5c',
      '--composer-quote-rule': dark ? '#6f7886' : '#a3abb8',
      '--composer-quote-rule-hover': dark ? '#a5acb8' : '#64748b',
      '--user-quote-author': dark ? '#d6d6d8' : '#3d3d3d',
      '--user-quote-excerpt': dark ? '#a8a8a8' : '#5c5c5c',
      '--user-quote-rule': dark ? '#6f7886' : '#a3abb8',
      '--user-quote-rule-hover': dark ? '#a5acb8' : '#64748b',
    });

    const lightComposerBg = lightCascaded.get('--paper-elevated')!;
    const lightBubbleBg = dark
      ? lightCascaded.get('--user-bubble-bg')!
      : '#' + [1, 3, 5].map(offset => Math.round(
          Number.parseInt(lightCascaded.get('--paper-inset')!.slice(offset, offset + 2), 16) * 0.3
          + Number.parseInt(lightCascaded.get('--paper')!.slice(offset, offset + 2), 16) * 0.7,
        ).toString(16).padStart(2, '0')).join('');

    expect(contrast(lightCascaded.get('--composer-quote-author')!, lightComposerBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(lightCascaded.get('--composer-quote-excerpt')!, lightComposerBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(lightCascaded.get('--composer-quote-rule-hover')!, lightComposerBg)).toBeGreaterThanOrEqual(3);
    expect(contrast(lightCascaded.get('--user-quote-author')!, lightBubbleBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(lightCascaded.get('--user-quote-excerpt')!, lightBubbleBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(lightCascaded.get('--user-quote-rule-hover')!, lightBubbleBg)).toBeGreaterThanOrEqual(3);

    for (const ruleKey of [
      '--composer-quote-rule',
      '--composer-quote-rule-hover',
      '--user-quote-rule',
      '--user-quote-rule-hover',
    ]) {
      const hex = lightCascaded.get(ruleKey)!;
      const value = Number.parseInt(hex.slice(1), 16);
      const red = (value >> 16) & 255;
      const blue = value & 255;
      expect(blue, `agenteam-light.${scheme} ${ruleKey} (${hex}) must stay cool/neutral (B >= R)`).toBeGreaterThanOrEqual(red);
    }

    const courtTheme = definitions.find(item => item.id === 'court')!;
    const courtCascaded = new Map([...warmFallback, ...tokensFor(courtTheme.stylesheetText, courtTheme.id, scheme)]);
    const courtComposerBg = courtCascaded.get('--paper-elevated')!;
    // index.css defines Court high-contrast user bubble backgrounds: #000000 (light) and #f2f2f2 (dark)
    const courtBubbleBg = dark ? '#f2f2f2' : '#000000';

    expect(contrast(courtCascaded.get('--composer-quote-author')!, courtComposerBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(courtCascaded.get('--composer-quote-excerpt')!, courtComposerBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(courtCascaded.get('--composer-quote-rule')!, courtComposerBg)).toBeGreaterThanOrEqual(3);
    expect(contrast(courtCascaded.get('--composer-quote-rule-hover')!, courtComposerBg)).toBeGreaterThanOrEqual(3);
    expect(contrast(courtCascaded.get('--user-quote-author')!, courtBubbleBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(courtCascaded.get('--user-quote-excerpt')!, courtBubbleBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(courtCascaded.get('--user-quote-rule')!, courtBubbleBg)).toBeGreaterThanOrEqual(3);
    expect(contrast(courtCascaded.get('--user-quote-rule-hover')!, courtBubbleBg)).toBeGreaterThanOrEqual(3);

    for (const ruleKey of [
      '--composer-quote-rule',
      '--composer-quote-rule-hover',
      '--user-quote-rule',
      '--user-quote-rule-hover',
    ]) {
      const hex = courtCascaded.get(ruleKey)!;
      const value = Number.parseInt(hex.slice(1), 16);
      const red = (value >> 16) & 255;
      const blue = value & 255;
      expect(blue, `court.${scheme} ${ruleKey} (${hex}) must stay cool blue (B > R)`).toBeGreaterThan(red);
    }
  });

  it('keeps media controls dark with readable foreground and activity in every scheme', () => {
    for (const definition of themeRegistry.getAcceptedDefinitions()) {
      for (const scheme of ['light', 'dark'] as const) {
        const tokens = tokensFor(definition.stylesheetText, definition.id, scheme);
        const background = tokens.get('--media-control-bg')!;
        const foreground = tokens.get('--media-control-text')!;
        const accent = tokens.get('--media-control-accent')!;
        const label = `${definition.id}.${scheme} media`;
        for (const color of [background, foreground, accent]) {
          expect(color, label).toMatch(/^#[a-f\d]{6}$/i);
        }
        expect(luminance(background), label).toBeLessThan(0.1);
        expect(contrast(foreground, background), label).toBeGreaterThanOrEqual(4.5);
        expect(contrast(accent, background), `${label} activity`).toBeGreaterThanOrEqual(3);
        const muted = `#${[1, 3, 5].map(offset => Math.round(
          Number.parseInt(foreground.slice(offset, offset + 2), 16) * 0.75
          + Number.parseInt(background.slice(offset, offset + 2), 16) * 0.25,
        ).toString(16).padStart(2, '0')).join('')}`;
        expect(contrast(muted, background), `${label} secondary text`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
  it('keeps recording stop labels white and readable in every theme and scheme', () => {
    for (const definition of themeRegistry.getAcceptedDefinitions()) {
      for (const scheme of ['light', 'dark'] as const) {
        const tokens = tokensFor(definition.stylesheetText, definition.id, scheme);
        const foreground = tokens.get('--media-stop-text')!;
        const background = tokens.get('--media-stop-bg')!;
        const surface = tokens.get('--media-control-bg')!;
        expect(foreground).toBe('#ffffff');
        expect(contrast(foreground, background)).toBeGreaterThanOrEqual(4.5);
        const hover = (color: string) => `#${[1, 3, 5].map(offset => Math.round(
          Number.parseInt(color.slice(offset, offset + 2), 16) * 0.9
          + Number.parseInt(surface.slice(offset, offset + 2), 16) * 0.1,
        ).toString(16).padStart(2, '0')).join('')}`;
        expect(contrast(hover(foreground), hover(background))).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
  it('maps user bubbles and their fade endpoints to the sidebar in every production scheme', () => {
    for (const definition of themeRegistry.getAcceptedDefinitions()) {
      for (const scheme of ['light', 'dark'] as const) {
        const tokens = tokensFor(definition.stylesheetText, definition.id, scheme);
        expect(tokens.get('--message-user-bg')).toBe('var(--global-sidebar-bg)');
        expect(tokens.get('--message-user-bg-a0')).toBe('var(--global-sidebar-bg-a0)');
      }
    }
  });
  it('keeps the dark-ink user bubble readable and distinct from chat surfaces in every theme and scheme', () => {
    const mixSrgb = (first: string, second: string, firstWeight: number) => `#${[1, 3, 5].map(offset => Math.round(
      Number.parseInt(first.slice(offset, offset + 2), 16) * firstWeight
      + Number.parseInt(second.slice(offset, offset + 2), 16) * (1 - firstWeight),
    ).toString(16).padStart(2, '0')).join('')}`;

    for (const definition of themeRegistry.getAcceptedDefinitions()) {
      for (const scheme of ['light', 'dark'] as const) {
        const tokens = tokensFor(definition.stylesheetText, definition.id, scheme);
        const ink = tokens.get('--ink')!;
        const paper = tokens.get('--paper')!;
        const paperElevated = tokens.get('--paper-elevated')!;
        const paperInset = tokens.get('--paper-inset')!;
        const label = `${definition.id}.${scheme} user-bubble`;

        if (scheme === 'light') {
          const bg = mixSrgb(ink, paper, 0.92);
          const fg = paper;
          const muted = mixSrgb(paper, ink, 0.74);
          expect(contrast(fg, bg), `${label} primary`).toBeGreaterThanOrEqual(7);
          expect(contrast(muted, bg), `${label} muted`).toBeGreaterThanOrEqual(4.5);
          expect(luminance(bg), `${label} vs paper`).toBeLessThan(luminance(paper));
          expect(luminance(bg), `${label} vs paper-inset`).toBeLessThan(luminance(paperInset));
        } else {
          const bg = mixSrgb(paperElevated, composite(ink, paperElevated), 0.86);
          const fg = composite(ink, bg);
          const muted = mixSrgb(composite(ink, paperElevated), paperElevated, 0.76);
          expect(contrast(fg, bg), `${label} primary`).toBeGreaterThanOrEqual(7);
          expect(contrast(muted, bg), `${label} muted`).toBeGreaterThanOrEqual(4.5);
          expect(luminance(bg), `${label} vs paper`).toBeGreaterThan(luminance(paper));
          expect(luminance(bg), `${label} vs paper-elevated`).toBeGreaterThan(luminance(paperElevated));
        }
      }
    }
  });
  it.each(['light', 'dark'] as const)('keeps default %s controls and placeholders legible on their surfaces', scheme => {
    const theme = themeRegistry.getAcceptedDefinitions().find(item => item.id === 'agenteam-light')!;
    const tokens = tokensFor(theme.stylesheetText, theme.id, scheme);
    const root = "html[data-theme-id='agenteam-light']";
    const palette = collectDeclaredTokens(collectContractBlocks(
      parseThemeStylesheet(theme.stylesheetText).topLevelBlocks, root, [[root]], root,
    ));
    const colors = new Map([...palette, ...tokens]);
    const fill = resolvedColorToken(colors, '--control-accent');
    const hover = resolvedColorToken(colors, '--control-accent-hover');
    expect(fill).toBe(colors.get('--send-cta-bg'));
    expect(hover).toBe(colors.get('--accent'));
    for (const control of ['--control-accent', '--control-accent-hover', '--send-cta-bg', '--send-cta-hover']) {
      expect(contrast('#ffffff', resolvedColorToken(colors, control)), control).toBeGreaterThanOrEqual(3);
    }
    for (const surface of ['--paper', '--paper-elevated', '--global-sidebar-bg', '--paper-inset']) {
      for (const color of [fill, hover]) {
        expect(contrast(color, tokens.get(surface)!), color + ' on ' + surface).toBeGreaterThanOrEqual(3);
      }
      for (const text of ['--ink', '--ink-secondary', '--ink-muted', '--ink-subtle', '--text-accent']) {
        expect(contrast(tokens.get(text)!, tokens.get(surface)!), text + ' on ' + surface).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('keeps the sidebar between inset and paper or raised above the dark default canvas', () => {
    for (const definition of themeRegistry.getAcceptedDefinitions()) {
      for (const scheme of ['light', 'dark'] as const) {
        const tokens = tokensFor(definition.stylesheetText, definition.id, scheme);
        const paper = luminance(tokens.get('--paper')!);
        const sidebar = luminance(tokens.get('--global-sidebar-bg')!);
        const inset = luminance(tokens.get('--paper-inset')!);

        if (definition.id === 'agenteam-light' && scheme === 'dark') {
          expect(inset).toBeLessThan(paper);
          expect(sidebar).toBeGreaterThan(paper);
          expect(sidebar).toBeLessThan(luminance(tokens.get('--paper-elevated')!));
        } else {
          expect(sidebar).toBeLessThan(paper);
        }
        if (definition.id === 'agenteam-warm' && scheme === 'dark') {
          expect(sidebar).toBeLessThan(inset);
          expect(inset).toBeLessThan(paper);
        } else {
          expect(sidebar, `${definition.id}.${scheme} sidebar vs inset`).toBeGreaterThan(inset);
        }
        expect(tokens.get('--global-sidebar-bg'), `${definition.id}.${scheme} sidebar identity`)
          .not.toBe(tokens.get('--paper-elevated'));
      }
    }
  });

  it('keeps every optional light Theme toggle thumb on the light control surface', () => {
    const lightSurfaceFloor = luminance('#f0f0f0');

    for (const definition of themeRegistry.getAcceptedDefinitions()) {
      const tokens = tokensFor(definition.stylesheetText, definition.id, 'light');
      expect(
        luminance(tokens.get('--toggle-thumb')!),
        `${definition.id}.light toggle thumb`,
      ).toBeGreaterThanOrEqual(lightSurfaceFloor);
    }
  });

  it('keeps every optional light Theme primary action foreground on the light control surface', () => {
    const lightSurfaceFloor = luminance('#f0f0f0');

    for (const definition of themeRegistry.getAcceptedDefinitions()) {
      const tokens = tokensFor(definition.stylesheetText, definition.id, 'light');
      expect(
        luminance(resolvedColorToken(tokens, '--button-primary-text')),
        `${definition.id}.light primary action foreground`,
      ).toBeGreaterThanOrEqual(lightSurfaceFloor);
    }
  });

  it('keeps every optional light Theme solid Accent foreground on the light control surface', () => {
    const lightSurfaceFloor = luminance('#f0f0f0');

    for (const definition of themeRegistry.getAcceptedDefinitions()) {
      const tokens = tokensFor(definition.stylesheetText, definition.id, 'light');
      expect(
        luminance(tokens.get('--on-accent')!),
        `${definition.id}.light solid Accent foreground`,
      ).toBeGreaterThanOrEqual(lightSurfaceFloor);
    }
  });

  it('keeps every dark Theme primary action readable with the intended foreground polarity', () => {
    const lightSurfaceFloor = luminance('#f0f0f0');

    for (const definition of themeRegistry.getAcceptedDefinitions()) {
      const tokens = tokensFor(definition.stylesheetText, definition.id, 'dark');
      const foreground = resolvedColorToken(tokens, '--button-primary-text');

      expect(
        contrast(foreground, tokens.get('--button-primary-bg')!),
        `${definition.id}.dark primary action`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrast(foreground, tokens.get('--button-primary-bg-hover')!),
        `${definition.id}.dark primary action hover`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        luminance(foreground),
        `${definition.id}.dark primary action foreground polarity`,
      ).toBeGreaterThanOrEqual(lightSurfaceFloor);
    }
  });

  it('keeps reviewed dark Theme toggle thumb polarity stable', () => {
    for (const definition of themeRegistry.getAcceptedDefinitions()) {
      const tokens = tokensFor(definition.stylesheetText, definition.id, 'dark');
      const thumb = tokens.get('--toggle-thumb')!;
      expect(
        luminance(thumb),
        `${definition.id}.dark toggle thumb polarity`,
      ).toBeGreaterThanOrEqual(0.5);
    }
  });

  it('keeps every palette Theme core text and solid action state at 4.5:1 or better', () => {
    const solidActionPairs = [
      ['accent action', '--on-accent', '--accent'],
      ['accent action hover', '--on-accent', '--accent-warm-hover'],
      ['primary action', '--button-primary-text', '--button-primary-bg'],
      ['primary action hover', '--button-primary-text', '--button-primary-bg-hover'],
      ['fixed dark action', '--button-dark-text', '--button-dark-bg'],
      ['fixed dark action hover', '--button-dark-text', '--button-dark-bg-hover'],
      ['secondary action', '--button-secondary-text', '--button-secondary-bg'],
      ['secondary action hover', '--button-secondary-text', '--button-secondary-bg-hover'],
      ['success action', '--on-success', '--success'],
      ['error action', '--on-error', '--error'],
      ['error action hover', '--on-error', '--error-hover'],
      ['warning action', '--on-warning', '--warning'],
      ['info action', '--on-info', '--info'],
    ] as const;

    for (const definition of themeRegistry.getAcceptedDefinitions()) {
      for (const scheme of ['light', 'dark'] as const) {
        const tokens = tokensFor(definition.stylesheetText, definition.id, scheme);
        const ink = tokens.get('--ink')!;
        const paper = tokens.get('--paper')!;

        expect(contrast(ink, paper), `${definition.id}.${scheme} body`).toBeGreaterThanOrEqual(4.5);
        for (const [label, foregroundToken, backgroundToken] of solidActionPairs) {
          expect(
            contrast(tokens.get(foregroundToken)!, tokens.get(backgroundToken)!),
            `${definition.id}.${scheme} ${label}`,
          ).toBeGreaterThanOrEqual(4.5);
        }

        // Several existing semantic buttons use `hover:brightness-110` on the
        // whole painted control. Test the rendered pair, not only its base
        // Tokens, because white foregrounds clip while the surface brightens.
        for (const status of ['success', 'error', 'warning', 'info'] as const) {
          expect(
            contrast(
              applyBrightness(tokens.get(`--on-${status}`)!, 1.1),
              applyBrightness(tokens.get(`--${status}`)!, 1.1),
            ),
            `${definition.id}.${scheme} ${status} brightness hover`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it('keeps every code surface integrated with its scheme and every Prism color readable', () => {
    for (const definition of themeRegistry.getAcceptedDefinitions()) {
      for (const scheme of ['light', 'dark'] as const) {
        const tokens = tokensFor(definition.stylesheetText, definition.id, scheme);
        const paper = tokens.get('--paper')!;
        const inset = tokens.get('--paper-inset')!;
        const codeBackground = tokens.get('--code-bg')!;
        const codeHeader = tokens.get('--code-header-bg')!;
        const codeText = tokens.get('--code-text')!;
        const codeLineNumber = tokens.get('--code-line-number')!;
        const paperLuminance = luminance(paper);
        const insetLuminance = luminance(inset);
        const codeLuminance = luminance(codeBackground);
        const headerLuminance = luminance(codeHeader);

        expect(
          contrast(codeText, codeBackground),
          `${definition.id}.${scheme} code text`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrast(codeLineNumber, codeBackground),
          `${definition.id}.${scheme} code line number`,
        ).toBeGreaterThanOrEqual(3);

        if (scheme === 'light') {
          expect(codeLuminance, `${definition.id}.light code vs paper`)
            .toBeLessThan(paperLuminance);
          expect(codeLuminance, `${definition.id}.light code vs inset`)
            .toBeGreaterThan(insetLuminance);
          expect(headerLuminance, `${definition.id}.light code header`)
            .toBeLessThan(codeLuminance);
        } else {
          expect(codeLuminance, `${definition.id}.dark code vs paper`)
            .toBeLessThan(paperLuminance);
          expect(codeLuminance, `${definition.id}.dark code vs inset`)
            .toBeGreaterThanOrEqual(insetLuminance);
          expect(headerLuminance, `${definition.id}.dark code header`)
            .toBeGreaterThan(codeLuminance);
        }

        for (const [selector, style] of Object.entries(definition.schemes[scheme].prism)) {
          if (!style.color?.startsWith('#')) continue;
          expect(
            contrast(style.color, codeBackground),
            `${definition.id}.${scheme} Prism ${selector}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it.each(['agenteam-light', 'agenteam-warm'])('keeps %s light primary action readable', (themeId) => {
    const definition = themeRegistry.getAcceptedDefinitions().find(
      candidate => candidate.id === themeId,
    )!;
    const tokens = tokensFor(definition.stylesheetText, definition.id, 'light');
    const foreground = resolvedColorToken(tokens, '--button-primary-text');

    expect(contrast(foreground, tokens.get('--button-primary-bg')!)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(foreground, tokens.get('--button-primary-bg-hover')!)).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps the sidebar project-management alert badge WCAG AA (>= 4.5:1) in every theme and scheme', () => {
    const mixHex = (first: string, second: string, firstWeight: number): string => {
      const a = Number.parseInt(first.slice(1), 16);
      const b = Number.parseInt(second.slice(1), 16);
      return `#${[16, 8, 0]
        .map(shift => Math.round(((a >> shift) & 255) * firstWeight + ((b >> shift) & 255) * (1 - firstWeight))
          .toString(16)
          .padStart(2, '0'))
        .join('')}`;
    };

    for (const definition of themeRegistry.getAcceptedDefinitions()) {
      for (const scheme of ['light', 'dark'] as const) {
        const tokens = tokensFor(definition.stylesheetText, definition.id, scheme);
        const accent = resolvedColorToken(tokens, '--accent');
        const ink = composite(resolvedColorToken(tokens, '--ink'), tokens.get('--paper')!);
        const badgeBg = scheme === 'light'
          ? mixHex(accent, ink, 0.65)
          : mixHex(accent, ink, 0.85);
        const badgeInk = resolvedColorToken(tokens, scheme === 'light' ? '--paper-elevated' : '--paper');
        expect(
          contrast(badgeInk, badgeBg),
          `${definition.id}.${scheme} sidebar PM badge`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('preserves exact calibrated court theme tokens in both schemes', () => {
    const court = themeRegistry.getAcceptedDefinitions().find(
      candidate => candidate.id === 'court',
    )!;
    const light = tokensFor(court.stylesheetText, 'court', 'light');
    const dark = tokensFor(court.stylesheetText, 'court', 'dark');

    expect(light.get('--paper')).toBe('#ffffff');
    expect(light.get('--global-sidebar-bg')).toBe('#f3f5fb');
    expect(light.get('--paper-elevated')).toBe('#eef1f7');
    expect(light.get('--paper-inset')).toBe('#ebebeb');
    expect(light.get('--accent')).toBe('#122b68');
    expect(light.get('--button-primary-bg')).toBe('#122268');
    expect(light.get('--line')).toBe('#e8e8e8');

    expect(dark.get('--paper')).toBe('#1f1f1f');
    expect(dark.get('--global-sidebar-bg')).toBe('#050505');
    expect(dark.get('--paper-elevated')).toBe('#121212');
    expect(dark.get('--button-primary-bg')).toBe('#002f9b');
    expect(dark.get('--accent')).toBe('#6a8dd8');
    expect(dark.get('--line')).toBe('#282828');
  });

  it('maps court chat-surface, meeting-surface and workspace-panel-bg to --paper without affecting other themes', () => {
    const css = parse(readFileSync(resolve(import.meta.dirname, '../index.css'), 'utf8'));
    const warm = themeRegistry.getAcceptedDefinitions().find(item => item.id === 'agenteam-warm')!;
    const warmLight = tokensFor(warm.stylesheetText, warm.id, 'light');
    const warmDark = tokensFor(warm.stylesheetText, warm.id, 'dark');
    const baseDecls = new Map<string, string>();
    const decls = new Map<string, string>();
    const lightDecls = new Map<string, string>();
    const darkDecls = new Map<string, string>();
    let composerBorder: string | undefined;
    css.walkRules(rule => {
      if (rule.selector === ':where(html)') {
        rule.walkDecls(decl => { baseDecls.set(decl.prop, decl.value.trim()); });
      }
      if (rule.selector === "html[data-theme-id='court']") {
        rule.walkDecls(decl => { decls.set(decl.prop, decl.value.trim()); });
      }
      if (rule.selector === "html[data-theme-id='court'][data-color-scheme='light']") {
        rule.walkDecls(decl => { lightDecls.set(decl.prop, decl.value.trim()); });
      }
      if (rule.selector === "html[data-theme-id='court'][data-color-scheme='dark']") {
        rule.walkDecls(decl => { darkDecls.set(decl.prop, decl.value.trim()); });
      }
      if (rule.selector === "html[data-theme-id='court'] .composer-surface:not(.launcher-composer)") {
        rule.walkDecls('border-color', decl => { composerBorder = decl.value.trim(); });
      }
    });
    // Non-court themes stay on --paper-elevated for meeting & page-header surfaces (not overridden by warm fallback).
    expect(baseDecls.get('--meeting-surface')).toBe('var(--paper-elevated)');
    expect(baseDecls.get('--meeting-surface-a0')).toBe('var(--paper-elevated-a0)');
    expect(baseDecls.get('--page-header-surface')).toBe('var(--paper-elevated)');
    expect(warmLight.has('--meeting-surface')).toBe(false);
    expect(warmDark.has('--meeting-surface')).toBe(false);
    expect(warmLight.has('--page-header-surface')).toBe(false);
    expect(warmDark.has('--page-header-surface')).toBe(false);

    expect(decls.get('--chat-surface')).toBe('var(--paper)');
    expect(decls.get('--chat-surface-a0')).toBe('var(--paper-a0)');
    expect(decls.get('--meeting-surface')).toBe('var(--paper)');
    expect(decls.get('--meeting-surface-a0')).toBe('var(--paper-a0)');
    expect(decls.get('--page-header-surface')).toBe('var(--paper)');
    expect(decls.get('--workspace-panel-bg')).toBe('var(--paper)');
    expect(decls.get('--brand-mark-lead')).toBe('#4a7ae0');
    expect(decls.get('--agent-avatar-lead')).toBe('var(--accent)');
    expect(composerBorder).toBe('var(--line)');
    expect(lightDecls.get('--file-icon-git')).toBe('#122b68');
    expect(lightDecls.get('--file-icon-folder')).toBe('#355084');
    expect(darkDecls.get('--file-icon-git')).toBe('#6a8dd8');
  });
});

it('keeps the launcher band distinct and team, chevron, placeholder and toolbar readable', () => {
  for (const theme of themeRegistry.getAcceptedDefinitions()) {
    for (const scheme of ['light', 'dark'] as const) {
      const tokens = tokensFor(theme.stylesheetText, theme.id, scheme);
      const tray = tokens.get('--launcher-tray') ?? tokens.get('--paper-inset')!;
      const card = tokens.get('--launcher-card') ?? tokens.get('--paper-elevated')!;
      if (theme.id === 'agenteam-light') {
        expect([tray, card]).toEqual(scheme === 'light' ? ['#f2f2f0', '#ffffff'] : ['#202020', '#2c2c2c']);
      }
      expect(tray).not.toBe(tokens.get('--paper'));
      expect(tray).not.toBe(card);
      for (const [bg, key] of [[tray, '--ink'], [tray, '--ink-secondary'], [card, '--ink-muted']] as const) {
        expect(contrast(resolvedColorToken(tokens, key), bg), [theme.id, scheme, key].join(' ')).toBeGreaterThanOrEqual(4.5);
      }
    }
  }
});

it('uses a single neutral launcher surface with an inset header and unclipped menus', () => {
  const css = parse(readFileSync(resolve(import.meta.dirname, '../index.css'), 'utf8'));
  const rules = new Map<string, string>();
  css.walkRules(rule => { rules.set(rule.selector, rule.toString()); });
  expect(rules.has('.composer-tray')).toBe(false);
  expect(rules.get('.launcher-composer-band')).toContain('background: var(--launcher-tray, var(--paper-inset))');
  expect(rules.get('.launcher-composer-band')).toContain('border-color: var(--card-edge)');
  expect(rules.get(".launcher-composer[data-attached='true'] .launcher-composer-band")).toContain('border-radius: 0');
  const card = rules.get('.composer-surface.launcher-composer');
  expect(card).toContain('background: var(--launcher-card, var(--paper-elevated))');
  expect(card).not.toContain('overflow: hidden');
  for (const selector of ['.composer-surface.launcher-composer', '.composer-surface.launcher-composer:focus-within']) {
    expect(rules.get(selector)).toContain('border-color: var(--card-edge)');
    expect(rules.get(selector)).not.toContain('var(--accent)');
  }
});

it.each([
  ['.composer-surface.launcher-composer', 'rgb(0 0 0 / 9%)'],
  ["html[data-color-scheme='dark'] .composer-surface.launcher-composer", 'rgb(255 255 255 / 10.5%)'],
])('keeps %s free of accent borders on focus', (selector, edge) => {
  const css = parse(readFileSync(resolve(import.meta.dirname, '../index.css'), 'utf8'));
  const declarations = new Map<string, string>();
  css.walkRules(selector, rule => {
    rule.walkDecls(decl => { declarations.set(decl.prop, decl.value); });
  });
  expect(declarations.get('--card-edge')).toBe(edge);
  expect(declarations.has('--tray-focus')).toBe(false);
  expect([...declarations.values()].join(' ')).not.toContain('var(--accent)');
});

it.each(['light', 'dark'] as const)('isolates Warm review colors and maintains AA in %s', scheme => {
  const css = readFileSync(resolve(import.meta.dirname, 'themes/agenteam-warm.css'), 'utf8');
  const root = tokensFor(css, 'agenteam-warm', scheme);
  const scope = `html[data-theme-id='agenteam-warm'][data-color-scheme='${scheme}']`;
  const light = scheme === 'light';
  const shared = new Map<string, string>();
  parse(css).walkDecls(/^--peer-review-active-/, decl => {
    const rule = decl.parent;
    if (rule?.type !== 'rule') throw new Error('Missing shared palette scope');
    expect(rule.selector).toMatch(/^html\[data-theme-id='agenteam-warm'\]\[data-color-scheme='(light|dark)'\]$/);
    if (rule.selector === scope) shared.set(decl.prop, decl.value);
  });
  expect(Object.fromEntries(shared)).toEqual({
    '--peer-review-active-bg': light ? '#f2cfb9' : '#593523',
    '--peer-review-active-border': light ? '#bd7753' : '#ce835c',
    '--peer-review-active-ink': light ? '#73331e' : '#ffe0ca',
    '--peer-review-active-shadow': light ? '0 2px 6px rgb(112 55 26 / 10%)' : '0 2px 6px rgb(13 7 4 / 32%)',
  });
  expect(contrast(shared.get('--peer-review-active-ink')!, shared.get('--peer-review-active-bg')!)).toBeGreaterThanOrEqual(4.5);
  expect(contrast(root.get('--accent')!, root.get('--global-sidebar-bg')!)).toBeGreaterThanOrEqual(3);
});

it.each([
  ['agenteam-warm', 'light', '.launcher-composer-band', '#2a2723', '#2a2723', '#ffffff', '0 1px 2px rgb(42 39 35 / 0.05)', '#ffffff', 'rgb(70 56 42 / 0.14)', '0 1px 2px rgb(42 39 35 / 0.06)'],
  ['agenteam-warm', 'light', '[data-global-sidebar-footer-actions]', '#45403a', '#2a2723', '#ffffff', '0 1px 2px rgb(42 39 35 / 0.05)', '#ffffff', 'rgb(70 56 42 / 0.22)', '0 1px 2px rgb(42 39 35 / 0.06)', 'rgb(70 56 42 / 0.15)', 'rgb(70 56 42 / 0.14)', '#f5f3ee'],
  ['agenteam-warm', 'dark', '.launcher-composer-band', '#f1ece5', '#f1ece5', '#272420', 'none', '#302c27', 'rgb(255 242 228 / 0.16)', 'none'],
  ['agenteam-warm', 'dark', '[data-global-sidebar-footer-actions]', '#c5bdb3', '#f1ece5', '#272420', 'none', '#302c27', 'rgb(255 242 228 / 0.22)', 'none', 'rgb(255 242 228 / 0.13)', 'rgb(255 242 228 / 0.15)', '#151311'],
  ['agenteam-light', 'light', '.launcher-composer-band', '#191919', '#191919', '#ffffff', '0 1px 2px rgb(0 0 0 / 0.06)', '#ffffff', 'rgb(0 0 0 / 0.10)', '0 1px 2px rgb(0 0 0 / 0.06)'],
  ['agenteam-light', 'light', '[data-global-sidebar-footer-actions]', '#3d3d3d', '#191919', 'rgb(0 0 0 / 0.05)', 'none', 'rgb(0 0 0 / 0.09)', 'rgb(0 0 0 / 0.18)', 'none', 'rgb(0 0 0 / 0.11)', 'rgb(0 0 0 / 0.14)', '#fafafa'],
  ['agenteam-light', 'dark', '.launcher-composer-band', '#efefef', '#ffffff', '#2e2e2e', 'none', '#383838', 'rgb(255 255 255 / 0.12)', 'none'],
  ['agenteam-light', 'dark', '[data-global-sidebar-footer-actions]', '#b8b8b8', '#ffffff', 'rgb(255 255 255 / 0.075)', 'none', 'rgb(255 255 255 / 0.14)', 'rgb(255 255 255 / 0.22)', 'none', 'rgb(255 255 255 / 0.12)', 'rgb(255 255 255 / 0.16)', '#1f1f1f'],
  ['court', 'light', '.launcher-composer-band', '#000000', '#000000', '#ffffff', '0 1px 2px rgb(15 23 42 / 0.06)', '#ffffff', 'rgb(15 23 42 / 0.12)', '0 1px 2px rgb(15 23 42 / 0.06)'],
  ['court', 'light', '[data-global-sidebar-footer-actions]', '#3b4152', '#000000', '#ffffff', '0 1px 2px rgb(15 23 42 / 0.06)', '#ffffff', 'rgb(15 23 42 / 0.20)', '0 1px 2px rgb(15 23 42 / 0.06)', 'rgb(15 23 42 / 0.11)', 'rgb(15 23 42 / 0.12)', '#f3f5fb'],
  ['court', 'dark', '.launcher-composer-band', '#f2f2f2', '#f2f2f2', '#1a1d24', 'none', '#22252d', 'rgb(255 255 255 / 0.15)', 'none'],
  ['court', 'dark', '[data-global-sidebar-footer-actions]', '#a8a8a8', '#f2f2f2', '#1a1d24', 'none', '#22252d', 'rgb(255 255 255 / 0.24)', 'none', 'rgb(255 255 255 / 0.13)', 'rgb(255 255 255 / 0.16)', '#050505'],
])('locks %s %s %s idle, hover and active colors', (theme, scheme, region, ...values) => {
  const css = parse(readFileSync(resolve(import.meta.dirname, '../index.css'), 'utf8'));
  const palette = new Map<string, string>();
  const scope = `html[data-theme-id='${theme}'][data-color-scheme='${scheme}'] ${region}`;
  css.walkRules(rule => {
    if (!rule.selectors.includes(scope)) return;
    rule.walkDecls(/^--dock-/, decl => { palette.set(decl.prop, decl.value); });
  });
  expect(['idle-ink', 'hover-ink', 'hover-bg', 'hover-shadow', 'active-bg', 'active-border', 'active-shadow']
    .map(key => palette.get(`--dock-${key}`))).toEqual(values.slice(0, 7));
  const borders = [palette.get('--dock-idle-border'), palette.get('--dock-hover-border')];
  if (region === '[data-global-sidebar-footer-actions]') {
    expect(borders).toEqual(values.slice(7, 9));
    expect(contrast(values[0], values[9])).toBeGreaterThanOrEqual(4.5);
  } else {
    expect(borders).toEqual([undefined, undefined]);
  }
  if (theme === 'agenteam-warm') {
    const [idle, ink, hover, , active] = values;
    expect(contrast(idle, scheme === 'light' ? '#f5f3ee' : '#1a1815')).toBeGreaterThanOrEqual(4.5);
    for (const fill of [hover, active]) expect(contrast(ink, fill)).toBeGreaterThanOrEqual(4.5);
  }
});

it('isolates peer review and prioritizes open controls over hover', () => {
  const css = readFileSync(resolve(import.meta.dirname, '../index.css'), 'utf8');
  expect(css).toContain('--radius-control: 8px');
  const review = css.slice(css.indexOf(".peer-review-trigger[aria-pressed='true']"), css.indexOf("html[data-theme-id='court'] .peer-review-trigger .peer-review-seats"));
  expect(review).toContain('var(--peer-review-active-bg, var(--selected-bg))');
  expect(review).toContain('background: var(--selected-bg)');
  expect(review).toContain('background: var(--accent-warm-subtle)');
  expect(review).not.toMatch(/--dock-|--sidebar-footer-/);
  const controls = css.slice(css.indexOf('.launcher-composer-band .workspace-selector-trigger,'), css.indexOf('.sidebar-island-account:hover .sidebar-island-account-label'));
  for (const state of [':hover', ':focus-visible', ':active', 'data-island-open', 'data-island-active', 'aria-expanded', 'aria-current']) {
    expect(controls).toContain(state);
  }
  expect(controls).not.toContain('--peer-review-');
  for (const selector of ['.sidebar-island-account', '.sidebar-island-plugins', '.sidebar-island-settings']) {
    expect(controls).toContain(selector);
  }
  for (const token of ['hover-bg', 'hover-ink', 'hover-shadow', 'active-bg', 'active-border', 'active-shadow']) {
    expect(controls).toContain(`var(--dock-${token},`);
  }
  expect(controls.indexOf('var(--dock-active-bg, var(--selected-bg))')).toBeGreaterThan(controls.indexOf('var(--dock-hover-bg, var(--hover-bg))'));
});

it('keeps the neutral active palette on the document for controls outside the sidebar', () => {
  const css = parse(readFileSync(resolve(import.meta.dirname, '../index.css'), 'utf8'));
  const declarations: string[] = [];
  css.walkDecls(/^--peer-review-active-/, decl => {
    const rule = decl.parent;
    if (rule?.type !== 'rule') throw new Error('Missing document scope');
    declarations.push(`${rule.selector} ${decl.prop}: ${decl.value}`);
  });
  expect(declarations).toEqual([
    ':root --peer-review-active-bg: color-mix(in srgb, var(--ink) 10%, var(--paper-inset))',
    ':root --peer-review-active-border: color-mix(in srgb, var(--ink) 12%, var(--line-strong))',
    ':root --peer-review-active-shadow: 0 2px 8px color-mix(in srgb, var(--ink) 10%, transparent)',
    ':root --peer-review-active-ink: var(--ink)',
    "html[data-color-scheme='dark'] --peer-review-active-bg: color-mix(in srgb, var(--ink) 11%, var(--paper-elevated))",
    "html[data-color-scheme='dark'] --peer-review-active-border: color-mix(in srgb, var(--ink) 16%, var(--line-strong))",
    "html[data-color-scheme='dark'] --peer-review-active-shadow: 0 2px 10px color-mix(in srgb, var(--paper-inset) 80%, transparent)",
    "html[data-color-scheme='dark'] --peer-review-active-ink: var(--ink)",
  ]);
});
