import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type { Project, Provider } from '@/config/types';
import type { AgentConfig } from '@/../shared/types/agent';
import WorkspaceBasicsSection from './WorkspaceBasicsSection';
import { resolveAgentConfigMutation } from '../../../shared/agentConfigMutation';
import { translatePermissionModeBetweenRuntimes } from '../../../shared/runtimeBirthFields';

const mocks = vi.hoisted(() => ({
  patch: vi.fn(),
  patchAgent: vi.fn(),
  refresh: vi.fn(),
  projects: [] as Project[],
  extraProviders: [] as Provider[],
  readiness: 'ready',
  openExternal: vi.fn(),
  runtimeModels: [] as Array<{ value: string; displayName: string; isDefault?: boolean }>,
  providers: [{
    id: 'test-provider', name: 'Test Provider', vendor: 'Test', cloudProvider: 'Test',
    type: 'api', primaryModel: 'test-model', isBuiltin: false, config: {},
    models: [
      { model: 'test-model', modelName: 'Test Model', modelSeries: 'test' },
      { model: 'test-model-2', modelName: 'Test Model 2', modelSeries: 'test' },
    ],
  }] satisfies Provider[],
}));

vi.mock('@/hooks/useConfig', () => ({ useConfig: () => ({
  config: {  },
  projects: mocks.projects,
  providers: [...mocks.providers, ...mocks.extraProviders],
  apiKeys: { 'test-provider': 'test-only-placeholder', 'antigravity-sub': 'fixture', empty: 'fixture' },
  providerVerifyStatus: {},
  patchProject: vi.fn(),
  refreshConfig: mocks.refresh,
}) }));
vi.mock('@/hooks/useRuntimeDetections', () => ({
  useRuntimeDetections: () => ({ detections: {
    'claude-code': { installed: true }, codex: { installed: true }, antigravity: { installed: true },
  } }),
}));
vi.mock('@/config/services/agentConfigService', () => ({
  patchAgentConfig: mocks.patchAgent, patchAgentProjectConfig: mocks.patch,
}));
vi.mock('@/utils/openExternal', () => ({ openExternal: mocks.openExternal }));
vi.mock('@/hooks/useAntigravityCatalog', () => ({
  useAntigravityCatalog: () => ({
    readiness: mocks.readiness, models: mocks.runtimeModels, loading: false, error: false, refresh: vi.fn(),
  }),
}));
vi.mock('@/hooks/useRuntimeModelCatalog', () => ({
  useRuntimeModelCatalog: () => ({
    models: mocks.runtimeModels,
    loading: false,
    error: null,
    retry: vi.fn(),
  }),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => ({ builtin: { installed: true } }) }));
vi.mock('@/hooks/useBrowserResourceReady', () => ({ useBrowserResourceReady: () => true }));
vi.mock('@/components/Toast', () => ({ useToast: () => ({ success: vi.fn(), info: vi.fn(), warning: vi.fn() }) }));

const project: Project = {
  id: 'test-project', name: 'Test Workspace', path: '/test-workspace',
  providerId: 'test-provider', permissionMode: 'plan',
};
const agent: AgentConfig = {
  id: 'test-agent', name: 'Test Agent', enabled: true, channels: [],
  providerId: 'test-provider', model: 'test-model', permissionMode: 'plan',
  runtimePreference: { family: 'integrated', id: 'claude-agent-sdk' },
};

