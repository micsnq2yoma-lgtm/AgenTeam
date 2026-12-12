// @vitest-environment jsdom

import { act, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  TabContext,
  TabStreamingStoreContext,
  useTabCoreState,
  useTabStreamingMessage,
  type TabContextValue,
} from './TabContext';
import { createTabStreamingStore } from './tabStreamingStore';
import { useChatScrollModel } from '@/hooks/useChatScrollModel';
import type { Message } from '@/types/chat';

function makeMessage(id: string, content: string, role: 'user' | 'assistant' = 'assistant'): Message {
  return {
    id,
    role,
    content,
    timestamp: new Date(1_700_000_000_000),
  };
}

describe('TabStreamingStore & P1-2 streaming isolation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('publishes immediately when active, throttles hidden tabs, and flushes losslessly on re-activation', () => {
    const store = createTabStreamingStore({
      initialActive: true,
      hiddenThrottleMs: 500,
    });
    const listener = vi.fn();
    store.subscribe(listener);

    // Active tab: every delta publishes immediately
    store.setSnapshot(makeMessage('asst-1', 'H'));
    store.setSnapshot(makeMessage('asst-1', 'He'));
    store.setSnapshot(makeMessage('asst-1', 'Hel'));
    expect(listener).toHaveBeenCalledTimes(3);
    expect(store.getSnapshot()?.content).toBe('Hel');

    // Switch tab to hidden: rapid 33ms deltas for the same streaming message are throttled
    listener.mockClear();
    store.setActive(false);
    for (let i = 1; i <= 10; i++) {
      store.setSnapshot(makeMessage('asst-1', `Hel+${i}`));
    }
    expect(listener).toHaveBeenCalledTimes(0);
    // Authoritative latest is always up to date even while visual notifications are throttled
    expect(store.getLatest()?.content).toBe('Hel+10');
    expect(store.getSnapshot()?.content).toBe('Hel');

    // Re-activating flushes immediately with zero data loss
    store.setActive(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()?.content).toBe('Hel+10');

    // Hidden again: after throttle window elapses, coalesced update flushes once
    listener.mockClear();
    store.setActive(false);
    store.setSnapshot(makeMessage('asst-1', 'Hel+11'));
    store.setSnapshot(makeMessage('asst-1', 'Hel+12'));
    expect(listener).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(500);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()?.content).toBe('Hel+12');

    // Identity transition (null / finalize) flushes immediately even while hidden
    listener.mockClear();
    store.setSnapshot(null);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()).toBeNull();

    store.dispose();
  });

  it('keeps useTabCoreState consumers at 0 commits during high-frequency streaming deltas while leaf subscribers update', () => {
    const store = createTabStreamingStore({ initialActive: true });
    const history = [makeMessage('u1', 'Hello', 'user')];
    const baseContext: TabContextValue = {
      tabId: 'tab-stream-iso',
      agentDir: '/tmp/workspace',
      sessionId: 'session-1',
      messages: history,
      historyMessages: history,
      streamingMessage: null,
      streamingMessageId: 'asst-stream-1',
      streamingStore: store,
      getMessages: () => {
        const live = store.getLatest();
        return live ? [...history, live] : history;
      },
      firstItemIndex: 1_000_000,
      olderPageFailed: false,
      hasMoreBefore: false,
      isLoading: true,
      getQueryElapsedSeconds: () => 0,
      isSessionLoading: false,
      sessionRestoreError: null,
      sessionRestoreMode: 'initial',
      sessionState: 'running',
      sessionRuntime: 'builtin',
      sessionRuntimeSource: null,
      sessionRuntimeSessionId: 'session-1',
      sessionMeta: null,
      systemInitInfo: null,
      mcpEffectiveSnapshot: null,
      sdkSlashCommands: [],
      runtimeDiagnostics: null,
      agentError: null,
      agentErrorUserMessageId: null,
      systemStatus: null,
      systemNotice: null,
      contextUsage: null,
      agentPlanTodos: null,
      lastTerminalReason: null,
      pendingPermission: null,
      pendingAskUserQuestion: null,
      pendingExitPlanMode: null,
      pendingEnterPlanMode: null,
      toolCompleteCount: 0,
      queuedMessages: [],
      isConnected: true,
      setMessages: () => {},
      setIsLoading: () => {},
      setSessionState: () => {},
      setSystemInitInfo: () => {},
      setAgentError: () => {},
      setLastTerminalReason: () => {},
      setSystemNotice: () => {},
      setSessionMeta: () => {},
      sendMessage: async () => true,
      stopResponse: async () => ({ success: true, alreadyStopped: false }),
      retryCurrentSessionRestore: async () => ({ restored: true, targetMessagePresent: null }),
      loadOlderMessages: async () => {},
      resetSession: async () => true,
      adoptMigratedSession: async () => true,
      apiGet: async () => { throw new Error('unused'); },
      apiPost: async () => { throw new Error('unused'); },
      apiPut: async () => { throw new Error('unused'); },
      apiDelete: async () => { throw new Error('unused'); },
      respondPermission: async () => {},
      respondAskUserQuestion: async () => {},
      respondExitPlanMode: async () => true,
      cancelQueuedMessage: async () => null,
      forceExecuteQueuedMessage: async () => true,
    };

    const counters = { coreRenders: 0, leafRenders: 0 };

    function HeavyChatStandIn({ onRender }: { onRender: () => void }) {
      onRender();
      const core = useTabCoreState();
      return <div data-testid="core-history-len">{core.historyMessages.length}</div>;
    }

    function LeafStreamingRow({ onRender }: { onRender: () => void }) {
      onRender();
      const live = useTabStreamingMessage();
      return <div data-testid="leaf-text">{typeof live?.content === 'string' ? live.content : ''}</div>;
    }

    const { getByTestId } = render(
      <TabStreamingStoreContext.Provider value={store}>
        <TabContext.Provider value={baseContext}>
          <HeavyChatStandIn onRender={() => { counters.coreRenders += 1; }} />
          <LeafStreamingRow onRender={() => { counters.leafRenders += 1; }} />
        </TabContext.Provider>
      </TabStreamingStoreContext.Provider>,
    );

    expect(counters.coreRenders).toBe(1);
    expect(counters.leafRenders).toBe(1);

    act(() => {
      for (let i = 1; i <= 20; i++) {
        store.setSnapshot(makeMessage('asst-stream-1', `chunk-${i}`));
      }
    });

    // Core consumer (Chat.tsx) did 0 extra commits during all 20 streaming deltas!
    expect(counters.coreRenders).toBe(1);
    expect(getByTestId('leaf-text').textContent).toBe('chunk-20');
    expect(counters.leafRenders).toBeGreaterThan(1);

    store.dispose();
  });

  it('useChatScrollModel keeps data array referentially stable when streamingMessageId is used', () => {
    const history = [makeMessage('u1', 'Question', 'user')];
    const { result, rerender } = renderHook(
      ({ streamingMessageId }: { streamingMessageId: string | null }) =>
        useChatScrollModel({
          historyMessages: history,
          streamingMessage: null,
          streamingMessageId,
          sessionId: 'session-1',
        }),
      { initialProps: { streamingMessageId: 'asst-stream-1' as string | null } },
    );

    const firstData = result.current.data;
    const firstSeed = result.current.heightEstimateSeed;
    expect(firstData.map((m) => m.id)).toEqual(['u1', 'asst-stream-1']);

    rerender({ streamingMessageId: 'asst-stream-1' });
    expect(result.current.data).toBe(firstData);
    expect(result.current.heightEstimateSeed).toBe(firstSeed);
  });
});

// Keep waitFor import used if needed in future async expansions
void waitFor;
