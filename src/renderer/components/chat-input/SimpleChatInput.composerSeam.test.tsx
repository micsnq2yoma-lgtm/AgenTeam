import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import SimpleChatInput from './SimpleChatInput';
import { clearAllComposerDrafts } from './composerDraftStore';
import type { QuotedMessageReference } from '../../../shared/quotedMessage';

vi.mock('@/context/ImagePreviewContext', () => ({
  useImagePreview: () => ({ openPreview: vi.fn() }),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

vi.mock('@/context/TabContext', () => ({
  useTabStateOptional: () => null,
  useTabCoreStateOptional: () => null,
  useTabStreamingStore: () => null,
  useTabApiOptional: () => null,
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  }),
  useToastOptional: () => null,
}));

vi.mock('@/config/useConfigData', () => ({
  useConfigData: () => ({
    config: {
      chatSendShortcut: 'enter',
      defaultProviderId: null,
      providers: [],
    },
    providers: [],
    apiKeys: {},
    projects: [],
    updateConfig: vi.fn(),
  }),
}));

vi.mock('@/config/ConfigContext', () => ({
  useConfig: () => ({
    config: {
      chatSendShortcut: 'enter',
      defaultProviderId: null,
      providers: [],
    },
    providers: [],
    apiKeys: {},
    projects: [],
    updateConfig: vi.fn(),
  }),
  useConfigOptional: () => null,
}));

const QUOTED: QuotedMessageReference = {
  messageId: 'asst-quote-seam-1',
  role: 'assistant',
  author: '官方负责人',
  preview: '下周二前把定时任务状态栏的衔接问题修掉。',
};

const RUNNING_CRON_TASK = {
  status: 'running' as const,
  intervalMinutes: 5,
  executionCount: 2,
  nextExecutionAt: '2026-12-25T14:30:00.000Z',
};

function renderComposer(extra: Partial<React.ComponentProps<typeof SimpleChatInput>> = {}) {
  return render(
    <SimpleChatInput
      onSend={vi.fn(() => true)}
      isLoading={false}
      providerAvailable={true}
      onClearQuotedMessage={vi.fn()}
      {...extra}
    />,
  );
}

function getSurface(container: HTMLElement): HTMLElement {
  const surface = container.querySelector<HTMLElement>('.composer-surface');
  expect(surface).not.toBeNull();
  return surface!;
}

/**
 * Regression guard for the "引用后中间断开" seam: when a status bar sits on top
 * of the composer, ComposerFrame drops its top border/radius (`border-t-0
 * rounded-t-none`) so both pieces read as one card. The surface must then
 * establish its own block formatting context (`flow-root`); otherwise the
 * quote bar's top margin collapses out through the borderless surface and
 * pushes the whole card down, reopening a gap under the status bar.
 */
describe('SimpleChatInput composer top seam', () => {
  beforeEach(async () => {
    clearAllComposerDrafts();
    await i18n.changeLanguage('zh-CN');
  });

  it('仅引用：self-contained composer keeps its margin inside the surface', () => {
    const { container } = renderComposer({ quotedMessage: QUOTED });

    const surface = getSurface(container);
    expect(surface).toHaveClass('rounded-[var(--radius-composer)]');
    expect(surface).toHaveClass('flow-root');
    expect(surface.previousElementSibling).toBeNull();

    const quoteBar = surface.querySelector<HTMLElement>('[data-testid="composer-quote-bar"]');
    expect(quoteBar).not.toBeNull();
    expect(quoteBar).toHaveClass('mt-3');
    expect(surface).toContainElement(quoteBar!);
  });

  it('仅定时任务运行横幅：status bar and composer form one continuous card', () => {
    const { container, getByText } = renderComposer({ cronTask: RUNNING_CRON_TASK });

    const surface = getSurface(container);
    const statusBar = surface.previousElementSibling as HTMLElement | null;
    expect(statusBar).not.toBeNull();
    expect(statusBar).toContainElement(getByText('定时任务运行中'));
    expect(statusBar).toHaveClass('composer-status-bar', 'rounded-t-lg', 'border-b-0');
    expect(statusBar!.nextElementSibling).toBe(surface);

    expect(surface).toHaveClass('flow-root', 'rounded-t-none', 'border-t-0');
    expect(container.querySelector('[data-testid="composer-quote-bar"]')).toBeNull();
  });

  it('定时任务运行横幅 + 引用：quote margin stays inside the attached surface', () => {
    const { container, getByText } = renderComposer({
      cronTask: RUNNING_CRON_TASK,
      quotedMessage: QUOTED,
    });

    const surface = getSurface(container);
    const statusBar = surface.previousElementSibling as HTMLElement | null;
    expect(statusBar).toHaveClass('composer-status-bar', 'rounded-t-lg', 'border-b-0');
    expect(statusBar).toContainElement(getByText('定时任务运行中'));
    expect(statusBar!.nextElementSibling).toBe(surface);

    // No top border/padding barrier remains once attached, so the surface
    // itself must contain the quote bar's `mt-3` instead of letting it
    // collapse outside and detach the card from the banner.
    expect(surface).toHaveClass('flow-root', 'rounded-t-none', 'border-t-0');
    const quoteBar = surface.querySelector<HTMLElement>('[data-testid="composer-quote-bar"]');
    expect(quoteBar).not.toBeNull();
    expect(quoteBar).toHaveClass('mt-3');
    expect(surface).toContainElement(quoteBar!);
    expect(statusBar).not.toContainElement(quoteBar!);
  });

  it('叠加横幅：stacked status bars share one rounded top edge', () => {
    const { container, getByText } = renderComposer({
      goalDraftActive: true,
      cronTask: RUNNING_CRON_TASK,
    });

    const surface = getSurface(container);
    const runningBar = surface.previousElementSibling as HTMLElement | null;
    const goalBar = runningBar?.previousElementSibling as HTMLElement | null;
    expect(goalBar).not.toBeNull();
    expect(runningBar).not.toBeNull();
    expect(goalBar).toContainElement(getByText('目标模式'));
    expect(runningBar).toContainElement(getByText('定时任务运行中'));
    expect(goalBar).toHaveClass(
      'composer-status-bar',
      'rounded-t-lg',
      'not-first:rounded-t-none',
      'not-first:border-t-0',
    );
    expect(runningBar).toHaveClass(
      'composer-status-bar',
      'rounded-t-lg',
      'not-first:rounded-t-none',
      'not-first:border-t-0',
    );
    expect(runningBar!.nextElementSibling).toBe(surface);
  });
});
