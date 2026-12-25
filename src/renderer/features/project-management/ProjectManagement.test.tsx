/**
 * @vitest-environment jsdom
 */
import {usePublishPlan} from './livePlans';
import {getSessionGoal} from '@/api/sessionGoalClient';
import {listProjectManagementItems} from '@/api/projectManagement';
import {getSessionDetails} from '@/api/sessionClient';
import * as browserMock from '@/utils/browserMock';
import { invoke } from '@tauri-apps/api/core';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ToastProvider } from '@/components/Toast';
import { i18n } from '@/i18n';
import type { MatterRecord } from '../../../shared/types/matter';
import { MatterDetailDrawer } from './MatterDetailDrawer';
import ProjectManagementPage from './ProjectManagementPage';

vi.mock('@tauri-apps/api/core', async (original) => ({
  ...await original<typeof import('@tauri-apps/api/core')>(), invoke: vi.fn(),
}));
vi.mock('@/utils/tauriListen', () => ({ listenWithCleanup: vi.fn() }));

const mockMatterApi = vi.hoisted(() => ({
  evaluateMatterSessions: vi.fn(async () => [
    {sessionId:'sess-recent-1', teamId:'team-1', admitted:true},
    {sessionId:'sess-group-1', teamId:'team-1', admitted:false},
    {sessionId:'cron', teamId:'team-1', admitted:false},
  ]),
  matterStoreAvailable: vi.fn(() => true),
  matterList: vi.fn<() => Promise<MatterRecord[]>>(),
  matterCreate: vi.fn(),
  matterConfirmCandidate: vi.fn(),
  matterAccept: vi.fn(),
  matterDeliver: vi.fn(),
  matterArchive: vi.fn(),
  matterUndo: vi.fn(),
  matterAddDeliverable: vi.fn(),
  matterMarkUnavailable: vi.fn(),
  openMatterDeliverable: vi.fn(),
  submitMatterDecision: vi.fn(),
  subscribeMatterChanged: vi.fn(() => () => {}),
}));

vi.mock('@/api/matterClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/matterClient')>();
  return {
    ...actual,
    ...mockMatterApi,
  };
});

vi.mock('@/api/sessionGoalClient',()=>({getSessionGoal:vi.fn()}));
vi.mock('@/api/projectManagement', () => ({
  listProjectManagementItems: vi.fn().mockResolvedValue({ items: [] }),
}));

vi.mock('@/api/taskCenter', () => ({
  taskCenterAvailable: () => false,
  taskList: vi.fn().mockResolvedValue([]),
}));

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    projects: [
      { id: 'ws-1', agentId: 'team-1', name: '核心研发', displayName: '核心研发', path: 'C:/work/team1' },
    ],
    config: {},
  }),
}));

vi.mock('@/hooks/useEmployees', () => ({
  useEmployees: () => [
    { id: 'emp-1', name: '研发一号', teamAgentId: 'team-1' },
  ],
}));

vi.mock('@/api/sessionClient', () => ({
  getSessionDetails: vi.fn(async (id: string) => ({
    id, agentDir: 'C:/work/team1', messages: [{ id: 'u1', turnId: 't1', role: 'user', content: '真实原话' }],
  })),
}));

vi.mock('@/hooks/useTaskCenterData', () => ({
  usePassiveWorkspaceSessions: () => ({
    sessions: [
      {
        id: 'sess-recent-1', cronTaskId:'old', source:'wechat_private', origin: {kind:'desktop', surface:'agent_card'},
        title: '整理季度发版复盘',
        agentDir: 'C:/work/team1',
        lastActiveAt: new Date().toISOString(),
      },
      {
        id:'cron', title:'自动任务', agentDir:'C:/work/team1', lastActiveAt:new Date().toISOString(), origin:{kind:'automation'},
      }, {
        id: 'sess-group-1',
        title: '群聊闲聊',
        agentDir: 'C:/work/team1',
        origin:{kind:'desktop', surface:'agent_card'},
        lastActiveAt: new Date().toISOString(),
      },
    ],
  }),
}));

