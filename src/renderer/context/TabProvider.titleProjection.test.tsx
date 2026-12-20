import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SseEventMetadata } from '@/api/SseConnection';
import { useTabState } from './TabContext';
import TabProvider, { handleApiResponse } from './TabProvider';
import { getConversationRejectionMessage } from '@/utils/rewindFileOutcome';

type EventHandler = (
  eventName: string,
  data: unknown,
  metadata: SseEventMetadata,
) => void;
type StatusHandler = (status: 'connected' | 'disconnected' | 'reconnecting' | 'failed') => void;

const sseHarness = vi.hoisted(() => {
  const state = {
    connected: false,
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
    getConnectionGeneration: vi.fn(() => 1),
  };
  return { state, connection };
});

const tauriHarness = vi.hoisted(() => ({
  proxyFetch: vi.fn(),
  newDesktopSession: vi.fn(),
}));

vi.mock('@/api/sessionHandoverClient', () => ({ newDesktopSession: tauriHarness.newDesktopSession }));

vi.mock('@/api/SseConnection', () => ({
  createSseConnection: () => sseHarness.connection,
}));

vi.mock('@/config/useConfigData', () => ({
  useConfigData: () => ({ config: {  }, projects: [] }),
}));

vi.mock('@/config/services/agentConfigService', () => ({
  getAgentByWorkspacePath: () => undefined,
  getProjectAgent: () => undefined,
}));

vi.mock('@/config/services/appConfigService', () => ({
  notifyConfigChanged: vi.fn(),
}));

vi.mock('@/analytics', () => ({
  track: vi.fn(),
  consumePendingSessionBirth: vi.fn(),
  peekPendingSessionBirth: vi.fn(() => ({ surface: 'launcher_input' })),
  setPendingSessionBirth: vi.fn(),
  hashAgentNameSync: () => null,
  birthContextForSurface: vi.fn(() => ({ surface: 'launcher_input' })),
}));

vi.mock('@/utils/frontendLogger', () => ({
  subscribeFrontendLogs: () => () => undefined,
  setCurrentTabId: vi.fn(),
  setFocusedTabId: vi.fn(),
}));

vi.mock('@/api/tauriClient', () => ({
  releaseTabSession: vi.fn(async () => false),
  getTabServerUrl: vi.fn(async () => 'http://127.0.0.1:1234'),
  sessionSidecarFetch: vi.fn(async (
    _sessionId: string,
    _owner: { type: 'tab'; id: string },
    path: string,
    init?: RequestInit,
  ) => tauriHarness.proxyFetch(path, init)),
  isTauri: () => false,
  getSessionActivation: vi.fn(async () => null),
  getSessionPort: vi.fn(async () => null),
  ensureSessionSidecar: vi.fn(async () => undefined),
  resetTabServerUrlCache: vi.fn(),
  setActiveCorrelation: vi.fn(),
  setFocusedCorrelationTabId: vi.fn(),
}));

function HistoryProbe() {
  const { messages } = useTabState();
  return <output data-testid="history-ids">{messages.map(message => message.id).join(',')}</output>;
}

function ResetControl() {
  const { resetSession } = useTabState();
  return <button type="button" onClick={() => void resetSession()}>reset</button>;
}

function TitleHarness({ initialTitle = 'New Chat' }: { initialTitle?: string }) {
  const [title, setTitle] = useState(initialTitle);
  return (
    <>
      <output data-testid="session-title">{title}</output>
      <button type="button" onClick={() => setTitle('人工命名')}>manual rename</button>
      <TabProvider
        tabId="tab-title"
        agentDir="/tmp/atmer"
        sessionId="pending-title"
        sessionTitle={title}
        onTitleChange={setTitle}
        claimSessionOpeningTransition={() => () => undefined}
      >
        <ResetControl />
        <HistoryProbe />
      </TabProvider>
    </>
  );
}

function emit(eventName: string, data: unknown): void {
  const handler = sseHarness.state.eventHandler;
  if (!handler) throw new Error('SSE event handler is not installed');
  act(() => {
    handler(eventName, data, { connectionGeneration: 1 });
  });
}

