import { createRef } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ImagePreviewProvider } from '@/context/ImagePreviewContext';
import { ToastProvider } from '@/components/Toast';
import SimpleChatInput from '../SimpleChatInput';
import { COMPOSER_HEAVY_DRAFT_CHARS, LINE_HEIGHT, MAX_LINES } from './constants';
import type { SimpleChatInputHandle, SimpleChatInputProps } from './types';

const fileServiceMocks = vi.hoisted(() => ({
  copyPaths: vi.fn(async () => ({ success: true, copiedFiles: [] as Array<{ targetPath: string }> })),
}));

vi.mock('@/hooks/useWorkspaceFileService', () => ({
  useWorkspaceFileService: () => ({
    isAvailable: true,
    readPreview: async () => ({ content: '<b>plain</b>' }),
    listSlashCommands: vi.fn(async () => ({ success: true, commands: [] })),
    importBase64Files: vi.fn(async () => ({ success: true, files: [] })),
    copyPaths: fileServiceMocks.copyPaths,
    addGitignore: vi.fn(async () => ({ success: true })),
    deletePath: vi.fn(async () => ({ success: true })),
  }),
}));

vi.mock('@/config/useConfigData', () => ({
  useConfigData: () => ({
    config: { chatSendShortcut: 'enter' },
    providers: [],
    projects: [],
    agentWorkspaces: [],
  }),
}));

vi.mock('@/components/chat-input/hooks/useMentionPicker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/chat-input/hooks/useMentionPicker')>();
  return {
    ...actual,
    useMentionPicker: () => ({
      isSearching: false,
      loading: false,
      error: false,
      hasNoMatches: false,
      teamGroups: [],
      activeTeamKey: undefined,
      activeTeam: null,
      activePane: 'agents' as const,
      allOptions: [],
      selectedKey: undefined,
      select: vi.fn(),
      selectTeam: vi.fn(),
      switchPane: vi.fn(),
      move: vi.fn(),
      retry: vi.fn(),
      activateControl: vi.fn(),
    }),
  };
});

function renderComposer(props: Partial<SimpleChatInputProps> = {}) {
  const ref = createRef<SimpleChatInputHandle>();
  const onSend = vi.fn<SimpleChatInputProps['onSend']>(async (_text, _images, _mode, _ctx, onSubmitted) => {
    onSubmitted?.();
    return true;
  });
  const view = render(
    <ToastProvider>
      <ImagePreviewProvider>
        <SimpleChatInput
          ref={ref}
          isLoading={false}
          onSend={onSend}
          workspacePath="/workspace"
          providerAvailable
          provider={{
            id: 'test-provider',
            name: 'Test',
            vendor: 'Anthropic',
            cloudProvider: 'Test',
            type: 'subscription',
            isBuiltin: true,
            config: {},
            models: [{ model: 'test-model', modelName: 'Test Model', modelSeries: 'claude' }],
            primaryModel: 'test-model',
          }}
          selectedModel="test-model"
          {...props}
        />
      </ImagePreviewProvider>
    </ToastProvider>,
  );
  return { ...view, ref, onSend };
}

