import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiFetch } from "@/api/apiFetch";
import { i18n } from "@/i18n";
import { REACT_LOG_EVENT } from "@/utils/frontendLogger";

import { ToastProvider } from "@/components/Toast";
import { DEFAULT_CONFIG, type AppConfig, type Provider } from "@/config/types";
import { dismissTopmost } from "@/utils/closeLayer";
import Settings from "./SettingsPage";

const settingsMocks = vi.hoisted(() => ({
  config: {} as AppConfig,
  atomicModifyConfig: vi.fn(),
  refreshConfig: vi.fn(),
  apiPostJson: vi.fn(),
  invoke: vi.fn(),
}));

const visionProvider = {
  id: "vision-provider",
  name: "Vision Provider",
  vendor: "Test",
  cloudProvider: "模型官方",
  type: "api",
  primaryModel: "vision-model",
  isBuiltin: false,
  config: { baseUrl: "https://example.invalid" },
  models: [
    {
      model: "vision-model",
      modelName: "Vision Model",
      modelSeries: "test",
      inputModalities: ["text", "image"],
    },
  ],
} as Provider;
const stableProviders = [visionProvider];
const stableProjects: never[] = [];
const stableApiKeys = { "vision-provider": "configured-key" };
const stableVerifyStatus = {};
const configNoop = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({ invoke: settingsMocks.invoke }));
vi.mock("@/components/MonacoEditor", () => ({ default: () => null }));
vi.mock("@/components/SettingsHelperInbox", () => ({ default: () => null }));
vi.mock("@/components/UnifiedLogsPanel", () => ({
  UnifiedLogsPanel: () => null,
}));
vi.mock("@/components/WorkspaceConfigPanel", () => ({ default: () => null }));
vi.mock("@/components/GlobalPluginsPanel", () => ({ default: () => null }));
vi.mock("@/components/dev/CronTaskDebugPanel", () => ({ default: () => null }));
vi.mock("@/components/ImSettings", () => ({ BotPlatformRegistry: () => null }));

vi.mock("@/hooks/useConfig", () => ({
  useConfig: () => ({
    apiKeys: stableApiKeys,
    saveApiKey: configNoop,
    deleteApiKey: configNoop,
    providerVerifyStatus: stableVerifyStatus,
    saveProviderVerifyStatus: configNoop,
    config: settingsMocks.config,
    updateConfig: configNoop,
    patchProxySettings: configNoop,
    providers: stableProviders,
    projects: stableProjects,
    addProject: configNoop,
    updateProject: configNoop,
    addCustomProvider: configNoop,
    updateCustomProvider: configNoop,
    deleteCustomProvider: configNoop,
    refreshProviders: configNoop,
    savePresetCustomModels: configNoop,
    removePresetCustomModel: configNoop,
    savePrimaryModel: configNoop,
    saveProviderModelAliases: configNoop,
    refreshConfig: settingsMocks.refreshConfig,
    managedCodexRuntimeUpdateInFlight: false,
    requestManagedCodexRuntimeUpdate: configNoop,
  }),
}));

vi.mock("@/config/configService", async () => {
  const actual = await vi.importActual<typeof import("@/config/configService")>(
    "@/config/configService",
  );
  return {
    ...actual,
    atomicModifyConfig: settingsMocks.atomicModifyConfig,
    getAllMcpServers: vi.fn().mockResolvedValue([]),
    getEnabledMcpServerIds: vi.fn().mockResolvedValue([]),
  };
});

vi.mock("@/api/apiFetch", () => ({
  apiFetch: vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }),
  apiGetJson: vi.fn().mockResolvedValue({ success: true, data: {} }),
  apiPostJson: settingsMocks.apiPostJson,
}));

vi.mock("@/hooks/useSpaceBuildCapability", () => ({
  useSpaceBuildCapability: () => ({
    activeEnvironment: "production",
    environments: ["production"],
  }),
}));

vi.mock("@/hooks/useAutostart", () => ({
  useAutostart: () => ({
    isEnabled: false,
    isLoading: false,
    setAutostart: vi.fn(),
  }),
}));

vi.mock("@/hooks/useHelperAgentModelDefaults", () => ({
  useHelperAgentModelDefaults: () => ({}),
}));

vi.mock("@/theme", async () => {
  const actual = await vi.importActual<typeof import("@/theme")>("@/theme");
  return { ...actual, useResolvedTheme: () => ({ id: "warm-paper" }) };
});

