import { createRef } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { Capsule } from '@/api/employeeCapsules';
import type { SessionActivity } from '@/hooks/useSessionActivity';
import type { EmployeeRecord } from '../../../shared/types/employee';
import type { TreeListItem, VisibleTreeRow } from '../workspace-tree/treeTypes';
import DirectoryPanel from './DirectoryPanel';
import type { DirectoryPanelHandle } from './types';

const mocks = vi.hoisted(() => ({
  files: {
    isAvailable: true,
    dirTree: vi.fn(),
    gitBranch: vi.fn().mockResolvedValue({ branch: null }),
    readPreview: vi.fn(),
  },
  native: vi.fn(), listen: vi.fn(),
  list: vi.fn(), subscribe: vi.fn(), off: vi.fn(),
  employees: [] as unknown[],
  activity: new Map<string, unknown>(),
  capsules: {} as Record<string, unknown>,
  sessions: {} as Record<string, unknown>,
  useEmployeeCapsules: vi.fn(),
}));

vi.mock('@/hooks/useWorkspaceFileService', () => ({ useWorkspaceFileService: () => mocks.files }));
vi.mock('@/context/TabContext', () => ({ useTabApi: () => ({}) }));
vi.mock('@/context/ImagePreviewContext', () => ({ useImagePreview: () => ({ openPreview: vi.fn() }) }));
vi.mock('@/hooks/useWorkspaceChangeSignal', () => ({ useWorkspaceChangeSignal: () => 0 }));
vi.mock('@/components/Toast', () => ({ useToast: () => ({ error: vi.fn(), success: vi.fn() }) }));
vi.mock('@/hooks/useEmployees', () => ({ useEmployees: () => mocks.employees }));
vi.mock('@/hooks/useSessionActivity', () => ({ useSessionActivity: () => mocks.activity }));
vi.mock('@/utils/browserMock', async importOriginal => ({
  ...await importOriginal<typeof import('@/utils/browserMock')>(), isTauriEnvironment: mocks.native,
}));
vi.mock('@/utils/tauriListen', async importOriginal => ({
  ...await importOriginal<typeof import('@/utils/tauriListen')>(), listenWithCleanup: mocks.listen,
}));
vi.mock('@/api/matterClient', () => ({ matterList: mocks.list, subscribeMatterChanged: mocks.subscribe }));
vi.mock('@/api/employeeCapsules', () => ({ useEmployeeCapsules: mocks.useEmployeeCapsules }));
vi.mock('@/hooks/useTaskCenterData', () => ({
  usePassiveWorkspaceSessions: () => ({ sessions: Object.values(mocks.sessions) }),
}));
vi.mock('../workspace-tree/WorkspaceTreeViewport', () => ({
  WorkspaceTreeViewport: ({ items, onRowClick }: {
    items: TreeListItem[];
    onRowClick: (row: VisibleTreeRow, event: React.MouseEvent) => void;
  }) => (
    <div data-testid="workspace-tree-viewport">
      {items.map((item) =>
        item.kind === 'node' ? (
          <button key={item.row.path} type="button" onClick={(event) => onRowClick(item.row, event)}>
            {item.row.data.name}
          </button>
        ) : null,
      )}
    </div>
  ),
}));

function employee(id: string, name: string, patch: Partial<EmployeeRecord> = {}): EmployeeRecord {
  return {
    id,
    teamAgentId: 'team-1',
    name,
    activeSessionId: `session-${id}`,
    archivedSessionIds: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...patch,
  };
}

const TEAM = [
  employee('worker', '开发一号', { roleTitle: '前端开发' }),
  employee('lead', '项目负责人', { roleTitle: '项目负责人' }),
  employee('asker', '开发二号'),
  employee('broken', '开发三号'),
  employee('done', '复核专员'),
  employee('idle', '验收专员'),
  employee('outsider', '其他团队', { teamAgentId: 'team-2' }),
];

function setActivity(entries: Record<string, SessionActivity>) {
  mocks.activity = new Map(Object.entries(entries));
}
function setCapsules(entries: Record<string, Capsule>) {
  mocks.capsules = entries;
}

