import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { SubscriptionQuotaReading } from '../../shared/subscriptionQuota';

const NOW = Date.UTC(2026, 11, 4, 8, 0, 0);

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  apiPost: vi.fn(),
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
  useTabCoreState: () => mocks.tabState,
  useTabCoreStateOptional: () => mocks.tabState,
  useTabApiOptional: () => ({ apiPost: mocks.apiPost }),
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
    mocks.apiPost.mockReset();
    mocks.apiPost.mockResolvedValue({ status: 'refreshed', refreshedAt: NOW });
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

  it('keeps quota labels, reset times and percentages on one line', () => {
    const css = readFileSync(resolve(import.meta.dirname, 'usage-panel.css'), 'utf8');
    const row = css.split('.usage-row {')[1]?.split('}')[0];
    expect(row).not.toContain('overflow-wrap: anywhere');
    expect(row).toContain('white-space: nowrap');
  });

  it.each([ContextUsageIndicator, LauncherQuotaRingIndicator])('switches Antigravity pools for %s', async Indicator => {
    mocks.invoke.mockResolvedValue({ readings: [
      ['gemini-weekly', 91], ['3p-weekly', 69], ['gemini-5h', 2], ['3p-5h', 9],
    ].map(([windowKey, utilization]) => quotaReading({
      provider: 'antigravity', source: 'antigravity-cli', status: 'allowed',
      windowKey: String(windowKey), utilization: Number(utilization),
    })) });
    const view = render(<Indicator quotaProvider="antigravity" quotaModel="claude-opus-5-5" />);
    const trigger = await screen.findByRole('button', { name: /Antigravity/ });
    expect(trigger).toHaveAccessibleName(/Claude .*69%/);
    expect(trigger.querySelector('[data-gauge-arc]')).toHaveAttribute('data-level', 'warning');
    expect(trigger.querySelector('[data-gauge-dot]')).toBeNull();
    fireEvent.click(trigger);
    const rows = () => Array.from(document.querySelectorAll('.usage-quota li'), li => li.textContent);
    expect(rows()).toHaveLength(2);
    expect(rows().every(label => label?.includes('Claude'))).toBe(true);
    expect(document.querySelector('.usage-panel')?.parentElement).toHaveClass('w-[384px]');
    view.rerender(<Indicator quotaProvider="antigravity" quotaModel="neon" />);
    expect(trigger).toHaveAccessibleName(/Gemini .*91%/);
    expect(trigger.querySelector('[data-gauge-dot]')).toBeInTheDocument();
    expect(rows()).toHaveLength(2);
    expect(rows().every(label => label?.includes('Gemini'))).toBe(true);
    for (const quotaModel of ['', 'unknown']) {
      view.rerender(<Indicator quotaProvider="antigravity" quotaModel={quotaModel} />);
      expect(rows().map(label => label?.split(' ')[0])).toEqual(['Gemini', 'Gemini', 'Claude', 'Claude']);
    }
  });

  it('delays hover, bridges the gap, pins until Escape and supports focus', () => {
    render(<ContextUsageIndicator />);
    const button = screen.getByRole('button');
    expect(button).toHaveClass('usage-gauge');
    expect(button.querySelector('[data-gauge-arc]')).toHaveClass('usage-arc');
    fireEvent.mouseEnter(button);
    act(() => vi.advanceTimersByTime(74));
    expect(button).toHaveAttribute('aria-expanded', 'false');
    fireEvent.mouseLeave(button);
    act(() => vi.advanceTimersByTime(180));
    expect(button).toHaveAttribute('aria-expanded', 'false');
    fireEvent.mouseEnter(button);
    act(() => vi.advanceTimersByTime(75));
    const panel = screen.getByRole('region').parentElement!;
    fireEvent.mouseLeave(button);
    fireEvent.mouseEnter(panel);
    act(() => vi.advanceTimersByTime(200));
    expect(button).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(button);
    fireEvent.mouseLeave(panel);
    act(() => vi.advanceTimersByTime(200));
    expect(button).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    fireEvent.focus(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
  });

  it.each([
    [0, 'steady'],
    [2, 'steady'],
    [18, 'steady'],
    [30, 'steady'],
    [30.1, 'steady'],
    [60, 'steady'],
    [60.1, 'warning'],
    [80, 'warning'],
    [80.1, 'critical'],
    [81, 'critical'],
  ] as const)(
    'aligns both bars at %s', async (usedPercent, level) => {
      mocks.tabState.contextUsage = { ...mocks.tabState.contextUsage!, usedPercent };
      mocks.invoke.mockResolvedValue({ readings: [quotaReading({ utilization: usedPercent, status: 'allowed' })] });
      render(<ContextUsageIndicator quotaProvider="claude" />);
      const button = await screen.findByRole('button', { name: /Claude/ });
      expect(!!button.querySelector('[data-gauge-dot]')).toBe(usedPercent > 80);
      if (usedPercent > 80) {
        expect(button).toHaveAttribute('data-high', 'true');
      } else {
        expect(button).not.toHaveAttribute('data-high');
      }
      fireEvent.click(button);
      expect(screen.getAllByRole('region')[0]).toHaveClass('usage-context');
      const bars = document.querySelectorAll('.usage-bar > i');
      expect(bars).toHaveLength(2);
      bars.forEach(bar => {
        expect(bar).toHaveStyle({ minWidth: usedPercent ? '4px' : '0', width: usedPercent + '%' });
        expect(bar.closest('[data-level]')).toHaveAttribute('data-level', level);
      });
    });

  it.each(['zh-CN', 'en-US'])('keeps four %s windows accessible by keyboard including a stale reading', async language => {
    await i18n.changeLanguage(language);
    const windows = ['five_hour', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_overage_included'];
    mocks.invoke.mockResolvedValue({ readings: windows.map((windowKey, i) =>
      quotaReading({ windowKey, resetsAt: i ? NOW + 82_740_000 : NOW - 1, utilization: 100 })
    ) });
    render(<ContextUsageIndicator quotaProvider="claude" onCompact={vi.fn()} onSwitchModel={vi.fn()} />);
    const button = await screen.findByRole('button', { name: /Claude/ });
    act(() => button.focus());
    fireEvent.keyDown(button, { key: 'Tab' });
    const compact = screen.getAllByRole('button')[1];
    expect(compact).toHaveFocus();
    expect(screen.getAllByRole('listitem')).toHaveLength(4);
    expect(document.querySelector('[data-level=stale] strong')).toBeNull();
    fireEvent.keyDown(compact, { key: 'Escape' });
    expect(button).toHaveFocus();
    expect(button).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(button);
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(button);
    fireEvent.mouseDown(document.body);
    expect(button).toHaveAttribute('aria-expanded', 'false');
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

  it('combines tightest quota on outer ring with context center dot and unified 384px white card', async () => {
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

    const trigger = await screen.findByRole('button', { name: /Claude 周额度：77%.*上下文已使用 50%/ });
    fireEvent.mouseEnter(trigger);

    const ctxSection = await screen.findByRole('region', { name: '上下文' });
    expect(within(ctxSection).getByText('128K / 258K')).toBeInTheDocument();
    expect(within(ctxSection).getByText('50%')).toBeInTheDocument();

    const claudeSection = screen.getByRole('region', { name: 'Claude' });
    expect(within(claudeSection).getByText('Claude 额度')).toBeInTheDocument();
    expect(within(claudeSection).getByText('4 天后重置')).toBeInTheDocument();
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
    expect(await screen.findByRole('button', { name: /Claude 周额度：82%/ })).toBeInTheDocument();
  });

  describe('live quota reads', () => {
    const claudeReadings = () => ({
      readings: [quotaReading({ windowKey: 'five_hour', utilization: 59, status: 'allowed', windowMinutes: 300, observedAt: NOW - 16 * 60_000 })],
    });

    it('reads the quota on mount/switch even while closed, on card open, and every minute while open', async () => {
      mocks.invoke.mockResolvedValue(claudeReadings());
      render(<ContextUsageIndicator quotaProvider="claude" />);
      const trigger = await screen.findByRole('button', { name: /Claude 5 小时额度/ });
      // Mounting onto a Claude session triggers an immediate live read even with card closed.
      expect(mocks.apiPost).toHaveBeenCalledTimes(1);
      expect(mocks.apiPost).toHaveBeenCalledWith('/api/subscription-quota/refresh', undefined, expect.anything());
      fireEvent.mouseEnter(trigger);
      await screen.findByRole('region', { name: 'Claude' });
      expect(mocks.apiPost).toHaveBeenCalledTimes(2);
      await act(async () => { vi.advanceTimersByTime(60_000); });
      expect(mocks.apiPost).toHaveBeenCalledTimes(3);
    });

    it('triggers a live refresh when switching from non-subscription (null) back to claude while card stays closed', async () => {
      mocks.invoke.mockResolvedValue(claudeReadings());
      const { rerender } = render(<ContextUsageIndicator quotaProvider={null} />);
      await screen.findByRole('button', { name: /上下文已使用 50%/ });
      expect(mocks.apiPost).not.toHaveBeenCalled();

      rerender(<ContextUsageIndicator quotaProvider="claude" />);
      await screen.findByRole('button', { name: /Claude 5 小时额度/ });
      expect(mocks.apiPost).toHaveBeenCalledTimes(1);
      expect(mocks.apiPost).toHaveBeenCalledWith('/api/subscription-quota/refresh', undefined, expect.anything());
    });

    it('shows a spinner while reading, keeps last good snapshot on failure, and never shows usedUp', async () => {
      let resolve!: (value: unknown) => void;
      mocks.apiPost.mockImplementation(() => new Promise(r => { resolve = r; }));
      mocks.invoke.mockResolvedValue(claudeReadings());
      const { container } = render(<ContextUsageIndicator quotaProvider="claude" />);
      fireEvent.mouseEnter(await screen.findByRole('button', { name: /Claude 5 小时额度/ }));
      await screen.findByRole('region', { name: 'Claude' });
      expect(container.ownerDocument.querySelector('[data-quota-refreshing]')).not.toBeNull();
      await act(async () => { resolve({ status: 'failed', refreshedAt: null }); });
      expect(await screen.findByRole('status')).toHaveTextContent(/实时读取失败 · \d+ 分钟前读取/);
      // Existing 59% snapshot remains visible and is never wiped or misreported as usedUp.
      expect(screen.getByText(/59%/)).toBeInTheDocument();
      expect(screen.queryByText(/已用完/)).toBeNull();
      expect(container.ownerDocument.querySelector('[data-quota-refreshing]')).toBeNull();
    });

    it('does not read live for a Session without a subscription', async () => {
      render(<ContextUsageIndicator />);
      fireEvent.mouseEnter(await screen.findByRole('button'));
      await screen.findByRole('region', { name: '上下文' });
      expect(mocks.apiPost).not.toHaveBeenCalled();
    });

    it('reads Antigravity quota through the Rust agy CLI command and surfaces the exhausted third-party bucket', async () => {
      const antigravityReadings = () => ({
        readings: [
          quotaReading({
            provider: 'antigravity',
            source: 'antigravity-cli',
            windowKey: 'gemini-weekly',
            windowMinutes: 10_080,
            utilization: 16,
            status: 'allowed',
            resetsAt: NOW + 3 * 24 * 60 * 60_000,
          }),
          quotaReading({
            provider: 'antigravity', source: 'antigravity-cli', windowKey: 'gemini-5h',
            utilization: 2, status: 'allowed', windowMinutes: 300, resetsAt: null,
          }),
          quotaReading({
            provider: 'antigravity', source: 'antigravity-cli', windowKey: '3p-weekly',
            utilization: 100, status: 'rejected', windowMinutes: 10_080, resetsAt: null,
          }),
        ],
      });
      let refreshCalls = 0;
      mocks.invoke.mockImplementation(async (cmd: string) => {
        if (cmd === 'cmd_refresh_antigravity_quota') {
          refreshCalls += 1;
          return { status: 'refreshed', refreshedAt: NOW };
        }
        if (cmd === 'cmd_subscription_quota_state') return antigravityReadings();
        return undefined;
      });

      render(<ContextUsageIndicator quotaProvider="antigravity" />);
      const trigger = await screen.findByRole('button', { name: /Antigravity Claude \/ GPT .*100%/ });
      expect(refreshCalls).toBe(1);
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_refresh_antigravity_quota');
      expect(mocks.apiPost).not.toHaveBeenCalled();

      fireEvent.mouseEnter(trigger);
      const section = await screen.findByRole('region', { name: 'Antigravity' });
      expect(refreshCalls).toBe(2);
      expect(within(section).getByText('Antigravity 额度')).toBeInTheDocument();
      expect(within(section).getByText('3 天后重置')).toBeInTheDocument();

      expect(within(section).getByText('Gemini · 5 小时额度')).toBeInTheDocument();
      expect(within(section).getByText('2%')).toBeInTheDocument();
      expect(within(section).getByText('100%')).toBeInTheDocument();
      expect(within(section).getByText('16%')).toBeInTheDocument();
      expect(section.querySelector('.usage-bar')).toBeInTheDocument();

      await act(async () => { vi.advanceTimersByTime(60_000); });
      expect(refreshCalls).toBe(3);
    });

    it('keeps Antigravity readings and shows the live failure status when the CLI refresh fails', async () => {
      mocks.invoke.mockImplementation(async (cmd: string) => {
        if (cmd === 'cmd_refresh_antigravity_quota') return { status: 'failed', refreshedAt: null };
        if (cmd === 'cmd_subscription_quota_state') {
          return {
            readings: [
              quotaReading({
                provider: 'antigravity',
                source: 'antigravity-cli',
                windowKey: 'gemini-5h',
                windowMinutes: 300,
                utilization: 35,
                status: 'allowed',
                observedAt: NOW - 4 * 60_000,
              }),
            ],
          };
        }
        return undefined;
      });

      render(<ContextUsageIndicator quotaProvider="antigravity" />);
      fireEvent.mouseEnter(await screen.findByRole('button', { name: /Antigravity Gemini · 5 小时额度：35%/ }));
      await screen.findByRole('region', { name: 'Antigravity' });
      expect(await screen.findByRole('status')).toHaveTextContent(/实时读取失败 · \d+ 分钟前读取/);
      expect(screen.getByText(/35%/)).toBeInTheDocument();
      expect(screen.queryByText(/已用完/)).toBeNull();
    });
  });

  it.each([
    [78, 30, 'warning', 'steady'],
    [95, 34, 'critical', 'steady'],
    [20, 88, 'steady', 'critical'],
    [50, 81, 'steady', 'critical'],
    [60.1, 80, 'warning', 'warning'],
    [80.1, 50, 'critical', 'steady'],
    [74, 85, 'warning', 'critical'],
    [75, 90, 'warning', 'critical'],
    [90, 30, 'critical', 'steady'],
  ] as const)('colors the gauge by quota %i and keeps context %i independent in the popover', async (utilization, usedPercent, quotaLevel, contextLevel) => {
    mocks.tabState.contextUsage = { ...mocks.tabState.contextUsage!, usedPercent };
    mocks.invoke.mockResolvedValue({ readings: [quotaReading({ utilization, status: 'allowed' })] });
    render(<ContextUsageIndicator quotaProvider="claude" />);
    const button = await screen.findByRole('button', { name: /Claude/ });
    for (const part of ['arc', 'needle', 'hub']) {
      expect(button.querySelector('[data-gauge-' + part + ']')).toHaveAttribute('data-level', quotaLevel);
    }
    const dial = button.querySelector('g.usage-dial');
    const hub = button.querySelector('[data-gauge-hub]');
    expect(dial).not.toBeNull();
    expect(hub).toHaveClass('usage-hub');
    expect(dial?.contains(hub)).toBe(false);
    const dot = button.querySelector('[data-gauge-dot]');
    if (utilization > 80 || usedPercent > 80) {
      expect(dot).toHaveAttribute('fill', 'var(--usage-critical)');
      expect(button).toHaveAttribute('data-high', 'true');
    } else {
      expect(dot).toBeNull();
      expect(button).not.toHaveAttribute('data-high');
    }
    expect(button.querySelector('[data-gauge-track]')).toHaveAttribute('stroke', 'var(--usage-gauge-track)');
    fireEvent.click(button);
    for (const [selector, level] of [['.usage-context', contextLevel], ['.usage-quota li', quotaLevel]]) {
      const row = document.querySelector(selector!);
      expect(row).toHaveAttribute('data-level', level);
      expect(row?.querySelector('strong')).toBeInTheDocument();
      expect(row?.querySelector('.usage-bar i')).toBeInTheDocument();
    }
  });

  it.each([
    [18, 'steady'],
    [30, 'steady'],
    [30.1, 'steady'],
    [60, 'steady'],
    [60.1, 'warning'],
    [80, 'warning'],
    [80.1, 'critical'],
    [81, 'critical'],
  ] as const)(
    'colors the whole gauge by context %i without a subscription',
    (usedPercent, level) => {
      mocks.tabState.contextUsage = { ...mocks.tabState.contextUsage!, usedPercent };
      render(<ContextUsageIndicator />);
      const button = screen.getByRole('button');
      for (const part of ['arc', 'needle', 'hub']) {
        expect(button.querySelector('[data-gauge-' + part + ']')).toHaveAttribute('data-level', level);
      }
      if (usedPercent > 80) {
        expect(button).toHaveAttribute('data-high', 'true');
      } else {
        expect(button).not.toHaveAttribute('data-high');
      }
    },
  );

  describe('speedometer gauge geometry and states', () => {
    it('renders open 250-degree arc and needle in normal, warning, and critical dual-metric states', async () => {
      // 1. Normal: quota 30% (allowed) + context 25% (normal)
      mocks.tabState.contextUsage = {
        contextTokens: 64_500,
        contextWindow: 258_000,
        usedPercent: 25,
        source: 'codex',
        windowSource: 'runtime',
      };
      mocks.invoke.mockResolvedValue({
        readings: [quotaReading({ utilization: 30, status: 'allowed' })],
      });
      const first = render(<ContextUsageIndicator quotaProvider="claude" />);
      const normalBtn = await screen.findByRole('button', { name: /Claude 周额度：30%/ });
      expect(normalBtn.querySelector('[data-gauge="speedometer"]')).not.toBeNull();
      expect(normalBtn.querySelector('[data-gauge-track]')).not.toBeNull();
      expect(normalBtn.querySelector('[data-gauge-arc]')?.getAttribute('stroke')).toBe('currentColor');
      expect(normalBtn.querySelector('[data-gauge-needle]')?.getAttribute('stroke')).toBe('currentColor');
      expect(normalBtn.querySelector('[data-gauge-hub]')?.getAttribute('fill')).toBe('currentColor');
      first.unmount();

      // 2. Critical: quota 82% (critical) + context 80% (warning)
      mocks.tabState.contextUsage = {
        contextTokens: 206_400,
        contextWindow: 258_000,
        usedPercent: 80,
        source: 'codex',
        windowSource: 'runtime',
      };
      mocks.invoke.mockResolvedValue({
        readings: [quotaReading({ utilization: 82, status: 'warning' })],
      });
      const second = render(<ContextUsageIndicator quotaProvider="claude" />);
      const warnBtn = await screen.findByRole('button', { name: /Claude 周额度：82%/ });
      expect(warnBtn.querySelector('[data-gauge-arc]')?.getAttribute('stroke')).toBe('currentColor');
      expect(warnBtn.querySelector('[data-gauge-needle]')?.getAttribute('stroke')).toBe('currentColor');
      second.unmount();

      // 3. Critical / exhausted: quota 100% (rejected) + context 95% (critical)
      mocks.tabState.contextUsage = {
        contextTokens: 245_100,
        contextWindow: 258_000,
        usedPercent: 95,
        source: 'codex',
        windowSource: 'runtime',
      };
      mocks.invoke.mockResolvedValue({
        readings: [quotaReading({ utilization: 100, status: 'rejected' })],
      });
      render(<ContextUsageIndicator quotaProvider="claude" />);
      const critBtn = await screen.findByRole('button', { name: /Claude 周额度：100%/ });
      const critArc = critBtn.querySelector('[data-gauge-arc]');
      expect(critArc?.getAttribute('stroke')).toBe('currentColor');
      expect(Number(critArc?.getAttribute('stroke-dashoffset'))).toBeCloseTo(0, 4);
      expect(critBtn.querySelector('[data-gauge-needle]')?.getAttribute('stroke')).toBe('currentColor');
    });

    it('rotates the needle tip smoothly across 0%, 50%, and 100% for context-only sessions', () => {
      const readTip = (usedPercent: number) => {
        mocks.tabState.contextUsage = {
          contextTokens: Math.round((usedPercent / 100) * 200_000),
          contextWindow: 200_000,
          usedPercent,
          source: 'codex',
          windowSource: 'runtime',
        };
        const view = render(<ContextUsageIndicator />);
        const btn = screen.getByRole('button', { name: `上下文已使用 ${usedPercent}%` });
        const needle = btn.querySelector('[data-gauge-needle]');
        expect(needle).toHaveClass('usage-needle');
        expect(needle).toHaveAttribute('x1', '12');
        expect(needle).toHaveAttribute('y1', '13');
        expect(needle).toHaveAttribute('x2', '12');
        expect(needle).toHaveAttribute('y2', '7.8');
        const angle = needle?.getAttribute('data-needle-angle');
        expect(needle).toHaveStyle({ '--needle-angle': angle + 'deg' });
        const stroke = needle?.getAttribute('stroke');
        const arc = btn.querySelector('[data-gauge-arc]');
        const arcStroke = arc?.getAttribute('stroke') ?? null;
        view.unmount();
        return { angle, stroke, arcStroke };
      };

      const atZero = readTip(0);
      const atHalf = readTip(50);
      const atFull = readTip(100);

      // Single-metric context-only matches outer arc semantic color.
      expect(atZero.arcStroke).toBeNull();
      expect(atZero.stroke).toBe('currentColor');
      expect(atHalf.arcStroke).toBe('currentColor');
      expect(atHalf.stroke).toBe('currentColor');
      expect(atFull.arcStroke).toBe('currentColor');
      expect(atFull.stroke).toBe('currentColor');

      // 0% points bottom-left (-125°), 50% points straight up (0°), 100% points bottom-right (+125°).
      expect(atZero.angle).toBe('-125');
      expect(atHalf.angle).toBe('0');
      expect(atFull.angle).toBe('125');
    });

    it('sweeps around the hub on hover, keyboard focus and expansion unless motion is reduced', () => {
      const css = readFileSync(resolve(import.meta.dirname, 'usage-panel.css'), 'utf8');
      const [normal, reduced] = css.split('@media (prefers-reduced-motion: reduce)');
      const selector = '.usage-gauge:is(:hover, :focus-visible, [aria-expanded=true]) .usage-needle';
      expect(normal).toContain(selector);
      expect(normal).toContain('transform-origin: 12px 13px');
      expect(normal).toContain('transition: transform 280ms');
      expect(normal).toContain('animation: usage-needle-sweep 340ms');
      expect(normal).toContain('@keyframes usage-needle-sweep');
      expect(normal).toContain('rotate(min(125deg, calc(var(--needle-angle) + 18deg)))');
      expect(reduced).toContain(selector);
      expect(reduced).toContain('animation: none; transition: none');
      expect(normal).toContain('.usage-gauge:not([data-high])');
      expect(normal).toContain('--veil: 0.32');
      expect(normal).toContain('--dur: 200ms');
      expect(normal).toContain('@media (prefers-contrast: more)');
      expect(reduced).toContain('.usage-dial');
      expect(reduced).toContain('.usage-gauge .usage-hub');
    });

    it('renders matching arc and needle for quota-only LauncherQuotaRingIndicator', async () => {
      mocks.invoke.mockResolvedValue({
        readings: [quotaReading({ utilization: 82, status: 'warning' })],
      });
      render(<LauncherQuotaRingIndicator quotaProvider="claude" />);
      const btn = await screen.findByRole('button', { name: /Claude 周额度：82%/ });
      const arc = btn.querySelector('[data-gauge-arc]');
      const needle = btn.querySelector('[data-gauge-needle]');
      const hub = btn.querySelector('[data-gauge-hub]');

      expect(btn.querySelector('[data-gauge="speedometer"]')).not.toBeNull();
      expect(arc?.getAttribute('stroke')).toBe('currentColor');
      expect(needle?.getAttribute('stroke')).toBe('currentColor');
      expect(hub?.getAttribute('fill')).toBe('currentColor');
      expect(needle).toHaveAttribute('data-needle-angle', '80');
    });

    it('never leaks rejected Claude quota into non-subscription (DeepSeek / API) sessions', async () => {
      mocks.invoke.mockResolvedValue({
        readings: [
          quotaReading({
            provider: 'claude',
            windowKey: 'five_hour',
            utilization: 100,
            status: 'rejected',
            resetsAt: Date.now() + 60 * 60_000,
          }),
        ],
      });

      render(<ContextUsageIndicator quotaProvider={null} />);
      const btn = await screen.findByRole('button', { name: /上下文已使用 50%/ });
      expect(btn.getAttribute('aria-label')).not.toMatch(/Claude|已用完/);

      fireEvent.click(btn);
      expect(await screen.findByText('128K / 258K')).toBeInTheDocument();
      expect(screen.queryByText(/Claude 额度/)).toBeNull();
      expect(screen.queryByText(/已用完/)).toBeNull();
      expect(mocks.apiPost).not.toHaveBeenCalled();
    });
  });
});
