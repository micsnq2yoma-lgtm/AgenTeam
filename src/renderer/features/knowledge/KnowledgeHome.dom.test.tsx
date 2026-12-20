import { StrictMode } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { ToastProvider } from '@/components/Toast';
import type { Project } from '@/config/types';
import type { AgentConfig } from '../../../shared/types/agent';

import KnowledgeHome from './KnowledgeHome';
import type { KnowledgeBaseRecord, KnowledgeStreamItem } from './types';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  projects: [] as Project[],
  agents: [] as AgentConfig[],
  defaultWorkspacePath: undefined as string | undefined,
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: {
      agents: mocks.agents,
      defaultWorkspacePath: mocks.defaultWorkspacePath,
    },
    projects: mocks.projects,
  }),
}));

const base = (over: Partial<KnowledgeBaseRecord> = {}): KnowledgeBaseRecord => ({
  id: 'kb_one', name: '产品资料', description: '发布说明与设计文档', curationMode: 'manual',
  curationIntervalMinutes: 4320, agentWriteAccess: 'curator-only', wikiEnabled: true,
  pendingCategories: [], ...over,
});
const tl = (key: string, vars?: Record<string, unknown>) => String(i18n.t(`launcher:${key}`, vars));

const item = (over: Partial<KnowledgeStreamItem> = {}): KnowledgeStreamItem => ({
  homeKbId: 'kb_pool', sourceId: 'src_rec1', feed: 'record', title: '周会纪要',
  occurredAtMs: Date.now(), admission: 'admitted', inKbs: [],
  owner: { kind: 'record', id: 'rec-1', revision: 1 }, ...over,
});

interface BackendState {
  bases: KnowledgeBaseRecord[];
  items?: KnowledgeStreamItem[];
  failList?: boolean;
}

function backend(state: BackendState) {
  mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    switch (command) {
      case 'cmd_kb_list':
        if (state.failList) throw new Error('store unavailable');
        return state.bases;
      case 'cmd_kb_stream': {
        const query = (args?.query ?? {}) as { feed?: string };
        const items = state.items ?? [];
        return { items: query.feed ? items.filter((entry) => entry.feed === query.feed) : items };
      }
      case 'cmd_kb_create': {
        const settings = args?.settings as { name: string; description?: string; curatorAgentId?: string };
        const created = base({
          id: 'kb_new',
          name: settings.name,
          description: settings.description ?? '',
          ...(settings.curatorAgentId ? { curatorAgentId: settings.curatorAgentId, curationMode: 'auto' } : {}),
        });
        state.bases = [...state.bases, created];
        return created;
      }
      case 'cmd_kb_pin_source': {
        state.items = (state.items ?? []).map((entry) =>
          entry.sourceId === args?.sourceId ? { ...entry, inKbs: [...entry.inKbs, args?.kbId as string] } : entry);
        return base();
      }
      case 'cmd_kb_dismiss_library_source':
        state.items = (state.items ?? []).filter((entry) => entry.sourceId !== args?.sourceId);
        return undefined;
      default: throw new Error(`unexpected ${command}`);
    }
  });
}

const renderHome = () => render(<ToastProvider><KnowledgeHome /></ToastProvider>);

