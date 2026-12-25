import { act, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ThemeRegistry, themeRegistry } from './registry';
import { agenTeamWarmTheme } from './themes/agenteam-warm';
import {
  ConfiguredThemeRuntime,
  primeThemeRuntimeFromBootstrap,
  setThemePreviewOverride,
  THEME_SELECTION_CHANGED_EVENT,
  ThemeRuntimeProvider,
  useResolvedTheme,
} from './ThemeRuntime';
import { THEME_BOOTSTRAP_KEY } from './bootstrap';
import { SYNTHETIC_THEME_ID, syntheticTheme } from './__tests__/syntheticTheme';

const runtimeMocks = vi.hoisted(() => ({
  emit: vi.fn(() => Promise.resolve()),
  isTauri: false,
  setBackgroundColor: vi.fn(() => Promise.resolve()),
  config: {
    themeId: 'agenteam-light',
    appearanceMode: 'light' as 'light' | 'dark' | 'system',
    themeSelectionExplicit: false,
    uiFontSize: 'standard' as const,
  },
  isLoading: false,
  updateConfig: vi.fn(() => Promise.resolve()),
}));

vi.mock('@tauri-apps/api/event', () => ({ emit: runtimeMocks.emit }));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    setBackgroundColor: runtimeMocks.setBackgroundColor,
  }),
}));
vi.mock('@/utils/browserMock', () => ({
  isTauriEnvironment: () => runtimeMocks.isTauri,
}));
vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: runtimeMocks.config,
    isLoading: runtimeMocks.isLoading,
    updateConfig: runtimeMocks.updateConfig,
  }),
}));

let mediaMatches = false;
const mediaListeners = new Set<(event: MediaQueryListEvent) => void>();

function installMatchMedia(): void {
  vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
    matches: mediaMatches,
    media: query,
    onchange: null,
    addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => mediaListeners.add(listener),
    removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => mediaListeners.delete(listener),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })));
}

function Probe({ onTheme }: { onTheme?: (key: string) => void }) {
  const theme = useResolvedTheme();
  useEffect(() => onTheme?.(theme.key), [onTheme, theme.key]);
  return (
    <output data-testid="theme-probe">
      {[
        theme.key,
        theme.hero.productName,
        theme.adapters.xterm.palette.background,
        theme.adapters.monaco.name,
        theme.adapters.mermaid.themeVariables.primaryColor,
        theme.adapters.prism['code[class*="language-"]']?.color,
        theme.adapters.widget.variables['--widget-text'],
      ].join('|')}
    </output>
  );
}

