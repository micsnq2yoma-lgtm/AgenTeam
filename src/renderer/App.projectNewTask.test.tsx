import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  clearAllComposerDrafts,
} from '@/components/chat-input/composerDraftStore';
import { renderWithTheme } from '@/test/renderWithTheme';
import type { InitialMessage, Tab } from '@/types/tab';

const tauriCoreMocks = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>(
    async () => undefined,
  ),
}));

vi.mock('@tauri-apps/api/core', () => tauriCoreMocks);

const mocks = vi.hoisted(() => {
  const projectA = {
    id: 'proj-mino',
    name: 'Mino',
    path: '/mock/Mino',
    displayName: 'Mino',
    agentId: 'agent-mino',
  };
  const projectB = {
    id: 'proj-agenteam',
    name: 'AgenTeam',
    path: '/mock/AgenTeam',
    displayName: 'AgenTeam',
    agentId: 'agent-agenteam',
  };
  const agentA = {
    id: 'agent-mino',
    name: 'Mino',
    workspacePath: projectA.path,
    providerId: 'provider-1',
    model: 'mimo-v2.5-pro',
    runtime: 'builtin',
    permissionMode: 'auto',
    reasoningEffort: 'default',
  };
  const agentB = {
    id: 'agent-agenteam',
    name: 'AgenTeam',
    workspacePath: projectB.path,
    providerId: 'provider-1',
    model: 'mimo-v2.5-pro',
    runtime: 'builtin',
    permissionMode: 'auto',
    reasoningEffort: 'default',
  };
  const provider = {
    id: 'provider-1',
    name: 'Provider',
    type: 'openai-compatible',
    config: { baseUrl: 'https://example.com' },
    primaryModel: 'mimo-v2.5-pro',
    models: [{ model: 'mimo-v2.5-pro', modelName: 'mimo-v2.5-pro', modelSeries: 'mimo' }],
  };

  return {
    projectA,
    projectB,
    agentA,
    agentB,
    provider,
    ensureSessionSidecar: vi.fn(async () => ({ port: 31417, isNew: true })),
    releaseTabSession: vi.fn(async () => false),
    reconcileSessionTabActivation: vi.fn(async () => true),
    upgradeSessionId: vi.fn(async () => true),
    hasSessionSidecar: vi.fn(async () => true),
    getSessionGeneration: vi.fn(async () => 1 as number | null),
    startBackgroundCompletion: vi.fn(async () => ({ started: false, sessionId: 'session' })),
    querySessionHasPersistentOwners: vi.fn(async () => false),
    sessionHasPersistentOwners: vi.fn(async () => false),
    sidebarProps: [] as Array<Record<string, unknown>>,
    toast: {
      error: vi.fn(),
      success: vi.fn(),
      warning: vi.fn(),
      info: vi.fn(),
    },
  };
});

vi.mock('@/analytics', () => ({
  initAnalytics: vi.fn(async () => undefined),
  track: vi.fn(),
  setAnalyticsContext: vi.fn(),
  clearAnalyticsContext: vi.fn(),
  setPendingSurface: vi.fn(),
  clearPendingSurface: vi.fn(),
  setPendingSessionBirth: vi.fn(),
  clearPendingSessionBirth: vi.fn(),
  consumePendingSessionBirth: vi.fn(),
  peekPendingSessionBirth: vi.fn(),
  birthContextForSurface: vi.fn((surface: string) => ({
    surface,
    entryIntent: surface === 'new_chat_button' ? 'new_chat' : 'unknown',
    hasInitialMessage: surface !== 'new_chat_button',
  })),
  hashAgentName: vi.fn(async () => 'agent-hash'),
  hashAgentNameSync: vi.fn(() => 'agent-hash'),
}));

