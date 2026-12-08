import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMetadata } from '@/api/sessionClient';
import { ToastProvider } from '@/components/Toast';
import { resetFallbackEmployeeStore } from '@/config/services/employeeService';
import type { Project } from '@/config/types';
import { i18n } from '@/i18n';
import {
  __resetShowAutomationSessionsForTest,
  setShowAutomationSessions,
} from '@/utils/globalSidebarPreference';

const store = vi.hoisted(() => ({
  sessions: [] as SessionMetadata[],
  sessionTagsMap: new Map(),
  paths: [] as string[][],
  skin: undefined as string | undefined,
  updateConfig: vi.fn(),
}));

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({ config: { teamOfficeSkin: store.skin }, updateConfig: store.updateConfig }),
}));

vi.mock('@/hooks/useTaskCenterData', () => ({
  usePassiveWorkspaceSessions: (paths: string[]) => {
    store.paths.push(paths);
    return { sessions: store.sessions, sessionTagsMap: store.sessionTagsMap };
  },
}));
vi.mock('@/theme', () => ({
  useResolvedTheme: () => ({ resolvedColorScheme: 'light' }),
}));
vi.mock('@/components/TeamSoulPanel', () => ({
  default: ({ agentDir, initialDoc }: { agentDir: string; initialDoc?: string }) => (
    <div data-mock-team-soul-panel data-agent-dir={agentDir} data-initial-doc={initialDoc}>
      Team Memory Editor
    </div>
  ),
}));

import TeamOffice from './TeamOffice';

const tl = (key: string, options?: Record<string, unknown>) => String(i18n.t(`launcher:${key}`, options));

const atmer: Project = { id: 'atmer', name: 'atmer', path: '/home/atmer', displayName: 'Atmer', templateId: 'atmer', providerId: null, permissionMode: null };
const app: Project = { id: 'app', name: 'app', path: '/work/app', displayName: 'App', providerId: null, permissionMode: null };

function session(id: string, agentDir: string, title: string, extra: Partial<SessionMetadata> = {}): SessionMetadata {
  return { id, agentDir, title, createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), ...extra };
}

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
  window.localStorage.clear();
  __resetShowAutomationSessionsForTest();
  resetFallbackEmployeeStore();
  store.sessions = [session('s1', '/work/app', '修登录'), session('s2', '/home/atmer', '订机票')];
  store.sessionTagsMap = new Map([['s1', [{ type: 'background' }]]]);
  store.paths = [];
  store.skin = undefined;
  store.updateConfig.mockReset();
  store.updateConfig.mockResolvedValue(undefined);
});

