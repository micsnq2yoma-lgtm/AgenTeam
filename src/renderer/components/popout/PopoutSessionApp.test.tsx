import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  ensureSessionSidecarMock,
  releaseSessionSidecarMock,
  getSessionDetailsMock,
  updateSessionMock,
  listEmployeesMock,
  useConfigMock,
} = vi.hoisted(() => ({
  ensureSessionSidecarMock: vi.fn(),
  releaseSessionSidecarMock: vi.fn(),
  getSessionDetailsMock: vi.fn(),
  updateSessionMock: vi.fn(),
  listEmployeesMock: vi.fn(),
  useConfigMock: vi.fn<() => { config?: { agents?: Array<{ id: string; name: string }> }; projects: Array<{ id: string; name: string; displayName?: string; path: string; agentId?: string }> }>(() => ({
    config: { agents: [] },
    projects: [],
  })),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({
    setTitle: vi.fn().mockResolvedValue(undefined),
    setAlwaysOnTop: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  }),
}));

vi.mock('@/api/tauriClient', () => ({
  ensureSessionSidecar: ensureSessionSidecarMock,
  releaseSessionSidecar: releaseSessionSidecarMock,
}));

vi.mock('@/api/sessionClient', () => ({
  getSessionDetails: getSessionDetailsMock,
  updateSession: updateSessionMock,
}));

vi.mock('@/config/services/employeeService', () => ({
  listEmployees: listEmployeesMock,
}));

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => useConfigMock(),
}));

vi.mock('@/utils/browserMock', () => ({
  isTauriEnvironment: () => false,
}));

vi.mock('@/components/popout/PopoutTitleBar', () => ({
  default: ({ teamName, sessionTitle }: { teamName: string; sessionTitle: string }) => (
    <div data-testid="popout-titlebar">
      {teamName} / {sessionTitle}
    </div>
  ),
}));

vi.mock('@/context/TabProvider', () => ({
  default: ({
    tabId,
    agentDir,
    sessionId,
    sidecarConfigDisposition,
    onSessionIdChange,
    children,
  }: {
    tabId: string;
    agentDir: string;
    sessionId?: string | null;
    sidecarConfigDisposition?: string;
    onSessionIdChange?: (nextId: string) => Promise<boolean>;
    children: ReactNode;
  }) => (
    <div
      data-testid="tab-provider"
      data-tab-id={tabId}
      data-agent-dir={agentDir}
      data-session-id={sessionId ?? ''}
      data-disposition={sidecarConfigDisposition ?? ''}
    >
      <button
        type="button"
        data-testid="switch-session"
        onClick={() => {
          void onSessionIdChange?.('sess-2');
        }}
      >
        switch
      </button>
      {children}
    </div>
  ),
}));

vi.mock('@/pages/Chat', () => ({
  default: ({ sessionTitle }: { sessionTitle?: string }) => (
    <div data-testid="chat-view">{sessionTitle}</div>
  ),
}));

