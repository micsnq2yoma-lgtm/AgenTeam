import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n";
import { ToastProvider } from "@/components/Toast";
import {
  DEFAULT_CONFIG,
  type AppConfig,
  type Provider,
} from "@/config/types";
import Settings from "./SettingsPage";

const settingsMocks = vi.hoisted(() => ({
  config: {} as AppConfig,
  updateConfig: vi.fn(),
  refreshConfig: vi.fn(),
  savePrimaryModel: vi.fn(),
  saveProviderDefaultReasoningEffort: vi.fn(),
  providers: [] as Provider[],
  invoke: vi.fn(),
}));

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
    updateConfig: settingsMocks.updateConfig,
    patchProxySettings: configNoop,
    providers: settingsMocks.providers,
    projects: stableProjects,
    addProject: configNoop,
    updateProject: configNoop,
    addCustomProvider: configNoop,
    updateCustomProvider: configNoop,
    deleteCustomProvider: configNoop,
    refreshProviders: configNoop,
    savePresetCustomModels: configNoop,
    removePresetCustomModel: configNoop,
    savePrimaryModel: settingsMocks.savePrimaryModel,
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
    saveProviderDefaultReasoningEffort:
      settingsMocks.saveProviderDefaultReasoningEffort,
    getAllMcpServers: vi.fn().mockResolvedValue([]),
    getEnabledMcpServerIds: vi.fn().mockResolvedValue([]),
  };
});

vi.mock("@/api/apiFetch", () => ({
  apiFetch: vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }),
  apiGetJson: vi.fn().mockResolvedValue({ success: true, data: {} }),
  apiPostJson: vi.fn().mockResolvedValue({ success: true }),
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

describe("SettingsPage provider default reasoning effort cleanup", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage("zh-CN");
    settingsMocks.invoke.mockResolvedValue(undefined);
    settingsMocks.updateConfig.mockResolvedValue(undefined);
    settingsMocks.refreshConfig.mockResolvedValue(undefined);
    settingsMocks.savePrimaryModel.mockResolvedValue(undefined);
    settingsMocks.saveProviderDefaultReasoningEffort.mockResolvedValue(undefined);
  });

  it("clears stale providerDefaultReasoningEfforts entry when toggling default provider on a hidden org model", async () => {
    const orgHiddenProvider: Provider = {
      id: "custom-org-hidden",
      name: "EENT 麻醉科",
      vendor: "DeepSeek",
      cloudProvider: "组织",
      type: "api",
      authType: "api_key",
      isBuiltin: false,
      apiProtocol: "anthropic",
      primaryModel: "org-hidden",
      config: { baseUrl: "http://127.0.0.1:43123/api/hub/llm/eentmzk" },
      models: [
        {
          model: "org-hidden",
          modelName: "内部推理模型",
          modelSeries: "deepseek",
          supportsThinking: true,
          hideReasoningEffort: true,
          supportedReasoningEfforts: [],
        },
      ],
    };
    settingsMocks.providers = [orgHiddenProvider];
    settingsMocks.config = {
      ...DEFAULT_CONFIG,
      defaultProviderId: "deepseek",
      providerDefaultReasoningEfforts: {
        "custom-org-hidden": "high",
      },
    };

    const user = userEvent.setup();
    renderSettings();
    await openProviderDialog(user, "custom-org-hidden");

    const toggle = await screen.findByRole("switch", {
      name: "设为默认供应商",
    });
    await user.click(toggle);

    await waitFor(() =>
      expect(settingsMocks.updateConfig).toHaveBeenCalledWith({
        defaultProviderId: "custom-org-hidden",
        defaultModelSelection: {
          providerId: "custom-org-hidden",
          model: "org-hidden",
        },
      }),
    );
    await waitFor(() =>
      expect(
        settingsMocks.saveProviderDefaultReasoningEffort,
      ).toHaveBeenCalledWith("custom-org-hidden", "default"),
    );
    await waitFor(() =>
      expect(settingsMocks.refreshConfig).toHaveBeenCalled(),
    );
  });

  it("clamps and persists stale providerDefaultReasoningEfforts when toggling default provider on a restricted org model", async () => {
    const orgRestrictedProvider: Provider = {
      id: "custom-org-restricted",
      name: "EENT 麻醉科",
      vendor: "Anthropic",
      cloudProvider: "组织",
      type: "api",
      authType: "api_key",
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
    settingsMocks.providers = [orgRestrictedProvider];
    settingsMocks.config = {
      ...DEFAULT_CONFIG,
      defaultProviderId: "deepseek",
      providerDefaultReasoningEfforts: {
        "custom-org-restricted": "high",
      },
    };

    const user = userEvent.setup();
    renderSettings();
    await openProviderDialog(user, "custom-org-restricted");

    const toggle = await screen.findByRole("switch", {
      name: "设为默认供应商",
    });
    await user.click(toggle);

    await waitFor(() =>
      expect(settingsMocks.updateConfig).toHaveBeenCalledWith({
        defaultProviderId: "custom-org-restricted",
        defaultModelSelection: {
          providerId: "custom-org-restricted",
          model: "org-restricted",
          reasoningEffort: "medium",
        },
      }),
    );
    await waitFor(() =>
      expect(
        settingsMocks.saveProviderDefaultReasoningEffort,
      ).toHaveBeenCalledWith("custom-org-restricted", "medium"),
    );
    await waitFor(() =>
      expect(settingsMocks.refreshConfig).toHaveBeenCalled(),
    );
  });
});
