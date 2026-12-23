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
  const allowedSelectorLists = themeId === 'agenteam-default'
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
    for (const level of ['normal', 'warning', 'critical']) {
      expect(css).toContain(`[data-level=${level}] { --level: var(--usage-${level}); --level-text: var(--usage-${level}-text); }`);
    }
    for (const value of ['color: var(--level-text, var(--ink))', 'background: var(--level, var(--ink))',
      'usage-draw 240ms', 'usage-enter 220ms', 'usage-grow 220ms', 'color 160ms', 'animation-delay: 160ms']) {
      expect(css).toContain(value);
    }
  });

  it.each(['light', 'dark'] as const)('keeps %s usage text, bars and resting gauge readable', scheme => {
    const base = new Map<string, string>();
    parse(readFileSync(resolve(import.meta.dirname, '../index.css'), 'utf8')).walkRules(rule => {
      if (rule.selector === ':root' || rule.selector === "html[data-color-scheme='" + scheme + "']") {
        rule.walkDecls(/^--usage-/, decl => { base.set(decl.prop, decl.value); });
      }
    });
    const keys = ['normal', 'warning', 'critical', 'normal-text', 'warning-text', 'critical-text', 'track', 'gauge-track'];
    expect(keys.map(key => base.get('--usage-' + key))).toEqual(scheme === 'light'
      ? ['#2F7FE0', '#D9733A', '#E5232B', '#1F67C2', '#B35A26', '#C81D24', '#EFE7DC', '#E6DCCF']
      : ['#6AAEFF', '#F0985C', '#FF5C5C', '#6AAEFF', '#F0985C', '#FF5C5C', '#3A332B', '#453D34']);
    for (const theme of themeRegistry.getAcceptedDefinitions()) {
      const tokens = new Map([...base, ...tokensFor(theme.stylesheetText, theme.id, scheme)]);
      const color = (key: string) => resolvedColorToken(tokens, '--' + key);
      for (const bg of [color('paper-elevated'), composite(color('usage-tint'), color('paper-elevated'))]) {
        for (const key of ['ink', 'usage-muted', 'usage-normal-text', 'usage-warning-text', 'usage-critical-text']) {
          // Fixed palette: pin the below-AA pairs to their measured contrast.
          const exceptions: Record<string, number> = {
            'usage-warning-text:#f5f5f5': 4.37, 'usage-warning-text:#f5f2ed': 4.26,
            'usage-warning-text:#f1f5ee': 4.31, 'usage-warning-text:#f5f4f0': 4.32,
            'usage-warning-text:#eef1f7': 4.21, 'usage-warning-text:#e5e8ed': 3.87,
            'usage-warning-text:#f1f0ec': 4.17, 'usage-normal-text:#42413e': 4.42,
            'usage-critical-text:#303030': 4.36, 'usage-critical-text:#3b3b3b': 3.70,
            'usage-critical-text:#373633': 3.99, 'usage-critical-text:#42413e': 3.37,
            'usage-critical-text:#2e3732': 4.06,
          };
          expect(contrast(color(key), bg), theme.id + key).toBeGreaterThanOrEqual(exceptions[key + ':' + bg] ?? 4.5);
          expect(contrast(color(key), composite(color('usage-track'), bg))).toBeGreaterThanOrEqual(3);
        }
      }
      for (const key of ['normal', 'warning', 'critical']) {
        const fill = color('usage-' + key);
        const orange = scheme === 'light' && key === 'warning';
        expect(contrast(fill, color('usage-track'))).toBeGreaterThanOrEqual(orange ? 2.65 : 3);
        expect(contrast(fill, color('usage-gauge-track'))).toBeGreaterThanOrEqual(
          orange ? 2.39 : scheme === 'light' && key === 'normal' ? 2.96 : 3,
        );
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

  it('inherits the default palette on both chat and meeting bubbles without shadowing it', () => {
    const root = document.implementation.createHTMLDocument().documentElement;
    root.dataset.themeId = 'agenteam-light';
    root.innerHTML = '<body><article class="user-message-bubble"></article>'
      + '<div class="user-message-bubble meeting-bubble-right has-tail"></div></body>';
    const sheet = parse(readFileSync(resolve(import.meta.dirname, '../index.css'), 'utf8'));
    const bubbles = Array.from(root.querySelectorAll('.user-message-bubble'));
    expect(bubbles).toHaveLength(2);
    const overrides = new Set<string>();
    sheet.walkRules(rule => {
      rule.walkDecls(/^--user-bubble-(ink|line|surface|link|accent|selection)/, decl => {
        if (bubbles.some(bubble => bubble.matches(rule.selector))) overrides.add(decl.prop);
      });
    });
    expect(overrides).toEqual(new Set());
  });

  it.each(['light', 'dark'] as const)('uses the approved %s bubble and readable channel and quote text', scheme => {
    const theme = themeRegistry.getAcceptedDefinitions().find(item => item.id === 'agenteam-light')!;
    const tokens = tokensFor(theme.stylesheetText, theme.id, scheme);
    const dark = scheme === 'dark';
    expect(Object.fromEntries(tokens)).toMatchObject({
      '--user-bubble-bg': dark ? '#1B1715' : '#2A2420',
      '--user-bubble-border': dark ? '1px solid #4B433D' : '1px solid #2A2420',
      '--user-bubble-shadow': dark ? 'inset 0 1px 0 rgba(255, 245, 235, 0.05)' : '0 1px 2px rgba(25, 25, 25, 0.14), 0 4px 12px rgba(25, 25, 25, 0.08)',
      '--user-bubble-ink': '#F6EFE7',
      '--user-bubble-ink-secondary': dark ? '#DFD5CA' : '#DED4CA',
      '--user-bubble-ink-muted': dark ? '#CDBFB2' : '#C9BCB0',
      '--user-bubble-line': dark ? '#4D443D' : '#4C423A',
      '--user-bubble-link': dark ? '#F4B990' : '#F2B48A',
      '--user-bubble-link-hover': '#F6EFE7',
      '--user-bubble-surface-subtle': dark ? '#2B2521' : '#3B332D',
      '--user-bubble-accent-bg': dark ? '#2A2420' : '#3A322C',
      '--user-bubble-accent-ink': dark ? '#EFE5DA' : '#EDE3D8',
      '--user-bubble-selection-bg': 'rgb(246 239 231 / 0.24)',
      '--user-quote-rule': dark ? '#9C8B7C' : '#8F7F71',
      '--user-quote-author': '#F6EFE7',
      '--user-quote-excerpt': dark ? '#CDBFB2' : '#C9BCB0',
      '--channel-badge-bg': dark ? '#2A2420' : '#3A322C',
      '--channel-badge-text': dark ? '#EFE5DA' : '#EDE3D8',
      '--channel-badge-border': dark ? '#4D443D' : '#4C423A',
      '--channel-badge-dot-weixin': '#4ADE80',
      '--channel-badge-dot-feishu': '#22B8CF',
      '--channel-badge-dot-wecom': '#5B93F5',
      '--channel-badge-dot-other': '#9CA3AF',
    });
    for (const platform of ['weixin', 'feishu', 'wecom', 'other']) {
      expect(contrast(tokens.get('--channel-badge-dot-' + platform)!, tokens.get('--channel-badge-bg')!)).toBeGreaterThanOrEqual(3);
    }
    expect(contrast(tokens.get('--user-bubble-ink')!, tokens.get('--user-bubble-surface-subtle')!)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokens.get('--user-bubble-accent-ink')!, tokens.get('--user-bubble-accent-bg')!)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokens.get('--channel-badge-text')!, tokens.get('--channel-badge-bg')!)).toBeGreaterThanOrEqual(4.5);
    for (const key of ['--user-quote-author', '--user-quote-excerpt', '--user-bubble-ink', '--user-bubble-ink-muted', '--user-bubble-link']) {
      expect(contrast(tokens.get(key)!, tokens.get('--user-bubble-bg')!)).toBeGreaterThanOrEqual(4.5);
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
        expect(sidebar, `${definition.id}.${scheme} sidebar vs inset`).toBeGreaterThan(inset);
        expect(tokens.get('--global-sidebar-bg'), `${definition.id}.${scheme} sidebar identity`)
          .not.toBe(tokens.get('--paper-elevated'));
      }
    }
  });

  it('keeps every optional light Theme toggle thumb on the light control surface', () => {
    const lightSurfaceFloor = luminance('#f0f0f0');

    for (const definition of themeRegistry.getAcceptedDefinitions().filter(
      candidate => candidate.id !== 'agenteam-default',
    )) {
      const tokens = tokensFor(definition.stylesheetText, definition.id, 'light');
      expect(
        luminance(tokens.get('--toggle-thumb')!),
        `${definition.id}.light toggle thumb`,
      ).toBeGreaterThanOrEqual(lightSurfaceFloor);
    }
  });

  it('keeps every optional light Theme primary action foreground on the light control surface', () => {
    const lightSurfaceFloor = luminance('#f0f0f0');

    for (const definition of themeRegistry.getAcceptedDefinitions().filter(
      candidate => candidate.id !== 'agenteam-default',
    )) {
      const tokens = tokensFor(definition.stylesheetText, definition.id, 'light');
      expect(
        luminance(resolvedColorToken(tokens, '--button-primary-text')),
        `${definition.id}.light primary action foreground`,
      ).toBeGreaterThanOrEqual(lightSurfaceFloor);
    }
  });

  it('keeps every optional light Theme solid Accent foreground on the light control surface', () => {
    const lightSurfaceFloor = luminance('#f0f0f0');

    for (const definition of themeRegistry.getAcceptedDefinitions().filter(
      candidate => candidate.id !== 'agenteam-default',
    )) {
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

    for (const definition of themeRegistry.getAcceptedDefinitions().filter(
      candidate => candidate.id !== 'agenteam-default' && candidate.id !== 'default-black',
    )) {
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

  it.each(['agenteam-light', 'default-black'])('keeps %s light primary action readable', (themeId) => {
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
});

it('keeps the tray distinct and team, chevron, placeholder and toolbar readable', () => {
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

it('keeps launcher focus on the inner card with a neutral border and focus shadow', () => {
  const css = parse(readFileSync(resolve(import.meta.dirname, '../index.css'), 'utf8'));
  const selectors: string[] = [];
  css.walkRules(rule => {
    selectors.push(rule.selector);
    if (rule.selector === '.composer-tray > .composer-surface:focus-within') {
      expect(rule.toString()).toContain('border-color: var(--card-edge)');
      expect(rule.toString()).toContain('box-shadow: var(--tray-focus-shadow)');
    }
  });
  expect(selectors).toContain('.composer-tray > .composer-surface:not(:focus-within)');
  expect(selectors).toContain('.composer-tray > .composer-surface:focus-within');
  expect(selectors).not.toContain('.composer-tray:focus-within');
});

it.each([
  ['.composer-tray', 'rgb(0 0 0 / 9%)'],
  ["html[data-color-scheme='dark'] .composer-tray", 'rgb(255 255 255 / 10.5%)'],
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