vi.mock('@/api/tauriClient', () => ({
  stopTabSidecar: vi.fn(async () => undefined),
  setAppActiveCorrelation: vi.fn(),
  startGlobalSidecar: vi.fn(async () => undefined),
  initGlobalSidecarReadyPromise: vi.fn(),
  markGlobalSidecarReady: vi.fn(),
  getGlobalServerUrl: vi.fn(async () => 'http://127.0.0.1:31415'),
  getSessionActivation: vi.fn(async () => null),
  updateSessionTab: vi.fn(async () => undefined),
  ensureSessionSidecar: mocks.ensureSessionSidecar,
  releaseTabSession: mocks.releaseTabSession,
  activateSession: vi.fn(async () => undefined),
  reconcileSessionTabActivation: mocks.reconcileSessionTabActivation,
  upgradeSessionId: mocks.upgradeSessionId,
  getSessionPort: vi.fn(async () => null),
  getTabServerUrl: vi.fn(async () => 'http://127.0.0.1:31417'),
  sessionSidecarFetch: vi.fn(),
  isTauri: () => false,
  resetTabServerUrlCache: vi.fn(),
  setActiveCorrelation: vi.fn(),
  hasSessionSidecar: mocks.hasSessionSidecar,
  getSessionGeneration: mocks.getSessionGeneration,
  stopSseProxy: vi.fn(async () => undefined),
  startBackgroundCompletion: mocks.startBackgroundCompletion,
  startBackgroundCompletionForDeletion: mocks.startBackgroundCompletion,
  cancelBackgroundCompletion: vi.fn(async () => undefined),
  updateGlobalServerUrl: vi.fn(),
  canRestoreSession: vi.fn(async () => true),
  getUserSchedulerLifecycleSnapshot: vi.fn(async () => ({ runningTaskCount: 0, deleteProtectedSessionIds: [] })),
  querySessionHasPersistentOwners: mocks.querySessionHasPersistentOwners,
  sessionHasPersistentOwners: mocks.sessionHasPersistentOwners,
}));

vi.mock('@/api/apiFetch', () => ({
  apiGetJson: vi.fn(async () => ({ success: true })),
  apiPostJson: vi.fn(async () => ({ success: true, items: [] })),
}));

vi.mock('@/api/cronTaskClient', () => ({
  getAllCronTasks: vi.fn(async () => []),
  getBackgroundSessions: vi.fn(async () => []),
  getUnmigratedLegacyCronTasks: vi.fn(async () => []),
  getTabCronTask: vi.fn(async () => null),
  updateCronTaskTab: vi.fn(async () => undefined),
  createCronTask: vi.fn(),
  startCronTask: vi.fn(),
}));

vi.mock('@/api/sessionClient', () => ({
  createSession: vi.fn(async () => ({
    id: 'prepared-session',
    agentDir: mocks.projectB.path,
    title: 'Prepared',
    createdAt: '2026-11-30T00:00:00.000Z',
    lastActiveAt: '2026-11-30T00:00:00.000Z',
  })),
  deleteSession: vi.fn(async () => ({ deleted: true as const })),
  getSessions: vi.fn(async () => []),
  updateSession: vi.fn(async () => undefined),
}));

vi.mock('@/api/taskCenter', () => ({
  recordGet: vi.fn(async () => null),
}));

vi.mock('@/api/recording', () => ({
  recordingSnapshot: vi.fn(async () => null),
  recordingStart: vi.fn(),
  recordingStop: vi.fn(),
}));

vi.mock('@/components/ChatBootOverlay', () => ({
  default: () => <div data-testid="chat-boot-overlay" />,
}));

vi.mock('@/components/ConfirmDialog', () => ({
  default: () => <div data-testid="confirm-dialog" />,
}));

vi.mock('@/components/BugReportOverlay', () => ({
  default: () => <div data-testid="bug-report-overlay" />,
}));

vi.mock('@/components/CustomTitleBar', () => ({
  default: ({ children }: { children?: React.ReactNode }) => <div data-testid="titlebar">{children}</div>,
}));

vi.mock('@/components/LinkContextMenuProvider', () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/context/ImagePreviewContext', () => ({
  useImagePreview: () => ({ openPreview: vi.fn() }),
}));

