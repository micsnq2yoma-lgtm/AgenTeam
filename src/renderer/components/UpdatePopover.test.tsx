import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/Markdown', () => ({
  default: ({ children, compact }: { children: string; compact?: boolean }) => (
    <div data-testid="markdown-body" data-compact={String(Boolean(compact))}>
      {children}
    </div>
  ),
}));

import { i18n } from '@/i18n';
import UpdatePopover from './UpdatePopover';

describe('UpdatePopover', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  it('renders version badge, compact markdown notes, and available phase actions', () => {
    const onDownloadAvailable = vi.fn();
    const onSkipVersion = vi.fn();
    const onDismissForSession = vi.fn();
    const onClose = vi.fn();

    render(
      <UpdatePopover
        open
        phase="available"
        version="0.8.20"
        runningVersion="0.8.19"
        channel="stable"
        notes={'### 新增功能\n- 版本更新说明\n- 跳过此版本'}
        progress={null}
        onDownloadAvailable={onDownloadAvailable}
        onSkipVersion={onSkipVersion}
        onDismissForSession={onDismissForSession}
        onClose={onClose}
      />,
    );

    const dialog = screen.getByRole('dialog', { name: '版本更新说明' });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveAttribute('data-no-drag');
    expect(screen.getByText('v0.8.20')).toBeInTheDocument();
    expect(screen.getByText('v0.8.19 → v0.8.20')).toBeInTheDocument();
    const md = screen.getByTestId('markdown-body');
    expect(md).toHaveAttribute('data-compact', 'true');
    expect(md).toHaveTextContent('版本更新说明');

    // Primary button triggers download and keeps popover open
    fireEvent.click(screen.getByRole('button', { name: '下载并更新' }));
    expect(onDownloadAvailable).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    // Later calls session dismiss and closes popover
    fireEvent.click(screen.getByRole('button', { name: '稍后' }));
    expect(onDismissForSession).toHaveBeenCalledWith('0.8.20');
    expect(onClose).toHaveBeenCalledTimes(1);

    // Skip version calls skip and closes popover
    fireEvent.click(screen.getByRole('button', { name: '跳过此版本' }));
    expect(onSkipVersion).toHaveBeenCalledWith('0.8.20');
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('omits notes body without placeholder text when notes is null or empty', () => {
    render(
      <UpdatePopover
        open
        phase="ready"
        version="0.8.20"
        runningVersion="0.8.19"
        channel="stable"
        notes={null}
        progress={null}
        onRestartAndUpdate={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.queryByTestId('markdown-body')).not.toBeInTheDocument();
    expect(screen.queryByText(/暂无更新说明/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重启更新' })).toBeInTheDocument();
  });

  it('shows progress bar and disabled primary button while downloading', () => {
    render(
      <UpdatePopover
        open
        phase="downloading"
        version="0.8.20"
        runningVersion="0.8.19"
        channel="stable"
        notes="- 性能优化"
        progress={64}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText('正在下载 64%')).toBeInTheDocument();
    const btn = screen.getByRole('button', { name: '下载中…' });
    expect(btn).toBeDisabled();
  });

  it('invokes onRestartAndUpdate in ready phase and closes on Escape or outside click', () => {
    const onRestartAndUpdate = vi.fn();
    const onClose = vi.fn();

    render(
      <div>
        <button type="button" data-testid="outside">
          outside
        </button>
        <UpdatePopover
          open
          phase="ready"
          version="0.8.20"
          channel="stable"
          notes="- 修复已知问题"
          progress={null}
          onRestartAndUpdate={onRestartAndUpdate}
          onClose={onClose}
        />
      </div>,
    );

    fireEvent.click(screen.getByRole('button', { name: '重启更新' }));
    expect(onRestartAndUpdate).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.mouseDown(screen.getByTestId('outside'));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
