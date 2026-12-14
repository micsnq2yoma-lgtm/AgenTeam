import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  hasSessionSidecar: vi.fn<(sessionId: string) => Promise<boolean>>(async () => false),
  globalSidecarFetch: vi.fn<(path: string, options?: RequestInit) => Promise<Response>>(),
  perfMark: vi.fn(),
}));

vi.mock('@/api/tauriClient', () => ({
  isTauri: mocks.isTauri,
  hasSessionSidecar: mocks.hasSessionSidecar,
  globalSidecarFetch: mocks.globalSidecarFetch,
}));

vi.mock('@/utils/perfMark', () => ({
  perfMark: mocks.perfMark,
}));

import {
  fetchColdHistoryPageFromGlobal,
  isTabSidecarOwnershipError,
  probeColdHistoryFastPathEligible,
  probeSessionHasActiveSidecar,
  shouldUseColdHistoryGlobalFastPath,
} from './coldHistoryFastPath';

describe('coldHistoryFastPath (ISS-016 P1-1 / A1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isTauri.mockReturnValue(true);
    mocks.hasSessionSidecar.mockResolvedValue(false);
  });

  it('allows cold persisted sessions with no active Session Sidecar', () => {
    expect(
      shouldUseColdHistoryGlobalFastPath({
        isTauriRuntime: true,
        sessionId: 'session-cold-1',
        hasActiveSessionSidecar: false,
      }),
    ).toBe(true);
  });

  it('forbids bypassing an active Session Sidecar (4-advisor overlay/fence red line)', () => {
    expect(
      shouldUseColdHistoryGlobalFastPath({
        isTauriRuntime: true,
        sessionId: 'session-live-1',
        hasActiveSessionSidecar: true,
      }),
    ).toBe(false);
  });

  it('rejects pending sessions and non-Tauri runtimes', () => {
    expect(
      shouldUseColdHistoryGlobalFastPath({
        isTauriRuntime: true,
        sessionId: 'pending-abc123',
        hasActiveSessionSidecar: false,
      }),
    ).toBe(false);
    expect(
      shouldUseColdHistoryGlobalFastPath({
        isTauriRuntime: false,
        sessionId: 'session-cold-1',
        hasActiveSessionSidecar: false,
      }),
    ).toBe(false);
  });

  it('probeColdHistoryFastPathEligible fails closed when hasSessionSidecar throws or returns true', async () => {
    mocks.hasSessionSidecar.mockResolvedValueOnce(false);
    expect(await probeColdHistoryFastPathEligible('session-cold-1')).toBe(true);

    mocks.hasSessionSidecar.mockResolvedValueOnce(true);
    expect(await probeColdHistoryFastPathEligible('session-live-1')).toBe(false);

    mocks.hasSessionSidecar.mockRejectedValueOnce(new Error('ipc error'));
    expect(await probeColdHistoryFastPathEligible('session-err-1')).toBe(false);
  });

  it('fetchColdHistoryPageFromGlobal calls globalSidecarFetch and stamps global perfMark', async () => {
    const payload = { success: true, session: { id: 'session-cold-1', messages: [] } };
    mocks.globalSidecarFetch.mockResolvedValueOnce(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const data = await fetchColdHistoryPageFromGlobal<typeof payload>({
      tabId: 'tab-1',
      sessionId: 'session-cold-1',
      path: '/sessions/session-cold-1?limit=80',
      headers: { 'X-AgenTeam-Tab-Id': 'tab-1' },
      historyTrace: 'tab-1-cold-1',
      parseResponse: async (res) => (await res.json()) as typeof payload,
    });

    expect(data).toEqual(payload);
    expect(mocks.globalSidecarFetch).toHaveBeenCalledWith(
      '/sessions/session-cold-1?limit=80',
      expect.objectContaining({
        headers: expect.objectContaining({
          'X-AgenTeam-Tab-Id': 'tab-1',
          'X-AgenTeam-Request-Id': 'tab-1-cold-1',
        }),
      }),
    );
    expect(mocks.perfMark).toHaveBeenCalledWith(
      'history_response_decoded',
      expect.objectContaining({
        tabId: 'tab-1',
        requestId: 'tab-1-cold-1',
        source: 'global',
      }),
    );
  });

  it('probeSessionHasActiveSidecar returns true only when backend confirms live sidecar and fails safe to false', async () => {
    mocks.hasSessionSidecar.mockResolvedValueOnce(true);
    expect(await probeSessionHasActiveSidecar('session-live')).toBe(true);

    mocks.hasSessionSidecar.mockResolvedValueOnce(false);
    expect(await probeSessionHasActiveSidecar('session-cold')).toBe(false);

    mocks.hasSessionSidecar.mockRejectedValueOnce(new Error('ipc error'));
    expect(await probeSessionHasActiveSidecar('session-err')).toBe(false);

    expect(await probeSessionHasActiveSidecar('pending-tab-1')).toBe(false);
  });

  it('isTabSidecarOwnershipError identifies Rust frontend ownership rejections only', () => {
    expect(
      isTabSidecarOwnershipError(
        new Error('Session Sidecar was not ready for owner Tab("t1"): session hint s1 is not owned by Tab("t1")'),
      ),
    ).toBe(true);
    expect(
      isTabSidecarOwnershipError('recovering session hint s1 is not owned by Tab("t1")'),
    ).toBe(true);
    expect(isTabSidecarOwnershipError(new Error('egress_restriction_locked'))).toBe(false);
  });
});
