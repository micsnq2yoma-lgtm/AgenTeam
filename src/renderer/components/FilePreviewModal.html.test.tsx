import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildHtmlPreviewSrcDoc, HTML_PREVIEW_CSP } from '@/utils/htmlPreviewSandbox';
import FilePreviewModal from './FilePreviewModal';

vi.mock('@/hooks/useWorkspaceFileService', () => ({
  useWorkspaceFileService: () => ({ isAvailable: true, readPreview: vi.fn(), saveFile: vi.fn().mockResolvedValue({}) }),
}));
vi.mock('@/hooks/useWorkspaceChangeSignal', () => ({ useWorkspaceChangeSignal: () => 0 }));
vi.mock('@/components/Toast', () => ({
  useToast: () => ({ showToast: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }),
}));
vi.mock('./Tip', () => ({ default: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('./MonacoEditor', () => ({
  default: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
    <textarea data-testid="monaco-editor" value={value} onChange={event => onChange(event.currentTarget.value)} />
  ),
}));

const base = {
  name: 'report.html', content: '<h1>Report</h1>', size: 15, path: 'out/report.html', workspacePath: '/workspace', onClose: vi.fn(),
};
const frame = () => document.querySelector('iframe');
const mode = (name: '预览' | '源码') => screen.getByRole('button', { name });

afterEach(cleanup);

describe('FilePreviewModal HTML preview', () => {
  it.each([['split', true], ['fullscreen', false]])('opens the sandboxed preview first in %s', (_surface, embedded) => {
    render(<FilePreviewModal {...base} embedded={embedded} />);
    expect(mode('预览').getAttribute('aria-pressed')).toBe('true');
    expect(mode('源码').getAttribute('aria-pressed')).toBe('false');
    expect(frame()?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame()?.hasAttribute('src')).toBe(false);
    expect(frame()?.getAttribute('srcdoc')).toBe(buildHtmlPreviewSrcDoc(base.content));
    expect(screen.queryByTestId('monaco-editor')).toBeNull();
  });

  it('keeps the locked policy ahead of a permissive policy in the file', () => {
    render(<FilePreviewModal {...base} embedded content={'<head><meta http-equiv="Content-Security-Policy" content="connect-src *"></head>'} />);
    const doc = new DOMParser().parseFromString(frame()?.getAttribute('srcdoc') ?? '', 'text/html');
    expect(doc.head.firstElementChild?.getAttribute('content')).toBe(HTML_PREVIEW_CSP);
    expect(doc.querySelectorAll('meta[http-equiv]')).toHaveLength(2);
  });

  it('switches to source and previews unsaved edits on return', async () => {
    render(<FilePreviewModal {...base} embedded />);
    fireEvent.click(mode('源码'));
    const editor = await screen.findByTestId<HTMLTextAreaElement>('monaco-editor');
    expect(editor.value).toBe(base.content);
    expect(frame()).toBeNull();
    fireEvent.change(editor, { target: { value: '<h1>Edited</h1>' } });
    fireEvent.click(mode('预览'));
    expect(frame()?.getAttribute('srcdoc')).toBe(buildHtmlPreviewSrcDoc('<h1>Edited</h1>'));
  });

  it.each([{ initialEditMode: true }, { initialLineNumber: 3 }, { focusTarget: { requestId: 1, lineNumber: 3 } }])(
    'honors a source intent: %j', async (intent) => {
      render(<FilePreviewModal {...base} embedded {...intent} />);
      expect(await screen.findByTestId('monaco-editor')).toBeTruthy();
      expect(frame()).toBeNull();
    });

  it('returns to preview for the next file', async () => {
    const view = render(<FilePreviewModal {...base} embedded initialEditMode />);
    await screen.findByTestId('monaco-editor');
    view.rerender(<FilePreviewModal {...base} embedded name="next.htm" path="next.htm" content="<p>next</p>" />);
    expect(frame()?.getAttribute('srcdoc')).toBe(buildHtmlPreviewSrcDoc('<p>next</p>'));
  });

  it('jumps to source when a line target arrives for the open file', async () => {
    const view = render(<FilePreviewModal {...base} embedded />);
    view.rerender(<FilePreviewModal {...base} embedded focusTarget={{ requestId: 7, lineNumber: 2 }} />);
    expect(await screen.findByTestId('monaco-editor')).toBeTruthy();
  });

  it('shows the read error with an explicit browser action and no frame', () => {
    render(<FilePreviewModal {...base} embedded content="" size={0} error="File too large" onSwitchToBrowser={vi.fn()} />);
    expect(screen.getByText('File too large')).toBeTruthy();
    expect(screen.getByRole('button', { name: '网页预览' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '源码' })).toBeNull();
    expect(frame()).toBeNull();
  });

  it('leaves other code files without the switch', async () => {
    render(<FilePreviewModal {...base} embedded name="a.ts" path="a.ts" />);
    await screen.findByTestId('monaco-editor');
    expect(screen.queryByRole('button', { name: '源码' })).toBeNull();
  });
});
