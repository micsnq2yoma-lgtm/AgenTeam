import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  forwardRef,
  useContext,
  useImperativeHandle,
  useLayoutEffect,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { UseConfigResult } from "@/hooks/useConfig";
import type { DirectoryPanelHandle, DirectoryPanelProps } from "@/components/DirectoryPanel";
import type SimpleChatInput from "@/components/SimpleChatInput";
import type { SessionMetadata } from "@/api/sessionClient";
import type { TabContextValue } from "@/context/TabContext";
import type { InitialMessage } from "@/types/tab";
import type { RuntimeSource, RuntimeType } from "../../shared/types/runtime";

const mocks = vi.hoisted(() => ({
  inlineWorkspace: false,
  config: {} as UseConfigResult,
  realPicker: false,
  input: null as ComponentProps<typeof SimpleChatInput> | null,
  onRetryMessage: null as ((assistantMessageId: string) => void) | null,
  publishMetadata: null as TabContextValue["setSessionMeta"] | null,
  send: vi.fn<TabContextValue["sendMessage"]>(async () => true),
  get: vi.fn(),
  post: vi.fn<TabContextValue["apiPost"]>(
    async <T,>() => ({ success: true }) as T,
  ),
  patchSession: vi.fn(),
  createSession: vi.fn(async (_agentDir: string, runtime: string, _opts?: unknown) => ({
    id: "session-born",
    title: `${runtime} session`,
    runtime,
  })),
  deleteSession: vi.fn(async () => undefined),
  patchProject: vi.fn(async () => undefined),
  toast: { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() },
  noop: vi.fn(),
  capabilities: {
    enabledSkills: [],
    enabledCommands: [],
    globalSkillFolderNames: [],
    loadSkillsAndCommands: vi.fn(),
  },
  cron: {
    state: { isEnabled: false, task: null, config: null, isExecuting: false },
  },
  goal: { state: { goal: null, isExecuting: false } },
  files: { isAvailable: false },
}));

// Keep Chat, its selection/projection helpers and persistence orchestration real.
// Only peripheral UI and external owners are replaced; assertions inspect Chat's
// actual send callback and the picker props wired to its user-action handlers.
vi.mock("@/hooks/useConfig", () => ({ useConfig: () => mocks.config }));
vi.mock("@/api/sessionClient", () => ({
  updateSession: mocks.patchSession,
  createSession: mocks.createSession,
  deleteSession: mocks.deleteSession,
}));
vi.mock("@/analytics", () => ({ track: vi.fn() }));
vi.mock("@/components/Toast", () => ({ useToast: () => mocks.toast }));
vi.mock("@/context/FileActionContext", () => ({
  FileActionProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => ({
    builtin: { installed: true },
    dsh: { installed: true, readiness: "ready" },
    codex: { installed: true },
    antigravity: { installed: true },
    "claude-code": { installed: true },
  })),
}));
vi.mock("@/hooks/useBrowserResourceReady", () => ({
  useBrowserResourceReady: () => false,
}));
vi.mock("@/hooks/useWorkspaceFileService", () => ({
  useWorkspaceFileService: () => mocks.files,
}));
vi.mock("@/hooks/useWorkspaceChangeSignal", () => ({
  useWorkspaceChangeSignal: () => 0,
}));
vi.mock("@/hooks/useProjectCapabilities", () => ({
  useProjectCapabilities: () => mocks.capabilities,
}));
vi.mock("@/hooks/useCronTask", () => ({ useCronTask: () => mocks.cron }));
vi.mock("@/hooks/useSessionGoal", () => ({ useSessionGoal: () => mocks.goal }));
vi.mock("@/hooks/useSessionCronRestore", () => ({
  useSessionCronRestore: vi.fn(),
}));
vi.mock("@/hooks/useAgentStatuses", () => ({
  useAgentStatuses: () => ({ statuses: {} }),
}));
vi.mock("@/hooks/useTaskCenterData", () => ({
  usePassiveSessionMetadata: () => null,
}));
vi.mock("@/hooks/useTauriFileDrop", () => ({
  useTauriFileDrop: () => ({
    registerZone: mocks.noop,
    unregisterZone: mocks.noop,
  }),
}));
vi.mock("@/hooks/useChatWorkspaceLayout", () => ({
  useChatWorkspaceLayout: () => ({
    ready: true,
    workspacePanelMode: mocks.inlineWorkspace ? "inline" : "overlay",
  }),
}));
vi.mock("@/config/configService", async (original) => ({
  ...(await original<typeof import("@/config/configService")>()),
  getAllMcpServers: vi.fn(async () => []),
  getEnabledMcpServerIds: vi.fn(async () => []),
}));

vi.mock("@/config/useConfigData", () => ({ useConfigData: () => mocks.config }));
vi.mock("@/components/SimpleChatInput", async (importOriginal) => {
  const { default: Composer } = await importOriginal<typeof import("@/components/SimpleChatInput")>();
  const MockSimpleChatInput = forwardRef<
    import("@/components/SimpleChatInput").SimpleChatInputHandle,
    ComponentProps<typeof SimpleChatInput>
  >(function MockSimpleChatInput(props, ref) {
    useLayoutEffect(() => {
      mocks.input = props;
    });
    if (mocks.realPicker) return <ImagePreviewProvider><Composer {...props} ref={ref} /></ImagePreviewProvider>;
    return (
      <div>
        <output data-testid="model">{props.selectedModel}</output>
        <output data-testid="provider">{props.provider?.id}</output>
        <output data-testid="permission">{props.permissionMode}</output>
        <button onClick={() => void props.onSend("follow-up")}>Send</button>
      </div>
    );
  });
  return { default: MockSimpleChatInput };
});
const desktop = vi.hoisted(() => ({
  isMaximized: vi.fn(async () => false),
  isFullscreen: vi.fn(async () => false),
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => desktop }));

vi.mock("@/components/DirectoryPanel", () => ({
  default: forwardRef<
    Pick<DirectoryPanelHandle, "openView">,
    Pick<DirectoryPanelProps, "onCollapse" | "isOverlay" | "onOpenTerminal" | "onOpenBrowser">
  >(function MockDirectoryPanel({ onCollapse, isOverlay, onOpenTerminal, onOpenBrowser }, ref) {
    const [view, setView] = useState("files");
    useImperativeHandle(ref, () => ({ openView: setView }), []);
    return (
      <div data-testid="directory-panel" data-view={view}>
        <button data-overlay={isOverlay} onClick={onCollapse}>Close workspace</button>
        <button onClick={onOpenTerminal}>Panel terminal</button>
        <button onClick={onOpenBrowser}>Panel browser</button>
      </div>
    );
  }),
}));
vi.mock("@/components/TerminalPanel", () => ({
  TerminalPanel: ({ onTerminalCreated }: { onTerminalCreated: (id: string) => void }) => (
    <button data-testid="terminal-panel" onClick={() => onTerminalCreated("pty-1")}>Start pty</button>
  ),
}));
vi.mock("@/components/BrowserPanel", () => ({
  default: () => <div data-testid="browser-panel" />,
}));
vi.mock("@/components/MessageList", () => ({
  default: ({ onRetry }: { onRetry?: (assistantMessageId: string) => void }) => {
    mocks.onRetryMessage = onRetry ?? null;
    return null;
  },
}));
vi.mock("@/components/SessionHistoryDropdown", () => ({ default: () => null }));
vi.mock("@/components/SessionSurfaceTags", () => ({ default: () => null }));
vi.mock("@/components/SessionMenuButton", () => ({ default: () => null }));
vi.mock("@/components/session-tags/UserTagPills", () => ({
  default: () => null,
}));
vi.mock("@/components/agent-status/AgentStatusPanel", () => ({
  default: () => null,
}));
vi.mock("@/components/ContextUsageIndicator", () => ({ default: () => null }));
vi.mock("@/components/ChatBootOverlay", () => ({ default: () => null }));
vi.mock("@/components/chat/QueryNavigator", () => ({ default: () => null }));
vi.mock("@/components/ChatSearchPanel", () => ({ default: () => null }));
vi.mock("@/components/SelectionCommentMenu", () => ({ default: () => null }));
vi.mock("@/components/TerminalReasonBanner", () => ({ default: () => null }));
vi.mock("@/components/RuntimeDiagnosticsBanner", () => ({
  default: () => null,
}));
vi.mock("@/components/UnifiedLogsPanel", () => ({
  UnifiedLogsPanel: () => null,
}));
vi.mock("@/components/WorkspaceConfigPanel", () => ({
  default: () => <div data-testid="team-settings" />,
}));
vi.mock("@/components/cron/CronTaskSettingsModal", () => ({
  default: () => null,
  GOAL_SLASH_PRESET: {},
}));
vi.mock("@/components/scheduled-tasks/CronTaskCard", () => ({
  default: () => null,
}));
vi.mock("@/components/CronTaskDetailPanel", () => ({ default: () => null }));

import Chat from "./Chat";
import { ImagePreviewProvider } from "@/context/ImagePreviewContext";
import { TabActiveContext, TabContext } from "@/context/TabContext";
import {
  DEFAULT_CONFIG,
  MANAGED_CODEX_PROVIDER,
  type Provider,
} from "@/config/types";
import { createRuntimeBackedProviderIdentity } from "../../shared/providerExecution";
import { CLAUDE_CODE_CLI_PROVIDER_ID } from "../../shared/executionTarget";

const chosenModel = "gpt-6.1-sol";
const laterModel = "gpt-6.1";
const identity = createRuntimeBackedProviderIdentity({
  providerId: "codex-sub",
  model: chosenModel,
});
const managedProvider: Provider = {
  ...MANAGED_CODEX_PROVIDER,
  primaryModel: chosenModel,
  runtimeReady: true,
  models: [chosenModel, laterModel].map((model) => ({
    model,
    modelName: model,
    modelSeries: "gpt",
  })),
};
const apiProvider: Provider = {
  id: "old-api",
  name: "API",
  vendor: "Test",
  cloudProvider: "Test",
  type: "api",
  isBuiltin: false,
  config: { baseUrl: "https://example.invalid" },
  apiProtocol: "openai",
  primaryModel: "mimo-v2.5",
  models: ["mimo-v2.5", "explicit-api-model"].map((model) => ({
    model,
    modelName: model,
    modelSeries: "test",
  })),
};

