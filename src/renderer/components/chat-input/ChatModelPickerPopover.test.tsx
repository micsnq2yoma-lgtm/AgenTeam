import { useRef, useState } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  ChatModelPickerPopover,
  FAVORITE_MODELS_STORAGE_KEY,
  type ChatModelPickerPopoverProps,
  type ModelPickerGroup,
} from './ChatModelPickerPopover';

function buildGroups(onSelect: ReturnType<typeof vi.fn>): ModelPickerGroup[] {
  return [
    {
      id: 'anthropic-sub',
      name: 'Claude',
      iconVendorHint: 'claude',
      models: [
        {
          id: 'claude-opus-4-6',
          name: 'Claude Opus 4.6',
          groupId: 'anthropic-sub',
          groupName: 'Claude',
          effortChoices: ['low', 'medium', 'high', 'xhigh', 'max'],
          defaultReasoningEffort: 'medium',
          select: () => onSelect('anthropic-sub', 'claude-opus-4-6'),
        },
        {
          id: 'claude-sonnet-4-6',
          name: 'Claude Sonnet 4.6',
          groupId: 'anthropic-sub',
          groupName: 'Claude',
          effortChoices: ['low', 'medium', 'high'],
          defaultReasoningEffort: 'medium',
          select: () => onSelect('anthropic-sub', 'claude-sonnet-4-6'),
        },
        {
          id: 'claude-haiku-4-5',
          name: 'Claude Haiku 4.5',
          groupId: 'anthropic-sub',
          groupName: 'Claude',
          effortChoices: null,
          select: () => onSelect('anthropic-sub', 'claude-haiku-4-5'),
        },
        {
          id: 'claude-sonnet-4',
          name: 'Claude Sonnet 4',
          groupId: 'anthropic-sub',
          groupName: 'Claude',
          effortChoices: ['low', 'medium', 'high'],
          select: () => onSelect('anthropic-sub', 'claude-sonnet-4'),
        },
        {
          id: 'claude-3-7-sonnet',
          name: 'Claude 3.7 Sonnet',
          groupId: 'anthropic-sub',
          groupName: 'Claude',
          effortChoices: ['low', 'high'],
          select: () => onSelect('anthropic-sub', 'claude-3-7-sonnet'),
        },
        {
          id: 'claude-3-5-haiku',
          name: 'Claude 3.5 Haiku',
          groupId: 'anthropic-sub',
          groupName: 'Claude',
          effortChoices: null,
          select: () => onSelect('anthropic-sub', 'claude-3-5-haiku'),
        },
      ],
    },
    {
      id: 'moonshot-api',
      name: 'Moonshot Kimi',
      iconVendorHint: 'kimi',
      models: [
        {
          id: 'kimi-k2',
          name: 'Kimi K2',
          groupId: 'moonshot-api',
          groupName: 'Moonshot Kimi',
          effortChoices: null,
          select: () => onSelect('moonshot-api', 'kimi-k2'),
        },
        {
          id: 'kimi-k2.5',
          name: 'Kimi K2.5',
          groupId: 'moonshot-api',
          groupName: 'Moonshot Kimi',
          effortChoices: null,
          select: () => onSelect('moonshot-api', 'kimi-k2.5'),
        },
      ],
    },
    {
      id: 'openai-api',
      name: 'OpenAI',
      iconVendorHint: 'openai',
      models: [
        {
          id: 'gpt-5.4',
          name: 'GPT-5.4',
          groupId: 'openai-api',
          groupName: 'OpenAI',
          effortChoices: ['low', 'medium', 'high', 'xhigh'],
          defaultReasoningEffort: 'medium',
          select: () => onSelect('openai-api', 'gpt-5.4'),
        },
      ],
    },
  ];
}

function PickerHarness(
  props: Omit<ChatModelPickerPopoverProps, 'anchorRef' | 'open' | 'onClose'> & {
    initialOpen?: boolean;
    onCloseSpy?: () => void;
  },
) {
  const { initialOpen = true, onCloseSpy, ...rest } = props;
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(initialOpen);
  return (
    <div>
      <button ref={anchorRef} type="button" onClick={() => setOpen(v => !v)}>
        Trigger
      </button>
      <ChatModelPickerPopover
        {...rest}
        open={open}
        anchorRef={anchorRef}
        onClose={() => {
          setOpen(false);
          onCloseSpy?.();
        }}
      />
    </div>
  );
}

