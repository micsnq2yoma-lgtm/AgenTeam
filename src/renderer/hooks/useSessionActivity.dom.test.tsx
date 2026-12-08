import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionActivity } from './useSessionActivity';

const mocks = vi.hoisted(() => ({
  listener: null as ((event: { payload: { sessionId: string; activity: SessionActivity | null } }) => void) | null,
  snapshot: {} as Record<string, SessionActivity>,
  invoke: vi.fn(async (command: string) => {
    if (command === 'cmd_session_activity_snapshot') {
      return { ...mocks.snapshot };
    }
    return undefined;
  }),
}));

vi.mock('@/utils/browserMock', () => ({
  isTauriEnvironment: () => true,
}));

vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: vi.fn(async (_event: string, handler: (event: { payload: { sessionId: string; activity: SessionActivity | null } }) => void) => {
    mocks.listener = handler;
    return { isRegistered: () => true };
  }),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}));

import {
  acknowledgeSessionResult,
  useAcknowledgeActiveSessionResult,
  useSessionActivityOf,
} from './useSessionActivity';

describe('useSessionActivityOf and useAcknowledgeActiveSessionResult (B4)', () => {
  beforeEach(() => {
    mocks.listener = null;
    mocks.snapshot = {};
    vi.clearAllMocks();
  });

  it('re-renders only when the watched session changes and ignores unrelated sessions', async () => {
    const onRender = vi.fn();
    function Watcher({ sessionId }: { sessionId: string }) {
      const activity = useSessionActivityOf(sessionId);
      onRender(activity ?? 'idle');
      return <output data-testid="activity">{activity ?? 'idle'}</output>;
    }

    render(<Watcher sessionId="session-a" />);
    await waitFor(() => expect(mocks.listener).not.toBeNull());
    const countAfterMount = onRender.mock.calls.length;

    // Unrelated session changes must NOT trigger a re-render of Watcher(session-a).
    act(() => {
      mocks.listener?.({ payload: { sessionId: 'session-b', activity: 'running' } });
      mocks.listener?.({ payload: { sessionId: 'session-b', activity: 'completed' } });
      mocks.listener?.({ payload: { sessionId: 'session-c', activity: 'error' } });
    });
    expect(onRender).toHaveBeenCalledTimes(countAfterMount);
    expect(screen.getByTestId('activity')).toHaveTextContent('idle');

    // Watched session becoming completed triggers re-render.
    act(() => {
      mocks.listener?.({ payload: { sessionId: 'session-a', activity: 'completed' } });
    });
    expect(onRender).toHaveBeenCalledTimes(countAfterMount + 1);
    expect(screen.getByTestId('activity')).toHaveTextContent('completed');

    // Clearing watched session triggers re-render back to idle.
    act(() => {
      mocks.listener?.({ payload: { sessionId: 'session-a', activity: null } });
    });
    expect(onRender).toHaveBeenCalledTimes(countAfterMount + 2);
    expect(screen.getByTestId('activity')).toHaveTextContent('idle');
  });

  it('acknowledges entering and live completion of the active session without reacting to other sessions or pending ids', async () => {
    const onParentRender = vi.fn();
    function Acknowledger({ sessionId }: { sessionId: string | null }) {
      useAcknowledgeActiveSessionResult(sessionId);
      return null;
    }
    function ParentShell({ sessionId }: { sessionId: string | null }) {
      onParentRender(sessionId);
      return <Acknowledger sessionId={sessionId} />;
    }

    const { rerender } = render(<ParentShell sessionId="pending-draft-1" />);
    // Pending session IDs must never call cmd_acknowledge_session_result.
    expect(mocks.invoke).not.toHaveBeenCalledWith(
      'cmd_acknowledge_session_result',
      expect.anything(),
    );

    // Entering a real session acknowledges it once immediately.
    rerender(<ParentShell sessionId="session-active" />);
    await waitFor(() => expect(mocks.listener).not.toBeNull());
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_acknowledge_session_result', {
      sessionId: 'session-active',
    });
    const ackCallsAfterEnter = mocks.invoke.mock.calls.filter(
      ([cmd]) => cmd === 'cmd_acknowledge_session_result',
    ).length;
    const parentRendersAfterEnter = onParentRender.mock.calls.length;

    // Unrelated sessions completing or erroring must NOT re-render the parent or invoke acknowledge.
    act(() => {
      mocks.listener?.({ payload: { sessionId: 'session-other', activity: 'completed' } });
      mocks.listener?.({ payload: { sessionId: 'session-other-2', activity: 'error' } });
    });
    expect(onParentRender).toHaveBeenCalledTimes(parentRendersAfterEnter);
    expect(
      mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_acknowledge_session_result'),
    ).toHaveLength(ackCallsAfterEnter);

    // Staying on the active session when it becomes completed triggers acknowledge without re-rendering ParentShell.
    act(() => {
      mocks.listener?.({ payload: { sessionId: 'session-active', activity: 'completed' } });
    });
    await waitFor(() => {
      expect(
        mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_acknowledge_session_result'),
      ).toHaveLength(ackCallsAfterEnter + 1);
    });
    expect(mocks.invoke).toHaveBeenLastCalledWith('cmd_acknowledge_session_result', {
      sessionId: 'session-active',
    });
    expect(onParentRender).toHaveBeenCalledTimes(parentRendersAfterEnter);
  });

  it('acknowledges completed/error immediately on explicit click without clearing running or pending sessions', async () => {
    function Watcher({ sessionId }: { sessionId: string }) {
      const activity = useSessionActivityOf(sessionId);
      return <output data-testid={`activity-${sessionId}`}>{activity ?? 'idle'}</output>;
    }

    mocks.snapshot = {
      'lead-1': 'completed',
      'lead-running': 'running',
    };

    render(
      <>
        <Watcher sessionId="lead-1" />
        <Watcher sessionId="lead-running" />
      </>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('activity-lead-1')).toHaveTextContent('completed');
      expect(screen.getByTestId('activity-lead-running')).toHaveTextContent('running');
    });

    // Pending IDs are ignored.
    act(() => {
      acknowledgeSessionResult('pending-tab-123');
    });
    expect(mocks.invoke).not.toHaveBeenCalledWith(
      'cmd_acknowledge_session_result',
      expect.anything(),
    );

    // Explicit click clears completed dot optimistically and persists through Tauri IPC.
    act(() => {
      acknowledgeSessionResult('lead-1');
    });
    expect(screen.getByTestId('activity-lead-1')).toHaveTextContent('idle');
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_acknowledge_session_result', {
      sessionId: 'lead-1',
    });

    // Re-clicking an already-open session still issues acknowledge IPC (does not get swallowed).
    const beforeReclick = mocks.invoke.mock.calls.filter(
      ([cmd]) => cmd === 'cmd_acknowledge_session_result',
    ).length;
    act(() => {
      acknowledgeSessionResult('lead-1');
    });
    expect(
      mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_acknowledge_session_result'),
    ).toHaveLength(beforeReclick + 1);

    // Clicking a currently running session preserves its live running indicator.
    act(() => {
      acknowledgeSessionResult('lead-running');
    });
    expect(screen.getByTestId('activity-lead-running')).toHaveTextContent('running');
  });
});
