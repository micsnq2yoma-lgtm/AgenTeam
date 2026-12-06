import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { SubscriptionQuotaReading } from '../../shared/subscriptionQuota';

const NOW = Date.UTC(2026, 11, 4, 8, 0, 0);

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listener: undefined as undefined | ((event: { payload: unknown }) => void),
  tabState: {
    isLoading: false,
    contextUsage: {
      contextTokens: 128_000,
      contextWindow: 258_000,
      usedPercent: 49.6,
      source: 'codex' as const,
      windowSource: 'runtime' as const,
    } as {
      contextTokens: number;
      contextWindow: number;
      usedPercent: number;
      source: 'codex';
      windowSource: 'runtime';
    } | null,
  },
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: async (_event: string, listener: (event: { payload: unknown }) => void) => {
    mocks.listener = listener;
    return { unlisten: vi.fn(), isRegistered: () => true };
  },
}));
vi.mock('@/context/TabContext', () => ({
  useTabState: () => mocks.tabState,
  useTabStateOptional: () => mocks.tabState,
}));

import ContextUsageIndicator, { LauncherQuotaRingIndicator } from './ContextUsageIndicator';

function quotaReading(over: Partial<SubscriptionQuotaReading>): SubscriptionQuotaReading {
  return {
    provider: 'claude',
    windowKey: 'seven_day',
    utilization: 77,
    resetsAt: NOW + 4 * 24 * 60 * 60_000,
    status: 'warning',
    windowMinutes: 10_080,
    observedAt: NOW - 2 * 60_000,
    source: 'claude-sdk',
    ...over,
  };
}

describe('ContextUsageIndicator (unified single ring + white card)', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ now: NOW, shouldAdvanceTime: true });
    await i18n.changeLanguage('zh-CN');
    mocks.invoke.mockReset();
    mocks.invoke.mockResolvedValue({ readings: [] });
    mocks.listener = undefined;
    mocks.tabState.isLoading = false;
    mocks.tabState.contextUsage = {
      contextTokens: 128_000,
      contextWindow: 258_000,
      usedPercent: 49.6,
      source: 'codex',
      windowSource: 'runtime',
    };
  });

  it('shows the injected compact action for context-only sessions without circular background fill', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const onCompact = vi.fn();
    render(<ContextUsageIndicator onCompact={onCompact} />);

    const trigger = screen.getByRole('button', { name: '上下文已使用 50%' });
    expect(trigger.className).toContain('bg-transparent');
    expect(trigger.className).toContain('border-0');

    fireEvent.mouseEnter(trigger);
    const compact = await screen.findByRole('button', { name: '压缩' });
    await user.click(compact);

    expect(onCompact).toHaveBeenCalledOnce();
  });

  it('keeps the compact action hidden when the owning runtime does not inject it', () => {
    render(<ContextUsageIndicator />);

    fireEvent.mouseEnter(screen.getByRole('button', { name: '上下文已使用 50%' }));
    expect(screen.queryByRole('button', { name: '压缩' })).not.toBeInTheDocument();
  });

  it('combines tightest quota on outer ring with context center dot and unified 312px white card', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const onSwitchModel = vi.fn();
    const onCompact = vi.fn();
    mocks.invoke.mockResolvedValue({
      readings: [
        quotaReading({ windowKey: 'five_hour', utilization: 59, status: 'allowed', windowMinutes: 300, resetsAt: NOW + 2 * 60 * 60_000 }),
        quotaReading({ windowKey: 'seven_day', utilization: 77, status: 'warning', windowMinutes: 10_080 }),
        quotaReading({ provider: 'codex', windowKey: 'codex:secondary', utilization: 18, status: 'allowed', source: 'codex', windowMinutes: 10_080 }),
      ],
    });

    render(
      <ContextUsageIndicator
        quotaProvider="claude"
        onCompact={onCompact}
        onSwitchModel={onSwitchModel}
      />,
    );

    const trigger = await screen.findByRole('button', { name: /Claude 每周额度：77%.*上下文已使用 50%/ });
    fireEvent.mouseEnter(trigger);

    const ctxSection = await screen.findByRole('region', { name: '上下文' });
    expect(within(ctxSection).getByText('128K / 258K')).toBeInTheDocument();
    expect(within(ctxSection).getByText('50%')).toBeInTheDocument();

    const claudeSection = screen.getByRole('region', { name: 'Claude' });
    expect(within(claudeSection).getByText('Claude 额度')).toBeInTheDocument();
    expect(within(claudeSection).getByText('77% · 4 天后重置')).toBeInTheDocument();
    // Other subscriptions are not summarised in this session's panel.
    expect(screen.queryByText(/Codex/)).not.toBeInTheDocument();
    expect(screen.queryByText('18%')).not.toBeInTheDocument();
    expect(screen.queryByText('2 分钟前读取')).not.toBeInTheDocument();

    const documentClick = vi.fn();
    document.addEventListener('click', documentClick);
    try {
      await user.click(within(claudeSection).getByRole('button', { name: '换模型' }));
      expect(onSwitchModel).toHaveBeenCalledOnce();
      expect(documentClick).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('click', documentClick);
    }
  });

  it('renders nothing when neither context usage nor session quota readings exist', async () => {
    mocks.tabState.contextUsage = null;
    render(<ContextUsageIndicator quotaProvider="codex" />);
    await act(async () => {});
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('supports LauncherQuotaRingIndicator without TabContext', async () => {
    mocks.invoke.mockResolvedValue({
      readings: [quotaReading({ utilization: 82, status: 'warning' })],
    });
    render(<LauncherQuotaRingIndicator quotaProvider="claude" />);
    expect(await screen.findByRole('button', { name: /Claude 每周额度：82%/ })).toBeInTheDocument();
  });
});