vi.mock('@/components/global-sidebar/GlobalSidebar', () => ({
  default: function MockGlobalSidebar(props: Record<string, unknown>) {
    mocks.sidebarProps.push(props);
    const onNewTab = props.onNewTab as (() => void) | undefined;
    const onOpenSettings = props.onOpenSettings as (() => void) | undefined;
    const onOpenKnowledge = props.onOpenKnowledge as (() => void) | undefined;
    const onOpenWorkspace = props.onOpenWorkspace as (
      (
        project: typeof mocks.projectA,
        initialMessage?: InitialMessage,
        entryIntent?: 'open_workspace' | 'workspace_init',
      ) => Promise<boolean>
    ) | undefined;
    const onOpenSession = props.onOpenSession as (
      (
        session: {
          id: string;
          agentDir: string;
          title: string;
          createdAt: string;
          lastActiveAt: string;
        },
        project: typeof mocks.projectA,
      ) => Promise<boolean>
    ) | undefined;
    const onNewTaskInWorkspace = props.onNewTaskInWorkspace as (
      (project: typeof mocks.projectA) => Promise<boolean> | boolean
    ) | undefined;

    // Project row's "在此项目创建新任务" calls onNewTaskInWorkspace when wired,
    // falling back to the legacy onOpenWorkspace path before the fix.
    const triggerProjectNewTask = (project: typeof mocks.projectA) => {
      if (onNewTaskInWorkspace) {
        void onNewTaskInWorkspace(project);
      } else {
        void onOpenWorkspace?.(project);
      }
    };

    return (
      <aside data-testid="global-sidebar">
        <button data-testid="sidebar-new-chat" onClick={() => onNewTab?.()}>new-chat</button>
        <button data-testid="sidebar-settings" onClick={() => onOpenSettings?.()}>settings</button>
        <button data-testid="sidebar-knowledge" onClick={() => onOpenKnowledge?.()}>knowledge</button>
        <button
          data-testid="sidebar-project-a-new-task"
          onClick={() => triggerProjectNewTask(mocks.projectA)}
        >
          project-a-new-task
        </button>
        <button
          data-testid="sidebar-project-b-new-task"
          onClick={() => triggerProjectNewTask(mocks.projectB)}
        >
          project-b-new-task
        </button>
        <button
          data-testid="sidebar-project-b-init"
          onClick={() => {
            void onOpenWorkspace?.(mocks.projectB, { text: '/init' }, 'workspace_init');
          }}
        >
          project-b-init
        </button>
        <button
          data-testid="sidebar-open-session"
          onClick={() => {
            void onOpenSession?.(
              {
                id: 'real-session-1',
                agentDir: mocks.projectA.path,
                title: 'Existing Session',
                createdAt: '2026-11-30T00:00:00.000Z',
                lastActiveAt: '2026-11-30T00:00:00.000Z',
              },
              mocks.projectA,
            );
          }}
        >
          open-session
        </button>
      </aside>
    );
  },
}));

vi.mock('@/components/Toast', () => ({
  ToastProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useToast: () => mocks.toast,
  useToastOptional: () => mocks.toast,
}));

vi.mock('@/config/configService', () => ({
  getAllMcpServers: vi.fn(async () => []),
  getEnabledMcpServerIds: vi.fn(async () => []),
  isImageUnderstandingSelectionAvailable: vi.fn(() => false),
  isProviderAvailable: vi.fn(() => true),
  loadAppConfig: vi.fn(async () => ({ agents: [mocks.agentA, mocks.agentB] })),
  loadConfig: vi.fn(async () => ({
    defaultWorkspacePath: mocks.projectA.path,
    defaultPermissionMode: 'auto',
    defaultProviderId: mocks.provider.id,
    agents: [mocks.agentA, mocks.agentB],
  })),
  loadProjects: vi.fn(async () => [mocks.projectA, mocks.projectB]),
  pairBuiltinSelection: vi.fn(),
  resolveProvider: vi.fn(() => mocks.provider),
}));

