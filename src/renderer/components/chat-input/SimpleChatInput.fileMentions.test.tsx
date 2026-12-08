import { createRef } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ImagePreviewProvider } from '@/context/ImagePreviewContext';
import { ToastProvider } from '@/components/Toast';
import SimpleChatInput from '../SimpleChatInput';
import type { SimpleChatInputHandle, SimpleChatInputProps } from './types';

vi.mock('@/hooks/useWorkspaceFileService', () => ({
  useWorkspaceFileService: () => ({
    isAvailable: true,
    listSlashCommands: vi.fn(async () => ({ success: true, commands: [] })),
    importBase64Files: vi.fn(async () => ({ success: true, files: [] })),
    copyPaths: vi.fn(async () => ({ success: true, copiedFiles: [] })),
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

  it('pauses transparent backdrop overlay during IME composition and restores it on compositionEnd', () => {
    renderComposer();
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    const text = '请看 @src/App.tsx ';
    fireEvent.change(textarea, { target: { value: text, selectionStart: text.length } });
    expect(screen.getByTestId('chat-input-mention-backdrop')).toBeTruthy();
    expect(textarea.className).toContain('text-transparent');

    fireEvent.compositionStart(textarea);
    expect(screen.queryByTestId('chat-input-mention-backdrop')).toBeNull();
    expect(textarea.className).not.toContain('text-transparent');

    fireEvent.compositionEnd(textarea);
    expect(screen.getByTestId('chat-input-mention-backdrop')).toBeTruthy();
    expect(textarea.className).toContain('text-transparent');
  });

  it('auto-quotes whitespace paths inserted via ref.insertReferences and highlights them cleanly', async () => {
    const { ref } = renderComposer();
    await act(async () => {
      ref.current?.insertReferences(['agenteam_files/my long report.pdf', 'src/components/']);
    });
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(textarea.value).toBe('@"agenteam_files/my long report.pdf" @src/components/');
    const chips = screen.getByTestId('chat-input-file-mention-chips');
    expect(chips.querySelector('[data-mention-kind="file"]')).toHaveTextContent('my long report.pdf');
    expect(chips.querySelector('[data-mention-kind="folder"]')).toHaveTextContent('components/');
  });
});