describe('SimpleChatInput file & folder mention visual distinction', () => {
  it('styles the focused composer, idle send action and plus menu', async () => {
    const { container } = renderComposer();
    const input = screen.getByRole('textbox');
    input.focus();
    expect(input).toHaveFocus();
    expect(input.closest('.composer-surface')).toContainElement(input);
    const send = container.querySelector('.composer-send');
    expect(send).toHaveClass('bg-[var(--send-cta-bg)]', 'enabled:hover:bg-[var(--send-cta-hover)]');
    expect(send).toBeDisabled();
    fireEvent.click(screen.getByTitle(/Add context|\u6dfb\u52a0\u4e0a\u4e0b\u6587/i));
    await waitFor(() => expect(document.querySelector('.composer-popover')).toBeInTheDocument());
  });

  it('previews mixed attachments as plain text or images and removes only the chosen chip', async () => {
    const { ref } = renderComposer();
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '@agenteam_files/note.txt' } });
    act(() => ref.current!.setImages([{ id: '1', file: new File([], 'cat.png'), preview: 'blob:cat' }]));
    const chips = screen.getByTestId('chat-input-file-mention-chips');
    const note = screen.getByRole('button', { name: 'note.txt' });
    const cat = screen.getByRole('button', { name: 'cat.png' });
    expect(chips).toContainElement(cat);
    fireEvent.click(note);
    expect(await screen.findByText('<b>plain</b>')).toHaveProperty('tagName', 'PRE');
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(note).toHaveFocus();
    fireEvent.click(cat);
    const modal = await screen.findByRole('dialog');
    expect(modal.querySelector('img')).toHaveAttribute('src', 'blob:cat');
    fireEvent.click(modal);
    const remove = note.parentElement!.querySelectorAll('button')[1];
    expect(remove).toHaveClass('group-hover:opacity-100', 'group-focus-within:opacity-100');
    remove.focus();
    fireEvent.click(remove);
    expect(input).toHaveValue('');
    expect(cat).toBeInTheDocument();
  });

  it('renders distinct file/folder chips and inline highlights, ignores emails, and preserves exact send payload', async () => {
    const { onSend } = renderComposer();
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    const mixed = '请看 @agenteam_files/spec.pdf 和 @"C:\\Users\\My Docs\\project" 联系 alice@example.com';
    fireEvent.change(textarea, { target: { value: mixed, selectionStart: mixed.length } });

    const chips = screen.getByTestId('chat-input-file-mention-chips');
    const fileChip = chips.querySelector('[data-mention-kind="file"]');
    const folderChip = chips.querySelector('[data-mention-kind="folder"]');
    expect(fileChip).toBeTruthy();
    expect(fileChip).toHaveTextContent('spec.pdf');
    expect(folderChip).toBeTruthy();
    expect(folderChip).toHaveTextContent('project/');
    // Email address is never treated as a file/folder mention
    expect(chips.textContent).not.toContain('example.com');

    const backdrop = screen.getByTestId('chat-input-mention-backdrop');
    expect(backdrop.querySelectorAll('mark[data-mention-kind="file"]')).toHaveLength(1);
    expect(backdrop.querySelectorAll('mark[data-mention-kind="folder"]')).toHaveLength(1);
    expect(textarea.className).toContain('text-transparent');

    // Sending preserves the exact raw text payload
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0]?.[0]).toBe(mixed);
  });

  it('removes a single file reference via chip button without disturbing remaining references or prose', () => {
    renderComposer();
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    const text = '分析 @agenteam_files/spec.pdf @"C:\\Users\\My Docs\\project" 总结';
    fireEvent.change(textarea, { target: { value: text, selectionStart: text.length } });

    const removeBtn = screen.getByRole('button', { name: /移除引用 spec\.pdf|Remove reference spec\.pdf/i });
    fireEvent.click(removeBtn);

    expect(textarea.value).toBe('分析 @"C:\\Users\\My Docs\\project" 总结');
    const chips = screen.getByTestId('chat-input-file-mention-chips');
    expect(chips.querySelectorAll('[data-mention-kind="file"]')).toHaveLength(0);
    expect(chips.querySelectorAll('[data-mention-kind="folder"]')).toHaveLength(1);
  });

  it('keeps inline highlight backdrop visible and scroll-synced during IME composition', () => {
    renderComposer();
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, get: () => 420 });
    Object.defineProperty(textarea, 'clientHeight', { configurable: true, get: () => 192 });

    const text = '请看 @agenteam_files/ICRA27_Commitment_2254.pdf @agenteam_files/IROS2026_Final.pdf ';
    fireEvent.change(textarea, { target: { value: text, selectionStart: text.length } });
    const backdrop = screen.getByTestId('chat-input-mention-backdrop');
    expect(backdrop.querySelectorAll('mark[data-mention-kind="file"]')).toHaveLength(2);
    expect(textarea.className).toContain('text-transparent');

    textarea.scrollTop = 180;
    fireEvent.scroll(textarea);
    expect(backdrop.scrollTop).toBe(180);

    fireEvent.compositionStart(textarea);
    const composingText = `${text}撒s`;
    textarea.scrollTop = 228;
    fireEvent.change(textarea, { target: { value: composingText, selectionStart: composingText.length } });

    const backdropDuringIme = screen.getByTestId('chat-input-mention-backdrop');
    expect(backdropDuringIme.querySelectorAll('mark[data-mention-kind="file"]')).toHaveLength(2);
    expect(textarea.className).toContain('text-transparent');
    expect(backdropDuringIme.scrollTop).toBe(228);

    fireEvent.compositionEnd(textarea);
    const backdropAfterIme = screen.getByTestId('chat-input-mention-backdrop');
    expect(backdropAfterIme.querySelectorAll('mark[data-mention-kind="file"]')).toHaveLength(2);
    expect(backdropAfterIme.scrollTop).toBe(228);
  });

  it('drops the inline backdrop and skips height measuring for heavy drafts', () => {
    renderComposer();
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    // jsdom reports offsetParent as null; pretend the composer is visible so
    // the auto-resize effect actually runs.
    Object.defineProperty(textarea, 'offsetParent', { get: () => document.body });

    const text = `分析 @agenteam_files/big.pdf ${'正'.repeat(COMPOSER_HEAVY_DRAFT_CHARS)}`;
    fireEvent.change(textarea, { target: { value: text, selectionStart: text.length } });

    // Typing must not repaint a full copy of a multi-KB draft on every key.
    expect(screen.queryByTestId('chat-input-mention-backdrop')).toBeNull();
    expect(textarea.className).not.toContain('text-transparent');
    // The chip strip still surfaces the attached reference.
    const chips = screen.getByTestId('chat-input-file-mention-chips');
    expect(chips.querySelector('[data-mention-kind="file"]')).toHaveTextContent('big.pdf');
    // Height is pinned to the ceiling instead of measured via scrollHeight.
    expect(textarea.style.height).toBe(`${LINE_HEIGHT * MAX_LINES}px`);
  });

  it('auto-quotes whitespace paths inserted via ref.insertReferences and highlights them cleanly', async () => {
    const { ref } = renderComposer();
    await act(async () => {
      ref.current?.insertReferences(['agenteam_files/my long report.pdf', 'src/components/']);
    });
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(textarea.value).toBe('@"agenteam_files/my long report.pdf" @src/components/ ');
    const chips = screen.getByTestId('chat-input-file-mention-chips');
    expect(chips.querySelector('[data-mention-kind="file"]')).toHaveTextContent('my long report.pdf');
    expect(chips.querySelector('[data-mention-kind="folder"]')).toHaveTextContent('components/');
  });

  it('moves past an existing separator after a dropped file without adding another', async () => {
    fileServiceMocks.copyPaths.mockResolvedValueOnce({ success: true, copiedFiles: [{ targetPath: 'a.pdf' }] });
    const { ref } = renderComposer();
    const input = screen.getByRole('textbox') as HTMLTextAreaElement;
    input.focus();
    fireEvent.change(input, { target: { value: '且 后', selectionStart: 1 } });
    await act(async () => { await ref.current?.processDroppedFilePaths?.(['/tmp/a.pdf']); });
    expect(input.value).toBe('且 @a.pdf 后');
    await waitFor(() => expect(input.selectionStart).toBe('且 @a.pdf '.length));
  });

  it('auto-inserts a leading space and quotes Chinese-parenthesis filename when dropped right after prose', async () => {
    fileServiceMocks.copyPaths.mockResolvedValueOnce({
      success: true,
      copiedFiles: [{ targetPath: 'agenteam_files/课题四结项科技报告大纲（新分工稿）.docx' }],
    });
    const { ref } = renderComposer();
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    fireEvent.change(textarea, { target: { value: '查看最新的', selectionStart: 5 } });
    textarea.setSelectionRange(5, 5);

    await act(async () => {
      await ref.current?.processDroppedFilePaths?.(['C:\\tmp\\课题四结项科技报告大纲（新分工稿）.docx']);
    });

    expect(textarea.value).toBe('查看最新的 @"agenteam_files/课题四结项科技报告大纲（新分工稿）.docx" ');
    const chips = screen.getByTestId('chat-input-file-mention-chips');
    expect(chips.querySelectorAll('[data-mention-kind="folder"]')).toHaveLength(0);
    const fileChips = chips.querySelectorAll('[data-mention-kind="file"]');
    expect(fileChips).toHaveLength(1);
    expect(fileChips[0]).toHaveTextContent('课题四结项科技报告大纲（新分工稿）.docx');
  });

  it('focuses caret at end, scrolls overflowing textarea to bottom, and syncs backdrop after uploading a second PDF', async () => {
    fileServiceMocks.copyPaths.mockResolvedValueOnce({
      success: true,
      copiedFiles: [{ targetPath: 'agenteam_files/IROS2026_Final.pdf' }],
    });
    const { ref } = renderComposer();
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    Object.defineProperty(textarea, 'offsetParent', { configurable: true, get: () => document.body });
    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, get: () => 420 });
    Object.defineProperty(textarea, 'clientHeight', { configurable: true, get: () => 192 });

    const initialText = `${'长文本上下文\n'.repeat(12)}@agenteam_files/ICRA27_Commitment_2254.pdf `;
    fireEvent.change(textarea, { target: { value: initialText, selectionStart: initialText.length } });
    textarea.setSelectionRange(initialText.length, initialText.length);
    textarea.scrollTop = 0;

    // Simulate focus returning to body after native file picker closes
    textarea.blur();
    expect(document.activeElement).not.toBe(textarea);

    await act(async () => {
      await ref.current?.processDroppedFilePaths?.(['C:\\tmp\\IROS2026_Final.pdf']);
    });

    const expected = `${initialText}@agenteam_files/IROS2026_Final.pdf `;
    expect(textarea.value).toBe(expected);

    await waitFor(() => {
      expect(document.activeElement).toBe(textarea);
      expect(textarea.selectionStart).toBe(expected.length);
      expect(textarea.selectionEnd).toBe(expected.length);
      expect(textarea.scrollTop).toBe(420);
      expect(screen.getByTestId('chat-input-mention-backdrop').scrollTop).toBe(420);
    });
  });

  it('syncs caret scroll and backdrop across consecutive uploads and preserves Ctrl+Z undo', async () => {
    fileServiceMocks.copyPaths
      .mockResolvedValueOnce({
        success: true,
        copiedFiles: [{ targetPath: 'agenteam_files/first.pdf' }],
      })
      .mockResolvedValueOnce({
        success: true,
        copiedFiles: [{ targetPath: 'agenteam_files/second.pdf' }],
      });

    const { ref } = renderComposer();
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, get: () => 360 });
    Object.defineProperty(textarea, 'clientHeight', { configurable: true, get: () => 160 });

    const base = '请对比以下两篇论文：\n';
    fireEvent.change(textarea, { target: { value: base, selectionStart: base.length } });
    textarea.setSelectionRange(base.length, base.length);
    textarea.scrollTop = 0;

    await act(async () => {
      await ref.current?.processDroppedFilePaths?.(['C:\\tmp\\first.pdf']);
    });
    const afterFirst = `${base}@agenteam_files/first.pdf `;
    await waitFor(() => {
      expect(textarea.selectionStart).toBe(afterFirst.length);
      expect(textarea.scrollTop).toBe(360);
      expect(screen.getByTestId('chat-input-mention-backdrop').scrollTop).toBe(360);
    });

    textarea.scrollTop = 40;
    await act(async () => {
      await ref.current?.processDroppedFilePaths?.(['C:\\tmp\\second.pdf']);
    });
    const afterSecond = `${afterFirst}@agenteam_files/second.pdf `;
    await waitFor(() => {
      expect(textarea.value).toBe(afterSecond);
      expect(textarea.selectionStart).toBe(afterSecond.length);
      expect(textarea.scrollTop).toBe(360);
      expect(screen.getByTestId('chat-input-mention-backdrop').scrollTop).toBe(360);
    });

    // Ctrl+Z undoes the second uploaded reference cleanly
    fireEvent.keyDown(textarea, { key: 'z', ctrlKey: true });
    await waitFor(() => {
      expect(textarea.value).toBe(afterFirst);
    });
  });

  it('syncs backdrop scroll when inserting or appending references into an overflowing textarea', async () => {
    const { ref } = renderComposer();
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, get: () => 400 });
    Object.defineProperty(textarea, 'clientHeight', { configurable: true, get: () => 180 });

    const initial = `${'历史说明\n'.repeat(10)}`;
    fireEvent.change(textarea, { target: { value: initial, selectionStart: initial.length } });
    textarea.setSelectionRange(initial.length, initial.length);
    textarea.scrollTop = 0;

    await act(async () => {
      ref.current?.appendReferenceToken('@src/App.tsx');
    });

    await waitFor(() => {
      expect(textarea.scrollTop).toBe(400);
      expect(screen.getByTestId('chat-input-mention-backdrop').scrollTop).toBe(400);
    });

    textarea.scrollTop = 20;
    await act(async () => {
      ref.current?.insertReferences(['agenteam_files/spec.pdf']);
    });

    await waitFor(() => {
      expect(textarea.scrollTop).toBe(400);
      expect(screen.getByTestId('chat-input-mention-backdrop').scrollTop).toBe(400);
    });
  });
});