describe('ThemeRuntimeProvider', () => {
  const registry = new ThemeRegistry([agenTeamWarmTheme, syntheticTheme]);

  beforeEach(() => {
    localStorage.clear();
    runtimeMocks.emit.mockClear();
    runtimeMocks.setBackgroundColor.mockClear();
    runtimeMocks.isTauri = false;
    mediaMatches = false;
    mediaListeners.clear();
    installMatchMedia();
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    document.documentElement.className = '';
    delete document.documentElement.dataset.themeId;
    delete document.documentElement.dataset.colorScheme;
    delete document.documentElement.dataset.fontSize;
    delete document.documentElement.dataset.markdownReadingSize;
    document.documentElement.style.colorScheme = '';
  });

  it('fails fast when a Theme consumer is mounted outside the runtime owner', () => {
    expect(() => render(<Probe />)).toThrow('useResolvedTheme must be used within ThemeRuntimeProvider');
  });

  it('primes a validated optional package before the first React paint', () => {
    localStorage.setItem(THEME_BOOTSTRAP_KEY, JSON.stringify({
      version: 1,
      themeId: 'court',
      appearanceMode: 'dark',
    }));

    const resolved = primeThemeRuntimeFromBootstrap(localStorage, themeRegistry);

    expect(resolved.key).toBe('court:dark');
    expect(document.documentElement.dataset.themeId).toBe('court');
    expect(document.documentElement.dataset.colorScheme).toBe('dark');
    expect(document.getElementById('agenteam-active-theme-stylesheet')).toHaveAttribute(
      'data-theme-id',
      'court',
    );
  });

  it.each([
    'agenteam-default', 'default', 'default-black', 'sage',
    'absolutely',
    'linear',
    'proof',
    'codex',
    'raycast',
  ] as const)('smoothly falls back persisted retired Theme ID %s to agenteam-warm on bootstrap and runtime', (retiredId) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error');
    try {
      localStorage.setItem(THEME_BOOTSTRAP_KEY, JSON.stringify({
        version: 2,
        themeId: retiredId,
        appearanceMode: 'dark',
        themeSelectionExplicit: true,
      }));

      const resolved = primeThemeRuntimeFromBootstrap(localStorage, themeRegistry);
      expect(resolved.key).toBe('agenteam-warm:dark');
      expect(document.documentElement.dataset.themeId).toBe('agenteam-warm');
      expect(document.documentElement.dataset.colorScheme).toBe('dark');

      render(
        <ThemeRuntimeProvider
          registry={themeRegistry}
          selection={{ themeId: retiredId, appearanceMode: 'light' }}
        >
          <Probe />
        </ThemeRuntimeProvider>,
      );

      expect(document.documentElement.dataset.themeId).toBe('agenteam-warm');
      expect(document.documentElement.dataset.colorScheme).toBe('light');
      expect(screen.getByTestId('theme-probe')).toHaveTextContent('agenteam-warm:light');
      expect(JSON.parse(localStorage.getItem(THEME_BOOTSTRAP_KEY) ?? '{}')).toMatchObject({
        themeId: 'agenteam-warm',
        appearanceMode: 'light',
      });
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }
  });

  it('updates root identity, scheme, dark compatibility and every synthetic adapter as one projection', () => {
    const view = render(
      <ThemeRuntimeProvider
        registry={registry}
        selection={{ themeId: SYNTHETIC_THEME_ID, appearanceMode: 'light' }}
      >
        <Probe />
      </ThemeRuntimeProvider>,
    );

    expect(document.documentElement.dataset.themeId).toBe(SYNTHETIC_THEME_ID);
    expect(document.documentElement.dataset.colorScheme).toBe('light');
    expect(document.documentElement).not.toHaveClass('dark');
    expect(screen.getByTestId('theme-probe')).toHaveTextContent(
      'synthetic-test-theme:light|Synthetic Agents|#fff0ff|synthetic-light-monaco|#efd0f5|#21002f|#21002f',
    );

    view.rerender(
      <ThemeRuntimeProvider
        registry={registry}
        selection={{ themeId: SYNTHETIC_THEME_ID, appearanceMode: 'dark' }}
      >
        <Probe />
      </ThemeRuntimeProvider>,
    );

    expect(document.documentElement.dataset.colorScheme).toBe('dark');
    expect(document.documentElement).toHaveClass('dark');
    expect(document.documentElement.style.colorScheme).toBe('dark');
    expect(screen.getByTestId('theme-probe')).toHaveTextContent('#120012');
  });

  it('projects the configured 4-tier UI font size on the document root and preserves bootstrap during loading', () => {
    localStorage.setItem(THEME_BOOTSTRAP_KEY, JSON.stringify({
      version: 2,
      themeId: 'agenteam-warm',
      appearanceMode: 'light',
      themeSelectionExplicit: true,
      uiFontSize: 'xl',
    }));
    primeThemeRuntimeFromBootstrap(localStorage, themeRegistry);
    expect(document.documentElement.dataset.fontSize).toBe('xl');

    // While config is loading (selection=null, uiFontSize=null), keep bootstrap font size.
    const view = render(
      <ThemeRuntimeProvider selection={null} uiFontSize={null}>
        <Probe />
      </ThemeRuntimeProvider>,
    );
    expect(document.documentElement.dataset.fontSize).toBe('xl');

    // Once durable config loads, update immediately for all 4 tiers.
    for (const tier of ['sm', 'standard', 'large', 'xl'] as const) {
      view.rerender(
        <ThemeRuntimeProvider
          selection={{ themeId: 'agenteam-warm', appearanceMode: 'light' }}
          uiFontSize={tier}
        >
          <Probe />
        </ThemeRuntimeProvider>,
      );
      expect(document.documentElement.dataset.fontSize).toBe(tier);
      expect(document.documentElement.dataset.markdownReadingSize).toBeUndefined();
    }
  });

  it('tracks OS changes in system mode without replacing the provider', () => {
    const onTheme = vi.fn();
    render(
      <ThemeRuntimeProvider
        registry={registry}
        selection={{ themeId: SYNTHETIC_THEME_ID, appearanceMode: 'system' }}
      >
        <Probe onTheme={onTheme} />
      </ThemeRuntimeProvider>,
    );

    expect(document.documentElement.dataset.colorScheme).toBe('light');
    act(() => {
      mediaMatches = true;
      for (const listener of mediaListeners) listener({ matches: true } as MediaQueryListEvent);
    });
    expect(document.documentElement.dataset.colorScheme).toBe('dark');
    expect(screen.getByTestId('theme-probe')).toHaveTextContent('synthetic-test-theme:dark');
    expect(onTheme).toHaveBeenLastCalledWith('synthetic-test-theme:dark');
  });

  it('atomically activates every production Theme package in both schemes', () => {
    const view = render(
      <ThemeRuntimeProvider
        registry={themeRegistry}
        selection={{ themeId: 'agenteam-warm', appearanceMode: 'light' }}
      >
        <Probe />
      </ThemeRuntimeProvider>,
    );

    for (const themeId of themeRegistry.getProductionIds()) {
      for (const appearanceMode of ['light', 'dark'] as const) {
        view.rerender(
          <ThemeRuntimeProvider
            registry={themeRegistry}
            selection={{ themeId, appearanceMode }}
          >
            <Probe />
          </ThemeRuntimeProvider>,
        );
        expect(document.documentElement.dataset.themeId).toBe(themeId);
        expect(document.documentElement.dataset.colorScheme).toBe(appearanceMode);
        expect(screen.getByTestId('theme-probe')).toHaveTextContent(`${themeId}:${appearanceMode}`);
        expect(document.getElementById('agenteam-active-theme-stylesheet')).toHaveAttribute(
          'data-theme-id',
          themeId,
        );
      }
    }
  });

  it('broadcasts each durable Theme selection to sibling Webviews', async () => {
    runtimeMocks.isTauri = true;
    const view = render(
      <ThemeRuntimeProvider
        registry={themeRegistry}
        selection={{ themeId: 'court', appearanceMode: 'light' }}
        broadcastSelection
      >
        <Probe />
      </ThemeRuntimeProvider>,
    );

    await waitFor(() => expect(runtimeMocks.emit).toHaveBeenLastCalledWith(
      THEME_SELECTION_CHANGED_EVENT,
      { themeId: 'court', appearanceMode: 'light' },
    ));

    view.rerender(
      <ThemeRuntimeProvider
        registry={themeRegistry}
        selection={{ themeId: 'court', appearanceMode: 'dark' }}
        broadcastSelection
      >
        <Probe />
      </ThemeRuntimeProvider>,
    );

    await waitFor(() => expect(runtimeMocks.emit).toHaveBeenLastCalledWith(
      THEME_SELECTION_CHANGED_EVENT,
      { themeId: 'court', appearanceMode: 'dark' },
    ));
  });

  it('keeps the main native window surface aligned with the resolved Theme paper', async () => {
    runtimeMocks.isTauri = true;
    const view = render(
      <ThemeRuntimeProvider
        registry={registry}
        selection={{ themeId: SYNTHETIC_THEME_ID, appearanceMode: 'light' }}
        syncNativeWindowBackground
      >
        <Probe />
      </ThemeRuntimeProvider>,
    );

    await waitFor(() => expect(runtimeMocks.setBackgroundColor).toHaveBeenLastCalledWith('#fff0ff'));

    view.rerender(
      <ThemeRuntimeProvider
        registry={registry}
        selection={{ themeId: SYNTHETIC_THEME_ID, appearanceMode: 'dark' }}
        syncNativeWindowBackground
      >
        <Probe />
      </ThemeRuntimeProvider>,
    );

    await waitFor(() => expect(runtimeMocks.setBackgroundColor).toHaveBeenLastCalledWith('#120012'));
  });

  it('does not touch native window chrome when the provider does not own the main-window bridge', () => {
    runtimeMocks.isTauri = true;

    render(
      <ThemeRuntimeProvider
        registry={registry}
        selection={{ themeId: SYNTHETIC_THEME_ID, appearanceMode: 'light' }}
      >
        <Probe />
      </ThemeRuntimeProvider>,
    );

    expect(runtimeMocks.setBackgroundColor).not.toHaveBeenCalled();
  });

  it('removes synthetic root state on fallback and snapshots the resolved default ID', () => {
    const view = render(
      <ThemeRuntimeProvider
        registry={registry}
        selection={{ themeId: SYNTHETIC_THEME_ID, appearanceMode: 'dark' }}
      >
        <Probe />
      </ThemeRuntimeProvider>,
    );
    view.rerender(
      <ThemeRuntimeProvider
        registry={registry}
        selection={{ themeId: 'unknown-theme', appearanceMode: 'light' }}
      >
        <Probe />
      </ThemeRuntimeProvider>,
    );

    expect(document.documentElement.dataset.themeId).toBe('agenteam-warm');
    expect(document.documentElement.dataset.colorScheme).toBe('light');
    expect(document.documentElement).not.toHaveClass('dark');
    expect(screen.getByTestId('theme-probe').textContent).not.toContain('synthetic-');
    const activeStylesheet = document.getElementById('agenteam-active-theme-stylesheet');
    expect(activeStylesheet).toHaveAttribute('data-theme-id', 'agenteam-warm');
    expect(activeStylesheet?.textContent).not.toContain(SYNTHETIC_THEME_ID);
    expect(JSON.parse(localStorage.getItem(THEME_BOOTSTRAP_KEY) ?? '{}')).toMatchObject({
      themeId: 'agenteam-warm',
      appearanceMode: 'light',
    });
  });

  it('applies setThemePreviewOverride live without writing config or bootstrap snapshot, and restores durable config when cleared', () => {
    runtimeMocks.config = {
      themeId: 'agenteam-light',
      appearanceMode: 'light',
      themeSelectionExplicit: false,
      uiFontSize: 'standard',
    };
    runtimeMocks.isLoading = false;
    runtimeMocks.updateConfig.mockClear();

    render(
      <ConfiguredThemeRuntime>
        <Probe />
      </ConfiguredThemeRuntime>,
    );

    expect(document.documentElement.dataset.themeId).toBe('agenteam-light');
    expect(document.documentElement.dataset.colorScheme).toBe('light');
    const bootstrapBeforePreview = localStorage.getItem(THEME_BOOTSTRAP_KEY);

    act(() => {
      setThemePreviewOverride({ themeId: 'court', appearanceMode: 'dark' });
    });

    expect(document.documentElement.dataset.themeId).toBe('court');
    expect(document.documentElement.dataset.colorScheme).toBe('dark');
    expect(runtimeMocks.updateConfig).not.toHaveBeenCalled();
    expect(localStorage.getItem(THEME_BOOTSTRAP_KEY)).toBe(bootstrapBeforePreview);

    act(() => {
      setThemePreviewOverride(null);
    });

    expect(document.documentElement.dataset.themeId).toBe('agenteam-light');
    expect(document.documentElement.dataset.colorScheme).toBe('light');
  });
});
