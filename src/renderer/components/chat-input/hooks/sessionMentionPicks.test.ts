import { describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import {
  buildMentionTeamGroups,
  isAutomationMentionSession,
  sessionMentionPicks,
  shouldTerminateMentionQuery,
  type SessionWorkspaceMeta,
} from './useMentionPicker';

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
  it('does not resurrect deleted teams from history, including while projects load', () => {
    const orphan = { ...sessions[0]!, id: 'gone', agentDir: '/deleted/aaa', title: 'ghost' };
    for (const directory of [workspaces, []]) {
      const data = [...sessions, orphan];
      const groups = buildMentionTeamGroups(data, '/w/日常助理', null, directory);
      expect(groups.flatMap(group => group.sessions.map(item => item.id))).not.toContain('gone');
      expect(groups.map(group => group.name)).not.toContain('aaa');
      expect(sessionMentionPicks(data, 'ghost', '/w/日常助理', null, directory)).toEqual([]);
    }
  });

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

  it('excludes scheduled/automation/maintenance sessions and keeps real collaborative sessions', () => {
    const mixed = [
      {
        id: 'desktop-chat',
        agentDir: '/w/日常助理',
        title: '正常桌面对话',
        lastActiveAt: '2026-12-05T10:00:00Z',
        origin: { kind: 'desktop' as const, surface: 'new_chat_button' as const },
      },
      {
        id: 'im-owner',
        agentDir: 'C:\\w\\advisor-dir',
        title: '顾问团队负责人',
        lastActiveAt: '2026-12-05T10:05:00Z',
        origin: { kind: 'agent-channel' as const, surface: 'channel_message' as const },
      },
      {
        id: 'inbox-collab',
        agentDir: 'C:\\w\\advisor-dir',
        title: '跨会话协作',
        lastActiveAt: '2026-12-05T10:04:00Z',
        origin: { kind: 'session-inbox' as const, surface: 'session_send' as const },
      },
      {
        id: 'legacy-normal',
        agentDir: '/w/日常助理',
        title: '旧版正常对话',
        lastActiveAt: '2026-12-05T09:50:00Z',
      },
      {
        id: 'auto-task-run',
        agentDir: '/w/日常助理',
        title: 'Handle V0.7.10 Release CI Failure',
        lastActiveAt: '2026-12-05T10:10:00Z',
        origin: { kind: 'automation' as const, surface: 'task_run' as const },
      },
      {
        id: 'auto-cron',
        agentDir: '/w/日常助理',
        title: 'Report PR #25 CI Status',
        lastActiveAt: '2026-12-05T10:09:00Z',
        origin: { kind: 'automation' as const, surface: 'cron' as const },
      },
      {
        id: 'auto-notify',
        agentDir: '/w/日常助理',
        title: 'PR 24 CI Passed',
        lastActiveAt: '2026-12-05T10:08:00Z',
        origin: { kind: 'automation' as const, surface: 'task_notification' as const },
      },
      {
        id: 'auto-memory',
        agentDir: '/w/日常助理',
        title: 'Nightly Memory Update',
        lastActiveAt: '2026-12-05T10:07:00Z',
        origin: { kind: 'automation' as const, surface: 'memory_update' as const },
      },
      {
        id: 'legacy-cron-id',
        agentDir: '/w/日常助理',
        title: 'AgenTeam v0.7.10 Release Readiness',
        lastActiveAt: '2026-12-05T10:06:00Z',
        cronTaskId: 'cron-123',
      },
      {
        id: 'legacy-cron-source',
        agentDir: '/w/日常助理',
        title: 'Legacy Cron Watch',
        lastActiveAt: '2026-12-05T10:05:30Z',
        source: 'cron',
      },
      {
        id: 'channel-heartbeat',
        agentDir: '/w/日常助理',
        title: 'Heartbeat Check',
        lastActiveAt: '2026-12-05T10:05:10Z',
        origin: { kind: 'agent-channel' as const, surface: 'channel_heartbeat' as const },
      },
    ];
    expect(isAutomationMentionSession(mixed[4])).toBe(true);
    expect(isAutomationMentionSession(mixed[1])).toBe(false);
    expect(sessionMentionPicks(mixed, '', '/w/日常助理', null, workspaces).map(p => p.id)).toEqual([
      'desktop-chat',
      'legacy-normal',
      'im-owner',
      'inbox-collab',
    ]);
  });

  it('terminates @ mention queries on whitespace or sentence punctuation while preserving path and ID characters', () => {
    for (const q of ['对话，继续', '说明。', '第一、第二', 'a,b', 'a;b', 'a:b', '什么？', '好！', '换行\n后', '带 空格']) {
      expect(shouldTerminateMentionQuery(q)).toBe(true);
    }
    for (const q of ['', '顾问团队负责人', 'src/renderer/App.tsx', 'C:\\work\\file_1-v0.7.11', 'PR#30']) {
      expect(shouldTerminateMentionQuery(q)).toBe(false);
    }
  });

  it('matches GlobalSidebar Layer 1 visibility: hides archived turn-reset sessions, hidden sessions, deleted employee tombstones, and non-roster group peers while resolving employee names', () => {
    const teamWorkspaces: SessionWorkspaceMeta[] = [
      { path: '/w/agenteam', name: 'AgenTeam', id: 'proj-ag', agentId: 'agent-ag' },
      { path: '/w/advisor', name: '顾问团队', id: 'proj-adv', agentId: 'agent-adv' },
    ];
    const employees = [
      {
        id: 'emp-reviewer',
        name: '交叉核验专员（Gemini）',
        teamAgentId: 'agent-ag',
        activeSessionId: 's-active',
        archivedSessionIds: ['s-reset-1', 's-reset-2'],
      },
      {
        id: 'emp-group-bound',
        name: '群聊绑定员工',
        teamAgentId: 'agent-ag',
        activeSessionId: 's-group-bound',
        archivedSessionIds: [],
      },
    ];
    const deletedSessions = new Set<string>(['s-deleted-tombstone']);
    const mixedSessions = [
      { id: 's-active', agentDir: '/w/agenteam', title: '旧标题', lastActiveAt: '2026-12-23T10:00:00Z', employeeId: 'emp-reviewer' },
      { id: 's-reset-1', agentDir: '/w/agenteam', title: '交叉核验专员（Gemini）', lastActiveAt: '2026-12-22T10:00:00Z', employeeId: 'emp-reviewer' },
      { id: 's-reset-2', agentDir: '/w/agenteam', title: '交叉核验专员（Gemini）', lastActiveAt: '2026-12-21T10:00:00Z', employeeId: 'emp-reviewer' },
      { id: 's-hidden', agentDir: '/w/agenteam', title: '隐藏会话', lastActiveAt: '2026-12-23T09:00:00Z', hidden: true },
      { id: 's-deleted-tombstone', agentDir: '/w/agenteam', title: '已解雇员工残留', lastActiveAt: '2026-12-23T08:00:00Z' },
      {
        id: 's-group-peer-unowned',
        agentDir: '/w/agenteam',
        title: '非在编群聊镜像',
        lastActiveAt: '2026-12-23T07:00:00Z',
        origin: { kind: 'agent-channel' as const, surface: 'channel_message' as const, imGroup: true },
      },
      {
        id: 's-group-bound',
        agentDir: '/w/agenteam',
        title: '群聊会话原标题',
        lastActiveAt: '2026-12-23T06:00:00Z',
        origin: { kind: 'agent-channel' as const, surface: 'channel_message' as const, imGroup: true },
      },
      { id: 's-advisor-1', agentDir: '/w/advisor', title: '架构顾问', lastActiveAt: '2026-12-23T05:00:00Z' },
    ];

    const groups = buildMentionTeamGroups(
      mixedSessions,
      '/w/agenteam',
      null,
      teamWorkspaces,
      employees,
      deletedSessions,
    );
    expect(groups.map((g) => [g.name, g.sessions.map((s) => ({ id: s.id, title: s.title }))])).toEqual([
      [
        'AgenTeam',
        [
          { id: 's-active', title: '交叉核验专员（Gemini）' },
          { id: 's-group-bound', title: '群聊绑定员工' },
        ],
      ],
      [
        '顾问团队',
        [
          { id: 's-advisor-1', title: '架构顾问' },
        ],
      ],
    ]);

    // Search mode uses the exact same Layer 1 visibility and resolved employee name
    expect(
      sessionMentionPicks(
        mixedSessions,
        '交叉核验',
        '/w/agenteam',
        null,
        teamWorkspaces,
        employees,
        deletedSessions,
      ).map((p) => ({ id: p.id, title: p.title })),
    ).toEqual([{ id: 's-active', title: '交叉核验专员（Gemini）' }]);
  });

  it('never starves other teams to 0 when the current team has more than 200 visible sessions', () => {
    const multiTeamWorkspaces: SessionWorkspaceMeta[] = [
      { path: '/w/agenteam', name: 'AgenTeam', id: 'p-ag', agentId: 'a-ag' },
      { path: '/w/advisor', name: '顾问团队', id: 'p-adv', agentId: 'a-adv' },
      { path: '/w/butler', name: '管家团队', id: 'p-but', agentId: 'a-but' },
      { path: '/w/eent', name: 'EENT', id: 'p-eent', agentId: 'a-eent' },
    ];
    const manySessions = [
      ...Array.from({ length: 225 }, (_, i) => ({
        id: `ag-${i}`,
        agentDir: '/w/agenteam',
        title: `执行员工 ${i}`,
        lastActiveAt: `2026-12-23T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`,
      })),
      ...Array.from({ length: 12 }, (_, i) => ({
        id: `adv-${i}`,
        agentDir: '/w/advisor',
        title: `顾问 ${i}`,
        lastActiveAt: `2026-12-22T01:00:${String(i).padStart(2, '0')}Z`,
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `but-${i}`,
        agentDir: '/w/butler',
        title: `管家 ${i}`,
        lastActiveAt: `2026-12-22T02:00:${String(i).padStart(2, '0')}Z`,
      })),
      ...Array.from({ length: 14 }, (_, i) => ({
        id: `eent-${i}`,
        agentDir: '/w/eent',
        title: `EENT 成员 ${i}`,
        lastActiveAt: `2026-12-22T03:00:${String(i).padStart(2, '0')}Z`,
      })),
    ];

    const groups = buildMentionTeamGroups(
      manySessions,
      '/w/agenteam',
      null,
      multiTeamWorkspaces,
    );
    const countsByTeam = Object.fromEntries(groups.map((g) => [g.name, g.sessions.length]));
    expect(countsByTeam).toEqual({
      AgenTeam: 225,
      顾问团队: 12,
      管家团队: 5,
      EENT: 14,
    });

    // Cross-team search also finds agents in other teams even when current team has >200 sessions
    const searchHits = sessionMentionPicks(
      manySessions,
      'EENT 成员 7',
      '/w/agenteam',
      null,
      multiTeamWorkspaces,
    );
    expect(searchHits.map((p) => p.id)).toEqual(['eent-7']);
  });
});
