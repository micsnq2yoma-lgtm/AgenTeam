import { beforeEach, describe, expect, it, vi } from 'vitest';

const sessionClientMocks = vi.hoisted(() => ({
    deleteSession: vi.fn(),
    getSessions: vi.fn(),
    updateSession: vi.fn(),
}));

const cronTaskMocks = vi.hoisted(() => ({
    getAllCronTasks: vi.fn(),
    getBackgroundSessions: vi.fn(),
}));

const configMocks = vi.hoisted(() => ({
    loadAppConfig: vi.fn(),
}));

const browserMocks = vi.hoisted(() => ({
    isTauri: false,
}));

const tauriListenMocks = vi.hoisted(() => ({
    handlers: new Map<string, Set<(event: { payload: unknown }) => void>>(),
    listenWithCleanup: vi.fn(),
}));

const tauriCoreMocks = vi.hoisted(() => ({
    invoke: vi.fn(),
}));

vi.mock('@/api/sessionClient', () => ({
    deleteSession: sessionClientMocks.deleteSession,
    getSessions: sessionClientMocks.getSessions,
    updateSession: sessionClientMocks.updateSession,
}));

vi.mock('@/api/cronTaskClient', () => ({
    getAllCronTasks: cronTaskMocks.getAllCronTasks,
    getBackgroundSessions: cronTaskMocks.getBackgroundSessions,
}));

vi.mock('@/config/configService', () => ({
    loadAppConfig: configMocks.loadAppConfig,
}));

vi.mock('@/utils/browserMock', () => ({
    isTauriEnvironment: () => browserMocks.isTauri,
}));

vi.mock('@/utils/tauriListen', () => ({
    listenWithCleanup: tauriListenMocks.listenWithCleanup,
}));

vi.mock('@tauri-apps/api/core', () => ({
    invoke: tauriCoreMocks.invoke,
}));

import {
    actions,
    filterTombstoned,
    sortSessionsByLastActive,
    computeCronBotInfoMap,
    computeSessionTagsMap,
    resolveSessionTagsWithActivity,
    markBackgroundSessionCompleted,
    getSnapshot,
    subscribe,
    subscribeAgentStatuses,
    subscribePassive,
    ensureWorkspaceSessions,
    registerPassiveWorkspaceSessionDemand,
    setSidebarWorkspaceSessionDemand,
    __resetTaskCenterStoreForTest,
    __setTaskCenterSessionsForTest,
} from './taskCenterStore';
import type { SessionMetadata } from '@/api/sessionClient';
import { CUSTOM_EVENTS } from '../../shared/constants';
import type { CronTask } from '@/types/cronTask';
import type { AgentConfig } from '../../shared/types/agent';
import type { AgentStatusMap } from '@/hooks/useAgentStatuses';

const sess = (id: string, lastActiveAt: string): SessionMetadata =>
    ({ id, lastActiveAt } as unknown as SessionMetadata);

const favoriteSession = (favorite?: boolean): SessionMetadata => {
    const base: SessionMetadata = {
        id: 's1',
        agentDir: '/ws',
        title: 'Session',
        createdAt: '2026-06-20T00:00:00.000Z',
        lastActiveAt: '2026-06-20T00:00:00.000Z',
    };
    return favorite === undefined ? base : { ...base, favorite };
};

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

beforeEach(() => {
    __resetTaskCenterStoreForTest();
    vi.clearAllMocks();
    browserMocks.isTauri = false;
    tauriListenMocks.handlers.clear();
    tauriCoreMocks.invoke.mockImplementation(async (command: string) => {
        if (command === 'cmd_get_user_scheduler_lifecycle_snapshot') {
            return { runningTaskCount: 0, deleteProtectedSessionIds: [] };
        }
        if (command === 'cmd_all_agents_status') return {};
        throw new Error(`Unexpected Tauri command in taskCenterStore test: ${command}`);
    });
    tauriListenMocks.listenWithCleanup.mockImplementation(async (
        event: string,
        handler: (event: { payload: unknown }) => void,
        signal: AbortSignal,
    ) => {
        const handlers = tauriListenMocks.handlers.get(event) ?? new Set();
        handlers.add(handler);
        tauriListenMocks.handlers.set(event, handlers);
        const unlisten = () => handlers.delete(handler);
        signal.addEventListener('abort', unlisten, { once: true });
        return {
            unlisten,
            isRegistered: () => handlers.has(handler),
        };
    });
    sessionClientMocks.deleteSession.mockResolvedValue({ deleted: true });
    sessionClientMocks.getSessions.mockResolvedValue([]);
    cronTaskMocks.getAllCronTasks.mockResolvedValue([]);
    cronTaskMocks.getBackgroundSessions.mockResolvedValue([]);
    configMocks.loadAppConfig.mockResolvedValue({ agents: [] });
});

describe('filterTombstoned', () => {
    it('returns the same array reference when there are no tombstones', () => {
        const data = [sess('a', 'x')];
        expect(filterTombstoned(data, new Set())).toBe(data);
    });
    it('drops tombstoned ids', () => {
        const data = [sess('a', 'x'), sess('b', 'y')];
        expect(filterTombstoned(data, new Set(['a'])).map((s) => s.id)).toEqual(['b']);
    });
});

describe('sortSessionsByLastActive', () => {
    it('sorts desc by lastActiveAt without mutating the input', () => {
        const data = [sess('old', '2020-01-01T00:00:00Z'), sess('new', '2026-01-01T00:00:00Z')];
        expect(sortSessionsByLastActive(data).map((s) => s.id)).toEqual(['new', 'old']);
        expect(data.map((s) => s.id)).toEqual(['old', 'new']); // input untouched
    });
});

describe('computeCronBotInfoMap', () => {
    it('maps channel id → {name, platform}, falling back to agent name', () => {
        const agents = [{
            name: 'Agent A',
            channels: [{ id: 'c1', name: '', type: 'telegram' }, { id: 'c2', name: 'Named', type: 'feishu' }],
        }] as unknown as AgentConfig[];
        const m = computeCronBotInfoMap(agents);
        expect(m.get('c1')).toEqual({ name: 'Agent A', platform: 'telegram' });
        expect(m.get('c2')).toEqual({ name: 'Named', platform: 'feishu' });
    });
});

