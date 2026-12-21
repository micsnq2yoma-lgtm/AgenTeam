import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n";
import { ToastProvider } from "@/components/Toast";
import {
  DEFAULT_CONFIG,
  PRESET_PROVIDERS,
  getEffectiveModelAliases,
  type AppConfig,
  type Provider,
} from "@/config/types";
import Settings from "./SettingsPage";

const settingsMocks = vi.hoisted(() => ({
  config: {} as AppConfig,
  atomicModifyConfig: vi.fn(),
  refreshConfig: vi.fn(),
  apiPostJson: vi.fn(),
  invoke: vi.fn(),
  providers: [] as Provider[],
  updateCustomProvider: vi.fn(),
  saveProviderModelAliases: vi.fn(),
  savePresetCustomModels: vi.fn(),
}));

const customProvider = {
  id: "custom-alias-provider",
  name: "Custom Alias Provider",
  vendor: "Custom",
  cloudProvider: "Custom",
  type: "api",
  isBuiltin: false,
  primaryModel: "custom-model",
  authType: "api_key",
  config: { baseUrl: "https://alias.example.invalid/v1" },
  models: [
    {
      model: "custom-model",
      modelName: "Custom Model",
      modelSeries: "custom",
    },
  ],
  modelAliases: {
    fable: "custom-fable",
    opus: "custom-opus",
    sonnet: "custom-sonnet",
    haiku: "custom-haiku",
  },
} as Provider;
const presetProvider = PRESET_PROVIDERS.find((p) => p.id === "deepseek")!;
const stableApiKeys = {};
const stableVerifyStatus = {};
const configNoop = vi.fn();
const stableProjects: never[] = [];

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
    providers: settingsMocks.providers,
    projects: stableProjects,
    addProject: configNoop,
    updateProject: configNoop,
    addCustomProvider: configNoop,
    updateCustomProvider: settingsMocks.updateCustomProvider,
    deleteCustomProvider: configNoop,
    refreshProviders: configNoop,
    savePresetCustomModels: settingsMocks.savePresetCustomModels,
    removePresetCustomModel: configNoop,
    savePrimaryModel: configNoop,
    saveProviderModelAliases: settingsMocks.saveProviderModelAliases,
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

vi.mock("@/api/recording", () => ({}));

function renderSettings() {
  return render(
    <ToastProvider>
      <Settings mode="settings" initialSection="providers" isActive />
    </ToastProvider>,
  );
}

async function openProviderDialog(
  user: ReturnType<typeof userEvent.setup>,
  providerId: string,
) {
  const card = document.querySelector<HTMLElement>(
    `[data-provider-card="${providerId}"]`,
  );
  if (!card) throw new Error(`Provider card ${providerId} missing`);
  const button = card.querySelector<HTMLElement>("button[aria-label]");
  if (!button) throw new Error(`Manage button for ${providerId} missing`);
  await user.click(button);
}

describe("provider settings dialog without alias mapping UI", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settingsMocks.config = {
      ...DEFAULT_CONFIG,
      providerModelAliases: {},
      presetCustomModels: {},
    } as AppConfig;
    settingsMocks.providers = [presetProvider, customProvider];
    settingsMocks.invoke.mockResolvedValue(undefined);
    settingsMocks.refreshConfig.mockResolvedValue(undefined);
    settingsMocks.updateCustomProvider.mockResolvedValue(undefined);
    settingsMocks.savePresetCustomModels.mockResolvedValue(undefined);
    settingsMocks.apiPostJson.mockResolvedValue({ success: true, data: {} });
  });

  it("does not render the sub-agent model mapping or an empty advanced section for a custom provider", async () => {
    await i18n.changeLanguage("zh-CN");
    const user = userEvent.setup();
    renderSettings();

    await openProviderDialog(user, customProvider.id);

    expect(
      await screen.findByRole("heading", { name: "编辑供应商" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("高级选项")).not.toBeInTheDocument();
    expect(screen.queryByText("子 Agent 模型映射")).not.toBeInTheDocument();
    expect(screen.queryByText(/Advanced options/i)).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Sub-agent model mapping/i),
    ).not.toBeInTheDocument();
  });

  it("preserves existing modelAliases when saving other custom provider fields", async () => {
    await i18n.changeLanguage("zh-CN");
    const user = userEvent.setup();
    renderSettings();

    await openProviderDialog(user, customProvider.id);
    await screen.findByRole("heading", { name: "编辑供应商" });
    const baseUrlInput = screen.getByDisplayValue(
      "https://alias.example.invalid/v1",
    );
    await user.clear(baseUrlInput);
    await user.type(baseUrlInput, "https://alias.example.invalid/v2");
    await user.click(screen.getAllByRole("button", { name: "保存" }).at(-1)!);

    await waitFor(() => {
      expect(settingsMocks.updateCustomProvider).toHaveBeenCalledTimes(1);
    });
    const saved = settingsMocks.updateCustomProvider.mock.calls[0][0] as Provider;
    expect(saved.config.baseUrl).toBe("https://alias.example.invalid/v2");
    expect(saved.modelAliases).toEqual(customProvider.modelAliases);
    expect(settingsMocks.saveProviderModelAliases).not.toHaveBeenCalled();
  });

  it("keeps the preset provider dialog free of the alias mapping UI and preserves fallback resolution", async () => {
    await i18n.changeLanguage("zh-CN");
    const user = userEvent.setup();
    renderSettings();

    await openProviderDialog(user, presetProvider.id);
    expect(
      await screen.findByRole("heading", { name: "管理供应商" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("高级选项")).not.toBeInTheDocument();
    expect(screen.queryByText("子 Agent 模型映射")).not.toBeInTheDocument();

    await user.click(screen.getAllByRole("button", { name: "保存" }).at(-1)!);
    await waitFor(() => {
      expect(settingsMocks.savePresetCustomModels).toHaveBeenCalled();
    });
    expect(settingsMocks.saveProviderModelAliases).not.toHaveBeenCalled();

    // Underlying alias resolution continues to fall back to the preset defaults.
    expect(getEffectiveModelAliases(presetProvider)).toEqual(
      getEffectiveModelAliases(presetProvider, {}),
    );
    expect(getEffectiveModelAliases(presetProvider)?.sonnet).toBeTruthy();
  });
});