describe('TeamOffice', () => {
  it('renders hanging department signboards, memory blackboards and agents without any assistant seat', () => {
    render(<TeamOffice projects={[atmer, app]} onOpenEmployee={vi.fn()} onHireEmployee={vi.fn()} />);

    expect(store.paths.at(-1)).toEqual(['/home/atmer', '/work/app']);
    expect(screen.getByText(tl('teamOffice.skins.office.summary', { projects: 2, employees: 2, working: 1 }))).toBeInTheDocument();

    // Hanging signboards hold each team name
    expect(document.querySelector('[data-team-office-signboard="atmer"]')).toHaveTextContent('Atmer');
    expect(document.querySelector('[data-team-office-signboard="app"]')).toHaveTextContent('App');

    // Memory blackboards exist for every team
    expect(document.querySelector('[data-team-office-blackboard="atmer"]')).toBeInTheDocument();
    expect(document.querySelector('[data-team-office-blackboard="app"]')).toBeInTheDocument();

    // No assistant / lead character exists anywhere
    expect(document.querySelector('[data-team-office-person="lead:atmer"]')).not.toBeInTheDocument();

    const worker = document.querySelector('[data-team-office-person="session:s1"]') as HTMLElement;
    expect(worker).toHaveAttribute('data-status', 'working');
    expect(worker).not.toHaveAttribute('title');
    expect(worker).toHaveAttribute('aria-label', expect.stringContaining('修登录'));
    expect(worker.querySelector('.rounded-full')).toHaveClass('bg-[var(--status-running)]');
    expect(screen.getAllByText('修登录').some((node) => node.closest('[data-team-office-bubble]'))).toBe(true);
  });

  it('opens an agent conversation, creates a new agent, and interacts with the memory blackboard', () => {
    const onOpenEmployee = vi.fn();
    const onHireEmployee = vi.fn();
    const onOpenTeamMemory = vi.fn();
    render(
      <TeamOffice
        projects={[atmer, app]}
        onOpenEmployee={onOpenEmployee}
        onHireEmployee={onHireEmployee}
        onOpenTeamMemory={onOpenTeamMemory}
      />,
    );

    fireEvent.click(document.querySelector('[data-team-office-person="session:s1"]')!);
    expect(onOpenEmployee).toHaveBeenCalledWith(expect.objectContaining({ id: 's1' }), app);

    const department = document.querySelector('[data-team-office-department="app"]') as HTMLElement;
    fireEvent.click(within(department).getByRole('button', { name: tl('teamOffice.skins.office.hireIn', { project: 'App' }) }));
    expect(onHireEmployee).toHaveBeenLastCalledWith(app);

    fireEvent.click(document.querySelector('[data-team-office-blackboard="atmer"]')!);
    expect(onOpenTeamMemory).toHaveBeenCalledWith(atmer);
  });

  it('opens the built-in team memory modal focused on memory doc when clicking a blackboard without external callback', () => {
    render(<TeamOffice projects={[atmer]} onOpenEmployee={vi.fn()} onHireEmployee={vi.fn()} />);

    fireEvent.click(document.querySelector('[data-team-office-blackboard="atmer"]')!);

    const dialog = document.querySelector('[data-team-office-memory-dialog="atmer"]') as HTMLElement;
    expect(dialog).toBeInTheDocument();
    const soulPanel = dialog.querySelector('[data-mock-team-soul-panel]') as HTMLElement;
    expect(soulPanel).toHaveAttribute('data-agent-dir', '/home/atmer');
    expect(soulPanel).toHaveAttribute('data-initial-doc', 'memory');

    fireEvent.click(within(dialog).getByRole('button', { name: tl('teamOffice.closeMemoryBoard') }));
    expect(document.querySelector('[data-team-office-memory-dialog="atmer"]')).not.toBeInTheDocument();
  });

  it('hides all automation runs by default (including running) and shows them live when the shared preference is enabled', () => {
    store.sessions = [
      session('ordinary', '/work/app', '项目负责人', {
        origin: { kind: 'desktop', surface: 'new_chat_button' },
        cronTaskId: 'attached-cron',
      }),
      session('cron-done', '/work/app', '已结束巡检', {
        origin: { kind: 'automation', surface: 'cron' },
        cronTaskId: 'cron-1',
      }),
      session('cron-live', '/work/app', '运行中巡检', {
        origin: { kind: 'automation', surface: 'cron' },
        cronTaskId: 'cron-2',
      }),
    ];
    store.sessionTagsMap = new Map([['cron-live', [{ type: 'cron' }]]]);

    render(<TeamOffice projects={[app]} onOpenEmployee={vi.fn()} onHireEmployee={vi.fn()} />);

    expect(document.querySelector('[data-team-office-person="session:ordinary"]')).toBeInTheDocument();
    expect(document.querySelector('[data-team-office-person="session:cron-live"]')).not.toBeInTheDocument();
    expect(document.querySelector('[data-team-office-person="session:cron-done"]')).not.toBeInTheDocument();

    act(() => {
      setShowAutomationSessions(true);
    });

    expect(document.querySelector('[data-team-office-person="session:ordinary"]')).toBeInTheDocument();
    expect(document.querySelector('[data-team-office-person="session:cron-live"]')).toBeInTheDocument();
    expect(document.querySelector('[data-team-office-person="session:cron-done"]')).toBeInTheDocument();

    act(() => {
      setShowAutomationSessions(false);
    });

    expect(document.querySelector('[data-team-office-person="session:cron-live"]')).not.toBeInTheDocument();
    expect(document.querySelector('[data-team-office-person="session:cron-done"]')).not.toBeInTheDocument();
  });

  it('speaks the chosen skin without assistant copy and falls back to office for unknown values', () => {
    store.skin = 'court';
    const { container, unmount } = render(<TeamOffice projects={[atmer, app]} onOpenEmployee={vi.fn()} onHireEmployee={vi.fn()} />);
    expect(container.querySelector('[data-team-office]')).toHaveAttribute('data-team-office-skin', 'court');
    expect(screen.getByText(tl('teamOffice.skins.court.summary', { projects: 2, employees: 2, working: 1 }))).toBeInTheDocument();
    expect(document.querySelector('[data-team-office-person="lead:atmer"]')).not.toBeInTheDocument();
    const department = document.querySelector('[data-team-office-department="app"]') as HTMLElement;
    expect(within(department).getByRole('button', { name: tl('teamOffice.skins.court.hireIn', { project: 'App' }) })).toBeInTheDocument();
    unmount();

    store.skin = 'vaporwave';
    const fallback = render(<TeamOffice projects={[atmer]} onOpenEmployee={vi.fn()} onHireEmployee={vi.fn()} />);
    expect(fallback.container.querySelector('[data-team-office]')).toHaveAttribute('data-team-office-skin', 'office');
  });

  it('explains the empty overview when there are no teams', () => {
    render(<TeamOffice projects={[]} onOpenEmployee={vi.fn()} onHireEmployee={vi.fn()} />);
    expect(screen.getByText(tl('teamOffice.emptyTitle'))).toBeInTheDocument();
  });

  it('fills the measured viewport cleanly without leaving blank margins', () => {
    const widthSpy = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1280);
    const heightSpy = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(720);
    try {
      render(<TeamOffice projects={[app]} onOpenEmployee={vi.fn()} onHireEmployee={vi.fn()} />);
      const stage = document.querySelector('[data-team-office-stage]') as HTMLElement;
      expect(stage.style.width).toBe('1280px');
      expect(stage.style.height).toBe('720px');
    } finally {
      widthSpy.mockRestore();
      heightSpy.mockRestore();
    }
  });

  it('adapts to multi-floor mode on large teams and lets users zoom into a team by clicking its signboard', () => {
    const widthSpy = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1040);
    const heightSpy = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(700);
    try {
      const manyProjects: Project[] = Array.from({ length: 8 }, (_, i) => ({
        id: `p${i}`,
        name: `p${i}`,
        path: `/work/p${i}`,
        displayName: `团队 ${i + 1}`,
        providerId: null,
        permissionMode: null,
      }));
      store.sessions = manyProjects.flatMap((p) =>
        Array.from({ length: 4 }, (_, j) => session(`${p.id}-s${j}`, p.path, `${p.displayName} 智能体 ${j + 1}`)),
      );
      const onOpenEmployee = vi.fn();
      const { container } = render(
        <TeamOffice projects={manyProjects} onOpenEmployee={onOpenEmployee} onHireEmployee={vi.fn()} />,
      );

      expect(container.querySelector('[data-team-office]')).toHaveAttribute('data-team-office-tier', 'floors');
      expect(container.querySelector('[data-team-office-tier-badge]')).toHaveTextContent(tl('teamOffice.tiers.floors'));

      const empBtn = document.querySelector('[data-team-office-person="session:p0-s0"]') as HTMLElement;
      expect(empBtn).toBeInTheDocument();
      expect(empBtn).toHaveTextContent('团队 1 智能体 1');
      expect(empBtn.querySelector('.rounded-full')).toBeInTheDocument();
      expect(empBtn).not.toHaveAttribute('title');
      expect(empBtn).toHaveAttribute('aria-label', expect.stringContaining('团队 1 智能体 1'));
      fireEvent.mouseEnter(empBtn);
      expect(document.querySelector('[data-team-office-tooltip]')).toHaveTextContent('团队 1 智能体 1');
      fireEvent.click(empBtn);
      expect(onOpenEmployee).toHaveBeenCalledWith(expect.objectContaining({ id: 'p0-s0' }), manyProjects[0]);

      const signboard = document.querySelector('[data-team-office-signboard="p0"]') as HTMLElement;
      const beforeZoomIds = Array.from(document.querySelectorAll('[data-team-office-person^="session:p0-"]'))
        .map((node) => node.getAttribute('data-team-office-person'));
      fireEvent.click(within(signboard).getByRole('button', { name: /^团队 1$|^放大查看「团队 1」$/ }));
      expect(container.querySelector('[data-team-office]')).toHaveAttribute('data-team-office-tier', 'room');
      expect(document.querySelector('[data-team-office-back]')).toBeInTheDocument();
      const afterZoomIds = Array.from(document.querySelectorAll('[data-team-office-person^="session:p0-"]'))
        .map((node) => node.getAttribute('data-team-office-person'));
      expect(afterZoomIds).toEqual(beforeZoomIds);

      fireEvent.click(document.querySelector('[data-team-office-back]')!);
      expect(container.querySelector('[data-team-office]')).toHaveAttribute('data-team-office-tier', 'floors');
    } finally {
      widthSpy.mockRestore();
      heightSpy.mockRestore();
    }
  });

  it('weights room widths by agent count and seats a 24-agent team in full without a +N badge', () => {
    const widthSpy = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1280);
    const heightSpy = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(680);
    try {
      const sized: Project[] = [
        { id: 'big', name: 'big', path: '/work/big', displayName: '24 人团队', providerId: null, permissionMode: null },
        { id: 'mid', name: 'mid', path: '/work/mid', displayName: '7 人团队', providerId: null, permissionMode: null },
        { id: 'small', name: 'small', path: '/work/small', displayName: '2 人团队', providerId: null, permissionMode: null },
      ];
      store.sessions = sized.flatMap((project, index) =>
        Array.from({ length: [24, 7, 2][index]! }, (_, person) =>
          session(`${project.id}-s${person}`, project.path, `${project.displayName} 智能体 ${person + 1}`),
        ),
      );

      render(<TeamOffice projects={sized} onOpenEmployee={vi.fn()} onHireEmployee={vi.fn()} />);

      // All 24 agents of the big team are seated — the room is not capped at 16.
      expect(document.querySelectorAll('[data-team-office-person^="session:big-"]')).toHaveLength(24);
      expect(document.querySelectorAll('[data-team-office-person]')).toHaveLength(33);

      const bigSignboard = document.querySelector('[data-team-office-signboard="big"]') as HTMLElement;
      expect(bigSignboard).toHaveTextContent('24 人团队');
      expect(bigSignboard.textContent).not.toContain('+');

      const roomWidth = (id: string) =>
        Number(document.querySelector(`[data-team-office-department="${id}"]`)?.getAttribute('data-team-office-zone-width'));
      const roomCols = (id: string) =>
        Number(document.querySelector(`[data-team-office-department="${id}"]`)?.getAttribute('data-team-office-zone-cols'));
      expect(roomWidth('big')).toBeGreaterThan(roomWidth('mid'));
      expect(roomWidth('mid')).toBeGreaterThan(roomWidth('small'));
      expect(roomWidth('small')).toBeGreaterThanOrEqual(116);
      expect(roomCols('big')).toBeGreaterThanOrEqual(5);
      expect(roomCols('big')).toBeGreaterThan(roomCols('mid'));
      expect(roomCols('small')).toBeLessThanOrEqual(3);

      // Signboards and memory blackboards scale with their rooms and never overlap.
      for (const project of sized) {
        const sign = document.querySelector(`[data-team-office-signboard="${project.id}"]`) as HTMLElement;
        const board = document.querySelector(`[data-team-office-blackboard="${project.id}"]`) as HTMLElement;
        const signLeft = Number.parseFloat(sign.style.left);
        const signWidth = Number.parseFloat(sign.style.width);
        const boardLeft = Number.parseFloat(board.style.left);
        expect(signLeft + signWidth).toBeLessThanOrEqual(boardLeft + 0.01);
      }
    } finally {
      widthSpy.mockRestore();
      heightSpy.mockRestore();
    }
  });

  it('shows the Agent Overview heading and switches scene skin from the header popover', async () => {
    render(
      <ToastProvider>
        <TeamOffice projects={[atmer, app]} onOpenEmployee={vi.fn()} onHireEmployee={vi.fn()} />
      </ToastProvider>,
    );

    expect(screen.getByRole('heading', { name: '智能体总览' })).toBeInTheDocument();

    const trigger = document.querySelector('[data-team-office-skin-trigger]') as HTMLButtonElement;
    expect(trigger).toHaveTextContent(tl('teamOffice.skins.office.name'));
    fireEvent.click(trigger);

    const menu = document.querySelector('[data-team-office-skin-menu]') as HTMLElement;
    expect(menu).toBeInTheDocument();
    expect(within(menu).getByRole('radio', { name: tl('teamOffice.skins.office.name') })).toHaveAttribute('aria-checked', 'true');
    const starshipOption = within(menu).getByRole('radio', { name: tl('teamOffice.skins.starship.name') });
    expect(starshipOption).toHaveAttribute('aria-checked', 'false');

    fireEvent.click(starshipOption);
    await waitFor(() => {
      expect(store.updateConfig).toHaveBeenCalledWith({ teamOfficeSkin: 'starship' });
    });
    expect(document.querySelector('[data-team-office-skin-menu]')).not.toBeInTheDocument();
  });

  it('shows an error toast when saving the selected scene skin fails', async () => {
    store.updateConfig.mockRejectedValueOnce(new Error('disk full'));
    render(
      <ToastProvider>
        <TeamOffice projects={[atmer]} onOpenEmployee={vi.fn()} onHireEmployee={vi.fn()} />
      </ToastProvider>,
    );

    fireEvent.click(document.querySelector('[data-team-office-skin-trigger]')!);
    fireEvent.click(document.querySelector('[data-team-office-skin-option="court"]')!);

    expect(await screen.findByText(tl('teamOffice.skinSaveFailed', { message: 'disk full' }))).toBeInTheDocument();
  });
});
