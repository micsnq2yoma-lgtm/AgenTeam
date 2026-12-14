import { afterEach, describe, expect, it, vi } from 'vitest';

const management = vi.hoisted(() => vi.fn());
const hostAvailable = vi.hoisted(() => vi.fn(() => true));
vi.mock('../utils/management-api-client', () => ({
  managementApi: management,
  isManagementHostAvailable: hostAvailable,
}));

import { persistQueuedAdmissionOrRollback, persistQueuedWorkSnapshot } from './queued-work-report';

afterEach(() => {
  management.mockReset();
  hostAvailable.mockReset();
  hostAvailable.mockReturnValue(true);
});

const snapshot = [{
  queueId: 'q-1',
  runtimeQueue: 'builtin' as const,
  preview: 'queued preview',
  payload: { text: 'full raw queued text' },
}];

describe('persistQueuedWorkSnapshot', () => {
  it('fails closed without calling management when no Session activity token is bound to a Rust host', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(persistQueuedWorkSnapshot(snapshot, undefined)).resolves.toBe(false);
    expect(management).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Missing Session activity token'));
    warn.mockRestore();
  });

  it('skips persistence explicitly when no Rust management host exists', async () => {
    hostAvailable.mockReturnValue(false);
    await expect(persistQueuedWorkSnapshot(snapshot, undefined)).resolves.toBe(true);
    expect(management).not.toHaveBeenCalled();
  });

  it('sends the full queued payload and capability token, succeeding on first ack', async () => {
    management.mockResolvedValue({ ok: true });
    await expect(persistQueuedWorkSnapshot(snapshot, 'token-1')).resolves.toBe(true);
    expect(management).toHaveBeenCalledTimes(1);
    expect(management).toHaveBeenCalledWith(
      '/api/session/queued-messages',
      'POST',
      { queuedMessages: snapshot },
      { timeoutMs: 1_500, sessionActivityToken: 'token-1' },
    );
  });

  it('retries three times and returns false when Rust never confirms the durable write', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    management
      .mockRejectedValueOnce(new Error('connection refused'))
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: false });
    await expect(persistQueuedWorkSnapshot(snapshot, 'token-2')).resolves.toBe(false);
    expect(management).toHaveBeenCalledTimes(3);
    warn.mockRestore();
  });
});

describe('persistQueuedAdmissionOrRollback', () => {
  it('does not touch persistence or rollback for non-queued admissions', async () => {
    const snapshot = vi.fn(() => []);
    const cancel = vi.fn();
    await expect(persistQueuedAdmissionOrRollback(false, 'q-none', snapshot, 'token', cancel)).resolves.toBe(true);
    expect(snapshot).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  it('returns true after the queued snapshot is confirmed durable without rolling back', async () => {
    management.mockResolvedValue({ ok: true });
    const cancel = vi.fn();
    await expect(persistQueuedAdmissionOrRollback(true, 'q-ok', () => snapshot, 'token', cancel)).resolves.toBe(true);
    expect(management).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('rolls back the queued runtime item when the Session activity token is missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const cancel = vi.fn(async () => undefined);
    await expect(persistQueuedAdmissionOrRollback(true, 'q-no-token', () => snapshot, undefined, cancel)).resolves.toBe(false);
    expect(management).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledWith('q-no-token');
    warn.mockRestore();
  });

  it('rolls back the queued runtime item and rejects admission when persistence fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    management.mockResolvedValue({ ok: false });
    const cancel = vi.fn(async () => undefined);
    await expect(persistQueuedAdmissionOrRollback(true, 'q-fail', () => snapshot, 'token', cancel)).resolves.toBe(false);
    expect(management).toHaveBeenCalledTimes(3);
    expect(cancel).toHaveBeenCalledWith('q-fail');
    warn.mockRestore();
  });

  it('still fails closed if rollback cancellation itself throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    management.mockResolvedValue({ ok: false });
    const cancel = vi.fn(async () => { throw new Error('already dispatched'); });
    await expect(persistQueuedAdmissionOrRollback(true, 'q-throw', () => snapshot, 'token', cancel)).resolves.toBe(false);
    expect(cancel).toHaveBeenCalledWith('q-throw');
    warn.mockRestore();
  });
});
