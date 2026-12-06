import { describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { sessionMentionPicks, type SessionWorkspaceMeta } from './useMentionPicker';

const sessions = [
  { id: 'current-0001', agentDir: '/w/日常助理', title: '当前会话', lastActiveAt: '2026-12-02T09:00:00Z' },
  { id: 'same-old-01', agentDir: '/w/日常助理', title: '周报整理', lastActiveAt: '2026-11-30T09:00:00Z' },
  { id: 'same-new-01', agentDir: '/w/日常助理', title: 'SubVault 面板', lastActiveAt: '2026-12-01T09:00:00Z' },
  { id: 'other-0001', agentDir: 'C:\\w\\advisor-dir', title: '顾问团队负责人', lastActiveAt: '2026-12-02T08:00:00Z' },
  { id: 'other-0002', agentDir: 'C:\\w\\报销助理', title: '11 月发票', lastActiveAt: '2026-12-01T08:00:00Z' },
  { id: 'archived-01', agentDir: '/w/legacy', title: '旧归档任务', lastActiveAt: '2026-12-03T08:00:00Z' },
  { id: 'hidden-01', agentDir: '/w/system-internal', title: '内部任务', lastActiveAt: '2026-12-03T07:00:00Z' },
  { id: 'untitled-01', agentDir: '/w/日常助理', title: '  ', lastActiveAt: '2026-12-02T08:30:00Z' },
];

const workspaces: SessionWorkspaceMeta[] = [
  { path: '/w/日常助理', name: '日常助理', agentId: 'agent-daily' },
  { path: 'c:/w/advisor-dir/', name: '顾问团队', agentId: 'agent-advisor' },
  { path: 'C:\\w\\报销助理', name: '报销助理', agentId: 'agent-expense' },
  { path: '/w/legacy', name: '已归档项目', agentId: 'agent-legacy', archived: true },
  { path: '/w/system-internal', name: '系统内置', agentId: 'agent-hidden', visible: false },
];

describe('session mention picks', () => {
  it('offers same-workspace sessions newest first, followed by active cross-project sessions, never current or archived/hidden', () => {
    const picks = sessionMentionPicks(sessions, '', '/w/日常助理', 'current-0001', workspaces);
    expect(picks.map(pick => pick.id)).toEqual([
      'same-new-01',
      'same-old-01',
      'other-0001',
      'other-0002',
    ]);
    expect(picks[0]).toMatchObject({ id: 'same-new-01', workspaceName: '日常助理', sameWorkspace: true, agentId: 'agent-daily' });
    expect(picks[2]).toMatchObject({ id: 'other-0001', title: '顾问团队负责人', workspaceName: '顾问团队', sameWorkspace: false, agentId: 'agent-advisor' });
  });

  it('searches across workspaces by title, resolved project display name, and multi-token Chinese queries', () => {
    expect(sessionMentionPicks(sessions, '顾问团队负责人', '/w/日常助理', 'current-0001', workspaces)).toEqual([
      {
        id: 'other-0001',
        title: '顾问团队负责人',
        workspaceName: '顾问团队',
        sameWorkspace: false,
        lastActiveAt: '2026-12-02T08:00:00Z',
        agentId: 'agent-advisor',
      },
    ]);
    expect(sessionMentionPicks(sessions, '顾问 负责人', '/w/日常助理', 'current-0001', workspaces).map(p => p.id)).toEqual([
      'other-0001',
    ]);
    expect(sessionMentionPicks(sessions, '日常', '/w/日常助理', null, workspaces).map(pick => pick.id)).toEqual([
      'current-0001',
      'same-new-01',
      'same-old-01',
    ]);
  });

  it('normalizes Windows paths for sameWorkspace and distinguishes duplicate task titles across projects', () => {
    const dupSessions = [
      { id: 'win-other', agentDir: 'C:\\Work\\Advisor', title: '负责人', lastActiveAt: '2026-12-05T10:00:00Z' },
      { id: 'win-same', agentDir: 'c:/work/main/', title: '负责人', lastActiveAt: '2026-12-04T10:00:00Z' },
    ];
    const winWorkspaces: SessionWorkspaceMeta[] = [
      { path: 'C:\\Work\\Main', name: '主项目', agentId: 'agent-main' },
      { path: 'C:/Work/Advisor', name: '顾问团队', agentId: 'agent-advisor' },
    ];
    const picks = sessionMentionPicks(dupSessions, '负责人', 'C:\\Work\\Main', null, winWorkspaces);
    expect(picks).toEqual([
      { id: 'win-same', title: '负责人', workspaceName: '主项目', sameWorkspace: true, lastActiveAt: '2026-12-04T10:00:00Z', agentId: 'agent-main' },
      { id: 'win-other', title: '负责人', workspaceName: '顾问团队', sameWorkspace: false, lastActiveAt: '2026-12-05T10:00:00Z', agentId: 'agent-advisor' },
    ]);
  });

  it('handles workspaces with no other projects gracefully', () => {
    const onlyLocal = [
      { id: 'local-1', agentDir: '/w/only', title: '本地任务', lastActiveAt: '2026-12-05T10:00:00Z' },
    ];
    expect(sessionMentionPicks(onlyLocal, '', '/w/only', null)).toEqual([
      { id: 'local-1', title: '本地任务', workspaceName: 'only', sameWorkspace: true, lastActiveAt: '2026-12-05T10:00:00Z' },
    ]);
  });
});
