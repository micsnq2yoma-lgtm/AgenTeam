/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { i18n } from '@/i18n';
import { ChatRowLayoutProvider } from '@/context/ChatRowLayoutContext';
import { ThemeRuntimeProvider } from '@/theme/ThemeRuntime';
import Message from './Message';
import type { ContentBlock, Message as MessageType } from '@/types/chat';

vi.mock('@/context/ImagePreviewContext', () => ({
  useImagePreview: () => ({ openPreview: vi.fn() }),
}));
vi.mock('@/utils/clipboard', () => ({ copyPlainText: vi.fn() }));
vi.mock('@/analytics', () => ({ track: vi.fn() }));

function makeMessage(content: MessageType['content'], extra: Partial<MessageType> = {}): MessageType {
  return {
    id: 'msg-a3-1',
    role: 'assistant',
    content,
    timestamp: new Date('2026-12-23T10:00:00.000Z'),
    ...extra,
  };
}

function makeToolBlock(
  id: string,
  name: string,
  input: Record<string, unknown>,
  extra: Partial<NonNullable<ContentBlock['tool']>> = {},
): ContentBlock {
  return {
    type: 'tool_use',
    tool: {
      id,
      name,
      input,
      inputJson: JSON.stringify(input),
      result: 'ok',
      isLoading: false,
      streamIndex: 0,
      ...extra,
    },
  };
}

const TEST_THEME_SELECTION = { themeId: 'agenteam-warm' as const, appearanceMode: 'light' as const };

