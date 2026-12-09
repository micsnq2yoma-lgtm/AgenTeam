import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  managementApi: vi.fn(),
}));

vi.mock('./management-api-client', () => ({
  managementApi: mocks.managementApi,
}));

import { notifySessionMetadataChanged } from './session-metadata-events';

describe('notifySessionMetadataChanged', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.managementApi.mockResolvedValue({ ok: true });
  });

  it('posts the routing metadata to the global desktop invalidation endpoint', async () => {
    await notifySessionMetadataChanged({
      sessionId: ' session-1 ',
      title: ' Renamed ',
      agentDir: ' /work/team ',
    });

    expect(mocks.managementApi).toHaveBeenCalledWith(
      '/api/app/session-metadata-changed',
      'POST',
      {
        sessionId: 'session-1',
        title: 'Renamed',
        agentDir: '/work/team',
      },
      { timeoutMs: 2_000 },
    );
  });

  it('stays best-effort when the management channel is unavailable', async () => {
    mocks.managementApi.mockResolvedValue({
      ok: false,
      code: 'management_unavailable',
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(
      notifySessionMetadataChanged({ sessionId: 'session-1' }),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      '[session-metadata-events] invalidation not delivered code=%s',
      'management_unavailable',
    );
    warn.mockRestore();
  });
});
