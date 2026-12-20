import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ImagePreviewProvider } from '@/context/ImagePreviewContext';
import { ToastProvider } from '@/components/Toast';
import type { Provider } from '@/config/types';
import SimpleChatInput from '../SimpleChatInput';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
}));

vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: vi.fn(async () => () => {}),
}));

vi.mock('@/hooks/useWorkspaceFileService', () => ({
  useWorkspaceFileService: () => ({
    isAvailable: true,
    listSlashCommands: vi.fn(async () => ({ success: true, commands: [] })),
    importBase64Files: vi.fn(async () => ({ success: true, files: [] })),
    copyPaths: vi.fn(async () => ({ success: true, copiedFiles: [] })),
    addGitignore: vi.fn(async () => ({ success: true })),
    deletePath: vi.fn(async () => ({ success: true })),
  }),
}));

vi.mock('@/config/useConfigData', () => ({
  useConfigData: () => ({
    config: { chatSendShortcut: 'enter' },
    providers: [],
    projects: [],
    agentWorkspaces: [],
  }),
}));

vi.mock('@/components/chat-input/hooks/useMentionPicker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/chat-input/hooks/useMentionPicker')>();
  return {
    ...actual,
    useMentionPicker: () => ({
      isSearching: false,
      loading: false,
      error: false,
      hasNoMatches: false,
      teamGroups: [],
      activeTeamKey: undefined,
      activeTeam: null,
      activePane: 'agents' as const,
      allOptions: [],
      selectedKey: undefined,
      select: vi.fn(),
      selectTeam: vi.fn(),
      switchPane: vi.fn(),
      move: vi.fn(),
      retry: vi.fn(),
      activateControl: vi.fn(),
    }),
  };
});

function makeProvider(id: string, name: string, model: string, type: Provider['type'] = 'api'): Provider {
  return {
    id,
    name,
    vendor: name,
    cloudProvider: name,
    type,
    isBuiltin: true,
    config: { baseUrl: 'https://api.example.com/anthropic' },
    models: [{ model, modelName: model, modelSeries: 'deepseek' }],
    primaryModel: model,
  };
}

const CLAUDE_PROVIDER = makeProvider('anthropic-sub', 'Claude (订阅)', 'claude-sonnet-4-6', 'subscription');
const DEEPSEEK_PROVIDER = makeProvider('deepseek', 'DeepSeek', 'deepseek-flash');
const ORG_PROVIDER = makeProvider('org:eentmzk', 'EENT 麻醉科', 'deepseek-flash');
const CUSTOM_API_PROVIDER = makeProvider('custom-anthropic-proxy', 'Custom Proxy', 'claude-compat');

function quotaReadings() {
  const now = Date.now();
  return {
    readings: [
      {
        provider: 'claude',
        windowKey: 'five_hour',
        utilization: 60,
        resetsAt: now + 3_600_000,
        status: 'allowed',
        windowMinutes: 300,
        observedAt: now,
        source: 'claude-sdk',
      },
      {
        provider: 'codex',
        windowKey: 'codex:primary',
        utilization: 25,
        resetsAt: now + 3_600_000,
        status: null,
        windowMinutes: 300,
        observedAt: now,
        source: 'codex',
      },
      {
        provider: 'antigravity',
        windowKey: 'gemini-5h',
        utilization: 85,
        resetsAt: now + 3_600_000,
        status: 'allowed',
        windowMinutes: 300,
        observedAt: now,
        source: 'antigravity-cli',
      },
    ],
  };
}

function wrap(input: React.ReactElement) {
  return render(
    <ToastProvider>
      <ImagePreviewProvider>{input}</ImagePreviewProvider>
    </ToastProvider>,
  );
}

function renderComposer(props: Partial<React.ComponentProps<typeof SimpleChatInput>> = {}) {
  return wrap(
    <SimpleChatInput
      isLoading={false}
      onSend={vi.fn(async () => true)}
      workspacePath="/workspace"
      providerAvailable
      {...props}
    />,
  );
}

