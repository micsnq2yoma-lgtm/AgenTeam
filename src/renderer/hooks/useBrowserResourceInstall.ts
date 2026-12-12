import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

import {
  selectLatestBrowserResourceStatus,
  shouldAutoMaintainBrowserResource,
  type BrowserResourceStatus,
} from '../../shared/browserTools';
import { isTauriEnvironment } from '@/utils/browserMock';
import { listenWithCleanup } from '@/utils/tauriListen';

interface UseBrowserResourceInstallOptions {
  /**
   * Subscribe only on the surface that renders the resource actions. Rust
   * remains the single owner of the status; this hook is a projection of it.
   */
  enabled: boolean;
  onError?: (error: unknown) => void;
}

export interface BrowserResourceInstallState {
  status: BrowserResourceStatus | null;
  /**
   * True from the synchronous click that starts the operation until its
   * terminal status arrives. The UI must show progress immediately — waiting
   * for the first Rust event leaves a multi-minute window that looks frozen.
   */
  installing: boolean;
  install: () => Promise<void>;
}

export function useBrowserResourceInstall({
  enabled,
  onError,
}: UseBrowserResourceInstallOptions): BrowserResourceInstallState {
  const [status, setStatus] = useState<BrowserResourceStatus | null>(null);
  const [installing, setInstalling] = useState(false);
  const operationRef = useRef(false);
  const statusRef = useRef<BrowserResourceStatus | null>(null);
  const onErrorRef = useRef(onError);

  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

  const accept = useCallback((incoming: BrowserResourceStatus) => {
    setStatus(current => selectLatestBrowserResourceStatus(current, incoming));
  }, []);

  // Mirror for the install handler so it chooses install vs maintain from the
  // latest projection without re-creating the callback on every status event.
  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  const refresh = useCallback(async () => {
    try {
      accept(await invoke<BrowserResourceStatus>('cmd_browser_resource_status'));
    } catch (error) {
      console.warn('[browser-resource] Failed to read status:', error);
    }
  }, [accept]);

  useEffect(() => {
    if (!enabled || !isTauriEnvironment()) return;
    const controller = new AbortController();
    void listenWithCleanup<BrowserResourceStatus>(
      'browser-resource-status',
      event => accept(event.payload),
      controller.signal,
    );
    void refresh();
    return () => controller.abort();
  }, [accept, enabled, refresh]);

  const install = useCallback(async () => {
    if (!isTauriEnvironment() || operationRef.current) return;
    operationRef.current = true;
    // Flip the busy projection before awaiting the Rust command so the click
    // has immediate feedback even if the first status event is delayed.
    setInstalling(true);
    try {
      const current = statusRef.current;
      const command = shouldAutoMaintainBrowserResource(current)
        ? 'cmd_browser_resource_maintain'
        : 'cmd_browser_resource_install';
      accept(await invoke<BrowserResourceStatus>(command));
    } catch (error) {
      onErrorRef.current?.(error);
      await refresh();
    } finally {
      operationRef.current = false;
      setInstalling(false);
    }
  }, [accept, refresh]);

  return { status, installing, install };
}
