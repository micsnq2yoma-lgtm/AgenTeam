import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { THEME_BOOTSTRAP_KEY } from './bootstrap';

const floatingMocks = vi.hoisted(() => ({
  listener: null as null | ((event: { payload: unknown }) => void),
  configListener: null as null | ((event: { payload: unknown }) => void),
  loadAppConfig: vi.fn<() => Promise<{ themeId: string; appearanceMode: 'system' | 'light' | 'dark'; markdownReadingSize?: 'large' | 'standard' }>>(async () => ({
    themeId: 'agenteam-default', appearanceMode: 'dark', markdownReadingSize: 'standard',
  })),
}));

vi.mock('@/config/services/appConfigService', () => ({
  loadAppConfig: floatingMocks.loadAppConfig,
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, handler: NonNullable<typeof floatingMocks.listener>) => {
    if (name === 'app:config-changed') floatingMocks.configListener = handler;
    else floatingMocks.listener = handler;
    return vi.fn();
  }),
}));

import { FloatingThemeRuntime, useResolvedTheme } from './ThemeRuntime';

function Probe() {
  const theme = useResolvedTheme();
  return <output data-testid="floating-theme">{theme.key}</output>;
}

describe('FloatingThemeRuntime', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem(THEME_BOOTSTRAP_KEY, JSON.stringify({
      version: 2,
      themeId: 'agenteam-default',
      appearanceMode: 'light',
      themeSelectionExplicit: true,
    }));
    floatingMocks.listener = null;
    floatingMocks.configListener = null;
    floatingMocks.loadAppConfig.mockClear();
    (window as Window & { __TAURI__?: object }).__TAURI__ = {};
    vi.stubGlobal('matchMedia', vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
  });

  afterEach(() => {
    delete (window as Window & { __TAURI__?: object }).__TAURI__;
    vi.unstubAllGlobals();
  });

  it('uses the bootstrap first frame, hydrates durable config, then accepts live main-window events', async () => {
    render(<FloatingThemeRuntime><Probe /></FloatingThemeRuntime>);

    expect(screen.getByTestId('floating-theme')).toHaveTextContent('agenteam-default:light');
    await waitFor(() => expect(screen.getByTestId('floating-theme')).toHaveTextContent('agenteam-default:dark'));
    expect(document.documentElement.dataset.markdownReadingSize).toBe('standard');
    await waitFor(() => expect(floatingMocks.listener).not.toBeNull());

    act(() => floatingMocks.listener?.({
      payload: { themeId: 'agenteam-default', appearanceMode: 'light' },
    }));
    expect(screen.getByTestId('floating-theme')).toHaveTextContent('agenteam-default:light');
    expect(document.documentElement.dataset.colorScheme).toBe('light');
  });

  it('refreshes reading size from durable config after an existing app config event', async () => {
    render(<FloatingThemeRuntime><Probe /></FloatingThemeRuntime>);
    await waitFor(() => expect(document.documentElement.dataset.markdownReadingSize).toBe('standard'));
    await waitFor(() => expect(floatingMocks.configListener).not.toBeNull());

    floatingMocks.loadAppConfig.mockResolvedValueOnce({
      themeId: 'agenteam-default', appearanceMode: 'dark', markdownReadingSize: 'large',
    });
    act(() => floatingMocks.configListener?.({ payload: undefined }));
    await waitFor(() => expect(document.documentElement.dataset.markdownReadingSize).toBe('large'));
  });

  it('registers live sync before hydration and never lets an older hydration overwrite a newer event', async () => {
    let resolveConfig!: (value: { themeId: string; appearanceMode: 'dark' }) => void;
    floatingMocks.loadAppConfig.mockImplementationOnce(() => new Promise(resolve => {
      resolveConfig = resolve;
    }));

    render(<FloatingThemeRuntime><Probe /></FloatingThemeRuntime>);

    await waitFor(() => expect(floatingMocks.listener).not.toBeNull());
    expect(floatingMocks.loadAppConfig).toHaveBeenCalledTimes(1);
    act(() => floatingMocks.listener?.({
      payload: { themeId: 'agenteam-default', appearanceMode: 'light' },
    }));
    expect(screen.getByTestId('floating-theme')).toHaveTextContent('agenteam-default:light');

    await act(async () => {
      resolveConfig({ themeId: 'agenteam-default', appearanceMode: 'dark' });
      await Promise.resolve();
    });
    expect(screen.getByTestId('floating-theme')).toHaveTextContent('agenteam-default:light');
  });
});
