import { describe, expect, it } from 'vitest';
import {
  filterBindableChannelSessions,
  isBindableChannelSession,
  type BindableSessionCandidate,
} from './bindableSessions';

describe('bindableSessions', () => {
  const ws = 'C:\\Users\\demo\\workspace\\project-a';

  it('filters out cron, automation, maintenance, prepared, and other-workspace sessions', () => {
    const sessions: BindableSessionCandidate[] = [
      {
        id: 'sess-older',
        agentDir: ws,
        title: '管家负责人',
        lastActiveAt: '2026-12-06T01:00:00Z',
        origin: { kind: 'desktop', surface: 'new_chat_button' },
      },
      {
        id: 'sess-newer',
        agentDir: 'c:/Users/demo/workspace/project-a/',
        title: '项目总控',
        lastActiveAt: '2026-12-06T03:00:00Z',
        origin: { kind: 'agent-channel', surface: 'channel_message' },
      },
      {
        id: 'sess-cron',
        agentDir: ws,
        title: '定时巡检',
        cronTaskId: 'task-1',
        lastActiveAt: '2026-12-06T05:00:00Z',
      },
      {
        id: 'sess-automation',
        agentDir: ws,
        title: '后台自动化',
        origin: { kind: 'automation', surface: 'task_run' },
        lastActiveAt: '2026-12-06T05:00:00Z',
      },
      {
        id: 'sess-maintenance',
        agentDir: ws,
        title: '记忆维护',
        systemMaintenanceKind: 'memory_gardener',
        lastActiveAt: '2026-12-06T05:00:00Z',
      },
      {
        id: 'sess-prepared',
        agentDir: ws,
        title: '未就绪',
        materializationState: 'prepared',
        lastActiveAt: '2026-12-06T05:00:00Z',
      },
      {
        id: 'sess-legacy-cron',
        agentDir: ws,
        title: '旧定时',
        source: 'cron',
        lastActiveAt: '2026-12-06T05:00:00Z',
      },
      {
        id: 'sess-other-ws',
        agentDir: 'C:\\Users\\demo\\workspace\\project-b',
        title: '其他项目',
        lastActiveAt: '2026-12-06T06:00:00Z',
      },
    ];

    const filtered = filterBindableChannelSessions(sessions, ws);
    expect(filtered.map(s => s.id)).toEqual(['sess-newer', 'sess-older']);
    expect(isBindableChannelSession(sessions[2], ws)).toBe(false);
    expect(isBindableChannelSession(sessions[3], ws)).toBe(false);
    expect(isBindableChannelSession(sessions[7], ws)).toBe(false);
  });

  it('keeps ordinary desktop and IM employee sessions bindable even when they carry an attached cronTaskId', () => {
    const imLead: BindableSessionCandidate = {
      id: 'sess-im-lead',
      agentDir: ws,
      title: '项目负责人',
      origin: { kind: 'agent-channel', surface: 'channel_message' },
      source: 'openclaw-weixin_private',
      cronTaskId: 'e2c78b00-attached',
      lastActiveAt: '2026-12-06T06:00:00Z',
    };
    const desktopEmp: BindableSessionCandidate = {
      id: 'sess-desktop-emp',
      agentDir: ws,
      title: 'Gemini 员工六号',
      origin: { kind: 'desktop', surface: 'launcher_input' },
      cronTaskId: '41e89bf6-attached',
      lastActiveAt: '2026-12-06T05:30:00Z',
    };
    const legacyIm: BindableSessionCandidate = {
      id: 'sess-legacy-im',
      agentDir: ws,
      title: '旧版微信员工',
      source: 'openclaw-weixin_private',
      cronTaskId: 'attached-legacy',
      lastActiveAt: '2026-12-06T05:00:00Z',
    };
    expect(isBindableChannelSession(imLead, ws)).toBe(true);
    expect(isBindableChannelSession(desktopEmp, ws)).toBe(true);
    expect(isBindableChannelSession(legacyIm, ws)).toBe(true);
  });
});