describe('computeSessionTagsMap', () => {
    const noStatuses = {} as AgentStatusMap;
    const now = Date.parse('2027-01-09T01:00:00Z');
    const future = { kind: 'at', at: '2027-01-09T01:00:00.001Z' } as const;
    function runningTags(schedule?: CronTask['schedule'], background: string[] = []) {
        const task = { status: 'running', sessionId: 's', schedule } as CronTask;
        return computeSessionTagsMap([sess('s', 'x')], [task], background, noStatuses, { now }).get('s');
    }

    it('shows only a clock for a future one-shot reminder', () => {
        expect(runningTags(future)).toEqual([{ type: 'cron' }]);
    });
    it.each(['2027-01-09T01:00:00Z', '2027-01-09T00:59:59Z', 'invalid'])(
        'keeps a due or invalid one-shot in the background (%s)', (at) => {
            expect(runningTags({ kind: 'at', at })).toEqual([{ type: 'background', status: 'running' }]);
        },
    );
    it('treats an unscheduled running task as background work', () => {
        expect(runningTags()).toEqual([{ type: 'background', status: 'running' }]);
    });
    it('preserves real background work alongside a future reminder', () => {
        expect(runningTags(future, ['s'])).toEqual([{ type: 'cron' }, { type: 'background', status: 'running' }]);
    });

    it('running scheduled cron → cron tag; one-shot (at) → background tag; idle → no tag', () => {
        const sessions = [sess('s-cron', 'x'), sess('s-at', 'y'), sess('s-none', 'z')];
        const crons = [
            { status: 'running', sessionId: 's-cron', schedule: { kind: 'every' } },
            { status: 'running', sessionId: 's-at', schedule: { kind: 'at' } },
            { status: 'idle', sessionId: 's-none', schedule: { kind: 'every' } },
        ] as unknown as CronTask[];
        const m = computeSessionTagsMap(sessions, crons, [], noStatuses);
        expect(m.get('s-cron')).toEqual([{ type: 'cron' }]);
        expect(m.get('s-at')).toEqual([{ type: 'background', status: 'running' }]);
        expect(m.has('s-none')).toBe(false);
    });
    it('tags only active background session ids as running', () => {
        const m = computeSessionTagsMap(
            [sess('bg-run', 'x'), sess('bg-idle', 'y')],
            [],
            ['bg-run'],
            noStatuses,
        );
        expect(m.get('bg-run')).toEqual([{ type: 'background', status: 'running' }]);
        expect(m.has('bg-idle')).toBe(false);
    });
    it('omits background tags for finished, errored, or unexecuted one-shot (at) tasks', () => {
        const sessions = [sess('at-done', 'x'), sess('at-err', 'y'), sess('at-never', 'z')];
        const crons = [
            { status: 'stopped', sessionId: 'at-done', schedule: { kind: 'at' }, executionCount: 1 },
            { status: 'stopped', sessionId: 'at-err', schedule: { kind: 'at' }, executionCount: 1, lastError: 'boom' },
            { status: 'stopped', sessionId: 'at-never', schedule: { kind: 'at' }, executionCount: 0 },
        ] as unknown as CronTask[];
        const m = computeSessionTagsMap(sessions, crons, [], noStatuses);
        expect(m.has('at-done')).toBe(false);
        expect(m.has('at-err')).toBe(false);
        expect(m.has('at-never')).toBe(false);
    });
    it('clears background tags immediately when live sessionActivity becomes completed', () => {
        const activity = new Map([
            ['bg-just-finished', 'completed' as const],
            ['bg-still-running', 'running' as const],
        ]);
        const m = computeSessionTagsMap(
            [sess('bg-just-finished', 'x'), sess('bg-still-running', 'y')],
            [],
            ['bg-just-finished', 'bg-still-running'],
            noStatuses,
            { sessionActivity: activity },
        );
        expect(m.has('bg-just-finished')).toBe(false);
        expect(m.get('bg-still-running')).toEqual([{ type: 'background', status: 'running' }]);

        const runningTags = [
            { type: 'im' as const, platform: 'Telegram' },
            { type: 'background' as const, status: 'running' as const },
        ];
        expect(resolveSessionTagsWithActivity(runningTags, 'running')).toBe(runningTags);
        expect(resolveSessionTagsWithActivity(runningTags, 'completed')).toEqual([
            { type: 'im', platform: 'Telegram' },
        ]);
        const nonBgTags = [{ type: 'cron' as const }];
        expect(resolveSessionTagsWithActivity(nonBgTags, 'completed')).toBe(nonBgTags);
    });
    it('markBackgroundSessionCompleted removes background tag from store snapshot immediately', async () => {
        sessionClientMocks.getSessions.mockResolvedValueOnce([sess('bg-live', '2026-12-06T00:00:00Z')]);
        cronTaskMocks.getBackgroundSessions.mockResolvedValueOnce(['bg-live']);
        const unsub = subscribe(() => undefined);
        try {
            await vi.waitFor(() => {
                expect(getSnapshot().sessionTagsMap.get('bg-live')).toEqual([
                    { type: 'background', status: 'running' },
                ]);
            });
            markBackgroundSessionCompleted('bg-live');
            expect(getSnapshot().sessionTagsMap.has('bg-live')).toBe(false);
        } finally {
            unsub();
        }
    });
    it('prefers internalSessionId over sessionId for cron mapping', () => {
        const crons = [{ status: 'running', sessionId: 'outer', internalSessionId: 'internal', schedule: { kind: 'every' } }] as unknown as CronTask[];
        const m = computeSessionTagsMap([sess('internal', 'x')], crons, [], noStatuses);
        expect(m.get('internal')).toEqual([{ type: 'cron' }]);
    });
    it('propagates weixinQuotaExhausted warning flag on IM session tags and clears on renewal', () => {
        const statuses: AgentStatusMap = {
            a1: {
                agentId: 'a1',
                agentName: 'Agent 1',
                enabled: true,
                channels: [
                    {
                        channelId: 'ch-wx',
                        channelType: 'openclaw:openclaw-weixin',
                        status: 'online',
                        uptimeSeconds: 10,
                        restartCount: 0,
                        bufferedMessages: 0,
                        activeSessions: [
                            {
                                sessionKey: 'agent:a1:openclaw-weixin:private:u1',
                                sessionId: 'wx-warn',
                                sourceType: 'private',
                                workspacePath: '/ws',
                                messageCount: 10,
                                lastActive: '2026-12-06T00:00:00Z',
                                weixinQuotaExhausted: true,
                            },
                            {
                                sessionKey: 'agent:a1:openclaw-weixin:private:u2',
                                sessionId: 'wx-ok',
                                sourceType: 'private',
                                workspacePath: '/ws',
                                messageCount: 2,
                                lastActive: '2026-12-06T00:00:00Z',
                                weixinQuotaExhausted: false,
                            },
                        ],
                    },
                ],
            },
        };
        const m = computeSessionTagsMap([sess('wx-warn', 'x'), sess('wx-ok', 'y')], [], [], statuses);
        expect(m.get('wx-warn')).toEqual([{ type: 'im', platform: '微信', icon: expect.any(String), warning: true }]);
        expect(m.get('wx-ok')).toEqual([{ type: 'im', platform: '微信', icon: expect.any(String) }]);
    });

    it('tags defaultSessionId when an online/connecting channel has no activeSessions yet (e.g. immediately after /team switch)', () => {
        const statuses: AgentStatusMap = {
            'team-a': {
                agentId: 'team-a',
                agentName: 'Team A',
                enabled: true,
                channels: [],
            },
            'team-b': {
                agentId: 'team-b',
                agentName: 'Team B',
                enabled: true,
                channels: [
                    {
                        channelId: 'ch-wx',
                        channelType: 'openclaw:openclaw-weixin',
                        status: 'online',
                        uptimeSeconds: 1,
                        restartCount: 0,
                        bufferedMessages: 0,
                        activeSessions: [],
                        defaultSessionId: 'sess-lead-b',
                    },
                ],
            },
        };
        const m = computeSessionTagsMap(
            [sess('sess-lead-a', 'x'), sess('sess-lead-b', 'y'), sess('sess-member-b', 'z')],
            [],
            [],
            statuses,
        );
        expect(m.has('sess-lead-a')).toBe(false);
        expect(m.get('sess-lead-b')).toEqual([{ type: 'im', platform: '微信', icon: expect.any(String) }]);
        expect(m.has('sess-member-b')).toBe(false);
    });

    it('resolves defaultSessionId platform brands across WeChat, Feishu, DingTalk, Telegram, and OpenClaw channels and ignores stopped/error channels', () => {
        const cases: Array<{ channelType: string; expectedPlatform: string; expectIcon: boolean }> = [
            { channelType: 'openclaw:openclaw-weixin', expectedPlatform: '微信', expectIcon: true },
            { channelType: 'openclaw:weixin', expectedPlatform: '微信', expectIcon: true },
            { channelType: 'feishu', expectedPlatform: '飞书', expectIcon: true },
            { channelType: 'openclaw:openclaw-lark', expectedPlatform: '飞书', expectIcon: true },
            { channelType: 'dingtalk', expectedPlatform: '钉钉', expectIcon: true },
            { channelType: 'telegram', expectedPlatform: 'Telegram', expectIcon: true },
            { channelType: 'openclaw:wecom', expectedPlatform: '企业微信', expectIcon: true },
            { channelType: 'openclaw:qqbot', expectedPlatform: 'QQ', expectIcon: true },
        ];
        for (const [idx, item] of cases.entries()) {
            const sid = `sess-${idx}`;
            const statuses: AgentStatusMap = {
                a: {
                    agentId: 'a',
                    agentName: 'A',
                    enabled: true,
                    channels: [{
                        channelId: `ch-${idx}`,
                        channelType: item.channelType,
                        status: idx % 2 === 0 ? 'online' : 'connecting',
                        uptimeSeconds: 1,
                        restartCount: 0,
                        bufferedMessages: 0,
                        activeSessions: [],
                        defaultSessionId: sid,
                    }],
                },
            };
            const m = computeSessionTagsMap([sess(sid, 'x')], [], [], statuses);
            expect(m.get(sid)).toEqual([{
                type: 'im',
                platform: item.expectedPlatform,
                ...(item.expectIcon ? { icon: expect.any(String) } : {}),
            }]);
        }

        // Stopped / error channels with defaultSessionId must NOT render IM badges.
        const inactiveStatuses: AgentStatusMap = {
            a: {
                agentId: 'a',
                agentName: 'A',
                enabled: true,
                channels: [
                    {
                        channelId: 'ch-stop',
                        channelType: 'openclaw:openclaw-weixin',
                        status: 'stopped',
                        uptimeSeconds: 0,
                        restartCount: 0,
                        bufferedMessages: 0,
                        activeSessions: [],
                        defaultSessionId: 'sess-stop',
                    },
                    {
                        channelId: 'ch-err',
                        channelType: 'feishu',
                        status: 'error',
                        uptimeSeconds: 0,
                        restartCount: 0,
                        bufferedMessages: 0,
                        activeSessions: [],
                        defaultSessionId: 'sess-err',
                    },
                ],
            },
        };
        const inactiveMap = computeSessionTagsMap([sess('sess-stop', 'x'), sess('sess-err', 'y')], [], [], inactiveStatuses);
        expect(inactiveMap.has('sess-stop')).toBe(false);
        expect(inactiveMap.has('sess-err')).toBe(false);
    });

    it('does not duplicate IM badge onto defaultSessionId when activeSessions already routes to another session (e.g. after /session switch)', () => {
        const statuses: AgentStatusMap = {
            'team-b': {
                agentId: 'team-b',
                agentName: 'Team B',
                enabled: true,
                channels: [
                    {
                        channelId: 'ch-wx',
                        channelType: 'openclaw:openclaw-weixin',
                        status: 'online',
                        uptimeSeconds: 10,
                        restartCount: 0,
                        bufferedMessages: 0,
                        defaultSessionId: 'sess-lead-b',
                        activeSessions: [
                            {
                                sessionKey: 'agent:team-b:openclaw-weixin:private:u1',
                                sessionId: 'sess-member-b',
                                sourceType: 'private',
                                workspacePath: '/ws-b',
                                messageCount: 3,
                                lastActive: '2026-12-13T00:00:00Z',
                            },
                        ],
                    },
                ],
            },
        };
        const m = computeSessionTagsMap([sess('sess-lead-b', 'x'), sess('sess-member-b', 'y')], [], [], statuses);
        expect(m.has('sess-lead-b')).toBe(false);
        expect(m.get('sess-member-b')).toEqual([{ type: 'im', platform: '微信', icon: expect.any(String) }]);
    });

    it('refreshes passive sidebar IM badges immediately on /team switch events without an active Chat tab', async () => {
        browserMocks.isTauri = true;
        const sessionsByDir: Record<string, SessionMetadata[]> = {
            '/ws-a': [{ ...favoriteSession(false), id: 'sess-lead-a', agentDir: '/ws-a' }],
            '/ws-b': [{ ...favoriteSession(false), id: 'sess-lead-b', agentDir: '/ws-b' }],
        };
        sessionClientMocks.getSessions.mockImplementation(async (dir?: string) => (dir ? (sessionsByDir[dir] ?? []) : []));

        let currentStatuses: AgentStatusMap = {
            'team-a': {
                agentId: 'team-a',
                agentName: 'Team A',
                enabled: true,
                channels: [{
                    channelId: 'ch-wx',
                    channelType: 'openclaw:openclaw-weixin',
                    status: 'online',
                    uptimeSeconds: 10,
                    restartCount: 0,
                    bufferedMessages: 0,
                    defaultSessionId: 'sess-lead-a',
                    activeSessions: [{
                        sessionKey: 'agent:team-a:openclaw-weixin:private:u1',
                        sessionId: 'sess-lead-a',
                        sourceType: 'private',
                        workspacePath: '/ws-a',
                        messageCount: 1,
                        lastActive: '2026-12-13T00:00:00Z',
                    }],
                }],
            },
            'team-b': { agentId: 'team-b', agentName: 'Team B', enabled: true, channels: [] },
        };
        tauriCoreMocks.invoke.mockImplementation(async (command: string) => {
            if (command === 'cmd_all_agents_status') return currentStatuses;
            if (command === 'cmd_get_user_scheduler_lifecycle_snapshot') {
                return { runningTaskCount: 0, deleteProtectedSessionIds: [] };
            }
            throw new Error(`Unexpected command: ${command}`);
        });

        const unsubscribe = subscribePassive(() => undefined);
        try {
            setSidebarWorkspaceSessionDemand(['/ws-a', '/ws-b']);
            await vi.waitFor(() => {
                expect(getSnapshot().sessionTagsMap.get('sess-lead-a')).toEqual([
                    { type: 'im', platform: '微信', icon: expect.any(String) },
                ]);
                expect(getSnapshot().sessionTagsMap.has('sess-lead-b')).toBe(false);
            });

            // Simulate /team switch to Team B: Team A channel removed, Team B channel online with empty activeSessions & defaultSessionId.
            currentStatuses = {
                'team-a': { agentId: 'team-a', agentName: 'Team A', enabled: true, channels: [] },
                'team-b': {
                    agentId: 'team-b',
                    agentName: 'Team B',
                    enabled: true,
                    channels: [{
                        channelId: 'ch-wx',
                        channelType: 'openclaw:openclaw-weixin',
                        status: 'online',
                        uptimeSeconds: 1,
                        restartCount: 0,
                        bufferedMessages: 0,
                        activeSessions: [],
                        defaultSessionId: 'sess-lead-b',
                    }],
                },
            };

            const statusHandlers = tauriListenMocks.handlers.get('agent:status-changed');
            expect(statusHandlers?.size ?? 0).toBeGreaterThan(0);
            for (const handler of statusHandlers ?? []) {
                handler({ payload: { agentId: 'team-b', event: 'channel_started' } });
            }

            await vi.waitFor(() => {
                expect(getSnapshot().sessionTagsMap.has('sess-lead-a')).toBe(false);
                expect(getSnapshot().sessionTagsMap.get('sess-lead-b')).toEqual([
                    { type: 'im', platform: '微信', icon: expect.any(String) },
                ]);
            });
        } finally {
            setSidebarWorkspaceSessionDemand([]);
            unsubscribe();
        }
    });
});

