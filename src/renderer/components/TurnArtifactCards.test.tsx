import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { ContentBlock, ToolUseSimple } from '@/types/chat';

const mocks = vi.hoisted(() => ({ openFileTarget: vi.fn(), workspacePath: '/workspace' }));
vi.mock('@/context/FileActionContext', () => ({
  useFileAction: () => ({
    workspacePath: mocks.workspacePath,
    openFileTarget: mocks.openFileTarget,
    openFileTargetMenu: vi.fn(),
  }),
}));

import { TurnArtifactCards } from './TurnArtifactCards';

let nextId = 0;
function tool(name: 'Write' | 'Edit', filePath: string, patch: Partial<ToolUseSimple> = {}): ContentBlock {
  const input = name === 'Write'
    ? { file_path: filePath, content: 'hello' }
    : { file_path: filePath, old_string: 'a', new_string: 'b' };
  return {
    type: 'tool_use',
    tool: {
      id: `tool-${nextId++}`,
      name,
      input,
      inputJson: JSON.stringify(input),
      result: 'ok',
      ...patch,
    } as ToolUseSimple,
  };
}

const cards = () => within(screen.getByTestId('turn-artifacts')).getAllByRole('button');

describe('TurnArtifactCards', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.workspacePath = '/workspace';
    await i18n.changeLanguage('zh-CN');
  });

  it('derives one card per file from Write and Edit, previewable files first', () => {
    render(
      <TurnArtifactCards
        content={[
          { type: 'text', text: '完成' },
          tool('Edit', '/workspace/src/a.ts'),
          tool('Write', '/workspace/report.html'),
          tool('Edit', '/workspace/report.html'),
          tool('Write', '/workspace/docs/notes.md'),
        ]}
      />,
    );
    expect(cards().map((node) => node.title)).toEqual(['report.html', 'docs/notes.md', 'src/a.ts']);
    expect(cards()[0]).toHaveTextContent('HTML');
    expect(cards()[1]).toHaveTextContent('Markdown');
    expect(cards()[2]).toHaveTextContent('TS');
  });

  it('marks only HTML files for direct viewing', () => {
    render(
      <TurnArtifactCards
        content={[
          tool('Write', '/workspace/a.html'),
          tool('Write', '/workspace/b.HTM'),
          tool('Write', '/workspace/c.md'),
        ]}
      />,
    );
    expect(cards().map((node) => node.textContent!.includes('直览'))).toEqual([true, true, false]);
  });

  it('opens a card through the existing preview action', () => {
    render(<TurnArtifactCards content={[tool('Write', '/workspace/out/report.html')]} />);
    fireEvent.click(cards()[0]);
    expect(mocks.openFileTarget).toHaveBeenCalledWith(
      { scope: 'workspace', path: 'out/report.html' },
      { displayPath: 'out/report.html' },
    );
  });

  it('ignores unfinished and failed writes, and renders nothing without files', () => {    const { container } = render(
      <TurnArtifactCards
        content={[
          { type: 'text', text: '没有文件' },
          tool('Write', '/workspace/failed.html', { isError: true }),
          tool('Write', '/workspace/pending.html', { result: undefined, isLoading: true }),
        ]}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('resolves Antigravity Windows drive paths that carry a leading slash', () => {
    mocks.workspacePath = 'C:\\Users\\me\\work';
    render(
      <TurnArtifactCards
        content={[
          tool('Edit', '/C:/Users/me/work/dispatch.txt'),
          tool('Write', '/D:/other/a.txt'),
        ]}
      />,
    );
    const card = (title: string) => cards().find((node) => node.title === title)!;
    fireEvent.click(card('dispatch.txt'));
    expect(mocks.openFileTarget).toHaveBeenLastCalledWith(
      { scope: 'workspace', path: 'dispatch.txt' },
      { displayPath: 'dispatch.txt' },
    );
    fireEvent.click(card('D:/other/a.txt'));
    expect(mocks.openFileTarget).toHaveBeenLastCalledWith(
      { scope: 'local', path: 'D:/other/a.txt' },
      { displayPath: 'D:/other/a.txt' },
    );
  });

  it('stays compact for a large turn and expands on request', () => {
    const onLayoutChange = vi.fn();
    render(
      <TurnArtifactCards
        onLayoutChange={onLayoutChange}
        content={Array.from({ length: 9 }, (_, index) => tool('Write', `/workspace/f${index}.ts`))}
      />,
    );
    expect(cards()).toHaveLength(5);
    fireEvent.click(screen.getByRole('button', { name: '展开其余 5 个' }));
    expect(onLayoutChange).toHaveBeenCalledWith(true);
    expect(cards()).toHaveLength(10);
    fireEvent.click(screen.getByRole('button', { name: '收起' }));
    expect(cards()).toHaveLength(5);
  });
});
