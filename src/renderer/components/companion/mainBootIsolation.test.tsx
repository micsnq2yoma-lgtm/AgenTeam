import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const bootMocks = vi.hoisted(() => ({
  reportRendererBootEvent: vi.fn(),
  initFrontendLogger: vi.fn(),
  setRendererLogLabel: vi.fn(),
  installRendererPerfObserver: vi.fn(),
  primeThemeRuntimeFromBootstrap: vi.fn(),
  createRootRender: vi.fn(),
}));

vi.mock('react-dom/client', () => ({
  createRoot: () => ({ render: bootMocks.createRootRender }),
}));

vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ label: 'companion-overlay' }),
}));

vi.mock('@/utils/rendererDiagnostics', () => ({
  reportRendererBootEvent: bootMocks.reportRendererBootEvent,
  describeRendererError: (e: unknown) => String(e),
}));

vi.mock('@/utils/frontendLogger', () => ({
  initFrontendLogger: bootMocks.initFrontendLogger,
  setRendererLogLabel: bootMocks.setRendererLogLabel,
}));

vi.mock('@/utils/rendererPerfObserver', () => ({
  installRendererPerfObserver: bootMocks.installRendererPerfObserver,
}));

vi.mock('@/theme', () => ({
  ConfiguredThemeRuntime: ({ children }: { children: unknown }) => children,
  primeThemeRuntimeFromBootstrap: bootMocks.primeThemeRuntimeFromBootstrap,
}));

vi.mock('@/i18n', () => ({}));
vi.mock('@/index.css', () => ({}));
vi.mock('@/utils/legacyStorageMigration.boot', () => ({}));

afterEach(() => {
  vi.clearAllMocks();
  window.history.replaceState({}, '', '/');
  document.documentElement.removeAttribute('data-companion-overlay');
  document.documentElement.style.background = '';
  document.body.style.background = '';
  document.body.innerHTML = '';
});

describe('main.tsx companionOverlay zero-IPC boot isolation (ISS-038 P1-3)', () => {
  it('short-circuits ?companionOverlay=1 synchronously with transparent surface and zero boot IPC', async () => {
    document.body.innerHTML = '<div id="root"></div>';
    window.history.replaceState({}, '', '/index.html?companionOverlay=1');

    vi.resetModules();
    const { CompanionOverlayApp: FreshCompanionOverlayApp } = await import('./CompanionOverlayApp');
    await import('@/main');

    expect(bootMocks.createRootRender).toHaveBeenCalledTimes(1);
    const renderedElement = bootMocks.createRootRender.mock.calls[0]?.[0] as React.ReactElement;
    // P0-2: Must render CompanionOverlayApp directly without React.lazy/Suspense delay.
    expect(renderedElement.type).toBe(FreshCompanionOverlayApp);
    // P0-1: Surface must be explicitly transparent to prevent default body theme backdrop.
    expect(document.documentElement.getAttribute('data-companion-overlay')).toBe('1');
    expect(document.documentElement.style.background).toBe('transparent');
    expect(document.body.style.background).toBe('transparent');
    expect(bootMocks.reportRendererBootEvent).not.toHaveBeenCalled();
    expect(bootMocks.initFrontendLogger).not.toHaveBeenCalled();
    expect(bootMocks.setRendererLogLabel).not.toHaveBeenCalled();
    expect(bootMocks.installRendererPerfObserver).not.toHaveBeenCalled();
    expect(bootMocks.primeThemeRuntimeFromBootstrap).not.toHaveBeenCalled();
  });
});