describe('store snapshot', () => {
    it('getSnapshot returns a stable reference (required by useSyncExternalStore)', () => {
        __resetTaskCenterStoreForTest();
        const a = getSnapshot();
        const b = getSnapshot();
        expect(a).toBe(b);
        expect(a.isLoading).toBe(true);
        expect(a.isSessionsLoading).toBe(true);
        expect(a.sessions).toEqual([]);
        expect(a.sessionTagsMap.size).toBe(0);
    });

    it('keeps passive App-shell subscription idle and loads only requested workspaces', async () => {
        sessionClientMocks.getSessions.mockImplementation(async (agentDir?: string) => (
            agentDir === '/work/atmer'
                ? [{ ...favoriteSession(false), agentDir, id: 'atmer-session' }]
                : []
        ));
        const listener = vi.fn();
        const unsubscribe = subscribePassive(listener);
        try {
            expect(sessionClientMocks.getSessions).not.toHaveBeenCalled();

            ensureWorkspaceSessions(['/work/atmer']);
            await vi.waitFor(() => {
                expect(getSnapshot().sessions.map((session) => session.id)).toEqual(['atmer-session']);
            });

            expect(sessionClientMocks.getSessions).toHaveBeenCalledTimes(1);
            expect(sessionClientMocks.getSessions).toHaveBeenCalledWith('/work/atmer');
        } finally {
            unsubscribe();
        }
    });

    it('keeps a Chat workspace demanded when sidebar expansion changes, then releases it by ref count', async () => {
        const chatDir = '/work/chat';
        const sidebarDir = '/work/sidebar';
        sessionClientMocks.getSessions.mockImplementation(async (agentDir?: string) => ([{
            ...favoriteSession(false),
            id: agentDir === chatDir ? 'chat-session' : 'sidebar-session',
            agentDir: agentDir ?? '',
        }]));
        browserMocks.isTauri = true;
        const unsubscribeStore = subscribePassive(() => undefined);
        const releaseChat = registerPassiveWorkspaceSessionDemand(chatDir);
        try {
            await vi.waitFor(() => expect(sessionClientMocks.getSessions).toHaveBeenCalledWith(chatDir));
            setSidebarWorkspaceSessionDemand([sidebarDir]);
            await vi.waitFor(() => expect(sessionClientMocks.getSessions).toHaveBeenCalledWith(sidebarDir));

            const beforeRefresh = sessionClientMocks.getSessions.mock.calls.length;
            for (const handler of tauriListenMocks.handlers.get('session:metadata-changed') ?? []) {
                handler({ payload: { agentDirs: [chatDir] } });
            }
            await vi.waitFor(() => expect(sessionClientMocks.getSessions.mock.calls.length).toBe(beforeRefresh + 1));
            expect(sessionClientMocks.getSessions).toHaveBeenLastCalledWith(chatDir);

            releaseChat();
            const afterRelease = sessionClientMocks.getSessions.mock.calls.length;
            for (const handler of tauriListenMocks.handlers.get('session:metadata-changed') ?? []) {
                handler({ payload: { agentDirs: [chatDir] } });
            }
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(sessionClientMocks.getSessions).toHaveBeenCalledTimes(afterRelease);
        } finally {
            releaseChat();
            unsubscribeStore();
        }
    });

    it('refreshes a loaded passive workspace when authoritative Session metadata changes', async () => {
        const agentDir = '/work/atmer';
        let currentSessions = [
            { ...favoriteSession(false), agentDir, id: 'existing-session' },
        ];
        sessionClientMocks.getSessions.mockImplementation(async (requestedAgentDir?: string) => (
            requestedAgentDir === agentDir ? currentSessions : []
        ));

        setSidebarWorkspaceSessionDemand([agentDir]);
        await vi.waitFor(() => {
            expect(getSnapshot().sessions.map((session) => session.id)).toEqual(['existing-session']);
        });

        browserMocks.isTauri = true;
        const unsubscribe = subscribePassive(() => undefined);
        try {
            await vi.waitFor(() => {
                expect(tauriListenMocks.handlers.get('session:metadata-changed')?.size).toBe(1);
                expect(sessionClientMocks.getSessions).toHaveBeenCalledTimes(2);
            });

            currentSessions = [
                { ...favoriteSession(false), agentDir, id: 'feishu-session', title: 'Feishu turn' },
                { ...favoriteSession(false), agentDir, id: 'existing-session' },
            ];
            for (const handler of tauriListenMocks.handlers.get('session:metadata-changed') ?? []) {
                handler({ payload: { agentDirs: [agentDir] } });
            }

            await vi.waitFor(() => {
                expect(getSnapshot().sessions.map((session) => session.id)).toEqual([
                    'feishu-session',
                    'existing-session',
                ]);
            });
            expect(sessionClientMocks.getSessions).toHaveBeenCalledTimes(3);
            expect(sessionClientMocks.getSessions).toHaveBeenLastCalledWith(agentDir);
        } finally {
            unsubscribe();
        }
    });

    it('re-dispatches explicit metadata changes as the canonical session title event', async () => {
        browserMocks.isTauri = true;
        const dispatchEvent = vi.fn();
        vi.stubGlobal('window', {
            dispatchEvent,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        });
        const unsubscribe = subscribePassive(() => undefined);
        try {
            await vi.waitFor(() => {
                expect(tauriListenMocks.handlers.get('session:metadata-changed')?.size).toBeGreaterThan(0);
            });
            for (const handler of tauriListenMocks.handlers.get('session:metadata-changed') ?? []) {
                handler({
                    payload: {
                        sessionId: 'session-1',
                        title: 'CLI Rename',
                        agentDirs: ['/work/team'],
                    },
                });
            }
            await vi.waitFor(() => expect(dispatchEvent).toHaveBeenCalled());
            const event = dispatchEvent.mock.calls.at(-1)?.[0] as CustomEvent<{
                sessionId?: string;
                title?: string;
            }>;
            expect(event.type).toBe(CUSTOM_EVENTS.SESSION_TITLE_CHANGED);
            expect(event.detail).toEqual({ sessionId: 'session-1', title: 'CLI Rename' });
            dispatchEvent.mockClear();
            for (const handler of tauriListenMocks.handlers.get('session:metadata-changed') ?? []) {
                handler({ payload: { employeesChanged: true, agentDirs: [] } });
            }
            expect(dispatchEvent.mock.calls.at(-1)?.[0].type).toBe(CUSTOM_EVENTS.SESSION_TITLE_CHANGED);
        } finally {
            unsubscribe();
            vi.unstubAllGlobals();
        }
    });

    it('reconciles changes that land while the metadata listener is still registering', async () => {
        const agentDir = '/work/atmer';
        let currentSessions = [
            { ...favoriteSession(false), agentDir, id: 'existing-session' },
        ];
        sessionClientMocks.getSessions.mockImplementation(async (requestedAgentDir?: string) => (
            requestedAgentDir === agentDir ? currentSessions : []
        ));

        setSidebarWorkspaceSessionDemand([agentDir]);
        await vi.waitFor(() => {
            expect(getSnapshot().sessions.map((session) => session.id)).toEqual(['existing-session']);
        });

        const registration = deferred<{
            unlisten: () => void;
            isRegistered: () => boolean;
        }>();
        tauriListenMocks.listenWithCleanup.mockReturnValueOnce(registration.promise);
        browserMocks.isTauri = true;
        const unsubscribe = subscribePassive(() => undefined);
        try {
            currentSessions = [
                { ...favoriteSession(false), agentDir, id: 'feishu-session', title: 'Feishu turn' },
                { ...favoriteSession(false), agentDir, id: 'existing-session' },
            ];

            registration.resolve({
                unlisten: () => undefined,
                isRegistered: () => true,
            });

            await vi.waitFor(() => {
                expect(getSnapshot().sessions.map((session) => session.id)).toEqual([
                    'feishu-session',
                    'existing-session',
                ]);
            });
            expect(sessionClientMocks.getSessions).toHaveBeenCalledTimes(2);
            expect(sessionClientMocks.getSessions).toHaveBeenLastCalledWith(agentDir);
        } finally {
            unsubscribe();
        }
    });

    it('reconciles a loaded workspace after a zero-subscriber event gap', async () => {
        const agentDir = '/work/atmer';
        let currentSessions = [
            { ...favoriteSession(false), agentDir, id: 'existing-session' },
        ];
        sessionClientMocks.getSessions.mockImplementation(async (requestedAgentDir?: string) => (
            requestedAgentDir === agentDir ? currentSessions : []
        ));

        setSidebarWorkspaceSessionDemand([agentDir]);
        await vi.waitFor(() => {
            expect(getSnapshot().sessions.map((session) => session.id)).toEqual(['existing-session']);
        });

        browserMocks.isTauri = true;
        const firstUnsubscribe = subscribePassive(() => undefined);
        await vi.waitFor(() => {
            expect(tauriListenMocks.handlers.get('session:metadata-changed')?.size).toBe(1);
        });
        firstUnsubscribe();
        expect(tauriListenMocks.handlers.get('session:metadata-changed')?.size).toBe(0);

        currentSessions = [
            { ...favoriteSession(false), agentDir, id: 'feishu-session', title: 'Feishu turn' },
            { ...favoriteSession(false), agentDir, id: 'existing-session' },
        ];
        const secondUnsubscribe = subscribePassive(() => undefined);
        try {
            await vi.waitFor(() => {
                expect(getSnapshot().sessions.map((session) => session.id)).toEqual([
                    'feishu-session',
                    'existing-session',
                ]);
            });
        } finally {
            secondUnsubscribe();
        }
    });

    it('retries a failed metadata-listener registration while subscribers remain', async () => {
        vi.useFakeTimers();
        browserMocks.isTauri = true;
        let metadataAttempts = 0;
        tauriListenMocks.listenWithCleanup.mockImplementation(async (event: string) => {
            if (event === 'session:metadata-changed') {
                metadataAttempts += 1;
                return {
                    unlisten: () => undefined,
                    isRegistered: () => metadataAttempts >= 2,
                };
            }
            return {
                unlisten: () => undefined,
                isRegistered: () => true,
            };
        });
        const metadataListenCount = () =>
            tauriListenMocks.listenWithCleanup.mock.calls.filter(([event]) => event === 'session:metadata-changed').length;

        const unsubscribe = subscribePassive(() => undefined);
        try {
            await Promise.resolve();
            await Promise.resolve();
            expect(metadataListenCount()).toBe(1);

            await vi.advanceTimersByTimeAsync(2_000);
            expect(metadataListenCount()).toBe(2);
        } finally {
            unsubscribe();
            vi.useRealTimers();
        }
    });

    it('cancels metadata-listener retry after the final subscriber leaves', async () => {
        vi.useFakeTimers();
        browserMocks.isTauri = true;
        tauriListenMocks.listenWithCleanup.mockResolvedValue({
            unlisten: () => undefined,
            isRegistered: () => false,
        });
        const metadataListenCount = () =>
            tauriListenMocks.listenWithCleanup.mock.calls.filter(([event]) => event === 'session:metadata-changed').length;

        const unsubscribe = subscribePassive(() => undefined);
        try {
            await Promise.resolve();
            await Promise.resolve();
            expect(metadataListenCount()).toBe(1);

            unsubscribe();
            await vi.advanceTimersByTimeAsync(2_000);
            expect(metadataListenCount()).toBe(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it('ignores an on-demand workspace response from an invalidated generation', async () => {
        const staleFetch = deferred<SessionMetadata[]>();
        sessionClientMocks.getSessions.mockReturnValueOnce(staleFetch.promise);
        ensureWorkspaceSessions(['/work/stale']);

        __resetTaskCenterStoreForTest();
        sessionClientMocks.getSessions.mockResolvedValueOnce([
            { ...favoriteSession(false), agentDir: '/work/current', id: 'current-session' },
        ]);
        ensureWorkspaceSessions(['/work/current']);
        await vi.waitFor(() => {
            expect(getSnapshot().sessions.map((session) => session.id)).toEqual(['current-session']);
        });

        staleFetch.resolve([
            { ...favoriteSession(false), agentDir: '/work/stale', id: 'stale-session' },
        ]);
        await Promise.resolve();
        await Promise.resolve();

        expect(getSnapshot().sessions.map((session) => session.id)).toEqual(['current-session']);
    });

    it('keeps concurrent workspace loading and errors isolated by normalized path', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        sessionClientMocks.getSessions.mockImplementation(async (agentDir?: string) => {
            if (agentDir === '/work/a') throw new Error('workspace A unavailable');
            if (agentDir === '/work/b') {
                return [{ ...favoriteSession(false), agentDir, id: 'session-b' }];
            }
            return [];
        });

        try {
            ensureWorkspaceSessions(['/work/a', '/work/b']);
            await vi.waitFor(() => {
                expect(getSnapshot().workspaceSessionStates.get('/work/a')?.error).toBeTruthy();
                expect(getSnapshot().workspaceSessionStates.get('/work/b')).toEqual({
                    isLoading: false,
                    error: null,
                });
            });

            expect(getSnapshot().sessions.map((session) => session.id)).toEqual(['session-b']);
        } finally {
            warnSpy.mockRestore();
        }
    });

    it('prevents an older passive workspace response from overwriting a full fetch', async () => {
        const staleWorkspaceFetch = deferred<SessionMetadata[]>();
        sessionClientMocks.getSessions.mockImplementation((agentDir?: string) => {
            if (agentDir) return staleWorkspaceFetch.promise;
            return Promise.resolve([
                { ...favoriteSession(false), agentDir: '/work/a', id: 'full-session' },
            ]);
        });

        setSidebarWorkspaceSessionDemand(['/work/a']);
        const unsubscribe = subscribe(() => undefined);
        try {
            await vi.waitFor(() => {
                expect(getSnapshot().sessions.map((session) => session.id)).toEqual(['full-session']);
            });

            staleWorkspaceFetch.resolve([
                { ...favoriteSession(false), agentDir: '/work/a', id: 'stale-session' },
            ]);
            await Promise.resolve();
            await Promise.resolve();

            expect(getSnapshot().sessions.map((session) => session.id)).toEqual(['full-session']);
        } finally {
            unsubscribe();
        }
    });

    it('hands an interrupted full load back to the passive workspace demand', async () => {
        const interruptedFullFetch = deferred<SessionMetadata[]>();
        sessionClientMocks.getSessions.mockImplementation((agentDir?: string) => {
            if (!agentDir) return interruptedFullFetch.promise;
            return Promise.resolve([
                { ...favoriteSession(false), agentDir, id: 'passive-session' },
            ]);
        });

        const unsubscribe = subscribe(() => undefined);
        setSidebarWorkspaceSessionDemand(['/work/a']);
        unsubscribe();

        await vi.waitFor(() => {
            expect(getSnapshot().sessions.map((session) => session.id)).toEqual(['passive-session']);
        });
        interruptedFullFetch.resolve([
            { ...favoriteSession(false), agentDir: '/work/a', id: 'interrupted-session' },
        ]);
        await Promise.resolve();
        await Promise.resolve();

        expect(getSnapshot().sessions.map((session) => session.id)).toEqual(['passive-session']);
    });

    it('does not let a sessions-only refresh overwrite passive authority after unsubscribe', async () => {
        const staleRefresh = deferred<SessionMetadata[]>();
        sessionClientMocks.getSessions
            .mockResolvedValueOnce([])
            .mockImplementation((agentDir?: string) => {
                if (agentDir === '/work/a') {
                    return Promise.resolve([
                        { ...favoriteSession(false), agentDir, id: 'passive-session' },
                    ]);
                }
                return staleRefresh.promise;
            });

        const unsubscribe = subscribe(() => undefined);
        await vi.waitFor(() => expect(getSnapshot().isLoading).toBe(false));
        setSidebarWorkspaceSessionDemand(['/work/a']);
        actions.refreshSessions();
        unsubscribe();

        await vi.waitFor(() => {
            expect(getSnapshot().sessions.map((session) => session.id)).toEqual(['passive-session']);
        });

        staleRefresh.resolve([
            { ...favoriteSession(false), agentDir: '/work/a', id: 'stale-refresh-session' },
        ]);
        await Promise.resolve();
        await Promise.resolve();

        expect(getSnapshot().sessions.map((session) => session.id)).toEqual(['passive-session']);
    });

    it('queues a forced workspace refresh behind an existing request', async () => {
        const firstFetch = deferred<SessionMetadata[]>();
        sessionClientMocks.getSessions
            .mockReturnValueOnce(firstFetch.promise)
            .mockResolvedValueOnce([
                { ...favoriteSession(false), agentDir: '/work/a', id: 'fresh-session' },
            ]);

        ensureWorkspaceSessions(['/work/a']);
        ensureWorkspaceSessions(['/work/a'], true);
        expect(sessionClientMocks.getSessions).toHaveBeenCalledTimes(1);

        firstFetch.resolve([
            { ...favoriteSession(false), agentDir: '/work/a', id: 'stale-session' },
        ]);

        await vi.waitFor(() => expect(sessionClientMocks.getSessions).toHaveBeenCalledTimes(2));
        await vi.waitFor(() => {
            expect(getSnapshot().sessions.map((session) => session.id)).toEqual(['fresh-session']);
        });
    });

    it('marks demanded workspaces complete as soon as the full Session slice arrives', async () => {
        const sessionsFetch = deferred<SessionMetadata[]>();
        const slowCronFetch = deferred<CronTask[]>();
        sessionClientMocks.getSessions.mockReturnValueOnce(sessionsFetch.promise);
        cronTaskMocks.getAllCronTasks.mockReturnValueOnce(slowCronFetch.promise);

        const unsubscribe = subscribe(() => undefined);
        setSidebarWorkspaceSessionDemand(['/work/a']);
        sessionsFetch.resolve([
            { ...favoriteSession(false), agentDir: '/work/a', id: 'full-session' },
        ]);

        try {
            await vi.waitFor(() => {
                expect(getSnapshot().workspaceSessionStates.get('/work/a')).toEqual({
                    isLoading: false,
                    error: null,
                });
            });
            expect(getSnapshot().isLoading).toBe(true);

            slowCronFetch.resolve([]);
            await vi.waitFor(() => expect(getSnapshot().isLoading).toBe(false));
        } finally {
            unsubscribe();
        }
    });

    it('prevents stale passive decorations from overwriting a newer full snapshot', async () => {
        const staleCronFetch = deferred<CronTask[]>();
        cronTaskMocks.getAllCronTasks
            .mockReturnValueOnce(staleCronFetch.promise)
            .mockResolvedValueOnce([{ id: 'fresh-cron' }] as unknown as CronTask[]);
        sessionClientMocks.getSessions.mockImplementation(async (agentDir?: string) => (
            agentDir
                ? [{ ...favoriteSession(false), agentDir, id: 'workspace-session' }]
                : [{ ...favoriteSession(false), agentDir: '/work/a', id: 'full-session' }]
        ));

        setSidebarWorkspaceSessionDemand(['/work/a']);
        const unsubscribe = subscribe(() => undefined);
        try {
            await vi.waitFor(() => {
                expect(getSnapshot().cronTasks.map((task) => task.id)).toEqual(['fresh-cron']);
            });

            staleCronFetch.resolve([{ id: 'stale-cron' }] as unknown as CronTask[]);
            await Promise.resolve();
            await Promise.resolve();

            expect(getSnapshot().cronTasks.map((task) => task.id)).toEqual(['fresh-cron']);
        } finally {
            unsubscribe();
        }
    });

    it('publishes sessions before slower non-history slices finish', async () => {
        const cronFetch = deferred<CronTask[]>();
        sessionClientMocks.getSessions.mockResolvedValueOnce([
            sess('fresh', '2026-07-04T00:00:00.000Z'),
        ]);
        cronTaskMocks.getAllCronTasks.mockReturnValueOnce(cronFetch.promise);

        const unsubscribe = subscribe(() => undefined);
        try {
            await vi.waitFor(() => {
                expect(getSnapshot().sessions.map((s) => s.id)).toEqual(['fresh']);
            });

            expect(getSnapshot().isSessionsLoading).toBe(false);
            expect(getSnapshot().isLoading).toBe(true);

            cronFetch.resolve([]);
            await vi.waitFor(() => {
                expect(getSnapshot().isLoading).toBe(false);
            });
        } finally {
            unsubscribe();
        }
    });

});

describe('actions.deleteSession', () => {
    it('treats an already-absent Session as an idempotent deletion success', async () => {
        __setTaskCenterSessionsForTest([favoriteSession(false)]);
        sessionClientMocks.deleteSession.mockResolvedValueOnce({
            deleted: false,
            reason: 'not-found',
        });

        await expect(actions.deleteSession('s1')).resolves.toEqual({ deleted: true });
        expect(getSnapshot().sessions).toEqual([]);
    });
});

describe('actions.setSessionFavorite', () => {
    it('optimistically updates then rolls back when PATCH fails', async () => {
        __setTaskCenterSessionsForTest([favoriteSession(false)]);
        sessionClientMocks.updateSession.mockRejectedValueOnce(new Error('write failed'));
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        try {
            const success = await actions.setSessionFavorite('s1', true);

            expect(success).toBe(false);
            expect(sessionClientMocks.updateSession).toHaveBeenCalledWith('s1', { favorite: true });
            expect(!!getSnapshot().sessions[0]?.favorite).toBe(false);
        } finally {
            warnSpy.mockRestore();
        }
    });

    it('serializes opposite in-flight requests so the final intent wins', async () => {
        __setTaskCenterSessionsForTest([favoriteSession(false)]);
        sessionClientMocks.getSessions.mockResolvedValue([favoriteSession()]);
        const firstPatch = deferred<SessionMetadata | null>();
        const secondPatch = deferred<SessionMetadata | null>();
        sessionClientMocks.updateSession
            .mockImplementationOnce(() => firstPatch.promise)
            .mockImplementationOnce(() => secondPatch.promise);

        const firstResult = actions.setSessionFavorite('s1', true);
        expect(getSnapshot().sessions[0]?.favorite).toBe(true);

        const secondResult = actions.setSessionFavorite('s1', false);
        expect(!!getSnapshot().sessions[0]?.favorite).toBe(false);
        expect(sessionClientMocks.updateSession).toHaveBeenCalledTimes(1);

        firstPatch.resolve(favoriteSession(true));
        await Promise.resolve();
        await Promise.resolve();

        expect(sessionClientMocks.updateSession).toHaveBeenCalledTimes(2);
        expect(sessionClientMocks.updateSession).toHaveBeenNthCalledWith(2, 's1', { favorite: false });

        secondPatch.resolve(favoriteSession());
        await expect(Promise.all([firstResult, secondResult])).resolves.toEqual([true, true]);
        expect(!!getSnapshot().sessions[0]?.favorite).toBe(false);
    });
});

describe('actions.applySessionMetadata', () => {
    it('publishes a canonical Tag mutation response and fences an older workspace read', async () => {
        const pending = deferred<SessionMetadata[]>();
        sessionClientMocks.getSessions.mockReturnValueOnce(pending.promise);
        ensureWorkspaceSessions(['/work/a']);

        actions.applySessionMetadata({
            ...favoriteSession(false),
            id: 'tagged-session',
            agentDir: '/work/a',
            userTags: ['Alpha'],
        });
        pending.resolve([{
            ...favoriteSession(false),
            id: 'tagged-session',
            agentDir: '/work/a',
        }]);
        await pending.promise;
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(getSnapshot().sessions.find((session) => session.id === 'tagged-session')?.userTags)
            .toEqual(['Alpha']);
    });

    it('rejects an older Tag mutation response after a newer intent was issued', () => {
        __setTaskCenterSessionsForTest([{ ...favoriteSession(), userTags: ['Start'] }]);
        const older = actions.beginSessionMetadataMutation('s1');
        const newer = actions.beginSessionMetadataMutation('s1');

        expect(actions.applySessionMetadata({ ...favoriteSession(), userTags: ['Newer'] }, newer)).toBe(true);
        expect(actions.applySessionMetadata({ ...favoriteSession(), userTags: ['Older'] }, older)).toBe(false);
        expect(getSnapshot().sessions[0]?.userTags).toEqual(['Newer']);
    });

    it('re-arms unrelated demanded workspaces after fencing their in-flight reads', async () => {
        const firstA = deferred<SessionMetadata[]>();
        const firstB = deferred<SessionMetadata[]>();
        const secondA = deferred<SessionMetadata[]>();
        const secondB = deferred<SessionMetadata[]>();
        sessionClientMocks.getSessions.mockImplementation((agentDir?: string) => {
            const callsForWorkspace = sessionClientMocks.getSessions.mock.calls
                .filter(([candidate]) => candidate === agentDir).length;
            if (agentDir === '/work/a') return callsForWorkspace === 1 ? firstA.promise : secondA.promise;
            if (agentDir === '/work/b') return callsForWorkspace === 1 ? firstB.promise : secondB.promise;
            return Promise.resolve([]);
        });
        setSidebarWorkspaceSessionDemand(['/work/a', '/work/b']);

        actions.applySessionMetadata({
            ...favoriteSession(false),
            id: 'tagged-session',
            agentDir: '/work/a',
            userTags: ['Alpha'],
        });

        firstB.resolve([{ ...favoriteSession(), id: 'stale-b', agentDir: '/work/b' }]);
        secondA.resolve([{
            ...favoriteSession(false),
            id: 'tagged-session',
            agentDir: '/work/a',
            userTags: ['Alpha'],
        }]);
        secondB.resolve([{ ...favoriteSession(), id: 'fresh-b', agentDir: '/work/b' }]);
        firstA.resolve([]);
        await Promise.all([firstA.promise, firstB.promise, secondA.promise, secondB.promise]);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(sessionClientMocks.getSessions).toHaveBeenCalledTimes(4);
        expect(getSnapshot().sessions.some((session) => session.id === 'fresh-b')).toBe(true);
        expect(getSnapshot().sessions.some((session) => session.id === 'stale-b')).toBe(false);
        expect(getSnapshot().workspaceSessionStates.get('/work/b')).toEqual({
            isLoading: false,
            error: null,
        });
    });

    it('rejects a Session-local response issued before a global Tag mutation', () => {
        __setTaskCenterSessionsForTest([
            { ...favoriteSession(), id: 's1', userTags: ['Start'] },
            { ...favoriteSession(), id: 's2', userTags: ['Start'] },
        ]);
        const olderLocal = actions.beginSessionMetadataMutation('s2');
        const globalMutation = actions.beginSessionMetadataMutation('s1', 'global');

        expect(actions.applySessionMetadata({ ...favoriteSession(), id: 's1', userTags: ['Renamed'] }, globalMutation)).toBe(true);
        expect(actions.applySessionMetadata({ ...favoriteSession(), id: 's2', userTags: ['Start', 'Old'] }, olderLocal)).toBe(false);
        expect(getSnapshot().sessions.find((session) => session.id === 's2')?.userTags).toEqual(['Start']);
    });

    it('refreshes deleteProtectedSessionIds for passive subscribers when agent:status-changed fires', async () => {
        browserMocks.isTauri = true;
        let protectedIds: string[] = ['bound-session'];
        tauriCoreMocks.invoke.mockImplementation(async (command: string) => {
            if (command === 'cmd_get_user_scheduler_lifecycle_snapshot') {
                return { runningTaskCount: 0, deleteProtectedSessionIds: protectedIds };
            }
            return {};
        });
        const unsubscribePassive = subscribePassive(() => undefined);
        const unsubscribeAgents = subscribeAgentStatuses(() => undefined);
        try {
            await vi.waitFor(() => {
                expect(tauriListenMocks.handlers.get('agent:status-changed')?.size).toBeGreaterThan(0);
            });
            protectedIds = [];
            for (const handler of tauriListenMocks.handlers.get('agent:status-changed') ?? []) {
                handler({ payload: {} });
            }
            await vi.waitFor(() => {
                expect(tauriCoreMocks.invoke).toHaveBeenCalledWith('cmd_get_user_scheduler_lifecycle_snapshot');
            });
            expect(getSnapshot().deleteProtectedSessionIds.has('bound-session')).toBe(false);
        } finally {
            unsubscribeAgents();
            unsubscribePassive();
        }
    });

    it('clears stale WeChat warning badge for passive-only sidebar subscribers when agent:status-changed fires', async () => {
        browserMocks.isTauri = true;
        let quotaExhausted = true;
        tauriCoreMocks.invoke.mockImplementation(async (command: string) => {
            if (command === 'cmd_all_agents_status') {
                return {
                    'agent-1': {
                        agentId: 'agent-1',
                        channels: [{
                            channelId: 'wx-ch-1',
                            type: 'openclaw:openclaw-weixin',
                            status: 'online',
                            activeSessions: [{
                                sessionKey: 'agent:agent-1:openclaw:openclaw-weixin:private:wxid_1',
                                sessionId: 'sess-wx-1',
                                weixinQuotaExhausted: quotaExhausted,
                            }],
                        }],
                    },
                };
            }
            if (command === 'cmd_get_user_scheduler_lifecycle_snapshot') {
                return { runningTaskCount: 0, deleteProtectedSessionIds: [] };
            }
            return {};
        });

        __setTaskCenterSessionsForTest([{ ...favoriteSession(), id: 'sess-wx-1' }]);
        // Only passive subscriber (GlobalSidebar), without opening Task Center or useAgentStatuses.
        const unsubscribePassive = subscribePassive(() => undefined);
        try {
            getSnapshot().refresh('agentStatuses', { force: true });
            await vi.waitFor(() => {
                const tags = getSnapshot().sessionTagsMap.get('sess-wx-1') ?? [];
                expect(tags.some((t) => t.type === 'im' && t.warning === true)).toBe(true);
            });

            // Channel is disabled & re-enabled or receives inbound renewal -> backend emits agent:status-changed
            quotaExhausted = false;
            await vi.waitFor(() => {
                expect(tauriListenMocks.handlers.get('agent:status-changed')?.size).toBeGreaterThan(0);
            });
            for (const handler of tauriListenMocks.handlers.get('agent:status-changed') ?? []) {
                handler({ payload: { channelId: 'wx-ch-1', event: 'weixin_quota_renewed', weixinQuotaExhausted: false } });
            }

            await vi.waitFor(() => {
                const tags = getSnapshot().sessionTagsMap.get('sess-wx-1') ?? [];
                expect(tags.some((t) => t.type === 'im')).toBe(true);
                expect(tags.some((t) => t.type === 'im' && t.warning === true)).toBe(false);
            });
        } finally {
            unsubscribePassive();
        }
    });

    it('revalidates owner protection and agent statuses when deletion is refused by a channel blocker', async () => {
        browserMocks.isTauri = true;
        sessionClientMocks.deleteSession.mockResolvedValue({ deleted: false, reason: 'channel' });
        tauriCoreMocks.invoke.mockImplementation(async (command: string) => {
            if (command === 'cmd_get_user_scheduler_lifecycle_snapshot') {
                return { runningTaskCount: 0, deleteProtectedSessionIds: ['s-bound'] };
            }
            return {};
        });

        const result = await actions.deleteSession('s-bound');
        expect(result).toEqual({ deleted: false, reason: 'channel' });
        await vi.waitFor(() => {
            expect(getSnapshot().deleteProtectedSessionIds.has('s-bound')).toBe(true);
            expect(tauriCoreMocks.invoke).toHaveBeenCalledWith('cmd_all_agents_status');
        });
    });

    it('keeps isLoading=false during forced background revalidation of an already-loaded empty workspace (#67)', async () => {
        const initialFetch = deferred<SessionMetadata[]>();
        const forcedRevalidation = deferred<SessionMetadata[]>();
        sessionClientMocks.getSessions
            .mockReturnValueOnce(initialFetch.promise)
            .mockReturnValueOnce(forcedRevalidation.promise);

        const loadingTransitions: boolean[] = [];
        const unsubscribe = subscribePassive(() => {
            const state = getSnapshot().workspaceSessionStates.get('/work/empty-team');
            if (state) loadingTransitions.push(state.isLoading);
        });

        try {
            // 1. Cold first load transitions isLoading: true -> false
            ensureWorkspaceSessions(['/work/empty-team']);
            expect(getSnapshot().workspaceSessionStates.get('/work/empty-team')).toEqual({
                isLoading: true,
                error: null,
            });

            initialFetch.resolve([]);
            await vi.waitFor(() => {
                expect(getSnapshot().workspaceSessionStates.get('/work/empty-team')).toEqual({
                    isLoading: false,
                    error: null,
                });
            });

            // 2. Subsequent forced revalidation must stay silent (isLoading stays false throughout)
            loadingTransitions.length = 0;
            ensureWorkspaceSessions(['/work/empty-team'], true);
            expect(getSnapshot().workspaceSessionStates.get('/work/empty-team')?.isLoading).toBe(false);

            forcedRevalidation.resolve([]);
            await Promise.resolve();
            await Promise.resolve();

            expect(loadingTransitions.every((flag) => flag === false)).toBe(true);
            expect(getSnapshot().workspaceSessionStates.get('/work/empty-team')).toEqual({
                isLoading: false,
                error: null,
            });
        } finally {
            unsubscribe();
        }
    });

    it('does not flicker isLoading back to true for an empty workspace on global session:metadata-changed invalidation (#67)', async () => {
        browserMocks.isTauri = true;
        const firstLoad = deferred<SessionMetadata[]>();
        const invalidationLoad = deferred<SessionMetadata[]>();
        let calls = 0;
        sessionClientMocks.getSessions.mockImplementation(() => {
            calls += 1;
            if (calls === 1) return firstLoad.promise;
            return invalidationLoad.promise;
        });

        setSidebarWorkspaceSessionDemand(['/work/daily-chat']);
        firstLoad.resolve([]);
        await vi.waitFor(() => {
            expect(getSnapshot().workspaceSessionStates.get('/work/daily-chat')).toEqual({
                isLoading: false,
                error: null,
            });
        });

        const observedLoading: boolean[] = [];
        const unsubscribe = subscribePassive(() => {
            const st = getSnapshot().workspaceSessionStates.get('/work/daily-chat');
            if (st) observedLoading.push(st.isLoading);
        });

        try {
            await vi.waitFor(() => {
                expect(tauriListenMocks.handlers.get('session:metadata-changed')?.size).toBeGreaterThan(0);
            });
            observedLoading.length = 0;

            // Unrelated team triggers global metadata invalidation (empty agentDirs clears loadedWorkspaceSessionKeys)
            for (const handler of tauriListenMocks.handlers.get('session:metadata-changed') ?? []) {
                handler({ payload: {} });
            }

            expect(getSnapshot().workspaceSessionStates.get('/work/daily-chat')?.isLoading).toBe(false);
            invalidationLoad.resolve([]);
            await Promise.resolve();
            await Promise.resolve();

            expect(observedLoading.every((flag) => flag === false)).toBe(true);
        } finally {
            unsubscribe();
        }
    });

    it('keeps isLoading=false for an already-loaded empty workspace when active subscriber triggers full refreshSessionsNow (#67)', async () => {
        browserMocks.isTauri = true;
        vi.stubGlobal('window', {
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn(),
        });
        sessionClientMocks.getSessions.mockResolvedValue([]);

        setSidebarWorkspaceSessionDemand(['/work/empty-active']);
        const unsubscribe = subscribe(() => undefined);
        try {
            await vi.waitFor(() => {
                expect(getSnapshot().workspaceSessionStates.get('/work/empty-active')).toEqual({
                    isLoading: false,
                    error: null,
                });
                expect(tauriListenMocks.handlers.get('session:metadata-changed')?.size).toBeGreaterThan(0);
            });

            // Now park the next full refresh behind a deferred promise to observe intermediate loading state
            const revalidationFull = deferred<SessionMetadata[]>();
            sessionClientMocks.getSessions.mockReturnValueOnce(revalidationFull.promise);

            // Global metadata invalidation clears loadedWorkspaceSessionKeys and triggers refreshSessionsNow -> beginFullSessionAuthority
            const observedLoading: boolean[] = [];
            const unsubWatch = subscribePassive(() => {
                const st = getSnapshot().workspaceSessionStates.get('/work/empty-active');
                if (st) observedLoading.push(st.isLoading);
            });
            try {
                for (const handler of tauriListenMocks.handlers.get('session:metadata-changed') ?? []) {
                    handler({ payload: {} });
                }
                expect(getSnapshot().workspaceSessionStates.get('/work/empty-active')?.isLoading).toBe(false);
                revalidationFull.resolve([]);
                await Promise.resolve();
                await Promise.resolve();
                expect(observedLoading.every((flag) => flag === false)).toBe(true);
            } finally {
                unsubWatch();
            }
        } finally {
            unsubscribe();
            vi.unstubAllGlobals();
        }
    });

    it('still shows isLoading=true -> false when explicitly retrying a workspace in error state (#67)', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const retryFetch = deferred<SessionMetadata[]>();
        sessionClientMocks.getSessions
            .mockRejectedValueOnce(new Error('network blip'))
            .mockReturnValueOnce(retryFetch.promise);

        try {
            ensureWorkspaceSessions(['/work/retry-empty']);
            await vi.waitFor(() => {
                expect(getSnapshot().workspaceSessionStates.get('/work/retry-empty')?.error).toBeTruthy();
                expect(getSnapshot().workspaceSessionStates.get('/work/retry-empty')?.isLoading).toBe(false);
            });

            // Explicit retry from error state must restore loading feedback and clear error
            ensureWorkspaceSessions(['/work/retry-empty'], true);
            expect(getSnapshot().workspaceSessionStates.get('/work/retry-empty')).toEqual({
                isLoading: true,
                error: null,
            });

            retryFetch.resolve([]);
            await vi.waitFor(() => {
                expect(getSnapshot().workspaceSessionStates.get('/work/retry-empty')).toEqual({
                    isLoading: false,
                    error: null,
                });
            });
        } finally {
            warnSpy.mockRestore();
        }
    });
});
