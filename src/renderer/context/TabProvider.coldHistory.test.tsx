// @vitest-environment jsdom

import { act, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SseEventMetadata } from '@/api/SseConnection';
import { useChatStartupOverlay } from '@/hooks/useChatStartupOverlay';
import { useProjectCapabilities } from '@/hooks/useProjectCapabilities';
import {
  useTabCoreState,
  useTabStreamingMessage,
} from './TabContext';
import TabProvider from './TabProvider';

type EventHandler = (
  eventName: string,
  data: unknown,
  metadata: SseEventMetadata,
) => void;
type StatusHandler = (
  status: 'connected' | 'disconnected' | 'reconnecting' | 'failed',
) => void;

const sseHarness = vi.hoisted(() => {
  const state = {
    connected: false,
    generation: 1,
    eventHandler: null as EventHandler | null,
    statusHandler: null as StatusHandler | null,
  };
  const connection = {
    setEventHandler: vi.fn((handler: EventHandler) => {
      state.eventHandler = handler;
    }),
    setStatusHandler: vi.fn((handler: StatusHandler) => {
      state.statusHandler = handler;
    }),
    connect: vi.fn(async () => {
      state.connected = true;
      state.statusHandler?.('connected');
    }),
    disconnect: vi.fn(async () => {
      state.connected = false;
    }),
    isActive: vi.fn(() => state.connected),
    getConnectionGeneration: vi.fn(() => state.generation),
  };
  return { state, connection };
});

const tauriMocks = vi.hoisted(() => ({
  isTauri: true,
  hasSessionSidecar: vi.fn<(sessionId: string) => Promise<boolean>>(async () => false),
  globalSidecarFetch: vi.fn<(path: string, options?: RequestInit) => Promise<Response>>(),
  sessionSidecarFetch: vi.fn<(
    sessionId: string,
    owner: { type: 'tab' | 'companion'; id: string },
    path: string,
    options?: RequestInit,
  ) => Promise<Response>>(),
}));

vi.mock('@/api/sessionHandoverClient', () => ({
  newDesktopSession: vi.fn(),
}));

vi.mock('@/api/SseConnection', () => ({
  createSseConnection: () => sseHarness.connection,
}));

vi.mock('@/config/useConfigData', () => ({
  useConfigData: () => ({ config: {}, projects: [] }),
}));

vi.mock('@/analytics', () => ({
  track: vi.fn(),
  consumePendingSessionBirth: vi.fn((_tabId: string, fallback: unknown) => fallback),
  peekPendingSessionBirth: vi.fn((_tabId: string, fallback: unknown) => fallback),
  setPendingSessionBirth: vi.fn(),
  hashAgentNameSync: () => null,
  birthContextForSurface: vi.fn((surface: string) => ({
    surface,
    entryIntent: 'unknown',
    hasInitialMessage: false,
  })),
}));

vi.mock('@/utils/frontendLogger', () => ({
  appendFrontendLog: vi.fn(),
  subscribeFrontendLogs: () => () => undefined,
  setCurrentTabId: vi.fn(),
  setFocusedTabId: vi.fn(),
}));

vi.mock('@/api/tauriClient', () => ({
  releaseTabSession: vi.fn(async () => false),
  getTabServerUrl: vi.fn(async () => 'http://127.0.0.1:1234'),
  getSessionPort: vi.fn(async () => 1234),
  resetTabServerUrlCache: vi.fn(),
  setActiveCorrelation: vi.fn(),
  isTauri: () => tauriMocks.isTauri,
  hasSessionSidecar: tauriMocks.hasSessionSidecar,
  globalSidecarFetch: tauriMocks.globalSidecarFetch,
  sessionSidecarFetch: tauriMocks.sessionSidecarFetch,
}));

vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: vi.fn(async () => () => {}),
}));

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('TabProvider ISS-016 P1-1 (A1) & P1-2 integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sseHarness.state.connected = false;
    sseHarness.state.generation = 1;
    sseHarness.state.eventHandler = null;
    sseHarness.state.statusHandler = null;
    tauriMocks.isTauri = true;
    tauriMocks.hasSessionSidecar.mockResolvedValue(false);
    tauriMocks.globalSidecarFetch.mockReset();
    tauriMocks.sessionSidecarFetch.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('loads cold persisted history via Global Sidecar with 0 Session Sidecar calls and materializes lazily on first send', async () => {
    tauriMocks.globalSidecarFetch.mockImplementation(async (path: string) => {
      if (path.includes('before=m2')) {
        return jsonRes({
          success: true,
          session: {
            id: 'cold-session-1',
            title: 'Cold History',
            runtime: 'builtin',
            transcriptFormat: 2,
            snapshotRevision: 5,
            hasMoreBefore: false,
            messages: [
              { id: 'm1', role: 'user', content: 'Older question', timestamp: '2026-12-12T00:00:00.000Z' },
            ],
          },
        });
      }
      return jsonRes({
        success: true,
        session: {
          id: 'cold-session-1',
          title: 'Cold History',
          runtime: 'builtin',
          transcriptFormat: 2,
          snapshotRevision: 5,
          hasMoreBefore: true,
          messages: [
            { id: 'm2', role: 'user', content: 'Recent question', timestamp: '2026-12-12T00:01:00.000Z' },
            { id: 'm3', role: 'assistant', content: 'Recent answer', timestamp: '2026-12-12T00:01:05.000Z' },
          ],
        },
      });
    });

    tauriMocks.sessionSidecarFetch.mockImplementation(async (_sid, _owner, path) => {
      if (path === '/chat/send') {
        return jsonRes({ success: true });
      }
      return jsonRes({ success: true, session: { id: 'cold-session-1', messages: [] } });
    });

    const onEnsureSessionSidecar = vi.fn(async () => true);
    const actionBox: {
      current: {
        loadOlderMessages: () => Promise<void>;
        sendMessage: (text: string) => Promise<boolean>;
      } | null;
    } = { current: null };

    function Probe({
      onActions,
    }: {
      onActions: (actions: {
        loadOlderMessages: () => Promise<void>;
        sendMessage: (text: string) => Promise<boolean>;
      }) => void;
    }) {
      const { loadOlderMessages, sendMessage, isSessionLoading, historyMessages, hasMoreBefore } = useTabCoreState();
      useEffect(() => {
        onActions({
          loadOlderMessages,
          sendMessage: (text: string) => sendMessage(text),
        });
      }, [loadOlderMessages, sendMessage, onActions]);
      return (
        <div>
          <span data-testid="loading">{String(isSessionLoading)}</span>
          <span data-testid="ids">{historyMessages.map((m) => m.id).join(',')}</span>
          <span data-testid="has-more">{String(hasMoreBefore)}</span>
        </div>
      );
    }

    render(
      <TabProvider
        tabId="tab-cold-1"
        agentDir="/tmp/workspace"
        sessionId="cold-session-1"
        sidecarConfigDisposition="pending"
        coldReadOnly={true}
        isActive={true}
        onEnsureSessionSidecar={onEnsureSessionSidecar}
        claimSessionOpeningTransition={() => () => {}}
      >
        <Probe onActions={(actions) => { actionBox.current = actions; }} />
      </TabProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading').textContent).toBe('false');
      expect(screen.getByTestId('ids').textContent).toBe('m2,m3');
    });

    // Cold read-only fast path: 0 Session Sidecar HTTP fetches, 0 SSE connects, 0 ensure calls
    expect(tauriMocks.globalSidecarFetch).toHaveBeenCalledTimes(1);
    expect(tauriMocks.sessionSidecarFetch).toHaveBeenCalledTimes(0);
    expect(sseHarness.connection.connect).toHaveBeenCalledTimes(0);
    expect(onEnsureSessionSidecar).toHaveBeenCalledTimes(0);

    // Paging older history in cold read-only mode also uses Global Sidecar
    await act(async () => {
      await actionBox.current!.loadOlderMessages();
    });

    await waitFor(() => {
      expect(screen.getByTestId('ids').textContent).toBe('m1,m2,m3');
      expect(screen.getByTestId('has-more').textContent).toBe('false');
    });
    expect(tauriMocks.globalSidecarFetch).toHaveBeenCalledTimes(2);
    expect(tauriMocks.sessionSidecarFetch).toHaveBeenCalledTimes(0);

    // First user send lazily triggers Session Sidecar materialization and then posts /chat/send
    await act(async () => {
      await actionBox.current!.sendMessage('Wake up session');
    });

    expect(onEnsureSessionSidecar).toHaveBeenCalledTimes(1);
    expect(tauriMocks.sessionSidecarFetch).toHaveBeenCalledWith(
      'cold-session-1',
      { type: 'tab', id: 'tab-cold-1' },
      '/chat/send',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('never bypasses an active Session Sidecar (keeps Session Sidecar overlay + SSE path)', async () => {
    tauriMocks.hasSessionSidecar.mockResolvedValue(true);
    tauriMocks.sessionSidecarFetch.mockImplementation(async () =>
      jsonRes({
        success: true,
        session: {
          id: 'active-session-1',
          title: 'Active Session',
          runtime: 'builtin',
          transcriptFormat: 2,
          snapshotRevision: 9,
          liveSessionState: 'running',
          liveStreamingMessage: {
            id: 'live-asst-1',
            role: 'assistant',
            content: 'In-flight overlay text',
            timestamp: '2026-12-12T00:02:00.000Z',
          },
          hasMoreBefore: false,
          messages: [
            { id: 'u1', role: 'user', content: 'Working?', timestamp: '2026-12-12T00:01:55.000Z' },
          ],
        },
      }),
    );

    function Probe() {
      const core = useTabCoreState();
      const live = useTabStreamingMessage();
      return (
        <div>
          <span data-testid="loading">{String(core.isSessionLoading)}</span>
          <span data-testid="ids">{core.historyMessages.map((m) => m.id).join(',')}</span>
          <span data-testid="live-text">{typeof live?.content === 'string' ? live.content : ''}</span>
        </div>
      );
    }

    render(
      <TabProvider
        tabId="tab-active-1"
        agentDir="/tmp/workspace"
        sessionId="active-session-1"
        sidecarConfigDisposition="adopt"
        isActive={true}
        claimSessionOpeningTransition={() => () => {}}
      >
        <Probe />
      </TabProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading').textContent).toBe('false');
      expect(screen.getByTestId('ids').textContent).toBe('u1');
      expect(screen.getByTestId('live-text').textContent).toBe('In-flight overlay text');
    });

    // Hard red line: Global Sidecar was NEVER called for an active Session
    expect(tauriMocks.globalSidecarFetch).toHaveBeenCalledTimes(0);
    expect(tauriMocks.sessionSidecarFetch).toHaveBeenCalled();
    expect(sseHarness.connection.connect).toHaveBeenCalledTimes(1);
  });

  it('throttles hidden Tab streaming updates and flushes losslessly when switching back active', async () => {
    tauriMocks.hasSessionSidecar.mockResolvedValue(true);
    tauriMocks.sessionSidecarFetch.mockImplementation(async () =>
      jsonRes({
        success: true,
        session: {
          id: 'stream-session-1',
          title: 'Stream Session',
          runtime: 'builtin',
          transcriptFormat: 2,
          snapshotRevision: 1,
          liveSessionState: 'idle',
          hasMoreBefore: false,
          messages: [],
        },
      }),
    );

    const counters = { coreRenders: 0, leafRenders: 0 };

    function CoreProbe({ onRender }: { onRender: () => void }) {
      onRender();
      const core = useTabCoreState();
      return <span data-testid="stream-id">{core.streamingMessageId ?? 'none'}</span>;
    }

    function LeafProbe({ onRender }: { onRender: () => void }) {
      onRender();
      const live = useTabStreamingMessage();
      return <span data-testid="leaf-content">{typeof live?.content === 'string' ? live.content : ''}</span>;
    }

    const view = render(
      <TabProvider
        tabId="tab-hidden-stream"
        agentDir="/tmp/workspace"
        sessionId="stream-session-1"
        sidecarConfigDisposition="adopt"
        isActive={false}
        claimSessionOpeningTransition={() => () => {}}
      >
        <CoreProbe onRender={() => { counters.coreRenders += 1; }} />
        <LeafProbe onRender={() => { counters.leafRenders += 1; }} />
      </TabProvider>,
    );

    await waitFor(() => {
      expect(sseHarness.state.eventHandler).not.toBeNull();
    });

    // Wait for initial restore to settle
    await waitFor(() => {
      expect(tauriMocks.sessionSidecarFetch).toHaveBeenCalled();
    });

    // Start streaming while hidden via chat:init snapshot, then push live deltas
    act(() => {
      sseHarness.state.eventHandler?.(
        'chat:init',
        {
          sessionId: 'stream-session-1',
          sessionState: 'running',
          liveStreamingMessage: {
            id: 'asst-hidden-1',
            role: 'assistant',
            content: 'First ',
            timestamp: '2026-12-12T00:03:00.000Z',
          },
        },
        { connectionGeneration: 1, sessionId: 'stream-session-1', liveRevision: 2 },
      );
    });

    await waitFor(() => {
      expect(screen.getByTestId('stream-id').textContent).toBe('asst-hidden-1');
    });

    const coreCountAfterStart = counters.coreRenders;
    const leafCountAfterStart = counters.leafRenders;

    // Push multiple live snapshot updates while hidden — CoreProbe must NOT re-render, and LeafProbe is throttled
    act(() => {
      sseHarness.state.eventHandler?.(
        'chat:init',
        {
          sessionId: 'stream-session-1',
          sessionState: 'running',
          liveStreamingMessage: {
            id: 'asst-hidden-1',
            role: 'assistant',
            content: 'First Second ',
            timestamp: '2026-12-12T00:03:00.000Z',
          },
        },
        { connectionGeneration: 1, sessionId: 'stream-session-1', liveRevision: 3 },
      );
      sseHarness.state.eventHandler?.(
        'chat:init',
        {
          sessionId: 'stream-session-1',
          sessionState: 'running',
          liveStreamingMessage: {
            id: 'asst-hidden-1',
            role: 'assistant',
            content: 'First Second Third',
            timestamp: '2026-12-12T00:03:00.000Z',
          },
        },
        { connectionGeneration: 1, sessionId: 'stream-session-1', liveRevision: 4 },
      );
    });

    // Core consumer stays at 0 extra commits during streaming deltas, and hidden leaf is throttled
    expect(counters.coreRenders).toBe(coreCountAfterStart);
    expect(counters.leafRenders).toBe(leafCountAfterStart);
    expect(screen.getByTestId('leaf-content').textContent).toBe('First ');

    // Switch Tab back to visible — latest streaming text must flush immediately without loss
    view.rerender(
      <TabProvider
        tabId="tab-hidden-stream"
        agentDir="/tmp/workspace"
        sessionId="stream-session-1"
        sidecarConfigDisposition="adopt"
        isActive={true}
        claimSessionOpeningTransition={() => () => {}}
      >
        <CoreProbe onRender={() => { counters.coreRenders += 1; }} />
        <LeafProbe onRender={() => { counters.leafRenders += 1; }} />
      </TabProvider>,
    );

    await waitFor(() => {
      expect(counters.leafRenders).toBeGreaterThanOrEqual(leafCountAfterStart);
      expect(screen.getByTestId('stream-id').textContent).toBe('asst-hidden-1');
      expect(screen.getByTestId('leaf-content').textContent).toBe('First Second Third');
    });
  });

  it('hides startup overlay immediately on cold history preview and defers skills/agents apiGet until Session Sidecar connects', async () => {
    tauriMocks.globalSidecarFetch.mockResolvedValue(
      jsonRes({
        success: true,
        session: {
          id: 'cold-overlay-1',
          title: 'Cold Overlay Session',
          runtime: 'builtin',
          transcriptFormat: 2,
          snapshotRevision: 3,
          hasMoreBefore: false,
          messages: [
            { id: 'm1', role: 'user', content: 'Hello', timestamp: '2026-12-12T00:00:00.000Z' },
          ],
        },
      }),
    );

    tauriMocks.sessionSidecarFetch.mockImplementation(async (_sid, _owner, path: string) => {
      if (path === '/api/project-capabilities') {
        return jsonRes({
          success: true,
          skills: [{ name: 'demo-skill', description: 'demo', scope: 'project', folderName: 'demo-skill', enabled: true }],
          commands: [],
        });
      }
      if (path === '/api/agents/enabled') {
        return jsonRes({ success: true, agents: { reviewer: { description: 'Review', prompt: '...' } } });
      }
      return jsonRes({ success: true });
    });

    const onEnsureSessionSidecar = vi.fn(async () => true);

    function ColdChatOverlayProbe() {
      const {
        isConnected,
        isSessionLoading,
        isColdReadOnlyPreview = false,
        apiGet,
      } = useTabCoreState();
      const { showStartupOverlay } = useChatStartupOverlay({
        hasInitialMessage: false,
        isConnected,
        isColdHistoryReady: isColdReadOnlyPreview,
        isSessionLoading,
        agentError: null,
        hasPendingInteraction: false,
      });
      const { enabledSkills, loadSkillsAndCommands } = useProjectCapabilities(apiGet);

      useEffect(() => {
        if (!isConnected) return;
        void apiGet('/api/agents/enabled');
        void loadSkillsAndCommands();
      }, [isConnected, apiGet, loadSkillsAndCommands]);

      return (
        <div>
          <div data-testid="overlay-visible">{String(showStartupOverlay || isSessionLoading)}</div>
          <div data-testid="cold-preview">{String(isColdReadOnlyPreview)}</div>
          <div data-testid="skills-count">{enabledSkills.length}</div>
        </div>
      );
    }

    const view = render(
      <TabProvider
        tabId="tab-cold-overlay"
        agentDir="/tmp/workspace"
        sessionId="cold-overlay-1"
        sidecarConfigDisposition="push"
        coldReadOnly={true}
        onEnsureSessionSidecar={onEnsureSessionSidecar}
        claimSessionOpeningTransition={() => () => {}}
      >
        <ColdChatOverlayProbe />
      </TabProvider>,
    );

    // 1. Cold history preview arrives via Global Sidecar: overlay hides immediately with 0 Session Sidecar calls
    await waitFor(() => {
      expect(screen.getByTestId('cold-preview').textContent).toBe('true');
      expect(screen.getByTestId('overlay-visible').textContent).toBe('false');
    });
    expect(tauriMocks.sessionSidecarFetch).not.toHaveBeenCalled();
    expect(onEnsureSessionSidecar).not.toHaveBeenCalled();

    // 2. Simulate lazy Session Sidecar materialization (coldReadOnly flips false -> SSE connects)
    view.rerender(
      <TabProvider
        tabId="tab-cold-overlay"
        agentDir="/tmp/workspace"
        sessionId="cold-overlay-1"
        sidecarConfigDisposition="push"
        coldReadOnly={false}
        onEnsureSessionSidecar={onEnsureSessionSidecar}
        claimSessionOpeningTransition={() => () => {}}
      >
        <ColdChatOverlayProbe />
      </TabProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('skills-count').textContent).toBe('1');
    });
    const calledPaths = tauriMocks.sessionSidecarFetch.mock.calls.map((call) => call[2]);
    expect(calledPaths).toContain('/api/project-capabilities');
    expect(calledPaths).toContain('/api/agents/enabled');
  });
});
