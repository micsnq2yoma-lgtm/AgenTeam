import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { BrowserResourceStatus } from '../../shared/browserTools';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauriEnvironment: vi.fn(() => true),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
}));

vi.mock('@/utils/browserMock', () => ({
  isTauriEnvironment: () => mocks.isTauriEnvironment(),
}));

vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: vi.fn(
    async (event: string, handler: (event: { payload: unknown }) => void) => {
      mocks.listeners.set(event, handler);
    },
  ),
}));

import { useBrowserResourceInstall } from './useBrowserResourceInstall';

function status(
  state: BrowserResourceStatus['state'],
  overrides: Partial<BrowserResourceStatus> = {},
): BrowserResourceStatus {
  return {
    platform: 'windows',
    requiredRevision: 'chromium-1200',
    installAuthorized: false,
    state,
    retryable: true,
    automaticRetryCount: 0,
    statusRevision: 1,
    updatedAt: '2026-12-12T00:00:00.000Z',
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function emitResourceStatus(payload: BrowserResourceStatus) {
  const listener = mocks.listeners.get('browser-resource-status');
  if (!listener) throw new Error('browser-resource-status listener not registered');
  act(() => listener({ payload }));
}

beforeEach(() => {
  mocks.invoke.mockReset();
  mocks.isTauriEnvironment.mockReset().mockReturnValue(true);
  mocks.listeners.clear();
});

describe('useBrowserResourceInstall', () => {
  it('starts the operation synchronously on click, then tracks progress events to the terminal state', async () => {
    const neverInstalled = status('never_installed');
    const installResult = deferred<BrowserResourceStatus>();
    mocks.invoke.mockImplementation((command: string) => {
      if (command === 'cmd_browser_resource_status') return Promise.resolve(neverInstalled);
      if (command === 'cmd_browser_resource_install') return installResult.promise;
      throw new Error(`unexpected command ${command}`);
    });

    const { result } = renderHook(() => useBrowserResourceInstall({ enabled: true }));
    await waitFor(() => expect(result.current.status?.state).toBe('never_installed'));
    await waitFor(() => expect(mocks.listeners.has('browser-resource-status')).toBe(true));

    act(() => {
      void result.current.install();
    });
    // The busy projection flips before the Rust command resolves, so the
    // button shows a spinner even if no event has arrived yet.
    expect(result.current.installing).toBe(true);

    emitResourceStatus(
      status('downloading', { statusRevision: 2, progressPercent: 42, totalBytes: 100, downloadedBytes: 42 }),
    );
    expect(result.current.installing).toBe(true);
    expect(result.current.status?.state).toBe('downloading');
    expect(result.current.status?.progressPercent).toBe(42);

    await act(async () => {
      installResult.resolve(
        status('ready', {
          statusRevision: 9,
          installAuthorized: true,
          installedRevision: 'chromium-1200',
          progressPercent: 100,
          retryable: false,
        }),
      );
      await installResult.promise;
    });

    await waitFor(() => expect(result.current.installing).toBe(false));
    expect(result.current.status?.state).toBe('ready');
  });

  it('ignores a second click while the first install is still running', async () => {
    const installResult = deferred<BrowserResourceStatus>();
    mocks.invoke.mockImplementation((command: string) => {
      if (command === 'cmd_browser_resource_status') return Promise.resolve(status('never_installed'));
      if (command === 'cmd_browser_resource_install') return installResult.promise;
      throw new Error(`unexpected command ${command}`);
    });

    const { result } = renderHook(() => useBrowserResourceInstall({ enabled: true }));
    await waitFor(() => expect(result.current.status?.state).toBe('never_installed'));

    act(() => {
      void result.current.install();
      void result.current.install();
      void result.current.install();
    });

    const installCalls = mocks.invoke.mock.calls.filter(
      ([command]) => command === 'cmd_browser_resource_install',
    );
    expect(installCalls).toHaveLength(1);

    await act(async () => {
      installResult.resolve(status('ready', { statusRevision: 4, installAuthorized: true, installedRevision: 'chromium-1200', retryable: false }));
      await installResult.promise;
    });
    await waitFor(() => expect(result.current.installing).toBe(false));
  });

  it('reports failures and re-reads Rust status instead of leaving the busy state latched', async () => {
    const onError = vi.fn();
    mocks.invoke.mockImplementation((command: string) => {
      if (command === 'cmd_browser_resource_status') {
        return Promise.resolve(status('never_installed'));
      }
      if (command === 'cmd_browser_resource_install') {
        return Promise.reject(new Error('BROWSER_RESOURCE_DOWNLOAD_FAILED'));
      }
      throw new Error(`unexpected command ${command}`);
    });

    const { result } = renderHook(() =>
      useBrowserResourceInstall({ enabled: true, onError }),
    );
    await waitFor(() => expect(result.current.status?.state).toBe('never_installed'));

    await act(async () => {
      await result.current.install();
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(result.current.installing).toBe(false);
    const statusReads = mocks.invoke.mock.calls.filter(
      ([command]) => command === 'cmd_browser_resource_status',
    );
    // One initial read on mount, one refresh after the failed install.
    expect(statusReads.length).toBeGreaterThanOrEqual(2);
  });

  it('maintains an authorized install instead of re-installing it', async () => {
    const failedUpdate = status('update_failed', {
      installAuthorized: true,
      installedRevision: 'chromium-old',
      errorCode: 'BROWSER_RESOURCE_UPDATE_FAILED',
    });
    mocks.invoke.mockImplementation((command: string) => {
      if (command === 'cmd_browser_resource_status') return Promise.resolve(failedUpdate);
      if (command === 'cmd_browser_resource_maintain') {
        return Promise.resolve(status('ready', { statusRevision: 5, installAuthorized: true, installedRevision: 'chromium-1200', retryable: false }));
      }
      throw new Error(`unexpected command ${command}`);
    });

    const { result } = renderHook(() => useBrowserResourceInstall({ enabled: true }));
    await waitFor(() => expect(result.current.status?.state).toBe('update_failed'));

    await act(async () => {
      await result.current.install();
    });

    expect(mocks.invoke).toHaveBeenCalledWith('cmd_browser_resource_maintain');
    expect(
      mocks.invoke.mock.calls.some(([command]) => command === 'cmd_browser_resource_install'),
    ).toBe(false);
    expect(result.current.status?.state).toBe('ready');
  });

  it('does nothing outside the enabled Tauri surface', async () => {
    mocks.isTauriEnvironment.mockReturnValue(false);
    const { result } = renderHook(() => useBrowserResourceInstall({ enabled: true }));

    await act(async () => {
      await result.current.install();
    });

    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(result.current.installing).toBe(false);
  });
});