function ownedMetadata(model = chosenModel): SessionMetadata {
  return {
    id: "session-selection",
    agentDir: "/workspace",
    title: "Selection",
    createdAt: "2026-11-02T00:00:00Z",
    lastActiveAt: "2026-11-02T00:00:00Z",
    runtime: "codex",
    runtimeSource: "managed-provider",
    configSnapshotAt: "2026-11-02T00:00:00Z",
    providerId: "codex-sub",
    providerExecutionIdentity: { ...identity, model },
    model,
    permissionMode: "auto-edit",
  } as SessionMetadata;
}

function Harness({
  active = true,
  runtime = "codex",
  source = "managed-provider",
  metadata = null,
  connected = true,
  sessionId = "session-selection",
  agentDir = "/workspace",
  agentError = null,
  sessionState,
  isLoading,
  queuedMessages,
  messages,
  ...props
}: Partial<ComponentProps<typeof Chat>> & {
  active?: boolean;
  runtime?: RuntimeType;
  source?: RuntimeSource | null;
  metadata?: SessionMetadata | null;
  connected?: boolean;
  sessionId?: string;
  agentDir?: string;
  agentError?: string | null;
  sessionState?: TabContextValue["sessionState"];
  isLoading?: boolean;
  queuedMessages?: TabContextValue["queuedMessages"];
  messages?: TabContextValue["messages"];
}) {
  const defaults = useContext(TabContext);
  const [sessionMeta, setSessionMeta] = useState(metadata);
  useLayoutEffect(() => {
    mocks.publishMetadata = setSessionMeta;
  }, [setSessionMeta]);
  return (
    <TabActiveContext.Provider value={active}>
      <TabContext.Provider
        value={{
          ...defaults,
          tabId: "tab-selection",
          agentDir,
          sessionId,
          sessionRuntime: runtime,
          sessionRuntimeSource: source,
          agentError,
          sessionMeta,
          setSessionMeta,
          ...(sessionState !== undefined ? { sessionState } : {}),
          ...(isLoading !== undefined ? { isLoading } : {}),
          ...(queuedMessages !== undefined ? { queuedMessages } : {}),
          ...(messages !== undefined ? { messages, getMessages: () => messages } : {}),
          isConnected: connected,
          sendMessage: mocks.send,
          apiGet: mocks.get,
          apiPost: mocks.post as TabContextValue["apiPost"],
        }}
      >
        <Chat
          windowPresentation={{ surfaceAvailable: true, generation: 0 }}
          sidecarConfigDisposition="pending"
          {...props}
        />
      </TabContext.Provider>
    </TabActiveContext.Provider>
  );
}

function launchMessage(): InitialMessage {
  return {
    text: "feedback",
    providerExecutionIdentity: identity,
    runtimeModel: chosenModel,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.inlineWorkspace = false;
  mocks.input = null;
  mocks.onRetryMessage = null;
  mocks.realPicker = false;
  mocks.publishMetadata = null;
  mocks.config = {
    config: { ...DEFAULT_CONFIG },
    projects: [
      {
        id: "workspace",
        path: "/workspace",
        name: "Workspace",
        providerId: "old-api",
        model: "mimo-v2.5",
      },
    ],
    providers: [apiProvider, managedProvider],
    apiKeys: { "old-api": "test-only" },
    providerVerifyStatus: {
      "codex-sub": { status: "valid", verifiedAt: "2026-11-02T00:00:00Z" },
    },
    patchProject: mocks.patchProject,
    refreshProviderData: vi.fn().mockResolvedValue(undefined),
    refreshProviders: mocks.noop,
    refreshConfig: mocks.noop,
  } as unknown as UseConfigResult;
  mocks.get.mockImplementation(async (path: string) => {
    if (path === "/api/session/config")
      return {
        success: true,
        runtime: "codex",
        runtimeSource: "managed-provider",
        providerExecutionIdentity: identity,
        providerId: "codex-sub",
        model: chosenModel,
        permissionMode: "suggest",
        reasoningEffort: "default",
      };
    return { success: true, models: [], agents: {} };
  });
  mocks.patchSession.mockImplementation(
    async (_id: string, patch: Partial<SessionMetadata>) => ({
      ...ownedMetadata(),
      ...patch,
      configSnapshotAt: "2026-11-02T00:00:01Z",
    }),
  );
});

