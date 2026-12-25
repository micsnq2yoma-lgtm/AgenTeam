/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { i18n } from '@/i18n';
import { ChatRowLayoutProvider } from '@/context/ChatRowLayoutContext';
import { applyTranscriptToolDisplayEvent } from '@/context/transcriptToolDisplay';
import { ThemeRuntimeProvider } from '@/theme/ThemeRuntime';
import Message from './Message';
import { MessageListPresentationContext } from '@/context/MessageListPresentationContext';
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

const INDEX_CSS = readFileSync(resolve(__dirname, '../index.css'), 'utf8');

/** Return the declaration block for one exact selector from index.css. */
function cssRuleBlock(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = INDEX_CSS.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  if (!match) throw new Error(`index.css is missing rule ${selector}`);
  return match[1];
}

/** Read a px declaration value (declaration names with regex metacharacters are escaped). */
function pxDeclaration(block: string, declaration: string): number {
  const escaped = declaration.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = block.match(new RegExp(`${escaped}\\s*:\\s*(-?\\d+(?:\\.\\d+)?)px`));
  if (!match) throw new Error(`Missing ${declaration} px declaration in block: ${block.trim()}`);
  return Number(match[1]);
}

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

  it('keeps the 24px inline AnimatedBrandMark free of negative offsets so the bottom-left square stays inside the overflow-hidden trigger', () => {
    const message = makeMessage(
      [
        { type: 'thinking', thinking: '正在定位原因', isComplete: false },
        makeToolBlock('t-1', 'Read', { file_path: 'src/server/reconnect.ts' }, { isLoading: true, result: undefined }),
      ],
      { durationMs: 12_000 },
    );
    const { container } = render(
      <ThemeRuntimeProvider selection={TEST_THEME_SELECTION}>
        <Message message={message} isLoading={true} getQueryElapsedSeconds={() => 12} />
      </ThemeRuntimeProvider>,
    );

    const trigger = screen.getByTestId('turn-process-trigger');
    expect(trigger.textContent).toContain('工作中');
    const mark = container.querySelector('[data-testid="animated-brand-mark"]');
    expect(mark).not.toBeNull();
    const svg = mark!.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute('width', '24');
    expect(svg).toHaveAttribute('height', '24');

    // -ml-0.5 (-2px) shifted the 24px mark so the bottom-left square (x=2.5 -> 1.875px)
    // landed at -0.125px, outside the overflow-hidden header boundary, clipping its corner.
    expect(svg!.getAttribute('class') ?? '').not.toMatch(/(?:^|\s)-m[lrx]?-/);
    expect(mark!.getAttribute('class') ?? '').not.toMatch(/(?:^|\s)-m[lrx]?-/);
    expect(trigger.querySelector('[class*="-ml-"]')).toBeNull();
    expect(trigger).toHaveClass('overflow-hidden');
    expect(trigger).toHaveClass('gap-2');
    // mr-0.5 used to compensate for the -2px negative margin; with the full 24px box it
    // would push the header text off the shared 32px text rail (24 + gap-2 8).
    expect(mark).not.toHaveClass('mr-0.5');
  });

  it('keeps Plan A3 coaxial geometry centered on the 12px brand-mark axis and the shared 32px text rail', () => {
    const section = cssRuleBlock('.turn-process-section');
    const line = cssRuleBlock('.turn-process-step-item::before');
    const step = cssRuleBlock('.turn-process-step');
    const icon = cssRuleBlock('.turn-process-step-icon');

    const MARK_SIZE_PX = 24;
    const STEP_ICON_SIZE_PX = 16;
    const TEXT_GAP_PX = 8; // gap-2 between the mark and the header/status text

    const axisPx = pxDeclaration(section, '--turn-process-cx');
    const stepPaddingLeftPx = pxDeclaration(step, 'padding-left');
    const iconMarginRightPx = pxDeclaration(icon, 'margin-right');
    const lineWidthPx = pxDeclaration(line, 'width');

    // 24px brand mark center = 12px; the 1px axis line and 16px step icons must share it.
    expect(axisPx).toBe(MARK_SIZE_PX / 2);
    expect(line).toContain('left: calc(var(--turn-process-cx) - 0.5px)');
    expect(lineWidthPx).toBe(1);
    expect(stepPaddingLeftPx + STEP_ICON_SIZE_PX / 2).toBe(axisPx);
    // Header/status text and step labels both start on the 32px rail.
    expect(stepPaddingLeftPx + STEP_ICON_SIZE_PX + iconMarginRightPx).toBe(MARK_SIZE_PX + TEXT_GAP_PX);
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

  it('keeps failed steps inside the collapsed TurnProcessHeader with an inline count and shows red steps in place when expanded', () => {
    const message = makeMessage(
      [
        { type: 'thinking', thinking: 'step 0', isComplete: true, thinkingDurationMs: 1000 },
        makeToolBlock('t-1', 'Read', { file_path: 'a.ts' }, {
          isError: true,
          result: 'Command exited with code 1.',
        }),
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

    // Collapsed: MUST NOT overflow external error cards outside the single collapsed header row
    expect(screen.queryByTestId('turn-process-error-row')).toBeNull();
    expect(container.querySelector('.turn-process-errors')).toBeNull();

    // Inline restrained failure count inside the single trigger row
    const trigger = screen.getByTestId('turn-process-trigger');
    const errCount = screen.getByTestId('turn-process-error-count');
    expect(trigger.contains(errCount)).toBe(true);
    expect(errCount.textContent).toContain('2 步失败');

    // Expand the whole process -> no external error cards, both failed steps appear in their timeline positions
    fireEvent.click(trigger);
    expect(screen.queryByTestId('turn-process-error-row')).toBeNull();
    const errorSteps = container.querySelectorAll('.turn-process-step-item [data-step-error="true"]');
    expect(errorSteps).toHaveLength(2);

    // Clicking the failed Bash step opens its full error detail
    fireEvent.click(errorSteps[1]);
    expect(container.textContent).toContain('AssertionError: 64000 <= 30000');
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

  it('surfaces middle Read error after chat:tool-result-complete(isError:true) in 4-step turn and keeps normal 4-step clean (DEF-025)', () => {
    const baseFourStep = makeMessage(
      [
        makeToolBlock('t-1', 'Read', { file_path: 'a.ts' }, { isLoading: true, result: undefined }),
        makeToolBlock('t-2', 'Read', { file_path: 'missing.ts' }, { isLoading: true, result: undefined }),
        makeToolBlock('t-3', 'Read', { file_path: 'c.ts' }, { isLoading: true, result: undefined }),
        makeToolBlock('t-4', 'Read', { file_path: 'd.ts' }, { isLoading: true, result: undefined }),
        { type: 'text', text: '文件读取完成。' },
      ],
      { durationMs: 1_200 },
    );

    // Apply SSE chat:tool-result-complete events (step 2 carries isError: true; plus a partial attachment restate)
    let errorTurn = applyTranscriptToolDisplayEvent(baseFourStep, 'chat:tool-result-complete', {
      toolUseId: 't-1',
      content: 'ok-a',
      isError: false,
    });
    errorTurn = applyTranscriptToolDisplayEvent(errorTurn, 'chat:tool-result-complete', {
      toolUseId: 't-2',
      content: 'ENOENT: no such file or directory, open missing.ts',
      isError: true,
    });
    errorTurn = applyTranscriptToolDisplayEvent(errorTurn, 'chat:tool-result-complete', {
      toolUseId: 't-2',
      attachments: [],
    });
    errorTurn = applyTranscriptToolDisplayEvent(errorTurn, 'chat:tool-result-complete', {
      toolUseId: 't-3',
      content: 'ok-c',
      isError: false,
    });
    errorTurn = applyTranscriptToolDisplayEvent(errorTurn, 'chat:tool-result-complete', {
      toolUseId: 't-4',
      content: 'ok-d',
      isError: false,
    });

    const { container, unmount } = render(
      <ThemeRuntimeProvider selection={TEST_THEME_SELECTION}>
        <Message message={errorTurn} />
      </ThemeRuntimeProvider>,
    );

    // Collapsed state must NOT overflow external error cards; shows inline 1-failed count inside trigger
    expect(screen.queryByTestId('turn-process-error-row')).toBeNull();
    const errCount = screen.getByTestId('turn-process-error-count');
    expect(screen.getByTestId('turn-process-trigger').contains(errCount)).toBe(true);
    expect(errCount.textContent).toContain('1 步失败');

    // Expanded state must mark step 2 with data-step-error="true" and leave others non-error
    fireEvent.click(screen.getByTestId('turn-process-trigger'));
    const steps = container.querySelectorAll('.turn-process-step-item');
    expect(steps).toHaveLength(4);
    expect(steps[0].querySelector('[data-step-error="true"]')).toBeNull();
    const failedStepBtn = steps[1].querySelector('[data-step-error="true"]');
    expect(failedStepBtn).not.toBeNull();
    expect(steps[2].querySelector('[data-step-error="true"]')).toBeNull();
    expect(steps[3].querySelector('[data-step-error="true"]')).toBeNull();
    // Clicking step 2 reveals the full error detail
    fireEvent.click(failedStepBtn!);
    expect(container.textContent).toContain('ENOENT: no such file or directory');
    unmount();

    // Normal 4-step turn with isError: false / undefined has zero error count & zero error cards
    let okTurn = applyTranscriptToolDisplayEvent(baseFourStep, 'chat:tool-result-complete', {
      toolUseId: 't-1',
      content: 'ok-a',
      isError: false,
    });
    okTurn = applyTranscriptToolDisplayEvent(okTurn, 'chat:tool-result-complete', {
      toolUseId: 't-2',
      content: 'ok-b',
      isError: false,
    });
    okTurn = applyTranscriptToolDisplayEvent(okTurn, 'chat:tool-result-complete', {
      toolUseId: 't-3',
      content: 'ok-c',
    });
    okTurn = applyTranscriptToolDisplayEvent(okTurn, 'chat:tool-result-complete', {
      toolUseId: 't-4',
      content: 'ok-d',
      isError: false,
    });

    const { container: okContainer } = render(
      <ThemeRuntimeProvider selection={TEST_THEME_SELECTION}>
        <Message message={okTurn} />
      </ThemeRuntimeProvider>,
    );
    expect(screen.queryByTestId('turn-process-error-row')).toBeNull();
    expect(screen.queryByTestId('turn-process-error-count')).toBeNull();
    fireEvent.click(screen.getByTestId('turn-process-trigger'));
    expect(okContainer.querySelector('[data-step-error="true"]')).toBeNull();
  });

  it('uses unified turn clock, keeps working state during inter-step gap, and converges once trailing text streams', () => {
    vi.useFakeTimers();
    try {
      let elapsedSec = 14;
      const getQueryElapsedSeconds = () => elapsedSec;

      // 1. Active thinking with unified turn clock starting at 14s (no reset to 0s)
      const thinkingMsg = makeMessage([
        { type: 'thinking', thinking: '正在定位原因', isComplete: false },
      ]);
      const { container, rerender } = render(
        <Message
          message={thinkingMsg}
          isLoading={true}
          getQueryElapsedSeconds={getQueryElapsedSeconds}
        />,
      );
      const trigger = screen.getByTestId('turn-process-trigger');
      expect(trigger.textContent).toContain('工作中');
      expect(trigger.textContent).toContain('14');
      expect(trigger.textContent).toContain('正在思考');
      expect(container.querySelector('[data-testid="animated-brand-mark"]')).toHaveAttribute('data-animated', 'true');

      elapsedSec = 15;
      act(() => vi.advanceTimersByTime(1000));
      expect(trigger.textContent).toContain('15');

      // 2. Inter-step gap: tool finished, turn still loading, no trailing text yet -> stays working ("工作中 16s · 正在思考")
      elapsedSec = 16;
      const gapMsg = makeMessage([
        { type: 'thinking', thinking: '正在定位原因', isComplete: true, thinkingDurationMs: 4000 },
        makeToolBlock('t-read', 'Read', { file_path: 'src/a.ts' }, { isLoading: false, result: 'ok' }),
      ]);
      rerender(
        <Message
          message={gapMsg}
          isLoading={true}
          getQueryElapsedSeconds={getQueryElapsedSeconds}
        />,
      );
      expect(trigger.textContent).toContain('工作中');
      expect(trigger.textContent).toContain('16');
      expect(trigger.textContent).toContain('正在思考');
      expect(container.querySelector('[data-testid="animated-brand-mark"]')).toHaveAttribute('data-animated', 'true');

      // 3. Final answer text starts streaming while isLoading=true -> converges to "工作了 16s" without jumping back to 4s
      const finalTextStreamingMsg = makeMessage([
        { type: 'thinking', thinking: '正在定位原因', isComplete: true, thinkingDurationMs: 4000 },
        makeToolBlock('t-read', 'Read', { file_path: 'src/a.ts' }, { isLoading: false, result: 'ok' }),
        { type: 'text', text: '根因已定位，修复如下：' },
      ]);
      rerender(
        <Message
          message={finalTextStreamingMsg}
          isLoading={true}
          getQueryElapsedSeconds={getQueryElapsedSeconds}
        />,
      );
      expect(trigger.textContent).toContain('工作了');
      expect(trigger.textContent).toContain('16');
      expect(trigger.textContent).not.toContain('4s');
      expect(trigger.textContent).not.toContain('工作中');
      expect(container.querySelector('[data-testid="animated-brand-mark"]')).toHaveAttribute('data-animated', 'false');

      // 4. Turn finishes with message.durationMs=18000 -> monotonic 18s (never drops backward)
      rerender(
        <Message
          message={{ ...finalTextStreamingMsg, durationMs: 18_000 }}
          isLoading={false}
        />,
      );
      expect(trigger.textContent).toContain('工作了');
      expect(trigger.textContent).toContain('18');
    } finally {
      vi.useRealTimers();
    }
  });

  it('retains final live elapsed seconds when an external runtime finishes without durationMs or thinking duration (P2-1)', () => {
    vi.useFakeTimers();
    try {
      let elapsedSec = 11;
      const getQueryElapsedSeconds = () => elapsedSec;

      const toolOnlyRunning = makeMessage([
        makeToolBlock('t-bash', 'Bash', { command: 'ls' }, { isLoading: true }),
      ]);
      const { rerender } = render(
        <Message
          message={toolOnlyRunning}
          isLoading={true}
          getQueryElapsedSeconds={getQueryElapsedSeconds}
        />,
      );

      const trigger = screen.getByTestId('turn-process-trigger');
      expect(trigger.textContent).toContain('工作中');
      expect(trigger.textContent).toContain('11');

      elapsedSec = 12;
      act(() => vi.advanceTimersByTime(1000));
      expect(trigger.textContent).toContain('12');

      // Turn completes without durationMs and without thinking/subagent durations
      const toolOnlyDone = makeMessage([
        makeToolBlock('t-bash', 'Bash', { command: 'ls' }, { isLoading: false, result: 'ok' }),
        { type: 'text', text: '完成。' },
      ]);
      rerender(<Message message={toolOnlyDone} isLoading={false} />);

      expect(trigger.textContent).toContain('工作了');
      expect(trigger.textContent).toContain('12');
      expect(trigger.textContent).not.toContain('完成了');
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops polling getQueryElapsedSeconds and pauses brand animation when presentation is hidden (P2-2)', () => {
    vi.useFakeTimers();
    try {
      let elapsedSec = 5;
      const getQueryElapsedSeconds = vi.fn(() => elapsedSec);
      const streamingMsg = makeMessage([
        { type: 'thinking', thinking: '后台推理中', isComplete: false },
      ]);

      const { rerender, container } = render(
        <MessageListPresentationContext.Provider value={true}>
          <Message
            message={streamingMsg}
            isLoading={true}
            getQueryElapsedSeconds={getQueryElapsedSeconds}
          />
        </MessageListPresentationContext.Provider>,
      );

      elapsedSec = 6;
      act(() => vi.advanceTimersByTime(1000));
      expect(getQueryElapsedSeconds).toHaveBeenCalled();
      expect(container.querySelector('[data-testid="animated-brand-mark"]')).toHaveAttribute('data-animated', 'true');

      rerender(
        <MessageListPresentationContext.Provider value={false}>
          <Message
            message={streamingMsg}
            isLoading={true}
            getQueryElapsedSeconds={getQueryElapsedSeconds}
          />
        </MessageListPresentationContext.Provider>,
      );
      expect(container.querySelector('[data-testid="animated-brand-mark"]')).toHaveAttribute('data-animated', 'false');

      getQueryElapsedSeconds.mockClear();
      elapsedSec = 11;
      act(() => vi.advanceTimersByTime(5000));
      expect(getQueryElapsedSeconds).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