vi.mock('@/config/services/agentConfigService', () => ({
  getAgentById: vi.fn((_config: unknown, agentId: string) =>
    agentId === mocks.agentB.id ? mocks.agentB : mocks.agentA,
  ),
  getProjectAgent: vi.fn((_config: unknown, project: { agentId?: string }) =>
    project.agentId === mocks.agentB.id ? mocks.agentB : mocks.agentA,
  ),
  patchAgentConfig: vi.fn(async () => undefined),
  patchAgentProjectConfig: vi.fn(async () => undefined),
}));

vi.mock('@/config/services/providerService', () => ({
  resolveAvailableDefaultModel: vi.fn(() => ({ provider: mocks.provider, model: 'mimo-v2.5-pro' })),
}));

vi.mock('@/context/TabProvider', () => {
  const TabProvider = ({
    children,
    tabId,
    agentDir,
    sessionId,
  }: {
    children: React.ReactNode;
    tabId: string;
    agentDir: string;
    sessionId: string | null;
  }) => (
    <div
      data-testid="chat-tab-provider"
      data-tab-id={tabId}
      data-agent-dir={agentDir}
      data-session-id={sessionId ?? ''}
    >
      {children}
    </div>
  );
  return { default: TabProvider, TabProvider };
});

vi.mock('@/hooks/useBrowserResourceReady', () => ({
  useBrowserResourceReady: () => false,
}));

vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: {
      defaultWorkspacePath: mocks.projectA.path,
      defaultPermissionMode: 'auto',
      defaultProviderId: mocks.provider.id,
      agents: [mocks.agentA, mocks.agentB],
      plugins: [],
      enabledPlugins: {},
      enabledOfficialToolIds: [],
      officialToolSettings: {},
    },
    projects: [mocks.projectA, mocks.projectB],
    providers: [mocks.provider],
    isLoading: false,
    error: null,
    apiKeys: { 'provider-1': 'key' },
    providerVerifyStatus: { 'provider-1': { status: 'valid' } },
    addProject: vi.fn(),
    patchProject: vi.fn(async () => undefined),
    touchProject: vi.fn(async () => undefined),
    refreshProviders: vi.fn(),
    updateConfig: vi.fn(async () => undefined),
    refreshConfig: vi.fn(async () => undefined),
  }),
  useConfigActions: () => ({
    patchProject: vi.fn(async () => undefined),
    refreshConfig: vi.fn(async () => undefined),
  }),
  useConfigData: () => ({
    config: {
      defaultWorkspacePath: mocks.projectA.path,
      defaultPermissionMode: 'auto',
      defaultProviderId: mocks.provider.id,
      agents: [mocks.agentA, mocks.agentB],
    },
    projects: [mocks.projectA, mocks.projectB],
    providers: [mocks.provider],
    apiKeys: { 'provider-1': 'key' },
    providerVerifyStatus: { 'provider-1': { status: 'valid' } },
  }),
}));

vi.mock('@/hooks/useFileDropZone', () => ({
  useFileDropZone: () => ({
    isDragActive: false,
    dragHandlers: {},
    resetDragState: vi.fn(),
  }),
}));

vi.mock('@/hooks/useTauriFileDrop', () => ({
  useTauriFileDrop: () => ({
    isDragging: false,
    activeZoneId: null,
    registerZone: vi.fn(),
    unregisterZone: vi.fn(),
  }),
}));

vi.mock('@/hooks/useRuntimeDetections', () => ({
  useRuntimeDetections: () => ({
    detections: {
      dsh: { readiness: 'ready' },
      'claude-code': { installed: false },
      codex: { installed: false },
      antigravity: { installed: false },
    },
    detecting: false,
    detectionFailed: false,
    retry: vi.fn(),
  }),
}));

vi.mock('@/hooks/useRuntimeModelCatalog', () => ({
  useRuntimeModelCatalog: () => ({
    models: [],
    loading: false,
    error: null,
    retry: vi.fn(),
  }),
}));

vi.mock('@/hooks/useUpdater', () => ({
  useUpdater: () => ({
    updateReady: false,
    updateVersion: null,
    updateChecking: false,
    updateDownloading: false,
    updateInstalling: false,
    updatePreparing: false,
    checkForUpdate: vi.fn(async () => 'up-to-date'),
    restartAndUpdate: vi.fn(async () => undefined),
  }),
}));