describe("Chat execution selection (#685)", () => {
  it("isolates pending fast mode when the same tab switches sessions", async () => {
    const view = render(<Harness sessionId="pending-tab-first" />);
    await act(async () => {
      mocks.input?.onCodexFastModeChange?.(true);
    });
    await waitFor(() => expect(mocks.input?.codexFastMode).toBe(true));
    view.rerender(<Harness sessionId="pending-tab-first" agentDir="/other-agent" />);
    expect(mocks.input?.codexFastMode).toBeFalsy();
    view.rerender(<Harness sessionId="pending-tab-second" />);
    expect(mocks.input?.codexFastMode).toBeFalsy();
    // New conversations in the same tab reuse its pending ID.
    view.rerender(<Harness sessionId="pending-tab-first" />);
    expect(mocks.input?.codexFastMode).toBeFalsy();
  });

  it("opens the new-session confirmation dialog instead of polluting a Codex session snapshot when picking a builtin API model", async () => {
    mocks.realPicker = true;
    render(<Harness metadata={ownedMetadata()} sidecarConfigDisposition="push" />);
    const trigger = await screen.findByTitle('切换模型');
    mocks.patchSession.mockClear();
    mocks.post.mockClear();
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole('button', { name: 'API' }));
    fireEvent.click(screen.getByTitle('explicit-api-model'));
    const stagedEffortBtn = document.querySelector<HTMLButtonElement>(
      '[data-reasoning-column][data-reasoning-staged="true"] button[data-effort="default"]',
    );
    if (stagedEffortBtn) {
      fireEvent.click(stagedEffortBtn);
    }
    expect(await screen.findByRole('button', { name: '创建新会话' })).toBeVisible();
    expect(trigger).toHaveTextContent(chosenModel);
    expect(mocks.patchSession).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalledWith(
      '/api/session/active-target',
      expect.anything(),
    );
  });

  it("rebinds an empty Antigravity Session in place instead of asking, when the picked model belongs to another Runtime", async () => {
    const onContinueSessionInTab = vi.fn(async () => true);
    mocks.get.mockImplementation(async (path: string) => {
      if (path === "/api/session/config")
        return {
          success: true,
          runtime: "antigravity",
          runtimeSource: "system-cli",
          permissionMode: "default",
          reasoningEffort: "default",
        };
      return { success: true, models: [], agents: {} };
    });
    render(
      <Harness
        runtime="antigravity"
        source="system-cli"
        sessionId="session-empty"
        metadata={{
          id: "session-empty",
          agentDir: "/workspace",
          title: "New Chat",
          createdAt: "2026-11-02T00:00:00Z",
          lastActiveAt: "2026-11-02T00:00:00Z",
          runtime: "antigravity",
          runtimeSource: "system-cli",
          permissionMode: "default",
        } as SessionMetadata}
        onContinueSessionInTab={onContinueSessionInTab}
      />,
    );
    await waitFor(() => expect(mocks.input?.onProviderChange).toBeTypeOf("function"));
    await act(async () => {
      await mocks.input?.onProviderChange?.(CLAUDE_CODE_CLI_PROVIDER_ID, "claude-sonnet-4-5");
    });

    // The empty Session is replaced by a Claude Code birth and this Tab is rebound
    // to it: no confirmation dialog, and nothing is left half-open on failure.
    await waitFor(() => expect(onContinueSessionInTab).toHaveBeenCalledWith(
      "session-empty",
      "session-born",
      "/workspace",
      expect.any(String),
    ));
    expect(mocks.createSession).toHaveBeenCalledWith(
      "/workspace",
      "claude-code",
      expect.objectContaining({
        runtimeSource: "system-cli",
        model: "claude-sonnet-4-5",
      }),
    );
    expect(mocks.deleteSession).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "创建新会话" })).toBeNull();
  });

  it("rebinds a pending-tab Antigravity new chat in place when switching to Managed Codex (gpt-6-astra)", async () => {
    const onContinueSessionInTab = vi.fn(async () => true);
    mocks.get.mockImplementation(async (path: string) => {
      if (path === "/api/session/config")
        return {
          success: true,
          runtime: "antigravity",
          runtimeSource: "system-cli",
          permissionMode: "default",
          reasoningEffort: "default",
        };
      return { success: true, models: [], agents: {} };
    });
    render(
      <Harness
        runtime="antigravity"
        source="system-cli"
        sessionId="pending-tab-1796963772362-vl73j1"
        metadata={null}
        onContinueSessionInTab={onContinueSessionInTab}
      />,
    );
    await waitFor(() => expect(mocks.input?.onBuiltinModelSelect).toBeTypeOf("function"));
    mocks.createSession.mockClear();
    mocks.post.mockClear();

    await act(async () => {
      await mocks.input?.onBuiltinModelSelect?.({
        providerId: "codex-sub",
        model: "gpt-6-astra",
      });
    });

    await waitFor(() => expect(onContinueSessionInTab).toHaveBeenCalledWith(
      "pending-tab-1796963772362-vl73j1",
      "session-born",
      "/workspace",
      expect.any(String),
    ));
    expect(mocks.createSession).toHaveBeenCalledWith(
      "/workspace",
      "codex",
      expect.objectContaining({
        runtimeSource: "managed-provider",
        model: "gpt-6-astra",
      }),
    );
    expect(mocks.post).not.toHaveBeenCalledWith("/api/model/set", expect.objectContaining({ model: "gpt-6-astra" }));
    expect(screen.queryByRole("button", { name: "创建新会话" })).toBeNull();
  });

  it.each([
    {
      label: "antigravity -> builtin (DeepSeek/API)",
      fromRuntime: "antigravity" as const,
      fromSource: "system-cli" as const,
      targetProviderId: "old-api",
      targetModel: "mimo-v2.5",
      expectedRuntime: "builtin",
    },
    {
      label: "builtin -> antigravity",
      fromRuntime: "builtin" as const,
      fromSource: null,
      targetProviderId: "antigravity-cli",
      targetModel: "gemini-4-neon",
      expectedRuntime: "antigravity",
    },
    {
      label: "codex -> antigravity",
      fromRuntime: "codex" as const,
      fromSource: "managed-provider" as const,
      targetProviderId: "antigravity-cli",
      targetModel: "gemini-4-neon",
      expectedRuntime: "antigravity",
    },
    {
      label: "codex -> builtin",
      fromRuntime: "codex" as const,
      fromSource: "managed-provider" as const,
      targetProviderId: "old-api",
      targetModel: "mimo-v2.5",
      expectedRuntime: "builtin",
    },
  ])(
    "rebinds pending-tab in place across runtimes: $label",
    async ({ fromRuntime, fromSource, targetProviderId, targetModel, expectedRuntime }) => {
      const onContinueSessionInTab = vi.fn(async () => true);
      mocks.get.mockImplementation(async (path: string) => {
        if (path === "/api/session/config")
          return {
            success: true,
            runtime: fromRuntime,
            runtimeSource: fromSource,
            permissionMode: fromRuntime === "builtin" ? "auto" : "default",
            reasoningEffort: "default",
          };
        return { success: true, models: [], agents: {} };
      });
      render(
        <Harness
          runtime={fromRuntime}
          source={fromSource}
          sessionId="pending-tab-cross-rt"
          metadata={null}
          onContinueSessionInTab={onContinueSessionInTab}
        />,
      );
      await waitFor(() => expect(mocks.input?.onProviderChange).toBeTypeOf("function"));
      mocks.createSession.mockClear();

      await act(async () => {
        await mocks.input?.onProviderChange?.(targetProviderId, targetModel);
      });

      await waitFor(() => expect(onContinueSessionInTab).toHaveBeenCalledWith(
        "pending-tab-cross-rt",
        "session-born",
        "/workspace",
        expect.any(String),
      ));
      expect(mocks.createSession).toHaveBeenCalledWith(
        "/workspace",
        expectedRuntime,
        expect.objectContaining({ model: targetModel }),
      );
    },
  );

  it("does not race POST /api/session/materialize when pending-tab cross-runtime switch fires alongside effort change (#68b)", async () => {
    let resolveCreate!: (val: { id: string; title: string; runtime: string }) => void;
    mocks.createSession.mockImplementationOnce(
      () => new Promise((resolve) => { resolveCreate = resolve; }),
    );
    const onContinueSessionInTab = vi.fn(async () => true);
    mocks.get.mockImplementation(async (path: string) => {
      if (path === "/api/session/config") {
        return {
          success: true,
          runtime: "builtin",
          runtimeSource: null,
          permissionMode: "auto",
          reasoningEffort: "medium",
        };
      }
      return { success: true, models: [], agents: {} };
    });

    render(
      <Harness
        runtime="builtin"
        source={null}
        sessionId="pending-tab-race-1"
        metadata={null}
        onContinueSessionInTab={onContinueSessionInTab}
      />,
    );
    await waitFor(() => expect(mocks.input?.onProviderChange).toBeTypeOf("function"));
    mocks.post.mockClear();
    mocks.deleteSession.mockClear();
    mocks.toast.error.mockClear();

    await act(async () => {
      // Simulate two-column model+effort selection firing provider switch + effort change together
      void mocks.input?.onProviderChange?.("antigravity-cli", "gemini-4-neon");
      await mocks.input?.onReasoningEffortChange?.("high");
    });

    // Must NOT materialize the doomed outgoing pending-tab session
    expect(mocks.post).not.toHaveBeenCalledWith(
      "/api/session/materialize",
      expect.anything(),
    );

    await act(async () => {
      resolveCreate({ id: "session-agy-born", title: "Antigravity 会话", runtime: "antigravity" });
    });

    await waitFor(() =>
      expect(onContinueSessionInTab).toHaveBeenCalledWith(
        "pending-tab-race-1",
        "session-agy-born",
        "/workspace",
        expect.any(String),
      ),
    );
    expect(mocks.deleteSession).not.toHaveBeenCalled();
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it("serializes pending-tab cross-runtime rebind behind an already in-flight materialization so CAS matches the upgraded sessionId (#68b)", async () => {
    let liveSessionId = "pending-tab-race-2";
    let resolveMaterialize!: (val: unknown) => void;
    mocks.post.mockImplementation(async (path: string, body?: unknown) => {
      if (path === "/api/session/materialize") {
        const phase = (body as { phase?: string } | undefined)?.phase;
        if (phase === "prepare") {
          return new Promise((resolve) => { resolveMaterialize = resolve; });
        }
        return {
          success: true,
          session: {
            id: "materialized-14775688",
            agentDir: "/workspace",
            title: "New Chat",
            runtime: "builtin",
            model: "default",
            reasoningEffort: "high",
            createdAt: "2026-12-24T22:27:20.000Z",
            lastActiveAt: "2026-12-24T22:27:20.000Z",
          },
        };
      }
      return { success: true };
    });

    // Enforce real App.tsx CAS: rebind only succeeds when sourceSessionId matches liveSessionId
    const onContinueSessionInTab = vi.fn(async (sourceId: string) => sourceId === liveSessionId);

    mocks.get.mockImplementation(async (path: string) => {
      if (path === "/api/session/config") {
        return {
          success: true,
          runtime: "builtin",
          runtimeSource: null,
          permissionMode: "auto",
          reasoningEffort: "medium",
        };
      }
      return { success: true, models: [], agents: {} };
    });

    const view = render(
      <Harness
        runtime="builtin"
        source={null}
        sessionId={liveSessionId}
        metadata={null}
        onContinueSessionInTab={onContinueSessionInTab}
      />,
    );
    await waitFor(() => expect(mocks.input?.onProviderChange).toBeTypeOf("function"));
    mocks.deleteSession.mockClear();
    mocks.toast.error.mockClear();

    // 1. Start an in-flight materialization on pending-tab-race-2
    let effortPromise!: Promise<void>;
    await act(async () => {
      effortPromise = Promise.resolve(mocks.input?.onReasoningEffortChange?.("high"));
    });

    // 2. While materialization is still in-flight, trigger cross-runtime switch
    let switchPromise!: Promise<void>;
    await act(async () => {
      switchPromise = Promise.resolve(
        mocks.input?.onProviderChange?.("antigravity-cli", "gemini-4-neon"),
      );
    });

    // 3. Materialization finishes and upgrades liveSessionId to materialized-14775688
    await act(async () => {
      liveSessionId = "materialized-14775688";
      view.rerender(
        <Harness
          runtime="builtin"
          source={null}
          sessionId={liveSessionId}
          metadata={{
            id: "materialized-14775688",
            agentDir: "/workspace",
            title: "New Chat",
            runtime: "builtin",
            model: "default",
            reasoningEffort: "high",
            createdAt: "2026-12-24T22:27:20.000Z",
            lastActiveAt: "2026-12-24T22:27:20.000Z",
          }}
          onContinueSessionInTab={onContinueSessionInTab}
        />,
      );
      resolveMaterialize({
        success: true,
        session: {
          id: "materialized-14775688",
          agentDir: "/workspace",
          title: "New Chat",
          runtime: "builtin",
          model: "default",
          reasoningEffort: "high",
          createdAt: "2026-12-24T22:27:20.000Z",
          lastActiveAt: "2026-12-24T22:27:20.000Z",
        },
      });
      await Promise.all([effortPromise, switchPromise]);
    });

    await waitFor(() =>
      expect(onContinueSessionInTab).toHaveBeenCalledWith(
        "materialized-14775688",
        "session-born",
        "/workspace",
        expect.any(String),
      ),
    );
    expect(mocks.deleteSession).not.toHaveBeenCalled();
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it("keeps a valid model display instead of getting stuck on placeholder when materialized default metadata has no providerId or rebind fails (#68b)", async () => {
    const onContinueSessionInTab = vi.fn(async () => false);
    mocks.get.mockImplementation(async (path: string) => {
      if (path === "/api/session/config") {
        return {
          success: true,
          runtime: "builtin",
          runtimeSource: null,
          permissionMode: "auto",
          reasoningEffort: "medium",
        };
      }
      return { success: true, models: [], agents: {} };
    });

    render(
      <Harness
        runtime="builtin"
        source={null}
        sessionId="materialized-default-model"
        metadata={{
          id: "materialized-default-model",
          agentDir: "/workspace",
          title: "New Chat",
          runtime: "builtin",
          model: "default",
          configSnapshotAt: "2026-12-24T22:27:20.000Z",
          reasoningEffort: "medium",
          createdAt: "2026-12-24T22:27:20.000Z",
          lastActiveAt: "2026-12-24T22:27:20.000Z",
        }}
        onContinueSessionInTab={onContinueSessionInTab}
      />,
    );

    await waitFor(() => expect(mocks.input?.onProviderChange).toBeTypeOf("function"));
    // Even with model='default' & no providerId on a materialized builtin snapshot,
    // the picker must resolve the workspace provider instead of forcing "选择模型".
    expect(mocks.input?.provider?.id).toBe("old-api");
    expect(mocks.input?.providerUnavailableMessage).toBeUndefined();
    expect(mocks.input?.selectedModel).toBeTruthy();

    await act(async () => {
      await mocks.input?.onProviderChange?.("antigravity-cli", "gemini-4-neon");
    });

    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalled());
    expect(mocks.input?.provider?.id).toBe("old-api");
    expect(mocks.input?.providerUnavailableMessage).toBeUndefined();
    expect(mocks.input?.selectedModel).toBeTruthy();
  });

  it("switches in place between Antigravity families and clears effort for 0-tier Orchestrator models", async () => {
    mocks.realPicker = true;
    const get = mocks.get.getMockImplementation()!;
    mocks.get.mockImplementation(async (path: string) => {
      if (path.startsWith('/api/runtime/models?type=antigravity')) {
        return {
          models: [
            { value: 'gemini-4-neon-low', displayName: 'Gemini 4 Neon (Low)' },
            { value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' },
            { value: 'gemini-pro-orchestrator', displayName: 'Gemini Pro Orchestrator' },
          ],
        };
      }
      return get(path);
    });
    const agyMetadata: SessionMetadata = {
      ...ownedMetadata('gemini-4-neon-high'),
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      providerId: 'antigravity-cli',
      providerExecutionIdentity: undefined,
      permissionMode: 'default',
      reasoningEffort: 'high',
    };
    render(
      <Harness
        runtime="antigravity"
        source="system-cli"
        metadata={agyMetadata}
        sidecarConfigDisposition="push"
      />,
    );
    const trigger = await screen.findByTitle('切换模型');
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole('button', { name: 'Antigravity' }));
    fireEvent.click(await screen.findByTitle('Gemini Pro Orchestrator'));
    await waitFor(() => expect(trigger).toHaveTextContent('Gemini Pro Orchestrator'));
    expect(screen.queryByRole('button', { name: '新建会话' })).toBeNull();
    expect(mocks.patchSession).toHaveBeenCalledWith(
      'session-selection',
      expect.objectContaining({
        activeTarget: expect.objectContaining({
          executor: 'agy-acp',
          providerId: 'antigravity-cli',
          modelId: 'gemini-pro-orchestrator',
          runtimeSource: 'system-cli',
        }),
        reasoningEffort: 'default',
      }),
      { type: 'tab', id: 'tab-selection' },
    );
  });

  it("preserves step-2 reasoning effort when switching between Antigravity reasoning families via two-step click confirmation", async () => {
    mocks.realPicker = true;
    const get = mocks.get.getMockImplementation()!;
    mocks.get.mockImplementation(async (path: string) => {
      if (path.startsWith('/api/runtime/models?type=antigravity')) {
        return {
          models: [
            { value: 'gemini-4-neon-low', displayName: 'Gemini 4 Neon (Low)' },
            { value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' },
            { value: 'gemini-4-carbon-low', displayName: 'Gemini 4 Carbon (Low)' },
            { value: 'gemini-4-carbon-high', displayName: 'Gemini 4 Carbon (High)' },
          ],
        };
      }
      return get(path);
    });
    const agyMetadata: SessionMetadata = {
      ...ownedMetadata('gemini-4-neon-high'),
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      providerId: 'antigravity-cli',
      providerExecutionIdentity: undefined,
      permissionMode: 'default',
      reasoningEffort: 'high',
    };
    render(
      <Harness
        runtime="antigravity"
        source="system-cli"
        metadata={agyMetadata}
        sidecarConfigDisposition="push"
      />,
    );
    const trigger = await screen.findByTitle('切换模型');
    mocks.patchSession.mockClear();
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole('button', { name: 'Antigravity' }));

    // Step 1: clicking Gemini 4 Carbon stages it without committing or closing
    fireEvent.click(await screen.findByTitle('Gemini 4 Carbon'));
    expect(mocks.patchSession).not.toHaveBeenCalled();
    expect(document.querySelector('[data-model-picker-panel]')).toBeInTheDocument();

    // Step 2: clicking 'Low' commits both the new model and 'low' effort without async overwrite
    const choices = screen.getByRole('group', { name: '推理强度' });
    fireEvent.click(within(choices).getByRole('button', { name: /^Low/ }));
    await waitFor(() => expect(trigger).toHaveTextContent('Gemini 4 Carbon'));
    await waitFor(() => expect(trigger).toHaveTextContent('Low'));
    expect(mocks.patchSession).toHaveBeenCalledWith(
      'session-selection',
      expect.objectContaining({
        reasoningEffort: 'low',
      }),
      { type: 'tab', id: 'tab-selection' },
    );
  });

  it("shows one-line Antigravity quota exhausted error with Switch Model CTA that opens GroupedModelList", async () => {
    mocks.realPicker = true;
    render(
      <Harness
        runtime="antigravity"
        source="system-cli"
        agentError="HTTP 429 RESOURCE_EXHAUSTED: Antigravity quota exceeded"
        sidecarConfigDisposition="push"
      />,
    );
    expect(await screen.findByText('Antigravity 额度已用尽')).toBeVisible();
    const switchBtn = screen.getByRole('button', { name: '切换模型' });
    fireEvent.click(switchBtn);
    expect(await screen.findByRole('button', { name: 'API' })).toBeVisible();
  });

  it.each(["mimo-v2.5", "gpt-6.1"])(
    "sends the launch identity before metadata arrives, ignoring workspace model %s",
    async (staleModel) => {
      mocks.config.projects[0].model = staleModel;
      const consumed = vi.fn();
      const view = render(
        <Harness
          initialMessage={launchMessage()}
          onInitialMessageConsumed={consumed}
        />,
      );
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
      expect(mocks.send.mock.calls[0]?.[3]).toBe(chosenModel);
      expect(mocks.send.mock.calls[0]?.[4]).toBeUndefined();
      expect(mocks.send.mock.calls[0]?.[7]).toBeUndefined();
      expect(screen.getByTestId("model")).toHaveTextContent(chosenModel);
      expect(screen.getByTestId("provider")).toHaveTextContent("codex-sub");
      expect(consumed).toHaveBeenCalledOnce();
      // App retires the handoff; ordinary sends keep the projected selection.
      view.rerender(<Harness />);
      fireEvent.click(screen.getByText("Send"));
      await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2));
      expect(mocks.send.mock.calls[1]?.[3]).toBe(chosenModel);
    },
  );

  it.each([
    "unchanged",
    "equivalent snapshot",
    "unrelated tags",
    "new model metadata",
  ] as const)("adopts independent fields after %s", async (publication) => {
    const get = mocks.get.getMockImplementation()!;
    const response = {
      ...(await get("/api/session/config")),
      mcpServerIds: ["adopted-mcp"],
      enabledOfficialToolIds: ["image-understanding"],
      reasoningEffort: "high",
    };
    let finishAdoption!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      finishAdoption = resolve;
    });
    mocks.get.mockImplementation((path: string) =>
      path === "/api/session/config" ? pending : get(path),
    );
    const metadata = ownedMetadata();
    const adopted = vi.fn();
    render(
      <Harness
        metadata={metadata}
        sidecarConfigDisposition="adopt"
        onSidecarConfigAdopted={adopted}
      />,
    );
    if (publication !== "unchanged") {
      const updated =
        publication === "new model metadata"
          ? {
              ...ownedMetadata(laterModel),
              configSnapshotAt: "2026-11-02T00:00:01Z",
            }
          : {
              ...metadata,
              providerExecutionIdentity: { ...identity },
              ...(publication === "unrelated tags"
                ? { userTags: ["triaged"] }
                : {}),
            };
      act(() => mocks.publishMetadata?.(updated));
    }
    await act(async () => {
      finishAdoption(response);
      await pending;
    });
    expect(adopted).toHaveBeenCalledOnce();
    expect(mocks.input?.permissionMode).toBe("plan");
    expect(mocks.input?.workspaceMcpEnabled).toEqual(["adopted-mcp"]);
    expect(mocks.input?.workspaceOfficialToolEnabled).toEqual([
      "image-understanding",
    ]);
    expect(mocks.input?.reasoningEffort).toBe("high");
    fireEvent.click(screen.getByText("Send"));
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send.mock.calls[0]?.[3]).toBe(
      publication === "new model metadata" ? laterModel : chosenModel,
    );
    expect(mocks.send.mock.calls[0]?.[2]).toBe("suggest");
  });

  it.each([
    ["suggest", "plan"],
    ["auto-edit", "auto"],
    ["no-restrictions", "fullAgency"],
  ])(
    "projects Managed adoption and maps %s to the %s picker permission",
    async (runtimePermission, pickerPermission) => {
      const get = mocks.get.getMockImplementation()!;
      mocks.get.mockImplementation(async (path: string) => {
        const response = await get(path);
        return path === "/api/session/config"
          ? { ...response, permissionMode: runtimePermission }
          : response;
      });
      const adopted = vi.fn();
      render(
        <Harness
          sidecarConfigDisposition="adopt"
          onSidecarConfigAdopted={adopted}
        />,
      );
      await waitFor(() => expect(adopted).toHaveBeenCalledOnce());
      expect(screen.getByTestId("model")).toHaveTextContent(chosenModel);
      expect(screen.getByTestId("provider")).toHaveTextContent("codex-sub");
      expect(screen.getByTestId("permission")).toHaveTextContent(
        pickerPermission,
      );
      fireEvent.click(screen.getByText("Send"));
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
      expect(mocks.send.mock.calls[0]?.[2]).toBe(runtimePermission);
      expect(mocks.send.mock.calls[0]?.[3]).toBe(chosenModel);
    },
  );

  it("shows catalog loading again on reconnect while keeping available CLI models", async () => {
    const get = mocks.get.getMockImplementation()!;
    const models = [{ value: "cli-model", displayName: "CLI model" }];
    let finishRefresh!: (value: unknown) => void;
    const refresh = new Promise(resolve => { finishRefresh = resolve; });
    const catalog = vi.fn().mockResolvedValueOnce({ models }).mockReturnValue(refresh);
    mocks.get.mockImplementation(path => path.startsWith("/api/runtime/models?type=antigravity")
      ? catalog() : get(path));
    const harness = (connected: boolean) => <Harness runtime="antigravity" source="system-cli" connected={connected} />;
    const view = render(harness(true));
    await waitFor(() => expect(mocks.input?.runtimeModels).toEqual(models));
    view.rerender(harness(false));
    view.rerender(harness(true));
    await waitFor(() => expect(mocks.input?.runtimeModelsLoading).toBe(true));
    expect(mocks.input?.runtimeModels).toEqual(models);
    await act(async () => { finishRefresh({ models: [] }); });
    await waitFor(() => expect(mocks.input?.runtimeModelsLoading).toBe(false));
    expect(mocks.input?.runtimeModels).toEqual([]);
  });

  it.each([undefined, "gemini-3.8-flash-low"])(
    "uses the Antigravity CLI model %s when the workspace retains a Codex subscription",
    async (model) => {
      Object.assign(mocks.config.projects[0], { providerId: "codex-sub", model: chosenModel });
      const view = render(<Harness runtime="antigravity" source={null} initialMessage={{
        text: "launch", systemCliRuntime: "antigravity", runtimeModel: model,
      }} />);
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
      expect(mocks.send.mock.calls[0]?.[3]).toBe(model);
      expect(mocks.send.mock.calls[0]?.[7]).toBeUndefined();
      view.rerender(<Harness runtime="antigravity" source="system-cli" />);
      fireEvent.click(screen.getByText("Send"));
      await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2));
      expect(mocks.send.mock.calls[1]?.[3]).toBe(model);
      expect(mocks.send.mock.calls[1]?.[7]).toBeUndefined();
    },
  );

  it("uses execution identity over stale duplicate launch fields without requiring catalog membership", async () => {
    const futureModel = "gpt-future-model";
    render(
      <Harness
        initialMessage={{
          ...launchMessage(),
          providerExecutionIdentity: { ...identity, model: futureModel },
          runtimeModel: laterModel,
          builtinSelection: { providerId: "old-api", model: "mimo-v2.5" },
        }}
      />,
    );
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send.mock.calls[0]?.[3]).toBe(futureModel);
    expect(mocks.send.mock.calls[0]?.[7]).toBeUndefined();
    expect(screen.getByTestId("model")).toHaveTextContent(futureModel);
  });

  it("waits for the launch runtime source, then sends once without waiting for metadata", async () => {
    const initialMessage = launchMessage();
    const view = render(
      <Harness source="system-cli" initialMessage={initialMessage} />,
    );
    await act(async () => {});
    expect(mocks.send).not.toHaveBeenCalled();
    view.rerender(
      <Harness source="managed-provider" initialMessage={initialMessage} />,
    );
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send.mock.calls[0]?.[3]).toBe(chosenModel);
    view.rerender(
      <Harness source="managed-provider" initialMessage={initialMessage} />,
    );
    expect(mocks.send).toHaveBeenCalledOnce();
  });

  it.each(["identity-only", "source-only"] as const)(
    "recognizes a Managed adoption from %s metadata",
    async (shape) => {
      const get = mocks.get.getMockImplementation()!;
      mocks.get.mockImplementation(async (path: string) => {
        const response = await get(path);
        if (path !== "/api/session/config") return response;
        return shape === "identity-only"
          ? {
              ...response,
              runtimeSource: undefined,
              providerId: "old-api",
              model: "mimo-v2.5",
            }
          : { ...response, providerExecutionIdentity: undefined };
      });
      const adopted = vi.fn();
      render(
        <Harness
          sidecarConfigDisposition="adopt"
          onSidecarConfigAdopted={adopted}
        />,
      );
      await waitFor(() => expect(adopted).toHaveBeenCalledOnce());
      expect(screen.getByTestId("model")).toHaveTextContent(chosenModel);
      expect(screen.getByTestId("provider")).toHaveTextContent("codex-sub");
      fireEvent.click(screen.getByText("Send"));
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
      expect(mocks.send.mock.calls[0]?.[3]).toBe(chosenModel);
    },
  );

  it.each([
    ["builtin", undefined, "fullAgency"],
    ["builtin", "plan", "plan"],
  ] as const)(
    "uses the %s model fallback and app permission preference %s for a new session",
    async (runtime, preference, permissionMode) => {
      if (preference) mocks.config.config.defaultPermissionMode = preference;
      render(
        <Harness
          runtime={runtime}
          source={null}
          sessionId="pending-tab-selection"
          initialMessage={{ text: "feedback" }}
        />,
      );
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
      expect(screen.getByTestId("permission")).toHaveTextContent(permissionMode);
      expect(mocks.send.mock.calls[0]?.[2]).toBe(permissionMode);
      expect(mocks.send.mock.calls[0]?.[3]).toBe("mimo-v2.5");
      expect(mocks.send.mock.calls[0]?.[7]).toMatchObject({
        providerId: "old-api",
        model: "mimo-v2.5",
      });
    },
  );

  it.each([
    [undefined, undefined, 'default-api', 'explicit-api-model'],
    [undefined, 'mimo-v2.5', 'old-api', 'mimo-v2.5'],
    ['explicit-api-model', 'mimo-v2.5', 'old-api', 'explicit-api-model'],
  ] as const)('uses the app model only without an Agent model (%s) or project model (%s)', async (agentModel, projectModel, providerId, expectedModel) => {
    mocks.config.config.defaultModelSelection = { providerId: 'default-api', model: 'explicit-api-model' };
    mocks.config.providers.push({ ...apiProvider, id: 'default-api', name: 'Default API' });
    mocks.config.apiKeys['default-api'] = 'test-only';
    mocks.config.projects[0].model = projectModel;
    if (agentModel) {
      mocks.config.projects[0].agentId = 'test-agent';
      mocks.config.config.agents = [{
        id: 'test-agent', name: 'Test Agent', enabled: false, channels: [],
        providerId: 'old-api', model: agentModel,
      }];
    }
    render(<Harness runtime="builtin" source={null} sessionId="pending-tab-selection" initialMessage={{ text: "feedback" }} />);
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send.mock.calls[0]?.[7]).toMatchObject({ providerId, model: expectedModel });
  });

  it.each(["builtin", "codex"] as const)(
    "preserves %s launch selection and send routing",
    async (runtime) => {
      const external = runtime === "codex";
      const source = external ? "system-cli" : null;
      render(
        <Harness
          runtime={runtime}
          source={source}
          initialMessage={{
            text: "launch",
            // A CLI launch keeps its runtime model even if an old producer
            // carries a dormant product selection alongside it.
            ...(external ? { runtimeModel: chosenModel } : {}),
            builtinSelection: {
              providerId: "old-api",
              model: "explicit-api-model",
            },
          }}
        />,
      );
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
      expect(mocks.send.mock.calls[0]?.[3]).toBe(
        external ? chosenModel : "explicit-api-model",
      );
      expect(mocks.send.mock.calls[0]?.[7]).toEqual(
        external
          ? undefined
          : {
              kind: "provider",
              providerId: "old-api",
              model: "explicit-api-model",
            },
      );
      expect(screen.getByTestId("model")).toHaveTextContent(
        external ? chosenModel : "explicit-api-model",
      );
    },
  );

  it.each(["builtin", "codex"] as const)(
    "preserves %s adoption and ordinary sending",
    async (runtime) => {
      const external = runtime === "codex";
      const source = external ? "system-cli" : null;
      const model = external ? chosenModel : "mimo-v2.5";
      const permission = external ? "full-auto" : "plan";
      const get = mocks.get.getMockImplementation()!;
      mocks.get.mockImplementation(async (path: string) =>
        path === "/api/session/config"
          ? {
              success: true,
              runtime,
              runtimeSource: source,
              model,
              permissionMode: permission,
              providerId: "old-api",
            }
          : get(path),
      );
      const adopted = vi.fn();
      const metadata: SessionMetadata = {
        ...ownedMetadata("before-adopt"),
        runtime,
        runtimeSource: source ?? undefined,
        providerExecutionIdentity: undefined,
        providerId: "old-api",
        permissionMode: permission,
        providerRoute: external
          ? undefined
          : { kind: "provider", providerId: "old-api", model: "before-adopt" },
      };
      render(
        <Harness
          runtime={runtime}
          source={source}
          metadata={metadata}
          sidecarConfigDisposition="adopt"
          onSidecarConfigAdopted={adopted}
        />,
      );
      await waitFor(() => expect(adopted).toHaveBeenCalledOnce());
      expect(screen.getByTestId("model")).toHaveTextContent(model);
      expect(screen.getByTestId("permission")).toHaveTextContent(permission);
      fireEvent.click(screen.getByText("Send"));
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
      expect(mocks.send.mock.calls[0]?.[3]).toBe(model);
      expect(mocks.send.mock.calls[0]?.[2]).toBe(permission);
    },
  );

  it("lets an explicit model switch update the owned snapshot and subsequent send", async () => {
    render(
      <Harness metadata={ownedMetadata()} sidecarConfigDisposition="push" />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("model")).toHaveTextContent(chosenModel),
    );
    await act(async () => {
      await mocks.input?.onBuiltinModelSelect?.({
        providerId: "codex-sub",
        model: laterModel,
      });
    });
    expect(mocks.patchSession).toHaveBeenCalledWith(
      "session-selection",
      expect.objectContaining({
        providerExecutionIdentity: { ...identity, model: laterModel },
        model: laterModel,
      }),
      { type: "tab", id: "tab-selection" },
    );
    expect(screen.getByTestId("model")).toHaveTextContent(laterModel);
    fireEvent.click(screen.getByText("Send"));
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send.mock.calls[0]?.[3]).toBe(laterModel);
  });

  it.each([
    ["existing snapshot", true, false],
    ["same-millisecond publication", true, true],
    ["newly materialized snapshot", false, false],
  ] as const)(
    "keeps a committed model switch when an older Managed adoption finishes later (%s)",
    async (_scenario, hasInitialSnapshot, sameTimestamp) => {
      const get = mocks.get.getMockImplementation()!;
      const oldConfig = {
        ...(await get("/api/session/config")),
        permissionMode: "auto-edit",
      };
      let finishAdoption!: (value: unknown) => void;
      const pending = new Promise((resolve) => {
        finishAdoption = resolve;
      });
      mocks.get.mockImplementation((path: string) =>
        path === "/api/session/config" ? pending : get(path),
      );
      mocks.config.projects[0].providerId = "codex-sub";
      mocks.config.projects[0].model = chosenModel;
      if (sameTimestamp) {
        mocks.patchSession.mockImplementation(
          async (_id: string, patch: Partial<SessionMetadata>) => ({
            ...ownedMetadata(),
            ...patch,
          }),
        );
      }
      const adopted = vi.fn();
      render(
        <Harness
          metadata={hasInitialSnapshot ? ownedMetadata() : null}
          sidecarConfigDisposition="adopt"
          onSidecarConfigAdopted={adopted}
        />,
      );
      await waitFor(() =>
        expect(screen.getByTestId("model")).toHaveTextContent(chosenModel),
      );
      await act(async () => {
        await mocks.input?.onBuiltinModelSelect?.({
          providerId: "codex-sub",
          model: laterModel,
        });
      });
      expect(mocks.patchSession).toHaveBeenCalledOnce();
      await act(async () => {
        finishAdoption(oldConfig);
        await pending;
      });
      expect(adopted).toHaveBeenCalledOnce();
      fireEvent.click(screen.getByText("Send"));
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
      expect(mocks.send.mock.calls[0]?.[3]).toBe(laterModel);
      expect(mocks.send.mock.calls[0]?.[2]).toBe("auto-edit");
    },
  );

  it("preserves committed permission and effort changes without skipping tool adoption", async () => {
    const get = mocks.get.getMockImplementation()!;
    const response = {
      ...(await get("/api/session/config")),
      mcpServerIds: ["adopted-mcp"],
      enabledOfficialToolIds: ["image-understanding"],
    };
    let finishAdoption!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      finishAdoption = resolve;
    });
    mocks.get.mockImplementation((path: string) =>
      path === "/api/session/config" ? pending : get(path),
    );
    let metadata = ownedMetadata();
    // Snapshot publication can share a timestamp; the values carry the change.
    mocks.patchSession.mockImplementation(
      async (_id: string, patch: Partial<SessionMetadata>) => {
        metadata = { ...metadata, ...patch };
        return metadata;
      },
    );
    const adopted = vi.fn();
    render(
      <Harness
        metadata={metadata}
        sidecarConfigDisposition="adopt"
        onSidecarConfigAdopted={adopted}
      />,
    );
    await act(async () => {
      await mocks.input?.onPermissionModeChange?.("fullAgency");
    });
    await act(async () => {
      await mocks.input?.onReasoningEffortChange?.("high");
    });
    expect(mocks.patchSession).toHaveBeenCalledTimes(2);
    await act(async () => {
      finishAdoption(response);
      await pending;
    });
    expect(adopted).toHaveBeenCalledOnce();
    expect(mocks.input?.permissionMode).toBe("fullAgency");
    expect(mocks.input?.reasoningEffort).toBe("high");
    expect(mocks.input?.workspaceMcpEnabled).toEqual(["adopted-mcp"]);
    expect(mocks.input?.workspaceOfficialToolEnabled).toEqual([
      "image-understanding",
    ]);
    fireEvent.click(screen.getByText("Send"));
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send.mock.calls[0]?.[2]).toBe("no-restrictions");
    expect(mocks.send.mock.calls[0]?.[6]).toBe("high");
  });

  it.each([true, false])(
    "keeps launch and follow-up payloads consistent when connected before adoption: %s",
    async (connected) => {
      const initialMessage = launchMessage();
      const adopted = vi.fn();
      const consumed = vi.fn();
      const view = render(
        <Harness
          connected={connected}
          initialMessage={initialMessage}
          onInitialMessageConsumed={consumed}
          sidecarConfigDisposition="adopt"
          onSidecarConfigAdopted={adopted}
        />,
      );
      await waitFor(() => expect(adopted).toHaveBeenCalledOnce());
      if (!connected) {
        expect(mocks.send).not.toHaveBeenCalled();
        view.rerender(
          <Harness
            initialMessage={initialMessage}
            onInitialMessageConsumed={consumed}
            sidecarConfigDisposition="push"
          />,
        );
      }
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
      expect(mocks.send.mock.calls[0]?.[3]).toBe(chosenModel);
      expect(consumed).toHaveBeenCalledOnce();
      view.rerender(<Harness sidecarConfigDisposition="push" />);
      fireEvent.click(screen.getByText("Send"));
      await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2));
      expect(mocks.send.mock.calls[1]?.[3]).toBe(chosenModel);
    },
  );

  it.each([
    {
      label: 'Antigravity -> DeepSeek (builtin)',
      runtime: 'antigravity' as RuntimeType,
      source: 'system-cli' as RuntimeSource,
      initialModel: 'gemini-4-neon-medium',
      initialProviderId: 'antigravity-cli',
      targetProviderId: 'old-api',
      targetModel: 'deepseek-flash',
    },
    {
      label: 'Codex (managed) -> DeepSeek (builtin)',
      runtime: 'codex' as RuntimeType,
      source: 'managed-provider' as RuntimeSource,
      initialModel: chosenModel,
      initialProviderId: 'codex-sub',
      targetProviderId: 'old-api',
      targetModel: 'deepseek-flash',
    },
    {
      label: 'Codex (system-cli) -> DeepSeek (builtin)',
      runtime: 'codex' as RuntimeType,
      source: 'system-cli' as RuntimeSource,
      initialModel: 'gpt-5.4',
      initialProviderId: 'system-codex',
      targetProviderId: 'old-api',
      targetModel: 'deepseek-flash',
    },
    {
      label: 'Claude Code -> DeepSeek (builtin)',
      runtime: 'claude-code' as RuntimeType,
      source: 'system-cli' as RuntimeSource,
      initialModel: 'claude-sonnet-4-6',
      initialProviderId: 'claude-code-cli',
      targetProviderId: 'old-api',
      targetModel: 'deepseek-flash',
    },
    {
      label: 'Antigravity -> Codex (managed)',
      runtime: 'antigravity' as RuntimeType,
      source: 'system-cli' as RuntimeSource,
      initialModel: 'gemini-4-neon-medium',
      initialProviderId: 'antigravity-cli',
      targetProviderId: 'codex-sub',
      targetModel: chosenModel,
    },
    {
      label: 'Builtin (API) -> Antigravity',
      runtime: 'builtin' as RuntimeType,
      source: null as RuntimeSource | null,
      initialModel: 'mimo-v2.5',
      initialProviderId: 'old-api',
      targetProviderId: 'antigravity-cli',
      targetModel: 'gemini-4-neon-medium',
    },
  ])(
    'routes cross-runtime model selection ($label) to new-session switch dialog without polluting active snapshot or sidecar RPC',
    async ({ runtime, source, initialModel, initialProviderId, targetProviderId, targetModel }) => {
      const metadata: SessionMetadata = {
        ...ownedMetadata(initialModel),
        runtime,
        runtimeSource: source ?? undefined,
        providerId: initialProviderId,
        providerExecutionIdentity:
          runtime === 'codex' && source === 'managed-provider'
            ? { ...identity, model: initialModel }
            : undefined,
        providerRoute:
          runtime === 'builtin'
            ? { kind: 'provider', providerId: initialProviderId, model: initialModel }
            : undefined,
        permissionMode: runtime === 'builtin' ? 'auto' : 'default',
      };
      render(
        <Harness
          runtime={runtime}
          source={source}
          metadata={metadata}
          sidecarConfigDisposition="push"
        />,
      );
      await waitFor(() =>
        expect(screen.getByTestId('model')).toHaveTextContent(initialModel),
      );
      mocks.patchSession.mockClear();
      mocks.post.mockClear();

      await act(async () => {
        await mocks.input?.onBuiltinModelSelect?.({
          providerId: targetProviderId,
          model: targetModel,
        });
      });

      // Must NEVER write foreign model into the current runtime's snapshot or push it to the live sidecar
      expect(mocks.patchSession).not.toHaveBeenCalled();
      expect(mocks.post).not.toHaveBeenCalledWith(
        '/api/session/active-target',
        expect.anything(),
      );
      expect(mocks.post).not.toHaveBeenCalledWith(
        '/api/model/set',
        expect.objectContaining({ model: targetModel }),
      );
      expect(mocks.post).not.toHaveBeenCalledWith(
        '/api/runtime/config',
        expect.anything(),
      );
      // Current session model stays intact
      expect(screen.getByTestId('model')).toHaveTextContent(initialModel);
      // Follow-up send still uses the current runtime's own model, never the foreign model
      fireEvent.click(screen.getByText('Send'));
      await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
      expect(mocks.send.mock.calls[0]?.[3]).toBe(initialModel);
    },
  );

  it('ignores stale foreign activeTarget from legacy 0.8.2 dirty snapshots so UI never displays deepseek-flash on an antigravity session', async () => {
    const dirtyMetadata: SessionMetadata = {
      ...ownedMetadata('deepseek-flash'),
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      providerId: 'deepseek',
      providerExecutionIdentity: undefined,
      providerRoute: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-flash' },
      activeTarget: {
        executor: 'claude-sdk',
        providerId: 'deepseek',
        modelId: 'deepseek-flash',
      },
      permissionMode: 'dangerously-skip-permissions',
    };
    render(
      <Harness
        runtime="antigravity"
        source="system-cli"
        metadata={dirtyMetadata}
        sidecarConfigDisposition="push"
      />,
    );
    await waitFor(() => expect(mocks.input).not.toBeNull());
    expect(screen.getByTestId('model')).not.toHaveTextContent('deepseek-flash');
    expect(mocks.input?.activeProviderGroupId).not.toBe('deepseek');
    fireEvent.click(screen.getByText('Send'));
    await waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send.mock.calls[0]?.[3]).not.toBe('deepseek-flash');
  });

  it('ignores stale anthropic-sub activeTarget on a DeepSeek builtin session so Claude quota never leaks into DeepSeek', async () => {
    const dirtyDeepSeekMetadata: SessionMetadata = {
      ...ownedMetadata('deepseek-flash'),
      runtime: 'builtin',
      providerId: 'deepseek',
      providerExecutionIdentity: undefined,
      providerRoute: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-flash' },
      activeTarget: {
        executor: 'claude-sdk',
        providerId: 'anthropic-sub',
        modelId: 'deepseek-flash',
        reasoningEffort: 'high',
      },
    };
    render(
      <Harness
        runtime="builtin"
        metadata={dirtyDeepSeekMetadata}
        sidecarConfigDisposition="push"
      />,
    );
    await waitFor(() => expect(mocks.input).not.toBeNull());
    expect(mocks.input?.activeProviderGroupId).not.toBe('anthropic-sub');
  });

  it('displays renamed team displayName instead of folder basename in chat header breadcrumb and updates live on rename', () => {
    const teamPath = 'C:\\Users\\jielu\\.agenteam\\projects\\Yintu';
    mocks.config = {
      ...mocks.config,
      config: {
        ...DEFAULT_CONFIG,
        agents: [
          {
            id: 'agent-eent',
            name: 'EENT',
            enabled: true,
            channels: [],
          },
        ],
      },
      projects: [
        {
          id: 'proj-yintu',
          path: teamPath,
          name: 'Yintu',
          displayName: 'EENT',
          agentId: 'agent-eent',
        },
      ],
    } as unknown as UseConfigResult;

    const { container, rerender } = render(
      <Harness
        agentDir={teamPath}
        sessionTitle="团队负责人"
        sidecarConfigDisposition="push"
      />,
    );

    const teamBreadcrumb = container.querySelector('[data-chat-team-name]');
    expect(teamBreadcrumb?.textContent).toBe('EENT');
    expect(teamBreadcrumb?.textContent).not.toContain('Yintu');

    // Simulate online team rename refreshing ConfigProvider state.
    mocks.config = {
      ...mocks.config,
      config: {
        ...DEFAULT_CONFIG,
        agents: [
          {
            id: 'agent-eent',
            name: 'EENT 麻醉科',
            enabled: true,
            channels: [],
          },
        ],
      },
      projects: [
        {
          id: 'proj-yintu',
          path: teamPath,
          name: 'Yintu',
          displayName: 'EENT 麻醉科',
          agentId: 'agent-eent',
        },
      ],
    } as unknown as UseConfigResult;

    rerender(
      <Harness
        agentDir={teamPath}
        sessionTitle="团队负责人"
        sidecarConfigDisposition="push"
      />,
    );

    expect(container.querySelector('[data-chat-team-name]')?.textContent).toBe(
      'EENT 麻醉科',
    );
  });

  it('falls back to project.name and folder basename in chat header breadcrumb when displayName is absent', () => {
    const teamPath = 'C:\\Users\\jielu\\.agenteam\\projects\\Yintu';
    mocks.config = {
      ...mocks.config,
      config: { ...DEFAULT_CONFIG, agents: [] },
      projects: [
        {
          id: 'proj-yintu',
          path: teamPath,
          name: 'Yintu Team',
        },
      ],
    } as unknown as UseConfigResult;

    const { container, rerender } = render(
      <Harness
        agentDir={teamPath}
        sessionTitle="团队负责人"
        sidecarConfigDisposition="push"
      />,
    );
    expect(container.querySelector('[data-chat-team-name]')?.textContent).toBe('Yintu Team');

    mocks.config = {
      ...mocks.config,
      projects: [],
    } as unknown as UseConfigResult;
    rerender(
      <Harness
        agentDir={teamPath}
        sessionTitle="团队负责人"
        sidecarConfigDisposition="push"
      />,
    );
    expect(container.querySelector('[data-chat-team-name]')?.textContent).toBe('Yintu');
  });
});

