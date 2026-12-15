import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/api/tauriClient', () => ({ isTauri: () => false }));

import { i18n } from '@/i18n';
import CustomTitleBar from './CustomTitleBar';

describe('CustomTitleBar update ready button', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  it('shows beta ready label plus restart install and invokes the callback', () => {
    const onRestartAndUpdate = vi.fn();
    render(
      <CustomTitleBar
        updateReady
        updateVersion="0.8.16"
        updateChannel="beta"
        onRestartAndUpdate={onRestartAndUpdate}
      />,
    );
    const button = screen.getByRole('button', { name: /内测版 v0\.8\.16.*重启安装/ });
    expect(button).toBeInTheDocument();
    fireEvent.click(button);
    expect(onRestartAndUpdate).toHaveBeenCalledTimes(1);
  });

  it('keeps stable ready copy unchanged', () => {
    render(<CustomTitleBar updateReady updateVersion="0.8.15" updateChannel="stable" />);
    expect(screen.getByRole('button', { name: '重启更新' })).toBeInTheDocument();
    expect(screen.queryByText(/内测版 v/)).not.toBeInTheDocument();
  });

  it('renders nothing when updateReady is false, including hidden preparing state', () => {
    const { container } = render(
      <CustomTitleBar updateReady={false} updateVersion={null} updatePreparing />,
    );
    expect(container.querySelector('button[title*="重启"]')).toBeNull();
    expect(screen.queryByText('重启安装')).not.toBeInTheDocument();
  });
});
