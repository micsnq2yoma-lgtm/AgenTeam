import { describe, expect, it, vi } from 'vitest';
import { createSessionActivityProjection, type SessionActivity } from './useSessionActivity';

describe('Session activity projection', () => {
  it('registers the listener before reading the initial snapshot and replays overlapping deltas', async () => {
    type Change = { sessionId: string; activity: SessionActivity | null };
    const registration = Promise.withResolvers<boolean>();
    const snapshot = Promise.withResolvers<Record<string, SessionActivity>>();
    let emit: (event: Change) => void = () => { throw new Error('Listener is not installed'); };
    const load = vi.fn(() => snapshot.promise);
    const projection = createSessionActivityProjection((change) => {
      emit = change;
      return registration.promise;
    }, load);
    const notify = vi.fn();
    const unsubscribe = projection.subscribe(notify);
    expect(load).not.toHaveBeenCalled();

    registration.resolve(true);
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    emit({ sessionId: 'gone', activity: null });
    emit({ sessionId: 'wait', activity: 'running' });
    emit({ sessionId: 'wait', activity: 'waiting_for_user' });
    snapshot.resolve({ gone: 'running', wait: 'running', preserved: 'error', done: 'completed' });
    await vi.waitFor(() => expect(projection.getSnapshot()).toEqual(
      new Map<string, SessionActivity>([
        ['wait', 'waiting_for_user'],
        ['preserved', 'error'],
        ['done', 'completed'],
      ]),
    ));

    emit({ sessionId: 'wait', activity: 'completed' });
    expect(projection.getSnapshot().get('wait')).toBe('completed');
    emit({ sessionId: 'wait', activity: null });
    expect(projection.getSnapshot().has('wait')).toBe(false);
    unsubscribe();
    emit({ sessionId: 'wait', activity: 'error' });
    expect(projection.getSnapshot().size).toBe(0);
  });

  it('optimistically clears completed/error via acknowledgeLocal without disturbing live running/waiting states or resurrecting stale snapshots', async () => {
    type Change = { sessionId: string; activity: SessionActivity | null };
    const registration = Promise.withResolvers<boolean>();
    const snapshot = Promise.withResolvers<Record<string, SessionActivity>>();
    let emit: (event: Change) => void = () => { throw new Error('Listener is not installed'); };
    const projection = createSessionActivityProjection((change) => {
      emit = change;
      return registration.promise;
    }, () => snapshot.promise);

    const notify = vi.fn();
    const unsubscribe = projection.subscribe(notify);
    registration.resolve(true);
    await vi.waitFor(() => expect(emit).toBeTypeOf('function'));

    // User clicks an already-completed lead session while initial snapshot is still in flight.
    projection.acknowledgeLocal('lead-ack-early');
    // Another session is acknowledged early, then starts a brand-new turn before snapshot settles.
    projection.acknowledgeLocal('lead-retriggered');
    emit({ sessionId: 'lead-retriggered', activity: 'completed' });

    snapshot.resolve({
      'lead-ack-early': 'completed',
      'lead-err': 'error',
      'lead-running': 'running',
      'lead-waiting': 'waiting_for_user',
    });

    await vi.waitFor(() => expect(projection.getSnapshot()).toEqual(
      new Map<string, SessionActivity>([
        ['lead-retriggered', 'completed'],
        ['lead-err', 'error'],
        ['lead-running', 'running'],
        ['lead-waiting', 'waiting_for_user'],
      ]),
    ));

    // Steady-state acknowledgeLocal clears completed/error immediately.
    projection.acknowledgeLocal('lead-retriggered');
    projection.acknowledgeLocal('lead-err');
    expect(projection.getSnapshot().has('lead-retriggered')).toBe(false);
    expect(projection.getSnapshot().has('lead-err')).toBe(false);

    // Live states (running / waiting_for_user) must never be wiped by acknowledgeLocal.
    projection.acknowledgeLocal('lead-running');
    projection.acknowledgeLocal('lead-waiting');
    expect(projection.getSnapshot().get('lead-running')).toBe('running');
    expect(projection.getSnapshot().get('lead-waiting')).toBe('waiting_for_user');

    unsubscribe();
  });
});
