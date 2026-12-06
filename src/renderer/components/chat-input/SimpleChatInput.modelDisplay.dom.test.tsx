import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ImagePreviewProvider } from '@/context/ImagePreviewContext';
import {
  DEFAULT_APPEARANCE_MODE,
  DEFAULT_THEME_ID,
  ThemeRuntimeProvider,
} from '@/theme';
import type { Provider } from '@/config/types';
import { i18n } from '@/i18n';
import { ANTIGRAVITY_CLI_PROVIDER_ID } from '../../../shared/executionTarget';
import { CC_MODELS } from '../../../shared/types/runtime';
import SimpleChatInput from '../SimpleChatInput';
import BrandSection from '../launcher/BrandSection';
import { ToastProvider } from '../Toast';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  service: {
    isAvailable: true,
    importBase64Files: vi.fn(),
    copyPaths: vi.fn(),
    addGitignore: vi.fn(),
    prepareUserImageAttachments: vi.fn(),
    searchFiles: vi.fn(),
    searchFilesPage: vi.fn(),
    listSlashCommands: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));

vi.mock('@/config/useConfigData', () => ({
  useConfigData: () => ({
    config: { chatSendShortcut: 'enter' },
    projects: [],
    managedCodexModelCatalogStatus: 'ready',
  }),
}));

vi.mock('@/hooks/useWorkspaceFileService', () => ({
  useWorkspaceFileService: () => mocks.service,
}));

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: { chatSendShortcut: 'enter' },
    projects: [],
    providers: [],
    apiKeys: {},
    providerVerifyStatus: {},
    refreshConfig: vi.fn(),
    patchProject: vi.fn(),
  }),
}));

const builtinProvider = {
  id: 'anthropic-sub',
  name: 'Anthropic',
  vendor: 'Anthropic',
  cloudProvider: '官方',
  type: 'subscription',
  primaryModel: 'claude-sonnet-4-6',
  isBuiltin: true,
  config: {},
  models: [
    { model: 'claude-sonnet-4-6', modelName: 'Claude Sonnet 4.6' },
    { model: 'claude-opus-4-6', modelName: 'Claude Opus 4.6' },
  ],
} as Provider;

const antigravityColdCatalog = [
  { value: 'gemini-4-neon-low', displayName: 'Gemini 4 Neon (Low)' },
  { value: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon (Medium)' },
  { value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' },
  { value: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)' },
  { value: 'claude-opus-5-5-high', displayName: 'Claude Opus 5.5 (High)' },
];

function renderChatInput(props: Partial<React.ComponentProps<typeof SimpleChatInput>>) {
  return render(
    <ToastProvider>
      <ImagePreviewProvider>
        <SimpleChatInput
          isLoading={false}
          onSend={vi.fn()}
          {...props}
        />
      </ImagePreviewProvider>
    </ToastProvider>,
  );
}

describe('Model trigger button display name consistency', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('zh-CN');
  });

  it('formats cold Antigravity slug `gemini-4-neon-medium` as `Gemini 4 Neon` before catalog loads', () => {
    renderChatInput({
      runtime: 'antigravity',
      usesExternalRuntimeControls: true,
      activeProviderGroupId: ANTIGRAVITY_CLI_PROVIDER_ID,
      selectedModel: 'gemini-4-neon-medium',
      antigravityCatalog: {
        readiness: 'ready',
        models: [],
        loading: true,
      },
      onModelChange: vi.fn(),
    });

    expect(screen.getByText('Gemini 4 Neon')).toBeInTheDocument();
    expect(screen.queryByText(/gemini-4-neon/i)).not.toBeInTheDocument();
  });

  it('keeps Antigravity button text 100% identical to the dropdown list item after catalog loads (case-insensitive)', async () => {
    const user = userEvent.setup();
    renderChatInput({
      runtime: 'antigravity',
      usesExternalRuntimeControls: true,
      activeProviderGroupId: ANTIGRAVITY_CLI_PROVIDER_ID,
      selectedModel: 'GEMINI-4-NEON-MEDIUM',
      antigravityCatalog: {
        readiness: 'ready',
        models: antigravityColdCatalog,
      },
      onModelChange: vi.fn(),
    });

    const trigger = screen.getByRole('button', { name: 'Gemini 4 Neon' });
    expect(trigger).toBeInTheDocument();

    await user.click(trigger);
    const selectedRow = document.querySelector('[data-selected-model-row]') as HTMLElement;
    expect(selectedRow).toBeInTheDocument();
    expect(selectedRow).toHaveTextContent('Gemini 4 Neon');
  });

  it('renders Orchestrator, Codex, Claude Code, and Builtin model labels matching their catalog display names', () => {
    const { unmount } = renderChatInput({
      runtime: 'antigravity',
      usesExternalRuntimeControls: true,
      activeProviderGroupId: ANTIGRAVITY_CLI_PROVIDER_ID,
      selectedModel: 'gemini-pro-orchestrator-neon',
      antigravityCatalog: { readiness: 'ready', models: [] },
      onModelChange: vi.fn(),
    });
    expect(screen.getByText('Orchestrator (Neon)')).toBeInTheDocument();
    unmount();

    const codexRender = renderChatInput({
      runtime: 'codex',
      usesExternalRuntimeControls: true,
      selectedModel: 'GPT-5.3-CODEX',
      runtimeModels: [{ value: 'gpt-5.3-codex', displayName: 'GPT-5.3-Codex', isDefault: true }],
      onModelChange: vi.fn(),
    });
    expect(screen.getByText('GPT-5.3-Codex')).toBeInTheDocument();
    codexRender.unmount();

    const ccRender = renderChatInput({
      runtime: 'claude-code',
      usesExternalRuntimeControls: true,
      selectedModel: 'SONNET',
      runtimeModels: CC_MODELS,
      onModelChange: vi.fn(),
    });
    expect(screen.getByText('Sonnet')).toBeInTheDocument();
    ccRender.unmount();

    renderChatInput({
      runtime: 'builtin',
      usesExternalRuntimeControls: false,
      provider: builtinProvider,
      providers: [builtinProvider],
      selectedModel: 'CLAUDE-SONNET-4-6',
      onModelChange: vi.fn(),
    });
    expect(screen.getByText('Claude Sonnet 4.6')).toBeInTheDocument();
  });

  it('renders formatted Antigravity model display name on Launcher BrandSection before catalog resolves', () => {
    render(
      <ThemeRuntimeProvider
        selection={{ themeId: DEFAULT_THEME_ID, appearanceMode: DEFAULT_APPEARANCE_MODE }}
      >
        <ToastProvider>
          <ImagePreviewProvider>
            <BrandSection
              isActive
              projects={[]}
              selectedProject={null}
              onSelectWorkspace={vi.fn()}
              onAddFolder={vi.fn()}
              onSend={vi.fn()}
              runtime="antigravity"
              usesExternalRuntimeControls
              activeProviderGroupId={ANTIGRAVITY_CLI_PROVIDER_ID}
              selectedModel="gemini-4-neon-medium"
              antigravityCatalog={{ readiness: 'ready', models: [], loading: true }}
              onModelChange={vi.fn()}
            />
          </ImagePreviewProvider>
        </ToastProvider>
      </ThemeRuntimeProvider>,
    );

    expect(screen.getByText('Gemini 4 Neon')).toBeInTheDocument();
    expect(screen.queryByText(/gemini-4-neon/i)).not.toBeInTheDocument();
  });
});