vi.mock('@/hooks/useWindowPresentation', () => ({
  useWindowPresentation: () => ({ isFullscreen: false, isFocused: true }),
}));

vi.mock('@/config/useConfigData', () => ({
  useConfigData: () => ({
    config: {
      defaultWorkspacePath: mocks.projectA.path,
      defaultPermissionMode: 'auto',
      defaultProviderId: mocks.provider.id,
      agents: [mocks.agentA, mocks.agentB],
      plugins: [],
      enabledPlugins: {},
      enabledOfficialToolIds: [],
      officialToolSettings: {},
    },
    projects: [mocks.projectA, mocks.projectB],
    providers: [mocks.provider],
    isLoading: false,
    error: null,
    apiKeys: { 'provider-1': 'key' },
    providerVerifyStatus: { 'provider-1': { status: 'valid' } },
  }),
}));

vi.mock('@/features/agent-network/store', () => ({
  startAgentNetworkStore: () => () => undefined,
  useAgentNetworkSnapshot: () => ({ devices: [], connections: [] }),
  useAgentNetworkDirectoryVersion: () => 0,
}));

vi.mock('@/hooks/taskCenterStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/taskCenterStore')>();
  return {
    ...actual,
    ensureWorkspaceSessions: vi.fn(),
    markBackgroundSessionCompleted: vi.fn(),
    refresh: vi.fn(async () => undefined),
    registerPassiveWorkspaceSessionDemand: vi.fn(() => () => undefined),
    setSidebarWorkspaceSessionDemand: vi.fn(),
    subscribe: vi.fn(() => () => undefined),
    subscribePassive: vi.fn(() => () => undefined),
  };
});

vi.mock('@/utils/frontendLogger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/frontendLogger')>();
  return {
    ...actual,
    setAppActiveTabId: vi.fn(),
    forceFlushLogs: vi.fn(),
    clearLogServerUrl: vi.fn(),
  };
});

vi.mock('@/utils/perfMark', () => ({
  perfMark: vi.fn(),
}));

vi.mock('@/utils/runtimeProviderProjection', () => ({
  describeExecutionRuntime: vi.fn(() => ({ runtime: 'builtin' })),
  isProviderModelCompatibleWithRuntime: vi.fn(() => true),
  projectProvidersForRuntime: vi.fn((providers: unknown[]) => providers),
  // A picked Model Picker item owns its Runtime; this suite only uses ordinary
  // Providers, so the Integrated Runtime is the real executor.
  resolveModelPickerRuntimeIdentity: vi.fn(() => ({ runtime: 'builtin' })),
  carrierRuntimeForModelPickerIdentity: vi.fn(() => 'builtin'),
}));

vi.mock('@/utils/optionResolve', () => ({
  resolveBuiltinPermissionMode: vi.fn(() => 'auto'),
  resolveLauncherProvider: vi.fn(() => mocks.provider),
}));

vi.mock('@/utils/openTabsPersistence', () => ({
  loadPersistedOpenTabs: vi.fn(() => null),
  savePersistedOpenTabs: vi.fn(),
  clearPersistedOpenTabs: vi.fn(),
  loadPersistedLiveLayout: vi.fn(() => null),
  loadPersistedRestoreCandidate: vi.fn(() => null),
  savePersistedLiveLayout: vi.fn(),
  savePersistedRestoreCandidate: vi.fn(),
  clearPersistedRestoreCandidate: vi.fn(),
  hasPersistedLiveLayout: vi.fn(() => false),
  readUpdateHandoff: vi.fn(async () => null),
}));

vi.mock('@/features/knowledge/KnowledgeHome', () => ({
  default: () => <div data-testid="knowledge-home">knowledge-home</div>,
}));

vi.mock('@/pages/Chat', () => ({
  default: function MockChat({
    agentDir,
    initialMessage,
  }: {
    agentDir: string;
    initialMessage?: InitialMessage;
  }) {
    return (
      <div data-testid="chat-page" data-agent-dir={agentDir} data-initial-text={initialMessage?.text ?? ''}>
        chat-page
      </div>
    );
  },
}));

