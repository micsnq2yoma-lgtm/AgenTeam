import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppConfig, Project, Provider } from '@/config/types';
import { ProjectAlreadyExistsError, ProjectDisplayNameConflictError } from '@/config/services/projectService';
import { i18n } from '@/i18n';
import { ANTIGRAVITY_FULL_ACCESS } from '../../../shared/types/runtime';

const mocks = vi.hoisted(() => ({
  config: { agents: [], defaultProviderId: 'anthropic' } as unknown as AppConfig,
  projects: [] as Project[],
  providers: [] as Provider[],
  apiKeys: {} as Record<string, string>,
  providerVerifyStatus: {} as Record<string, { status: 'valid' | 'invalid'; verifiedAt: string }>,
  addProject: vi.fn(),
  refreshConfig: vi.fn(),
  openDialog: vi.fn(),
  saveDialog: vi.fn(),
  invoke: vi.fn(),
  checkPaths: vi.fn(),
  openPathExternal: vi.fn(),
  toastError: vi.fn(),
  track: vi.fn(),
  existingPaths: new Set<string>(),
  createEmployee: vi.fn(),
  createSession: vi.fn(),
  updateSession: vi.fn(),
  refreshSessions: vi.fn(),
  atomicModifyConfig: vi.fn(),
  apiFetch: vi.fn(),
}));

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: mocks.config,
    projects: mocks.projects,
    providers: mocks.providers,
    apiKeys: mocks.apiKeys,
    providerVerifyStatus: mocks.providerVerifyStatus,
    addProject: mocks.addProject,
    refreshConfig: mocks.refreshConfig,
  }),
}));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: mocks.openDialog, save: mocks.saveDialog }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/path', () => ({
  join: async (...parts: string[]) => parts.join('/'),
  basename: async (path: string) => path.split('/').filter(Boolean).pop() ?? '',
  dirname: async (path: string) => path.split('/').slice(0, -1).join('/'),
  homeDir: async () => '/Users/me',
}));
vi.mock('@tauri-apps/plugin-fs', () => ({ exists: async (path: string) => mocks.existingPaths.has(path) }));
vi.mock('@/hooks/useWorkspaceFileService', () => ({
  useWorkspaceFileService: () => ({ checkPaths: mocks.checkPaths, openPathExternal: mocks.openPathExternal }),
}));
vi.mock('@/components/Toast', () => ({
  useToast: () => ({ error: mocks.toastError, success: vi.fn(), info: vi.fn(), warning: vi.fn() }),
}));
vi.mock('@/analytics', () => ({ track: mocks.track }));
vi.mock('@/utils/browserMock', () => ({ isBrowserDevMode: () => false, isTauriEnvironment: () => true, pickFolderForDialog: vi.fn() }));
vi.mock('@/config/services/employeeService', () => ({
  createEmployee: (...args: unknown[]) => mocks.createEmployee(...args),
}));
vi.mock('@/api/sessionClient', () => ({
  createSession: (...args: unknown[]) => mocks.createSession(...args),
  updateSession: (...args: unknown[]) => mocks.updateSession(...args),
}));
vi.mock('@/hooks/taskCenterStore', () => ({
  actions: {
    refreshSessions: () => mocks.refreshSessions(),
  },
}));
vi.mock('@/config/services/appConfigService', () => ({
  atomicModifyConfig: (modifier: (cfg: AppConfig) => AppConfig) => mocks.atomicModifyConfig(modifier),
}));
vi.mock('@/config/services/agentConfigService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config/services/agentConfigService')>();
  return {
    ...actual,
    reconcilePersistedAgentWorkspaceIdentities: vi.fn().mockResolvedValue({ projects: [], agentProjections: [] }),
  };
});
vi.mock('@/api/apiFetch', () => ({
  apiFetch: (...args: unknown[]) => mocks.apiFetch(...args),
}));
vi.mock('@/components/WorkspaceConfigPanel', () => ({
  default: ({ agentDir, initialTab }: { agentDir: string; initialTab?: string }) => (
    <div data-mock-workspace-config-panel data-agent-dir={agentDir} data-initial-tab={initialTab} />
  ),
}));

import NewAgentPanel from './NewAgentPanel';

const tl = (key: string, options?: Record<string, unknown>) => String(i18n.t(`launcher:${key}`, options));

function project(overrides: Partial<Project> & Pick<Project, 'id' | 'path'>): Project {
  return { name: 'p', lastOpened: '', providerId: null, permissionMode: null, ...overrides };
}

function renderPanel() {
  const onClose = vi.fn();
  const onCreated = vi.fn();
  render(<NewAgentPanel onClose={onClose} onCreated={onCreated} />);
  return { onClose, onCreated };
}

function createButton() {
  return screen.getByRole('button', { name: tl('newAgentPanel.team.createButton') });
}

beforeEach(() => {
  mocks.config = { agents: [], defaultProviderId: 'anthropic' } as unknown as AppConfig;
  mocks.projects = [];
  mocks.providers = [
    {
      id: 'anthropic',
      name: 'Anthropic',
      vendor: 'Anthropic',
      cloudProvider: 'Anthropic',
      type: 'api',
      primaryModel: 'claude-sonnet-4-5',
      models: [
        { model: 'claude-sonnet-4-5', modelName: 'Claude Sonnet 4.5', modelSeries: 'claude' },
        { model: 'claude-opus-4-6', modelName: 'Claude Opus 4.6', modelSeries: 'claude' },
      ],
    },
    {
      id: 'google',
      name: 'Google',
      vendor: 'Google',
      cloudProvider: 'Google',
      type: 'api',
      primaryModel: 'gemini-3-pro',
      models: [
        { model: 'gemini-3-pro', modelName: 'Gemini 3 Pro', modelSeries: 'gemini' },
      ],
    },
  ] as Provider[];
  mocks.apiKeys = { anthropic: 'sk-ant', google: 'sk-goog' };
  mocks.providerVerifyStatus = {};
  mocks.existingPaths = new Set();
  mocks.addProject.mockReset().mockImplementation(async (path: string) => project({ id: 'new', agentId: 'agent-new', path }));
  mocks.refreshConfig.mockReset().mockResolvedValue(undefined);
  mocks.openDialog.mockReset();
  mocks.saveDialog.mockReset();
  mocks.invoke.mockReset().mockResolvedValue(undefined);
  mocks.checkPaths.mockReset().mockResolvedValue({ results: {} });
  mocks.openPathExternal.mockReset();
  mocks.toastError.mockReset();
  mocks.track.mockReset();
  let sessionSeq = 0;
  mocks.createSession.mockReset().mockImplementation(async (agentDir: string, runtime?: string, opts?: Record<string, unknown>) => {
    sessionSeq += 1;
    return {
      id: `sess-${sessionSeq}`,
      agentDir,
      title: 'New Chat',
      createdAt: '2026-12-06T00:00:00Z',
      lastActiveAt: '2026-12-06T00:00:00Z',
      ...(runtime ? { runtime } : {}),
      ...(opts?.providerId ? { providerId: opts.providerId } : {}),
      ...(opts?.model ? { model: opts.model } : {}),
      ...(opts?.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
      ...(opts?.permissionMode ? { permissionMode: opts.permissionMode } : {}),
    };
  });
  mocks.updateSession.mockReset().mockImplementation(async (sessionId: string, patch: Record<string, unknown>) => ({
    id: sessionId,
    agentDir: '/Users/me/.agenteam/projects/项目执行团队',
    title: String(patch.title ?? 'New Chat'),
    titleSource: patch.titleSource,
    ...(patch.pinned ? { pinnedAt: '2026-12-06T00:00:00Z' } : {}),
    createdAt: '2026-12-06T00:00:00Z',
    lastActiveAt: '2026-12-06T00:00:00Z',
  }));
  mocks.refreshSessions.mockReset();
  let empSeq = 0;
  mocks.createEmployee.mockReset().mockImplementation(async (input: Record<string, unknown>) => {
    empSeq += 1;
    return {
      id: `emp-${empSeq}`,
      teamAgentId: input.teamAgentId,
      name: input.name,
      roleTitle: input.roleTitle,
      defaultTarget: input.defaultTarget,
      permissionMode: input.permissionMode,
      activeSessionId: String(input.activeSessionId ?? `sess-${empSeq}`),
      archivedSessionIds: [],
      createdAt: '2026-12-06T00:00:00Z',
      updatedAt: '2026-12-06T00:00:00Z',
    };
  });
  mocks.atomicModifyConfig.mockReset().mockImplementation(async (modifier: (cfg: AppConfig) => AppConfig) => {
    mocks.config = modifier(mocks.config);
    return mocks.config;
  });
  mocks.apiFetch.mockReset().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ models: [] }),
    text: async () => '{"models":[]}',
  });
});

