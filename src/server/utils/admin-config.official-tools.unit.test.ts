import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

import {
  IMAGE_UNDERSTANDING_TOOL_ID,
  MAIL_TOOL_ID,
  SPEECH_RECOGNITION_TOOL_ID,
  type OfficialToolId,
} from '../../shared/official-tools';
import {
  getDefaultEnabledOfficialToolIdsForWorkspace,
  getEffectiveOfficialToolIdsForSession,
  isImageUnderstandingToolCallable,
  listImageUnderstandingModelOptions,
  resolveImageUnderstandingToolAvailability,
  type AdminAppConfig,
} from './admin-config';
import { __resetModelCapabilityCacheForTests } from './model-capabilities';

const ENABLED_OFFICIAL_TOOLS: OfficialToolId[] = [IMAGE_UNDERSTANDING_TOOL_ID];

function apiVisionConfig(overrides: Partial<AdminAppConfig> = {}): AdminAppConfig {
  return {
    enabledOfficialToolIds: ENABLED_OFFICIAL_TOOLS,
    officialToolSettings: {
      imageUnderstanding: {
        providerId: 'google-gemini',
        model: 'gemini-3.6-flash',
      },
    },
    providerApiKeys: { 'google-gemini': 'gemini-key' },
    ...overrides,
  };
}

