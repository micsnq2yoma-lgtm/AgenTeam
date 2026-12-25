import * as browserMock from '@/utils/browserMock';
vi.mock('@tauri-apps/api/path', async importOriginal => ({
  ...await importOriginal<typeof import('@tauri-apps/api/path')>(),
  join: async (...parts: string[]) => parts.join('/'),
}));
import * as configStore from './configStore';
import * as projectService from './projectService';
import { DEFAULT_CONFIG, type Project } from '../types';
import { emit } from '@tauri-apps/api/event';
vi.mock('@tauri-apps/api/event', () => ({ emit: vi.fn(async () => undefined) }));
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  notifyConfigChanged,
  atomicModifyConfig,
  CONFIG_CHANGED_EVENT,
  ensureManagedCodexProviderDevGateDefault,
  loadAppConfig,
  purgeRetiredProviderConfig,
  saveAppConfig,
} from './appConfigService';

// Issue #303: env-only edits (e.g. user saves MINERU_API_KEY via Settings) used
// to land on disk silently. ConfigProvider's React state never refreshed, so
// Chat's effect couldn't react to mcpServerEnv changes and the live sidecar
// kept a stale `currentMcpServers` (no env) until the user manually switched
// tabs. atomicModifyConfig is the single chokepoint for renderer writes — it
// MUST fire CONFIG_CHANGED_EVENT after a real diff so all consumers re-sync.
//
// Runs in jsdom (DOM pool); browser-dev-mode (localhost hostname) short-circuits
// the Tauri lock path. The behavior under withConfigLock is identical — see
// the production branch in appConfigService.atomicModifyConfig.

