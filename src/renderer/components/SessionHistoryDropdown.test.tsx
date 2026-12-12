import { createRef } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMetadata } from '@/api/sessionClient';
import { ToastProvider } from './Toast';

// SessionHistoryDropdown's per-row hover toolbar collapsed from 4 buttons
// (收藏/导出/统计/删除) down to just "在新 tab 打开" + a "更多" overflow menu
// that holds the rest. These tests pin that structure so a refactor can't
// silently put a low-frequency action back on the row or drop the new-tab one.

const mocks = vi.hoisted(() => ({
    getSessions: vi.fn(),
    updateSession: vi.fn(),
    deleteSession: vi.fn(),
    exportSessionAsMarkdown: vi.fn(),
    getWorkspaceCronTasks: vi.fn(),
    getBackgroundSessions: vi.fn(),
    isTauri: false,
    invoke: vi.fn(),
    listenWithCleanup: vi.fn(),
    listeners: new Map<string, Array<(event?: { payload?: unknown }) => void>>(),
}));

vi.mock('@/api/sessionClient', () => ({
    getSessions: mocks.getSessions,
    updateSession: mocks.updateSession,
}));
vi.mock('@/context/SessionDeletionContext', () => ({
    useSessionDeletion: () => mocks.deleteSession,
}));
vi.mock('@/utils/sessionExport', () => ({ exportSessionAsMarkdown: mocks.exportSessionAsMarkdown }));
vi.mock('@/api/cronTaskClient', () => ({
    getWorkspaceCronTasks: mocks.getWorkspaceCronTasks,
    getBackgroundSessions: mocks.getBackgroundSessions,
}));
vi.mock('@/utils/browserMock', () => ({ isTauriEnvironment: () => mocks.isTauri }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@/utils/tauriListen', () => ({
    listenWithCleanup: mocks.listenWithCleanup,
}));

import SessionHistoryDropdown from './SessionHistoryDropdown';
import {
    createEmployee,
    resetEmployeeTurn,
    resetFallbackEmployeeStore,
} from '@/config/services/employeeService';
import { __resetTaskCenterStoreForTest } from '@/hooks/taskCenterStore';
import {
    __resetShowAutomationSessionsForTest,
    getShowAutomationSessions,
    GLOBAL_SIDEBAR_PREFERENCE_KEY,
    setShowAutomationSessions,
} from '@/utils/globalSidebarPreference';

const SESSION: SessionMetadata = {
    id: 'd1f5c0a2-0000-4000-8000-000000000001',
    agentDir: '/ws',
    title: 'My session',
    createdAt: '2026-06-01T00:00:00.000Z',
    lastActiveAt: '2026-06-06T08:00:00.000Z',
};

function renderDropdown(
    onOpenInNewTab?: (id: string, title: string) => void,
    options: {
        currentSessionId?: string | null;
    } = {},
) {
    const triggerRef = createRef<HTMLButtonElement>();
    const onClose = vi.fn();
    render(
        <ToastProvider>
            <button ref={triggerRef}>历史</button>
            <SessionHistoryDropdown
                agentDir="/ws"
                currentSessionId={options.currentSessionId ?? null}
                onSelectSession={vi.fn()}
                onOpenInNewTab={onOpenInNewTab}
                isOpen
                onClose={onClose}
                triggerRef={triggerRef}
            />
        </ToastProvider>,
    );
    return { onClose };
}

