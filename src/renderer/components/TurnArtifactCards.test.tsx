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

import { TurnFileEditSummary } from './TurnFileEditSummary';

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

  it('omits the section for internal files only', () => {
    render(<TurnArtifactCards content={[
      tool('Write', '/workspace/dispatch.txt'),
      tool('Edit', '/workspace/.claude/settings.json'),
      tool('Write', '/tmp/x.txt'),
      tool('Write', 'C:\\Users\\me\\AppData\\Local\\Temp\\out.html'),
    ]} />);
    expect(screen.queryByTestId('turn-artifacts')).toBeNull();
  });

  it('shows only deliverables from a mixed turn', () => {
    render(<TurnArtifactCards content={[
      tool('Write', '/workspace/.agenteam/inbox-refs/foo.md'),
      tool('Edit', '/workspace/PROMPT-foo.txt'),
      tool('Write', '/workspace/Templates/report.html'),
      tool('Edit', '/workspace/App.tsx'),
    ]} />);
    expect(cards().map((node) => node.title)).toEqual(['Templates/report.html', 'App.tsx']);
  });

  it.each([true, false])('keeps every edit when preview.html is recorded: %s', (recorded) => {
    const content = [
      tool('Write', 'template.html', {
        input: { file_path: 'template.html', content: '<script>const icons = /*ICONS*/{}</script>' },
      }),
      tool('Write', 'build.mjs'),
      tool('Write', 'check.mjs'),
    ];
    if (recorded) content.push(tool('Write', 'preview.html'));
    render(<>
      <TurnArtifactCards content={content} />
      <TurnFileEditSummary content={content} />
    </>);
    expect(screen.getByText(`本轮编辑 ${content.length} 个文件`)).toBeInTheDocument();
    if (recorded) expect(cards().map((node) => node.title)).toEqual(['preview.html']);
    else expect(screen.queryByTestId('turn-artifacts')).toBeNull();
  });

  it('omits memory and orchestration writes alongside user documents and code', () => {
    const paths = ['report.html', 'docs/notes.md', 'memory/today.md', 'workspace/impl-brief.md', 'src/renderer/App.tsx'];
    render(<TurnArtifactCards content={paths.map((path) => tool('Write', path))} />);
    expect(cards().map((node) => node.title)).toEqual(['report.html', 'docs/notes.md', 'src/renderer/App.tsx']);
    ['report.html', 'notes.md', 'App.tsx'].forEach((name) => expect(screen.getByText(name)).toBeVisible());
  });

  it('suppresses helper scripts even without a sibling preview or template', () => {
    const names = [
      'src/build.mjs', 'src/check.js', 'out/PREVIEW.HTML', 'out/BUILD.JS',
      'out/check.js', 'out/verify.mjs', 'out/screenshot.mjs', 'out/rebuild.js',
    ];
    render(<TurnArtifactCards content={names.map((name) => tool('Write', name))} />);
    expect(cards().map((node) => node.title)).toEqual([
      'out/PREVIEW.HTML', 'out/rebuild.js',
    ]);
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
          tool('Edit', '/C:/Users/me/work/delivery.txt'),
          tool('Write', '/D:/other/a.txt'),
        ]}
      />,
    );
    const card = (title: string) => cards().find((node) => node.title === title)!;
    fireEvent.click(card('delivery.txt'));
    expect(mocks.openFileTarget).toHaveBeenLastCalledWith(
      { scope: 'workspace', path: 'delivery.txt' },
      { displayPath: 'delivery.txt' },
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
        content={[
          tool('Write', '/workspace/.receipt-x.md'),
          ...Array.from({ length: 9 }, (_, index) => tool('Write', `/workspace/f${index}.ts`)),
        ]}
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