describe('NewAgentPanel list', () => {
  it('removes My templates / Add template and shows Blank Team + 2 side-by-side pixel AgenTeam Templates with unified Next footer', async () => {
    renderPanel();

    const list = document.querySelector('[data-new-agent-panel-list]') as HTMLElement;
    expect(list).toBeInTheDocument();
    const radios = within(list).getAllByRole('radio');
    expect(radios).toHaveLength(3);
    expect(radios[0]).toHaveTextContent(tl('newAgentPanel.team.blankTeamTitle'));
    expect(radios[1]).toHaveTextContent(tl('newAgentPanel.agenteamTemplates.projectExecution.name'));
    expect(radios[1]).toHaveTextContent(tl('newAgentPanel.agenteamTemplates.projectExecution.leadTag'));
    expect(radios[1]).toHaveTextContent(tl('newAgentPanel.agenteamTemplates.projectExecution.memberTag'));
    expect(radios[1]).not.toHaveTextContent(tl('newAgentPanel.agenteamTemplates.imBindLeadTag'));
    expect(radios[2]).toHaveTextContent(tl('newAgentPanel.agenteamTemplates.advisoryTeam.name'));
    expect(radios[2]).toHaveTextContent(tl('newAgentPanel.agenteamTemplates.advisoryTeam.leadTag'));
    expect(radios[2]).toHaveTextContent(tl('newAgentPanel.agenteamTemplates.advisoryTeam.memberTag'));

    // Default selection is Project Execution Team; pixel canvases render for both templates.
    expect(radios[1]).toHaveAttribute('aria-checked', 'true');
    expect(document.querySelector('[data-template-pixel-scene="project-execution"]')).toBeInTheDocument();
    expect(document.querySelector('[data-template-pixel-scene="advisory-team"]')).toBeInTheDocument();
    expect(document.querySelector('[data-new-agent-selected-summary]')).toHaveTextContent(
      tl('newAgentPanel.agenteamTemplates.projectExecution.name'),
    );

    // Selecting Blank Team updates radio state & footer summary without immediately navigating.
    fireEvent.click(radios[0]);
    expect(radios[0]).toHaveAttribute('aria-checked', 'true');
    expect(radios[1]).toHaveAttribute('aria-checked', 'false');
    expect(document.querySelector('[data-new-agent-selected-summary]')).toHaveTextContent(
      tl('newAgentPanel.team.blankTeamTitle'),
    );
    expect(document.querySelector('[data-new-agent-next]')).toBeInTheDocument();

    const sectionTitle = within(list).getByText(tl('newAgentPanel.agenteamTemplates.sectionTitle'));
    expect(sectionTitle).toBeInTheDocument();
    expect(sectionTitle).toHaveClass('text-sm', 'font-semibold', 'text-[var(--ink)]');
    expect(within(list).queryByText(/2\s*套内置|2\s*built-in/i)).not.toBeInTheDocument();
    expect(within(list).queryByText(tl('newAgentPanel.myTemplates'))).not.toBeInTheDocument();
    expect(within(list).queryByText(tl('newAgentPanel.addTemplate'))).not.toBeInTheDocument();
    expect(within(list).queryByText(tl('newAgentPanel.atmer.title'))).not.toBeInTheDocument();
  });

  it('is as tall as its content (only the window caps it), so the new-project page needs no scrolling', async () => {
    renderPanel();
    const dialog = await screen.findByRole('dialog');
    // A fixed 600px cap made the assistant-mode page scroll; the viewport is the only limit now.
    expect(dialog.className).toContain('max-h-[calc(100vh-48px)]');
    expect(dialog.className).not.toMatch(/max-h-\[min\(\d+px/);
  });

  it('closes on Escape from the list', () => {
    const { onClose } = renderPanel();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });
});

async function openTeam(name?: string) {
  const handlers = renderPanel();
  fireEvent.click(document.querySelector('[data-new-agent-blank-team]')!);
  fireEvent.click(document.querySelector('[data-new-agent-next]')!);
  const nameInput = await screen.findByRole('textbox', { name: tl('newAgentPanel.team.nameLabel') });
  if (name !== undefined) fireEvent.change(nameInput, { target: { value: name } });
  return { ...handlers, nameInput };
}

function locationRadio(key: 'locationDefault' | 'locationNew' | 'locationExisting') {
  return screen.getByRole('radio', { name: tl(`newAgentPanel.team.${key}`) });
}

function pathText() {
  return document.querySelector('[data-new-agent-panel-path]')?.textContent ?? '';
}

describe('NewAgentPanel new team', () => {
  it('opens on the default location without an assistant-mode binary switch', async () => {
    const { nameInput } = await openTeam();

    expect(nameInput).toHaveValue('');
    expect(createButton()).toBeDisabled();
    expect(locationRadio('locationDefault')).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(document.querySelector('[data-new-agent-panel-capabilities]')).toBeNull();
    expect(screen.queryByRole('button', { name: tl('newAgentPanel.changePath') })).not.toBeInTheDocument();
  });

  it('creates an assistant team at the default location with assistant defaults', async () => {
    const { onCreated, onClose } = await openTeam('alpha');
    await waitFor(() => expect(pathText()).toContain('.agenteam/projects/alpha'));

    fireEvent.click(createButton());

    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_prepare_team_folder', {
      destPath: '/Users/me/.agenteam/projects/alpha',
      adoptExisting: false,
      assistantTemplateId: 'atmer',
    });
    const [path, options] = mocks.addProject.mock.calls[0];
    expect(path).toBe('/Users/me/.agenteam/projects/alpha');
    expect(options).toMatchObject({
      displayName: 'alpha',
      templateId: 'atmer',
      templateSource: 'builtin',
      onExisting: 'reject',
    });
    expect(options.agentDefaults?.heartbeat?.enabled).toBe(true);
    // Blank/custom teams start fully autonomous instead of inheriting a
    // possibly narrower global default.
    expect(options.agentDefaults?.permissionMode).toBe('fullAgency');
    expect(mocks.track).toHaveBeenCalledWith('workspace_create', { source: 'team', location: 'default', assistant: true });
    expect(onClose).toHaveBeenCalled();
  });

  it('previews the suffixed folder when the default name is taken', async () => {
    mocks.existingPaths = new Set(['/Users/me/.agenteam/projects/alpha']);
    await openTeam('alpha');
    await waitFor(() => expect(pathText()).toContain('alpha-2'));
  });

  it('creates a team with team soul defaults in the new folder typed into the save dialog', async () => {
    mocks.saveDialog.mockResolvedValue('/work/sadfsad');
    await openTeam('beta');

    fireEvent.click(locationRadio('locationNew'));
    await waitFor(() => expect(locationRadio('locationNew')).toHaveAttribute('aria-checked', 'true'));
    expect(mocks.saveDialog).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: '/Users/me/.agenteam/projects/beta' }));
    expect(mocks.openDialog).not.toHaveBeenCalled();
    await waitFor(() => expect(pathText()).toContain('sadfsad'));
    fireEvent.click(createButton());

    await waitFor(() => expect(mocks.addProject).toHaveBeenCalled());
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_prepare_team_folder', {
      destPath: '/work/sadfsad',
      adoptExisting: false,
      assistantTemplateId: 'atmer',
    });
    expect(mocks.addProject).toHaveBeenCalledWith('/work/sadfsad', expect.objectContaining({
      displayName: 'beta',
      icon: undefined,
      templateId: 'atmer',
      templateSource: 'builtin',
      onExisting: 'reject',
    }));
  });

  it('keeps the previous location when the new-folder dialog is cancelled', async () => {
    mocks.saveDialog.mockResolvedValue(null);
    await openTeam('beta');
    fireEvent.click(locationRadio('locationNew'));
    await waitFor(() => expect(mocks.saveDialog).toHaveBeenCalled());
    expect(locationRadio('locationDefault')).toHaveAttribute('aria-checked', 'true');
  });

  it('refuses a new folder that already exists', async () => {
    mocks.existingPaths.add('/work/taken');
    mocks.saveDialog.mockResolvedValue('/work/taken');
    await openTeam('beta');
    fireEvent.click(locationRadio('locationNew'));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(tl('newAgentPanel.errors.folderExists')));
    expect(locationRadio('locationDefault')).toHaveAttribute('aria-checked', 'true');
  });

  it('shows no long assistant-mode introduction', async () => {
    await openTeam('beta');
    expect(screen.queryByText(/5 分钟|five minutes/u)).not.toBeInTheDocument();
  });

  it('adopts an existing folder, detects instruction files, and initializes team soul without overwriting', async () => {
    mocks.openDialog.mockResolvedValue('/work/my-app');
    mocks.checkPaths.mockResolvedValue({ results: { 'AGENTS.md': { exists: true, type: 'file' } } });
    const { nameInput, onCreated } = await openTeam();

    fireEvent.click(locationRadio('locationExisting'));
    await waitFor(() => expect(nameInput).toHaveValue('my-app'));
    expect(await screen.findByText(tl('newAgentPanel.local.capInstructionsFoundTitle', { file: 'AGENTS.md' }))).toBeInTheDocument();
    fireEvent.click(createButton());

    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_prepare_team_folder', {
      destPath: '/work/my-app',
      adoptExisting: true,
      assistantTemplateId: 'atmer',
    });
    expect(mocks.addProject).toHaveBeenCalledWith('/work/my-app', expect.objectContaining({
      displayName: 'my-app',
      icon: undefined,
      templateId: 'atmer',
      onExisting: 'reject',
    }));
  });

  it('adds assistant files to an existing folder without overwriting', async () => {
    mocks.openDialog.mockResolvedValue('/work/my-app');
    await openTeam('助理');

    fireEvent.click(locationRadio('locationExisting'));
    await waitFor(() => expect(pathText()).toContain('/work/my-app'));
    fireEvent.click(createButton());

    await waitFor(() => expect(mocks.addProject).toHaveBeenCalled());
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_prepare_team_folder', {
      destPath: '/work/my-app',
      adoptExisting: true,
      assistantTemplateId: 'atmer',
    });
    expect(mocks.addProject.mock.calls[0][1]).toMatchObject({ displayName: '助理', templateId: 'atmer' });
  });

  it('rejects an already registered folder and keeps the current location', async () => {
    mocks.projects = [project({ id: 'a', path: '/work/app' })];
    mocks.openDialog.mockResolvedValue('/work/app');
    await openTeam('alpha');

    fireEvent.click(locationRadio('locationExisting'));

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(tl('newAgentPanel.errors.exists')));
    expect(locationRadio('locationDefault')).toHaveAttribute('aria-checked', 'true');
  });

  it('reports archived folders distinctly', async () => {
    mocks.projects = [project({ id: 'a', path: '/work/old', archivedAt: '2026-01-01T00:00:00.000Z' })];
    mocks.openDialog.mockResolvedValue('/work/old');
    await openTeam('alpha');

    fireEvent.click(locationRadio('locationExisting'));

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(tl('newAgentPanel.errors.archived')));
  });

  it('keeps the detail page when the folder was registered meanwhile', async () => {
    const { onCreated } = await openTeam('alpha');
    mocks.addProject.mockRejectedValue(new ProjectAlreadyExistsError(project({ id: 'a', path: '/work/alpha' })));
    fireEvent.click(createButton());

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(tl('newAgentPanel.errors.exists')));
    expect(onCreated).not.toHaveBeenCalled();
    expect(createButton()).toBeInTheDocument();
    expect(mocks.invoke).not.toHaveBeenCalledWith('cmd_remove_bot_workspace', expect.anything());
  });

  it('never cleans up an existing folder when preparing the team folder fails', async () => {
    await openTeam('alpha');
    await waitFor(() => expect(pathText()).toContain('.agenteam/projects/alpha'));
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_prepare_team_folder') throw new Error('destination already exists');
    });

    fireEvent.click(createButton());

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('destination already exists'));
    expect(mocks.addProject).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalledWith('cmd_remove_bot_workspace', expect.anything());
  });

  it('removes the freshly created folder when registration is rejected', async () => {
    await openTeam('alpha');
    await waitFor(() => expect(pathText()).toContain('.agenteam/projects/alpha'));
    mocks.addProject.mockRejectedValue(new ProjectDisplayNameConflictError(
      project({ id: 'a', path: '/work/app', displayName: 'alpha' }),
      'alpha',
    ));

    fireEvent.click(createButton());

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(tl('newAgentPanel.errors.duplicateName')));
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_remove_bot_workspace', {
      workspacePath: '/Users/me/.agenteam/projects/alpha',
      teamAgentId: null,
    });
  });

  it('disables creation for an empty name and goes back on Escape', async () => {
    const { nameInput } = await openTeam('   ');
    expect(createButton()).toBeDisabled();

    fireEvent.keyDown(nameInput, { key: 'Escape' });
    expect(await screen.findByText(tl('newAgentPanel.agenteamTemplates.sectionTitle'))).toBeInTheDocument();
  });

  it('uses the shared avatar picker, keeps it open across style and character, and passes the chosen avatar', async () => {
    await openTeam('alpha');
    fireEvent.click(screen.getByRole('button', { name: tl('newAgentPanel.changeIcon') }));
    await waitFor(() => expect(document.querySelector('[data-avatar-style="cyber"]')).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(document.querySelector('[data-avatar-style="cyber"]')!);
    });
    await act(async () => {
      fireEvent.click(document.querySelector('[data-avatar-character="rose"]')!);
    });
    expect(document.querySelector('[data-avatar-character="rose"]')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(createButton());

    await waitFor(() => expect(mocks.addProject).toHaveBeenCalled());
    expect(mocks.addProject.mock.calls[0][1]).toMatchObject({ icon: 'cyber-rose' });
  });
});

