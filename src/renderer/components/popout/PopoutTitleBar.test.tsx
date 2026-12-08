import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/components/launcher/WorkspaceIcon', () => ({
  default: ({ icon }: { icon?: string }) => <span data-testid="workspace-icon">{icon ?? 'default'}</span>,
}));

vi.mock('@/components/Tip', () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import PopoutTitleBar from './PopoutTitleBar';

describe('PopoutTitleBar', () => {
  it('renders warm-paper titlebar with drag region, team name, session title, and action buttons', () => {
    const onFocusMain = vi.fn();
    const onToggleAlwaysOnTop = vi.fn();
    const onClose = vi.fn();

    const { container, rerender } = render(
      <PopoutTitleBar
        teamName="ATM修改"
        projectIcon="rocket"
        sessionTitle="项目负责人"
        alwaysOnTop={false}
        onFocusMain={onFocusMain}
        onToggleAlwaysOnTop={onToggleAlwaysOnTop}
        onClose={onClose}
      />,
    );

    const header = container.querySelector('[data-popout-titlebar]');
    expect(header).not.toBeNull();
    expect(header?.hasAttribute('data-tauri-drag-region')).toBe(true);
    expect(screen.getByTestId('workspace-icon').textContent).toBe('rocket');
    expect(container.querySelector('[data-popout-team-name]')?.textContent).toBe('ATM修改');
    expect(container.querySelector('[data-popout-session-title]')?.textContent).toBe('项目负责人');

    fireEvent.click(screen.getByRole('button', { name: 'popout.focusMain' }));
    expect(onFocusMain).toHaveBeenCalledTimes(1);

    const pinButton = screen.getByRole('button', { name: 'popout.pinWindow' });
    expect(pinButton.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(pinButton);
    expect(onToggleAlwaysOnTop).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'popout.closeWindow' }));
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <PopoutTitleBar
        teamName="ATM修改"
        projectIcon="rocket"
        sessionTitle="重命名后的对话"
        alwaysOnTop={true}
        onFocusMain={onFocusMain}
        onToggleAlwaysOnTop={onToggleAlwaysOnTop}
        onClose={onClose}
      />,
    );

    expect(container.querySelector('[data-popout-session-title]')?.textContent).toBe('重命名后的对话');
    const unpinButton = screen.getByRole('button', { name: 'popout.unpinWindow' });
    expect(unpinButton.getAttribute('aria-pressed')).toBe('true');
  });
});