it("resizes the workspace card from its gap and releases all space on close", async () => {
  mocks.inlineWorkspace = true;
  const { container } = render(<Harness />);
  const host = container.querySelector<HTMLElement>("[data-chat-workspace-panel]")!;
  expect(host.classList.contains("p-2")).toBe(true);
  expect(host.classList.contains("bg-[var(--chat-surface)]")).toBe(true);
  expect(host.classList.contains("bg-[var(--workspace-panel-bg)]")).toBe(false);
  expect(host.querySelector("[data-chat-workspace-divider]")).toBeNull();
  const grip = host.querySelector<HTMLElement>(".cursor-col-resize")!;
  expect(grip.classList.contains("w-2")).toBe(true);
  vi.spyOn(host, "getBoundingClientRect").mockReturnValue(new DOMRect(700, 0, 340, 800));
  grip.setPointerCapture = vi.fn();
  grip.hasPointerCapture = () => true;
  fireEvent(grip, new MouseEvent("pointerdown", { bubbles: true, clientX: 704 }));
  fireEvent(grip, new MouseEvent("pointermove", { bubbles: true, clientX: 654 }));
  expect(host.style.getPropertyValue("--workspace-user-width")).toBe("390px");
  fireEvent(grip, new MouseEvent("lostpointercapture", { bubbles: true }));
  fireEvent.click(screen.getByText("Close workspace"));
  expect(host.classList.contains("absolute")).toBe(true);
  expect(host.classList.contains("bg-[var(--chat-surface)]")).toBe(true);
  await waitFor(() => expect(container.querySelector("[data-chat-workspace-panel]")).toBeNull());
});

