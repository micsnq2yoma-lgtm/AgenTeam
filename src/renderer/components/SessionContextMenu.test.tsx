import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { createRef } from 'react';

import type { SessionMetadata } from '@/api/sessionClient';
import SessionContextMenu from '@/components/SessionContextMenu';
import { i18n } from '@/i18n';

vi.mock('@/components/session-tags/SessionTagMenuItem', () => ({
  default: () => null,
}));

function makeSession(overrides: Partial<SessionMetadata> = {}): SessionMetadata {
  return {
    id: 'session-agent-1',
    agentDir: '/tmp/team-a',
    title: '顾问团队负责人',
    createdAt: '2026-12-12T00:00:00.000Z',
    lastActiveAt: '2026-12-12T00:00:00.000Z',
    ...overrides,
  };
}

describe('SessionContextMenu agent terminology', () => {
  it('renders agent labels for copying ID and starring, and invokes callbacks', () => {
    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    const anchorRef = createRef<HTMLButtonElement>();
    anchorRef.current = anchor;

    const onClose = vi.fn();
    const onCopySessionId = vi.fn();
    const onToggleFavorite = vi.fn();

    render(
      <I18nextProvider i18n={i18n}>
        <SessionContextMenu
          open
          onClose={onClose}
          anchorRef={anchorRef}
          session={makeSession({ favorite: false })}
          deleteProtected={false}
          onCopySessionId={onCopySessionId}
          onToggleFavorite={onToggleFavorite}
          onRenameSession={vi.fn(async () => null)}
          onShowStats={vi.fn()}
          onDelete={vi.fn()}
          onSessionMutationStart={vi.fn(() => 1)}
        />
      </I18nextProvider>,
    );

    const copyItem = screen.getByText('复制智能体 ID');
    const starItem = screen.getByText('收藏智能体');
    expect(copyItem).toBeInTheDocument();
    expect(starItem).toBeInTheDocument();
    expect(screen.queryByText('复制任务 ID')).toBeNull();
    expect(screen.queryByText('收藏任务')).toBeNull();

    fireEvent.click(copyItem);
    expect(onCopySessionId).toHaveBeenCalledTimes(1);

    fireEvent.click(starItem);
    expect(onToggleFavorite).toHaveBeenCalledTimes(1);

    anchor.remove();
  });

  it('renders unstar agent label when already favorited', () => {
    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    const anchorRef = createRef<HTMLButtonElement>();
    anchorRef.current = anchor;

    render(
      <I18nextProvider i18n={i18n}>
        <SessionContextMenu
          open
          onClose={vi.fn()}
          anchorRef={anchorRef}
          session={makeSession({ favorite: true })}
          deleteProtected={false}
          onCopySessionId={vi.fn()}
          onToggleFavorite={vi.fn()}
          onRenameSession={vi.fn(async () => null)}
          onShowStats={vi.fn()}
          onDelete={vi.fn()}
          onSessionMutationStart={vi.fn(() => 1)}
        />
      </I18nextProvider>,
    );

    expect(screen.getByText('取消收藏智能体')).toBeInTheDocument();
    anchor.remove();
  });

  it('shows duplicate agent name error returned by rename handler without swallowing it', async () => {
    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    const anchorRef = createRef<HTMLButtonElement>();
    anchorRef.current = anchor;

    const onRenameSession = vi.fn(async () => {
      const err = new Error('当前团队已存在同名智能体「Claude 顾问」') as Error & { status?: number; code?: string };
      err.status = 409;
      err.code = 'EMPLOYEE_NAME_DUPLICATE';
      throw err;
    });

    render(
      <I18nextProvider i18n={i18n}>
        <SessionContextMenu
          open
          onClose={vi.fn()}
          anchorRef={anchorRef}
          session={makeSession({ favorite: false })}
          deleteProtected={false}
          onCopySessionId={vi.fn()}
          onToggleFavorite={vi.fn()}
          onRenameSession={onRenameSession}
          onShowStats={vi.fn()}
          onDelete={vi.fn()}
          onSessionMutationStart={vi.fn(() => 1)}
        />
      </I18nextProvider>,
    );

    fireEvent.click(screen.getByText('重命名'));
    const input = await screen.findByRole('textbox');
    fireEvent.change(input, { target: { value: 'Claude 顾问' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('当前团队已存在同名智能体「Claude 顾问」');
    anchor.remove();
  });
});