async function renderPanel(props: Partial<React.ComponentProps<typeof DirectoryPanel>> = {}) {
  const view = render(
    <DirectoryPanel
      agentDir="/workspace/AgenTeam"
      projectDisplayName="AgenTeam"
      teamAgentIds={['team-1']}
      sessionId="session-lead"
      {...props}
    />,
  );
  await screen.findByText('report.html');
  return view;
}

const tab = (name: string) => screen.getByRole('tab', { name });
const card = (name: string) => screen.getByText(name).closest('button')!;

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.native.mockReturnValue(false);
  mocks.list.mockResolvedValue([]);
  mocks.subscribe.mockReturnValue(mocks.off);
  mocks.employees = TEAM;
  mocks.sessions = {};
  setActivity({});
  setCapsules({});
  mocks.useEmployeeCapsules.mockImplementation(() => mocks.capsules);
  mocks.files.dirTree.mockResolvedValue({
    root: '/workspace/AgenTeam',
    summary: { totalFiles: 1, totalDirs: 0 },
    truncated: false,
    tree: {
      id: 'root',
      name: 'AgenTeam',
      path: '',
      type: 'dir',
      children: [{ id: 'report', name: 'report.html', path: 'report.html', type: 'file' }],
    },
  });
});

describe('DirectoryPanel workspace / team board switch', () => {
  it('has exactly two tabs and opens on the untouched workspace', async () => {
    await renderPanel();
    expect(screen.getAllByRole('tab').map((node) => node.textContent)).toEqual(['工作区', '团队看板']);
    expect(tab('工作区')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('AgenTeam')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '文件搜索' })).toBeInTheDocument();
    expect(screen.queryByTestId('team-board')).toBeNull();
    // Nothing subscribes to team state until the board is actually shown.
    expect(mocks.useEmployeeCapsules).not.toHaveBeenCalled();
  });

  it('lets the split toolbar land on search or files from any tab', async () => {
    const ref = createRef<DirectoryPanelHandle>();
    await renderPanel({ ref });
    fireEvent.click(tab('团队看板'));
    act(() => ref.current!.openView('search'));
    expect(tab('工作区')).toHaveAttribute('aria-selected', 'true');
    const input = screen.getByPlaceholderText('搜索文件及内容...');
    await waitFor(() => expect(input).toHaveFocus());
    act(() => ref.current!.openView('files'));
    expect(screen.queryByPlaceholderText('搜索文件及内容...')).toBeNull();
    expect(screen.getByText('report.html')).toBeInTheDocument();
  });

  it('keeps the file tree mounted, but inert, behind the board', async () => {
    await renderPanel();
    const tree = screen.getByTestId('workspace-tree-viewport');
    const loads = mocks.files.dirTree.mock.calls.length;
    fireEvent.click(tab('团队看板'));
    expect(screen.getByTestId('team-board')).toBeInTheDocument();
    expect(screen.getByTestId('workspace-tree-viewport')).toBe(tree);
    expect(tree.closest('[inert]')).not.toBeNull();

    fireEvent.click(tab('工作区'));
    expect(screen.queryByTestId('team-board')).toBeNull();
    expect(screen.getByTestId('workspace-tree-viewport')).toBe(tree);
    expect(tree.closest('[inert]')).toBeNull();
    expect(mocks.files.dirTree.mock.calls.length).toBe(loads);
  });

  it('returns to the workspace for file search, a reveal request and a file drag', async () => {
    const { rerender } = await renderPanel();
    fireEvent.click(tab('团队看板'));
    fireEvent.click(screen.getByRole('button', { name: '文件搜索' }));
    expect(tab('工作区')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByPlaceholderText('搜索文件及内容...')).toBeInTheDocument();

    // Search stays open behind the board; its toolbar button brings it back.
    fireEvent.click(tab('团队看板'));
    fireEvent.click(screen.getByRole('button', { name: '文件搜索' }));
    expect(tab('工作区')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByPlaceholderText('搜索文件及内容...')).toBeInTheDocument();

    const base = {
      agentDir: '/workspace/AgenTeam',
      teamAgentIds: ['team-1'],
      sessionId: 'session-lead',
    };
    fireEvent.click(tab('团队看板'));
    rerender(<DirectoryPanel {...base} externalRevealRequest={{ id: 1, path: 'report.html' }} />);
    await waitFor(() => expect(tab('工作区')).toHaveAttribute('aria-selected', 'true'));

    fireEvent.click(tab('团队看板'));
    rerender(<DirectoryPanel {...base} isTauriDragActive />);
    expect(tab('工作区')).toHaveAttribute('aria-selected', 'true');
  });

  it('does not paste files into the hidden workspace while the board is shown', async () => {
    await renderPanel();
    const paste = () => {
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.assign(event, {
        clipboardData: {
          getData: () => '',
          items: [{ kind: 'file', getAsFile: () => new File(['x'], 'shot.png') }],
        },
      });
      document.dispatchEvent(event);
      return event.defaultPrevented;
    };
    tab('工作区').focus();
    expect(paste()).toBe(true);

    fireEvent.click(tab('团队看板'));
    tab('团队看板').focus();
    expect(paste()).toBe(false);
  });

  it('moves between the tabs with the arrow keys', async () => {
    await renderPanel();
    fireEvent.keyDown(tab('工作区'), { key: 'ArrowRight' });
    expect(tab('团队看板')).toHaveAttribute('aria-selected', 'true');
    expect(tab('团队看板')).toHaveFocus();
  });
});

