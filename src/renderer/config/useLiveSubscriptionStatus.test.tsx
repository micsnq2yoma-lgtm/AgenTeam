import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { apiGetJson } from '@/api/apiFetch';
import { getGrokAuthStatus } from './services/grokSubscriptionService';
import { useLiveSubscriptionStatus } from './useLiveSubscriptionStatus';

vi.mock('@/utils/browserMock', () => ({ isTauriEnvironment: () => true }));
vi.mock('@/api/apiFetch', () => ({ apiGetJson: vi.fn() }));
vi.mock('./services/grokSubscriptionService', () => ({ getGrokAuthStatus: vi.fn() }));

it('masks stale valid credentials, honors SDK rejection and restores verified logins without a reload', async () => {
  const valid = { status: 'valid' as const, verifiedAt: new Date().toISOString() };
  const cached = { 'anthropic-sub': valid, 'xai-sub': valid, api: valid };
  vi.mocked(apiGetJson).mockResolvedValue({ available: false });
  vi.mocked(getGrokAuthStatus).mockResolvedValue({ state: 'logged_out', hasGrant: false, verified: false });
  const { result } = renderHook(() => useLiveSubscriptionStatus(cached));
  await act(async () => {});
  expect(result.current.status['anthropic-sub'].status).toBe('invalid');
  expect(result.current.status['xai-sub'].status).toBe('invalid');
  expect(result.current.status.api).toBe(valid);
  expect(cached['anthropic-sub'].status).toBe('valid');
  act(() => result.current.report('anthropic-sub', false));
  vi.mocked(apiGetJson).mockResolvedValue({ available: true });
  vi.mocked(getGrokAuthStatus).mockResolvedValue({ state: 'connected', hasGrant: true, verified: true });
  act(() => window.dispatchEvent(new Event('focus')));
  await waitFor(() => expect(result.current.status['xai-sub'].status).toBe('valid'));
  expect(result.current.status['anthropic-sub'].status).toBe('invalid');
  act(() => result.current.report('anthropic-sub', true));
  expect(result.current.status).toEqual(cached);
});