describe('UI-9 Plan A3 turn process collapse & 24px AnimatedBrandMark', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  afterEach(() => {
    cleanup();
  });

  it('collapses a multi-step turn into a single 32px A3 process row with static 24px AnimatedBrandMark and expands to coaxial step flow', () => {
    const notify = vi.fn();
    const message = makeMessage(
      [
        { type: 'thinking', thinking: '先定位重连间隔位置', isComplete: true, thinkingDurationMs: 4000 },
        makeToolBlock('t-1', 'Read', { file_path: 'src/server/reconnect.ts' }),
        makeToolBlock('t-2', 'Edit', { file_path: 'src/server/reconnect.ts', old_string: '2000', new_string: '1000' }),
        makeToolBlock('t-3', 'Bash', { command: 'node --test src/server/reconnect.test.ts' }),
        { type: 'text', text: '重连已改成逐次翻倍，最长等 30 秒。' },
      ],
      { durationMs: 42_000 },
    );

    const { container } = render(
      <ThemeRuntimeProvider selection={TEST_THEME_SELECTION}>
        <ChatRowLayoutProvider messageId={message.id} onRowLayoutChanged={notify}>
          <Message message={message} />
        </ChatRowLayoutProvider>
      </ThemeRuntimeProvider>,
    );

    // Collapsed: single 32px trigger row with official 24px static AnimatedBrandMark
    const trigger = screen.getByTestId('turn-process-trigger');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger.textContent).toContain('工作了');
    expect(trigger.textContent).toContain('42');

    const mark = container.querySelector('[data-testid="animated-brand-mark"]');
    expect(mark).not.toBeNull();
    expect(mark).toHaveAttribute('data-size', 'sm');
    expect(mark).toHaveAttribute('data-animated', 'false');
    expect(mark?.querySelector('svg')).toHaveAttribute('width', '24');
    expect(mark?.querySelector('svg')).toHaveAttribute('height', '24');

    // No heavy bordered process-group card and steps are unmounted when collapsed
    expect(container.querySelector('.process-group')).toBeNull();
    expect(container.querySelector('.turn-process-flow')).toBeNull();
    // Final markdown prose is always visible
    expect(container.textContent).toContain('重连已改成逐次翻倍，最长等 30 秒。');

    // Click to expand into A3 coaxial flow
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(notify).toHaveBeenCalledWith(message.id, 'process-row-expand');

    const flow = container.querySelector('.turn-process-flow');
    expect(flow).not.toBeNull();
    const stepItems = container.querySelectorAll('.turn-process-step-item');
    expect(stepItems).toHaveLength(4);

    // Click a single step to inspect its detail
    const firstStepBtn = stepItems[0].querySelector('button')!;
    fireEvent.click(firstStepBtn);
    expect(container.textContent).toContain('先定位重连间隔位置');

    // Click trigger again to collapse
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(notify).toHaveBeenCalledWith(message.id, 'process-row-collapse');
    expect(container.querySelector('.turn-process-flow')).toBeNull();
  });

  it('never renders AnimatedBrandMark or an empty process row for plain text-only replies', () => {
    const { container: c1 } = render(<Message message={makeMessage('能。上限只写在 MAX_WAIT_MS 一处。')} />);
    expect(c1.querySelector('[data-testid="animated-brand-mark"]')).toBeNull();
    expect(c1.querySelector('[data-testid="turn-process-trigger"]')).toBeNull();
    expect(c1.textContent).toContain('能。上限只写在 MAX_WAIT_MS 一处。');

    const { container: c2 } = render(
      <Message message={makeMessage([{ type: 'text', text: '纯文字块直答。' }])} />,
    );
    expect(c2.querySelector('[data-testid="animated-brand-mark"]')).toBeNull();
    expect(c2.querySelector('[data-testid="turn-process-trigger"]')).toBeNull();
    expect(c2.textContent).toContain('纯文字块直答。');
  });

  it('animates the 24px AnimatedBrandMark only while working and stops when completed, waiting, or stopped', () => {
    const workingMsg = makeMessage([
      { type: 'thinking', thinking: '分析中', isComplete: true, thinkingDurationMs: 2000 },
      makeToolBlock('t-edit', 'Edit', { file_path: 'src/server/reconnect.ts' }, { isLoading: true, result: undefined }),
    ]);

    const { container, rerender } = render(<Message message={workingMsg} isLoading={true} />);
    const markWorking = container.querySelector('[data-testid="animated-brand-mark"]');
    expect(markWorking).toHaveAttribute('data-animated', 'true');
    const triggerWorking = screen.getByTestId('turn-process-trigger');
    expect(triggerWorking.textContent).toContain('工作中');
    expect(triggerWorking.textContent).toContain('reconnect.ts');

    // Waiting for approval (pending tool) -> static logo
    const waitingMsg = makeMessage([
      makeToolBlock('t-bash', 'Bash', { command: 'rm -rf .cache' }, {
        isLoading: true,
        result: undefined,
        resultMeta: { status: 'pending' },
      }),
    ]);
    rerender(<Message message={waitingMsg} isLoading={true} />);
    expect(container.querySelector('[data-testid="animated-brand-mark"]')).toHaveAttribute('data-animated', 'false');
    expect(screen.getByTestId('turn-process-trigger').textContent).toContain('等待你确认');

    // Stopped -> static logo
    const stoppedMsg = makeMessage(
      [makeToolBlock('t-stop', 'Bash', { command: 'npm test' }, { isStopped: true })],
      { transcriptState: 'interrupted', durationMs: 14_000 },
    );
    rerender(<Message message={stoppedMsg} isLoading={false} />);
    expect(container.querySelector('[data-testid="animated-brand-mark"]')).toHaveAttribute('data-animated', 'false');
    expect(screen.getByTestId('turn-process-trigger').textContent).toContain('已停止');
  });

  it('surfaces middle tool errors outside the collapsed 4+ step process row and avoids duplication when expanded', () => {
    const message = makeMessage(
      [
        { type: 'thinking', thinking: 'step 0', isComplete: true, thinkingDurationMs: 1000 },
        makeToolBlock('t-1', 'Read', { file_path: 'a.ts' }),
        makeToolBlock('t-err', 'Bash', { command: 'npm test' }, {
          isError: true,
          result: 'AssertionError: 64000 <= 30000',
        }),
        makeToolBlock('t-3', 'Read', { file_path: 'b.ts' }),
        { type: 'text', text: '测试拦下一个问题：翻倍后没有封顶。' },
      ],
      { durationMs: 17_000 },
    );

    const { container } = render(
      <ThemeRuntimeProvider selection={TEST_THEME_SELECTION}>
        <Message message={message} />
      </ThemeRuntimeProvider>,
    );

    // Collapsed: error row MUST be surfaced directly outside the fold
    const errRow = screen.getByTestId('turn-process-error-row');
    expect(errRow).not.toBeNull();
    expect(errRow.textContent).toContain('AssertionError: 64000 <= 30000');

    // Click surfaced error row to inspect details
    fireEvent.click(errRow.querySelector('button')!);
    expect(errRow.querySelector('button')).toHaveAttribute('aria-expanded', 'true');

    // Expand the whole process -> surfaced error banner disappears (no duplicate), error appears in its step position
    fireEvent.click(screen.getByTestId('turn-process-trigger'));
    expect(screen.queryByTestId('turn-process-error-row')).toBeNull();
    const errorStep = container.querySelector('.turn-process-step-item [data-step-error="true"]');
    expect(errorStep).not.toBeNull();
  });

  it('never folds intermediate prose, artifact attachments, async questions, or ExitPlanMode approval slots', () => {
    const message = makeMessage([
      makeToolBlock('t-1', 'Read', { file_path: 'a.ts' }, {
        attachments: [{
          kind: 'image',
          caption: 'chart-preview.png',
          mimeType: 'image/png',
          refPath: 'data:image/png;base64,iVBORw0KGgo=',
          presentation: 'artifact',
        }],
      }),
      { type: 'text', text: '中间说明文字必须始终可见。' },
      makeToolBlock('t-2', 'ExitPlanMode', {}),
      { type: 'text', text: '最终结论文字。' },
    ], { durationMs: 21_000 });

    const { container } = render(
      <ThemeRuntimeProvider selection={TEST_THEME_SELECTION}>
        <Message
          message={message}
          exitPlanModeSlot={<div data-testid="approval-card-slot">审批卡片</div>}
        />
      </ThemeRuntimeProvider>,
    );

    expect(screen.getByTestId('turn-process-trigger')).toHaveAttribute('aria-expanded', 'false');
    expect(container.textContent).toContain('中间说明文字必须始终可见。');
    expect(container.textContent).toContain('最终结论文字。');
    expect(screen.getByTestId('approval-card-slot')).toBeTruthy();
    // Artifact gallery is hoisted outside the collapsed process row
    expect(container.querySelector('.mt-2.flex.flex-wrap.gap-2')).not.toBeNull();
  });
});