describe('atomicModifyConfig — CONFIG_CHANGED_EVENT dispatch (issue #303)', () => {
  let received: Array<{ reason: string } | null>;
  let handler: (e: Event) => void;

  beforeEach(() => {
    localStorage.clear();
    received = [];
    handler = (e: Event) => {
      const ce = e as CustomEvent;
      received.push(ce.detail ?? null);
    };
    window.addEventListener(CONFIG_CHANGED_EVENT, handler);
  });

  afterEach(() => {
    window.removeEventListener(CONFIG_CHANGED_EVENT, handler);
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('dispatches CONFIG_CHANGED_EVENT after a write that actually mutates the config', async () => {
    await atomicModifyConfig(c => ({
      ...c,
      mcpServerEnv: { ...(c.mcpServerEnv ?? {}), mineru: { MINERU_API_KEY: 'k1' } },
    }));

    expect(received.length).toBe(1);
    expect(received[0]?.reason).toBe('atomicModifyConfig');
  });

  it('does NOT include AppConfig in event detail (would leak providerApiKeys / mcpServerEnv to window listeners)', async () => {
    await atomicModifyConfig(c => ({
      ...c,
      mcpServerEnv: { ...(c.mcpServerEnv ?? {}), mineru: { MINERU_API_KEY: 'secret-leak-check' } },
    }));

    expect(received.length).toBe(1);
    // Only the trigger reason — never the secret-bearing payload.
    expect(Object.keys(received[0] ?? {})).toEqual(['reason']);
  });

  it('keeps the Rust-owned external CLI token out of the ordinary AppConfig projection', async () => {
    localStorage.setItem('agenteam:config', JSON.stringify({
      defaultPermissionMode: 'auto',
      externalCliAccess: {
        enabled: true,
        token: 'must-not-enter-react-state',
        createdAt: '2026-09-19T00:00:00.000Z',
      },
    }));

    const loaded = await loadAppConfig();

    expect(loaded).not.toHaveProperty('externalCliAccess');
  });

  it('preserves the native exit restriction when a desktop settings writer saves an older snapshot', async () => {
    const policy = { enabled: true, expectedIp: '203.0.113.4' };
    vi.spyOn(configStore, 'isBrowserDevMode').mockReturnValue(false);
    vi.spyOn(configStore, 'withConfigLock').mockImplementation(fn => fn());
    vi.spyOn(configStore, 'ensureConfigDir').mockResolvedValue();
    vi.spyOn(configStore, 'getConfigDir').mockResolvedValue('/test');
    vi.spyOn(configStore, 'safeLoadJson').mockResolvedValue({ ...DEFAULT_CONFIG, egressRestriction: policy });
    const write = vi.spyOn(configStore, 'safeWriteJson').mockResolvedValue();
    const stale = { ...DEFAULT_CONFIG, egressRestriction: { enabled: false, expectedIp: '' } };
    expect(await loadAppConfig()).not.toHaveProperty('egressRestriction');
    await saveAppConfig(stale);
    expect(write).toHaveBeenCalledWith('/test/config.json', expect.objectContaining({ egressRestriction: policy }));
  });

  it('defaults unset or invalid uiFontSize to standard, migrates legacy markdownReadingSize, and preserves 4 tiers', async () => {
    expect((await loadAppConfig()).uiFontSize).toBe('standard');
    localStorage.setItem('agenteam:config', JSON.stringify({ uiFontSize: 'unexpected' }));
    expect((await loadAppConfig()).uiFontSize).toBe('standard');

    // Legacy config.json migration: markdownReadingSize: 'large' -> uiFontSize: 'large'
    localStorage.setItem('agenteam:config', JSON.stringify({ markdownReadingSize: 'large' }));
    const migrated = await loadAppConfig();
    expect(migrated.uiFontSize).toBe('large');
    expect(migrated).not.toHaveProperty('markdownReadingSize');

    // Explicit uiFontSize wins over legacy markdownReadingSize
    localStorage.setItem('agenteam:config', JSON.stringify({ markdownReadingSize: 'large', uiFontSize: 'sm' }));
    expect((await loadAppConfig()).uiFontSize).toBe('sm');

    const updated = await atomicModifyConfig(config => ({
      ...config,
      uiFontSize: 'xl',
    }));
    expect(updated.uiFontSize).toBe('xl');
    expect((await loadAppConfig()).uiFontSize).toBe('xl');
  });

  it('does NOT dispatch when the modifier returns an unchanged config (no-op write)', async () => {
    // First write seeds disk so the second pass observes "no change".
    await atomicModifyConfig(c => ({
      ...c,
      mcpServerEnv: { ...(c.mcpServerEnv ?? {}), mineru: { MINERU_API_KEY: 'k1' } },
    }));
    received.length = 0;

    // Identity modifier — the function should short-circuit and stay silent.
    await atomicModifyConfig(c => c);

    expect(received.length).toBe(0);
  });

  it('allows a composite transaction to defer notification until its final disk state', async () => {
    await atomicModifyConfig(c => ({ ...c, defaultPermissionMode: 'plan' }), {
      notification: 'deferred',
    });

    expect(received).toEqual([]);
  });

  it('fires once per actual mutation across back-to-back writes', async () => {
    // Use a sequence guaranteed to differ from DEFAULT_CONFIG and from each
    // preceding value, so every write is a real diff and fires the event.
    await atomicModifyConfig(c => ({ ...c, defaultPermissionMode: 'plan' }));
    await atomicModifyConfig(c => ({ ...c, defaultPermissionMode: 'fullAgency' }));
    await atomicModifyConfig(c => ({ ...c, defaultPermissionMode: 'auto' }));

    expect(received.length).toBe(3);
    expect(received.every(d => d?.reason === 'atomicModifyConfig')).toBe(true);
  });

  it.each(['light', 'dark', 'system'] as const)('heals legacy theme=%s on the next real locked-style write', async (legacyMode) => {
    localStorage.setItem('agenteam:config', JSON.stringify({ theme: legacyMode }));

    const result = await atomicModifyConfig(config => ({
      ...config,
      defaultPermissionMode: 'plan',
    }));

    expect(result.appearanceMode).toBe(legacyMode);
    expect(result.themeId).toBe('agenteam-warm');
    expect(result.themeSelectionExplicit).toBe(false);
    const stored = JSON.parse(localStorage.getItem('agenteam:config') ?? '{}') as Record<string, unknown>;
    expect(stored.theme).toBeUndefined();
    expect(stored.appearanceMode).toBe(legacyMode);
    expect(stored.themeId).toBe('agenteam-warm');
    expect(stored.themeSelectionExplicit).toBe(false);
  });
});

describe('ensureManagedCodexProviderDevGateDefault', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('persists the release default as an explicit true when the raw config omits it', async () => {
    localStorage.setItem('agenteam:config', JSON.stringify({ theme: 'dark' }));

    await ensureManagedCodexProviderDevGateDefault();

    const stored = JSON.parse(localStorage.getItem('agenteam:config') ?? '{}') as Record<string, unknown>;
    expect(stored.theme).toBeUndefined();
    expect(stored.themeId).toBe('agenteam-warm');
    expect(stored.themeSelectionExplicit).toBe(false);
    expect(stored.appearanceMode).toBe('dark');
    expect(stored.managedCodexProviderDevGate).toBe(true);
    expect(stored.defaultPermissionMode).toBeUndefined();
  });

  it('preserves an explicit false so users can keep the provider hidden', async () => {
    localStorage.setItem('agenteam:config', JSON.stringify({
      theme: 'dark',
      managedCodexProviderDevGate: false,
    }));

    await ensureManagedCodexProviderDevGateDefault();

    const stored = JSON.parse(localStorage.getItem('agenteam:config') ?? '{}') as Record<string, unknown>;
    expect(stored.managedCodexProviderDevGate).toBe(false);
    // No write occurs when the explicit flag already exists, so disk healing
    // correctly waits for the next real config mutation.
    expect(stored.theme).toBe('dark');
    expect(stored.themeId).toBeUndefined();
    expect(stored.appearanceMode).toBeUndefined();
  });
});


describe('App configuration fanout', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });
  it('invalidates the native App owner without sending configuration or credentials', () => {
    vi.spyOn(browserMock, 'isTauriEnvironment').mockReturnValue(true);
    notifyConfigChanged('workspace-commit');
    expect(emit).toHaveBeenCalledExactlyOnceWith('app:config-changed');
  });
  it('does not echo Sidecar SSE back into the App or invoke native APIs in browser mode', () => {
    vi.spyOn(browserMock, 'isTauriEnvironment').mockReturnValue(true);
    notifyConfigChanged('sse:config:changed', { native: false });
    expect(emit).not.toHaveBeenCalled();
    vi.mocked(browserMock.isTauriEnvironment).mockReturnValue(false);
    notifyConfigChanged('browser-workspace-commit');
    expect(emit).not.toHaveBeenCalled();
  });
});