describe('TeamBoard', () => {
  async function openBoard(props: Partial<React.ComponentProps<typeof DirectoryPanel>> = {}) {
    await renderPanel(props);
    fireEvent.click(tab('团队看板'));
    return screen.getByTestId('team-board');
  }

  it('mounts only live members and the three latest completions within 30 minutes', async () => {
    const extras = Array.from({ length: 28 }, (_, i) => employee('extra'+i, '历史'+i));
    mocks.employees = [...TEAM, ...extras];
    setActivity({ 'session-worker': 'running', 'session-lead': 'running', 'session-done': 'completed' });
    setCapsules({ 'session-asker': { status: 'working', matterId: null, count: 0 } });
    extras.slice(0, 4).forEach(({ activeSessionId: id }, i) => {
      mocks.activity.set(id, 'completed');
      mocks.sessions[id] = { id, lastActiveAt: new Date(Date.now() - (5-i)*60000).toISOString() };
    });
    mocks.sessions['session-done'] = { id: 'session-done', lastActiveAt: new Date(Date.now()-31*60000).toISOString() };
    const board = await openBoard();
    expect(board.querySelectorAll('[data-member-kind]')).toHaveLength(6);
    expect(screen.getByText('历史3')).toBeVisible();
    for (const name of ['验收专员','历史0','复核专员']) expect(screen.queryByText(name)).toBeNull();
    const toggle = screen.getByRole('button', { name: /空闲.*历史.*28/ });
    fireEvent.click(toggle);
    expect(board.querySelectorAll('[data-member-kind]')).toHaveLength(34);
    expect(screen.queryByText('其他团队')).toBeNull();
    fireEvent.click(toggle);
    expect(screen.queryByText('历史0')).toBeNull();
  });

  const pending = { status: 'pending', prompt: '确认发版时间', sourceSessionId: 'session-worker' };
  const decisionMatter = { id: 'release', teamId: 'team-1', confidenceTier: 'confirmed',
    status: 'needs_me', decisions: [pending] };

  it('receives native Matter changes while open and aborts the listener on unmount', async () => {
    mocks.native.mockReturnValue(true);
    await openBoard();
    const registration = mocks.listen.mock.calls.find(([name]) => name === 'matter:changed');
    expect(registration).toBeDefined();
    const [, changed, signal] = registration!;
    expect(signal.aborted).toBe(false);
    mocks.list.mockResolvedValueOnce([decisionMatter]);
    await act(async () => { await changed(); });
    expect(screen.getByText(pending.prompt)).toBeVisible();
    await act(async () => { await changed(); });
    expect(mocks.list).toHaveBeenCalledTimes(3);
    expect(screen.queryByTestId('board-decision')).toBeNull();
    fireEvent.click(tab('工作区'));
    expect(signal.aborted).toBe(true);
    expect(mocks.off).toHaveBeenCalledTimes(1);
  });

  it('retains the last successful decision list during a transient failure', async () => {
    mocks.list.mockResolvedValueOnce([decisionMatter]).mockRejectedValueOnce(new Error('transient'));
    await openBoard();
    await screen.findByText(pending.prompt);
    expect(mocks.listen.mock.calls.some(([event]) => event === 'matter:changed')).toBe(false);
    await act(async () => { await mocks.subscribe.mock.calls[0][0](); });
    expect(screen.getByText(pending.prompt)).toBeVisible();
    expect(screen.getByTestId('team-board-summary')).toHaveTextContent('待确认 1');
  });

  it('finds a pending question after a confirming or expired one', async () => {
    mocks.list.mockResolvedValueOnce([{ ...decisionMatter, decisions: [
      { ...pending, status: 'confirming', prompt: '已回答' },
      { ...pending, expiresAtMs: 1, prompt: '已过期' }, pending,
    ] }]);
    await openBoard();
    expect(await screen.findByText(pending.prompt)).toBeVisible();
  });

  it('preserves quoted progress but hides JSON and quoted workspace paths', async () => {
    setActivity({ 'session-worker': 'running', 'session-asker': 'running', 'session-lead': 'running' });
    mocks.sessions = {
      'session-worker': { id: 'session-worker', lastMessagePreview: '[引用回复] 正在复核' },
      'session-asker': { id: 'session-asker', lastMessagePreview: '查看 `/workspace/private`' },
      'session-lead': { id: 'session-lead', lastMessagePreview: '[{"secret":1}]' },
    };
    const board = await openBoard();
    expect(board).toHaveTextContent('[引用回复] 正在复核');
    expect(board).not.toHaveTextContent(/workspace|secret/);
  });

  it('links only pending confirmed team decisions and clears stale cards on refresh', async () => {
    const onOpenSession = vi.fn();
    const matter = { id: 'm', teamId: 'team-1', ownerEmployeeId: 'worker', confidenceTier: 'confirmed', status: 'needs_me',
      decisions: [{ status: 'pending', prompt: '什么时候发版？', sourceSessionId: 'session-worker' }] };
    mocks.list.mockResolvedValueOnce([matter, { ...matter, teamId: 'team-2' }, { ...matter, confidenceTier: 'candidate' }]);
    setCapsules({ 'session-worker': { status: 'needs_you', matterId: 'm', count: 0 } });
    await openBoard({ onOpenSession });
    fireEvent.click(await screen.findByText('什么时候发版？'));
    expect(onOpenSession).toHaveBeenCalledWith('session-worker', '开发一号');
    expect(screen.getAllByTestId('board-decision')).toHaveLength(1);
    await act(async () => mocks.subscribe.mock.calls[0][0]());
    expect(screen.queryByTestId('board-decision')).toBeNull();
    fireEvent.click(tab('工作区'));
    expect(mocks.off).toHaveBeenCalled();
  });

  it('keeps progress ratios, hides machine details and handles unavailable Matter', async () => {
    mocks.list.mockRejectedValueOnce(new Error('unavailable'));
    setActivity({ 'session-worker': 'running', 'session-asker': 'running', 'session-lead': 'running' });
    mocks.sessions = {
      'session-worker': { id: 'session-worker', lastMessagePreview: '核对截图 11 / 18' },
      'session-asker': { id: 'session-asker', lastMessagePreview: '打开 /workspace/private' },
      'session-lead': { id: 'session-lead', lastMessagePreview: 'id 1aff1903-8b4e-4848-8865-ffb714b19e6d' },
    };
    const board = await openBoard();
    expect(board).toHaveTextContent('核对截图 11 / 18');
    expect(board).not.toHaveTextContent(/workspace|1aff1903/);
    expect(screen.queryByTestId('board-decision')).toBeNull();
  });

  it('summarises only this team and lists the leader first', async () => {
    setActivity({
      'session-worker': 'running',
      'session-asker': 'waiting_for_user',
      'session-outsider': 'running',
      'session-lead': 'waiting_for_user',
    });
    const board = await openBoard();
    expect(within(board).getByTestId('team-board-summary')).toHaveTextContent('成员 6');
    expect(within(board).getByTestId('team-board-summary')).toHaveTextContent('工作中 1');
    expect(within(board).getByTestId('team-board-summary')).toHaveTextContent('待确认 2');
    expect(within(board).queryByText('其他团队')).toBeNull();
    const cards = board.querySelectorAll('[data-member-kind]');
    expect(cards[0]).toHaveTextContent('项目负责人');
    expect(cards[0]).toHaveAttribute('data-member-kind', 'leader');
    expect(cards[1]).toHaveAttribute('data-member-kind', 'member');
  });

  it('shows each live status, with a question outranking everything else', async () => {
    setActivity({
      'session-worker': 'running',
      'session-asker': 'waiting_for_user',
      'session-broken': 'error',
      'session-done': 'completed',
    });
    setCapsules({ 'session-asker': { status: 'working', matterId: null, count: 0 } });
    await openBoard();
    // Older completions and idle members are now behind the history disclosure.
    fireEvent.click(screen.getByRole('button', { name: /空闲.*历史/ }));
    const expected: [string, string, string][] = [
      ['开发一号', 'working', '工作中'],
      ['开发二号', 'needs_you', '等你确认'],
      ['开发三号', 'error', '异常'],
      ['复核专员', 'completed', '已完成'],
      ['验收专员', 'idle', '空闲'],
    ];
    for (const [name, status, label] of expected) {
      expect(card(name)).toHaveAttribute('data-member-status', status);
      expect(card(name)).toHaveTextContent(label);
    }
  });

  it('shows waits reported by the capsule projection', async () => {
    setCapsules({
      'session-worker': { status: 'waiting_agents', matterId: null, count: 2 },
      'session-asker': { status: 'needs_you', matterId: 'matter-1', count: 0 },
      'session-idle': { status: 'waiting_external', matterId: null, count: 0 },
    });
    await openBoard();
    expect(card('开发一号')).toHaveTextContent('等 2 个子任务');
    expect(card('开发二号')).toHaveTextContent('等你确认');
    expect(card('验收专员')).toHaveTextContent('等外部');
  });

  it('shows the latest action without leaking message wrappers', async () => {
    setActivity({ 'session-worker': 'running', 'session-idle': 'running' });
    mocks.sessions = {
      'session-worker': {
        id: 'session-worker', title: '开发一号', lastActiveAt: '2020-01-02T12:04:00.000Z',
        lastMessagePreview: '补齐看板用例',
      },
      'session-idle': {
        id: 'session-idle', title: '', lastActiveAt: '2020-01-02T12:04:00.000Z',
        lastMessagePreview: '<agenteam-session-event kind="request">{"id":1}',
      },
    };
    const board = await openBoard();
    expect(card('开发一号')).toHaveTextContent('补齐看板用例');
    expect(card('开发一号')).toHaveTextContent('1月2日');
    expect(board).not.toHaveTextContent('agenteam-session-event');
    expect(board).not.toHaveTextContent('New Chat');
  });

  it('opens the member session through the existing navigation callback', async () => {
    const onOpenSession = vi.fn();
    setActivity({ 'session-lead': 'running', 'session-worker': 'running' });
    await openBoard({ onOpenSession });
    fireEvent.click(card('开发一号'));
    expect(onOpenSession).toHaveBeenCalledWith('session-worker', '开发一号');
    // The conversation already on screen is marked, not reopened.
    expect(card('项目负责人')).toHaveAttribute('aria-current', 'true');
    fireEvent.click(card('项目负责人'));
    expect(onOpenSession).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['one member', [TEAM[1]], ['team-1']],
    ['no team', TEAM, []],
  ])('shows a quiet empty state with %s', async (_label, employees, teamAgentIds) => {
    mocks.employees = employees;
    const board = await openBoard({ teamAgentIds });
    expect(board).toHaveTextContent('暂无团队成员');
    expect(within(board).queryAllByRole('button')).toHaveLength(0);
  });
});