vi.mock('@/pages/Settings', () => ({
  default: () => <div data-testid="settings-page">settings-page</div>,
}));

vi.mock('@/components/chat-input/hooks/useInputHistory', () => ({
  useInputHistory: () => ({
    record: vi.fn(),
    handleHistoryKeyDown: () => false,
    resetNavigation: vi.fn(),
  }),
}));

vi.mock('@/components/chat-input/hooks/useSlashCommands', () => ({
  useSlashCommands: () => ({
    showMenu: false,
    items: [],
    selectedIndex: 0,
    handleKeyDown: () => false,
    selectItem: vi.fn(),
    closeMenu: vi.fn(),
  }),
}));

vi.mock('@/components/chat-input/hooks/useFileMention', () => ({
  useFileMention: () => ({
    showMenu: false,
    items: [],
    selectedIndex: 0,
    loading: false,
    handleKeyDown: () => false,
    selectItem: vi.fn(),
    closeMenu: vi.fn(),
  }),
}));

vi.mock('@/components/chat-input/hooks/useAgentMention', () => ({
  useAgentMention: () => ({
    showMenu: false,
    items: [],
    selectedIndex: 0,
    handleKeyDown: () => false,
    selectItem: vi.fn(),
    closeMenu: vi.fn(),
  }),
}));

vi.mock('@/components/chat-input/hooks/useImageAttachment', () => ({
  useImageAttachment: () => ({
    images: [],
    setImages: vi.fn(),
    addImageFiles: vi.fn(),
    addImagePaths: vi.fn(),
    removeImage: vi.fn(),
    clearImages: vi.fn(),
    pasteHandler: vi.fn(),
  }),
}));

vi.mock('@/components/chat-input/hooks/useAttachmentDrop', () => ({
  useAttachmentDrop: () => ({
    isDraggingOver: false,
    handleDragOver: vi.fn(),
    handleDragLeave: vi.fn(),
    handleDrop: vi.fn(),
    processDroppedFiles: vi.fn(),
    processDroppedFilePaths: vi.fn(),
  }),
}));

import App from './App';

function latestSidebarProps() {
  return mocks.sidebarProps[mocks.sidebarProps.length - 1] as {
    activeTab: Tab | undefined;
    activeWorkspacePath: string | null;
  };
}