function reopenWorkspace() {
  fireEvent.click(screen.getByLabelText(/Expand project|展开项目|expandWorkspace/));
  expect(screen.getByText("Close workspace")).toBeTruthy();
}

it("workspace overlay leaves its gutter transparent for the backdrop", async () => {
  const { container } = render(<Harness />);
  reopenWorkspace();
  const host = container.querySelector("[data-chat-workspace-panel]")!;
  expect(host.classList.contains("bg-transparent")).toBe(true);
  expect(host.classList.contains("bg-[var(--chat-surface)]")).toBe(false);
  expect(host.classList.contains("pointer-events-none")).toBe(true);
  expect(host.classList.contains("shadow-lg")).toBe(false);
  expect(host.classList.contains("bg-[var(--workspace-panel-bg)]")).toBe(false);
  expect(screen.getByText("Close workspace").dataset.overlay).toBe("true");
  fireEvent.mouseDown(screen.getByText("Close workspace"));
  expect(host.getAttribute("aria-hidden")).toBe("false");
  fireEvent.mouseDown(container.querySelector("[data-overlay-backdrop]")!);
  expect(host.getAttribute("data-chat-workspace-panel-motion")).toBe("collapse");
  await waitFor(() => expect(host.isConnected).toBe(false));
});

it("workspace transition to overlay closes immediately and permits reopening", () => {
  mocks.inlineWorkspace = true;
  const view = render(<Harness />);
  expect(screen.getByText("Close workspace")).toBeTruthy();
  mocks.inlineWorkspace = false;
  view.rerender(<Harness />);
  expect(screen.queryByText("Close workspace")).toBeNull();
  reopenWorkspace();
  view.rerender(<Harness />);
  expect(screen.getByText("Close workspace")).toBeTruthy();
});