describe('SessionHistoryDropdown row actions', () => {
    beforeEach(() => {
        __resetTaskCenterStoreForTest();
        resetFallbackEmployeeStore();
        vi.clearAllMocks();
        window.localStorage.removeItem('agenteam.chat.showAutomationHistorySessions');
        window.localStorage.removeItem(GLOBAL_SIDEBAR_PREFERENCE_KEY);
        __resetShowAutomationSessionsForTest();
        mocks.getSessions.mockResolvedValue([SESSION]);
        mocks.getWorkspaceCronTasks.mockResolvedValue([]);
        mocks.getBackgroundSessions.mockResolvedValue([]);
        mocks.updateSession.mockResolvedValue({ ...SESSION, favorite: true });
        mocks.isTauri = false;
        mocks.invoke.mockResolvedValue({});
        mocks.listenWithCleanup.mockImplementation((event: string, callback: (event?: { payload?: unknown }) => void) => {
            const list = mocks.listeners.get(event) ?? [];
            list.push(callback);
            mocks.listeners.set(event, list);
            return Promise.resolve({ unlisten: () => {}, isRegistered: () => true });
        });
        mocks.listeners.clear();
    });

    it('keeps the list body height stable while history is loading', () => {
        mocks.getSessions.mockReturnValue(new Promise(() => {}));

        renderDropdown(vi.fn());

        expect(screen.getByRole('heading', { name: '项目历史记录' })).toBeInTheDocument();
        const loadingState = screen.getByText('加载中...');
        expect(loadingState).toHaveClass('h-full');
        expect(loadingState.parentElement).toHaveClass('h-80');
    });

    it('labels the automation visibility button by current state and syncs with the shared preference', async () => {
        renderDropdown(vi.fn());
        await screen.findByText('My session');

        const hiddenStateButton = screen.getByRole('button', { name: '自动化运行的任务已隐藏' });
        fireEvent.click(hiddenStateButton);

        expect(screen.getByRole('button', { name: '自动化运行的任务已显示' })).toBeInTheDocument();
        expect(getShowAutomationSessions()).toBe(true);

        // External toggle (e.g. from GlobalSidebar) syncs back immediately.
        setShowAutomationSessions(false);
        await waitFor(() => {
            expect(screen.getByRole('button', { name: '自动化运行的任务已隐藏' })).toBeInTheDocument();
        });
    });

    it('hides archived employee sessions under the shared visibility policy', async () => {
        const emp = await createEmployee({
            teamAgentId: 'team-1',
            name: '研发员工',
            activeSessionId: 'sess-archived',
        });
        await resetEmployeeTurn(emp.id, SESSION.id);

        mocks.getSessions.mockResolvedValue([
            SESSION,
            { ...SESSION, id: 'sess-archived', title: 'Archived turn' },
        ]);

        renderDropdown(vi.fn());
        await screen.findByText('My session');

        expect(screen.queryByText('Archived turn')).toBeNull();
    });

    it('surfaces only 在新 tab 打开 + 更多 on the row; the rest live behind 更多', async () => {
        renderDropdown(vi.fn());
        await screen.findByText('My session');

        // Surfaced toolbar actions.
        expect(screen.getByRole('button', { name: '在新 tab 打开' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '更多操作' })).toBeInTheDocument();

        // The low-frequency actions are NOT on the row until 更多 is opened.
        expect(screen.queryByText('收藏智能体')).toBeNull();
        expect(screen.queryByText('导出为 md 文件')).toBeNull();
        expect(screen.queryByText('查看统计')).toBeNull();
        expect(screen.queryByText('删除智能体')).toBeNull();

        fireEvent.click(screen.getByRole('button', { name: '更多操作' }));

        expect(screen.getByText('收藏智能体')).toBeInTheDocument();
        expect(screen.getByText('导出为 md 文件')).toBeInTheDocument();
        expect(screen.getByText('查看统计')).toBeInTheDocument();
        expect(screen.getByText('删除智能体')).toBeInTheDocument();
    });

    it('opens a session in a new tab and closes the dropdown', async () => {
        const onOpenInNewTab = vi.fn();
        const { onClose } = renderDropdown(onOpenInNewTab);
        await screen.findByText('My session');

        fireEvent.click(screen.getByRole('button', { name: '在新 tab 打开' }));

        expect(onOpenInNewTab).toHaveBeenCalledWith(SESSION.id, 'My session');
        expect(onClose).toHaveBeenCalled();
    });

    it('hides 在新 tab 打开 when no handler is wired (e.g. settings helper inbox)', async () => {
        renderDropdown(undefined);
        await screen.findByText('My session');

        expect(screen.queryByRole('button', { name: '在新 tab 打开' })).toBeNull();
        // 更多 still present so the actions remain reachable.
        expect(screen.getByRole('button', { name: '更多操作' })).toBeInTheDocument();
    });

    it('toggles favorite from the 更多 menu', async () => {
        renderDropdown(vi.fn());
        await screen.findByText('My session');

        fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
        fireEvent.click(screen.getByText('收藏智能体'));

        await waitFor(() => {
            expect(mocks.updateSession).toHaveBeenCalledWith(SESSION.id, { favorite: true });
        });
    });

    it('routes current-session deletion through the App-owned lifecycle capability', async () => {
        mocks.deleteSession.mockResolvedValue({ deleted: true });
        renderDropdown(vi.fn(), { currentSessionId: SESSION.id });
        await screen.findByText('My session');

        fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
        fireEvent.click(screen.getByText('删除智能体'));
        fireEvent.click(screen.getByRole('button', { name: '删除' }));

        await waitFor(() => {
            expect(mocks.deleteSession).toHaveBeenCalledWith(SESSION.id);
        });
    });

    it('refreshes session metadata when a background completion finishes while open', async () => {
        mocks.isTauri = true;
        const refreshed = {
            ...SESSION,
            title: 'Finished title',
            lastActiveAt: '2026-06-06T09:00:00.000Z',
        };
        mocks.getSessions
            .mockResolvedValueOnce([SESSION])
            .mockResolvedValueOnce([refreshed]);

        renderDropdown(vi.fn());
        await screen.findByText('My session');

        const callbacks = mocks.listeners.get('session:background-complete') ?? [];
        expect(callbacks.length).toBeGreaterThan(0);
        callbacks[0]?.();

        await screen.findByText('Finished title');
        expect(screen.queryByText('My session')).toBeNull();
        expect(mocks.getBackgroundSessions).toHaveBeenCalledTimes(2);
        expect(mocks.getSessions).toHaveBeenCalledTimes(2);
    });

    it('removes the running background badge when background execution completes', async () => {
        mocks.isTauri = true;
        mocks.getBackgroundSessions
            .mockResolvedValueOnce([SESSION.id])
            .mockResolvedValueOnce([]);

        renderDropdown(vi.fn());
        await screen.findByText('My session');

        const runningBadge = await screen.findByRole('img', { name: '后台运行中' });
        expect(runningBadge).toHaveAttribute('data-session-tag-status', 'running');
        expect(runningBadge.querySelector('svg.app-icon-background-progress')).not.toBeNull();

        const callbacks = mocks.listeners.get('session:background-complete') ?? [];
        callbacks[0]?.({ payload: { sessionId: SESSION.id, sidecarStopped: true } });

        await vi.waitFor(() => {
            expect(document.querySelector('[data-session-tag="background"]')).toBeNull();
        });
    });
});
