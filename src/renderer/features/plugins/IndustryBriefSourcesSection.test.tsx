import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import type { BriefSourceProvider } from '@/config/services/briefSourcesService';
import { IndustryBriefSourcesSection } from './IndustryBriefSourcesSection';

const mocks = vi.hoisted(() => ({
  getBriefSources: vi.fn(),
  connectBriefSource: vi.fn(),
  testBriefSource: vi.fn(),
  setBriefSourceBudget: vi.fn(),
  disconnectBriefSource: vi.fn(),
  openExternal: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@/config/services/briefSourcesService', () => ({
  getBriefSources: (...a: unknown[]) => mocks.getBriefSources(...a),
  connectBriefSource: (...a: unknown[]) => mocks.connectBriefSource(...a),
  testBriefSource: (...a: unknown[]) => mocks.testBriefSource(...a),
  setBriefSourceBudget: (...a: unknown[]) => mocks.setBriefSourceBudget(...a),
  disconnectBriefSource: (...a: unknown[]) => mocks.disconnectBriefSource(...a),
}));

vi.mock('@/utils/openExternal', () => ({ openExternal: (...a: unknown[]) => mocks.openExternal(...a) }));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({ success: vi.fn(), error: mocks.toastError, warning: vi.fn(), info: vi.fn() }),
}));

function provider(overrides: Partial<BriefSourceProvider>): BriefSourceProvider {
  return {
    id: 'tikhub',
    name: 'TikHub',
    platforms: ['xiaohongshu', 'wechat'],
    signupUrl: 'https://user.tikhub.io',
    connected: false,
    dailyBudget: 100,
    usedToday: 0,
    ...overrides,
  };
}

beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockReset();
});

describe('IndustryBriefSourcesSection', () => {
  it('lists providers with their platforms and connection state', async () => {
    mocks.getBriefSources.mockResolvedValue({
      providers: [
        provider({}),
        provider({ id: 'twitterapi', name: 'twitterapi.io', platforms: ['x'], connected: true, usedToday: 3, dailyBudget: 50 }),
      ],
    });
    render(<IndustryBriefSourcesSection />);
    const tikhub = await screen.findByText('TikHub');
    const row = tikhub.closest('[data-brief-source]') as HTMLElement;
    expect(within(row).getByText('小红书 · 公众号')).toBeTruthy();
    expect(within(row).getByText('连接')).toBeTruthy();
    const x = screen.getByText('twitterapi.io').closest('[data-brief-source]') as HTMLElement;
    expect(within(x).getByText('3/50')).toBeTruthy();
    expect(screen.getByText('1/2')).toBeTruthy();
  });

  it('connects with a key and never keeps the key in the form', async () => {
    mocks.getBriefSources.mockResolvedValue({ providers: [provider({})] });
    mocks.connectBriefSource.mockResolvedValue({ providers: [provider({ connected: true, lastCheck: { at: 'x', ok: true, balance: '9.5' } })] });
    render(<IndustryBriefSourcesSection />);
    fireEvent.click(await screen.findByText('TikHub'));
    const input = screen.getByLabelText('TikHub API Key') as HTMLInputElement;
    expect(input.type).toBe('password');
    fireEvent.change(input, { target: { value: 'sk-secret' } });
    fireEvent.click(screen.getByRole('button', { name: '连接' }));
    await waitFor(() => expect(mocks.connectBriefSource).toHaveBeenCalledWith('tikhub', 'sk-secret'));
    expect(await screen.findByText('余额 9.5')).toBeTruthy();
    expect(screen.queryByDisplayValue('sk-secret')).toBeNull();
  });

  it('maps provider error codes to short messages', async () => {
    mocks.getBriefSources.mockResolvedValue({ providers: [provider({})] });
    mocks.connectBriefSource.mockRejectedValue('credential_invalid');
    render(<IndustryBriefSourcesSection />);
    fireEvent.click(await screen.findByText('TikHub'));
    fireEvent.change(screen.getByLabelText('TikHub API Key'), { target: { value: 'bad' } });
    fireEvent.click(screen.getByRole('button', { name: '连接' }));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('Key 无效或已过期'));
  });

  it('opens the provider site, saves a budget, tests and disconnects', async () => {
    const connected = provider({ connected: true, usedToday: 1 });
    mocks.getBriefSources.mockResolvedValue({ providers: [provider({ id: 'brave', name: 'Brave Search', platforms: ['news'], signupUrl: 'https://api-dashboard.search.brave.com' }), connected] });
    mocks.setBriefSourceBudget.mockResolvedValue({ providers: [{ ...connected, dailyBudget: 20 }] });
    mocks.testBriefSource.mockResolvedValue({ providers: [{ ...connected, dailyBudget: 20 }] });
    mocks.disconnectBriefSource.mockResolvedValue({ providers: [provider({})] });
    render(<IndustryBriefSourcesSection />);

    fireEvent.click(await screen.findByText('Brave Search'));
    fireEvent.click(screen.getByRole('button', { name: '获取 Brave Search Key' }));
    expect(mocks.openExternal).toHaveBeenCalledWith('https://api-dashboard.search.brave.com');

    fireEvent.click(screen.getByText('TikHub'));
    fireEvent.change(screen.getByLabelText('每日上限'), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(mocks.setBriefSourceBudget).toHaveBeenCalledWith('tikhub', 20));
    fireEvent.click(screen.getByRole('button', { name: '测试' }));
    await waitFor(() => expect(mocks.testBriefSource).toHaveBeenCalledWith('tikhub'));
    fireEvent.click(screen.getByRole('button', { name: '断开' }));
    await waitFor(() => expect(mocks.disconnectBriefSource).toHaveBeenCalledWith('tikhub'));
  });
});
