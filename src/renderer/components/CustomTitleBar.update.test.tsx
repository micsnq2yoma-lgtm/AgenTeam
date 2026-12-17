import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/api/tauriClient', () => ({ isTauri: () => false }));
vi.mock('@/components/Markdown', () => ({
  default: ({ children }: { children: string }) => <div data-testid="markdown-body">{children}</div>,
}));

import { i18n } from '@/i18n';
import CustomTitleBar from './CustomTitleBar';

describe('CustomTitleBar update pill and popover', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  it('never offers a stale beta package for restart', () => {
    render(<CustomTitleBar updateReady updatePhase="ready" updateVersion="0.8.22"
      updateChannel="beta" onRestartAndUpdate={vi.fn()} />);
    expect(screen.queryByText(/0[.]8[.]22/)).toBeNull();
  });

  it.each(['0.8.21', null])('detaches an open popover on obsolete channel (%s)', version => {
    const onDownloadAvailable = vi.fn();
    const onRestartAndUpdate = vi.fn();
    const actions = { onDownloadAvailable, onRestartAndUpdate };
    const { rerender } = render(<CustomTitleBar {...actions} updatePhase="available"
      updateVersion="0.8.20" updateChannel="stable" />);
    fireEvent.click(screen.getByRole('button', { name: '新版本 v0.8.20' }));
    const oldButton = screen.getByRole('button', { name: '下载并更新' });
    rerender(<CustomTitleBar {...actions} updateReady updateVersion={version} updateChannel="beta" />);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: /重启|下载|新版本|内测/ })).toBeNull();
    fireEvent.click(oldButton);
    expect(onDownloadAvailable).not.toHaveBeenCalled();
    expect(onRestartAndUpdate).not.toHaveBeenCalled();
  });

  it('shows stable pill and opens popover instead of restarting directly on click', () => {
    const onRestartAndUpdate = vi.fn();
    render(
      <CustomTitleBar
        updateReady
        updatePhase="ready"
        updateVersion="0.8.20"
        runningVersion="0.8.19"
        updateChannel="stable"
        updateNotes="- 正式改进"
        onRestartAndUpdate={onRestartAndUpdate}
      />,
    );
    const pill = screen.getByRole('button', { name: /新版本 v0\.8\.20/ });
    expect(pill).toBeInTheDocument();
    fireEvent.click(pill);
    // Clicking the titlebar pill opens UpdatePopover, never directly calls restartAndUpdate
    expect(onRestartAndUpdate).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: '版本更新说明' })).toBeInTheDocument();

    // Clicking "重启更新" inside the popover invokes onRestartAndUpdate
    fireEvent.click(screen.getByRole('button', { name: '重启更新' }));
    expect(onRestartAndUpdate).toHaveBeenCalledTimes(1);
  });

  it('shows available version pill, opens popover, and supports download / skip / later', () => {
    const onDownloadAvailable = vi.fn();
    const onSkipVersion = vi.fn();
    const onDismissForSession = vi.fn();
    render(
      <CustomTitleBar
        updatePhase="available"
        updateVersion="0.8.20"
        runningVersion="0.8.19"
        updateChannel="stable"
        updateNotes="- 新特性"
        onDownloadAvailable={onDownloadAvailable}
        onSkipVersion={onSkipVersion}
        onDismissForSession={onDismissForSession}
      />,
    );

    const pill = screen.getByRole('button', { name: '新版本 v0.8.20' });
    fireEvent.click(pill);
    expect(screen.getByRole('dialog', { name: '版本更新说明' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '下载并更新' }));
    expect(onDownloadAvailable).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '稍后' }));
    expect(onDismissForSession).toHaveBeenCalledWith('0.8.20');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('shows downloading progress on pill and hides pill when sessionDismissedVersion matches', () => {
    const { rerender } = render(
      <CustomTitleBar
        updatePhase="downloading"
        updateVersion="0.8.20"
        updateProgress={42}
      />,
    );
    expect(screen.getByRole('button', { name: '下载中 42%' })).toBeInTheDocument();

    rerender(
      <CustomTitleBar
        updatePhase="downloading"
        updateVersion="0.8.20"
        updateProgress={42}
        sessionDismissedVersion="0.8.20"
      />,
    );
    expect(screen.queryByRole('button', { name: /下载中/ })).not.toBeInTheDocument();
  });

  it('renders nothing when no update is active or preparing in ready-only legacy mode', () => {
    const { container } = render(
      <CustomTitleBar updateReady={false} updateVersion={null} updatePreparing />,
    );
    expect(container.querySelector('button[title*="重启"]')).toBeNull();
    expect(screen.queryByText('重启安装')).not.toBeInTheDocument();
  });
});