function quotaRingButton(): HTMLElement | null {
  return screen.queryByRole('button', { name: /查看全部订阅额度/ });
}

describe('SimpleChatInput subscription quota matches the actually selected provider', () => {
  beforeEach(() => {
    mocks.invoke.mockReset();
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_subscription_quota_state') return quotaReadings();
      return undefined;
    });
  });

  it.each([
    { label: 'DeepSeek', provider: DEEPSEEK_PROVIDER, group: 'anthropic-sub' },
    { label: 'DeepSeek with stale codex-sub group', provider: DEEPSEEK_PROVIDER, group: 'codex-sub' },
    { label: 'DeepSeek with stale codex-cli group', provider: DEEPSEEK_PROVIDER, group: 'codex-cli' },
    { label: 'DeepSeek with stale antigravity-cli group', provider: DEEPSEEK_PROVIDER, group: 'antigravity-cli' },
    { label: 'DeepSeek with stale claude-code-cli group', provider: DEEPSEEK_PROVIDER, group: 'claude-code-cli' },
    { label: 'Org model with stale codex-sub group', provider: ORG_PROVIDER, group: 'codex-sub' },
    { label: 'Custom API provider with stale antigravity-cli group', provider: CUSTOM_API_PROVIDER, group: 'antigravity-cli' },
  ])('hides every subscription quota ring for $label on builtin runtime', async ({ provider, group }) => {
    renderComposer({
      provider,
      selectedModel: provider.primaryModel,
      activeProviderGroupId: group,
    });

    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('cmd_subscription_quota_state'));
    expect(screen.queryByText(/Claude 额度|Codex 额度|Antigravity 额度/)).toBeNull();
    expect(quotaRingButton()).toBeNull();
  });

  it('hides the launcher-mode quota ring when the actual builtin provider is DeepSeek', async () => {
    const { container } = renderComposer({
      mode: 'launcher',
      provider: DEEPSEEK_PROVIDER,
      selectedModel: 'deepseek-flash',
      activeProviderGroupId: 'codex-sub',
    });

    await waitFor(() => expect(container.querySelector('[data-gauge="speedometer"]')).toBeNull());
    expect(quotaRingButton()).toBeNull();
    expect(mocks.invoke).not.toHaveBeenCalledWith('cmd_subscription_quota_state');
  });

  it.each([
    { runtime: 'claude-code' as const, model: 'deepseek-flash' },
    { runtime: 'codex' as const, model: 'deepseek-chat' },
    { runtime: 'antigravity' as const, model: 'deepseek-flash' },
    { runtime: 'antigravity' as const, model: 'qwen-max' },
  ])('hides subscription quota when runtime $runtime still carries model $model', async ({ runtime, model }) => {
    renderComposer({
      runtime,
      usesExternalRuntimeControls: true,
      selectedModel: model,
      runtimeModels: [{ value: model, displayName: 'Stale Model', isDefault: true }],
    });

    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('cmd_subscription_quota_state'));
    expect(quotaRingButton()).toBeNull();
  });

  it('hides Claude quota when anthropic-sub still carries a stale DeepSeek model', async () => {
    renderComposer({
      provider: CLAUDE_PROVIDER,
      selectedModel: 'deepseek-flash',
    });

    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('cmd_subscription_quota_state'));
    expect(quotaRingButton()).toBeNull();
  });

  it('shows Claude quota only when the actual provider is anthropic-sub with a Claude model', async () => {
    renderComposer({
      provider: CLAUDE_PROVIDER,
      selectedModel: 'claude-sonnet-4-6',
    });

    const ring = await screen.findByRole('button', { name: /查看全部订阅额度/ });
    expect(ring.getAttribute('aria-label')).toContain('Claude');
    expect(ring.getAttribute('aria-label')).toContain('60%');
    expect(ring.getAttribute('aria-label')).not.toContain('Codex');
    expect(ring.getAttribute('aria-label')).not.toContain('Antigravity');
  });

  it('shows Codex quota only when the actual provider is codex-sub with a Codex model', async () => {
    const codexProvider = makeProvider('codex-sub', 'ChatGPT (订阅)', 'gpt-5.4-codex', 'subscription');
    renderComposer({
      provider: codexProvider,
      selectedModel: 'gpt-5.4-codex',
    });

    const ring = await screen.findByRole('button', { name: /查看全部订阅额度/ });
    expect(ring.getAttribute('aria-label')).toContain('Codex');
    expect(ring.getAttribute('aria-label')).toContain('25%');
    expect(ring.getAttribute('aria-label')).not.toContain('Claude');
  });

  it('shows Antigravity quota only when the actual selection is Antigravity with a compatible model', async () => {
    renderComposer({
      runtime: 'antigravity',
      usesExternalRuntimeControls: true,
      selectedModel: 'gemini-4-neon',
      runtimeModels: [{ value: 'gemini-4-neon', displayName: 'Gemini 4 Neon', isDefault: true }],
    });

    const ring = await screen.findByRole('button', { name: /查看全部订阅额度/ });
    expect(ring.getAttribute('aria-label')).toContain('Antigravity');
    expect(ring.getAttribute('aria-label')).toContain('85%');
    expect(ring.getAttribute('aria-label')).not.toContain('Claude');
    expect(ring.getAttribute('aria-label')).not.toContain('Codex');
  });

  it('hides the quota ring in real time when switching from Claude to DeepSeek in builtin runtime', async () => {
    const { rerender } = wrap(
      <SimpleChatInput
        isLoading={false}
        onSend={vi.fn(async () => true)}
        workspacePath="/workspace"
        providerAvailable
        provider={CLAUDE_PROVIDER}
        selectedModel="claude-sonnet-4-6"
        activeProviderGroupId="claude-code-cli"
      />,
    );

    const ring = await screen.findByRole('button', { name: /查看全部订阅额度/ });
    expect(ring.getAttribute('aria-label')).toContain('Claude');

    rerender(
      <ToastProvider>
        <ImagePreviewProvider>
          <SimpleChatInput
            isLoading={false}
            onSend={vi.fn(async () => true)}
            workspacePath="/workspace"
            providerAvailable
            provider={DEEPSEEK_PROVIDER}
            selectedModel="deepseek-flash"
            activeProviderGroupId="claude-code-cli"
          />
        </ImagePreviewProvider>
      </ToastProvider>,
    );

    await waitFor(() => expect(quotaRingButton()).toBeNull());
    expect(screen.queryByText(/Claude 额度/)).toBeNull();
  });

  it('hides the quota ring in real time when an external runtime model switches from Claude to DeepSeek', async () => {
    const onSend = vi.fn(async () => true);
    const { rerender } = wrap(
      <SimpleChatInput
        isLoading={false}
        onSend={onSend}
        workspacePath="/workspace"
        runtime="claude-code"
        usesExternalRuntimeControls
        selectedModel="claude-opus-4-6"
        runtimeModels={[{ value: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', isDefault: true }]}
      />,
    );

    const ring = await screen.findByRole('button', { name: /查看全部订阅额度/ });
    expect(ring.getAttribute('aria-label')).toContain('Claude');

    rerender(
      <ToastProvider>
        <ImagePreviewProvider>
          <SimpleChatInput
            isLoading={false}
            onSend={onSend}
            workspacePath="/workspace"
            runtime="claude-code"
            usesExternalRuntimeControls
            selectedModel="deepseek-flash"
            runtimeModels={[{ value: 'deepseek-flash', displayName: 'DeepSeek Flash', isDefault: true }]}
          />
        </ImagePreviewProvider>
      </ToastProvider>,
    );

    await waitFor(() => expect(quotaRingButton()).toBeNull());
  });
});
