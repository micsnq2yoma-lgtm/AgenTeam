import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  homeDir: vi.fn(async () => '/Users/real-owner'),
  join: vi.fn(async (...parts: string[]) => parts.join('/')),
  dirname: vi.fn(async (p: string) => p.slice(0, p.lastIndexOf('/'))),
  isBrowserDevMode: vi.fn(() => false),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
}));

vi.mock('@tauri-apps/api/path', () => ({
  homeDir: mocks.homeDir,
  join: mocks.join,
  dirname: mocks.dirname,
}));

vi.mock('@/utils/browserMock', () => ({
  isBrowserDevMode: () => mocks.isBrowserDevMode(),
}));

import {
  expandAgenteamUserPath,
  getAgenteamDataDir,
  resetAgenteamDataDirCacheForTest,
} from './appDataDir';
import { getConfigDir } from '@/config/services/configStore';
import { resolveManagedProjectsRoot } from './managedWorkspace';

function collectRendererSourceFiles(rootDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
        walk(fullPath);
        continue;
      }
      if (!/\.(ts|tsx)$/.test(entry.name)) continue;
      if (/\.(test|spec)\.(ts|tsx)$/.test(entry.name)) continue;
      out.push(fullPath);
    }
  };
  walk(rootDir);
  return out;
}

describe('renderer appDataDir unification (ISS-022 Q-04)', () => {
  const originalWindow = (globalThis as unknown as { window?: unknown }).window;

  function setTauriWindow(enabled: boolean): void {
    const holder = globalThis as unknown as { window?: Record<string, unknown> };
    if (enabled) {
      holder.window = { __TAURI_INTERNALS__: {} };
    } else if (originalWindow === undefined) {
      delete holder.window;
    } else {
      holder.window = originalWindow as Record<string, unknown>;
    }
  }

  beforeEach(() => {
    vi.clearAllMocks();
    resetAgenteamDataDirCacheForTest();
    mocks.isBrowserDevMode.mockReturnValue(false);
    mocks.homeDir.mockResolvedValue('/Users/real-owner');
    setTauriWindow(false);
  });

  afterEach(() => {
    resetAgenteamDataDirCacheForTest();
    setTauriWindow(false);
  });

  it('uses cmd_get_app_data_dir in Tauri mode, caches the result, and never touches homeDir()', async () => {
    setTauriWindow(true);
    mocks.invoke.mockResolvedValueOnce('/tmp/agenteam-qa-sandbox');

    const first = await getAgenteamDataDir();
    const second = await getAgenteamDataDir();
    const cfgDir = await getConfigDir();
    const projectsRoot = await resolveManagedProjectsRoot();

    expect(first).toBe('/tmp/agenteam-qa-sandbox');
    expect(second).toBe('/tmp/agenteam-qa-sandbox');
    expect(cfgDir).toBe('/tmp/agenteam-qa-sandbox');
    expect(projectsRoot).toBe('/tmp/agenteam-qa-sandbox/projects');
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_get_app_data_dir');
    expect(mocks.homeDir).not.toHaveBeenCalled();
  });

  it('falls back safely to homeDir()/.agenteam when command is missing on an older backend', async () => {
    setTauriWindow(true);
    mocks.invoke.mockRejectedValueOnce(new Error('Command cmd_get_app_data_dir not found'));

    const resolved = await getAgenteamDataDir();
    expect(resolved).toBe('/Users/real-owner/.agenteam');
    expect(mocks.homeDir).toHaveBeenCalledTimes(1);
  });

  it('fails closed in Tauri mode when cmd_get_app_data_dir returns a non-missing backend error', async () => {
    setTauriWindow(true);
    mocks.invoke.mockRejectedValueOnce(new Error('QA sandbox isolation violation'));

    await expect(getAgenteamDataDir()).rejects.toThrow(/QA sandbox isolation violation/);
    expect(mocks.homeDir).not.toHaveBeenCalled();
  });

  it('routes ~/.agenteam/* paths through getAgenteamDataDir while keeping other ~/ paths on homeDir', async () => {
    setTauriWindow(true);
    mocks.invoke.mockResolvedValue('/tmp/agenteam-qa-sandbox');

    expect(await expandAgenteamUserPath('~/.agenteam')).toBe('/tmp/agenteam-qa-sandbox');
    expect(await expandAgenteamUserPath('~/.agenteam/playwright-profile')).toBe(
      '/tmp/agenteam-qa-sandbox/playwright-profile',
    );
    expect(mocks.homeDir).not.toHaveBeenCalled();

    expect(await expandAgenteamUserPath('~/custom-profile')).toBe(
      '/Users/real-owner/custom-profile',
    );
    expect(mocks.homeDir).toHaveBeenCalledTimes(1);
  });

  it('static source gate: blocks direct homeDir() + .agenteam concatenation anywhere in src/renderer', () => {
    const rendererRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const offenders: string[] = [];

    for (const filePath of collectRendererSourceFiles(rendererRoot)) {
      const rel = relative(rendererRoot, filePath).replace(/\\/g, '/');
      if (rel === 'utils/appDataDir.ts') continue;
      const content = readFileSync(filePath, 'utf8');
      if (/homeDir\s*\(\s*\)/.test(content)) {
        offenders.push(rel);
      }
    }

    expect(offenders).toEqual([]);
  });
});
