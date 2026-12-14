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

function makeProvider(id: string, name: string, model: string): Provider {
  return {
    id,
    name,
    vendor: name,
    cloudProvider: name,
    type: 'api',
    isBuiltin: true,
    config: { baseUrl: 'https://api.example.com/anthropic' },
    models: [{ model, modelName: model, modelSeries: 'deepseek' }],
    primaryModel: model,
  };
}

describe('SimpleChatInput quota isolation across non-subscription providers', () => {
  beforeEach(() => {
    mocks.invoke.mockReset();
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_subscription_quota_state') {
        return {
          readings: [
            {
              provider: 'claude',
              windowKey: 'five_hour',
              utilization: 100,
              resetsAt: Date.now() + 3_600_000,
              status: 'rejected',
              windowMinutes: 300,
              observedAt: Date.now(),
              source: 'claude-sdk',
            },
          ],
        };
      }
      return undefined;
    });
  });

  it.each([
    { label: 'DeepSeek with stale anthropic-sub activeProviderGroupId', provider: makeProvider('deepseek', 'DeepSeek', 'deepseek-flash'), activeProviderGroupId: 'anthropic-sub' },
    { label: 'Org gateway (org:eentmzk) with stale anthropic-sub activeProviderGroupId', provider: makeProvider('org:eentmzk', 'EENT 麻醉科', 'deepseek-flash'), activeProviderGroupId: 'anthropic-sub' },
    { label: 'Custom Anthropic-compatible provider', provider: makeProvider('custom-anthropic-proxy', 'Custom Proxy', 'claude-compat'), activeProviderGroupId: undefined },
  ])('never displays rejected Claude quota ring or exhausted copy for $label', async ({ provider, activeProviderGroupId }) => {
    const { container } = render(
      <ToastProvider>
        <ImagePreviewProvider>
          <SimpleChatInput
            isLoading={false}
            onSend={vi.fn(async () => true)}
            workspacePath="/workspace"
            providerAvailable
            provider={provider}
            selectedModel={provider.primaryModel}
            activeProviderGroupId={activeProviderGroupId}
          />
        </ImagePreviewProvider>
      </ToastProvider>,
    );

    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('cmd_subscription_quota_state'));
    expect(container.querySelector('[data-gauge="speedometer"]')).toBeNull();
    expect(screen.queryByRole('button', { name: /Claude.*额度/i })).toBeNull();
    expect(screen.queryByText(/Claude 额度|已用完/)).toBeNull();
  });
});
