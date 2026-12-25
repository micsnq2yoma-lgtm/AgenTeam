import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { Project } from '@/config/types';
import type { AgentConfig } from '../../../shared/types/agent';
import { buildAgentForProject } from '../../../shared/agentWorkspaceIdentity';
import WorkspaceGeneralTab from './WorkspaceGeneralTab';

type Snapshot = {
  config: { agents: AgentConfig[] };
  projects: Project[];
};

const mocks = vi.hoisted(() => ({
  snapshot: {
    config: { agents: [] as AgentConfig[] },
    projects: [] as Project[],
  } as Snapshot,
  listeners: new Set<() => void>(),
  setProactive: vi.fn(),
  reconcile: vi.fn(),
  patchAgent: vi.fn(),
  configureEvolution: vi.fn(),
  patchProject: vi.fn(),
  refresh: vi.fn(),
  refreshStatuses: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

function publish(update: (current: typeof mocks.snapshot) => typeof mocks.snapshot) {
  mocks.snapshot = update(mocks.snapshot);
  for (const listener of mocks.listeners) listener();
}

vi.mock('@/hooks/useConfig', async () => {
  const React = await import('react');
  return {
    useConfig: () => ({
      ...React.useSyncExternalStore(
        (listener: () => void) => {
          mocks.listeners.add(listener);
          return () => { mocks.listeners.delete(listener); };
        },
        () => mocks.snapshot,
      ),
      patchProject: mocks.patchProject,
      refreshConfig: mocks.refresh,
    }),
  };
});

vi.mock('@/hooks/useAgentStatuses', () => ({
  useAgentStatuses: () => ({ statuses: {}, refresh: mocks.refreshStatuses }),
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    success: mocks.toastSuccess,
    error: mocks.toastError,
    info: vi.fn(),
    warning: vi.fn(),
  }),
}));

vi.mock('@/config/services/agentConfigService', () => ({
  getAgentById: (config: { agents?: AgentConfig[] }, agentId: string) =>
    config.agents?.find(agent => agent.id === agentId),
  setProactiveAgentEnabled: (...args: unknown[]) => mocks.setProactive(...args),
  reconcilePersistedAgentWorkspaceIdentities: (...args: unknown[]) => mocks.reconcile(...args),
  patchAgentConfig: (...args: unknown[]) => mocks.patchAgent(...args),
  configureMemoryEvolutionTasksForAgent: (...args: unknown[]) => mocks.configureEvolution(...args),
}));

vi.mock('@/utils/browserMock', () => ({ isTauriEnvironment: () => false }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));

// Keep the proactive card under test mounted with its real heartbeat/memory
// sections; unrelated cards are out of scope for this switch contract.
vi.mock('./WorkspaceBasicsSection', () => ({ default: () => null }));
vi.mock('./sections/AgentChannelsSection', () => ({ default: () => null }));
vi.mock('./sections/AgentKnowledgeSection', () => ({ default: () => <section data-testid="agent-knowledge-section" /> }));
vi.mock('./sections/AgentTasksSection', () => ({ default: () => null }));

const projectPath = '/work/fresh-team';
const agentId = 'agent-fresh';

function seedFreshWorkspace() {
  const project: Project = {
    id: 'project-fresh',
    name: 'Fresh Team',
    path: projectPath,
    providerId: null,
    permissionMode: null,
    agentId,
    isAgent: true,
  };
  const agent = buildAgentForProject(project, { agentId });
  mocks.snapshot = {
    config: { agents: [agent] },
    projects: [project],
  };
}

function masterToggle(): HTMLButtonElement {
  const heading = screen.getByRole('heading', { name: 'Heartbeat & Memory Evolution' });
  const button = heading.parentElement?.querySelector('button');
  if (!button) throw new Error('Master proactive toggle not found');
  return button;
}

function heartbeatToggle(): HTMLButtonElement {
  const heading = screen.getByRole('heading', { name: 'Heartbeat' });
  const header = heading.parentElement?.parentElement;
  const button = Array.from(header?.querySelectorAll('button') ?? [])
    .find(candidate => candidate.querySelector('span'));
  if (!button) throw new Error('Heartbeat toggle not found');
  return button;
}

function childSwitch(title: string): HTMLButtonElement {
  const heading = screen.getByRole('heading', { name: title });
  const button = heading.parentElement?.parentElement?.querySelector<HTMLButtonElement>('button[role="switch"]');
  if (!button) throw new Error(`${title} switch not found`);
  return button;
}

describe('WorkspaceGeneralTab proactive defaults', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.listeners = new Set();
    mocks.setProactive.mockResolvedValue(undefined);
    mocks.reconcile.mockResolvedValue({ agentProjections: [] });
    mocks.patchAgent.mockResolvedValue(undefined);
    mocks.configureEvolution.mockResolvedValue(undefined);
    mocks.patchProject.mockResolvedValue(undefined);
    mocks.refresh.mockResolvedValue(undefined);
    mocks.refreshStatuses.mockResolvedValue(undefined);
    await i18n.changeLanguage('en-US');
  });

  it('keeps user-level memory access in its own card even while proactive mode is off', async () => {
    seedFreshWorkspace();
    publish(current => ({
      ...current,
      config: { agents: current.config.agents.map(agent => ({ ...agent, enabled: false })) },
    }));
    await i18n.changeLanguage('zh-CN');
    render(<WorkspaceGeneralTab agentDir={projectPath} />);

    const section = screen.getByRole('heading', { name: '记忆' }).closest('section')!;
    const access = screen.getByRole('checkbox', { name: '读取用户级记忆' });
    expect(section).toContainElement(access);
    expect(screen.getByTestId('agent-knowledge-section').parentElement).not.toContainElement(access);
  });

  it('shows the master switch and all three proactive child switches on for a newly created default Agent', () => {
    seedFreshWorkspace();

    render(<WorkspaceGeneralTab agentDir={projectPath} />);

    expect(masterToggle().className).toContain('bg-[var(--accent)]');
    expect(heartbeatToggle().className).toContain('bg-[var(--accent)]');
    expect(childSwitch('Memory Update')).toHaveAttribute('aria-checked', 'true');
    expect(childSwitch('Memory Evolution')).toHaveAttribute('aria-checked', 'true');
    // Enabled heartbeat and memory update cards each expose their cadence controls.
    expect(screen.getAllByRole('button', { name: /More settings/ })).toHaveLength(2);
  });

  it('turns the master switch off through the durable toggle path and folds the child switches', async () => {
    seedFreshWorkspace();
    mocks.setProactive.mockImplementation(async (_id: string, enabled: boolean) => {
      publish(current => ({
        ...current,
        config: {
          ...current.config,
          agents: current.config.agents.map(agent => agent.id === agentId
            ? {
                ...agent,
                enabled,
                heartbeat: { ...agent.heartbeat!, enabled },
                memoryAutoUpdate: { ...agent.memoryAutoUpdate!, enabled },
                memoryEvolution: { ...agent.memoryEvolution!, enabled },
              }
            : agent),
        },
      }));
    });

    render(<WorkspaceGeneralTab agentDir={projectPath} />);
    fireEvent.click(masterToggle());

    await waitFor(() => expect(mocks.setProactive).toHaveBeenCalledWith(agentId, false));
    await waitFor(() => expect(masterToggle().className).toContain('bg-[var(--line-strong)]'));
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Heartbeat & Memory Evolution disabled');
    expect(screen.queryByRole('heading', { name: 'Heartbeat' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Memory Update' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Memory Evolution' })).not.toBeInTheDocument();
  });

  it('keeps an explicitly disabled Agent folded while the master switch is off', () => {
    const project: Project = {
      id: 'project-disabled',
      name: 'Disabled Team',
      path: projectPath,
      providerId: null,
      permissionMode: null,
      agentId,
    };
    const agent = buildAgentForProject(project, { agentId, agentDefaults: { enabled: false } });
    mocks.snapshot = {
      config: { agents: [agent] },
      projects: [project],
    };

    render(<WorkspaceGeneralTab agentDir={projectPath} />);

    expect(masterToggle().className).toContain('bg-[var(--line-strong)]');
    expect(screen.queryByRole('heading', { name: 'Heartbeat' })).not.toBeInTheDocument();
    expect(screen.queryAllByRole('switch')).toHaveLength(0);
  });
});