describe('Workspace basics menus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.runtimeModels = [];
    mocks.extraProviders = [];
    mocks.readiness = 'ready';
    mocks.projects = [project];
    // jsdom has no layout. Supply a viewport and distinct row positions while
    // exercising the real shared Popover and Floating UI positioning code.
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1024);
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(768);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const name = this.textContent;
      const top = this.tagName === 'BUTTON'
        ? name === 'Test Provider / Test Model' ? 100 : 0
        : 0;
      return new DOMRect(this.tagName === 'BUTTON' ? 200 : 0, top, 320, this.tagName === 'BUTTON' ? 32 : 140);
    });
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(320);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.tagName === 'BUTTON' ? 32 : 140;
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['Test Provider / Test Model', 'Test Model', 140],
  ] as const)('opens %s below its own row and keeps the trigger usable', async (triggerName, optionName, top) => {
    const user = userEvent.setup();
    const { container } = render(<WorkspaceBasicsSection project={project} agent={agent} agentDir={project.path} />);
    const trigger = screen.getByRole('button', { name: triggerName });
    await user.click(trigger);
    const [option] = await screen.findAllByText(optionName, { exact: true });
    const popup = option.closest('[data-floating-ui-portal]')?.firstElementChild;

    expect(popup).toBeTruthy();
    expect(container).not.toContainElement(option);
    await waitFor(() => expect(popup).toHaveStyle({ transform: `translate(200px, ${top}px)` }));
    expect(trigger).toHaveAttribute('aria-expanded', 'true');

    await user.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryAllByText(optionName, { exact: true })).toHaveLength(0);

    await user.click(trigger);
    await user.keyboard('{Escape}');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it.each([['zh-CN', '工作目录'], ['en-US', 'Folder']])('labels the path as a directory in %s', async (language, label) => {
    const previous = i18n.language;
    await i18n.changeLanguage(language);
    try {
      render(<WorkspaceBasicsSection project={project} agent={agent} agentDir={project.path} />);
      expect(screen.getByTitle(project.path).previousElementSibling).toHaveTextContent(label);
    } finally {
      await i18n.changeLanguage(previous);
    }
  });

  it('writes the chosen workspace model through the Agent settings owner', async () => {
    const user = userEvent.setup();
    render(<WorkspaceBasicsSection project={project} agent={agent} agentDir={project.path} />);
    await user.click(screen.getByRole('button', { name: 'Test Provider / Test Model' }));
    expect(mocks.patch).not.toHaveBeenCalled();
    // Picking a reasoning-capable model stages it; clicking an effort tier commits atomically
    await user.click(await screen.findByRole('button', { name: 'Test Model 2' }));
    await user.click(await screen.findByRole('button', { name: 'High' }));
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1));
    expect(mocks.patch).toHaveBeenCalledWith('test-agent',
      { providerId: 'test-provider', model: 'test-model-2', reasoningEffort: 'high' }, 'test-project', expect.anything());
  });

  it('keeps defaults open and moves between product and CLI models atomically', async () => {
    const user = userEvent.setup();
    mocks.runtimeModels = [
      { value: 'gemini-4-neon-low', displayName: 'Gemini 4 Neon (Low)' },
      { value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' },
    ];
    const view = render(<WorkspaceBasicsSection project={project} agent={agent} agentDir={project.path} />);
    for (const label of ['默认配置', '模型', '权限']) expect(screen.getByText(label)).toBeVisible();
    for (const label of ['运行环境', '推理强度', '工具', '插件', '网络代理']) {
      expect(screen.queryByText(label)).not.toBeInTheDocument();
    }
    await user.click(screen.getByRole('button', { name: 'Test Provider / Test Model' }));
    for (const label of ['Test Provider', 'Claude Code', 'Codex CLI', 'Antigravity CLI']) {
      expect(await screen.findByTitle(label)).toBeVisible();
    }
    await user.click(screen.getByTitle('Antigravity CLI'));
    await user.click(await screen.findByRole('button', { name: /Gemini 4 Neon/ }));
    await user.click(await screen.findByRole('button', { name: 'High' }));
    await waitFor(() => expect(mocks.patchAgent).toHaveBeenCalledTimes(1));
    expect(mocks.patch).not.toHaveBeenCalled();
    const cli = { ...agent, ...resolveAgentConfigMutation(agent, mocks.patchAgent.mock.calls[0][1]) };
    expect(cli).toMatchObject({ runtime: 'antigravity', runtimeConfig: {
      source: 'system-cli', model: 'gemini-4-neon', reasoningEffort: 'high',
      permissionMode: translatePermissionModeBetweenRuntimes('plan', 'builtin', 'antigravity'),
    } });
    expect(screen.queryByTitle('Claude Code')).not.toBeInTheDocument();
    view.rerender(<WorkspaceBasicsSection project={project} agent={cli} agentDir={project.path} />);
    expect(screen.getByText('网络代理')).toBeVisible();
    await user.click(screen.getByRole('button', { name: /Antigravity CLI.*Gemini 4 Neon/ }));
    await user.click(await screen.findByTitle('Test Provider'));
    await user.click(await screen.findByRole('button', { name: 'Test Model 2' }));
    await user.click(await screen.findByRole('button', { name: 'Low' }));
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(1));
    expect(resolveAgentConfigMutation(cli, mocks.patch.mock.calls[0][1])).toMatchObject({
      runtime: 'builtin', providerId: 'test-provider', model: 'test-model-2', reasoningEffort: 'low',
      permissionMode: translatePermissionModeBetweenRuntimes(cli.runtimeConfig?.permissionMode as string, 'antigravity', 'builtin'),
    });
  });

  it('blocks renaming to another existing project displayName and saves unique names', async () => {
    const other: Project = {
      id: 'other-project', name: 'daily', displayName: '日常项目', path: '/daily',
      providerId: 'test-provider', permissionMode: 'plan',
    };
    mocks.projects = [project, other];
    render(<WorkspaceBasicsSection project={project} agent={agent} agentDir={project.path} />);
    const input = screen.getByDisplayValue('Test Workspace');

    fireEvent.change(input, { target: { value: ' 日常项目 ' } });
    expect(screen.getByRole('alert')).toHaveTextContent('已存在同名团队');
    fireEvent.blur(input);
    expect(mocks.patch).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '新项目名' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.blur(input);
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledWith(
      'test-agent', { name: '新项目名' }, 'test-project', { displayName: '新项目名' },
    ));
  });

  it('does not show a false duplicate error for legacy duplicate-named projects until renamed', () => {
    const duplicateLegacy: Project = {
      id: 'legacy-dup', name: 'Test Workspace', path: '/legacy-dup',
      providerId: 'test-provider', permissionMode: 'plan',
    };
    mocks.projects = [project, duplicateLegacy];
    render(<WorkspaceBasicsSection project={project} agent={agent} agentDir={project.path} />);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each(['antigravity', 'codex'] as const)('shows saved %s effort before opening the empty catalog', runtime => {
    const external: AgentConfig = {
      ...agent, runtime, runtimePreference: undefined,
      runtimeConfig: { source: 'system-cli', model: 'saved-model', reasoningEffort: 'high' },
    };
    render(<WorkspaceBasicsSection project={project} agent={external} agentDir={project.path} />);
    const trigger = screen.getByRole('button', { name: /saved-model/i });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveTextContent('High');
  });

  it('omits blocked and empty providers even if credentialed', async () => {
    mocks.extraProviders = [
      { ...mocks.providers[0], id: 'antigravity-sub', name: 'Blocked' },
      { ...mocks.providers[0], id: 'empty', name: 'Empty', models: [] },
    ];
    render(<WorkspaceBasicsSection project={project} agent={agent} agentDir={project.path} />);
    await userEvent.click(screen.getByRole('button', { name: /Test Provider/ }));
    expect(await screen.findByTitle('Test Provider')).toBeVisible();
    expect(screen.queryByTitle('Blocked')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Empty')).not.toBeInTheDocument();
  });

  it.each([false, true])('suppresses system Codex alongside Managed Codex unless selected (%s)', async selected => {
    mocks.extraProviders = [{ ...mocks.providers[0], id: 'codex-sub', name: 'Managed Codex', runtimeReady: true }];
    mocks.runtimeModels = [{ value: 'gpt-codex', displayName: 'GPT Codex' }];
    const current: AgentConfig = selected
      ? { ...agent, runtime: 'codex', runtimePreference: undefined, runtimeConfig: { source: 'system-cli', model: 'gpt-codex' } }
      : agent;
    render(<WorkspaceBasicsSection project={project} agent={current} agentDir={project.path} />);
    await userEvent.click(screen.getByRole('button', { name: selected ? /Codex CLI/ : /Test Provider/ }));
    expect(await screen.findByTitle('Managed Codex')).toBeVisible();
    expect(Boolean(screen.queryByTitle('Codex CLI'))).toBe(selected);
  });

  it.each([
    ['auth_required', '未登录', '登录'],
    ['protocol_outdated', '需更新', '更新'],
  ])('keeps the saved Antigravity icon but hides actions for %s without offering stale models', async (state, status, action) => {
    mocks.readiness = state;
    mocks.runtimeModels = [{ value: 'stale', displayName: 'Stale model' }];
    const current: AgentConfig = {
      ...agent, runtime: 'antigravity', runtimePreference: undefined, runtimeConfig: { source: 'system-cli' },
    };
    render(<WorkspaceBasicsSection project={project} agent={current} agentDir={project.path} />);
    const trigger = screen.getByRole('button', { name: /Antigravity CLI/ });
    expect(trigger.querySelector('[data-vendor="orchestrator"]')).toBeTruthy();
    await userEvent.click(trigger);
    expect(screen.queryByText(status)).toBeNull();
    expect(screen.queryByText('Stale model')).toBeNull();
    expect(screen.queryByRole('button', { name: action })).toBeNull();
    expect(mocks.patchAgent).not.toHaveBeenCalled();
  });

  it('allows changing reasoning effort inside the Antigravity model picker and displays it on the model button', async () => {
    const user = userEvent.setup();
    mocks.runtimeModels = [
      { value: 'gemini-4-neon-low', displayName: 'Gemini 4 Neon (Low)' },
      { value: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon (Medium)', isDefault: true },
      { value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' },
    ];
    const agyAgent: AgentConfig = {
      id: 'agy-agent',
      name: 'Antigravity Team',
      enabled: true,
      channels: [],
      runtime: 'antigravity',
      runtimeConfig: {
        source: 'system-cli',
        model: 'gemini-4-neon',
        reasoningEffort: 'medium',
      },
    };
    render(<WorkspaceBasicsSection project={project} agent={agyAgent} agentDir={project.path} />);
    const modelBtn = screen.getByRole('button', { name: /Gemini 4 Neon/ });
    expect(modelBtn).toHaveTextContent('Medium');

    await user.click(modelBtn);
    const highBtn = await screen.findByRole('button', { name: 'High' });
    await user.click(highBtn);

    await waitFor(() => expect(mocks.patchAgent).toHaveBeenCalledWith('agy-agent', {
      runtimeConfigPatch: { reasoningEffort: 'high' },
    }));
  });

  it('allows changing reasoning effort directly inside the builtin model picker and displays active tier on button', async () => {
    const user = userEvent.setup();
    const agentWithHigh: AgentConfig = {
      ...agent,
      reasoningEffort: 'high',
    };
    render(<WorkspaceBasicsSection project={project} agent={agentWithHigh} agentDir={project.path} />);
    const modelBtn = screen.getByRole('button', { name: /Test Provider \/ Test Model/ });
    expect(modelBtn).toHaveTextContent('High');

    await user.click(modelBtn);
    const lowBtn = await screen.findByRole('button', { name: 'Low' });
    await user.click(lowBtn);

    await waitFor(() => expect(mocks.patchAgent).toHaveBeenCalledWith('test-agent', {
      reasoningEffort: 'low',
    }));
  });

  it('hides reasoning effort options for models that do not support reasoning', async () => {
    const user = userEvent.setup();
    mocks.runtimeModels = [
      { value: 'gemini-pro-orchestrator', displayName: 'Antigravity Orchestrator' },
    ];
    const agyAgent: AgentConfig = {
      id: 'agy-orch-agent',
      name: 'Antigravity Orchestrator Team',
      enabled: true,
      channels: [],
      runtime: 'antigravity',
      runtimeConfig: {
        source: 'system-cli',
        model: 'gemini-pro-orchestrator',
      },
    };
    render(<WorkspaceBasicsSection project={project} agent={agyAgent} agentDir={project.path} />);
    await user.click(screen.getByRole('button', { name: /Antigravity Orchestrator/ }));
    expect(document.querySelector('[data-reasoning-column]')).toHaveAttribute('data-reasoning-state', 'unavailable');
    expect(screen.queryByRole('button', { name: 'High' })).not.toBeInTheDocument();
  });
});
