import { describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { sessionMentionPicks } from './useMentionPicker';

const sessions = [
  { id: 'current-0001', agentDir: '/w/日常助理', title: '当前会话', lastActiveAt: '2026-12-02T09:00:00Z' },
  { id: 'same-old-01', agentDir: '/w/日常助理', title: '周报整理', lastActiveAt: '2026-11-30T09:00:00Z' },
  { id: 'same-new-01', agentDir: '/w/日常助理', title: 'SubVault 面板', lastActiveAt: '2026-12-01T09:00:00Z' },
  { id: 'other-0001', agentDir: 'C:\\w\\报销助理', title: '11 月发票', lastActiveAt: '2026-12-02T08:00:00Z' },
  { id: 'untitled-01', agentDir: '/w/日常助理', title: '  ', lastActiveAt: '2026-12-02T08:30:00Z' },
];

describe('session mention picks', () => {
  it('offers this workspace newest first and never the current conversation', () => {
    expect(sessionMentionPicks(sessions, '', '/w/日常助理', 'current-0001').map(pick => pick.id)).toEqual([
      'same-new-01',
      'same-old-01',
    ]);
  });

  it('only shows other workspaces when the user searches, after same-workspace matches', () => {
    const picks = sessionMentionPicks(sessions, '发票', '/w/日常助理', 'current-0001');
    expect(picks).toEqual([
      { id: 'other-0001', title: '11 月发票', workspaceName: '报销助理', sameWorkspace: false, lastActiveAt: '2026-12-02T08:00:00Z' },
    ]);
    expect(sessionMentionPicks(sessions, '日常', '/w/日常助理', null).map(pick => pick.id)).toEqual([
      'current-0001',
      'same-new-01',
      'same-old-01',
    ]);
  });
});
