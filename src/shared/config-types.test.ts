import { describe, expect, it } from 'vitest';

import {
  DEFAULT_CLAUDE_TRANSCRIPT_CLEANUP_PERIOD_DAYS,
  DEFAULT_CONFIG,
  CODEX_SUBSCRIPTION_PROVIDER_ID,
  MANAGED_CODEX_PROVIDER,
  MANAGED_CODEX_REQUIRED_RUNTIME,
  PRESET_MCP_SERVERS,
  PRESET_PROVIDERS,
  SUBSCRIPTION_PROVIDER_ID,
  XAI_SUBSCRIPTION_PROVIDER_ID,
  applyManagedCodexProviderReadiness,
  getEffectiveModelAliases,
  getSystemPresetProjectMetadataPatch,
  isDefaultAssistantWorkspacePath,
  getManagedCodexProviderReadiness,
  isManagedCodexRequiredRuntimeInstalled,
  isManagedCodexProviderGateEnabled,
  isManagedCodexRuntimeUsable,
  isManagedCodexSubscriptionAuthValid,
  mergePresetModelWithCustomEntry,
  normalizeChatQueueResponseMode,
  normalizeClaudeTranscriptCleanupPeriodDays,
  normalizeProviderOrder,
  shouldAutoUpdateManagedCodexRuntime,
  splitProviderModelInput,
  withManagedCodexRuntimeModels,
  withManagedCodexProviderCatalog,
} from './config-types';
import managedCodexRuntimeLock from './managed-codex-runtime.json';