describe('App project row new-task routing', () => {
  afterEach(() => {
    cleanup();
    clearAllComposerDrafts();
    vi.clearAllMocks();
    mocks.sidebarProps.length = 0;
  });

  it('opens Launcher with the clicked project selected without calling handleLaunchProject or creating a pending Chat', async () => {
    renderWithTheme(<App />);
    await waitFor(() => expect(screen.getByRole('textbox')).toBeInTheDocument());

    // Leave Launcher for Settings so the single-page shell closes the Launcher tab.
    fireEvent.click(screen.getByTestId('sidebar-settings'));
    await waitFor(() => expect(screen.getByTestId('settings-page')).toBeInTheDocument());

    // Click project B's "在此项目创建新任务" icon.
    fireEvent.click(screen.getByTestId('sidebar-project-b-new-task'));

    await waitFor(() => {
      const { activeTab, activeWorkspacePath } = latestSidebarProps();
      expect(activeTab?.view).toBe('launcher');
      expect(activeTab?.view === 'launcher' ? activeTab.launcherWorkspacePath : null).toBe(mocks.projectB.path);
      expect(activeWorkspacePath).toBe(mocks.projectB.path);
    });
    // Deferred mount must reveal the Launcher composer without creating a Chat or booting a Sidecar.
    await waitFor(() => expect(screen.getByRole('textbox')).toBeInTheDocument());
    expect(screen.queryByTestId('chat-page')).not.toBeInTheDocument();
    expect(mocks.ensureSessionSidecar).not.toHaveBeenCalled();
  });

  it('keeps /init (workspace_init + initialMessage) launching directly into Chat', async () => {
    renderWithTheme(<App />);
    await waitFor(() => expect(screen.getByRole('textbox')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('sidebar-project-b-init'));

    await waitFor(() => {
      expect(screen.getByTestId('chat-tab-provider')).toHaveAttribute('data-agent-dir', mocks.projectB.path);
      expect(screen.getByTestId('chat-page')).toHaveAttribute('data-initial-text', '/init');
    });
    expect(mocks.ensureSessionSidecar).toHaveBeenCalledTimes(1);
  });

  it('switches the selected project on an already-mounted Launcher while keeping draft text and clearing workspace refs', async () => {
    renderWithTheme(<App />);
    const textarea = await screen.findByRole('textbox');
    await waitFor(() => expect(latestSidebarProps().activeWorkspacePath).toBe(mocks.projectA.path));

    fireEvent.change(textarea, {
      target: { value: '保留草稿 @agenteam_files/spec.md 正文继续' },
    });

    fireEvent.click(screen.getByTestId('sidebar-project-b-new-task'));

    await waitFor(() => expect(latestSidebarProps().activeWorkspacePath).toBe(mocks.projectB.path));
    await waitFor(() => {
      expect(screen.getByRole('textbox')).toHaveValue('保留草稿 正文继续');
    });
    expect(mocks.toast.info).toHaveBeenCalled();
    expect(screen.queryByTestId('chat-page')).not.toBeInTheDocument();
    expect(mocks.ensureSessionSidecar).not.toHaveBeenCalled();
  });

  it('switches Launcher from knowledge mode back to chat mode when clicking a project new-task icon', async () => {
    renderWithTheme(<App />);
    await waitFor(() => expect(screen.getByRole('textbox')).toBeInTheDocument());

    // Switch Launcher into knowledge mode via the sidebar Knowledge entry (top toggle is removed).
    expect(screen.queryByRole('tab', { name: /知识库|Knowledge/i })).toBeNull();
    fireEvent.click(screen.getByTestId('sidebar-knowledge'));
    await waitFor(() => expect(screen.getByTestId('knowledge-home')).toBeInTheDocument());
    await waitFor(() => {
      const { activeTab } = latestSidebarProps();
      expect(activeTab?.view === 'launcher' ? activeTab.launcherMode : null).toBe('knowledge');
    });

    // Click project B's new-task icon.
    fireEvent.click(screen.getByTestId('sidebar-project-b-new-task'));

    await waitFor(() => {
      expect(screen.queryByTestId('knowledge-home')).not.toBeInTheDocument();
      expect(latestSidebarProps().activeWorkspacePath).toBe(mocks.projectB.path);
    });
    expect(screen.getByRole('textbox')).toBeVisible();
  });

  it('B4: restores draft saved under project A when returning via project B new-task icon after visiting Chat, stripping A refs with toast', async () => {
    renderWithTheme(<App />);
    const textarea = await screen.findByRole('textbox');
    await waitFor(() => expect(latestSidebarProps().activeWorkspacePath).toBe(mocks.projectA.path));

    // Type a draft with a workspace-bound reference under project A.
    fireEvent.change(textarea, {
      target: { value: '跨页恢复 @agenteam_files/a.txt 正文保留' },
    });

    // Leave Launcher for a Chat page (single-page shell unmounts Launcher and persists the draft with workspacePath A).
    fireEvent.click(screen.getByTestId('sidebar-open-session'));
    await waitFor(() => expect(screen.getByTestId('chat-page')).toBeInTheDocument());
    mocks.toast.info.mockClear();

    // Now click project B's new-task icon to open a fresh Launcher directly bound to project B.
    await act(async () => {
      fireEvent.click(screen.getByTestId('sidebar-project-b-new-task'));
    });

    await waitFor(() => expect(latestSidebarProps().activeWorkspacePath).toBe(mocks.projectB.path));
    await waitFor(() => {
      expect(screen.getByRole('textbox')).toHaveValue('跨页恢复 正文保留');
    });
    expect(mocks.toast.info).toHaveBeenCalled();
  });
});
