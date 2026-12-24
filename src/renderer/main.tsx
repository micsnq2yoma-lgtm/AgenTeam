// Must stay first: moves pre-rename localStorage keys before any module reads them.
import './utils/legacyStorageMigration.boot';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';

import AppErrorBoundary from './components/AppErrorBoundary';
import { EgressRestrictionGate } from './components/EgressRestriction';
import { ConfigProvider } from './config/ConfigProvider';
import { ToastProvider } from './components/Toast';
import { ImagePreviewProvider } from './context/ImagePreviewContext';
import { I18nLanguageSync } from './i18n/I18nLanguageSync';
import {
  ConfiguredThemeRuntime,
  primeThemeRuntimeFromBootstrap,
} from './theme';
import { initFrontendLogger, setRendererLogLabel } from './utils/frontendLogger';
import { installRendererPerfObserver } from './utils/rendererPerfObserver';
import { installMacFunctionKeyGuard } from './utils/macFunctionKeyGuard';
import { installTextCorrectionPolicy } from './utils/textCorrectionPolicy';
import { dispatchNativeHistoryCommand, type NativeHistoryCommand } from './utils/nativeHistoryCommands';
import { listenWithCleanup } from './utils/tauriListen';
import { isBrowserDevMode } from './utils/browserMock';

import { attachMainRenderer } from './utils/mainRenderer';
import { parsePopoutWindowParams } from './utils/popoutWindow';
import { isCompanionOverlayRoute } from './components/companion/types';
import { CompanionOverlayApp } from './components/companion/CompanionOverlayApp';
import { describeRendererError as describeBootError, reportRendererBootEvent as reportBootEvent } from './utils/rendererDiagnostics';

import './i18n';
import './index.css';

const root = createRoot(document.getElementById('root')!);

// Least-privilege read-only companion overlay: short-circuit BEFORE any logger,
// diagnostics (`cmd_record_renderer_boot_event`), theme bootstrap, or IPC invoke.
if (isCompanionOverlayRoute(window.location.search)) {
  document.documentElement.dataset.companionOverlay = '1';
  document.documentElement.style.background = 'transparent';
  document.body.style.background = 'transparent';
  root.render(<CompanionOverlayApp />);
} else {
  let tauriWindowLabel: string | undefined;
  try {
    tauriWindowLabel = getCurrentWebviewWindow().label;
  } catch {
    tauriWindowLabel = undefined; // browser dev mode — no Tauri runtime
  }

  // Initialize frontend logger to capture React console logs
  setRendererLogLabel(tauriWindowLabel);
  initFrontendLogger();
  installRendererPerfObserver();
  reportBootEvent('renderer-entry-evaluated');

  // Optional Theme packages are inline-only and validated before activation.
  // Prime the validated bootstrap snapshot before React's first paint. A broken
  // snapshot/package is diagnostic, not permission to strand the window blank.
  try {
    primeThemeRuntimeFromBootstrap();
    reportBootEvent('theme-renderer-bootstrap-complete');
  } catch (error) {
    reportBootEvent('theme-renderer-bootstrap-failed', describeBootError(error));
  }

  // Block macOS WKWebView's NSEvent function-key tofu leak globally —
  // see utils/macFunctionKeyGuard.ts. Must run before React mounts so the
  // document-level capture handler is attached when the first input fires.
  installMacFunctionKeyGuard();
  installTextCorrectionPolicy();

  // Window-lifetime native menu bridge, shared by main and companion editors.
  // Rust sends only to the focused window; each editor still owns its history.
  if (tauriWindowLabel && navigator.platform.toLowerCase().includes('mac')) {
    const historyEvents = new AbortController();
    void listenWithCleanup<NativeHistoryCommand>('window:history-command', event => {
      dispatchNativeHistoryCommand(event.payload);
    }, historyEvents.signal, { target: { kind: 'Webview', label: tauriWindowLabel } });
    const cleanupHistoryEvents = () => {
      historyEvents.abort();
      window.removeEventListener('pagehide', cleanupHistoryEvents);
    };
    window.addEventListener('pagehide', cleanupHistoryEvents, { once: true });
    import.meta.hot?.dispose(cleanupHistoryEvents);
  }

  // Block native "Reload / Inspect Element" context menu in production.
  // Keep native menu for: input fields, text selection, contenteditable, links, images, media.
  if (!import.meta.env.DEV) {
    document.addEventListener('contextmenu', (e) => {
      const el = e.target as HTMLElement;
      const tag = el.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'A' || tag === 'IMG'
        || tag === 'VIDEO' || tag === 'AUDIO' || el.isContentEditable) return;
      if (window.getSelection()?.toString()) return;
      e.preventDefault();
    });
  }

  reportBootEvent('react-root-created');

  const BootCommitMarker = () => {
    React.useEffect(() => {
      reportBootEvent('react-commit');
    }, []);
    return null;
  };

  const renderWindow = (content: React.ReactNode) => {
    const recoveryOnly = (window as Window & { __AGENTEAM_RECOVERY_ONLY__?: boolean }).__AGENTEAM_RECOVERY_ONLY__ === true;
    root.render(
      <AppErrorBoundary>
        <BootCommitMarker />
        {recoveryOnly || !isBrowserDevMode() ? (
          <EgressRestrictionGate recoveryOnly={recoveryOnly}>
            {content}
          </EgressRestrictionGate>
        ) : (
          <div className="h-screen w-screen overflow-hidden">{content}</div>
        )}
      </AppErrorBoundary>
    );
  };

  const popoutParams = parsePopoutWindowParams(window.location.search);

  const PopoutSessionApp = popoutParams
    ? React.lazy(() => import('./components/popout/PopoutSessionApp'))
    : null;

  const App = popoutParams
    ? null
    : React.lazy(async () => {
        const [module, rendererAttachment] = await Promise.all([
          import('./App'), attachMainRenderer(tauriWindowLabel),
        ]);
        return { default: () => <module.default rendererAttachment={rendererAttachment} /> };
      });
  // Note: React.StrictMode removed to prevent double-rendering of SSE effects in development
  // StrictMode causes useEffect to run twice, which duplicates SSE events and thinking blocks
  renderWindow(
    <ConfigProvider>
      <ConfiguredThemeRuntime>
        <I18nLanguageSync />
        <ToastProvider>
          <ImagePreviewProvider>
            <React.Suspense fallback={null}>
              {popoutParams && PopoutSessionApp ? (
                <PopoutSessionApp params={popoutParams} windowLabel={tauriWindowLabel} />
              ) : (
                App && <App />
              )}
            </React.Suspense>
          </ImagePreviewProvider>
        </ToastProvider>
      </ConfiguredThemeRuntime>
    </ConfigProvider>
  );
}
