import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { ToastProvider } from '@/components/Toast';
import type { AppConfig, Provider } from '@/config/types';
import { useAntigravityCatalog } from '@/hooks/useAntigravityCatalog';
import { useAvailableProviders } from '@/hooks/useAvailableProviders';
import { ANTIGRAVITY_CLI_PROVIDER_ID } from '../../../../shared/executionTarget';
import AgentFunctionSettings from './AgentFunctionSettings';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@/hooks/useAvailableProviders', () => ({ useAvailableProviders: vi.fn() }));
vi.mock('@/hooks/useAntigravityCatalog', () => ({ useAntigravityCatalog: vi.fn() }));

describe('Agent function settings', () => {
  beforeEach(() => {
    vi.mocked(useAvailableProviders).mockReturnValue([]);
    vi.mocked(useAntigravityCatalog).mockReturnValue({
      readiness: 'not_installed',
      models: [],
      loading: false,
      error: false,
      refresh: vi.fn(),
    });
    vi.mocked(invoke).mockResolvedValue({
      builtin: { installed: true }, dsh: { installed: true },
      antigravity: { installed: true },
      'claude-code': { installed: true }, codex: { installed: true },
    });
  });

  it('offers every installed runtime as the default environment and saves the choice', async () => {
    const user = userEvent.setup();
    const updateConfig = vi.fn().mockResolvedValue(undefined);
    render(<AgentFunctionSettings config={{}} updateConfig={updateConfig} />, { wrapper: ToastProvider });
    expect(screen.getByText('Agent 功能设置')).toBeInTheDocument();
    expect(screen.getByText('默认 Agent 运行环境').compareDocumentPosition(screen.getByText('队列响应模式')))
      .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.queryByText('修改后默认以此运行环境运行，可在 Agent 设置中单独修改')).not.toBeInTheDocument();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('cmd_detect_runtimes'));
    expect(updateConfig).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'AgenTeam (Claude Agent SDK)' }));
    // All implemented Runtimes stay visible; the Interactive DSH is retired.
    expect(screen.getByText('Codex CLI')).toBeInTheDocument();
    expect(screen.getByText('Claude Code CLI')).toBeInTheDocument();
    expect(screen.getByText('Antigravity CLI')).toBeInTheDocument();
    expect(screen.queryByText('AgenTeam (DeepSeek Harness)')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Codex CLI' }));
    expect(updateConfig).toHaveBeenCalledExactlyOnceWith({ defaultIntegratedRuntime: 'codex' });
  });

  it('shows an installed External Runtime saved as the default and disables a missing one', async () => {
    const user = userEvent.setup();
    const updateConfig = vi.fn().mockResolvedValue(undefined);
    vi.mocked(invoke).mockResolvedValue({
      builtin: { installed: true },
      antigravity: { installed: true, reason: 'protocol-mismatch' },
      'claude-code': { installed: false },
      codex: { installed: true },
    });
    render(
      <AgentFunctionSettings config={{ defaultIntegratedRuntime: 'codex' }} updateConfig={updateConfig} />,
      { wrapper: ToastProvider },
    );
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('cmd_detect_runtimes'));
    const trigger = screen.getByRole('button', { name: 'Codex CLI' });
    expect(trigger).toBeInTheDocument();

    await user.click(trigger);
    // Unavailable Runtimes stay listed with an explicit status instead of
    // disappearing from the default-environment menu.
    expect(screen.getByTitle('Claude Code CLI')).toBeDisabled();
    expect(screen.getByText('未安装')).toBeInTheDocument();
    expect(screen.getByTitle('Antigravity CLI')).toBeDisabled();
    expect(screen.getByText('请升级 agy')).toBeInTheDocument();
  });

  it('keeps the queue control independent of the default runtime', async () => {
    const user = userEvent.setup();
    const updateConfig = vi.fn().mockResolvedValue(undefined);
    render(<AgentFunctionSettings config={{ defaultIntegratedRuntime: 'dsh', chatQueueResponseMode: 'realtime' }} updateConfig={updateConfig} />, { wrapper: ToastProvider });
    // A retired DSH default is shown as the SDK it now resolves to.
    expect(screen.getByRole('button', { name: 'AgenTeam (Claude Agent SDK)' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '轮次响应' }));
    expect(updateConfig).toHaveBeenCalledExactlyOnceWith({ chatQueueResponseMode: 'turn' });
  });

  it('defaults to full autonomy and saves the selected mode through app config', async () => {
    const user = userEvent.setup();
    const updateConfig = vi.fn();
    function Subject() {
      const [config, setConfig] = useState<Partial<AppConfig>>({});
      return <AgentFunctionSettings config={config} updateConfig={async patch => {
        updateConfig(patch);
        setConfig(current => ({ ...current, ...patch }));
      }} />;
    }
    render(<Subject />, { wrapper: ToastProvider });
    const trigger = screen.getByRole('button', { name: '默认会话模式' });
    expect(trigger).toHaveTextContent('完全自主');
    expect(updateConfig).not.toHaveBeenCalled();
    await user.click(trigger);
    await user.click(await screen.findByRole('button', { name: '请求批准' }));
    expect(updateConfig).toHaveBeenLastCalledWith({ defaultPermissionMode: 'auto' });
    expect(trigger).toHaveTextContent('请求批准');
    await user.click(trigger);
    await user.click(await screen.findByRole('button', { name: '智能批准' }));
    expect(updateConfig).toHaveBeenLastCalledWith({ defaultPermissionMode: 'smartAuto' });
    expect(trigger).toHaveTextContent('智能批准');
    await user.click(trigger);
    await user.click(await screen.findByRole('button', { name: '规划模式' }));
    expect(updateConfig).toHaveBeenLastCalledWith({ defaultPermissionMode: 'plan' });
    expect(trigger).toHaveTextContent('规划模式');
  });

  it('groups default models by provider and Antigravity in the unified model picker with official icons and supports saving/clearing', async () => {
    const deepseekName = 'DeepSeek';
    const deepseekModelName = 'DeepSeek-LongContext-Experimental-Model-With-A-Long-Identifier';
    const openaiName = 'OpenAI';
    vi.mocked(useAvailableProviders).mockReturnValue([
      {
        id: 'deepseek',
        name: deepseekName,
        vendor: 'DeepSeek',
        models: [{ model: 'deepseek-chat', modelName: deepseekModelName }],
      } as Provider,
      {
        id: 'openai',
        name: openaiName,
        vendor: 'OpenAI',
        models: [{ model: 'gpt-5.4', modelName: 'GPT-5.4' }],
      } as Provider,
    ]);
    vi.mocked(useAntigravityCatalog).mockReturnValue({
      readiness: 'ready',
      models: [
        { value: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon', isDefault: true },
        { value: 'claude-opus-5-5-high', displayName: 'Claude Opus 5.5' },
      ],
      loading: false,
      error: false,
      refresh: vi.fn(),
    });

    const user = userEvent.setup();
    const updateConfig = vi.fn();
    function Subject() {
      const [config, setConfig] = useState<Partial<AppConfig>>({});
      return <AgentFunctionSettings config={config} updateConfig={async patch => {
        updateConfig(patch);
        setConfig(current => ({ ...current, ...patch }));
      }} />;
    }
    render(<Subject />, { wrapper: ToastProvider });

    const trigger = screen.getByRole('button', { name: '默认模型' });
    expect(trigger).toHaveTextContent('自动选择');
    expect(trigger.querySelector('.app-icon-zap')).toBeInTheDocument();

    // Opens the unified ChatModelPickerPopover in compact 2-column mode (no reasoning effort column)
    await user.click(trigger);
    const panel = document.querySelector('[data-model-picker-panel]') as HTMLElement;
    expect(panel).toBeInTheDocument();
    expect(panel).toHaveAttribute('data-right-column', 'collapsed');
    expect(panel.className).toContain('w-[342px]');

    // Left rail groups by provider + Antigravity instead of flattening all models into one list
    const rail = within(panel).getByRole('toolbar', { name: '模型供应商' });
    expect(within(rail).getByRole('button', { name: deepseekName })).toBeInTheDocument();
    expect(within(rail).getByRole('button', { name: openaiName })).toBeInTheDocument();
    expect(within(rail).getByRole('button', { name: 'Antigravity' })).toBeInTheDocument();

    // Initially shows only DeepSeek group models (OpenAI & Antigravity models are categorized under their tabs)
    const deepseekOption = await screen.findByRole('button', { name: deepseekModelName });
    expect(deepseekOption).toHaveAttribute('title', deepseekModelName);
    expect(deepseekOption.querySelector('[data-vendor="deepseek"]')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'GPT-5.4' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Gemini 4 Neon' })).not.toBeInTheDocument();

    // Selecting DeepSeek model saves provider + model and renders vendor icon + truncated label on trigger
    await user.click(deepseekOption);
    expect(updateConfig).toHaveBeenLastCalledWith({
      defaultModelSelection: { providerId: 'deepseek', model: 'deepseek-chat' },
    });
    expect(trigger).toHaveTextContent(deepseekModelName);
    expect(trigger).toHaveAttribute('title', `${deepseekName} · ${deepseekModelName}`);
    expect(trigger.querySelector('[data-vendor="deepseek"]')).toBeInTheDocument();

    // Switch to Antigravity tab in left rail and choose an Antigravity model
    await user.click(trigger);
    const reopenedPanel = document.querySelector('[data-model-picker-panel]') as HTMLElement;
    await user.click(within(reopenedPanel).getByRole('button', { name: 'Antigravity' }));
    const agyModelBtn = await screen.findByRole('button', { name: 'Gemini 4 Neon' });
    expect(agyModelBtn.querySelector('[data-vendor="gemini"]')).toBeInTheDocument();
    await user.click(agyModelBtn);

    expect(updateConfig).toHaveBeenLastCalledWith({
      defaultModelSelection: { providerId: ANTIGRAVITY_CLI_PROVIDER_ID, model: 'gemini-4-neon' },
    });
    expect(trigger).toHaveTextContent('Gemini 4 Neon');
    expect(trigger).toHaveAttribute('title', 'Antigravity · Gemini 4 Neon');
    expect(trigger.querySelector('[data-vendor="gemini"]')).toBeInTheDocument();

    // Switch back to "自动选择" via top action row
    await user.click(trigger);
    const topAction = document.querySelector('[data-picker-top-action]') as HTMLElement;
    expect(topAction).toBeInTheDocument();
    await user.click(within(topAction).getByRole('button', { name: '自动选择' }));
    expect(updateConfig).toHaveBeenLastCalledWith({ defaultModelSelection: undefined });
    expect(trigger).toHaveTextContent('自动选择');
    expect(trigger.querySelector('.app-icon-zap')).toBeInTheDocument();
  });
});