describe('KnowledgeHome', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.projects = [];
    mocks.agents = [];
    mocks.defaultWorkspacePath = undefined;
    await i18n.changeLanguage('zh-CN');
  });

  it('shows the empty state with a create entry when there is no library', async () => {
    backend({ bases: [] });
    renderHome();
    expect(await screen.findByTestId('knowledge-empty')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: tl('knowledge.create') })).toBeInTheDocument();
  });

  it('offers a retry when the knowledge bases cannot be read', async () => {
    const state: BackendState = { bases: [base()], failList: true };
    backend(state);
    renderHome();
    const retry = await screen.findByRole('button', { name: tl('knowledge.retry') });
    state.failList = false;
    fireEvent.click(retry);
    expect(await screen.findByTestId('knowledge-row')).toBeInTheDocument();
  });

  it('shows every item newest first, grouped by day, and filters by source', async () => {
    const yesterday = Date.now() - 24 * 60 * 60 * 1000;
    backend({
      bases: [base()],
      items: [
        item({ inKbs: ['kb_one'] }),
        item({ sourceId: 'src_doc', homeKbId: 'kb_one', feed: 'imported', title: '设计文档', owner: undefined, occurredAtMs: yesterday, inKbs: ['kb_one'] }),
      ],
    });
    renderHome();
    const rows = await screen.findAllByTestId('knowledge-stream-item');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText('周会纪要')).toBeInTheDocument();
    expect(within(rows[0]).getByText('产品资料')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: tl('knowledge.stream.today') })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: tl('knowledge.stream.yesterday') })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: tl('knowledge.stream.feed.record') }));
    await waitFor(() => expect(screen.getAllByTestId('knowledge-stream-item')).toHaveLength(1));
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_kb_stream', { query: { feed: 'record', limit: 30 } });
  });

  it('opens a record item in its Record tab and an imported item in its knowledge base', async () => {
    backend({
      bases: [base()],
      items: [
        item(),
        item({ sourceId: 'src_doc', homeKbId: 'kb_one', feed: 'imported', title: '设计文档', owner: undefined, inKbs: ['kb_one'] }),
      ],
    });
    const opened = vi.fn();
    window.addEventListener('open-record', opened);
    renderHome();
    fireEvent.click(await screen.findByText('周会纪要'));
    expect((opened.mock.calls[0][0] as CustomEvent).detail).toEqual({ recordId: 'rec-1' });
    window.removeEventListener('open-record', opened);

    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_kb_list') return [base()];
      throw new Error(`detail ${command}`);
    });
    fireEvent.click(screen.getByText('设计文档'));
    expect(await screen.findByRole('button', { name: tl('knowledge.detail.back') })).toBeInTheDocument();
  });

  it('adds a pool item to a knowledge base and removes it from the library only after confirmation', async () => {
    backend({ bases: [base()], items: [item()] });
    renderHome();
    await screen.findByText('周会纪要');
    fireEvent.click(screen.getByRole('button', { name: tl('knowledge.stream.more') }));
    fireEvent.click(await screen.findByText(tl('knowledge.stream.addTo', { name: '产品资料' })));
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_kb_pin_source', { kbId: 'kb_one', sourceId: 'src_rec1' }));
    const row = await screen.findByTestId('knowledge-stream-item');
    await waitFor(() => expect(within(row).getByText('产品资料')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: tl('knowledge.stream.more') }));
    fireEvent.click(await screen.findByText(tl('knowledge.stream.dismiss')));
    expect(mocks.invoke).not.toHaveBeenCalledWith('cmd_kb_dismiss_library_source', expect.anything());
    fireEvent.click(await screen.findByRole('button', { name: tl('knowledge.stream.dismiss') }));
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_kb_dismiss_library_source', { sourceId: 'src_rec1' }));
    expect(await screen.findByTestId('knowledge-empty')).toBeInTheDocument();
  });

  it('creates a library through cmd_kb_create with default curator ("小 T") when available and refetches the list', async () => {
    mocks.agents = [{ id: 'agent-atmer', name: '小 T', enabled: true } as AgentConfig];
    mocks.projects = [
      {
        id: 'proj-atmer',
        name: '默认项目',
        path: '/home/me/.agenteam/projects/atmer',
        agentId: 'agent-atmer',
        providerId: null,
        permissionMode: null,
        workspaceType: 'system-preset',
        systemPresetId: 'atmer',
      },
    ];
    backend({ bases: [] });
    renderHome();
    await screen.findByTestId('knowledge-empty');
    fireEvent.click(screen.getByRole('button', { name: tl('knowledge.create') }));
    const confirm = screen.getByRole('button', { name: tl('knowledge.createConfirm') });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText(tl('knowledge.nameLabel')), { target: { value: '  研究笔记 ' } });
    fireEvent.change(screen.getByLabelText(tl('knowledge.descriptionLabel')), { target: { value: '论文摘录' } });
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith('cmd_kb_create', {
        settings: {
          name: '研究笔记',
          description: '论文摘录',
          locale: 'zh-CN',
          curatorAgentId: 'agent-atmer',
        },
      }),
    );
    expect(await screen.findByText('研究笔记')).toBeInTheDocument();
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'cmd_kb_list').length).toBeGreaterThanOrEqual(2);
  });

  it('gracefully creates an unbound library when no default curator exists or default binding returns KB_INVALID_INPUT', async () => {
    mocks.agents = [{ id: 'agent-stale', name: '小 T', enabled: true } as AgentConfig];
    mocks.projects = [
      {
        id: 'proj-atmer',
        name: '默认项目',
        path: '/home/me/.agenteam/projects/atmer',
        agentId: 'agent-stale',
        providerId: null,
        permissionMode: null,
        workspaceType: 'system-preset',
        systemPresetId: 'atmer',
      },
    ];
    const state = { bases: [] as KnowledgeBaseRecord[] };
    let createCalls = 0;
    mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'cmd_kb_list') return state.bases;
      if (command === 'cmd_kb_stream') return { items: [] };
      if (command === 'cmd_kb_create') {
        createCalls += 1;
        const settings = args?.settings as { name: string; curatorAgentId?: string };
        if (settings.curatorAgentId) {
          throw { code: 'KB_INVALID_INPUT', message: 'stale curator' };
        }
        const created = base({ id: 'kb_fallback', name: settings.name, curationMode: 'manual' });
        state.bases = [...state.bases, created];
        return created;
      }
      throw new Error(`unexpected ${command}`);
    });

    renderHome();
    await screen.findByTestId('knowledge-empty');
    fireEvent.click(screen.getByRole('button', { name: tl('knowledge.create') }));
    fireEvent.change(screen.getByLabelText(tl('knowledge.nameLabel')), { target: { value: '兜底知识库' } });
    fireEvent.click(screen.getByRole('button', { name: tl('knowledge.createConfirm') }));
    expect(await screen.findByText('兜底知识库')).toBeInTheDocument();
    expect(createCalls).toBe(2);
  });

  it('loads cleanly under React StrictMode and discards stale overlapping reloads', async () => {
    let resolveFirst!: (value: KnowledgeBaseRecord[]) => void;
    let call = 0;
    mocks.invoke.mockImplementation((command: string) => {
      if (command === 'cmd_kb_list') {
        call += 1;
        if (call === 1) {
          return new Promise<KnowledgeBaseRecord[]>((resolve) => { resolveFirst = resolve; });
        }
        return Promise.resolve([base({ id: 'kb_fresh', name: '最新库' })]);
      }
      if (command === 'cmd_kb_stream') return Promise.resolve({ items: [] });
      throw new Error(`unexpected ${command}`);
    });
    render(<StrictMode><ToastProvider><KnowledgeHome /></ToastProvider></StrictMode>);
    expect(await screen.findByText('最新库')).toBeInTheDocument();
    resolveFirst([base({ id: 'kb_stale', name: '过期库' })]);
    await waitFor(() => {
      expect(screen.getByText('最新库')).toBeInTheDocument();
      expect(screen.queryByText('过期库')).not.toBeInTheDocument();
    });
  });
});