vi.mock("@/api/recording", () => ({
}));

function renderSettings() {
  return render(
    <ToastProvider>
      <Settings mode="capabilities" initialSection="mcp" isActive />
    </ToastProvider>,
  );
}

async function openImageToolSwitch(
  user: ReturnType<typeof userEvent.setup>,
): Promise<HTMLElement> {
  if (!document.getElementById("official-tool-image-understanding")) {
    const coreCard = document.querySelector<HTMLElement>(
      '[data-plugin-card="agenteam"]',
    );
    if (!coreCard) throw new Error("AgenTeam Core card missing");
    await user.click(coreCard);
  }
  const imageToolCard = document.getElementById(
    "official-tool-image-understanding",
  );
  const imageToolSwitch =
    imageToolCard?.querySelector<HTMLElement>('[role="switch"]');
  if (!imageToolSwitch) throw new Error("Image Understanding switch missing");
  return imageToolSwitch;
}

describe("Settings image-understanding enable flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settingsMocks.config = {
      ...DEFAULT_CONFIG,
      enabledOfficialToolIds: [],
      officialToolSettings: {},
    };
    // `invoke` is promise-returning in production; an unset mock returning
    // `undefined` makes hooks that chain `.then` (runtime detection) throw.
    settingsMocks.invoke.mockResolvedValue(undefined);
    settingsMocks.refreshConfig.mockResolvedValue(undefined);
    settingsMocks.apiPostJson.mockImplementation(async (path: string) => {
      if (path === "/api/admin/vision/models") {
        return {
          success: true,
          data: {
            models: [
              {
                providerId: "vision-provider",
                providerName: "Vision Provider",
                model: "vision-model",
                modelName: "Vision Model",
                capabilityConfidence: "declared",
              },
            ],
          },
        };
      }
      return { success: true, data: {} };
    });
  });

  it("portals a drawer-opened config dialog above the drawer backdrop and dismisses only the dialog", async () => {
    const user = userEvent.setup();
    renderSettings();

    const coreCard = document.querySelector<HTMLElement>(
      '[data-plugin-card="agenteam"]',
    );
    if (!coreCard) throw new Error("AgenTeam Core card missing");
    await user.click(coreCard);

    const drawer = document.querySelector<HTMLElement>(
      "[data-plugin-detail-drawer]",
    );
    const drawerBackdrop = drawer?.closest<HTMLElement>(
      "[data-overlay-backdrop]",
    );
    expect(drawerBackdrop).not.toBeNull();
    // The drawer escapes #root's stacking context by portaling to <body>.
    expect(drawerBackdrop!.parentElement).toBe(document.body);
    expect(drawerBackdrop!.className).toContain("z-40");

    const imageToolCard = document.getElementById(
      "official-tool-image-understanding",
    );
    const imageToolSwitch =
      imageToolCard?.querySelector<HTMLElement>('[role="switch"]');
    if (!imageToolSwitch) throw new Error("Image Understanding switch missing");
    await user.click(imageToolSwitch);

    const heading = await screen.findByRole("heading", {
      name: "图片理解设置",
    });
    const dialogBackdrop = heading.closest<HTMLElement>(
      "[data-overlay-backdrop]",
    );
    expect(dialogBackdrop).not.toBeNull();
    // The dialog must live beside the drawer at the root, not inside or behind
    // it — otherwise #root's stacking context traps it below the drawer.
    expect(dialogBackdrop!.parentElement).toBe(document.body);
    expect(dialogBackdrop!.contains(drawer)).toBe(false);
    expect(drawerBackdrop!.contains(dialogBackdrop)).toBe(false);
    expect(dialogBackdrop!.className).toContain("z-50");

    // Interactive: the dialog's own controls work and closing it leaves the
    // drawer (and its backdrop) untouched.
    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(
      screen.queryByRole("heading", { name: "图片理解设置" }),
    ).not.toBeInTheDocument();
    expect(
      document.querySelector("[data-plugin-detail-drawer]"),
    ).toBeInTheDocument();

    // Escape dismisses exactly one layer: the dialog (50) closes before the
    // drawer (40) in the close-layer stack.
    await user.click(imageToolSwitch);
    expect(
      await screen.findByRole("heading", { name: "图片理解设置" }),
    ).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(
        screen.queryByRole("heading", { name: "图片理解设置" }),
      ).not.toBeInTheDocument();
    });
    expect(
      document.querySelector("[data-plugin-detail-drawer]"),
    ).toBeInTheDocument();
  });

  it("keeps a real provider model panel stable when Settings receives request logs (#582)", async () => {
    await i18n.changeLanguage('en-US');
    let resolveModels!: (value: unknown) => void;
    settingsMocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'cmd_fetch_provider_models') {
        return new Promise(resolve => { resolveModels = resolve; });
      }
      return undefined;
    });
    const user = userEvent.setup();
    render(<ToastProvider><Settings mode="settings" initialSection="providers" isActive /></ToastProvider>);
    await user.click(screen.getByTitle('Manage'));
    await user.click(screen.getByRole('button', { name: 'Manage models' }));
    const calls = () => settingsMocks.invoke.mock.calls.filter(([command]) => command === 'cmd_fetch_provider_models');
    expect(calls()).toHaveLength(1);
    for (let index = 0; index < 5; index++) {
      act(() => window.dispatchEvent(new CustomEvent(REACT_LOG_EVENT, { detail: {
        source: 'rust', level: 'info', message: '[model-discovery] Fetching models', timestamp: '2026-09-11 12:00:00',
      } })));
    }
    expect(calls()).toHaveLength(1);
    await act(async () => resolveModels({ data: [{ id: 'settings-discovered-model' }] }));
    expect(screen.getByText('settings-discovered-model')).toBeInTheDocument();
    expect(calls()).toHaveLength(1);
  });

  it("keeps identical vision models distinct and cancels a capability-unconfirmed draft", async () => {
    const user = userEvent.setup();
    settingsMocks.apiPostJson.mockResolvedValue({ success: true, data: { models: [
      { providerId: 'a', providerName: 'First Vision', model: 'shared', modelName: 'Shared', capabilityConfidence: 'declared' },
      { providerId: 'b', providerName: 'Second Vision', model: 'shared', modelName: 'Shared', capabilityConfidence: 'unknown' },
    ] } });
    renderSettings();
    await user.click(await openImageToolSwitch(user));
    await user.click(await screen.findByRole('button', { name: 'First Vision / Shared' }));
    await user.click(screen.getByRole('button', { name: 'Second Vision' }));
    await user.click(screen.getByRole('button', { name: /Shared.*待确认/ }));
    expect(screen.getByRole('button', { name: /Second Vision.*Shared.*待确认/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '取消' }));
    expect(settingsMocks.atomicModifyConfig).not.toHaveBeenCalled();
    await user.click(await openImageToolSwitch(user));
    expect(await screen.findByRole('button', { name: 'First Vision / Shared' })).toBeInTheDocument();
  });

  it("keeps the switch off on cancel, then locks dismissal until confirmed save enables it", async () => {
    const user = userEvent.setup();
    let releaseMutation!: () => void;
    settingsMocks.atomicModifyConfig.mockImplementationOnce(
      async (modifier: (current: AppConfig) => AppConfig) => {
        await new Promise<void>((resolve) => {
          releaseMutation = () => {
            settingsMocks.config = modifier(settingsMocks.config);
            resolve();
          };
        });
      },
    );
    const view = renderSettings();
    const imageToolSwitch = await openImageToolSwitch(user);

    await user.click(imageToolSwitch);
    expect(
      screen.getByRole("heading", { name: "图片理解设置" }),
    ).toBeInTheDocument();
    expect(imageToolSwitch).not.toBeChecked();
    expect(settingsMocks.atomicModifyConfig).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(
      screen.queryByRole("heading", { name: "图片理解设置" }),
    ).not.toBeInTheDocument();
    expect(imageToolSwitch).not.toBeChecked();
    expect(settingsMocks.atomicModifyConfig).not.toHaveBeenCalled();

    await user.click(imageToolSwitch);
    const modal = screen
      .getByRole("heading", { name: "图片理解设置" })
      .closest(".fixed.inset-0");
    const closeButton = modal?.querySelector(".app-icon-close")?.closest("button");
    expect(closeButton).not.toBeNull();
    await user.click(closeButton!);
    expect(
      screen.queryByRole("heading", { name: "图片理解设置" }),
    ).not.toBeInTheDocument();

    await user.click(imageToolSwitch);
    const backdrop = screen
      .getByRole("heading", { name: "图片理解设置" })
      .closest(".fixed.inset-0");
    expect(backdrop).not.toBeNull();
    fireEvent.mouseDown(backdrop!);
    expect(
      screen.queryByRole("heading", { name: "图片理解设置" }),
    ).not.toBeInTheDocument();

    await user.click(imageToolSwitch);
    act(() => expect(dismissTopmost()).toBe(true));
    expect(
      screen.queryByRole("heading", { name: "图片理解设置" }),
    ).not.toBeInTheDocument();

    await user.click(imageToolSwitch);
    const saveButton = await screen.findByRole("button", { name: "保存" });
    await waitFor(() => expect(saveButton).toBeEnabled());
    await user.click(saveButton);

    expect(settingsMocks.atomicModifyConfig).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "取消" })).toBeDisabled();
    fireEvent.mouseDown(
      screen
        .getByRole("heading", { name: "图片理解设置" })
        .closest(".fixed.inset-0")!,
    );
    act(() => expect(dismissTopmost()).toBe(true));
    expect(
      screen.getByRole("heading", { name: "图片理解设置" }),
    ).toBeInTheDocument();

    await act(async () => releaseMutation());
    await waitFor(() => {
      expect(
        screen.queryByRole("heading", { name: "图片理解设置" }),
      ).not.toBeInTheDocument();
    });
    view.rerender(
      <ToastProvider>
        <Settings mode="capabilities" initialSection="mcp" isActive />
      </ToastProvider>,
    );

    expect(
      document
        .getElementById("official-tool-image-understanding")!
        .querySelector('[role="switch"]'),
    ).toBeChecked();
    expect(
      settingsMocks.config.officialToolSettings?.imageUnderstanding,
    ).toEqual({
      providerId: "vision-provider",
      model: "vision-model",
    });
  });

  it("offers Antigravity runtime models and saves the runtime selection", async () => {
    const user = userEvent.setup();
    settingsMocks.invoke.mockImplementation(async (command: string) => {
      if (command === "cmd_detect_runtimes") {
        return {
          builtin: { installed: true },
          antigravity: { installed: true, version: "1.5.29" },
          codex: { installed: false },
          "claude-code": { installed: false },
        };
      }
      return undefined;
    });
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path.includes("type=antigravity")) {
        return {
          ok: true,
          json: async () => ({
            models: [
              { value: "gemini-4-neon-high", displayName: "Gemini 4 Neon (High)" },
              { value: "gemini-4-neon-low", displayName: "Gemini 4 Neon (Low)" },
            ],
          }),
        } as Response;
      }
      throw new Error(`unexpected ${path}`);
    });
    renderSettings();

    await user.click(await openImageToolSwitch(user));
    await user.click(await screen.findByRole("button", { name: "Vision Provider / Vision Model" }));
    await user.click(await screen.findByRole("button", { name: "Antigravity（CLI）" }));
    await user.click(await screen.findByRole("button", { name: "Gemini 4 Neon" }));
    expect(
      screen.getByRole("button", { name: /Antigravity（CLI）.*Gemini 4 Neon/ }),
    ).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "保存" }));

    await waitFor(() => expect(settingsMocks.atomicModifyConfig).toHaveBeenCalledOnce());
    const modifier = settingsMocks.atomicModifyConfig.mock.calls[0][0] as (
      current: AppConfig,
    ) => AppConfig;
    const saved = modifier(settingsMocks.config);
    expect(saved.officialToolSettings?.imageUnderstanding).toEqual({
      model: "gemini-4-neon",
      runtimeType: "antigravity",
    });
  });

  it("keeps the pending modal open on save failure and then allows cancellation", async () => {
    const user = userEvent.setup();
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    settingsMocks.atomicModifyConfig.mockRejectedValueOnce(
      new Error("config write failed"),
    );
    renderSettings();

    await user.click(await openImageToolSwitch(user));
    const saveButton = await screen.findByRole("button", { name: "保存" });
    await waitFor(() => expect(saveButton).toBeEnabled());
    await user.click(saveButton);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "取消" })).toBeEnabled();
    });
    expect(
      screen.getByRole("heading", { name: "图片理解设置" }),
    ).toBeInTheDocument();
    expect(settingsMocks.config.enabledOfficialToolIds).toEqual([]);

    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(
      screen.queryByRole("heading", { name: "图片理解设置" }),
    ).not.toBeInTheDocument();
    expect(errorLog).toHaveBeenCalledWith(
      "[Settings] Failed to save vision tool settings:",
      expect.any(Error),
    );
    errorLog.mockRestore();
  });
});
