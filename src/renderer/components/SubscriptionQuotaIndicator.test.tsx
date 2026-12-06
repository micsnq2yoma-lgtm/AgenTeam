import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { SubscriptionQuotaReading } from '../../shared/subscriptionQuota';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listener: undefined as undefined | ((event: { payload: unknown }) => void),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: async (_event: string, listener: (event: { payload: unknown }) => void) => {
    mocks.listener = listener;
    return { unlisten: vi.fn(), isRegistered: () => true };
  },
}));

import SubscriptionQuotaIndicator, { SubscriptionQuotaNotice, SubscriptionQuotaPanel } from './SubscriptionQuotaIndicator';

const NOW = Date.UTC(2026, 11, 2, 8, 0, 0);

function reading(over: Partial<SubscriptionQuotaReading>): SubscriptionQuotaReading {
  return {
    provider: 'claude',
    windowKey: 'five_hour',
    utilization: 62,
    resetsAt: NOW + (2 * 60 + 14) * 60_000,
    status: 'allowed',
    windowMinutes: 300,
    observedAt: NOW - 3 * 60_000,
    source: 'claude-sdk',
    ...over,
  };
}

describe('subscription quota UI', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ now: NOW, shouldAdvanceTime: true });
    mocks.invoke.mockReset();
    mocks.listener = undefined;
    await i18n.changeLanguage('zh-CN');
  });

  it('shows the tightest window of the session plan and nothing for a plan without readings', async () => {
    mocks.invoke.mockResolvedValue({
      readings: [reading({}), reading({ windowKey: 'seven_day', utilization: 30, windowMinutes: 10_080 })],
    });
    const { unmount } = render(<SubscriptionQuotaIndicator provider="claude" />);
    const chip = await screen.findByRole('button', { name: /Claude 5 小时额度：62%/ });
    expect(chip).toHaveTextContent('5h62%');
    unmount();

    render(<SubscriptionQuotaIndicator provider="codex" />);
    await act(async () => {});
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('lists every plan tightest first, with reset time and reading age', () => {
    render(
      <SubscriptionQuotaPanel
        now={NOW}
        readings={[
          reading({}),
          reading({ provider: 'codex', windowKey: 'codex:primary', utilization: 91, source: 'codex' }),
          reading({ windowKey: 'seven_day_opus', utilization: 100, resetsAt: NOW - 1000, windowMinutes: 10_080 }),
        ]}
      />,
    );
    const sections = screen.getAllByRole('region');
    expect(sections.map(section => section.getAttribute('aria-label'))).toEqual(['Codex', 'Claude']);
    const claude = within(sections[1]);
    expect(claude.getByText('62% · 2 小时 14 分后重置')).toBeInTheDocument();
    // A window that already reset is not shown as full.
    expect(claude.getByText('已重置，等待新读数')).toBeInTheDocument();
    expect(claude.getByText('3 分钟前读取')).toBeInTheDocument();
  });

  it('warns at 80%, lets the user switch model or dismiss, and returns when the window escalates', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const onSwitchModel = vi.fn();
    const documentClick = vi.fn();
    document.addEventListener('click', documentClick);
    try {
      mocks.invoke.mockResolvedValue({ readings: [reading({ utilization: 85, status: 'warning' })] });
      render(<SubscriptionQuotaNotice provider="claude" onSwitchModel={onSwitchModel} />);
      expect(await screen.findByRole('status')).toHaveTextContent('Claude 5 小时额度已用 85%，2 小时 14 分后重置。');
      await user.click(screen.getByRole('button', { name: '切换模型' }));
      expect(onSwitchModel).toHaveBeenCalledOnce();
      expect(documentClick).not.toHaveBeenCalled();

      await user.click(screen.getByRole('button', { name: '关闭额度提醒' }));
      expect(screen.queryByRole('status')).not.toBeInTheDocument();

      act(() => mocks.listener?.({ payload: { readings: [reading({ utilization: 100, status: 'rejected', observedAt: NOW })] } }));
      expect(screen.getByRole('status')).toHaveTextContent('已用完');
    } finally {
      document.removeEventListener('click', documentClick);
    }
  });

  it('stays quiet below the warning level', async () => {
    mocks.invoke.mockResolvedValue({ readings: [reading({ utilization: 40 })] });
    render(<SubscriptionQuotaNotice provider="claude" />);
    await act(async () => {});
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('renders Antigravity provider and Gemini / 3P window labels cleanly', () => {
    render(
      <SubscriptionQuotaPanel
        now={NOW}
        readings={[
          reading({
            provider: 'antigravity',
            windowKey: 'gemini-5h',
            utilization: 35,
            resetsAt: null,
            status: 'allowed',
            windowMinutes: 300,
            source: 'antigravity-cli',
          }),
          reading({
            provider: 'antigravity',
            windowKey: '3p-weekly',
            utilization: 85,
            resetsAt: NOW + 24 * 60 * 60_000,
            status: 'warning',
            windowMinutes: 10_080,
            source: 'antigravity-cli',
          }),
        ]}
      />,
    );
    const section = screen.getByRole('region', { name: 'Antigravity' });
    expect(within(section).getByText('Gemini · 5 小时额度')).toBeInTheDocument();
    expect(within(section).getByText('Claude / GPT · 每周额度')).toBeInTheDocument();
    expect(within(section).getByText('35%')).toBeInTheDocument();
  });

  it('ignores 1970-01-01 sentinel resetsAt and renders clean notice when resetsAt is null', async () => {
    mocks.invoke.mockResolvedValue({
      readings: [
        reading({
          provider: 'antigravity',
          windowKey: 'gemini-5h',
          utilization: 100,
          resetsAt: 0,
          status: 'rejected',
          windowMinutes: 300,
          source: 'antigravity-cli',
        }),
      ],
    });
    render(
      <>
        <SubscriptionQuotaPanel
          now={NOW}
          readings={[
            reading({
              provider: 'antigravity',
              windowKey: 'gemini-5h',
              utilization: 40,
              resetsAt: 0,
              status: 'allowed',
              windowMinutes: 300,
              source: 'antigravity-cli',
            }),
          ]}
        />
        <SubscriptionQuotaNotice provider="antigravity" onSwitchModel={vi.fn()} />
      </>,
    );
    expect(screen.getByText('40%')).toBeInTheDocument();
    expect(screen.queryByText(/1970/)).not.toBeInTheDocument();
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('Antigravity Gemini · 5 小时额度已用完。');
    expect(status).not.toHaveTextContent('1970');
  });
});