import PopoutSessionApp from './PopoutSessionApp';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('PopoutSessionApp', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    releaseSessionSidecarMock.mockResolvedValue(undefined);
    listEmployeesMock.mockResolvedValue([]);
    updateSessionMock.mockResolvedValue(null);
    useConfigMock.mockReturnValue({ config: { agents: [] }, projects: [] });
  });

  it('calls ensureSessionSidecar before mounting TabProvider when URL includes agentDir', async () => {
    const sidecarDeferred = createDeferred<{ port: number }>();
    ensureSessionSidecarMock.mockReturnValueOnce(sidecarDeferred.promise);
    getSessionDetailsMock.mockResolvedValue({
      id: 'sess-1',
      agentDir: '/workspace/demo',
      title: 'Demo Session',
    });

    render(
      <PopoutSessionApp
        params={{ sessionId: 'sess-1', agentDir: '/workspace/demo' }}
        windowLabel="chat-popout-sess-1"
      />,
    );

    expect(ensureSessionSidecarMock).toHaveBeenCalledTimes(1);
    expect(ensureSessionSidecarMock).toHaveBeenCalledWith(
      'sess-1',
      '/workspace/demo',
      'tab',
      'chat-popout-sess-1',
    );
    expect(screen.queryByTestId('tab-provider')).toBeNull();
    expect(screen.getByText('shell.boot.loading')).toBeTruthy();

    await act(async () => {
      sidecarDeferred.resolve({ port: 31415 });
      await sidecarDeferred.promise;
    });

    const provider = await screen.findByTestId('tab-provider');
    expect(provider.getAttribute('data-tab-id')).toBe('chat-popout-sess-1');
    expect(provider.getAttribute('data-agent-dir')).toBe('/workspace/demo');
    expect(provider.getAttribute('data-session-id')).toBe('sess-1');
    expect(provider.getAttribute('data-disposition')).toBe('adopt');
    expect(await screen.findByTestId('chat-view')).toBeTruthy();
  });

  it('resolves agentDir via getSessionDetails when URL omits agentDir, then attaches sidecar', async () => {
    const detailsDeferred = createDeferred<{
      id: string;
      agentDir: string;
      title: string;
    }>();
    getSessionDetailsMock.mockReturnValueOnce(detailsDeferred.promise);
    ensureSessionSidecarMock.mockResolvedValueOnce({ port: 32000 });

    render(
      <PopoutSessionApp
        params={{ sessionId: 'sess-meta-only' }}
        windowLabel="chat-popout-sess-meta-only"
      />,
    );

    expect(ensureSessionSidecarMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('tab-provider')).toBeNull();

    await act(async () => {
      detailsDeferred.resolve({
        id: 'sess-meta-only',
        agentDir: '/workspace/from-meta',
        title: 'Meta Title',
      });
      await detailsDeferred.promise;
    });

    await waitFor(() => {
      expect(ensureSessionSidecarMock).toHaveBeenCalledWith(
        'sess-meta-only',
        '/workspace/from-meta',
        'tab',
        'chat-popout-sess-meta-only',
      );
    });

    const provider = await screen.findByTestId('tab-provider');
    expect(provider.getAttribute('data-agent-dir')).toBe('/workspace/from-meta');
    expect(await screen.findByTestId('chat-view')).toBeTruthy();
  });

  it('surfaces ensureSessionSidecar failure in ChatBootOverlay and recovers on retry', async () => {
    getSessionDetailsMock.mockResolvedValue({
      id: 'sess-retry',
      agentDir: '/workspace/retry',
      title: 'Retry Session',
    });
    ensureSessionSidecarMock
      .mockRejectedValueOnce(new Error('sidecar boot failed'))
      .mockResolvedValueOnce({ port: 33000 });

    render(
      <PopoutSessionApp
        params={{ sessionId: 'sess-retry', agentDir: '/workspace/retry' }}
        windowLabel="chat-popout-sess-retry"
      />,
    );

    expect(await screen.findByText('shell.boot.restoreFailed')).toBeTruthy();
    expect(screen.getByText('sidecar boot failed')).toBeTruthy();
    expect(screen.queryByTestId('tab-provider')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'shell.boot.retry' }));

    await waitFor(() => {
      expect(ensureSessionSidecarMock).toHaveBeenCalledTimes(2);
    });
    expect(await screen.findByTestId('tab-provider')).toBeTruthy();
    expect(await screen.findByTestId('chat-view')).toBeTruthy();
  });

  it('releases previous session owner when sessionId changes and on unmount', async () => {
    getSessionDetailsMock.mockImplementation(async (id: string) => ({
      id,
      agentDir: '/workspace/demo',
      title: `Session ${id}`,
    }));
    ensureSessionSidecarMock.mockResolvedValue({ port: 34000 });

    const { unmount } = render(
      <PopoutSessionApp
        params={{ sessionId: 'sess-1', agentDir: '/workspace/demo' }}
        windowLabel="chat-popout-sess-1"
      />,
    );

    await screen.findByTestId('tab-provider');

    fireEvent.click(screen.getByTestId('switch-session'));

    await waitFor(() => {
      expect(releaseSessionSidecarMock).toHaveBeenCalledWith(
        'sess-1',
        'tab',
        'chat-popout-sess-1',
      );
      expect(ensureSessionSidecarMock).toHaveBeenCalledWith(
        'sess-2',
        '/workspace/demo',
        'tab',
        'chat-popout-sess-1',
      );
    });

    const provider = await screen.findByTestId('tab-provider');
    expect(provider.getAttribute('data-session-id')).toBe('sess-2');

    unmount();

    await waitFor(() => {
      expect(releaseSessionSidecarMock).toHaveBeenCalledWith(
        'sess-2',
        'tab',
        'chat-popout-sess-1',
      );
    });
  });

  it('displays renamed team displayName instead of folder basename and updates live on rename', async () => {
    const projectPath = 'C:\\Users\\jielu\\.agenteam\\projects\\Yintu';
    useConfigMock.mockReturnValue({
      config: { agents: [{ id: 'agent-eent', name: 'EENT' }] },
      projects: [
        {
          id: 'proj-yintu',
          name: 'Yintu',
          displayName: 'EENT',
          path: projectPath,
          agentId: 'agent-eent',
        },
      ],
    });
    getSessionDetailsMock.mockResolvedValue({
      id: 'sess-eent',
      agentDir: projectPath,
      title: '团队负责人',
    });
    ensureSessionSidecarMock.mockResolvedValue({ port: 34001 });

    const { rerender } = render(
      <PopoutSessionApp
        params={{ sessionId: 'sess-eent', projectId: 'proj-yintu', agentDir: projectPath }}
        windowLabel="chat-popout-sess-eent"
      />,
    );

    const titlebar = await screen.findByTestId('popout-titlebar');
    expect(titlebar.textContent).toBe('EENT / 团队负责人');
    expect(titlebar.textContent).not.toContain('Yintu');

    // Live rename updates popout titlebar without reopening the window.
    useConfigMock.mockReturnValue({
      config: { agents: [{ id: 'agent-eent', name: 'EENT 麻醉科' }] },
      projects: [
        {
          id: 'proj-yintu',
          name: 'Yintu',
          displayName: 'EENT 麻醉科',
          path: projectPath,
          agentId: 'agent-eent',
        },
      ],
    });
    rerender(
      <PopoutSessionApp
        params={{ sessionId: 'sess-eent', projectId: 'proj-yintu', agentDir: projectPath }}
        windowLabel="chat-popout-sess-eent"
      />,
    );

    expect(screen.getByTestId('popout-titlebar').textContent).toBe('EENT 麻醉科 / 团队负责人');
  });
});