describe('purgeRetiredProviderConfig', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('scrubs legacy TokenDance credentials and cache from disk config while keeping other providers', async () => {
    vi.spyOn(configStore, 'isBrowserDevMode').mockReturnValue(false);
    vi.spyOn(configStore, 'withConfigLock').mockImplementation(fn => fn());
    vi.spyOn(configStore, 'ensureConfigDir').mockResolvedValue();
    vi.spyOn(configStore, 'getConfigDir').mockResolvedValue('/test');
    vi.spyOn(configStore, 'safeLoadJson').mockResolvedValue({
      providerApiKeys: { tokendance: 'sk-td-secret', zenmux: 'sk-zenmux' },
      providerOrder: ['tokendance', 'zenmux'],
      customProviders: [{ id: 'tokendance', name: 'TokenDance' }, { id: 'relay', name: 'Relay' }],
      availableProvidersJson: JSON.stringify([{ id: 'tokendance', apiKey: 'sk-td-secret' }]),
      defaultModelSelection: { providerId: 'tokendance', model: 'anthropic/claude-sonnet-4.6' },
    });
    const write = vi.spyOn(configStore, 'safeWriteJson').mockResolvedValue();

    await purgeRetiredProviderConfig();

    expect(write).toHaveBeenCalledTimes(1);
    const [path, written] = write.mock.calls[0];
    expect(path).toBe('/test/config.json');
    expect(JSON.stringify(written)).not.toMatch(/tokendance|sk-td-secret/i);
    expect(written).toMatchObject({
      providerApiKeys: { zenmux: 'sk-zenmux' },
      providerOrder: ['zenmux'],
      customProviders: [{ id: 'relay', name: 'Relay' }],
    });
    expect(written).not.toHaveProperty('availableProvidersJson');
    expect(written).not.toHaveProperty('defaultModelSelection');
  });

  it('does not rewrite a config with no retired provider', async () => {
    vi.spyOn(configStore, 'isBrowserDevMode').mockReturnValue(false);
    vi.spyOn(configStore, 'withConfigLock').mockImplementation(fn => fn());
    vi.spyOn(configStore, 'ensureConfigDir').mockResolvedValue();
    vi.spyOn(configStore, 'getConfigDir').mockResolvedValue('/test');
    vi.spyOn(configStore, 'safeLoadJson').mockResolvedValue({
      providerApiKeys: { deepseek: 'sk-deepseek' },
      providerOrder: ['deepseek'],
    });
    const write = vi.spyOn(configStore, 'safeWriteJson').mockResolvedValue();

    await purgeRetiredProviderConfig();

    expect(write).not.toHaveBeenCalled();
  });
});

