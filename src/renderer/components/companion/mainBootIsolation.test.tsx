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
  document.body.innerHTML = '';
});

describe('main.tsx companionOverlay zero-IPC boot isolation (ISS-038 P1-3)', () => {
  it('short-circuits ?companionOverlay=1 before reportRendererBootEvent / logger / theme IPC', async () => {
    document.body.innerHTML = '<div id="root"></div>';
    window.history.replaceState({}, '', '/index.html?companionOverlay=1');

    vi.resetModules();
    await import('@/main');

    expect(bootMocks.createRootRender).toHaveBeenCalledTimes(1);
    expect(bootMocks.reportRendererBootEvent).not.toHaveBeenCalled();
    expect(bootMocks.initFrontendLogger).not.toHaveBeenCalled();
    expect(bootMocks.setRendererLogLabel).not.toHaveBeenCalled();
    expect(bootMocks.installRendererPerfObserver).not.toHaveBeenCalled();
    expect(bootMocks.primeThemeRuntimeFromBootstrap).not.toHaveBeenCalled();
  });
});