it.each(["isMaximized", "isFullscreen"] as const)("workspace restore from %s closes once even on a wide screen", async (state) => {
  vi.stubGlobal("__TAURI_INTERNALS__", {
    transformCallback: () => 1,
    unregisterCallback: vi.fn(),
    invoke: async () => 1,
  });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
  try {
    mocks.inlineWorkspace = true;
    desktop[state].mockResolvedValue(true);
    const view = render(<Harness />);
    await waitFor(() => expect(desktop[state]).toHaveBeenCalled());
    expect(screen.getByText("Close workspace")).toBeTruthy();
    desktop[state].mockResolvedValue(false);
    await act(async () => { fireEvent.resize(window); });
    await waitFor(() => expect(screen.queryByText("Close workspace")).toBeNull());
    reopenWorkspace();
    await act(async () => { fireEvent.resize(window); });
    expect(screen.getByText("Close workspace")).toBeTruthy();
    view.unmount();
  } finally {
    desktop[state].mockResolvedValue(false);
    vi.unstubAllGlobals();
  }
});

it.each(["isMaximized", "isFullscreen"] as const)("expanded workspace follows %s without overriding manual changes", async (state) => {
  vi.stubGlobal("__TAURI_INTERNALS__", { transformCallback: () => 1, unregisterCallback: vi.fn(), invoke: async () => 1 });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: vi.fn() });
  desktop[state].mockClear();
  const view = render(<Harness />);
  try {
    await waitFor(() => expect(desktop[state]).toHaveBeenCalled());
    desktop[state].mockResolvedValue(true);
    await act(async () => { fireEvent.resize(window); });
    expect(screen.queryByText("Close workspace")).toBeNull();
    mocks.inlineWorkspace = true;
    view.rerender(<Harness />);
    await screen.findByText("Close workspace");
    mocks.inlineWorkspace = false;
    view.rerender(<Harness />);
    expect(screen.queryByText("Close workspace")).toBeNull();
    mocks.inlineWorkspace = true;
    view.rerender(<Harness />);
    await screen.findByText("Close workspace");
    fireEvent.click(screen.getByText("Close workspace"));
    await waitFor(() => expect(screen.queryByText("Close workspace")).toBeNull());
    view.rerender(<Harness active={false} />);
    view.rerender(<Harness />);
    await act(async () => { fireEvent.resize(window); });
    expect(screen.queryByText("Close workspace")).toBeNull();

    desktop[state].mockResolvedValue(false);
    await act(async () => { fireEvent.resize(window); });
    reopenWorkspace();
    let finish!: (value: boolean) => void;
    desktop[state].mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    fireEvent.resize(window);
    await waitFor(() => expect(finish).toBeDefined());
    fireEvent.click(screen.getByText("Close workspace"));
    await act(async () => { finish(true); });
    await waitFor(() => expect(screen.queryByText("Close workspace")).toBeNull());
  } finally {
    view.unmount();
    desktop[state].mockResolvedValue(false);
    vi.unstubAllGlobals();
  }
});