describe('ChatModelPickerPopover', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    window.localStorage.clear();
    await i18n.changeLanguage('zh-CN');
  });

  it('switches providers via left rail, folds >5 models with show more, and updates right reasoning column live', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onEffort = vi.fn();
    const groups = buildGroups(onSelect);

    render(
      <PickerHarness
        groups={groups}
        selectedGroupId="anthropic-sub"
        selectedModelId="claude-opus-4-6"
        reasoningEffort="high"
        onReasoningEffortChange={onEffort}
        showProviderSettings
        onOpenProviderSettings={vi.fn()}
      />,
    );

    const panel = document.querySelector('[data-model-picker-panel]')!;
    expect(panel).toHaveAttribute('data-right-column', 'open');

    // Default shows first 5 models and hides the 6th behind "展开更多"
    await waitFor(() => expect(screen.getByRole('button', { name: 'Claude Opus 4.6' })).toBeVisible());
    expect(screen.queryByRole('button', { name: 'Claude 3.5 Haiku' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '展开更多' }));
    expect(screen.getByRole('button', { name: 'Claude 3.5 Haiku' })).toBeVisible();

    // Right column reflects Claude Opus 4.6 efforts directly
    const efforts = screen.getByRole('group', { name: '推理强度' });
    expect(within(efforts).getByText('最高')).toBeVisible();
    expect(within(efforts).getByText('超高')).toBeVisible();

    // Hovering a non-reasoning model auto-collapses the right column
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Claude Haiku 4.5' }).parentElement!);
    expect(panel).toHaveAttribute('data-right-column', 'collapsed');
    expect(screen.queryByRole('group', { name: '推理强度' })).not.toBeInTheDocument();

    // Switching to OpenAI and picking effort directly selects model + effort
    await user.click(screen.getByRole('button', { name: 'OpenAI' }));
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'GPT-5.4' }).parentElement!);
    const gptEfforts = screen.getByRole('group', { name: '推理强度' });
    expect(within(gptEfforts).queryByText('最高')).not.toBeInTheDocument();
    await user.click(within(gptEfforts).getByRole('button', { name: '超高' }));
    expect(onSelect).toHaveBeenCalledWith('openai-api', 'gpt-5.4');
    expect(onEffort).toHaveBeenCalledWith('xhigh');
  });

  it('auto-collapses right column when active model does not support reasoning effort', async () => {
    const onSelect = vi.fn();
    const groups = buildGroups(onSelect);

    render(
      <PickerHarness
        groups={groups}
        selectedGroupId="moonshot-api"
        selectedModelId="kimi-k2"
        reasoningEffort="default"
        onReasoningEffortChange={vi.fn()}
      />,
    );

    const panel = document.querySelector('[data-model-picker-panel]')!;
    expect(panel).toHaveAttribute('data-right-column', 'collapsed');
    expect(screen.queryByRole('group', { name: '推理强度' })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Kimi K2' })).toBeVisible());
  });

  it('searches across all providers by model name, id, or provider name and restores tab on clear', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const groups = buildGroups(onSelect);

    render(
      <PickerHarness
        groups={groups}
        selectedGroupId="anthropic-sub"
        selectedModelId="claude-opus-4-6"
        reasoningEffort="default"
        onReasoningEffortChange={vi.fn()}
      />,
    );

    const search = screen.getByRole('searchbox', { name: '搜索模型…' });
    // Search matches folded 6th model + cross-provider Kimi model
    await user.type(search, 'kimi');
    expect(screen.getByRole('button', { name: 'Kimi K2' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Kimi K2.5' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Claude Opus 4.6' })).not.toBeInTheDocument();

    // Clear restores original Claude tab
    await user.click(screen.getByRole('button', { name: '清空搜索' }));
    expect(screen.getByRole('button', { name: 'Claude Opus 4.6' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Kimi K2' })).not.toBeInTheDocument();

    // Searching by folded model ID finds it even when collapsed
    await user.type(search, 'claude-3-5-haiku');
    expect(screen.getByRole('button', { name: 'Claude 3.5 Haiku' })).toBeVisible();
  });

  it('pins and persists favorite models across remounts without closing the picker', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onCloseSpy = vi.fn();
    const groups = buildGroups(onSelect);

    const { unmount } = render(
      <PickerHarness
        groups={groups}
        selectedGroupId="anthropic-sub"
        selectedModelId="claude-opus-4-6"
        reasoningEffort="default"
        onReasoningEffortChange={vi.fn()}
        onCloseSpy={onCloseSpy}
      />,
    );

    // Pin Claude Opus 4.6
    const pinButtons = screen.getAllByRole('button', { name: '收藏模型' });
    await user.click(pinButtons[0]!);
    expect(onCloseSpy).not.toHaveBeenCalled();

    // Switch to OpenAI and pin GPT-5.4
    await user.click(screen.getByRole('button', { name: 'OpenAI' }));
    await user.click(screen.getByRole('button', { name: '收藏模型' }));

    // Verify localStorage persistence
    const saved = JSON.parse(window.localStorage.getItem(FAVORITE_MODELS_STORAGE_KEY) || '[]');
    expect(saved).toEqual(['anthropic-sub::claude-opus-4-6', 'openai-api::gpt-5.4']);

    // Switch to Favorites tab and see both cross-provider models
    await user.click(screen.getByRole('button', { name: '常用收藏' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Claude Opus 4.6' })).toBeVisible());
    expect(screen.getByRole('button', { name: 'GPT-5.4' })).toBeVisible();

    // Remount and confirm persisted favorites reload automatically
    unmount();
    render(
      <PickerHarness
        groups={groups}
        selectedGroupId="anthropic-sub"
        selectedModelId="claude-opus-4-6"
        reasoningEffort="default"
        onReasoningEffortChange={vi.fn()}
        initialTab="favorites"
      />,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Claude Opus 4.6' })).toBeVisible());
    expect(screen.getByRole('button', { name: 'GPT-5.4' })).toBeVisible();
  });

  it('supports Ctrl+1..4 quick selection while open and triggers provider settings from left rail', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onOpenSettings = vi.fn();
    const groups = buildGroups(onSelect);

    render(
      <PickerHarness
        groups={groups}
        selectedGroupId="anthropic-sub"
        selectedModelId="claude-opus-4-6"
        reasoningEffort="default"
        onReasoningEffortChange={vi.fn()}
        showProviderSettings
        onOpenProviderSettings={onOpenSettings}
      />,
    );

    fireEvent.keyDown(window, { key: '2', ctrlKey: true });
    expect(onSelect).toHaveBeenCalledWith('anthropic-sub', 'claude-sonnet-4-6');

    await user.click(screen.getByRole('button', { name: '管理自定义模型服务' }));
    expect(onOpenSettings).toHaveBeenCalledOnce();
  });

  it('renders Antigravity auth_required and protocol_outdated notices cleanly inside the center column', async () => {
    const user = userEvent.setup();
    const onLogin = vi.fn();
    const onUpdate = vi.fn();
    const groups: ModelPickerGroup[] = [
      ...buildGroups(vi.fn()).slice(0, 1),
      {
        id: 'antigravity-cli',
        name: 'Antigravity',
        iconVendorHint: 'antigravity',
        hasWarning: true,
        notice: (
          <div role="status">
            <span>未登录</span>
            <button type="button" onClick={onLogin}>登录</button>
          </div>
        ),
        urgentBanner: (
          <div>
            <span>Antigravity</span>
            <span>需更新</span>
            <button type="button" onClick={onUpdate}>更新</button>
          </div>
        ),
        models: [],
      },
    ];

    render(
      <PickerHarness
        groups={groups}
        selectedGroupId="anthropic-sub"
        selectedModelId="claude-opus-4-6"
        reasoningEffort="default"
        onReasoningEffortChange={vi.fn()}
      />,
    );

    // Urgent update banner visible immediately
    await waitFor(() => expect(screen.getByText('需更新')).toBeVisible());
    await user.click(screen.getByRole('button', { name: '更新' }));
    expect(onUpdate).toHaveBeenCalledOnce();

    // Switching to Antigravity tab reveals auth_required notice
    await user.click(screen.getByRole('button', { name: 'Antigravity' }));
    expect(screen.getByText('未登录')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '登录' }));
    expect(onLogin).toHaveBeenCalledOnce();
  });
});
