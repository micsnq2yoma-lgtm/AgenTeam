import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import AskUserQuestionTool, {
  getAskUserQuestionSummaryAnswer,
  parseAskUserQuestionToolState,
} from './AskUserQuestionTool';
import { getToolLabel } from './toolBadgeConfig';
import type { ToolUseSimple } from '@/types/chat';

function makeTool(overrides: Partial<ToolUseSimple> = {}): ToolUseSimple {
  return {
    id: 'tool-ask-1',
    name: 'AskUserQuestion',
    input: {},
    streamIndex: 0,
    parsedInput: {
      questions: [
        {
          id: 'q0',
          header: '布局',
          question: '选择显示方案？',
          multiSelect: false,
          options: [
            { label: '方案 A', description: '简洁版' },
            { label: '方案 B', description: '详情版' },
          ],
        },
      ],
    } as ToolUseSimple['parsedInput'],
    ...overrides,
  };
}

describe('AskUserQuestionTool answered state rendering', () => {
  it('renders answered badge and highlights selected option for builtin/Claude Code SDK result text', () => {
    const tool = makeTool({
      result: 'User has answered your questions: "选择显示方案？"="方案 A". You can now continue.',
    });
    const { container } = render(<AskUserQuestionTool tool={tool} />);
    expect(container.querySelector('[data-question-tool-state="answered"]')).toBeTruthy();
    expect(screen.getByRole('status')).toHaveTextContent('已回答');
    expect(screen.getByText('方案 A').closest('[data-selected]')).toHaveAttribute('data-selected', 'true');
    expect(screen.getByText('方案 B').closest('[data-selected]')).toHaveAttribute('data-selected', 'false');
    expect(getAskUserQuestionSummaryAnswer(tool)).toBe('方案 A');
    expect(getToolLabel(tool)).toContain('方案 A');
  });

  it('supports multi-select (including commas in option labels) and free-text answers across multiple questions', () => {
    const tool = makeTool({
      name: 'request_user_input',
      parsedInput: {
        questions: [
          {
            id: 'multi',
            header: '功能',
            question: '需要哪些能力？',
            multiSelect: true,
            options: [
              { label: 'One, two', description: 'First' },
              { label: 'Three', description: 'Second' },
              { label: 'Four', description: 'Third' },
            ],
          },
          {
            id: 'free',
            header: '备注',
            question: '还有其他要求吗？',
            multiSelect: false,
            options: [{ label: '无', description: '默认' }],
          },
        ],
      } as ToolUseSimple['parsedInput'],
      result: JSON.stringify({
        answers: {
          multi: { answers: ['One, two', 'Three'] },
          free: { answers: ['优先兼容 Windows'] },
        },
      }),
    });

    render(<AskUserQuestionTool tool={tool} />);
    expect(screen.getByText('One, two').closest('[data-selected]')).toHaveAttribute('data-selected', 'true');
    expect(screen.getByText('Three').closest('[data-selected]')).toHaveAttribute('data-selected', 'true');
    expect(screen.getByText('Four').closest('[data-selected]')).toHaveAttribute('data-selected', 'false');
    expect(screen.getByText('优先兼容 Windows')).toBeTruthy();
  });

  it('never marks pending, cancelled, or failed tool calls as answered', () => {
    const pendingTool = makeTool({ result: undefined });
    expect(parseAskUserQuestionToolState(pendingTool).status).toBe('pending');
    const pendingView = render(<AskUserQuestionTool tool={pendingTool} />);
    expect(screen.getByRole('status')).toHaveTextContent('等待回答');
    expect(screen.getByText('方案 A').closest('[data-selected]')).toHaveAttribute('data-selected', 'false');

    const cancelledTool = makeTool({
      result: 'The user did not answer the questions.',
    });
    expect(parseAskUserQuestionToolState(cancelledTool).status).toBe('cancelled');
    pendingView.rerender(<AskUserQuestionTool tool={cancelledTool} />);
    expect(screen.getByRole('status')).toHaveTextContent('未回答');
    expect(getAskUserQuestionSummaryAnswer(cancelledTool)).toBeNull();

    const failedTool = makeTool({
      isError: true,
      result: 'Request expired',
    });
    expect(parseAskUserQuestionToolState(failedTool).status).toBe('cancelled');
  });
});