describe('TabProvider session title projection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sseHarness.state.connected = false;
    sseHarness.state.eventHandler = null;
    sseHarness.state.statusHandler = null;
    tauriHarness.proxyFetch.mockRejectedValue(new Error('Unexpected proxyFetch call'));
  });

  it('shows the first accepted query before optional AI titling and still accepts the later AI title', async () => {
    const onTitleChange = vi.fn();
    render(
      <TabProvider
        tabId="tab-title"
        agentDir="/tmp/atmer"
        sessionId="pending-title"
        sessionTitle="New Chat"
        onTitleChange={onTitleChange}
        claimSessionOpeningTransition={() => () => undefined}
      >
        <div />
      </TabProvider>,
    );

    await waitFor(() => expect(sseHarness.state.eventHandler).not.toBeNull());

    emit('chat:message-replay', {
      replayKind: 'live-user-echo',
      sessionId: 'pending-title',
      message: {
        id: 'first-user-message',
        role: 'user',
        content: '你还记得我之前跟你一起做过一个知乎 tech club 的分享么？',
        timestamp: '2026-08-02T12:44:19.000Z',
      },
    });

    expect(onTitleChange).toHaveBeenCalledWith(
      '你还记得我之前跟你一起做过一个知乎 tech club 的分享么？',
    );

    emit('chat:session-title-changed', {
      sessionId: 'pending-title',
      title: '知乎 Tech Club 分享复盘',
      titleSource: 'auto',
    });

    expect(onTitleChange).toHaveBeenLastCalledWith('知乎 Tech Club 分享复盘');
  });

  it('rolls back a retracted provisional title but preserves a newer manual title', async () => {
    render(<TitleHarness />);
    await waitFor(() => expect(sseHarness.state.eventHandler).not.toBeNull());

    emit('chat:message-replay', {
      replayKind: 'live-user-echo',
      sessionId: 'pending-title',
      message: {
        id: 'retracted-first-query',
        role: 'user',
        content: '这条消息会被运行时拒绝',
        timestamp: '2026-08-02T12:44:19.000Z',
      },
    });
    expect(screen.getByTestId('session-title').textContent).toBe('这条消息会被运行时拒绝');

    emit('chat:messages-retracted', {
      messageIds: ['retracted-first-query'],
      retractedStreamingTail: false,
    });
    expect(screen.getByTestId('session-title').textContent).toBe('New Chat');

    emit('chat:message-replay', {
      replayKind: 'live-user-echo',
      sessionId: 'pending-title',
      message: {
        id: 'retracted-after-rename',
        role: 'user',
        content: '第二条也会被拒绝',
        timestamp: '2026-08-02T12:45:19.000Z',
      },
    });
    expect(screen.getByTestId('session-title').textContent).toBe('第二条也会被拒绝');
    fireEvent.click(screen.getByRole('button', { name: 'manual rename' }));
    expect(screen.getByTestId('session-title').textContent).toBe('人工命名');

    emit('chat:messages-retracted', {
      messageIds: ['retracted-after-rename'],
      retractedStreamingTail: false,
    });
    expect(screen.getByTestId('session-title').textContent).toBe('人工命名');
  });

  it('lets wrapper-only user events yield title eligibility to the first real query', async () => {
    const onTitleChange = vi.fn();
    render(
      <TabProvider
        tabId="tab-title"
        agentDir="/tmp/atmer"
        sessionId="pending-title"
        sessionTitle="New Chat"
        onTitleChange={onTitleChange}
        claimSessionOpeningTransition={() => () => undefined}
      >
        <div />
      </TabProvider>,
    );
    await waitFor(() => expect(sseHarness.state.eventHandler).not.toBeNull());

    emit('chat:message-replay', {
      replayKind: 'live-user-echo',
      sessionId: 'pending-title',
      message: {
        id: 'wrapper-only',
        role: 'user',
        content: '<system-reminder>\n<CRON_TASK>\n</CRON_TASK>\n</system-reminder>',
        timestamp: '2026-08-02T12:44:19.000Z',
      },
    });
    expect(onTitleChange).not.toHaveBeenCalled();

    emit('chat:message-replay', {
      replayKind: 'live-user-echo',
      sessionId: 'pending-title',
      message: {
        id: 'first-real-query',
        role: 'user',
        content: '真正的首条问题',
        timestamp: '2026-08-02T12:45:19.000Z',
      },
    });
    expect(onTitleChange).toHaveBeenCalledOnce();
    expect(onTitleChange).toHaveBeenCalledWith('真正的首条问题');
  });

  it('projects queue admission but rejects a different-session event', async () => {
    tauriHarness.proxyFetch.mockImplementation(async (path: string) => {
      if (path.startsWith('/sessions/session-title?')) {
        return new Response(JSON.stringify({
          success: true,
          session: {
            id: 'session-title',
            agentDir: '/tmp/atmer',
            title: 'New Chat',
            createdAt: '2026-08-02T12:44:00.000Z',
            lastActiveAt: '2026-08-02T12:44:00.000Z',
            runtime: 'builtin',
            messages: [],
            snapshotRevision: 0,
            liveSessionState: 'idle',
            liveStreamingMessage: null,
            hasMoreBefore: false,
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected proxyFetch call: ${path}`);
    });
    const onTitleChange = vi.fn();
    render(
      <TabProvider
        tabId="tab-title"
        agentDir="/tmp/atmer"
        sessionId="session-title"
        sessionTitle="New Chat"
        onTitleChange={onTitleChange}
        claimSessionOpeningTransition={() => () => undefined}
      >
        <div />
      </TabProvider>,
    );
    await waitFor(() => expect(sseHarness.state.eventHandler).not.toBeNull());
    await waitFor(() => expect(onTitleChange).toHaveBeenCalledWith('New Chat'));
    onTitleChange.mockClear();

    emit('chat:message-replay', {
      replayKind: 'live-user-echo',
      sessionId: 'different-session',
      message: {
        id: 'stale-query',
        role: 'user',
        content: '不应显示',
        timestamp: '2026-08-02T12:44:19.000Z',
      },
    });
    expect(onTitleChange).not.toHaveBeenCalled();

    emit('queue:started', {
      queueId: 'queue-title',
      sessionId: 'session-title',
      userMessage: {
        id: 'queued-query',
        role: 'user',
        content: '队列里的首条问题',
        timestamp: '2026-08-02T12:45:19.000Z',
      },
    });
    expect(onTitleChange).toHaveBeenCalledWith('队列里的首条问题');
  });

  it('restores the established title marker when reset is rejected', async () => {
    tauriHarness.newDesktopSession.mockRejectedValue(new Error('reset rejected'));
    tauriHarness.proxyFetch.mockResolvedValue(new Response(JSON.stringify({
      success: false,
      error: 'reset rejected',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    render(<TitleHarness initialTitle="已有标题" />);
    await waitFor(() => expect(sseHarness.state.eventHandler).not.toBeNull());

    emit('chat:session-title-changed', {
      sessionId: 'pending-title',
      title: '已有标题',
      titleSource: 'auto',
    });
    fireEvent.click(screen.getByRole('button', { name: 'reset' }));

    await waitFor(() => expect(tauriHarness.newDesktopSession).toHaveBeenCalledWith(
      { oldSessionId: 'pending-title', tabId: 'tab-title' },
    ));
    await waitFor(() => expect(screen.getByTestId('session-title').textContent).toBe('已有标题'));

    emit('chat:message-replay', {
      replayKind: 'live-user-echo',
      sessionId: 'pending-title',
      message: {
        id: 'later-existing-query',
        role: 'user',
        content: '不能覆盖已有标题',
        timestamp: '2026-08-02T12:46:19.000Z',
      },
    });
    expect(screen.getByTestId('session-title').textContent).toBe('已有标题');
  });
});

describe('legacy retry projection and rejection', () => {
  it('removes the committed old tail before appending the backend replay', async () => {
    render(<TitleHarness />);
    await waitFor(() => expect(sseHarness.state.eventHandler).not.toBeNull());
    const replay = (id: string, role: 'user' | 'assistant') => emit('chat:message-replay', {
      replayKind: 'live-user-echo', sessionId: 'pending-title',
      message: { id, role, content: id, timestamp: '2026-09-18T00:00:00Z' },
    });
    replay('u1', 'user'); replay('a1', 'assistant'); replay('u2', 'user'); replay('a2', 'assistant');
    expect(screen.getByTestId('history-ids')).toHaveTextContent('u1,a1,u2,a2');
    emit('chat:messages-retracted', { messageIds: ['u1', 'a1', 'u2', 'a2'], retractedStreamingTail: true });
    replay('retry-user', 'user'); replay('retry-answer', 'assistant');
    expect(screen.getByTestId('history-ids').textContent).toBe('retry-user,retry-answer');
  });
  it('preserves an explicit HTTP capability rejection through the actual response parser', async () => {
    const error = await handleApiResponse(new Response(JSON.stringify({ error: 'Cannot branch', errorCode: 'unsupported_runtime' }), { status: 400 })).catch(value => value);
    expect(getConversationRejectionMessage(error, key => key)).toBe('shell.toasts.conversationError.unsupported_runtime');
  });
});

function FailedRetractionProbe() {
  const {
    messages,
    agentError,
    agentErrorUserMessageId,
    lastDispatchFailedDraft,
    clearLastDispatchFailedDraft,
    sendMessage,
    deleteFailedMessage,
  } = useTabState();
  return (
    <div>
      <div data-testid="msg-summary">
        {messages.map(m => `${m.id}:${m.role}:${m.deliveryStatus ?? 'ok'}:${typeof m.content === 'string' ? m.content : ''}`).join('|')}
      </div>
      <div data-testid="agent-error">{agentError ?? 'none'}</div>
      <div data-testid="agent-error-owner">{agentErrorUserMessageId ?? 'none'}</div>
      <div data-testid="failed-draft">
        {lastDispatchFailedDraft ? `${lastDispatchFailedDraft.id}:${lastDispatchFailedDraft.text}` : 'none'}
      </div>
      <button type="button" onClick={() => clearLastDispatchFailedDraft?.()}>
        clear-draft
      </button>
      <button
        type="button"
        onClick={() => void sendMessage('第一次本地失败', undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, 'req-fail-1')}
      >
        send-fail-1
      </button>
      <button
        type="button"
        onClick={() => void sendMessage('第二次网络失败', undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, 'req-fail-2')}
      >
        send-fail-2
      </button>
      {messages.map(m => (
        <button key={m.id} type="button" onClick={() => deleteFailedMessage?.(m.id)}>
          delete-{m.id}
        </button>
      ))}
    </div>
  );
}

describe('dispatch_failed retraction preserves failed user row and draft snapshot', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sseHarness.state.connected = false;
    sseHarness.state.eventHandler = null;
    sseHarness.state.statusHandler = null;
  });

  it('preserves local user row as deliveryStatus=failed and emits lastDispatchFailedDraft when cause=dispatch_failed', async () => {
    render(
      <TabProvider
        tabId="tab-retract-failed"
        agentDir="/tmp/atmer"
        sessionId="pending-retract-failed"
        sessionTitle="New Chat"
        claimSessionOpeningTransition={() => () => undefined}
      >
        <FailedRetractionProbe />
      </TabProvider>,
    );
    await waitFor(() => expect(sseHarness.state.eventHandler).not.toBeNull());

    emit('chat:message-replay', {
      replayKind: 'live-user-echo',
      sessionId: 'pending-retract-failed',
      message: {
        id: 'srv-user-32002',
        role: 'user',
        content: '帮我查一下 -32002',
        timestamp: '2026-12-13T14:00:00.000Z',
        metadata: { source: 'desktop', clientRequestId: 'req-32002-ui' },
      },
    });
    expect(screen.getByTestId('msg-summary').textContent).toBe('srv-user-32002:user:ok:帮我查一下 -32002');

    emit('chat:messages-retracted', {
      messageIds: ['srv-user-32002'],
      clientRequestIds: ['req-32002-ui'],
      retractedStreamingTail: false,
      cause: 'dispatch_failed',
    });

    // Preserved in displayed messages with original server id (so agentErrorUserMessageId matches)
    // and marked deliveryStatus='failed'.
    expect(screen.getByTestId('msg-summary').textContent).toBe(
      'srv-user-32002:user:failed:帮我查一下 -32002',
    );
    expect(screen.getByTestId('failed-draft').textContent).toBe(
      'srv-user-32002:帮我查一下 -32002',
    );

    fireEvent.click(screen.getByRole('button', { name: 'clear-draft' }));
    expect(screen.getByTestId('failed-draft').textContent).toBe('none');

    // One-click delete removes the local failed row cleanly without affecting canonical messages.
    fireEvent.click(screen.getByRole('button', { name: 'delete-srv-user-32002' }));
    expect(screen.getByTestId('msg-summary').textContent).toBe('');
  });

  it('deletes user row normally without setting lastDispatchFailedDraft when retraction has no cause', async () => {
    render(
      <TabProvider
        tabId="tab-retract-plain"
        agentDir="/tmp/atmer"
        sessionId="pending-retract-plain"
        sessionTitle="New Chat"
        claimSessionOpeningTransition={() => () => undefined}
      >
        <FailedRetractionProbe />
      </TabProvider>,
    );
    await waitFor(() => expect(sseHarness.state.eventHandler).not.toBeNull());

    emit('chat:message-replay', {
      replayKind: 'live-user-echo',
      sessionId: 'pending-retract-plain',
      message: {
        id: 'srv-user-plain',
        role: 'user',
        content: '普通撤回消息',
        timestamp: '2026-12-13T14:01:00.000Z',
        metadata: { source: 'desktop', clientRequestId: 'req-plain-ui' },
      },
    });
    expect(screen.getByTestId('msg-summary').textContent).toBe('srv-user-plain:user:ok:普通撤回消息');

    emit('chat:messages-retracted', {
      messageIds: ['srv-user-plain'],
      clientRequestIds: ['req-plain-ui'],
      retractedStreamingTail: false,
    });

    expect(screen.getByTestId('msg-summary').textContent).toBe('');
    expect(screen.getByTestId('failed-draft').textContent).toBe('none');
  });

  it('binds agentErrorUserMessageId on local HTTP rejection and network failure, and atomically clears only the owned banner when multiple failed bubbles coexist', async () => {
    let sendCount = 0;
    tauriHarness.proxyFetch.mockImplementation(async (path: string) => {
      if (path === '/chat/send') {
        sendCount += 1;
        if (sendCount === 1) {
          return new Response(JSON.stringify({ success: false, error: '队列已满' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        throw new Error('Failed to fetch');
      }
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    render(
      <TabProvider
        tabId="tab-local-fail-multi"
        agentDir="/tmp/atmer"
        sessionId="pending-local-fail-multi"
        sessionTitle="New Chat"
        claimSessionOpeningTransition={() => () => undefined}
      >
        <FailedRetractionProbe />
      </TabProvider>,
    );
    await waitFor(() => expect(sseHarness.state.eventHandler).not.toBeNull());

    // 1. First local HTTP send rejected by backend -> binds owner to pending-send-req-fail-1.
    fireEvent.click(screen.getByRole('button', { name: 'send-fail-1' }));
    await waitFor(() => {
      expect(screen.getByTestId('agent-error').textContent).toBe('队列已满');
    });
    expect(screen.getByTestId('agent-error-owner').textContent).toBe('pending-send-req-fail-1');
    expect(screen.getByTestId('msg-summary').textContent).toContain(
      'pending-send-req-fail-1:user:failed:第一次本地失败',
    );

    // 2. Second local HTTP send throws network error -> coexists with #1 and owns the active banner.
    fireEvent.click(screen.getByRole('button', { name: 'send-fail-2' }));
    await waitFor(() => {
      expect(screen.getByTestId('agent-error-owner').textContent).toBe('pending-send-req-fail-2');
    });
    expect(screen.getByTestId('agent-error').textContent).not.toBe('none');
    expect(screen.getByTestId('msg-summary').textContent).toContain('pending-send-req-fail-1:user:failed:第一次本地失败');
    expect(screen.getByTestId('msg-summary').textContent).toContain('pending-send-req-fail-2:user:failed:第二次网络失败');

    // 3. Deleting #1 must NOT clear #2's active error banner or owner.
    fireEvent.click(screen.getByRole('button', { name: 'delete-pending-send-req-fail-1' }));
    expect(screen.getByTestId('msg-summary').textContent).toBe('pending-send-req-fail-2:user:failed:第二次网络失败');
    expect(screen.getByTestId('agent-error-owner').textContent).toBe('pending-send-req-fail-2');
    expect(screen.getByTestId('agent-error').textContent).not.toBe('none');

    // 4. Deleting #2 atomically clears the banner owned by #2.
    fireEvent.click(screen.getByRole('button', { name: 'delete-pending-send-req-fail-2' }));
    expect(screen.getByTestId('msg-summary').textContent).toBe('');
    expect(screen.getByTestId('agent-error').textContent).toBe('none');
    expect(screen.getByTestId('agent-error-owner').textContent).toBe('none');
  });
});
