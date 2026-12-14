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
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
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
  listenWithCleanup: vi.fn(
    async (
      eventName: string,
      handler: (event: { payload: unknown }) => void,
      signal?: AbortSignal,
    ) => {
      tauriMocks.listeners.set(eventName, handler);
      const cleanup = () => {
        if (tauriMocks.listeners.get(eventName) === handler) {
          tauriMocks.listeners.delete(eventName);
        }
      };
      signal?.addEventListener('abort', cleanup, { once: true });
      return cleanup;
    },
  ),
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
    tauriMocks.listeners.clear();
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

  it('materializes coldReadOnly tab owner, attaches SSE, and renders incoming channel messages + live stream on session-sidecar:restarted', async () => {
    const sid = 'im-cold-session-1';
    let tabOwned = false;

    tauriMocks.globalSidecarFetch.mockResolvedValue(
      jsonRes({
        success: true,
        session: {
          id: sid,
          title: '项目负责人',
          runtime: 'antigravity',
          transcriptFormat: 2,
          snapshotRevision: 10,
          hasMoreBefore: false,
          messages: [
            {
              id: 'm-1716',
              role: 'assistant',
              content: '17:16 previous message',
              timestamp: '2026-12-13T09:16:00.000Z',
            },
          ],
        },
      }),
    );

    tauriMocks.sessionSidecarFetch.mockImplementation(async (sessionId, owner, path) => {
      if (!tabOwned) {
        throw new Error(
          `Session Sidecar was not ready for owner Tab("${owner.id}"): session hint ${sessionId} is not owned by Tab("${owner.id}")`,
        );
      }
      if (path.startsWith(`/sessions/${sid}`)) {
        return jsonRes({
          success: true,
          session: {
            id: sid,
            title: '项目负责人',
            runtime: 'antigravity',
            transcriptFormat: 2,
            snapshotRevision: 12,
            liveSessionState: 'running',
            liveStreamingMessage: {
              id: 'asst-1921',
              role: 'assistant',
              content: '正在通过团队Copy分享...',
              timestamp: '2026-12-13T11:21:28.000Z',
            },
            hasMoreBefore: false,
            messages: [
              {
                id: 'm-1716',
                role: 'assistant',
                content: '17:16 previous message',
                timestamp: '2026-12-13T09:16:00.000Z',
              },
              {
                id: 'user-1921',
                role: 'user',
                content: '用团队Copy帮我把当前团队分享到组织',
                timestamp: '2026-12-13T11:21:27.783Z',
              },
            ],
          },
        });
      }
      return jsonRes({ success: true });
    });

    function ChannelSyncProbe() {
      const { historyMessages, isConnected, sessionRestoreError } = useTabCoreState();
      const streamingMessage = useTabStreamingMessage();
      return (
        <div>
          <span data-testid="connected">{String(isConnected)}</span>
          <span data-testid="restore-error">{sessionRestoreError ?? ''}</span>
          <span data-testid="msg-ids">{historyMessages.map((m) => m.id).join(',')}</span>
          <span data-testid="stream-text">
            {typeof streamingMessage?.content === 'string' ? streamingMessage.content : ''}
          </span>
        </div>
      );
    }

    const rerenderTabRef: { current: (coldReadOnly: boolean) => void } = {
      current: () => {},
    };
    const onEnsureSessionSidecar = vi.fn(async () => {
      tabOwned = true;
      rerenderTabRef.current(false);
      return true;
    });

    const view = render(
      <TabProvider
        tabId="tab-im-cold"
        agentDir="/tmp/workspace"
        sessionId={sid}
        sidecarConfigDisposition="pending"
        coldReadOnly={true}
        isActive={true}
        onEnsureSessionSidecar={onEnsureSessionSidecar}
        claimSessionOpeningTransition={() => () => {}}
      >
        <ChannelSyncProbe />
      </TabProvider>,
    );

    rerenderTabRef.current = (nextColdReadOnly: boolean) => {
      view.rerender(
        <TabProvider
          tabId="tab-im-cold"
          agentDir="/tmp/workspace"
          sessionId={sid}
          sidecarConfigDisposition="adopt"
          coldReadOnly={nextColdReadOnly}
          isActive={true}
          onEnsureSessionSidecar={onEnsureSessionSidecar}
          claimSessionOpeningTransition={() => () => {}}
        >
          <ChannelSyncProbe />
        </TabProvider>,
      );
    };

    await waitFor(() => {
      expect(screen.getByTestId('msg-ids').textContent).toBe('m-1716');
    });
    expect(onEnsureSessionSidecar).not.toHaveBeenCalled();
    expect(sseHarness.connection.connect).not.toHaveBeenCalled();

    // Backend IM channel spawns Sidecar (BackgroundCompletion owner only) and emits session-sidecar:restarted.
    const restartedListener = tauriMocks.listeners.get('session-sidecar:restarted');
    expect(restartedListener).toBeDefined();
    await act(async () => {
      restartedListener!({ payload: { sessionId: sid, port: 31422 } });
    });

    await waitFor(() => {
      expect(onEnsureSessionSidecar).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('connected').textContent).toBe('true');
      expect(screen.getByTestId('restore-error').textContent).toBe('');
      expect(screen.getByTestId('msg-ids').textContent).toBe('m-1716,user-1921');
      expect(screen.getByTestId('stream-text').textContent).toBe('正在通过团队Copy分享...');
    });

    // Subsequent V2 SSE transcript-operation pushes live channel message & assistant reply without needing manual reload.
    act(() => {
      sseHarness.state.eventHandler?.(
        'chat:transcript-operation',
        {
          sessionId: sid,
          operation: {
            kind: 'message-create',
            message: {
              id: 'user-1946-wechat',
              role: 'user',
              content: '用团队Copy帮我把当前团队分享到组织（含专题记忆）',
              turnId: 'turn-1946',
              transcriptState: 'complete',
              timestamp: '2026-12-13T11:46:00.000Z',
              metadata: { source: 'im', channel: 'openclaw-weixin' },
            },
          },
        },
        { sessionId: sid, liveRevision: 13, connectionGeneration: 1 },
      );
    });
    await waitFor(() => {
      expect(screen.getByTestId('msg-ids').textContent).toBe('m-1716,user-1921,user-1946-wechat');
    });
  });

  it('recovers when initial background attach fails transiently (e.g. egress lock) and tab later becomes active while sidecar is live', async () => {
    const sid = 'im-transient-fail-session';
    let tabOwned = false;
    let shouldFailEnsure = true;

    tauriMocks.globalSidecarFetch.mockResolvedValue(
      jsonRes({
        success: true,
        session: {
          id: sid,
          title: '项目负责人',
          runtime: 'antigravity',
          transcriptFormat: 2,
          snapshotRevision: 5,
          hasMoreBefore: false,
          messages: [
            { id: 'm-old', role: 'assistant', content: 'Old', timestamp: '2026-12-13T09:00:00.000Z' },
          ],
        },
      }),
    );

    tauriMocks.sessionSidecarFetch.mockImplementation(async (sessionId, owner, path) => {
      if (!tabOwned) {
        throw new Error(
          `Session Sidecar was not ready for owner Tab("${owner.id}"): session hint ${sessionId} is not owned by Tab("${owner.id}")`,
        );
      }
      if (path.startsWith(`/sessions/${sid}`)) {
        return jsonRes({
          success: true,
          session: {
            id: sid,
            title: '项目负责人',
            runtime: 'antigravity',
            transcriptFormat: 2,
            snapshotRevision: 7,
            liveSessionState: 'idle',
            hasMoreBefore: false,
            messages: [
              { id: 'm-old', role: 'assistant', content: 'Old', timestamp: '2026-12-13T09:00:00.000Z' },
              { id: 'm-im-new', role: 'user', content: 'WeChat message', timestamp: '2026-12-13T11:21:27.000Z' },
            ],
          },
        });
      }
      return jsonRes({ success: true });
    });

    function Probe() {
      const { historyMessages, sessionRestoreError } = useTabCoreState();
      return (
        <div>
          <span data-testid="msg-ids">{historyMessages.map((m) => m.id).join(',')}</span>
          <span data-testid="restore-error">{sessionRestoreError ?? ''}</span>
        </div>
      );
    }

    const rerenderTabRef: {
      current: (opts: { coldReadOnly: boolean; isActive: boolean }) => void;
    } = {
      current: () => {},
    };
    const onEnsureSessionSidecar = vi.fn(async () => {
      if (shouldFailEnsure) {
        return false;
      }
      tabOwned = true;
      rerenderTabRef.current({ coldReadOnly: false, isActive: true });
      return true;
    });

    const view = render(
      <TabProvider
        tabId="tab-im-retry"
        agentDir="/tmp/workspace"
        sessionId={sid}
        sidecarConfigDisposition="pending"
        coldReadOnly={true}
        isActive={false}
        onEnsureSessionSidecar={onEnsureSessionSidecar}
        claimSessionOpeningTransition={() => () => {}}
      >
        <Probe />
      </TabProvider>,
    );

    rerenderTabRef.current = ({ coldReadOnly, isActive }) => {
      view.rerender(
        <TabProvider
          tabId="tab-im-retry"
          agentDir="/tmp/workspace"
          sessionId={sid}
          sidecarConfigDisposition={coldReadOnly ? 'pending' : 'adopt'}
          coldReadOnly={coldReadOnly}
          isActive={isActive}
          onEnsureSessionSidecar={onEnsureSessionSidecar}
          claimSessionOpeningTransition={() => () => {}}
        >
          <Probe />
        </TabProvider>,
      );
    };

    await waitFor(() => {
      expect(screen.getByTestId('msg-ids').textContent).toBe('m-old');
    });

    // 1. Background IM starts sidecar, but ensure fails transiently (e.g., egress_restriction_locked).
    const restartedListener = tauriMocks.listeners.get('session-sidecar:restarted')!;
    await act(async () => {
      restartedListener({ payload: { sessionId: sid, port: 31422 } });
    });
    await waitFor(() => {
      expect(onEnsureSessionSidecar).toHaveBeenCalledTimes(1);
    });
    // Existing cold preview stays intact without entering fatal restore-error shell.
    expect(screen.getByTestId('msg-ids').textContent).toBe('m-old');
    expect(screen.getByTestId('restore-error').textContent).toBe('');

    // 2. Egress clears and user switches focus to this tab; backend sidecar is live -> auto-attaches and recovers!
    shouldFailEnsure = false;
    tauriMocks.hasSessionSidecar.mockResolvedValue(true);
    await act(async () => {
      rerenderTabRef.current({ coldReadOnly: true, isActive: true });
    });

    await waitFor(() => {
      expect(onEnsureSessionSidecar).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('msg-ids').textContent).toBe('m-old,m-im-new');
      expect(screen.getByTestId('restore-error').textContent).toBe('');
    });
  });

  it('keeps pure coldReadOnly browsing zero-sidecar when switching tab active without a backend sidecar (PR #213 guard)', async () => {
    const sid = 'pure-cold-session';
    tauriMocks.hasSessionSidecar.mockResolvedValue(false);
    tauriMocks.globalSidecarFetch.mockResolvedValue(
      jsonRes({
        success: true,
        session: {
          id: sid,
          title: 'Cold Only',
          runtime: 'builtin',
          transcriptFormat: 2,
          snapshotRevision: 2,
          hasMoreBefore: false,
          messages: [{ id: 'm-1', role: 'user', content: 'Hi', timestamp: '2026-12-13T08:00:00.000Z' }],
        },
      }),
    );

    const onEnsureSessionSidecar = vi.fn(async () => true);
    function Probe() {
      const { historyMessages } = useTabCoreState();
      return <span data-testid="msg-ids">{historyMessages.map((m) => m.id).join(',')}</span>;
    }

    const view = render(
      <TabProvider
        tabId="tab-pure-cold"
        agentDir="/tmp/workspace"
        sessionId={sid}
        sidecarConfigDisposition="pending"
        coldReadOnly={true}
        isActive={false}
        onEnsureSessionSidecar={onEnsureSessionSidecar}
        claimSessionOpeningTransition={() => () => {}}
      >
        <Probe />
      </TabProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('msg-ids').textContent).toBe('m-1');
    });

    await act(async () => {
      view.rerender(
        <TabProvider
          tabId="tab-pure-cold"
          agentDir="/tmp/workspace"
          sessionId={sid}
          sidecarConfigDisposition="pending"
          coldReadOnly={true}
          isActive={true}
          onEnsureSessionSidecar={onEnsureSessionSidecar}
          claimSessionOpeningTransition={() => () => {}}
        >
          <Probe />
        </TabProvider>,
      );
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(onEnsureSessionSidecar).not.toHaveBeenCalled();
    expect(sseHarness.connection.connect).not.toHaveBeenCalled();
    expect(tauriMocks.sessionSidecarFetch).not.toHaveBeenCalled();
  });

  it('re-acquires Tab owner and reconnects SSE when a non-coldReadOnly tab loses Rust ownership before session-sidecar:restarted', async () => {
    const sid = 'detached-live-session';
    let tabOwned = true;
    let sessionMessages = [
      { id: 'm-1', role: 'user', content: 'Initial', timestamp: '2026-12-13T09:00:00.000Z' },
    ];

    tauriMocks.hasSessionSidecar.mockResolvedValue(true);
    tauriMocks.sessionSidecarFetch.mockImplementation(async (sessionId, owner, path) => {
      if (!tabOwned) {
        throw new Error(
          `Session Sidecar was not ready for owner Tab("${owner.id}"): session hint ${sessionId} is not owned by Tab("${owner.id}")`,
        );
      }
      if (path.startsWith(`/sessions/${sid}`)) {
        return jsonRes({
          success: true,
          session: {
            id: sid,
            title: 'Live Detached',
            runtime: 'antigravity',
            transcriptFormat: 2,
            snapshotRevision: sessionMessages.length,
            liveSessionState: 'idle',
            hasMoreBefore: false,
            messages: sessionMessages,
          },
        });
      }
      return jsonRes({ success: true });
    });

    const onEnsureSessionSidecar = vi.fn(async () => {
      tabOwned = true;
      return true;
    });

    function Probe() {
      const { historyMessages, isConnected, sessionRestoreError } = useTabCoreState();
      return (
        <div>
          <span data-testid="connected">{String(isConnected)}</span>
          <span data-testid="restore-error">{sessionRestoreError ?? ''}</span>
          <span data-testid="msg-ids">{historyMessages.map((m) => m.id).join(',')}</span>
        </div>
      );
    }

    render(
      <TabProvider
        tabId="tab-detached-live"
        agentDir="/tmp/workspace"
        sessionId={sid}
        sidecarConfigDisposition="adopt"
        coldReadOnly={false}
        isActive={true}
        onEnsureSessionSidecar={onEnsureSessionSidecar}
        claimSessionOpeningTransition={() => () => {}}
      >
        <Probe />
      </TabProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('msg-ids').textContent).toBe('m-1');
    });

    // Simulate Sidecar stopped / ownership lost and SSE disconnected, then IM starts fresh Sidecar.
    tabOwned = false;
    sseHarness.state.connected = false;
    sessionMessages = [
      { id: 'm-1', role: 'user', content: 'Initial', timestamp: '2026-12-13T09:00:00.000Z' },
      { id: 'm-2-im', role: 'user', content: 'From Feishu/WeChat', timestamp: '2026-12-13T11:46:00.000Z' },
    ];

    const restartedListener = tauriMocks.listeners.get('session-sidecar:restarted')!;
    await act(async () => {
      restartedListener({ payload: { sessionId: sid, port: 31499 } });
    });

    await waitFor(() => {
      expect(onEnsureSessionSidecar).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('msg-ids').textContent).toBe('m-1,m-2-im');
      expect(screen.getByTestId('restore-error').textContent).toBe('');
      expect(screen.getByTestId('connected').textContent).toBe('true');
    });
  });

  it('displays queued IM channel messages while busy and renders promoted V2 channel turns without losing messages', async () => {
    const sid = 'sess-live-v2-im-queue';

    tauriMocks.hasSessionSidecar.mockResolvedValue(true);
    tauriMocks.sessionSidecarFetch.mockImplementation(async (_sessionId, _owner, path) => {
      if (path.startsWith(`/sessions/${sid}`)) {
        return jsonRes({
          success: true,
          session: {
            id: sid,
            title: 'Live V2 IM Queue',
            runtime: 'antigravity',
            transcriptFormat: 2,
            snapshotRevision: 314,
            liveSessionState: 'running',
            hasMoreBefore: false,
            messages: [
              { id: 'm-1', role: 'user', content: 'Earlier turn', timestamp: '2026-12-13T19:49:55.000Z' },
            ],
            liveStreamingMessage: {
              id: 'assistant-prev',
              role: 'assistant',
              content: [{ id: 'blk-prev', type: 'text', text: 'Working on previous turn...' }],
              timestamp: '2026-12-13T19:50:00.000Z',
              transcriptState: 'streaming',
            },
          },
        });
      }
      return jsonRes({ success: true });
    });

    function Probe() {
      const { historyMessages, queuedMessages, isLoading } = useTabCoreState();
      const streaming = useTabStreamingMessage();
      const streamingText = Array.isArray(streaming?.content)
        ? streaming.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
        : (typeof streaming?.content === 'string' ? streaming.content : '');
      return (
        <div>
          <span data-testid="loading">{String(isLoading)}</span>
          <span data-testid="queue-texts">{queuedMessages.map((q) => q.text).join('|')}</span>
          <span data-testid="msg-ids">{historyMessages.map((m) => m.id).join(',')}</span>
          <span data-testid="msg-texts">
            {historyMessages
              .map((m) => `${m.id}:${typeof m.content === 'string' ? m.content : ''}`)
              .join('||')}
          </span>
          <span data-testid="streaming-text">{streamingText}</span>
        </div>
      );
    }

    render(
      <TabProvider
        tabId="tab-live-v2-im"
        agentDir="/tmp/workspace"
        sessionId={sid}
        sidecarConfigDisposition="adopt"
        coldReadOnly={false}
        isActive={true}
        claimSessionOpeningTransition={() => () => {}}
      >
        <Probe />
      </TabProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('msg-ids').textContent).toBe('m-1');
    });

    // 1) While previous turn is running, an incoming IM channel message enters Node's
    // turn queue and broadcasts `queue:added` (no longer stuck in Rust BusySessionQueue).
    await act(async () => {
      sseHarness.state.eventHandler?.(
        'queue:added',
        {
          queueId: 'xq-im-1',
          messageText: '查看日志检查并修复问题',
          isInFlight: false,
          deliveryMode: 'turn',
          canCancel: true,
          canForceExecute: true,
        },
        { connectionGeneration: 1 },
      );
    });

    await waitFor(() => {
      expect(screen.getByTestId('queue-texts').textContent).toBe('查看日志检查并修复问题');
    });

    // 2) Previous turn finishes, and the queued IM turn promotes via V2 transcript operations
    // + queue:started + streaming assistant operations.
    await act(async () => {
      sseHarness.state.eventHandler?.(
        'chat:message-complete',
        { assistant_message_id: 'assistant-prev' },
        { connectionGeneration: 1, sessionId: sid, liveRevision: 315 },
      );
      sseHarness.state.eventHandler?.(
        'chat:transcript-operation',
        {
          sessionId: sid,
          operation: {
            kind: 'message-create',
            message: {
              id: 'user-im-2',
              role: 'user',
              content: '',
              timestamp: '2026-12-13T19:53:01.000Z',
              transcriptState: 'complete',
            },
          },
        },
        { connectionGeneration: 1, sessionId: sid, liveRevision: 316 },
      );
      sseHarness.state.eventHandler?.(
        'chat:transcript-operation',
        {
          sessionId: sid,
          operation: {
            kind: 'text-append',
            messageId: 'user-im-2',
            field: 'text',
            offset: 0,
            text: '查看日志检查并修复问题',
          },
        },
        { connectionGeneration: 1, sessionId: sid, liveRevision: 317 },
      );
      sseHarness.state.eventHandler?.(
        'queue:started',
        {
          queueId: 'xq-im-1',
          sessionId: sid,
          userMessage: {
            id: 'user-im-2',
            role: 'user',
            content: '查看日志检查并修复问题',
            timestamp: '2026-12-13T19:53:01.000Z',
          },
        },
        { connectionGeneration: 1, sessionId: sid, liveRevision: 318 },
      );
      sseHarness.state.eventHandler?.(
        'chat:transcript-operation',
        {
          sessionId: sid,
          operation: {
            kind: 'message-create',
            message: {
              id: 'assistant-im-2',
              role: 'assistant',
              content: [],
              timestamp: '2026-12-13T19:53:05.000Z',
              transcriptState: 'streaming',
            },
          },
        },
        { connectionGeneration: 1, sessionId: sid, liveRevision: 319 },
      );
      sseHarness.state.eventHandler?.(
        'chat:transcript-operation',
        {
          sessionId: sid,
          operation: {
            kind: 'block-upsert',
            messageId: 'assistant-im-2',
            block: { id: 'blk-im-2', type: 'text', text: '', isComplete: false },
          },
        },
        { connectionGeneration: 1, sessionId: sid, liveRevision: 320 },
      );
      sseHarness.state.eventHandler?.(
        'chat:transcript-operation',
        {
          sessionId: sid,
          operation: {
            kind: 'text-append',
            messageId: 'assistant-im-2',
            blockId: 'blk-im-2',
            field: 'text',
            offset: 0,
            text: '收到，已排查完毕',
          },
        },
        { connectionGeneration: 1, sessionId: sid, liveRevision: 321 },
      );
      sseHarness.state.eventHandler?.(
        'chat:transcript-operation',
        {
          sessionId: sid,
          operation: {
            kind: 'block-update',
            messageId: 'assistant-im-2',
            blockId: 'blk-im-2',
            target: 'block',
            details: { isComplete: true },
          },
        },
        { connectionGeneration: 1, sessionId: sid, liveRevision: 322 },
      );
    });

    await waitFor(() => {
      expect(screen.getByTestId('queue-texts').textContent).toBe('');
      expect(screen.getByTestId('msg-ids').textContent).toContain('user-im-2');
      expect(screen.getByTestId('msg-texts').textContent).toContain('user-im-2:查看日志检查并修复问题');
      expect(screen.getByTestId('streaming-text').textContent).toBe('收到，已排查完毕');
    });
  });

  it('converges restoring to failed when ownership-error silent attach fails, then self-heals on window focus', async () => {
    const sid = 'sess-ownership-attach-fail';
    let locked = true;
    let tabOwned = false;
    const sessionMessages = [
      { id: 'm-1', role: 'user', content: 'Initial', timestamp: '2026-12-14T05:00:00.000Z' },
      { id: 'm-2-im', role: 'user', content: 'WeChat message', timestamp: '2026-12-14T05:05:00.000Z' },
    ];

    tauriMocks.hasSessionSidecar.mockResolvedValue(true);
    tauriMocks.sessionSidecarFetch.mockImplementation(async (sessionId, owner, path) => {
      if (!tabOwned) {
        throw new Error(
          `Session Sidecar was not ready for owner Tab("${owner.id}"): session hint ${sessionId} is not owned by Tab("${owner.id}")`,
        );
      }
      if (path.startsWith(`/sessions/${sid}`)) {
        return jsonRes({
          success: true,
          session: {
            id: sid,
            title: 'Ownership Fail Recovery',
            runtime: 'antigravity',
            transcriptFormat: 2,
            snapshotRevision: sessionMessages.length,
            liveSessionState: 'idle',
            hasMoreBefore: false,
            messages: sessionMessages,
          },
        });
      }
      return jsonRes({ success: true, queued: false });
    });

    const onEnsureSessionSidecar = vi.fn(async () => {
      if (locked) {
        throw new Error('egress_restriction_locked');
      }
      tabOwned = true;
      return true;
    });

    const sendResultRef: { current: boolean | null } = { current: null };
    function Probe() {
      const { historyMessages, isSessionLoading, sessionRestoreError, sendMessage } =
        useTabCoreState();
      return (
        <div>
          <span data-testid="session-loading">{String(isSessionLoading)}</span>
          <span data-testid="restore-error">{sessionRestoreError ?? ''}</span>
          <span data-testid="msg-ids">{historyMessages.map((m) => m.id).join(',')}</span>
          <button
            type="button"
            data-testid="send-btn"
            onClick={() => {
              void sendMessage('follow up after self-heal').then((ok) => {
                sendResultRef.current = ok;
              });
            }}
          >
            send
          </button>
        </div>
      );
    }

    render(
      <TabProvider
        tabId="tab-ownership-fail"
        agentDir="/tmp/workspace"
        sessionId={sid}
        sidecarConfigDisposition="adopt"
        coldReadOnly={false}
        isActive={true}
        onEnsureSessionSidecar={onEnsureSessionSidecar}
        claimSessionOpeningTransition={() => () => {}}
      >
        <Probe />
      </TabProvider>,
    );

    // Ownership error triggers silent attach; when silent attach rejects, the
    // restore lifecycle must converge to `failed` (surfacing sessionRestoreError)
    // instead of hanging permanently in `restoring` with an empty error string.
    await waitFor(() => {
      expect(onEnsureSessionSidecar).toHaveBeenCalledTimes(1);
      expect(onEnsureSessionSidecar).toHaveBeenCalledWith({ silentError: true });
      expect(screen.getByTestId('restore-error').textContent).toBe('egress_restriction_locked');
    });

    // Unlock and focus window -> non-cold Tab must automatically retry attach
    // (re-acquiring Tab owner) and restore live messages, clearing isSessionLoading & unblocking sendMessage.
    locked = false;
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });

    await waitFor(() => {
      expect(onEnsureSessionSidecar).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('restore-error').textContent).toBe('');
      expect(screen.getByTestId('session-loading').textContent).toBe('false');
      expect(screen.getByTestId('msg-ids').textContent).toBe('m-1,m-2-im');
    });

    await act(async () => {
      screen.getByTestId('send-btn').click();
    });
    await waitFor(() => {
      expect(sendResultRef.current).toBe(true);
    });
  });

  it('self-heals a ready non-cold Tab on window focus after silent attach failed on session-sidecar:restarted', async () => {
    const sid = 'sess-ready-restarted-fail';
    let ensureBlocked = false;
    let sessionMessages = [
      { id: 'm-1', role: 'user', content: 'Initial', timestamp: '2026-12-14T05:10:00.000Z' },
    ];

    tauriMocks.hasSessionSidecar.mockResolvedValue(true);
    tauriMocks.sessionSidecarFetch.mockImplementation(async (_sessionId, _owner, path) => {
      if (path.startsWith(`/sessions/${sid}`)) {
        return jsonRes({
          success: true,
          session: {
            id: sid,
            title: 'Ready Restart Recovery',
            runtime: 'antigravity',
            transcriptFormat: 2,
            snapshotRevision: sessionMessages.length,
            liveSessionState: 'idle',
            hasMoreBefore: false,
            messages: sessionMessages,
          },
        });
      }
      return jsonRes({ success: true });
    });

    const onEnsureSessionSidecar = vi.fn(async () => {
      if (ensureBlocked) return false;
      return true;
    });

    function Probe() {
      const { historyMessages, isSessionLoading, sessionRestoreError } = useTabCoreState();
      return (
        <div>
          <span data-testid="session-loading">{String(isSessionLoading)}</span>
          <span data-testid="restore-error">{sessionRestoreError ?? ''}</span>
          <span data-testid="msg-ids">{historyMessages.map((m) => m.id).join(',')}</span>
        </div>
      );
    }

    render(
      <TabProvider
        tabId="tab-ready-restart-fail"
        agentDir="/tmp/workspace"
        sessionId={sid}
        sidecarConfigDisposition="adopt"
        coldReadOnly={false}
        isActive={true}
        onEnsureSessionSidecar={onEnsureSessionSidecar}
        claimSessionOpeningTransition={() => () => {}}
      >
        <Probe />
      </TabProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('msg-ids').textContent).toBe('m-1');
      expect(screen.getByTestId('session-loading').textContent).toBe('false');
    });

    // Sidecar restarts while Tab is already in `phase === 'ready'`, SSE is down,
    // and silent ensure initially returns false (records pending retry without clobbering UI).
    ensureBlocked = true;
    sseHarness.state.connected = false;
    sessionMessages = [
      { id: 'm-1', role: 'user', content: 'Initial', timestamp: '2026-12-14T05:10:00.000Z' },
      { id: 'm-2-im', role: 'user', content: 'Channel message after restart', timestamp: '2026-12-14T05:12:00.000Z' },
    ];
    const restartedListener = tauriMocks.listeners.get('session-sidecar:restarted')!;
    await act(async () => {
      restartedListener({ payload: { sessionId: sid, port: 31501 } });
    });

    await waitFor(() => {
      expect(onEnsureSessionSidecar).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId('restore-error').textContent).toBe('');
    expect(screen.getByTestId('msg-ids').textContent).toBe('m-1');

    // Unlock and dispatch window focus -> pending retry must self-heal even while phase === 'ready'.
    ensureBlocked = false;
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });

    await waitFor(() => {
      expect(onEnsureSessionSidecar).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('msg-ids').textContent).toBe('m-1,m-2-im');
      expect(screen.getByTestId('restore-error').textContent).toBe('');
    });
  });

  it('self-heals a coldReadOnly Tab on window focus after silent attach failed when backend has an active sidecar', async () => {
    const sid = 'sess-cold-restarted-fail';
    let ensureBlocked = true;

    tauriMocks.hasSessionSidecar.mockResolvedValue(false);
    tauriMocks.globalSidecarFetch.mockResolvedValue(
      jsonRes({
        success: true,
        session: {
          id: sid,
          title: 'Cold Restart Recovery',
          runtime: 'antigravity',
          transcriptFormat: 2,
          snapshotRevision: 1,
          hasMoreBefore: false,
          messages: [
            { id: 'm-1', role: 'user', content: 'Old cold msg', timestamp: '2026-12-14T05:00:00.000Z' },
          ],
        },
      }),
    );
    tauriMocks.sessionSidecarFetch.mockImplementation(async (_sessionId, _owner, path) => {
      if (path.startsWith(`/sessions/${sid}`)) {
        return jsonRes({
          success: true,
          session: {
            id: sid,
            title: 'Cold Restart Recovery',
            runtime: 'antigravity',
            transcriptFormat: 2,
            snapshotRevision: 2,
            liveSessionState: 'idle',
            hasMoreBefore: false,
            messages: [
              { id: 'm-1', role: 'user', content: 'Old cold msg', timestamp: '2026-12-14T05:00:00.000Z' },
              { id: 'm-2-im', role: 'user', content: 'Live IM message', timestamp: '2026-12-14T05:20:00.000Z' },
            ],
          },
        });
      }
      return jsonRes({ success: true });
    });

    const onEnsureSessionSidecar = vi.fn(async () => {
      if (ensureBlocked) {
        throw new Error('egress_restriction_locked');
      }
      return true;
    });

    function Probe() {
      const { historyMessages, sessionRestoreError } = useTabCoreState();
      return (
        <div>
          <span data-testid="restore-error">{sessionRestoreError ?? ''}</span>
          <span data-testid="msg-ids">{historyMessages.map((m) => m.id).join(',')}</span>
        </div>
      );
    }

    render(
      <TabProvider
        tabId="tab-cold-restart-fail"
        agentDir="/tmp/workspace"
        sessionId={sid}
        sidecarConfigDisposition="adopt"
        coldReadOnly={true}
        isActive={true}
        onEnsureSessionSidecar={onEnsureSessionSidecar}
        claimSessionOpeningTransition={() => () => {}}
      >
        <Probe />
      </TabProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('msg-ids').textContent).toBe('m-1');
    });

    // Background IM starts Sidecar, emits session-sidecar:restarted, but silent attach fails.
    tauriMocks.hasSessionSidecar.mockResolvedValue(true);
    const restartedListener = tauriMocks.listeners.get('session-sidecar:restarted')!;
    await act(async () => {
      restartedListener({ payload: { sessionId: sid, port: 31502 } });
    });

    await waitFor(() => {
      expect(onEnsureSessionSidecar).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId('restore-error').textContent).toBe('');

    // Unlock and focus window -> probeSessionHasActiveSidecar returns true and cold Tab attaches.
    ensureBlocked = false;
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });

    await waitFor(() => {
      expect(onEnsureSessionSidecar).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('msg-ids').textContent).toBe('m-1,m-2-im');
      expect(screen.getByTestId('restore-error').textContent).toBe('');
    });
  });
});