function makeRecord(overrides: Partial<MatterRecord>): MatterRecord {
  return {
    id: 'm-default',
    revision: 1,
    createdAtMs: 1000,
    updatedAtMs: 2000,
    status: 'in_progress',
    title: '默认事项',
    progressSummary: '正在处理',
    teamId: 'team-1',
    workspaceId: 'ws-1',
    ownerEmployeeId: 'emp-1',
    participantEmployeeIds: [],
    initiativeId: null,
    requireHumanAcceptance: false,
    acceptedAtMs: null,
    sourceAnchor: {
      sessionId: 'sess-1',
      messageId: 'msg-1',
      turnId: 'turn-1',
      quote: '请推进这个需求',
      channelKind: 'desktop',
    },
    lockedFields: [],
    decisions: [],
    deliverables: [],
    linkedWatcherTaskIds: [],
    confidenceTier: 'confirmed',
    expiresAtMs: null,
    undoHistory: [{ revision: 1, fields: [] }],
    ...overrides,
  };
}

describe('ProjectManagementPage (Plan 1 · A+C MatterStore)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockMatterApi.matterStoreAvailable.mockReturnValue(true);
    await i18n.changeLanguage('zh-CN');
  });

  it('keeps other turns of a tracked session eligible without opening transcripts on mount', async () => {
    mockMatterApi.matterList.mockResolvedValue([makeRecord({
      sourceAnchor: { ...makeRecord({}).sourceAnchor, sessionId: 'sess-recent-1', turnId: 'old' },
    })]);
    render(<ToastProvider><ProjectManagementPage /></ToastProvider>);
    expect(await screen.findByText('整理季度发版复盘')).toBeInTheDocument();
    expect(screen.queryByText('群聊闲聊')).toBeNull();
    expect(screen.queryByText('自动任务')).toBeNull();
    expect(getSessionDetails).not.toHaveBeenCalled();
    await userEvent.click(screen.getAllByRole('button', { name: '找回近期成果' })[0]!);
    expect(await screen.findByRole('checkbox')).toBeVisible();
    expect(getSessionDetails).toHaveBeenCalledTimes(1);
  });

  it('rechecks private bindings before reading history', async () => {
    mockMatterApi.matterList.mockResolvedValue([]);
    render(<ToastProvider><ProjectManagementPage /></ToastProvider>);
    await screen.findByText('整理季度发版复盘');
    mockMatterApi.evaluateMatterSessions.mockResolvedValueOnce([]);
    await userEvent.click(screen.getAllByRole('button', { name: '找回近期成果' })[0]!);
    expect(getSessionDetails).not.toHaveBeenCalled();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('groups automatic items by owner and confirms or ignores the exact revision', async () => {
    mockMatterApi.matterList.mockResolvedValue(Array.from({length:7}, (_,i) => makeRecord({
      id:'auto'+i, title:'任务'+i, confidenceTier:'candidate', ownerEmployeeId:i===6?'emp-2':'emp-1',
      hostBlocked:i===1, pendingDelegations:1, candidateActive:true, updatedAtMs:2000-i,
    })));
    render(<ToastProvider><ProjectManagementPage /></ToastProvider>);
    const section = within((await screen.findByText('任务0')).closest('section')!);
    expect(section.getAllByText('自动')).toHaveLength(6);
    expect(section.queryByText('任务5')).toBeNull();
    await userEvent.click(section.getByText('展开剩余 1 条'));
    expect(section.getByText('任务5')).toBeVisible();
    await userEvent.click(section.getByText('收起'));
    expect(section.queryByText('任务5')).toBeNull();
    const card = within(section.getByText('任务0').closest<HTMLElement>('[data-matter-candidate]')!);
    await userEvent.click(card.getByText('确认纳入'));
    expect(mockMatterApi.matterConfirmCandidate).toHaveBeenCalledWith({id:'auto0',expectedRevision:1});
    await userEvent.click(card.getByText('忽略'));
    expect(mockMatterApi.matterArchive).toHaveBeenCalledWith({id:'auto0',expectedRevision:1});
  });

  it('separates finished candidates out of in_progress into pending_candidates with ignore-all', async () => {
    mockMatterApi.matterList.mockResolvedValue([
      makeRecord({ id: 'conf-1', title: '正式事项', confidenceTier: 'confirmed', status: 'in_progress' }),
      makeRecord({ id: 'cand-active', title: '活跃候选', confidenceTier: 'candidate', pendingDelegations: 1, candidateActive: true }),
      makeRecord({ id: 'cand-stale-1', title: '已结束候选一', confidenceTier: 'candidate', pendingDelegations: 0, hostGoalActive: false, candidateActive: false, revision: 2 }),
      makeRecord({ id: 'cand-stale-2', title: '已结束候选二', confidenceTier: 'candidate', pendingDelegations: 0, hostGoalActive: false, candidateActive: false, revision: 3 }),
    ]);
    render(<ToastProvider><ProjectManagementPage /></ToastProvider>);
    await screen.findByText('正式事项');
    const inProgress = document.querySelector<HTMLElement>('[data-matter-section="in_progress"]')!;
    expect(within(inProgress).getByText('推进中 (2)')).toBeVisible();
    expect(within(inProgress).getByText('活跃候选')).toBeVisible();
    expect(within(inProgress).queryByText('已结束候选一')).toBeNull();

    const pendingSection = document.querySelector<HTMLElement>('[data-matter-section="pending_candidates"]')!;
    expect(pendingSection).not.toBeNull();
    expect(within(pendingSection).getByText('待确认候选 (2)')).toBeVisible();
    await userEvent.click(within(pendingSection).getByRole('button', { name: '全部忽略' }));
    expect(mockMatterApi.matterArchive).toHaveBeenCalledWith({ id: 'cand-stale-1', expectedRevision: 2 });
    expect(mockMatterApi.matterArchive).toHaveBeenCalledWith({ id: 'cand-stale-2', expectedRevision: 3 });

    // Partial failure on first item must still archive subsequent candidates and report once.
    mockMatterApi.matterArchive.mockReset();
    mockMatterApi.matterArchive
      .mockRejectedValueOnce(new Error('revision conflict'))
      .mockResolvedValueOnce({} as MatterRecord);
    await userEvent.click(within(pendingSection).getByRole('button', { name: '全部忽略' }));
    expect(mockMatterApi.matterArchive).toHaveBeenCalledTimes(2);
    expect(mockMatterApi.matterArchive).toHaveBeenNthCalledWith(2, { id: 'cand-stale-2', expectedRevision: 3 });
    expect(await screen.findByText('revision conflict')).toBeVisible();
  });

  it('never repeats the title as the subtitle on in-progress and candidate cards', async () => {
    const title = '你们是一支评测小队，请评测当前的 AgenTeam';
    const anchor = (quote: string) => ({ ...makeRecord({}).sourceAnchor, quote });
    mockMatterApi.matterList.mockResolvedValue([
      makeRecord({ id: 'same-summary', title, progressSummary: ` ${title.replace(' ', '  ')}。`, sourceAnchor: anchor(title) }),
      makeRecord({ id: 'no-summary', title, progressSummary: '', sourceAnchor: anchor(title) }),
      makeRecord({ id: 'quote-fallback', title, progressSummary: title, sourceAnchor: anchor('原话补充信息') }),
      makeRecord({ id: 'real-summary', title, progressSummary: '已完成单元测试' }),
      makeRecord({ id: 'cand-same', title, confidenceTier: 'candidate', candidateActive: true, sourceAnchor: anchor(`${title}。其余内容`) }),
      makeRecord({ id: 'cand-blocked', title, confidenceTier: 'candidate', candidateActive: true, hostBlocked: true, sourceAnchor: anchor(title) }),
      makeRecord({ id: 'cand-stale', title, confidenceTier: 'candidate', candidateActive: false, sourceAnchor: anchor(title) }),
    ]);
    render(<ToastProvider><ProjectManagementPage /></ToastProvider>);
    await screen.findByText('已完成单元测试');
    await userEvent.click(screen.getByRole('button', { name: /待确认候选/ }));
    const lines = (attr: string, id: string) => Array.from(
      document.querySelector(`[${attr}="${id}"] button.min-w-0`)!.children, el => el.textContent?.trim());
    expect(lines('data-matter-card', 'same-summary')).toEqual([title]);
    expect(lines('data-matter-card', 'no-summary')).toEqual([title]);
    expect(lines('data-matter-card', 'quote-fallback')).toEqual([title, '原话补充信息']);
    expect(lines('data-matter-card', 'real-summary')).toEqual([title, '已完成单元测试']);
    expect(lines('data-matter-candidate', 'cand-same')).toEqual([title]);
    expect(lines('data-matter-candidate', 'cand-blocked')).toEqual([title, i18n.t('task:matter.blockedChat')]);
    expect(lines('data-matter-candidate', 'cand-stale')).toEqual([title]);
  });

  it('shows anchored history, reads a diff and submits an annotation and gate choice', async () => {
    const user = userEvent.setup();
    const sha256 = 'abcdef0123456789'.repeat(4);
    const file = { id: 'd', kind: 'local_file' as const, pathOrUrl: 'C:/report.md', label: 'report',
      required: true, version: 2, verifiedAtMs: 1, verifiedSizeBytes: 7, verificationStatus: 'verified' as const,
      sha256, versions: [1, 2].map(version => ({ version, sha256, bytes: 7, hasText: true })) };
    const row = makeRecord({ deliverables: [file] });
    vi.mocked(invoke).mockImplementation(async (_, args) => {
      const op = (args as {input?: {artifact?: {op?: string}}})?.input?.artifact?.op;
      return op === 'diff' ? { diff: '-two\n+six' } : row;
    });
    const noop = vi.fn();
    const drawer = (matter: MatterRecord) => <MatterDetailDrawer matter={matter} teamNameById={new Map()} employeeNameById={new Map()}
      watcherTasksById={new Map()} busy={false} onClose={noop} onJumpToSource={noop} onAddDeliverable={noop}
      onMarkDeliverableUnavailable={noop} onDeliver={noop} onAccept={noop} onArchive={noop} onUndo={noop} onNotify={noop} />;
    const { rerender } = render(drawer(row));
    expect(screen.getByText(/v2 · abcdef01/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: '比较版本' }));
    expect(await screen.findByText(/-two/)).toBeVisible();
    await user.type(screen.getByPlaceholderText('引用片段'), 'six');
    await user.type(screen.getByPlaceholderText('批注意见'), 'edit');
    await user.click(screen.getByRole('button', { name: '添加批注' }));
    await user.click(screen.getByRole('checkbox', { name: '交付前独立复核' }));
    for (const artifact of [{ op: 'comment', version: 2, sha256, excerpt: 'six', body: 'edit' }, { op: 'gate', enabled: true }]) {
      expect(invoke).toHaveBeenCalledWith('cmd_matter_update', { input: expect.objectContaining({ artifact: expect.objectContaining(artifact) }) });
    }
    rerender(drawer({ ...row, reviewGate: { enabled: true } }));
    expect(screen.getByText('待复核')).toBeVisible();
    vi.mocked(invoke).mockReset();
  });

  it('keeps the artifact labels bilingual', async () => {
    const zh = await import('@/i18n/locales/zh-CN/task.json');
    const en = await import('@/i18n/locales/en-US/task.json');
    expect(Object.keys(zh.default.matter.artifact).sort()).toEqual(Object.keys(en.default.matter.artifact).sort());
  });

  it('routes all four live blockers to chat and restores a deferred request without answering', async () => {
    const user = userEvent.setup();
    const jump = vi.fn();
    const tauri = vi.spyOn(browserMock, 'isTauriEnvironment').mockReturnValue(true);
    mockMatterApi.matterList.mockResolvedValue([]);
    const kinds = ['permission', 'ask-user-question', 'enter-plan-mode', 'exit-plan-mode'];
    vi.mocked(invoke).mockResolvedValue(kinds.map((kind,i) => ({
      kind, sessionId:'live-'+i, generation:3, turnId:'t', requestId:'q',
    })));
    try {
      render(<ToastProvider><ProjectManagementPage isActive onOpenSession={jump} /></ToastProvider>);
      for (const [i,label] of ['权限审批','回答问题','进入计划模式','审核计划'].entries()) {
        await user.click(await screen.findByRole('button',{name:new RegExp(label)}));
        expect(jump).toHaveBeenLastCalledWith('live-'+i,undefined);
      }
      expect(mockMatterApi.submitMatterDecision).not.toHaveBeenCalled();
      await user.click(screen.getAllByText('稍后提醒 · 1 小时')[0]);
      await user.click(await screen.findByText('已延后 (1)'));
      await user.click(screen.getByRole('button',{name:'恢复'}));
      expect(screen.queryByText('已延后 (1)')).toBeNull();
      expect(screen.getAllByText('稍后提醒 · 1 小时')).toHaveLength(4);
    } finally { tauri.mockRestore(); }
  });

  it('renders 4-state layout with pinned needs_me deck, automatic rows, zero hidden-automation banners, and zero Gantt', async () => {
    const user = userEvent.setup();
    const onOpenSession = vi.fn();

    mockMatterApi.matterList.mockResolvedValue([
      makeRecord({
        id: 'm-need',
        status: 'needs_me',
        title: '拍板数据库索引方案',
        decisions: [
          {
            decisionId: 'dec-1',
            kind: 'business_choice',
            prompt: '是否启用联合索引？',
            options: ['启用联合索引', '保持单列'],
            sourceSessionId: 'sess-origin-1',
            sourceGeneration: 1,
            sourceTurnId: 'turn-1',
            requestId: 'req-1',
            expiresAtMs: null,
            status: 'pending',
            claimedActionId: null,
            claimedRevision: null,
            answer: null,
            resolvedAtMs: null,
          },
          {
            decisionId: 'dec-2',
            kind: 'approval',
            prompt: '第二项审批',
            options: ['启用联合索引', '保持单列'],
            sourceSessionId: 'sess-origin-1',
            sourceGeneration: 1,
            sourceTurnId: 'turn-1',
            requestId: 'req-2',
            expiresAtMs: null,
            status: 'pending',
            claimedActionId: null,
            claimedRevision: null,
            answer: null,
            resolvedAtMs: null,
          },
        ],
      }),
      makeRecord({
        id: 'm-prog',
        status: 'in_progress',
        title: '重构同步模块',
        waitingOn: [{kind:'agent',ref:'r',reason:'reply',targetSessionId:'child'}],
        progressSummary: '已完成单元测试',
      }),
      makeRecord({
        id: 'm-cand',
        status: 'in_progress',
        confidenceTier: 'candidate',
        title: '中置信候选事项',
      }),
      makeRecord({
        id: 'm-deliv',
        status: 'delivered',
        title: '发布 v0.8.26 报告',
        acceptedAtMs: 3000,
        deliverables: [
          {
            id: 'd-1',
            kind: 'local_file',
            label: 'release-report.md',
            pathOrUrl: 'C:/work/release-report.md',
            required: true,
            version: 1,
            verificationStatus: 'unavailable',
            verifiedAtMs: 2500,
            verifiedSizeBytes: 2048,
          },
        ],
      }),
      makeRecord({
        id: 'm-arch',
        status: 'archived',
        title: '历史归档项目',
      }),
    ]);

    render(
      <ToastProvider>
        <ProjectManagementPage isActive onOpenSession={onOpenSession} />
      </ToastProvider>,
    );

    expect(await screen.findAllByText('拍板数据库索引方案')).toHaveLength(2);

    // No legacy hidden automation prompt, no toggle, no Gantt chart
    expect(screen.queryByText(/已隐藏.*后台自动化/)).toBeNull();
    expect(screen.queryByText(/显示后台自动化/)).toBeNull();
    expect(screen.queryByText(/甘特图/)).toBeNull();

    // Pinned needs_me section renders decision prompt and options
    const needsSection = document.querySelector('[data-matter-section="needs_me"]') as HTMLElement;
    expect(needsSection).not.toBeNull();
    expect(within(needsSection).getByText('是否启用联合索引？')).toBeVisible();

    expect(within(needsSection).getByText('第二项审批')).toBeVisible();
    expect(screen.getByText('等别的')).toBeVisible();
    expect(screen.getByText(/等 1 个子任务/)).toBeVisible();
    // Finished candidates are separated into pending_candidates (collapsed by default).
    const candSection = document.querySelector('[data-matter-section="pending_candidates"]') as HTMLElement;
    expect(screen.queryByText(/不计入红点/)).toBeNull();
    expect(candSection).not.toBeNull();
    await user.click(within(candSection).getByRole('button', { name: /待确认候选/ }));
    expect(within(candSection).getByText('中置信候选事项')).toBeVisible();

    // Archived is collapsed by default
    expect(screen.queryByText('历史归档项目')).toBeNull();
    await user.click(screen.getByRole('button', { name: /已归档/ }));
    expect(screen.getByText('历史归档项目')).toBeVisible();

    // Switch to Deliverables cabinet: grouped by matter, shows "已验收" badge and unavailable status without reverting
    await user.click(screen.getByRole('button', { name: /成果柜/ }));
    const cabinet = document.querySelector('[data-matter-deliverables-cabinet]') as HTMLElement;
    expect(cabinet).not.toBeNull();
    expect(within(cabinet).getByText('发布 v0.8.26 报告')).toBeVisible();
    expect(within(cabinet).getByText('已验收')).toBeVisible();
    expect(within(cabinet).getByText('暂不可用 / 证据已失效')).toBeVisible();

    // Clicking matter opens right detail drawer with source deep-link
    await user.click(within(cabinet).getByText('发布 v0.8.26 报告'));
    const drawer = document.querySelector('[data-matter-detail-drawer]') as HTMLElement;
    expect(drawer).not.toBeNull();
    await user.click(within(drawer).getByRole('button', { name: /定位原话/ }));
    expect(onOpenSession).toHaveBeenCalledWith('sess-1', 'msg-1');
  });

  it('keeps legacy items reachable on an empty store', async () => {
    mockMatterApi.matterList.mockResolvedValue([]);
    vi.mocked(listProjectManagementItems).mockResolvedValueOnce({
      items: [{ id: 'old', source: 'manual', title: '旧项', teamId: 'team-1' }],
    } as never);
    render(
      <ToastProvider>
        <ProjectManagementPage />
      </ToastProvider>,
    );
    await waitFor(() => expect(document.querySelector('[data-matter-section="legacy"]')).not.toBeNull());
    const legacy = within(document.querySelector<HTMLElement>('[data-matter-section="legacy"]')!);
    await userEvent.click(legacy.getByRole('button'));
    await userEvent.click(legacy.getAllByRole('button')[1]!);
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '创建' }));
    expect(mockMatterApi.matterCreate.mock.calls[0]?.[0].sourceAnchor).toMatchObject({
      sourceKind: 'legacy_migration',
      legacyId: 'old',
      quote: '',
      messageId: '',
    });
  });

  it('joins a verified goal without fabricating a chat quote and confirms its existing root', async () => {
    const goal = makeRecord({
      confidenceTier: 'candidate',
      hostGoalActive: true,
      hostAutoTitle: true,
      sourceAnchor: { ...makeRecord({}).sourceAnchor, goalId: 'g' },
    });
    mockMatterApi.matterList.mockResolvedValue([goal]);
    mockMatterApi.matterCreate.mockResolvedValue(goal);
    vi.mocked(getSessionGoal).mockResolvedValue({
      id: 'g',
      sessionId: 'sess-1',
      objective: '整理季度目标',
    } as never);
    const jump = vi.fn();
    render(
      <ToastProvider>
        <ProjectManagementPage onOpenSession={jump} />
      </ToastProvider>,
    );
    const section = within((await screen.findByText(/默认事项/)).closest('section')!);
    await userEvent.click(section.getByText('回到对话'));
    expect(jump).toHaveBeenCalledWith('sess-1', undefined);
    expect(mockMatterApi.matterCreate).not.toHaveBeenCalled();
    await userEvent.click(section.getByText('确认纳入'));
    expect(mockMatterApi.matterCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '整理季度目标',
        sourceAnchor: expect.objectContaining({
          sourceKind: 'goal',
          goalId: 'g',
          quote: '',
          turnId: '',
          messageId: '',
        }),
      }),
    );
    expect(mockMatterApi.matterConfirmCandidate).toHaveBeenCalledWith({ id: goal.id, expectedRevision: 1 });
  });

  it('displays only a running verified plan and removes it when execution stops', async () => {
    const steps = [{ status: 'in_progress' }, { status: 'pending' }];
    function Tab({ running }: { running: boolean }) {
      usePublishPlan('sess-recent-1', running, steps, '请帮我整理周报');
      return null;
    }
    mockMatterApi.matterList.mockResolvedValue([]);
    vi.mocked(invoke).mockImplementation(async (cmd) =>
      cmd === 'cmd_matter_plan_source' ? { turnId: 't', teamId: 'team-1' } : [],
    );
    const tab = render(<Tab running />);
    render(
      <ToastProvider>
        <ProjectManagementPage />
      </ToastProvider>,
    );
    expect(await screen.findByText('整理周报 · 1/2')).toBeVisible();
    tab.rerender(<Tab running={false} />);
    await waitFor(() => expect(screen.queryByText('整理周报 · 1/2')).toBeNull());
    expect(getSessionDetails).not.toHaveBeenCalled();
    expect(mockMatterApi.matterCreate).not.toHaveBeenCalled();
    vi.mocked(invoke).mockReset();
  });

  it('shows minimal cold-start empty state and unchecked-by-default recent recovery preview (excluding group chats)', async () => {
    const user = userEvent.setup();
    mockMatterApi.matterList.mockResolvedValue([]);
    mockMatterApi.matterCreate.mockResolvedValue(
      makeRecord({ id: 'm-new', title: '整理季度发版复盘', revision: 1 }),
    );

    render(
      <ToastProvider>
        <ProjectManagementPage isActive />
      </ToastProvider>,
    );

    await screen.findByText('暂无项目事项');
    expect(await screen.findByText('整理季度发版复盘')).toBeVisible();
    expect(getSessionDetails).not.toHaveBeenCalled();
    expect(mockMatterApi.matterCreate).not.toHaveBeenCalled();
    await user.click(screen.getAllByRole('button', { name: '找回近期成果' })[0]!);

    const dialog = await screen.findByRole('dialog', { name: /找回近期成果/ });
    // Group chat session is excluded
    expect(within(dialog).queryByText('群聊闲聊')).toBeNull();
    // Desktop session is shown and UNCHECKED by default
    const checkbox = await within(dialog).findByRole('checkbox');
    expect(checkbox).not.toBeChecked();

    await user.click(checkbox);
    await user.click(within(dialog).getByRole('button', { name: '导入所选' }));

    await waitFor(() => {
      expect(mockMatterApi.matterCreate).toHaveBeenCalledTimes(1);
      expect(mockMatterApi.matterCreate).toHaveBeenCalledWith(expect.objectContaining({
        sourceAnchor: { sessionId: 'sess-recent-1', messageId: 'u1', turnId: 't1', quote: '真实原话', channelKind: 'desktop' },
      }));
    });
  });

  it('shows confirming badge when decision stays confirming and supports Soft Undo after creation', async () => {
    const user = userEvent.setup();
    mockMatterApi.matterList.mockResolvedValue([
      makeRecord({
        id: 'm-confirm',
        status: 'needs_me',
        title: '等待回执事项',
        decisions: [
          {
            decisionId: 'dec-c',
            kind: 'business_choice',
            prompt: '确认上线窗口？',
            options: ['今晚 22:00'],
            sourceSessionId: 'sess-1',
            sourceGeneration: 1,
            sourceTurnId: 'turn-1',
            requestId: 'req-c',
            expiresAtMs: null,
            status: 'confirming',
            claimedActionId: 'act-1',
            claimedRevision: 2,
            answer: '今晚 22:00',
            resolvedAtMs: null,
          },
        ],
      }),
    ]);
    mockMatterApi.matterCreate.mockResolvedValue(
      makeRecord({ id: 'm-created', title: '临时新建事项', revision: 1 }),
    );
    mockMatterApi.matterUndo.mockResolvedValue({ removed: 'm-created' });

    render(
      <ToastProvider>
        <ProjectManagementPage isActive />
      </ToastProvider>,
    );

    await screen.findByText('等待回执事项');
    expect(document.querySelector('[data-decision-confirming-badge]')).not.toBeNull();

    // Create new matter -> Soft Undo banner appears -> clicking Undo calls matterUndo
    await user.click(screen.getByRole('button', { name: '新建事项' }));
    const dialog = await screen.findByRole('dialog', { name: '新建项目事项' });
    await user.type(within(dialog).getByPlaceholderText('简述目标与交付结果'), '临时新建事项');
    await user.click(within(dialog).getByRole('button', { name: '创建' }));

    expect(mockMatterApi.matterCreate.mock.calls[0]?.[0].sourceAnchor).toMatchObject({sourceKind:'manual',quote:'',turnId:'',messageId:''});
    const undoBanner = await waitFor(() => {
      const el = document.querySelector('[data-matter-undo-banner]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    mockMatterApi.matterList.mockResolvedValue([
      makeRecord({ id: 'm-created', title: '临时新建事项', revision: 1 }),
    ]);
    // Re-trigger click on Undo button
    await user.click(within(undoBanner).getByRole('button', { name: '撤销' }));
    expect(mockMatterApi.matterUndo).toHaveBeenCalled();
  });
});