describe('official image understanding availability', () => {
  it('keeps authorized speech visible even when local resources are not a config fact', () => {
    const config: AdminAppConfig = {
      enabledOfficialToolIds: [SPEECH_RECOGNITION_TOOL_ID],
    };

    expect(getEffectiveOfficialToolIdsForSession(
      '/workspace',
      null,
      [SPEECH_RECOGNITION_TOOL_ID],
      config,
    )).toEqual([SPEECH_RECOGNITION_TOOL_ID]);
  });

  it('keeps effective official tools only when the configured image model is callable', () => {
    const config = apiVisionConfig();

    expect(resolveImageUnderstandingToolAvailability(config)).toMatchObject({
      ok: true,
      providerId: 'google-gemini',
      model: 'gemini-3.6-flash',
    });
    expect(isImageUnderstandingToolCallable(config)).toBe(true);
    expect(getEffectiveOfficialToolIdsForSession(
      '/workspace',
      null,
      ENABLED_OFFICIAL_TOOLS,
      config,
    )).toEqual(ENABLED_OFFICIAL_TOOLS);
  });

  it('accepts Antigravity and Codex runtime selections without any provider credentials', () => {
    const antigravity: AdminAppConfig = {
      enabledOfficialToolIds: ENABLED_OFFICIAL_TOOLS,
      officialToolSettings: {
        imageUnderstanding: {
          runtimeType: 'antigravity',
          model: 'gemini-4-neon',
        },
      },
    };
    expect(resolveImageUnderstandingToolAvailability(antigravity)).toMatchObject({
      ok: true,
      kind: 'runtime',
      providerId: 'runtime:antigravity',
      runtimeType: 'antigravity',
      runtimeSource: undefined,
      model: 'gemini-4-neon',
    });
    expect(isImageUnderstandingToolCallable(antigravity)).toBe(true);
    expect(getEffectiveOfficialToolIdsForSession(
      '/workspace',
      null,
      ENABLED_OFFICIAL_TOOLS,
      antigravity,
    )).toEqual(ENABLED_OFFICIAL_TOOLS);

    const codex: AdminAppConfig = {
      enabledOfficialToolIds: ENABLED_OFFICIAL_TOOLS,
      officialToolSettings: {
        imageUnderstanding: {
          runtimeType: 'codex',
          runtimeSource: 'managed-provider',
          model: 'gpt-6-sol',
        },
      },
    };
    expect(resolveImageUnderstandingToolAvailability(codex)).toMatchObject({
      ok: true,
      kind: 'runtime',
      providerId: 'runtime:codex:managed-provider',
      runtimeType: 'codex',
      runtimeSource: 'managed-provider',
    });
  });

  it('defaults a Codex runtime selection to its system CLI home', () => {
    const config: AdminAppConfig = {
      officialToolSettings: {
        imageUnderstanding: { runtimeType: 'codex', model: 'gpt-6-sol' },
      },
    };

    expect(resolveImageUnderstandingToolAvailability(config)).toMatchObject({
      ok: true,
      kind: 'runtime',
      runtimeSource: 'system-cli',
      providerId: 'runtime:codex:system-cli',
    });
  });

  it('filters image understanding out when an API-backed provider has no key', () => {
    const config = apiVisionConfig({ providerApiKeys: {} });

    expect(resolveImageUnderstandingToolAvailability(config)).toMatchObject({
      ok: false,
      reason: 'missing-credential',
    });
    expect(getEffectiveOfficialToolIdsForSession(
      '/workspace',
      null,
      ENABLED_OFFICIAL_TOOLS,
      config,
    )).toEqual([]);
  });

  it('filters image understanding out when the selected model is text-only', () => {
    const config = apiVisionConfig({
      officialToolSettings: {
        imageUnderstanding: {
          providerId: 'deepseek',
          model: 'deepseek-v4-pro',
        },
      },
      providerApiKeys: { deepseek: 'deepseek-key' },
    });

    expect(resolveImageUnderstandingToolAvailability(config)).toMatchObject({
      ok: false,
      reason: 'model-not-image-capable',
    });
    expect(getEffectiveOfficialToolIdsForSession(
      '/workspace',
      null,
      ENABLED_OFFICIAL_TOOLS,
      config,
    )).toEqual([]);
  });

  it('keeps a persisted custom model with omitted modalities callable as user-confirmed unknown', () => {
    const config = apiVisionConfig({
      officialToolSettings: {
        imageUnderstanding: {
          providerId: 'google-gemini',
          model: 'custom-vision-without-modality-metadata',
        },
      },
      presetCustomModels: {
        'google-gemini': [{
          model: 'custom-vision-without-modality-metadata',
          modelName: 'Custom Vision Without Metadata',
          modelSeries: 'custom',
        }],
      },
    });

    expect(resolveImageUnderstandingToolAvailability(config)).toMatchObject({
      ok: true,
      providerId: 'google-gemini',
      model: 'custom-vision-without-modality-metadata',
      modelEntry: { capabilityConfidence: 'unknown' },
    });
    expect(listImageUnderstandingModelOptions(config)).toContainEqual(expect.objectContaining({
      providerId: 'google-gemini',
      model: 'custom-vision-without-modality-metadata',
      capabilityConfidence: 'unknown',
    }));
  });

  it('treats an empty modality array as unknown rather than explicit text-only', () => {
    const config = apiVisionConfig({
      officialToolSettings: {
        imageUnderstanding: {
          providerId: 'google-gemini',
          model: 'custom-vision-with-empty-modalities',
        },
      },
      presetCustomModels: {
        'google-gemini': [{
          model: 'custom-vision-with-empty-modalities',
          modelName: 'Custom Vision With Empty Modalities',
          modelSeries: 'custom',
          inputModalities: [],
        }],
      },
    });

    expect(resolveImageUnderstandingToolAvailability(config)).toMatchObject({
      ok: true,
      modelEntry: { capabilityConfidence: 'unknown' },
    });
  });

  it('projects positive LiteLLM cache evidence as inferred for an unknown offering', () => {
    const previousRoot = process.env.AGENTEAM_DATA_DIR;
    const tempHome = mkdtempSync(join(tmpdir(), 'ma-vision-options-'));
    const cacheDir = join(tempHome, '.agenteam', 'cache');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, 'litellm_model_prices.json'),
      JSON.stringify({
        'catalog-provider/unique-litellm-vision-model': {
          mode: 'chat',
          supports_vision: true,
        },
      }),
    );
    try {
      process.env.AGENTEAM_DATA_DIR = join(tempHome, '.agenteam');
      __resetModelCapabilityCacheForTests();
      const config = apiVisionConfig({
        presetCustomModels: {
          'google-gemini': [{
            model: 'unique-litellm-vision-model',
            modelName: 'Unique LiteLLM Vision Model',
            modelSeries: 'custom',
          }],
        },
      });

      expect(listImageUnderstandingModelOptions(config)).toContainEqual(expect.objectContaining({
        providerId: 'google-gemini',
        model: 'unique-litellm-vision-model',
        capabilityConfidence: 'inferred',
        capabilitySource: 'litellm',
      }));
    } finally {
      if (previousRoot === undefined) delete process.env.AGENTEAM_DATA_DIR;
      else process.env.AGENTEAM_DATA_DIR = previousRoot;
      __resetModelCapabilityCacheForTests();
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it('does not let fallback data override an explicit text-only custom declaration', () => {
    const config = apiVisionConfig({
      officialToolSettings: {
        imageUnderstanding: {
          providerId: 'google-gemini',
          model: 'custom-explicit-text-only',
        },
      },
      presetCustomModels: {
        'google-gemini': [{
          model: 'custom-explicit-text-only',
          modelName: 'Custom Explicit Text Only',
          modelSeries: 'custom',
          inputModalities: ['text'],
        }],
      },
    });

    expect(resolveImageUnderstandingToolAvailability(config)).toMatchObject({
      ok: false,
      reason: 'model-not-image-capable',
    });
    expect(listImageUnderstandingModelOptions(config)).not.toContainEqual(expect.objectContaining({
      providerId: 'google-gemini',
      model: 'custom-explicit-text-only',
    }));
  });

  it('filters image understanding out when the provider is globally disabled', () => {
    const config = apiVisionConfig({ disabledProviderIds: ['google-gemini'] });

    expect(resolveImageUnderstandingToolAvailability(config)).toMatchObject({
      ok: false,
      reason: 'provider-unavailable',
    });
    expect(getEffectiveOfficialToolIdsForSession(
      '/workspace',
      null,
      ENABLED_OFFICIAL_TOOLS,
      config,
    )).toEqual([]);
  });

  it('requires subscription providers to be verified before injection', () => {
    const unverifiedConfig = apiVisionConfig({
      officialToolSettings: {
        imageUnderstanding: {
          providerId: 'anthropic-sub',
          model: 'claude-sonnet-4-6',
        },
      },
      providerApiKeys: {},
      providerVerifyStatus: {},
    });

    expect(resolveImageUnderstandingToolAvailability(unverifiedConfig)).toMatchObject({
      ok: false,
      reason: 'subscription-not-verified',
    });
    expect(getEffectiveOfficialToolIdsForSession(
      '/workspace',
      null,
      ENABLED_OFFICIAL_TOOLS,
      unverifiedConfig,
    )).toEqual([]);

    const verifiedConfig = apiVisionConfig({
      officialToolSettings: unverifiedConfig.officialToolSettings,
      providerApiKeys: {},
      providerVerifyStatus: {
        'anthropic-sub': {
          status: 'valid',
          verifiedAt: '2026-06-28T00:00:00.000Z',
        },
      },
    });

    expect(resolveImageUnderstandingToolAvailability(verifiedConfig)).toMatchObject({
      ok: true,
      providerId: 'anthropic-sub',
      model: 'claude-sonnet-4-6',
    });
    expect(getEffectiveOfficialToolIdsForSession(
      '/workspace',
      null,
      ENABLED_OFFICIAL_TOOLS,
      verifiedConfig,
    )).toEqual(ENABLED_OFFICIAL_TOOLS);
  });
});

describe('plugins hub global + team override official tool resolution', () => {
  function withWorkspaceFiles(
    fn: (workspacePath: string) => void,
    options: {
      projects?: unknown[];
    } = {},
  ): void {
    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    const tempHome = mkdtempSync(join(tmpdir(), 'agenteam-official-tools-'));
    const agenteamDir = join(tempHome, '.agenteam');
    const workspacePath = join(agenteamDir, 'projects', 'butler-team');
    mkdirSync(workspacePath, { recursive: true });
    writeFileSync(
      join(agenteamDir, 'projects.json'),
      JSON.stringify(
        options.projects ?? [
          {
            id: 'proj-butler',
            name: '日常项目',
            displayName: '管家团队',
            path: workspacePath,
            agentId: 'agent-butler',
          },
        ],
      ),
    );
    try {
      process.env.HOME = tempHome;
      process.env.USERPROFILE = tempHome;
      fn(workspacePath);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
      rmSync(tempHome, { recursive: true, force: true });
    }
  }

  it('inherits globally enabled mail when team follows global (even with empty legacy enabledOfficialToolIds)', () => {
    withWorkspaceFiles((workspacePath) => {
      const config: AdminAppConfig = {
        enabledOfficialToolIds: [MAIL_TOOL_ID],
        agents: [
          {
            id: 'agent-butler',
            name: '管家团队',
            enabled: true,
            workspacePath,
            enabledOfficialToolIds: [],
          },
        ],
      };

      expect(getDefaultEnabledOfficialToolIdsForWorkspace(workspacePath, config)).toEqual([MAIL_TOOL_ID]);
    });
  });

  it('honors team explicit pluginOverrides.enabled for mail even when agent.enabledOfficialToolIds is unset or global is off', () => {
    withWorkspaceFiles((workspacePath) => {
      const configGlobalOn: AdminAppConfig = {
        enabledOfficialToolIds: [MAIL_TOOL_ID],
        agents: [
          {
            id: 'agent-butler',
            name: '管家团队',
            enabled: true,
            workspacePath,
            pluginOverrides: { enabled: [MAIL_TOOL_ID] },
          },
        ],
      };
      expect(getDefaultEnabledOfficialToolIdsForWorkspace(workspacePath, configGlobalOn)).toEqual([MAIL_TOOL_ID]);

      const configGlobalOff: AdminAppConfig = {
        enabledOfficialToolIds: [],
        agents: [
          {
            id: 'agent-butler',
            name: '管家团队',
            enabled: true,
            workspacePath,
            pluginOverrides: { enabled: [MAIL_TOOL_ID] },
          },
        ],
      };
      expect(getDefaultEnabledOfficialToolIdsForWorkspace(workspacePath, configGlobalOff)).toEqual([MAIL_TOOL_ID]);
    });
  });

  it('immediately grants mail to an existing frozen session once enabled in Plugins Hub, and revokes when team explicitly disables it', () => {
    withWorkspaceFiles((workspacePath) => {
      const frozenSessionMeta = {
        id: 'session-butler-1',
        agentDir: workspacePath,
        title: '管家负责人',
        createdAt: '2026-12-08T10:00:00.000Z',
        lastActiveAt: '2026-12-08T12:00:00.000Z',
        configSnapshotAt: '2026-12-08T10:00:00.000Z',
        enabledOfficialToolIds: [] as OfficialToolId[],
      };

      const enabledConfig: AdminAppConfig = {
        enabledOfficialToolIds: [MAIL_TOOL_ID],
        agents: [
          {
            id: 'agent-butler',
            name: '管家团队',
            enabled: true,
            workspacePath,
            pluginOverrides: { enabled: [MAIL_TOOL_ID] },
          },
        ],
      };
      expect(
        getEffectiveOfficialToolIdsForSession(workspacePath, frozenSessionMeta, undefined, enabledConfig),
      ).toEqual([MAIL_TOOL_ID]);

      const disabledConfig: AdminAppConfig = {
        enabledOfficialToolIds: [MAIL_TOOL_ID],
        agents: [
          {
            id: 'agent-butler',
            name: '管家团队',
            enabled: true,
            workspacePath,
            pluginOverrides: { disabled: [MAIL_TOOL_ID] },
          },
        ],
      };
      expect(
        getEffectiveOfficialToolIdsForSession(
          workspacePath,
          { ...frozenSessionMeta, enabledOfficialToolIds: [MAIL_TOOL_ID] },
          undefined,
          disabledConfig,
        ),
      ).toEqual([]);
    });
  });

  it('applies the same team feature override semantics to speech and vision official tools', () => {
    withWorkspaceFiles((workspacePath) => {
      const config = apiVisionConfig({
        enabledOfficialToolIds: [SPEECH_RECOGNITION_TOOL_ID],
        agents: [
          {
            id: 'agent-butler',
            name: '管家团队',
            enabled: true,
            workspacePath,
            pluginOverrides: {
              features: {
                'agenteam.vision': true,
                'agenteam.speech': false,
              },
            },
          },
        ],
      });

      expect(getDefaultEnabledOfficialToolIdsForWorkspace(workspacePath, config)).toEqual([
        IMAGE_UNDERSTANDING_TOOL_ID,
      ]);
    });
  });
});