describe('MCP presets', () => {
  it('keeps standard Playwright generic and exposes the managed Browser separately', () => {
    expect(PRESET_MCP_SERVERS.find(server => server.id === 'playwright')).toMatchObject({
      type: 'stdio',
      command: '__bundled_playwright_mcp__',
      args: [],
    });
    expect(PRESET_MCP_SERVERS.find(server => server.id === 'agenteam-browser')).toMatchObject({
      name: '浏览器',
      command: '__browser_host__',
    });
    expect(DEFAULT_CONFIG.mcpEnabledServers ?? []).not.toContain('agenteam-browser');
  });

  it('keeps Tavily credentials out of the URL and projects them through an auth header', () => {
    const tavily = PRESET_MCP_SERVERS.find(server => server.id === 'tavily-search');

    expect(tavily).toMatchObject({
      type: 'http',
      url: 'https://mcp.tavily.com/mcp/',
      headers: { Authorization: 'Bearer {{TAVILY_API_KEY}}' },
      requiresConfig: ['TAVILY_API_KEY'],
    });
    expect(tavily?.url).not.toContain('TAVILY_API_KEY');
  });

  it('presets GitHub, Figma, Amap and Feishu without putting credentials in URLs or argv', () => {
    const byId = (id: string) => PRESET_MCP_SERVERS.find(server => server.id === id);
    expect(byId('github')).toMatchObject({
      type: 'http',
      url: 'https://api.githubcopilot.com/mcp/',
      headers: { Authorization: 'Bearer {{GITHUB_PERSONAL_ACCESS_TOKEN}}' },
      requiresConfig: ['GITHUB_PERSONAL_ACCESS_TOKEN'],
    });
    // Figma's desktop server is local and needs no secret.
    expect(byId('figma')).toMatchObject({ type: 'http', url: 'http://127.0.0.1:3845/mcp' });
    expect(byId('figma')?.requiresConfig).toBeUndefined();
    // stdio presets read their secrets from env (mcpServerEnv), never from args.
    expect(byId('amap-maps')).toMatchObject({
      type: 'stdio',
      command: 'npx',
      args: ['-y', '@amap/amap-maps-mcp-server'],
      requiresConfig: ['AMAP_MAPS_API_KEY'],
    });
    expect(byId('feishu')).toMatchObject({
      type: 'stdio',
      command: 'npx',
      args: ['-y', '@larksuiteoapi/lark-mcp', 'mcp'],
      requiresConfig: ['APP_ID', 'APP_SECRET'],
    });
    for (const server of PRESET_MCP_SERVERS) {
      expect(server.url ?? '', server.id).not.toMatch(/\{\{/);
      expect((server.args ?? []).join(' '), server.id).not.toMatch(/\{\{/);
    }
  });
});

// normalizeProviderOrder reconciles a persisted provider order against the set
// of providers that actually exist now: honor the saved order, drop stale/
// unknown ids, dedupe, then append any known providers the order didn't mention
// (newly added), with explicit placement policies for recommended/subscription
// providers. Drift here scrambles or drops providers from the picker.
describe('normalizeProviderOrder', () => {
  it('defaults to Claude subscription/API, ChatGPT, DeepSeek, Grok when nothing is saved', () => {
    const ids = withManagedCodexProviderCatalog(PRESET_PROVIDERS, DEFAULT_CONFIG)
      .map(provider => provider.id);
    const ordered = normalizeProviderOrder(ids);
    expect(ordered.slice(0, 5)).toEqual([
      SUBSCRIPTION_PROVIDER_ID, 'anthropic-api',
      CODEX_SUBSCRIPTION_PROVIDER_ID, 'deepseek', XAI_SUBSCRIPTION_PROVIDER_ID,
    ]);
    expect(new Set(ordered)).toEqual(new Set(ids));
    expect(normalizeProviderOrder(ids, [])).toEqual(ordered);
  });

  it('honors the saved order, then appends known providers missing from it', () => {
    expect(normalizeProviderOrder(['a', 'b', 'c'], ['c', 'a'])).toEqual(['c', 'a', 'b']);
  });

  it('restores ZenMux with its Anthropic endpoint and dynamic defaults', () => {
    const preset = PRESET_PROVIDERS.find(provider => provider.id === 'zenmux');
    expect(preset).toMatchObject({
      isBuiltin: true,
      authType: 'auth_token',
      config: { baseUrl: 'https://zenmux.ai/api/anthropic' },
      primaryModel: '',
    });
    expect(preset?.models).toEqual([]);
  });

  it('keeps every saved relative position and drops retired provider ids', () => {
    const ids = withManagedCodexProviderCatalog(PRESET_PROVIDERS, DEFAULT_CONFIG)
      .map(provider => provider.id);
    expect(ids).not.toContain('tokendance');
    expect(ids).not.toContain('opencode-go');
    const saved = ['unknown', 'deepseek', 'tokendance', 'opencode-go', SUBSCRIPTION_PROVIDER_ID];
    const ordered = normalizeProviderOrder(ids, saved);
    expect(ordered.slice(0, 2)).toEqual(['deepseek', SUBSCRIPTION_PROVIDER_ID]);
    expect(ordered).not.toContain('tokendance');
    expect(ordered).not.toContain('opencode-go');
    expect(ordered).not.toContain('unknown');
    expect(new Set(ordered).size).toBe(ids.length);
    expect(normalizeProviderOrder(ids, ordered)).toEqual(ordered);
    expect(saved).toEqual(['unknown', 'deepseek', 'tokendance', 'opencode-go', SUBSCRIPTION_PROVIDER_ID]);
  });

  it('places newly introduced Codex subscription after Anthropic subscription when the saved order is missing it', () => {
    expect(normalizeProviderOrder(
      [SUBSCRIPTION_PROVIDER_ID, CODEX_SUBSCRIPTION_PROVIDER_ID, 'anthropic-api', 'deepseek'],
      [SUBSCRIPTION_PROVIDER_ID, 'anthropic-api', 'deepseek'],
    )).toEqual([
      SUBSCRIPTION_PROVIDER_ID,
      CODEX_SUBSCRIPTION_PROVIDER_ID,
      'anthropic-api',
      'deepseek',
    ]);
  });

  it('honors an explicit saved Codex subscription position', () => {
    expect(normalizeProviderOrder(
      [SUBSCRIPTION_PROVIDER_ID, CODEX_SUBSCRIPTION_PROVIDER_ID, 'anthropic-api', 'deepseek'],
      ['deepseek', CODEX_SUBSCRIPTION_PROVIDER_ID, SUBSCRIPTION_PROVIDER_ID],
    )).toEqual([
      'deepseek',
      CODEX_SUBSCRIPTION_PROVIDER_ID,
      SUBSCRIPTION_PROVIDER_ID,
      'anthropic-api',
    ]);
  });

  it('places Grok after Codex when present and after Anthropic otherwise', () => {
    expect(normalizeProviderOrder(
      [SUBSCRIPTION_PROVIDER_ID, CODEX_SUBSCRIPTION_PROVIDER_ID, XAI_SUBSCRIPTION_PROVIDER_ID, 'anthropic-api'],
      [SUBSCRIPTION_PROVIDER_ID, 'anthropic-api'],
    )).toEqual([
      SUBSCRIPTION_PROVIDER_ID,
      CODEX_SUBSCRIPTION_PROVIDER_ID,
      XAI_SUBSCRIPTION_PROVIDER_ID,
      'anthropic-api',
    ]);
    expect(normalizeProviderOrder(
      [SUBSCRIPTION_PROVIDER_ID, XAI_SUBSCRIPTION_PROVIDER_ID, 'anthropic-api'],
      [SUBSCRIPTION_PROVIDER_ID, 'anthropic-api'],
    )).toEqual([
      SUBSCRIPTION_PROVIDER_ID,
      XAI_SUBSCRIPTION_PROVIDER_ID,
      'anthropic-api',
    ]);
  });

  it('drops ids in the order that are no longer known', () => {
    expect(normalizeProviderOrder(['a', 'b'], ['stale', 'a'])).toEqual(['a', 'b']);
  });

  it('dedupes repeated ids in the saved order', () => {
    expect(normalizeProviderOrder(['a', 'b'], ['a', 'a', 'b', 'b'])).toEqual(['a', 'b']);
  });

  it('falls back to the known order when no saved order is given', () => {
    expect(normalizeProviderOrder(['a', 'b', 'c'])).toEqual(['a', 'b', 'c']);
    expect(normalizeProviderOrder(['a', 'b'], [])).toEqual(['a', 'b']);
  });

  it('returns empty for no known providers', () => {
    expect(normalizeProviderOrder([], ['a', 'b'])).toEqual([]);
  });
});

describe('Grok subscription preset', () => {
  it('defaults to Grok 4.6 while keeping the previous core models available', () => {
    const grok = PRESET_PROVIDERS.find(provider => provider.id === XAI_SUBSCRIPTION_PROVIDER_ID);
    expect(grok?.primaryModel).toBe('grok-4.6');
    expect(grok?.models.map(model => model.model)).toEqual([
      'grok-4.6',
      'grok-4.5',
      'grok-composer-2.5-fast',
    ]);
    expect(grok?.modelAliases).toEqual({
      fable: 'grok-4.6',
      sonnet: 'grok-4.6',
      opus: 'grok-4.6',
      haiku: 'grok-composer-2.5-fast',
    });
    expect(grok?.models[0]).toMatchObject({
      modelName: 'Grok 4.6',
      contextLength: 500_000,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      source: 'preset',
    });
  });
});

describe('mergePresetModelWithCustomEntry', () => {
  const preset = {
    model: 'claude-fable-5',
    modelName: 'Claude Fable 5',
    modelSeries: 'claude',
    contextLength: 200_000,
    inputModalities: ['text'],
    source: 'preset' as const,
  };

  it('lets manual custom entries override bundled preset fields', () => {
    expect(mergePresetModelWithCustomEntry(preset, {
      model: 'claude-fable-5',
      modelName: 'Fable via proxy',
      modelSeries: 'claude',
      contextLength: 1_000_000,
      inputModalities: ['text', 'image'],
      source: 'manual',
    })).toMatchObject({
      modelName: 'Fable via proxy',
      contextLength: 1_000_000,
      inputModalities: ['text', 'image'],
    });
  });

  it('treats legacy source-less custom entries as user-authored overrides', () => {
    expect(mergePresetModelWithCustomEntry(preset, {
      model: 'claude-fable-5',
      modelName: 'Legacy override',
      modelSeries: 'claude',
      contextLength: 512_000,
    })).toMatchObject({
      modelName: 'Legacy override',
      contextLength: 512_000,
    });
  });

  it('uses discovered entries only to fill fields missing from the preset', () => {
    expect(mergePresetModelWithCustomEntry(preset, {
      model: 'claude-fable-5',
      modelName: 'Discovered name',
      modelSeries: 'claude',
      contextLength: 1_000_000,
      inputModalities: ['text', 'image'],
      source: 'discovered',
    })).toMatchObject({
      modelName: 'Claude Fable 5',
      contextLength: 200_000,
      inputModalities: ['text'],
    });
  });

  it('fills discovered metadata when the bundled preset leaves a field empty', () => {
    expect(mergePresetModelWithCustomEntry(
      { ...preset, contextLength: undefined, inputModalities: undefined },
      {
        model: 'claude-fable-5',
        modelName: 'Discovered name',
        modelSeries: 'claude',
        contextLength: 1_000_000,
        inputModalities: ['text', 'image'],
        source: 'discovered',
      },
    )).toMatchObject({
      modelName: 'Claude Fable 5',
      contextLength: 1_000_000,
      inputModalities: ['text', 'image'],
    });
  });
});

describe('splitProviderModelInput', () => {
  it('preserves a single model id when no comma separator is present', () => {
    expect(splitProviderModelInput(' sensenova-6.7-flash-lite ')).toEqual(['sensenova-6.7-flash-lite']);
  });

  it('splits ASCII and Chinese comma-separated model ids and trims whitespace', () => {
    expect(splitProviderModelInput('m1, m2， m3')).toEqual(['m1', 'm2', 'm3']);
  });

  it('drops empty segments created by extra separators', () => {
    expect(splitProviderModelInput(' m1, ,，m2，')).toEqual(['m1', 'm2']);
  });
});

describe('normalizeClaudeTranscriptCleanupPeriodDays', () => {
  it('uses a one-year default for missing or invalid values', () => {
    expect(DEFAULT_CONFIG.claudeTranscriptCleanupPeriodDays).toBe(DEFAULT_CLAUDE_TRANSCRIPT_CLEANUP_PERIOD_DAYS);
    expect(DEFAULT_CLAUDE_TRANSCRIPT_CLEANUP_PERIOD_DAYS).toBe(365);
    expect(normalizeClaudeTranscriptCleanupPeriodDays(undefined)).toBe(365);
    expect(normalizeClaudeTranscriptCleanupPeriodDays(Number.NaN)).toBe(365);
    expect(normalizeClaudeTranscriptCleanupPeriodDays('bad')).toBe(365);
  });

  it('passes a positive integer day count to the SDK settings layer', () => {
    expect(normalizeClaudeTranscriptCleanupPeriodDays(30)).toBe(30);
    expect(normalizeClaudeTranscriptCleanupPeriodDays('180')).toBe(180);
    expect(normalizeClaudeTranscriptCleanupPeriodDays(30.9)).toBe(30);
    expect(normalizeClaudeTranscriptCleanupPeriodDays(0)).toBe(1);
    expect(normalizeClaudeTranscriptCleanupPeriodDays(-12)).toBe(1);
  });
});

describe('normalizeChatQueueResponseMode', () => {
  it('defaults to realtime and accepts only the turn override', () => {
    expect(DEFAULT_CONFIG.chatQueueResponseMode).toBe('realtime');
    expect(normalizeChatQueueResponseMode(undefined)).toBe('realtime');
    expect(normalizeChatQueueResponseMode('realtime')).toBe('realtime');
    expect(normalizeChatQueueResponseMode('turn')).toBe('turn');
    expect(normalizeChatQueueResponseMode('invalid')).toBe('realtime');
  });
});

describe('Chat history entry developer gate', () => {
  it('defaults the legacy Chat history entry to hidden', () => {
    expect(DEFAULT_CONFIG.showChatHistoryEntry).toBe(false);
  });
});

describe('Zhipu preset models', () => {
  it('ships GLM-5.3, GLM-5.3 Flash and GLM-5 Turbo in both presets and defaults to GLM-5.3', () => {
    for (const providerId of ['zhipu', 'zhipu-ai']) {
      const provider = PRESET_PROVIDERS.find(p => p.id === providerId);
      const model = provider?.models.find(m => m.model === 'glm-5.3');

      expect(provider?.primaryModel).toBe('glm-5.3');
      expect(provider?.models.map(item => item.model)).toEqual(['glm-5.3', 'glm-5.3-flash', 'glm-5-turbo']);
      expect(model).toMatchObject({
        modelName: 'GLM 5.3',
        modelSeries: 'zhipu',
        contextLength: 1_000_000,
        maxOutputTokens: 131_072,
        inputModalities: ['text'],
      });
      expect(provider?.modelAliases).toEqual({
        opus: 'glm-5.3',
        sonnet: 'glm-5.3',
        haiku: 'glm-5-turbo',
      });
    }
  });
});

describe('Moonshot preset models', () => {
  it('defaults the official API preset to Kimi K3 and ships only the current catalog', () => {
    const provider = PRESET_PROVIDERS.find(p => p.id === 'moonshot');

    expect(provider?.primaryModel).toBe('kimi-k3');
    expect(provider?.models.map(model => model.model)).toEqual([
      'kimi-k3',
      'kimi-k2.6',
      'kimi-k2.7-code',
    ]);
    expect(provider?.models.find(model => model.model === 'kimi-k3')).toMatchObject({
      contextLength: 1_048_576,
      inputModalities: ['text', 'image', 'video'],
    });
    expect(provider?.models.find(model => model.model === 'kimi-k2.7-code')).toMatchObject({
      contextLength: 262_144,
    });
  });

  it('adds both K3 variants to Kimi Code with their provider-specific model IDs', () => {
    const provider = PRESET_PROVIDERS.find(p => p.id === 'moonshot-coding');

    expect(provider?.primaryModel).toBe('kimi-for-coding');
    expect(provider?.models.map(model => model.model)).toEqual([
      'kimi-for-coding',
      'k3',
      'k3-256k',
    ]);
    expect(provider?.models.find(model => model.model === 'k3')).toMatchObject({
      modelName: 'Kimi K3',
      contextLength: 1_048_576,
      inputModalities: ['text', 'image', 'video'],
    });
    expect(provider?.models.find(model => model.model === 'k3-256k')).toMatchObject({
      contextLength: 262_144,
      inputModalities: ['text', 'image'],
    });
  });
});

describe('MiniMax preset models', () => {
  it('keeps only M3 and the M2.7 variants and defaults to M3', () => {
    const provider = PRESET_PROVIDERS.find(p => p.id === 'minimax');

    expect(provider?.primaryModel).toBe('MiniMax-M3');
    expect(provider?.models.map(model => model.model)).toEqual([
      'MiniMax-M3',
      'MiniMax-M2.7',
      'MiniMax-M2.7-highspeed',
    ]);
    expect(provider?.modelAliases).toEqual({
      sonnet: 'MiniMax-M3',
      opus: 'MiniMax-M3',
      haiku: 'MiniMax-M2.7-highspeed',
    });
  });
});

describe('Google Gemini preset models', () => {
  it('ships only the current Gemini family and defaults to Gemini 3.6 Flash', () => {
    const provider = PRESET_PROVIDERS.find(p => p.id === 'google-gemini');

    expect(provider?.primaryModel).toBe('gemini-3.6-flash');
    expect(provider?.models.map(model => model.model)).toEqual([
      'gemini-3.6-flash',
      'gemini-3.5-flash-lite',
      'gemini-3-pro-preview',
    ]);
    expect(provider?.modelAliases).toEqual({
      sonnet: 'gemini-3-pro-preview',
      opus: 'gemini-3-pro-preview',
      haiku: 'gemini-3.6-flash',
    });
  });
});

describe('Anthropic preset models', () => {
  it.each([SUBSCRIPTION_PROVIDER_ID, 'anthropic-api'])('offers Claude 5.6 first and keeps pinned 5.5 models on %s', id => {
    const provider = PRESET_PROVIDERS.find(p => p.id === id);
    expect(provider?.primaryModel).toBe('claude-sonnet-5-6');
    expect(provider?.modelAliases).toEqual({
      fable: 'claude-fable-5',
      opus: 'claude-opus-5-6',
      sonnet: 'claude-sonnet-5-6',
      haiku: 'claude-haiku-4-5',
    });

    const models = new Map(provider?.models.map(model => [model.model, model]));
    expect(provider?.models.slice(0, 6).map(model => model.model)).toEqual([
      'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5',
    ]);
    expect(models.get('claude-fable-5-1')).toMatchObject({
      contextLength: 1_000_000,
      maxOutputTokens: 128_000,
      inputModalities: ['text', 'image'],
    });
    expect(models.get('claude-opus-5-5')).toMatchObject({
      contextLength: 1_000_000,
      maxOutputTokens: 128_000,
      inputModalities: ['text', 'image'],
    });
    expect(models.get('claude-sonnet-5-5')).toMatchObject({
      contextLength: 1_000_000,
      maxOutputTokens: 128_000,
      inputModalities: ['text', 'image'],
    });
    expect(models.get('claude-opus-5')).toMatchObject({
      contextLength: 1_000_000,
      maxOutputTokens: 128_000,
      inputModalities: ['text', 'image'],
    });
    expect(models.get('claude-fable-5')).toMatchObject({
      contextLength: 1_000_000,
      maxOutputTokens: 128_000,
      inputModalities: ['text', 'image'],
    });
    expect(models.get('claude-sonnet-5')).toMatchObject({
      contextLength: 1_000_000,
      maxOutputTokens: 128_000,
      inputModalities: ['text', 'image'],
    });
    expect(models.get('claude-haiku-4-5')).toMatchObject({
      contextLength: 200_000,
      maxOutputTokens: 64_000,
    });
    for (const family of ['Opus', 'Sonnet']) {
      expect(models.get(`claude-${family.toLowerCase()}-5-6`)).toMatchObject({
        modelName: `Claude ${family} 5.6`, modelSeries: 'claude',
        contextLength: 1_000_000, maxOutputTokens: 128_000, supportsThinking: true,
        inputModalities: ['text', 'image', 'pdf'], releaseDate: '2026-12-21',
      });
    }
  });
});

describe('model aliases', () => {
  it('backfills fable from opus for third-party preset aliases', () => {
    const provider = PRESET_PROVIDERS.find(p => p.id === 'zhipu');
    expect(provider).toBeTruthy();
    expect(getEffectiveModelAliases(provider!)).toEqual({
      fable: 'glm-5.3',
      opus: 'glm-5.3',
      sonnet: 'glm-5.3',
      haiku: 'glm-5-turbo',
    });
  });
});

describe('default assistant identity', () => {
  const preset = { id: 'p', path: '/w', name: 'atmer' } as Parameters<typeof getSystemPresetProjectMetadataPatch>[0];

  it('names the first-launch preset 默认项目 with the default pixel lead avatar', () => {
    const patch = getSystemPresetProjectMetadataPatch(preset, 'atmer');
    expect(patch).toMatchObject({
      systemPresetId: 'atmer',
      templateId: 'atmer',
      displayName: '默认项目',
      icon: 'pixel-lead',
    });
  });

  it('names the first-launch project in the UI locale it is created under', () => {
    expect(getSystemPresetProjectMetadataPatch(preset, 'atmer', 'zh-CN').displayName).toBe('默认项目');
    expect(getSystemPresetProjectMetadataPatch(preset, 'atmer', 'en-US').displayName).toBe('Default project');
  });

  it('repairs the legacy Chinese project name once, even after switching UI languages', () => {
    const legacy = { ...preset, displayName: '默认设置' };
    const patch = getSystemPresetProjectMetadataPatch(legacy, 'atmer', 'en-US');
    expect(patch.displayName).toBe('默认项目');
    expect(getSystemPresetProjectMetadataPatch({ ...legacy, ...patch }, 'atmer', 'en-US')).toEqual({});
  });

  it('finds the default assistant folder under projects/atmer', () => {
    expect(isDefaultAssistantWorkspacePath('/home/me/.agenteam/projects/atmer')).toBe(true);
    expect(isDefaultAssistantWorkspacePath(String.raw`C:\Users\me\.agenteam\projects\atmer`)).toBe(true);
    expect(isDefaultAssistantWorkspacePath('/home/me/notes')).toBe(false);
  });

  it('keeps a name and icon the user picked', () => {
    const patch = getSystemPresetProjectMetadataPatch({ ...preset, displayName: '阿福', icon: 'cat' }, 'atmer');
    expect(patch.displayName).toBeUndefined();
    expect(patch.icon).toBeUndefined();
  });
});

describe('CLI tool registry defaults', () => {
  it('keeps the experimental registry off by default', () => {
    expect(DEFAULT_CONFIG.cliToolRegistryEnabled).toBe(false);
  });
});

describe('Managed Codex provider readiness', () => {
  it('derives every shared runtime identity field from the single lock', () => {
    expect(MANAGED_CODEX_REQUIRED_RUNTIME.version).toBe(managedCodexRuntimeLock.version);
    expect(MANAGED_CODEX_REQUIRED_RUNTIME.runtimeSet).toBe(`codex-${managedCodexRuntimeLock.version}`);
    expect(MANAGED_CODEX_REQUIRED_RUNTIME.manifestBaseUrl).toBe(
      `https://download.agenteamhub.com/components/codex/runtime-sets/codex-${managedCodexRuntimeLock.version}`,
    );
  });

  it('auto-updates stale installs and retries a failed upgrade on the next App launch', () => {
    const staleInstall = {
      installedVersion: '0.0.0-previous',
      requiredVersion: MANAGED_CODEX_REQUIRED_RUNTIME.version,
    };

    expect(shouldAutoUpdateManagedCodexRuntime({
      managedCodexProviderDevGate: true,
      managedCodexRuntimeInstall: { status: 'installed', ...staleInstall },
    })).toBe(true);
    expect(shouldAutoUpdateManagedCodexRuntime({
      managedCodexProviderDevGate: true,
      managedCodexRuntimeInstall: { status: 'update-required', ...staleInstall },
    })).toBe(true);
    expect(shouldAutoUpdateManagedCodexRuntime({
      managedCodexProviderDevGate: true,
      managedCodexRuntimeInstall: { status: 'error', ...staleInstall },
    })).toBe(true);
    expect(shouldAutoUpdateManagedCodexRuntime({
      managedCodexProviderDevGate: true,
      managedCodexRuntimeInstall: {
        status: 'error',
        installedVersion: MANAGED_CODEX_REQUIRED_RUNTIME.version,
      },
    })).toBe(true);
    expect(shouldAutoUpdateManagedCodexRuntime({
      managedCodexProviderDevGate: true,
      managedCodexRuntimeInstall: { status: 'downloading', ...staleInstall },
    })).toBe(true);
    expect(shouldAutoUpdateManagedCodexRuntime({
      managedCodexProviderDevGate: true,
      managedCodexRuntimeInstall: { status: 'checking', ...staleInstall },
    })).toBe(true);
  });

  it('keeps a verified stale runtime usable while its replacement downloads or retries', () => {
    const staleVersion = '0.0.0-previous';
    expect(isManagedCodexRuntimeUsable({
      status: 'downloading',
      usable: true,
      installedVersion: staleVersion,
    })).toBe(true);
    expect(isManagedCodexRuntimeUsable({
      status: 'error',
      usable: true,
      installedVersion: staleVersion,
    })).toBe(true);
    expect(isManagedCodexRuntimeUsable({
      status: 'update-required',
      installedVersion: staleVersion,
    })).toBe(false);
    expect(isManagedCodexRuntimeUsable({
      status: 'update-required',
      usable: false,
      installedVersion: staleVersion,
    })).toBe(false);
  });

  it('does not auto-download for new users or retry a failed first install', () => {
    expect(shouldAutoUpdateManagedCodexRuntime({
      managedCodexProviderDevGate: true,
    })).toBe(false);
    expect(shouldAutoUpdateManagedCodexRuntime({
      managedCodexProviderDevGate: true,
      managedCodexRuntimeInstall: { status: 'not-installed' },
    })).toBe(false);
    expect(shouldAutoUpdateManagedCodexRuntime({
      managedCodexProviderDevGate: true,
      managedCodexRuntimeInstall: { status: 'error' },
    })).toBe(false);
    expect(shouldAutoUpdateManagedCodexRuntime({
      managedCodexProviderDevGate: false,
      managedCodexRuntimeInstall: {
        status: 'update-required',
        installedVersion: '0.0.0-previous',
      },
    })).toBe(false);
  });

  it('defaults the developer gate on but still honors explicit disablement', () => {
    expect(DEFAULT_CONFIG.managedCodexProviderDevGate).toBe(true);
    expect(isManagedCodexProviderGateEnabled({})).toBe(false);
    expect(isManagedCodexProviderGateEnabled({ managedCodexProviderDevGate: true })).toBe(true);
    expect(isManagedCodexProviderGateEnabled({ managedCodexProviderDevGate: false })).toBe(false);
  });

  it('keeps the provider out of the catalogue while the developer gate is explicitly off', () => {
    expect(withManagedCodexProviderCatalog([MANAGED_CODEX_PROVIDER], {
      managedCodexProviderDevGate: false,
    }).some(provider => provider.id === CODEX_SUBSCRIPTION_PROVIDER_ID)).toBe(false);
  });

  it('inserts the provider after Anthropic subscription in the default catalogue', () => {
    const catalog = withManagedCodexProviderCatalog(PRESET_PROVIDERS, DEFAULT_CONFIG);

    const subscriptionIndex = catalog.findIndex(provider => provider.id === SUBSCRIPTION_PROVIDER_ID);
    expect(subscriptionIndex).toBeGreaterThanOrEqual(0);
    expect(catalog[subscriptionIndex + 1]?.id).toBe(CODEX_SUBSCRIPTION_PROVIDER_ID);
  });

  it('shows the provider card by default but keeps it unselectable until ready', () => {
    const catalog = withManagedCodexProviderCatalog([], DEFAULT_CONFIG);
    const providers = applyManagedCodexProviderReadiness(catalog, DEFAULT_CONFIG);

    expect(catalog.map(provider => provider.id)).toEqual([CODEX_SUBSCRIPTION_PROVIDER_ID]);
    expect(providers[0].enabled).toBeUndefined();
    expect(providers[0].runtimeReady).toBe(false);
    expect(getManagedCodexProviderReadiness(DEFAULT_CONFIG).reason).toBe('runtime-not-installed');
  });

  it('derives Codex subscription models from the managed runtime model list', () => {
    const provider = withManagedCodexRuntimeModels(MANAGED_CODEX_PROVIDER, [
      { value: 'gpt-5.1', displayName: 'GPT-5.1', defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'future-tier', description: 'Native description' }] },
      { value: 'gpt-5', displayName: 'GPT-5', isDefault: true },
      { value: '', displayName: '默认', isDefault: true },
      { value: 'gpt-5', displayName: 'duplicate' },
    ]);

    expect(MANAGED_CODEX_PROVIDER.models).toEqual([]);
    expect(provider.primaryModel).toBe('gpt-5');
    expect(provider.models.map(model => model.model)).toEqual(['gpt-5.1', 'gpt-5']);
    expect(provider.models[0]).toMatchObject({
      modelName: 'GPT-5.1',
      defaultReasoningEffort: 'low',
      supportedReasoningEfforts: [{ reasoningEffort: 'future-tier', description: 'Native description' }],
      modelSeries: 'codex',
      source: 'discovered',
    });
  });

  it('requires exact runtime version, subscription auth, and no explicit disablement', () => {
    const runtime = {
      status: 'installed' as const,
      usable: true,
      installedVersion: MANAGED_CODEX_REQUIRED_RUNTIME.version,
      requiredVersion: MANAGED_CODEX_REQUIRED_RUNTIME.version,
    };
    const auth = {
      status: 'valid' as const,
      authMethod: 'chatgpt' as const,
    };

    expect(isManagedCodexRequiredRuntimeInstalled(runtime)).toBe(true);
    expect(isManagedCodexSubscriptionAuthValid(auth)).toBe(true);
    expect(getManagedCodexProviderReadiness({
      managedCodexProviderDevGate: true,
      managedCodexRuntimeInstall: runtime,
      managedCodexAuth: auth,
    })).toMatchObject({
      visible: true,
      selectable: true,
      reason: 'ready',
    });
  });

  it('keeps a verified stale runtime selectable while the required version updates', () => {
    expect(getManagedCodexProviderReadiness({
      managedCodexProviderDevGate: true,
      managedCodexRuntimeInstall: {
        status: 'downloading',
        usable: true,
        installedVersion: '0.0.0-previous',
        requiredVersion: MANAGED_CODEX_REQUIRED_RUNTIME.version,
      },
      managedCodexAuth: {
        status: 'valid',
        authMethod: 'chatgpt',
      },
    })).toMatchObject({
      visible: true,
      selectable: true,
      reason: 'ready',
    });
  });

  it('does not treat Codex API-key auth as subscription readiness', () => {
    expect(isManagedCodexSubscriptionAuthValid({
      status: 'valid',
      authMethod: 'api-key',
    })).toBe(false);
  });

  it('preserves explicit provider disablement even after readiness succeeds', () => {
    const providers = applyManagedCodexProviderReadiness([
      { ...MANAGED_CODEX_PROVIDER, enabled: false },
    ], {
      managedCodexProviderDevGate: true,
      disabledProviderIds: [CODEX_SUBSCRIPTION_PROVIDER_ID],
      managedCodexRuntimeInstall: {
        status: 'installed',
        usable: true,
        installedVersion: MANAGED_CODEX_REQUIRED_RUNTIME.version,
      },
      managedCodexAuth: {
        status: 'valid',
        authMethod: 'chatgpt',
      },
    });

    expect(providers[0].enabled).toBe(false);
    expect(providers[0].runtimeReady).toBe(true);
  });
});

describe('model conversation update authority', () => {
  const model = { model: 'exact-model', modelName: 'Model', modelSeries: 'test' };
  const curated = { ...model, conversationUpdates: { 'openai:responses': { systemPrompt: 'in-history' as const, tools: 'additional-tools' as const } } };
  const alternative = { 'openai:responses': { systemPrompt: 'in-history' as const, tools: 'tool-search' as const } };

  it('preserves curated declarations against discovered replacements and fills absent declarations', () => {
    expect(mergePresetModelWithCustomEntry(curated, { ...model, source: 'discovered', conversationUpdates: alternative }).conversationUpdates)
      .toEqual(curated.conversationUpdates);
    expect(mergePresetModelWithCustomEntry(model, { ...model, source: 'discovered', conversationUpdates: alternative }).conversationUpdates)
      .toEqual(alternative);
  });

  it('honors explicit manual declaration changes and explicit removal without restoring the preset', () => {
    expect(mergePresetModelWithCustomEntry(curated, { ...model, source: 'manual', conversationUpdates: alternative }).conversationUpdates)
      .toEqual(alternative);
    expect(mergePresetModelWithCustomEntry(curated, { ...model, source: 'manual', conversationUpdates: {} }).conversationUpdates)
      .toEqual({});
  });
});

describe('DeepSeek preset model labels', () => {
  it('labels deepseek-flash as DeepSeek V4.1 Flash 1214 without changing API model ids', () => {
    const deepseek = PRESET_PROVIDERS.find(provider => provider.id === 'deepseek');
    expect(deepseek).toBeDefined();
    expect(deepseek?.primaryModel).toBe('deepseek-flash');
    expect(deepseek?.modelAliases).toEqual({
      sonnet: 'deepseek-flash',
      opus: 'deepseek-v4-pro',
      haiku: 'deepseek-flash',
    });

    const flash = deepseek?.models.find(model => model.model === 'deepseek-flash');
    expect(flash).toMatchObject({
      model: 'deepseek-flash',
      modelName: 'DeepSeek V4.1 Flash 1214',
      modelSeries: 'deepseek',
      contextLength: 1_000_000,
      maxOutputTokens: 384_000,
      inputModalities: ['text', 'image'],
    });

    const pro = deepseek?.models.find(model => model.model === 'deepseek-v4-pro');
    expect(pro).toMatchObject({ model: 'deepseek-v4-pro', modelName: 'DeepSeek V4 Pro' });
  });
});