it("expanded workspace opens an inactive small tab on browser fullscreen activation", async () => {
  const view = render(<Harness active={false} />);
  try {
    Object.defineProperty(document, "fullscreenElement", { configurable: true, value: document.body });
    mocks.inlineWorkspace = true;
    view.rerender(<Harness />);
    await screen.findByText("Close workspace");
    Reflect.deleteProperty(document, "fullscreenElement");
    fireEvent(document, new Event("fullscreenchange"));
    await waitFor(() => expect(screen.queryByText("Close workspace")).toBeNull());
  } finally {
    Reflect.deleteProperty(document, "fullscreenElement");
    view.unmount();
  }
});

it.each(["running", "starting"] as const)(
  "allows sending additional queued messages when %s already has more than 5 queued items",
  async (busyState) => {
    const existingQueue = Array.from({ length: 8 }, (_, index) => ({
      queueId: `q-${index + 1}`,
      text: `queued item ${index + 1}`,
      timestamp: 1000 + index,
    }));
    const view = render(
      <Harness
        sessionState={busyState}
        isLoading
        queuedMessages={existingQueue}
      />,
    );
    try {
      await waitFor(() => expect(mocks.input?.onSend).toBeDefined());
      let result: boolean | void = undefined;
      await act(async () => {
        result = await mocks.input!.onSend("第九条用户消息");
      });
      expect(result).toBe(true);
      expect(mocks.toast.warning).not.toHaveBeenCalled();
      expect(mocks.send).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
    }
  },
);