describe('first-run theme onboarding startup race protection (P0)', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('keeps fresh install in onboarding (agenteam-light + light) even after bundled default assistant workspace is added to projects.json', async () => {
    vi.spyOn(configStore, 'isBrowserDevMode').mockReturnValue(false);
    vi.spyOn(configStore, 'withConfigLock').mockImplementation(fn => fn());
    vi.spyOn(configStore, 'ensureConfigDir').mockResolvedValue();
    vi.spyOn(configStore, 'getConfigDir').mockResolvedValue('/test');

    // Simulate disk before config.json exists, after ensureBundledWorkspace added projects/atmer
    let diskConfig: Record<string, unknown> | null = null;
    vi.spyOn(configStore, 'safeLoadJson').mockImplementation(async () => diskConfig as never);
    vi.spyOn(configStore, 'safeWriteJson').mockImplementation(async (_p, data) => {
      diskConfig = JSON.parse(JSON.stringify(data));
    });
    const bundledProject: Project = {
      id: 'proj-atmer',
      name: 'atmer',
      path: '/Users/newuser/.agenteam/projects/atmer',
      providerId: 'anthropic',
      permissionMode: 'auto',
      workspaceType: 'system-preset',
      systemPresetId: 'atmer',
    };
    vi.spyOn(projectService, 'loadProjects').mockResolvedValue([bundledProject]);

    const firstLoad = await loadAppConfig();
    expect(firstLoad.themeOnboardingCompleted).toBe(false);
    expect(firstLoad.themeId).toBe('agenteam-light');
    expect(firstLoad.appearanceMode).toBe('light');

    // Simulating ensureBundledWorkspace persisting defaultWorkspacePath via saveAppConfig
    await saveAppConfig({ ...firstLoad, defaultWorkspacePath: bundledProject.path });

    // Subsequent loadAppConfig must still keep onboarding active with Light + light
    const secondLoad = await loadAppConfig();
    expect(secondLoad.themeOnboardingCompleted).toBe(false);
    expect(secondLoad.themeId).toBe('agenteam-light');
    expect(secondLoad.appearanceMode).toBe('light');
  });

  it('skips onboarding when a real user project already exists even if config.json was absent', async () => {
    vi.spyOn(configStore, 'isBrowserDevMode').mockReturnValue(false);
    vi.spyOn(configStore, 'ensureConfigDir').mockResolvedValue();
    vi.spyOn(configStore, 'getConfigDir').mockResolvedValue('/test');
    vi.spyOn(configStore, 'safeLoadJson').mockResolvedValue(null);
    const userProject: Project = {
      id: 'proj-user',
      name: 'my-app',
      path: '/Users/existing/my-app',
      providerId: 'anthropic',
      permissionMode: 'auto',
    };
    vi.spyOn(projectService, 'loadProjects').mockResolvedValue([userProject]);

    const loaded = await loadAppConfig();
    expect(loaded.themeOnboardingCompleted).toBe(true);
    expect(loaded.themeId).toBe('agenteam-warm');
  });
});
