import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const managementApiMock = vi.fn();

vi.mock('./utils/management-api-client', () => ({
  managementApi: (...args: unknown[]) => managementApiMock(...args),
}));

import { handleTaskStop } from './admin-api';
import { setCronTaskContext } from './tools/cron-tools';

describe('ISS-045 P1-2 handleTaskStop caller authentication boundary', () => {
  beforeEach(() => {
    managementApiMock.mockReset();
    managementApiMock.mockResolvedValue({
      ok: true,
      taskId: 'task-1',
      status: 'stopped',
      scheduleStopped: true,
      currentTurnPreserved: false,
    });
    setCronTaskContext({
      taskId: 'task-1',
      sessionId: 'sess-active',
      queueId: 'queue-active-42',
    });
  });

  afterEach(() => {
    setCronTaskContext({ taskId: null, sessionId: null, queueId: null });
  });

  it('forwards callerSessionId and callerExecutionId ONLY for verified internal same-session caller', async () => {
    await handleTaskStop(
      { taskId: 'task-1' },
      { kind: 'internal', sessionId: 'sess-active' },
    );

    expect(managementApiMock).toHaveBeenCalledWith(
      '/api/cron/stop',
      'POST',
      expect.objectContaining({
        taskId: 'task-1',
        callerSessionId: 'sess-active',
        callerExecutionId: 'queue-active-42',
      }),
    );
  });

  it('NEVER forwards callerSessionId or callerExecutionId for external-cli caller even when sidecar has active cron context or payload attempts spoofing', async () => {
    await handleTaskStop(
      {
        taskId: 'task-1',
        // Simulate spoofed fields in untrusted payload.
        ...({ callerSessionId: 'sess-active', callerExecutionId: 'queue-active-42' } as Record<string, unknown>),
      } as { taskId: string },
      { kind: 'external-cli', sessionId: 'sess-active' },
    );

    expect(managementApiMock).toHaveBeenCalledTimes(1);
    const forwardedPayload = managementApiMock.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(forwardedPayload.taskId).toBe('task-1');
    expect(forwardedPayload.callerSessionId).toBeUndefined();
    expect(forwardedPayload.callerExecutionId).toBeUndefined();
  });

  it('NEVER forwards self-stop credentials when caller auth is omitted, session mismatches, or abortCurrentTurn is true', async () => {
    await handleTaskStop({ taskId: 'task-1' });
    let forwarded = managementApiMock.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(forwarded.callerSessionId).toBeUndefined();
    expect(forwarded.callerExecutionId).toBeUndefined();

    await handleTaskStop(
      { taskId: 'task-1' },
      { kind: 'internal', sessionId: 'sess-other' },
    );
    forwarded = managementApiMock.mock.calls[1]?.[2] as Record<string, unknown>;
    expect(forwarded.callerSessionId).toBeUndefined();
    expect(forwarded.callerExecutionId).toBeUndefined();

    await handleTaskStop(
      { taskId: 'task-1', abortCurrentTurn: true },
      { kind: 'internal', sessionId: 'sess-active' },
    );
    forwarded = managementApiMock.mock.calls[2]?.[2] as Record<string, unknown>;
    expect(forwarded.abortCurrentTurn).toBe(true);
    expect(forwarded.callerSessionId).toBeUndefined();
    expect(forwarded.callerExecutionId).toBeUndefined();
  });
});