it("renders actionable localized guardrail guidance in the error banner for COORDINATOR_WRITE_DENIED", async () => {
  const view = render(
    <Harness
      runtime="claude-code"
      agentError="COORDINATOR_WRITE_DENIED: select read-only mode or delegate via agenteam employee send."
    />,
  );
  try {
    const banner = await waitFor(() => {
      const node = view.container.querySelector("[data-chat-agent-error-banner]");
      expect(node).not.toBeNull();
      return node!;
    });
    expect(banner.textContent).toContain("只读护栏");
    expect(banner.textContent).toContain("agenteam employee send");
    expect(banner.textContent).not.toContain("select read-only mode");
  } finally {
    view.unmount();
  }
});

it("clamps stale reasoningEffort on /chat/retry and re-runs clamping when disposition resolves pending to push", async () => {
  const orgRestrictedProvider: Provider = {
    id: "org:eentmzk",
    name: "EENT 麻醉科",
    vendor: "Anthropic",
    cloudProvider: "组织",
    type: "api",
    isBuiltin: false,
    apiProtocol: "anthropic",
    primaryModel: "org-restricted",
    config: { baseUrl: "http://127.0.0.1:43123/api/hub/llm/eentmzk" },
    models: [
      {
        model: "org-restricted",
        modelName: "临床推理模型",
        modelSeries: "claude",
        supportsThinking: true,
        hideReasoningEffort: false,
        supportedReasoningEfforts: [
          { reasoningEffort: "low" },
          { reasoningEffort: "medium" },
        ],
        defaultReasoningEffort: "medium",
      },
    ],
  };

  mocks.config = {
    ...mocks.config,
    config: {
      ...DEFAULT_CONFIG,
      defaultProviderId: "org:eentmzk",
    },
    apiKeys: { "org:eentmzk": "hub-proxy" },
    providers: [orgRestrictedProvider, apiProvider, managedProvider],
    projects: [
      {
        id: "workspace",
        path: "/workspace",
        name: "Workspace",
        providerId: "org:eentmzk",
        model: "org-restricted",
        lastOpened: "2026-11-01T00:00:00Z",
        permissionMode: "auto",
      },
    ],
  };

  const sessionMessages = [
    {
      id: "user-1",
      role: "user" as const,
      content: "hello",
      timestamp: new Date("2026-12-25T00:00:00Z"),
    },
    {
      id: "assistant-1",
      role: "assistant" as const,
      content: "hi",
      timestamp: new Date("2026-12-25T00:00:01Z"),
    },
  ];

  const orgSessionMeta = {
    id: "session-selection",
    agentDir: "/workspace",
    title: "Org Restricted",
    createdAt: "2026-12-25T00:00:00Z",
    lastActiveAt: "2026-12-25T00:00:00Z",
    configSnapshotAt: "2026-12-25T00:00:00Z",
    runtime: "builtin" as const,
    providerId: "org:eentmzk",
    model: "org-restricted",
    reasoningEffort: "high",
  } as SessionMetadata;

  mocks.get.mockImplementation(async (path: string) => {
    if (path === "/api/session/config") {
      return {
        success: true,
        runtime: "builtin",
        providerId: "org:eentmzk",
        model: "org-restricted",
        permissionMode: "auto-edit",
        reasoningEffort: "high",
      };
    }
    return { success: true, models: [], agents: {} };
  });
  mocks.patchSession.mockImplementation(
    async (_id: string, patch: Partial<SessionMetadata>) => ({
      ...orgSessionMeta,
      ...patch,
    }),
  );

  const view = render(
    <Harness
      runtime="builtin"
      source={null}
      sidecarConfigDisposition="pending"
      messages={sessionMessages}
      metadata={orgSessionMeta}
    />,
  );

  try {
    await waitFor(() => {
      expect(mocks.onRetryMessage).not.toBeNull();
      expect(mocks.input?.onReasoningEffortChange).toBeDefined();
    });
    // Seed stale 'high' effort while disposition is still 'pending' (deferred push, clamping effect skipped)
    await act(async () => {
      await mocks.input!.onReasoningEffortChange!("high");
    });
    mocks.post.mockClear();

    // While still 'pending', /chat/retry must still clamp stale 'high' to 'medium'
    await act(async () => {
      mocks.onRetryMessage!("assistant-1");
    });
    await waitFor(() =>
      expect(mocks.post).toHaveBeenCalledWith(
        "/chat/retry",
        expect.objectContaining({
          userMessageId: "user-1",
          model: "org-restricted",
          reasoningEffort: "medium",
        }),
      ),
    );

    // Transition disposition from 'pending' -> 'push' and verify clamping effect re-runs and pushes 'medium'
    mocks.post.mockClear();
    view.rerender(
      <Harness
        runtime="builtin"
        source={null}
        sidecarConfigDisposition="push"
        messages={sessionMessages}
        metadata={{
          id: "session-selection",
          agentDir: "/workspace",
          title: "Org Restricted",
          createdAt: "2026-12-25T00:00:00Z",
          lastActiveAt: "2026-12-25T00:00:00Z",
          runtime: "builtin",
          providerId: "org:eentmzk",
          model: "org-restricted",
          reasoningEffort: "high",
        } as SessionMetadata}
      />,
    );
    await waitFor(() =>
      expect(mocks.post).toHaveBeenCalledWith("/api/reasoning-effort/set", {
        effort: "medium",
      }),
    );
  } finally {
    view.unmount();
  }
});

describe("split panel toolbar with a single view (BUG-015)", () => {
  const teamDir = "C:\\Users\\tester\\.agenteam\\projects\\AgenTeam 测评团队";

  // Opening the split leaves no inline room, so the real layout collapses the
  // workspace panel together with its own toolbar.
  async function openTerminalOnly() {
    render(<Harness agentDir={teamDir} />);
    reopenWorkspace();
    fireEvent.click(screen.getByText("Panel terminal"));
    fireEvent.click(await screen.findByTestId("terminal-panel"));
    fireEvent.click(screen.getByText("Close workspace"));
    await waitFor(() => expect(screen.queryByTestId("directory-panel")).toBeNull());
  }

  it("titles the terminal with the same shortened path as the file tree", async () => {
    await openTerminalOnly();
    expect(screen.getByText("~/.agenteam/projects/AgenTeam 测评团队")).toBeVisible();
    expect(screen.queryByText("~/AgenTeam 测评团队")).toBeNull();
  });

  it.each([["工作区", "files"], ["文件搜索", "search"]])(
    "opens %s while the terminal stays open",
    async (label, view) => {
      await openTerminalOnly();
      fireEvent.click(screen.getByRole("button", { name: label }));
      expect(screen.getByTestId("directory-panel")).toHaveAttribute("data-view", view);
      expect(screen.getByTestId("terminal-panel").parentElement).not.toHaveClass("hidden");
    },
  );

  it("opens team settings while the terminal stays open", async () => {
    await openTerminalOnly();
    fireEvent.click(screen.getByRole("button", { name: "打开团队设置" }));
    expect(screen.getByTestId("team-settings")).toBeVisible();
    expect(screen.getByTestId("terminal-panel").parentElement).not.toHaveClass("hidden");
  });

  it("opens the browser beside the terminal and can switch back", async () => {
    await openTerminalOnly();
    fireEvent.click(screen.getByRole("button", { name: "浏览器" }));
    expect(await screen.findByTestId("browser-panel")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /^终端/ }));
    expect(screen.getByTestId("browser-panel").parentElement).toHaveClass("hidden");
    expect(screen.getByTestId("terminal-panel").parentElement).not.toHaveClass("hidden");
  });

  it("keeps the toolbar for a lone browser and reopens a hidden terminal from it", async () => {
    render(<Harness agentDir={teamDir} />);
    reopenWorkspace();
    fireEvent.click(screen.getByText("Panel browser"));
    expect(await screen.findByTestId("browser-panel")).toBeVisible();
    expect(screen.getByRole("button", { name: "文件搜索" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "打开终端" }));
    expect((await screen.findByTestId("terminal-panel")).parentElement).not.toHaveClass("hidden");
  });
});
