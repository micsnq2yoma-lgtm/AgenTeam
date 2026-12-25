import { REQUIRED_THEME_CSS_TOKENS } from './registry-contract';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  collectContractBlocks,
  collectDeclaredTokens,
  parseThemeStylesheet,
} from './stylesheet-contract';

const root = resolve(import.meta.dirname, '../../..');

function source(relativePath: string): string {
  return readFileSync(resolve(root, relativePath), 'utf8').replace(/\r\n/g, '\n');
}

function rendererSourceFiles(directory = resolve(root, 'src/renderer')): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return rendererSourceFiles(path);
    if (!/\.(?:ts|tsx|css)$/.test(entry.name) || /\.test\./.test(entry.name)) return [];
    return [path];
  });
}

describe('Theme architecture guardrails', () => {
  it.each([
    'src/renderer/components/TerminalPanel.tsx',
    'src/renderer/components/MonacoEditor.tsx',
    'src/renderer/components/markdown/MermaidDiagram.tsx',
    'src/renderer/components/markdown/CodeBlock.tsx',
    'src/renderer/components/tools/WidgetRenderer.tsx',
  ])('%s consumes the public Theme runtime and does not infer scheme from DOM mutations', (file) => {
    const contents = source(file);
    expect(contents).toContain("from '@/theme'");
    expect(contents).not.toContain('MutationObserver');
  });

  it('keeps palette ownership out of embedded visual consumers', () => {
    expect(source('src/renderer/components/TerminalPanel.tsx')).not.toMatch(/TERMINAL_(LIGHT|DARK)_THEME/);
    expect(source('src/renderer/components/MonacoEditor.tsx')).not.toMatch(/(LIGHT|DARK)_THEME/);
    expect(source('src/renderer/components/markdown/MermaidDiagram.tsx')).not.toMatch(/(LIGHT|DARK)_COLORS/);
    expect(source('src/renderer/components/markdown/CodeBlock.tsx')).not.toContain('oneDark');
  });

  it('keeps the test-only synthetic Theme out of the production registry and entry graph', () => {
    expect(source('src/renderer/theme/registry.ts')).not.toContain('synthetic-test-theme');
    expect(source('src/renderer/theme/index.ts')).not.toContain('syntheticTheme');
  });

  it('keeps every optional package scoped, side-effect free, and independent from Space', () => {
    const optionalThemeIds = [
      'agenteam-light', 'court',
    ];
    for (const themeId of optionalThemeIds) {
      const manifest = source(`src/renderer/theme/themes/${themeId}.ts`);
      const css = source(`src/renderer/theme/themes/${themeId}.css`);
      expect(manifest).toContain(`from './${themeId}.css?inline'`);
      expect(manifest).not.toContain(`import './${themeId}.css'`);
      expect(css).toContain(`html[data-theme-id='${themeId}'] {`);
      expect(css).toContain(`html[data-theme-id='${themeId}'][data-color-scheme='light'] {`);
      expect(css).toContain(`html[data-theme-id='${themeId}'][data-color-scheme='dark'] {`);
      expect(css).not.toContain(':root');
      expect(css).not.toContain('data-ui-theme');
      expect(css).not.toContain('@theme');
      expect(css).not.toContain('@font-face');
      expect(css).not.toMatch(/https?:\/\//);
    }
    expect(source('src/renderer/theme/themes/preset-theme.ts')).not.toContain('agenteam-warm');
  });

  it('keeps the global sidebar structural surface scoped to App Shell chrome', () => {
    const consumers = rendererSourceFiles()
      // Theme definitions may alias message surfaces; UI consumers stay scoped.
      .map(file => relative(root, file).replaceAll('\\', '/'))
      .filter(file => !file.startsWith('src/renderer/theme/themes/'))
      .filter(file => source(file).includes('var(--global-sidebar-bg)'))
      .sort();

    expect(consumers).toEqual([
      'src/renderer/components/global-sidebar/GlobalSidebar.tsx',
      // Standalone session popout window's App Shell titlebar keeps warm-paper sidebar tint.
      'src/renderer/components/popout/PopoutTitleBar.tsx',
      // The account entry is a row of the sidebar footer (beside the Bell).
      'src/renderer/features/account/AccountEntry.tsx',
    ]);
  });

  it('ships only the registered production stylesheets', () => {
    expect(readdirSync(resolve(root, 'src/renderer/theme/themes')).filter(file => file.endsWith('.css')).sort())
      .toEqual(['agenteam-light.css', 'agenteam-warm.css', 'court.css']);
  });

  it('provides the complete default palette and motion scale in both schemes', () => {
    const sheet = parseThemeStylesheet(source('src/renderer/theme/themes/agenteam-light.css'));
    const rootSelector = "html[data-theme-id='agenteam-light']";
    const collect = (selector: string) => collectDeclaredTokens(collectContractBlocks(
      sheet.topLevelBlocks, selector, [[selector]], selector,
    ));
    const base = collect(rootSelector);
    expect(Object.fromEntries(base)).toMatchObject({
      '--radius-control': '8px', '--radius-card': '12px', '--radius-popover': '14px', '--radius-panel': '16px',
      '--duration-instant': '60ms', '--duration-fast': '120ms', '--duration-normal': '200ms',
      '--ease-switch': 'cubic-bezier(0.34, 1.3, 0.64, 1)',
      '--ease-spatial': 'cubic-bezier(0.165, 0.84, 0.44, 1)',
    });
    for (const scheme of ['light', 'dark']) {
      const dark = scheme === 'dark';
      const tokens = new Map([...base, ...collect(rootSelector + "[data-color-scheme='" + scheme + "']")]);
      expect(REQUIRED_THEME_CSS_TOKENS.filter(key => !tokens.get(key))).toEqual([]);
      expect(Object.fromEntries(tokens)).toMatchObject({
        '--paper': dark ? '#191919' : '#ffffff',
        '--paper-elevated': dark ? '#303030' : '#ffffff',
        '--paper-inset': dark ? '#0b0b0b' : '#f4f4f4',
        '--global-sidebar-bg': dark ? '#1f1f1f' : '#fafafa',
        '--ink': dark ? '#ffffffed' : '#191919',
        '--ink-secondary': dark ? '#ffffff91' : '#3d3d3d',
        '--hover-bg': dark ? 'rgb(255 255 255 / 0.075)' : 'rgb(0 0 0 / 0.05)',
        '--selected-bg': dark ? 'rgb(255 255 255 / 0.15)' : 'rgb(0 0 0 / 0.10)',
        '--line': dark ? 'rgb(255 255 255 / 0.12)' : 'rgb(0 0 0 / 0.12)',
        '--line-subtle': dark ? 'rgb(255 255 255 / 0.10)' : 'rgb(0 0 0 / 0.10)',
        '--toggle-off-bg': dark ? 'rgb(255 255 255 / 0.20)' : 'rgb(0 0 0 / 0.20)',
        '--toggle-thumb': '#ffffff',
        '--send-cta-bg': '#c6613f', '--send-cta-hover': '#d97757', '--brand-fill': '#ba5b3c',
        '--control-accent': 'var(--send-cta-bg)', '--control-accent-hover': 'var(--accent)',
        '--on-control-accent': '#ffffff', '--focus-border': 'var(--control-accent)',
        '--text-accent': dark ? '#6aabf1' : '#1757ac',
      });
    }
  });

  it('reuses one Theme-owned product wordmark across Launcher, About, and the global sidebar', () => {
    const launcher = source('src/renderer/components/launcher/BrandSection.tsx');
    const settings = source('src/renderer/pages/settings/SettingsPage.tsx');
    const sidebar = source('src/renderer/components/global-sidebar/GlobalSidebar.tsx');
    expect(launcher).toContain('<h1 className="theme-product-wordmark theme-launcher-hero-title">');
    expect(settings).toContain('className="theme-product-wordmark theme-launcher-hero-title cursor-default select-none"');
    expect(sidebar).toContain('className="theme-product-wordmark global-sidebar-copy min-w-0 truncate text-sm font-medium"');
    expect(settings).not.toContain('className="brand-title');
  });


  it('keeps a complete default visual fallback for unknown pre-React Theme IDs', () => {
    const css = source('src/renderer/theme/themes/agenteam-warm.css');
    expect(css).toContain(":root,\nhtml[data-theme-id='agenteam-warm']");
    expect(css).toContain('--font-body:');
    expect(css).toContain('--theme-radius-full:');
    expect(css).toContain("html[data-color-scheme='light']");
    expect(css).toContain("html[data-color-scheme='dark']");
    expect(css.match(/--theme-shadow-2xl:/g)).toHaveLength(2);
  });

  it('keeps Tailwind utility generation bridged to runtime Theme tokens', () => {
    const entry = source('src/renderer/index.css');
    const theme = source('src/renderer/theme/themes/agenteam-warm.css');
    expect(entry).toContain('@theme inline');
    expect(entry).toContain('--font-mono: var(--font-code)');
    expect(entry).toContain('--radius-full: var(--theme-radius-full)');
    expect(entry).toContain('--shadow-sm: var(--theme-shadow-sm)');
    expect(entry).toContain('--transition-duration-150: var(--duration-fast)');
    expect(theme).not.toContain('@theme');
  });

  it('keeps Warm host and embedded action palettes aligned', async () => {
    const { agenTeamWarmTheme } = await import('./themes/agenteam-warm');
    for (const scheme of ['light', 'dark'] as const) {
      const accent = scheme === 'light' ? '#b8593a' : '#d97757';
      const adapters = agenTeamWarmTheme.schemes[scheme];
      const light = scheme === 'light';
      const selector = "html[data-theme-id='agenteam-warm'][data-color-scheme='" + scheme + "']";
      const fallback = "html[data-color-scheme='" + scheme + "']";
      const tokens = collectDeclaredTokens(collectContractBlocks(
        parseThemeStylesheet(agenTeamWarmTheme.stylesheetText).topLevelBlocks,
        selector, [[fallback, selector]], selector,
      ));
      expect(Object.fromEntries(tokens)).toMatchObject({
        '--accent': accent,
        '--accent-warm': accent,
        '--accent-warm-hover': light ? '#a34d31' : '#e48b6e',
        '--accent-warm-subtle': light ? 'rgb(184 89 58 / 0.08)' : 'rgb(217 119 87 / 0.12)',
        '--accent-warm-muted': light ? 'rgb(184 89 58 / 0.15)' : 'rgb(217 119 87 / 0.20)',
        '--accent-warm-subtle-a0': light ? 'rgb(184 89 58 / 0)' : 'rgb(217 119 87 / 0)',
        '--hover-bg': light ? 'rgb(70 56 42 / 0.07)' : 'rgb(255 242 228 / 0.075)',
        '--on-accent': light ? '#ffffff' : '#251a16',
        '--button-primary-bg': light ? '#191919' : '#ba5b3c',
        '--button-primary-bg-hover': light ? '#3c3c3c' : '#a34d31',
        '--button-primary-text': '#ffffff',
        '--focus-border': 'var(--control-accent)',
        '--toggle-thumb': '#ffffff',
      });
      expect(adapters.widget.variables).toMatchObject({
        '--widget-accent': accent,
        '--widget-accent-hover': tokens.get('--accent-warm-hover'),
        '--widget-accent-subtle': tokens.get('--accent-warm-subtle'),
        '--widget-primary-text': tokens.get('--on-accent'),
      });
      expect(adapters.xterm.palette).toMatchObject({
        cursor: accent,
        selectionBackground: light ? 'rgba(184, 89, 58, 0.2)' : 'rgba(217, 119, 87, 0.28)',
        selectionInactiveBackground: light ? 'rgba(184, 89, 58, 0.12)' : 'rgba(217, 119, 87, 0.18)',
      });
    }
  });

  it('keeps action surfaces paired with their Theme-owned foreground tokens', () => {
    const forbiddenPairs = [
      /bg-\[var\(--(?:accent|accent-warm)\)\][^'"`]*\btext-white\b/,
      /\btext-white\b[^'"`]*bg-\[var\(--(?:accent|accent-warm)\)\]/,
      /bg-\[var\(--button-primary-bg\)\][^'"`]*text-\[var\(--button-dark-text\)\]/,
      /bg-\[var\(--button-dark-bg\)\][^'"`]*text-\[var\(--button-primary-text\)\]/,
      /background(?:-color)?\s*:\s*var\(--accent\)\s*;[^}]*color\s*:\s*#(?:fff|ffffff)\b/is,
      /background(?:-color)?\s*:\s*var\(--button-dark-bg\)[^}]*color\s*:\s*var\(--button-primary-text\)/is,
    ];
    const violations = rendererSourceFiles()
      .filter(file => forbiddenPairs.some(pattern => pattern.test(readFileSync(file, 'utf8'))));
    expect(violations).toEqual([]);

    const unvalidatedAccentHoverViolations = rendererSourceFiles()
      .filter(file => /bg-\[var\(--accent\)\][^'"`]*hover:brightness-/.test(readFileSync(file, 'utf8')));
    expect(unvalidatedAccentHoverViolations).toEqual([]);

    for (const primaryAction of [
      'src/renderer/pages/settings/components/ProviderCardShell.tsx',
      'src/renderer/components/task-center/editors/PanelChrome.tsx',
    ]) {
      const contents = source(primaryAction);
      expect(contents).toContain('bg-[var(--button-primary-bg)]');
      expect(contents).toContain('text-[var(--button-primary-text)]');
      expect(contents).toContain('hover:bg-[var(--button-primary-bg-hover)]');
    }

    const statusNames = ['success', 'error', 'warning', 'info'] as const;
    const statusViolations = rendererSourceFiles()
      .filter(file => {
        const contents = readFileSync(file, 'utf8');
        return statusNames.some(status => {
          const wrongForeground = `(?:white|\\[var\\(--on-(?!${status}\\b)[a-z-]+\\)\\])`;
          return new RegExp(`bg-\\[var\\(--${status}\\)\\][^'"\\x60]*text-${wrongForeground}`).test(contents)
            || new RegExp(`text-${wrongForeground}[^'"\\x60]*bg-\\[var\\(--${status}\\)\\]`).test(contents)
            || new RegExp(`background(?:-color)?\\s*:\\s*var\\(--${status}\\)\\s*;[^}]*color\\s*:\\s*var\\(--on-(?!${status}\\b)[a-z-]+\\)`, 'is').test(contents);
        });
      });
    expect(statusViolations).toEqual([]);

    expect(source('src/renderer/hooks/useChatSearch.ts')).toContain('color: var(--on-accent)');
    expect(source('src/renderer/index.css')).toContain('color: var(--button-dark-text)');
    const tip = source('src/renderer/components/Tip.tsx');
    expect(tip).toContain('text-[var(--button-dark-text)]/70');
    expect(tip).not.toContain('text-white');
    expect(source('src/renderer/components/SettingsHelperInbox.tsx')).toContain('bg-[var(--ink)]/70 text-[var(--paper)]');
  });

  it('keeps Settings on the disk-first Theme and appearance write paths', () => {
    const settings = source('src/renderer/pages/settings/SettingsPage.tsx');
    expect(settings).toContain('updateConfig({ appearanceMode: mode })');
    expect(settings).toContain('themeSelectionExplicit: true');
    expect(settings).toContain("tSettings('general.themeTitle')");
    expect(settings).not.toContain("tSettings('about.developer.themeTitle')");
    expect(settings).not.toContain('updateConfig({ theme:');
    expect(settings).not.toContain('colorTheme');
  });

  it('keeps product default selection separate from canonical fallback', () => {
    const sharedTheme = source('src/shared/theme.ts');
    const registry = source('src/renderer/theme/registry.ts');
    expect(sharedTheme).toContain("CANONICAL_THEME_ID = 'agenteam-warm'");
    expect(sharedTheme).toContain("DEFAULT_THEME_ID = 'agenteam-warm'");
    expect(sharedTheme).toContain('themeSelectionExplicit');
    expect(registry).toContain('this.definitions.get(CANONICAL_THEME_ID)');
    expect(source('src/renderer/theme/bootstrap.ts')).toContain('THEME_BOOTSTRAP_VERSION = 2');
  });

  it('prevents Warm global scheme fallbacks from leaking quote bar tokens into optional themes', () => {
    const quoteTokens = [
      '--composer-quote-author',
      '--composer-quote-excerpt',
      '--composer-quote-rule',
      '--composer-quote-rule-hover',
      '--user-quote-author',
      '--user-quote-excerpt',
      '--user-quote-rule',
      '--user-quote-rule-hover',
    ] as const;

    const warmSheet = parseThemeStylesheet(source('src/renderer/theme/themes/agenteam-warm.css'));
    const warmRuleColors = new Set<string>();
    for (const scheme of ['light', 'dark'] as const) {
      const warmSelector = `html[data-theme-id='agenteam-warm'][data-color-scheme='${scheme}']`;
      const warmFallback = `html[data-color-scheme='${scheme}']`;
      const warmTokens = collectDeclaredTokens(collectContractBlocks(
        warmSheet.topLevelBlocks,
        warmSelector,
        [[warmFallback, warmSelector]],
        warmSelector,
      ));
      for (const ruleKey of [
        '--composer-quote-rule',
        '--composer-quote-rule-hover',
        '--user-quote-rule',
        '--user-quote-rule-hover',
      ]) {
        const value = warmTokens.get(ruleKey)?.toLowerCase();
        if (value) warmRuleColors.add(value);
      }

      for (const themeId of ['agenteam-light', 'court'] as const) {
        const sheet = parseThemeStylesheet(source(`src/renderer/theme/themes/${themeId}.css`));
        const selector = `html[data-theme-id='${themeId}'][data-color-scheme='${scheme}']`;
        const themeTokens = collectDeclaredTokens(collectContractBlocks(
          sheet.topLevelBlocks,
          selector,
          [[selector]],
          selector,
        ));
        // Effective cascade when agenteam-warm.css is bundled in main CSS + optional theme stylesheet is active
        const cascaded = new Map([...warmTokens, ...themeTokens]);
        for (const token of quoteTokens) {
          expect(themeTokens.get(token), `${themeId}.${scheme} must explicitly declare ${token} to override Warm global fallback`).toBeDefined();
        }
        for (const ruleKey of [
          '--composer-quote-rule',
          '--composer-quote-rule-hover',
          '--user-quote-rule',
          '--user-quote-rule-hover',
        ]) {
          expect(
            warmRuleColors.has(cascaded.get(ruleKey)!.toLowerCase()),
            `${themeId}.${scheme} ${ruleKey} (${cascaded.get(ruleKey)}) must not inherit Warm terracotta token`,
          ).toBe(false);
        }
      }
    }
  });
});