describe('NewAgentPanel keyboard and busy states', () => {
  it('goes back then closes on Escape even when focus fell to <body>', async () => {
    const { onClose } = await openTeam('alpha');
    (document.activeElement as HTMLElement | null)?.blur();

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(await screen.findByText(tl('newAgentPanel.agenteamTemplates.sectionTitle'))).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('closes only the icon popover on the first Escape', async () => {
    await openTeam('alpha');
    fireEvent.click(screen.getByRole('button', { name: tl('newAgentPanel.changeIcon') }));
    await waitFor(() => expect(document.querySelector('[data-avatar-style]')).toBeInTheDocument());

    fireEvent.keyDown(document.body, { key: 'Escape' });

    await waitFor(() => expect(document.querySelector('[data-avatar-style]')).not.toBeInTheDocument());
    expect(createButton()).toBeInTheDocument();
  });

  it('cannot be closed or resubmitted while creating', async () => {
    const { onClose } = await openTeam('alpha');
    mocks.addProject.mockReturnValue(new Promise(() => undefined));
    fireEvent.click(createButton());
    await waitFor(() => expect(mocks.addProject).toHaveBeenCalledTimes(1));

    expect(createButton()).toBeDisabled();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: tl('newAgentPanel.close') }));
    fireEvent.click(createButton());
    expect(onClose).not.toHaveBeenCalled();
    expect(mocks.addProject).toHaveBeenCalledTimes(1);
  });

  it('provisions a template team once when create fires twice in the same tick', async () => {
    renderPanel();
    fireEvent.click(document.querySelector('[data-agenteam-template-card="project-execution"]')!);
    fireEvent.click(document.querySelector('[data-new-agent-next]')!);
    await screen.findByRole('textbox', { name: tl('newAgentPanel.team.nameLabel') });
    mocks.addProject.mockReturnValue(new Promise(() => undefined));

    const button = createButton();
    act(() => {
      button.click();
      button.click();
    });

    await waitFor(() => expect(mocks.addProject).toHaveBeenCalledTimes(1));
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_prepare_team_folder')).toHaveLength(1);
  });

  it('stays on the detail page with an error when preparing the folder fails', async () => {
    const { onCreated } = await openTeam('alpha');
    mocks.invoke.mockRejectedValue(new Error('disk full'));
    fireEvent.click(createButton());

    expect(await screen.findByRole('alert')).toHaveTextContent('disk full');
    expect(mocks.addProject).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('follows the name in the previewed folder path', async () => {
    await openTeam('My: Agent');
    await waitFor(() => expect(pathText()).toContain('My- Agent'));
  });

  it('blocks creating a team with a duplicate displayName (including archived) and shows inline error', async () => {
    mocks.projects = [
      { id: 'p1', name: 'daily', displayName: '日常项目', path: '/Users/me/.agenteam/projects/daily', lastOpened: '', providerId: null, permissionMode: null },
      { id: 'p2', name: 'arch', displayName: 'OldApp', path: '/Users/me/.agenteam/projects/arch', lastOpened: '', archivedAt: '2026-02-01T00:00:00Z', providerId: null, permissionMode: null },
    ];
    await openTeam('  日常项目 ');

    expect(screen.getByRole('alert')).toHaveTextContent(tl('newAgentPanel.errors.duplicateName'));
    expect(createButton()).toBeDisabled();
    fireEvent.keyDown(screen.getByRole('textbox', { name: tl('newAgentPanel.team.nameLabel') }), { key: 'Enter' });
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.addProject).not.toHaveBeenCalled();

    fireEvent.change(screen.getByRole('textbox', { name: tl('newAgentPanel.team.nameLabel') }), { target: { value: 'oldapp' } });
    expect(screen.getByRole('alert')).toHaveTextContent(tl('newAgentPanel.errors.duplicateName'));
    expect(createButton()).toBeDisabled();

    fireEvent.change(screen.getByRole('textbox', { name: tl('newAgentPanel.team.nameLabel') }), { target: { value: '全新项目' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(createButton()).toBeEnabled();
  });

  it('auto-suggests a unique displayName when adopting a folder whose leaf name already exists', async () => {
    mocks.projects = [
      { id: 'p1', name: 'app', displayName: 'app', path: '/work/one/app', lastOpened: '', providerId: null, permissionMode: null },
    ];
    mocks.openDialog.mockResolvedValue('/work/two/app');
    const { nameInput } = await openTeam();
    fireEvent.click(locationRadio('locationExisting'));

    await waitFor(() => expect(nameInput).toHaveValue('app-2'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(createButton()).toBeEnabled();
  });
});

describe('NewAgentPanel AgenTeam templates', () => {
  it('configures per-member model/effort/permission, adds/removes members, binds idle IM bot to team lead, and provisions end-to-end', async () => {
    mocks.config = {
      defaultProviderId: 'anthropic',
      agents: [
        {
          id: 'agent-idle',
          name: '备用空间',
          enabled: true,
          channels: [
            {
              id: 'ch-wx-1',
              type: 'openclaw:openclaw-weixin',
              name: '微信工作号',
              openclawPluginId: 'openclaw-weixin',
              enabled: false,
              setupCompleted: true,
            },
          ],
        },
        {
          id: 'agent-new',
          name: '项目执行团队',
          enabled: true,
          channels: [],
        },
      ],
    } as unknown as AppConfig;

    const { onCreated, onClose } = renderPanel();
    fireEvent.click(document.querySelector('[data-agenteam-template-card="project-execution"]')!);
    fireEvent.click(document.querySelector('[data-new-agent-next]')!);

    const view = await screen.findByRole('textbox', { name: tl('newAgentPanel.team.nameLabel') });
    expect(view).toHaveValue('项目执行团队');

    // Default 2 members: 项目负责人 + 智能体一号; section heading uses 智能体 terminology.
    expect(document.querySelectorAll('[data-template-member-card]')).toHaveLength(2);
    expect(screen.getByText(tl('newAgentPanel.agenteamTemplates.config.membersTitle', { count: 2 }))).toBeInTheDocument();
    expect(screen.getByText(tl('newAgentPanel.agenteamTemplates.config.imSectionTitle'))).toBeInTheDocument();

    // Add a 3rd member (智能体二号), then add a 4th and remove the 4th.
    fireEvent.click(document.querySelector('[data-template-add-member]')!);
    expect(document.querySelectorAll('[data-template-member-card]')).toHaveLength(3);
    fireEvent.click(document.querySelector('[data-template-add-member]')!);
    expect(document.querySelectorAll('[data-template-member-card]')).toHaveLength(4);
    const removeButtons = document.querySelectorAll('[data-template-member-remove]');
    fireEvent.click(removeButtons[removeButtons.length - 1]);
    expect(document.querySelectorAll('[data-template-member-card]')).toHaveLength(3);

    // Switch lead model to Gemini 3 Pro + High effort via two-step ChatModelPickerPopover confirmation.
    fireEvent.click(document.querySelector('[data-template-member-model-trigger="project-lead"]')!);
    expect(document.querySelector('[data-model-picker-panel]')).not.toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Google' }));
    fireEvent.click(await screen.findByRole('button', { name: /Gemini 3 Pro/ }));
    const effortGroup = await screen.findByRole('group', { name: String(i18n.t('chat:input.reasoningEffort')) });
    fireEvent.click(within(effortGroup).getByRole('button', { name: /^High/ }));
    expect(document.querySelector('[data-template-member-model-trigger="project-lead"]')).toHaveTextContent('Gemini 3 Pro');
    expect(document.querySelector('[data-template-member-effort-badge="project-lead"]')).toHaveTextContent('High');

    // Every template member starts at full autonomy (完全自主).
    expect(screen.getByRole('button', { name: tl('newAgentPanel.agenteamTemplates.config.permissionAria', { name: '项目负责人' }) }))
      .toHaveTextContent(tl('newAgentPanel.agenteamTemplates.config.permissionFullAccess'));
    expect(screen.getByRole('button', { name: tl('newAgentPanel.agenteamTemplates.config.permissionAria', { name: '智能体一号' }) }))
      .toHaveTextContent(tl('newAgentPanel.agenteamTemplates.config.permissionFullAccess'));

    fireEvent.click(screen.getByRole('button', { name: tl('newAgentPanel.agenteamTemplates.config.permissionAria', { name: '项目负责人' }) }));
    fireEvent.click(await screen.findByRole('button', { name: tl('newAgentPanel.agenteamTemplates.config.permissionFullAccess') }));

    // Edit lead IDENTITY.md inline.
    fireEvent.click(document.querySelector('[data-template-member-identity-toggle="project-lead"]')!);
    const identityArea = screen.getByRole('textbox', {
      name: tl('newAgentPanel.agenteamTemplates.config.identityTextareaAria', { name: '项目负责人' }),
    });
    fireEvent.change(identityArea, { target: { value: '# 自定义负责人职责' } });

    // Bind idle WeChat chatbot -> defaults to team lead.
    fireEvent.click(document.querySelector('[data-template-im-bind-button]')!);
    fireEvent.click(document.querySelector('[data-template-im-option="agent-idle:ch-wx-1"]')!);
    expect(document.querySelector('[data-template-im-selected]')).toHaveTextContent('微信工作号');

    // Expand workflow prompts and customize TEAM.md.
    fireEvent.click(document.querySelector('[data-template-workflow-toggle]')!);
    const teamMdArea = screen.getByRole('textbox', { name: 'TEAM.md' });
    fireEvent.change(teamMdArea, { target: { value: '# TEAM.md 自定义工作流' } });

    // Create team!
    fireEvent.click(createButton());

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(onClose).toHaveBeenCalledTimes(1);

    // Verified team folder prep & registration.
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_prepare_team_folder', {
      destPath: '/Users/me/.agenteam/projects/项目执行团队',
      adoptExisting: false,
      assistantTemplateId: 'atmer',
    });
    expect(mocks.addProject).toHaveBeenCalledWith('/Users/me/.agenteam/projects/项目执行团队', expect.objectContaining({
      displayName: '项目执行团队',
      templateId: 'project-execution',
      templateSource: 'builtin',
    }));

    // Verified TEAM.md & soul files written.
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_workspace_save_file', expect.objectContaining({
      workspace: '/Users/me/.agenteam/projects/项目执行团队',
      path: 'TEAM.md',
      content: '# TEAM.md 自定义工作流',
    }));
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_workspace_write_claude_md', expect.objectContaining({
      workspace: '/Users/me/.agenteam/projects/项目执行团队',
      content: '# TEAM.md 自定义工作流',
    }));

    // Verified 3 employees created with per-member targets, permissions & 1:1 persisted sessions.
    expect(mocks.createSession).toHaveBeenCalledTimes(3);
    expect(mocks.refreshSessions).toHaveBeenCalledTimes(1);
    expect(onCreated).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'new' }),
      expect.objectContaining({
        leadSession: expect.objectContaining({
          id: 'sess-1',
          title: '项目负责人',
        }),
      }),
    );
    expect(mocks.createEmployee).toHaveBeenCalledTimes(3);
    expect(mocks.createEmployee.mock.calls[0][0]).toEqual({
      teamAgentId: 'agent-new',
      name: '项目负责人',
      roleTitle: '负责人',
      defaultTarget: {
        runtime: 'builtin',
        providerId: 'google',
        model: 'gemini-3-pro',
        reasoningEffort: 'high',
      },
      permissionMode: 'fullAgency',
      activeSessionId: 'sess-1',
    });
    // Template defaults and the "+ 添加智能体" row both start fully autonomous.
    expect(mocks.createEmployee.mock.calls[1][0]).toMatchObject({
      teamAgentId: 'agent-new',
      name: '智能体一号',
      roleTitle: '执行智能体',
      permissionMode: 'fullAgency',
    });
    expect(mocks.createEmployee.mock.calls[2][0]).toMatchObject({
      teamAgentId: 'agent-new',
      name: '智能体二号',
      roleTitle: '执行智能体',
      permissionMode: 'fullAgency',
    });

    // Verified L2 IDENTITY.md written under employees/<id>/IDENTITY.md (never .claude/rules/).
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_workspace_save_file', expect.objectContaining({
      workspace: '/Users/me/.agenteam/projects/项目执行团队',
      path: 'employees/emp-1/IDENTITY.md',
      content: '# 自定义负责人职责\n',
    }));

    // Verified IM bot bound automatically to lead employee (emp-1 / sess-1).
    expect(mocks.atomicModifyConfig).toHaveBeenCalledTimes(1);
    const updatedTargetAgent = mocks.config.agents?.find((a) => a.id === 'agent-new');
    expect(updatedTargetAgent?.channels).toHaveLength(1);
    expect(updatedTargetAgent?.channels?.[0]).toMatchObject({
      id: 'ch-wx-1',
      boundEmployeeId: 'emp-1',
      defaultSessionId: 'sess-1',
    });
    const oldOwnerAgent = mocks.config.agents?.find((a) => a.id === 'agent-idle');
    expect(oldOwnerAgent?.channels).toHaveLength(0);
    expect(mocks.refreshConfig).toHaveBeenCalledTimes(1);
  });

  it('opens Advisory Team template on double-click with read-only defaults and opens IM wizard after create when requested', async () => {
    const { onCreated, onClose } = renderPanel();
    fireEvent.doubleClick(document.querySelector('[data-agenteam-template-card="advisory-team"]')!);

    expect(await screen.findByRole('textbox', { name: tl('newAgentPanel.team.nameLabel') })).toHaveValue('顾问团队');
    expect(document.querySelector('[data-template-member-card="advisory-lead"]')).toBeInTheDocument();
    expect(document.querySelector('[data-template-member-card="senior-advisor-1"]')).toBeInTheDocument();

    // Select "open IM wizard after create", verify unbind works, then re-select wizard.
    fireEvent.click(document.querySelector('[data-template-im-bind-button]')!);
    fireEvent.click(document.querySelector('[data-template-im-wizard-option]')!);
    expect(document.querySelector('[data-template-im-selected]')).toHaveTextContent(
      tl('newAgentPanel.agenteamTemplates.config.imWizardPending'),
    );

    fireEvent.click(document.querySelector('[data-template-im-bind-button]')!);
    fireEvent.click(document.querySelector('[data-template-im-unbind]')!);
    expect(document.querySelector('[data-template-im-selected]')).toBeNull();

    fireEvent.click(document.querySelector('[data-template-im-bind-button]')!);
    fireEvent.click(document.querySelector('[data-template-im-wizard-option]')!);
    expect(document.querySelector('[data-template-im-selected]')).toHaveTextContent(
      tl('newAgentPanel.agenteamTemplates.config.imWizardPending'),
    );

    fireEvent.click(createButton());

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(document.querySelector('[data-mock-workspace-config-panel]')).toBeInTheDocument());
    const wizard = document.querySelector('[data-mock-workspace-config-panel]');
    expect(wizard).toHaveAttribute('data-initial-tab', 'agent');
    expect(mocks.createEmployee.mock.calls[0][0]).toMatchObject({
      name: '顾问团队负责人',
      permissionMode: 'plan',
      coordinatorGuardrails: { forbidDirectCodeWrites: true },
    });
    expect(mocks.createEmployee.mock.calls[1][0]).toMatchObject({
      name: '资深顾问',
      permissionMode: 'plan',
      coordinatorGuardrails: { forbidDirectCodeWrites: true },
      defaultTarget: expect.objectContaining({ reasoningEffort: 'high' }),
    });
  });

  it('lists local Antigravity models in Step 2 picker, shows normalized label & vendor icon, and persists Antigravity defaults end-to-end', async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_detect_runtimes') {
        return {
          builtin: { installed: true },
          antigravity: { installed: true, version: '2.4.0' },
          'claude-code': { installed: false },
          codex: { installed: false },
        };
      }
      return undefined;
    });
    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (String(path).includes('type=antigravity')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            models: [
              { value: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon (Medium)', isDefault: true },
              { value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' },
              { value: 'gemini-pro-orchestrator', displayName: 'Antigravity Orchestrator' },
            ],
          }),
          text: async () => '',
        };
      }
      return { ok: true, status: 200, json: async () => ({ models: [] }), text: async () => '' };
    });

    const { onCreated } = renderPanel();
    fireEvent.click(document.querySelector('[data-agenteam-template-card="project-execution"]')!);
    fireEvent.click(document.querySelector('[data-new-agent-next]')!);

    await screen.findByRole('textbox', { name: tl('newAgentPanel.team.nameLabel') });

    // Open lead model picker — Antigravity group appears with normalized models.
    const leadTrigger = document.querySelector('[data-template-member-model-trigger="project-lead"]')!;
    fireEvent.click(leadTrigger);
    const agyGroupBtn = await screen.findByRole('button', { name: 'Antigravity' });
    fireEvent.click(agyGroupBtn);
    const neonOption = await screen.findByRole('button', { name: /Gemini 4 Neon/ });
    fireEvent.click(neonOption);
    const effortGroup = await screen.findByRole('group', { name: String(i18n.t('chat:input.reasoningEffort')) });
    fireEvent.click(within(effortGroup).getByRole('button', { name: /^Medium/ }));

    expect(leadTrigger).toHaveTextContent('Gemini 4 Neon');
    expect(leadTrigger.querySelector('[data-vendor="gemini"]')).toBeInTheDocument();

    // Create team and verify both AgentConfig defaults and EmployeeRecord defaultTarget use Antigravity.
    fireEvent.click(createButton());
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));

    const [, projectOpts] = mocks.addProject.mock.calls[0];
    expect(projectOpts.agentDefaults).toMatchObject({
      runtime: 'antigravity',
      runtimeConfig: {
        source: 'system-cli',
        model: 'gemini-4-neon',
        reasoningEffort: 'medium',
        permissionMode: ANTIGRAVITY_FULL_ACCESS,
      },
    });
    expect(mocks.createEmployee.mock.calls[0][0]).toEqual({
      teamAgentId: 'agent-new',
      name: '项目负责人',
      roleTitle: '负责人',
      defaultTarget: {
        runtime: 'antigravity',
        providerId: 'antigravity-cli',
        model: 'gemini-4-neon',
        reasoningEffort: 'medium',
      },
      permissionMode: 'fullAgency',
      activeSessionId: 'sess-1',
    });
  });

  it('auto-selects Antigravity default model when defaultIntegratedRuntime is antigravity or when no API provider is configured', async () => {
    mocks.providers = [];
    mocks.apiKeys = {};
    mocks.config = { agents: [], defaultIntegratedRuntime: 'antigravity' } as unknown as AppConfig;
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_detect_runtimes') {
        return {
          builtin: { installed: true },
          antigravity: { installed: true, version: '2.4.0' },
          'claude-code': { installed: false },
          codex: { installed: false },
        };
      }
      return undefined;
    });
    mocks.apiFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        models: [
          { value: 'gemini-pro-orchestrator', displayName: 'Antigravity Orchestrator', isCurrent: true },
        ],
      }),
      text: async () => '',
    });

    renderPanel();
    fireEvent.click(document.querySelector('[data-agenteam-template-card="project-execution"]')!);
    fireEvent.click(document.querySelector('[data-new-agent-next]')!);

    const leadTrigger = await waitFor(() => {
      const el = document.querySelector('[data-template-member-model-trigger="project-lead"]');
      expect(el).toHaveTextContent('Antigravity Orchestrator');
      return el!;
    });
    expect(leadTrigger.querySelector('[data-vendor="orchestrator"]')).toBeInTheDocument();

    // Opening picker does not show empty no-models state.
    fireEvent.click(leadTrigger);
    expect(screen.queryByText(tl('newAgentPanel.agenteamTemplates.config.noModelsAvailable'))).not.toBeInTheDocument();
  });

  it('opens the first template with the new global default model + effort, ignoring a stale defaultProviderId', async () => {
    mocks.providers = [
      {
        id: 'anthropic',
        name: 'Anthropic',
        vendor: 'Anthropic',
        type: 'api',
        primaryModel: 'claude-sonnet-4-5',
        models: [{ model: 'claude-sonnet-4-5', modelName: 'Claude Sonnet 4.5', modelSeries: 'claude' }],
      },
      {
        id: 'deepseek',
        name: 'DeepSeek',
        vendor: 'DeepSeek',
        type: 'api',
        primaryModel: 'deepseek-chat',
        models: [{ model: 'deepseek-chat', modelName: 'DeepSeek Chat', modelSeries: 'deepseek' }],
      },
    ] as Provider[];
    mocks.apiKeys = { anthropic: 'sk-ant', deepseek: 'sk-ds' };
    // Settings saved the new default model + effort; defaultProviderId still
    // holds the previous provider until the same write lands.
    mocks.config = {
      agents: [],
      defaultProviderId: 'anthropic',
      defaultModelSelection: {
        providerId: 'deepseek',
        model: 'deepseek-chat',
        reasoningEffort: 'high',
      },
    } as unknown as AppConfig;

    const { onCreated } = renderPanel();
    fireEvent.click(document.querySelector('[data-agenteam-template-card="project-execution"]')!);
    fireEvent.click(document.querySelector('[data-new-agent-next]')!);

    const leadTrigger = await waitFor(() => {
      const el = document.querySelector('[data-template-member-model-trigger="project-lead"]');
      expect(el).toHaveTextContent('DeepSeek Chat');
      return el!;
    });
    expect(leadTrigger.querySelector('[data-template-member-effort-badge="project-lead"]'))
      .toHaveTextContent('High');

    fireEvent.click(createButton());
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));

    const [, projectOpts] = mocks.addProject.mock.calls[0];
    expect(projectOpts.agentDefaults).toMatchObject({
      runtime: 'builtin',
      providerId: 'deepseek',
      model: 'deepseek-chat',
      reasoningEffort: 'high',
    });
    expect(mocks.createEmployee.mock.calls[0][0].defaultTarget).toMatchObject({
      runtime: 'builtin',
      providerId: 'deepseek',
      model: 'deepseek-chat',
      reasoningEffort: 'high',
    });
  });

  it('honours a configured Antigravity default on the first open before its catalogue resolves', async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_detect_runtimes') {
        return {
          builtin: { installed: true },
          antigravity: { installed: true, version: '2.4.0' },
          'claude-code': { installed: false },
          codex: { installed: false },
        };
      }
      return undefined;
    });
    // The catalogue is still loading (never resolves) when Step 2 first paints.
    mocks.apiFetch.mockImplementation((path: string) => {
      if (String(path).includes('type=antigravity')) return new Promise(() => {});
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ models: [] }), text: async () => '' });
    });
    mocks.config = {
      agents: [],
      defaultProviderId: 'anthropic',
      defaultModelSelection: {
        providerId: 'antigravity-cli',
        model: 'gemini-4-neon-medium',
        reasoningEffort: 'high',
      },
    } as unknown as AppConfig;

    const { onCreated } = renderPanel();
    fireEvent.click(document.querySelector('[data-agenteam-template-card="project-execution"]')!);
    fireEvent.click(document.querySelector('[data-new-agent-next]')!);

    await waitFor(() => {
      const el = document.querySelector('[data-template-member-model-trigger="project-lead"]');
      expect(el).toHaveTextContent(/Gemini 4 Neon/);
    });

    fireEvent.click(createButton());
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));

    const [, projectOpts] = mocks.addProject.mock.calls[0];
    expect(projectOpts.agentDefaults).toMatchObject({
      runtime: 'antigravity',
      runtimeConfig: {
        source: 'system-cli',
        model: 'gemini-4-neon-medium',
        reasoningEffort: 'high',
      },
    });
    expect(mocks.createEmployee.mock.calls[0][0].defaultTarget).toMatchObject({
      runtime: 'antigravity',
      providerId: 'antigravity-cli',
      model: 'gemini-4-neon-medium',
      reasoningEffort: 'high',
    });
  });

  it('hides signed-out Antigravity and shows Codex CLI error retry action in Step 2 model picker', async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_detect_runtimes') {
        return {
          builtin: { installed: true },
          antigravity: { installed: true, version: '2.4.0' },
          'claude-code': { installed: false },
          codex: { installed: true },
        };
      }
      return undefined;
    });
    let codexCalls = 0;
    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (String(path).includes('type=antigravity')) {
        return {
          ok: false,
          status: 401,
          json: async () => ({ error: 'Not authenticated: please run agy login' }),
          text: async () => JSON.stringify({ error: 'Not authenticated: please run agy login' }),
        };
      }
      if (String(path).includes('type=codex')) {
        codexCalls += 1;
        if (codexCalls === 1) {
          return {
            ok: false,
            status: 500,
            json: async () => ({ error: 'codex failed' }),
            text: async () => 'codex failed',
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            models: [{ value: 'gpt-5.3-codex', displayName: 'GPT-5.3-Codex', isDefault: true }],
          }),
          text: async () => '',
        };
      }
      return { ok: true, status: 200, json: async () => ({ models: [] }), text: async () => '' };
    });

    renderPanel();
    fireEvent.click(document.querySelector('[data-agenteam-template-card="project-execution"]')!);
    fireEvent.click(document.querySelector('[data-new-agent-next]')!);
    await screen.findByRole('textbox', { name: tl('newAgentPanel.team.nameLabel') });

    fireEvent.click(document.querySelector('[data-template-member-model-trigger="project-lead"]')!);
    expect(screen.queryByRole('button', { name: 'Antigravity' })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Codex CLI' }));
    const retryBtn = await screen.findByRole('button', { name: String(i18n.t('chat:input.refreshModelCatalog')) });
    fireEvent.click(retryBtn);
    expect(await screen.findByRole('button', { name: /GPT-5\.3-Codex/ })).toBeInTheDocument();
  });

  it('includes installed Claude Code and non-duplicate Codex CLI groups in Step 2 model picker', async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_detect_runtimes') {
        return {
          builtin: { installed: true },
          antigravity: { installed: false },
          'claude-code': { installed: true },
          codex: { installed: true },
        };
      }
      return undefined;
    });
    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (String(path).includes('type=codex')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            models: [{ value: 'gpt-5.3-codex', displayName: 'GPT-5.3-Codex', isDefault: true }],
          }),
          text: async () => '',
        };
      }
      return { ok: true, status: 200, json: async () => ({ models: [] }), text: async () => '' };
    });

    renderPanel();
    fireEvent.click(document.querySelector('[data-agenteam-template-card="project-execution"]')!);
    fireEvent.click(document.querySelector('[data-new-agent-next]')!);
    await screen.findByRole('textbox', { name: tl('newAgentPanel.team.nameLabel') });

    fireEvent.click(document.querySelector('[data-template-member-model-trigger="project-lead"]')!);
    expect(await screen.findByRole('button', { name: 'Claude Code' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Codex CLI' })).toBeInTheDocument();
  });

  it('does not flash duplicate-name error while template team creation is in flight or settling after addProject updates projects', async () => {
    let resolveEmployee!: (value: Record<string, unknown>) => void;
    const employeePromise = new Promise<Record<string, unknown>>((resolve) => {
      resolveEmployee = resolve;
    });
    mocks.createEmployee.mockImplementationOnce(() => employeePromise);

    const onClose = vi.fn();
    const onCreated = vi.fn();
    const { rerender } = render(<NewAgentPanel onClose={onClose} onCreated={onCreated} />);

    fireEvent.click(document.querySelector('[data-agenteam-template-card="project-execution"]')!);
    fireEvent.click(document.querySelector('[data-new-agent-next]')!);
    const nameInput = await screen.findByRole('textbox', { name: tl('newAgentPanel.team.nameLabel') });
    const teamName = (nameInput as HTMLInputElement).value;

    mocks.addProject.mockImplementationOnce(async (path: string, options?: { displayName?: string }) => {
      const created = {
        id: 'proj-template-live',
        name: path.split('/').pop() ?? 'proj',
        displayName: options?.displayName ?? teamName,
        path,
        agentId: 'agent-template-live',
        lastOpened: '',
        providerId: null,
        permissionMode: null,
      };
      mocks.projects = [...mocks.projects, created];
      return created;
    });

    fireEvent.click(createButton());
    await waitFor(() => expect(mocks.createEmployee).toHaveBeenCalledTimes(1));

    // Simulate ConfigProvider propagating the updated `projects` list while provisioning is still in flight.
    rerender(<NewAgentPanel onClose={onClose} onCreated={onCreated} />);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(nameInput).not.toHaveAttribute('aria-invalid', 'true');

    // Resolve provisioning; even before parent unmounts the dialog on `onClose`, there must be zero duplicate flash.
    resolveEmployee({
      id: 'emp-lead-1',
      teamAgentId: 'agent-template-live',
      name: '项目负责人',
      activeSessionId: 'sess-lead-1',
      archivedSessionIds: [],
      createdAt: '2026-12-15T00:00:00Z',
      updatedAt: '2026-12-15T00:00:00Z',
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    rerender(<NewAgentPanel onClose={onClose} onCreated={onCreated} />);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: tl('newAgentPanel.team.nameLabel') })).not.toHaveAttribute('aria-invalid', 'true');
  });

  it('does not flash duplicate-name error during blank team creation or before onClose unmounts, and restores validation on failure', async () => {
    const onClose = vi.fn();
    const onCreated = vi.fn();
    const { rerender } = render(<NewAgentPanel onClose={onClose} onCreated={onCreated} />);

    fireEvent.click(document.querySelector('[data-new-agent-blank-team]')!);
    fireEvent.click(document.querySelector('[data-new-agent-next]')!);
    const nameInput = await screen.findByRole('textbox', { name: tl('newAgentPanel.team.nameLabel') });
    fireEvent.change(nameInput, { target: { value: '星辰团队' } });

    mocks.addProject.mockImplementationOnce(async (path: string, options?: { displayName?: string }) => {
      const created = {
        id: 'proj-blank-live',
        name: '星辰团队',
        displayName: options?.displayName ?? '星辰团队',
        path,
        lastOpened: '',
        providerId: null,
        permissionMode: null,
      };
      mocks.projects = [...mocks.projects, created];
      return created;
    });

    fireEvent.click(createButton());
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

    // Parent has not unmounted yet after onClose() — must still NOT show duplicate-name alert or invalid input.
    rerender(<NewAgentPanel onClose={onClose} onCreated={onCreated} />);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(nameInput).not.toHaveAttribute('aria-invalid', 'true');
  });

  it('restores live duplicate-name validation and error display after a failed creation attempt', async () => {
    mocks.projects = [
      { id: 'p-existing', name: 'existing', displayName: '已有团队', path: '/Users/me/.agenteam/projects/existing', lastOpened: '', providerId: null, permissionMode: null },
    ];
    const { nameInput } = await openTeam('新锐团队');
    mocks.addProject.mockRejectedValueOnce(new Error('network timeout'));

    fireEvent.click(createButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('network timeout');
    expect(createButton()).toBeEnabled();

    // After failure, typing an existing team name must immediately trigger live duplicate validation again.
    fireEvent.change(nameInput, { target: { value: '已有团队' } });
    expect(screen.getByRole('alert')).toHaveTextContent(tl('newAgentPanel.errors.duplicateName'));
    expect(nameInput).toHaveAttribute('aria-invalid', 'true');
    expect(createButton()).toBeDisabled();

    // Changing to a unique name clears the duplicate error.
    fireEvent.change(nameInput, { target: { value: '新锐团队二号' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(nameInput).not.toHaveAttribute('aria-invalid', 'true');
    expect(createButton()).toBeEnabled();
  });

  it('strips stale reasoningEffort from defaultModelSelection when default org model hides reasoning effort', async () => {
    const orgProvider: Provider = {
      id: 'org:eentmzk',
      name: 'EENT 麻醉科',
      vendor: 'DeepSeek',
      cloudProvider: '组织',
      type: 'api',
      isBuiltin: false,
      apiProtocol: 'anthropic',
      primaryModel: 'org-hidden',
      config: { baseUrl: 'http://127.0.0.1:43123/api/hub/llm/eentmzk' },
      models: [
        {
          model: 'org-hidden',
          modelName: '内部推理模型',
          modelSeries: 'deepseek',
          supportsThinking: true,
          hideReasoningEffort: true,
          supportedReasoningEfforts: [],
        },
      ],
    };
    mocks.providers = [orgProvider];
    mocks.apiKeys = {};
    mocks.config = {
      agents: [],
      defaultProviderId: 'org:eentmzk',
      defaultModelSelection: {
        providerId: 'org:eentmzk',
        model: 'org-hidden',
        reasoningEffort: 'high',
      },
    } as unknown as AppConfig;

    mocks.addProject.mockResolvedValue({
      id: 'proj-org-hidden',
      name: '麻醉团队',
      displayName: '麻醉团队',
      path: '/Users/me/.agenteam/projects/anesthesia',
      lastOpened: '',
      providerId: 'org:eentmzk',
      permissionMode: null,
    });
    mocks.createEmployee.mockResolvedValue({
      id: 'emp-1',
      name: '项目负责人',
      role: 'lead',
    });

    const { onCreated } = renderPanel();
    fireEvent.click(document.querySelector('[data-agenteam-template-card="project-execution"]')!);
    fireEvent.click(document.querySelector('[data-new-agent-next]')!);
    await waitFor(() => {
      const el = document.querySelector('[data-template-member-model-trigger="project-lead"]');
      expect(el).toHaveTextContent(/内部推理模型/);
    });
    fireEvent.click(createButton());

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(mocks.createEmployee).toHaveBeenCalled();
    for (const call of mocks.createEmployee.mock.calls) {
      expect(call[0]?.defaultTarget?.reasoningEffort).toBeUndefined();
    }
  });
});
