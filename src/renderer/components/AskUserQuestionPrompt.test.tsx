import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';

import { AskUserQuestionPrompt } from './AskUserQuestionPrompt';
import { resetAskUserQuestionDraftsForTests } from '@/utils/askUserQuestionDraft';

beforeEach(() => {
  resetAskUserQuestionDraftsForTests();
});

function mergedQuestions() {
  return [0, 1, 2].map((index) => ({
    id: `q${index + 1}`,
    question: `Question ${index + 1}?`,
    header: `Question ${index + 1}?`,
    allowCustom: true,
    multiSelect: false,
    options: [
      { label: `A${index}`, description: '' },
      { label: `B${index}`, description: '' },
    ],
  }));
}

describe('AskUserQuestionPrompt response settlement', () => {
  it('submits three questions with four choices, keeping custom and multi-select answers lossless', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<StrictMode><AskUserQuestionPrompt
      request={{ requestId: 'ask-many', questions: [0, 1, 2].map(index => ({
        id: `q${index}`, question: `Question ${index}`, header: `Q${index}`,
        multiSelect: index === 1,
        options: ['One, two', 'Three', 'Four', 'Five'].map(label => ({ label, description: label })),
      })) }} onSubmit={onSubmit} onCancel={vi.fn()}
    /></StrictMode>);
    fireEvent.click(screen.getByRole('button', { name: 'One, two One, two' }));
    await screen.findByText('Question 1');
    fireEvent.click(screen.getByRole('button', { name: 'One, two One, two' }));
    fireEvent.click(screen.getByRole('button', { name: 'Three Three' }));
    fireEvent.click(screen.getByRole('button', { name: '下一题' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Write locally, then continue' } });
    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('ask-many', {
      q0: { selected: ['One, two'] }, q1: { selected: ['One, two', 'Three'] },
      q2: { selected: [], custom: 'Write locally, then continue' },
    }));
  });

  it('shows a cancellation failure and permits retry in Strict Mode', async () => {
    const onCancel = vi.fn().mockRejectedValueOnce(new Error('not acknowledged')).mockResolvedValueOnce(undefined);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(<StrictMode><AskUserQuestionPrompt
      request={{ requestId: 'ask-cancel', questions: [{ question: 'Choose', header: 'Choice', multiSelect: false,
        options: [{ label: 'One', description: 'First' }, { label: 'Two', description: 'Second' }] }] }}
      onSubmit={vi.fn()} onCancel={onCancel}
    /></StrictMode>);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('取消失败'));
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(2));
    consoleError.mockRestore();
  });

  it('preserves selected answers and permits retry when submission is not acknowledged', async () => {
    const onSubmit = vi.fn()
      .mockRejectedValueOnce(new Error('response not acknowledged'))
      .mockResolvedValueOnce(undefined);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(
      <AskUserQuestionPrompt
        request={{
          requestId: 'ask-1',
          questions: [{
            question: 'Choose one',
            header: 'Choice',
            options: [
              { label: 'One', description: 'First option' },
              { label: 'Two', description: 'Second option' },
            ],
            multiSelect: false,
          }],
        }}
        onSubmit={onSubmit}
        onCancel={vi.fn()}
      />,
    );

    const choice = screen.getByRole('button', { name: /One First option/u });
    fireEvent.click(choice);
    fireEvent.click(screen.getByRole('button', { name: '提交' }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('button', { name: '提交' })).not.toBeDisabled());
    expect(choice).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('回答提交失败');

    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
    expect(onSubmit).toHaveBeenLastCalledWith('ask-1', { 0: { selected: ['One'] } });
    consoleError.mockRestore();
  });
});

describe('AskUserQuestionPrompt inline Other and drafts', () => {
  it('shows merged Other input on the same page and submits three pages of answers', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<AskUserQuestionPrompt
      request={{ requestId: 'ask-merged', questions: mergedQuestions() }}
      onSubmit={onSubmit} onCancel={vi.fn()}
    />);

    expect(screen.getByText('1 / 3')).toBeInTheDocument();
    expect(screen.queryByText('1 / 6')).toBeNull();
    expect(screen.queryByText('Other')).toBeNull();
    // header === question: the pink pill is redundant and must not render.
    expect(document.querySelector('[data-ask-question-header]')).toBeNull();
    // The free-form companion lives inline with the preset options.
    expect(screen.getByRole('textbox')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /A0/u }));
    await screen.findByText('Question 2?');
    expect(screen.getByText('2 / 3')).toBeInTheDocument();

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Only a note' } });
    fireEvent.click(screen.getByRole('button', { name: '下一题' }));
    await screen.findByText('Question 3?');
    expect(screen.getByText('3 / 3')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /B2/u }));
    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('ask-merged', {
      q1: { selected: ['A0'] },
      q2: { selected: [], custom: 'Only a note' },
      q3: { selected: ['B2'] },
    }));
  });

  it('keeps a short header chip but hides a duplicated question header', () => {
    const { rerender } = render(<AskUserQuestionPrompt
      request={{ requestId: 'ask-header', questions: [{
        id: 'short', question: 'Where should the fields go?', header: '配置方式',
        multiSelect: false, options: [{ label: 'One', description: '' }],
      }] }}
      onSubmit={vi.fn()} onCancel={vi.fn()}
    />);
    expect(document.querySelector('[data-ask-question-header="配置方式"]')).not.toBeNull();

    rerender(<AskUserQuestionPrompt
      request={{ requestId: 'ask-header-2', questions: [{
        id: 'long', question: 'Where should the fields go?', header: 'Where should the fields go?',
        multiSelect: false, options: [{ label: 'One', description: '' }],
      }] }}
      onSubmit={vi.fn()} onCancel={vi.fn()}
    />);
    expect(document.querySelector('[data-ask-question-header]')).toBeNull();
  });

  it('restores selections, free text and the current page after unmount', async () => {
    const questions = mergedQuestions();
    const props = {
      request: { requestId: 'ask-draft', questions },
      onSubmit: vi.fn().mockResolvedValue(undefined),
      onCancel: vi.fn(),
    };
    const view = render(<AskUserQuestionPrompt {...props} />);
    fireEvent.click(screen.getByRole('button', { name: /A0/u }));
    await screen.findByText('Question 2?');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Draft note' } });
    view.unmount();

    render(<AskUserQuestionPrompt {...props} />);
    expect(screen.getByText('2 / 3')).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('Draft note');

    fireEvent.click(screen.getByRole('button', { name: '上一题' }));
    await screen.findByText('Question 1?');
    expect(screen.getByRole('button', { name: /A0/u })).toHaveAttribute('aria-pressed', 'true');
  });

  it('drops the draft after a successful submit', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const props = {
      request: { requestId: 'ask-clear', questions: [{
        id: 'only', question: 'Pick one', header: 'Pick', multiSelect: false,
        options: [{ label: 'One', description: '' }, { label: 'Two', description: '' }],
      }] },
      onSubmit,
      onCancel: vi.fn(),
    };
    const view = render(<AskUserQuestionPrompt {...props} />);
    fireEvent.click(screen.getByRole('button', { name: /One/u }));
    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    view.unmount();

    render(<AskUserQuestionPrompt {...props} />);
    expect(screen.getByRole('button', { name: /One/u })).toHaveAttribute('aria-pressed', 'false');
  });
});
